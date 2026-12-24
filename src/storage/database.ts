/**
 * The SQLite database of a data directory: `<data directory>/coagent8.db`, for state that several
 * server processes read and write at the same time.
 *
 * @remarks
 * - **Opening** checks the SQLite version, the file system, the owner of the file and its schema
 *   version. A database that fails a check is left as it is, and a lost one is not replaced.
 * - **Creation** builds the whole database under a temporary name and publishes it with `link`, so
 *   the file is never visible half made, and one of several creators wins.
 * - **Waiting** for another process never blocks the event loop: the busy timeout of SQLite is 0,
 *   and a busy step is repeated asynchronously.
 * - **Loading**: `node:sqlite` is loaded when a database is opened, not with this module, because
 *   older supported Node.js releases warn about it or have an unsafe SQLite.
 *
 * @packageDocumentation
 */

import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { DatabaseSync, StatementSync } from 'node:sqlite';
import { setImmediate as nextLoop, setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import {
  corruptDatabase,
  foreignDatabase,
  isBusy,
  lostDatabase,
  missingDatabase,
  networkDatabase,
  newerDatabase,
  olderDatabase,
  retiredDatabase,
  toDatabaseError,
  unavailableDatabase,
  unsupportedNode,
} from './database-error.js';
import { LockTimeoutError, alive, storageWait, type FileLockOptions, type StorageWait } from './lock.js';
import { networkFilesystem } from './network-directory.js';
import { APPLICATION_ID, RETIRED_VERSION, SCHEMA_STEPS, schemaMajor, type SchemaStep } from './schema.js';

/** Name of the database file in the data directory. */
export const DATABASE_FILE = 'coagent8.db';

/** Before 3.51.3 two connections that write or checkpoint at once can corrupt a database in WAL mode. */
const SAFE_SQLITE = [3, 51, 3];
/**
 * How long a busy step is repeated in every turn of the event loop before it waits for timers.
 * Transactions take well under this, and a timer alone costs a multiple of them (on Windows 11
 * with eight writers it cut the commits to about a seventh).
 */
const SPIN_MS = 10;
/**
 * How long it is repeated like that again after each pause. With a single attempt per pause, one of
 * eight constant writers waited up to 3 s for the others; with this, under 0.1 s unless the disk stalled.
 */
const RESPIN_MS = 2;
/** Longest pause between two attempts after that; the pause is random, so waiters do not move in step. */
const MAX_PAUSE_MS = 10;
/** Pages in the log from which a commit empties it, as SQLite does by default. */
const CHECKPOINT_PAGES = 1000;
/** Size to which SQLite cuts a longer log when it starts it again. */
const LOG_LIMIT_BYTES = 8 * 1024 * 1024;

/** Gives a statement that is compiled once per connection. */
export type Prepare = (sql: string) => StatementSync;

/** How a database is opened; the lock options bound the wait for other processes. */
export interface OpenDatabaseOptions extends FileLockOptions {
  /** Open for reading; the database must exist with the current schema. */
  readOnly?: boolean;
  /** Create a database that does not exist (default: true unless `readOnly`). */
  create?: boolean;
  /** The schema to apply (default: {@link SCHEMA_STEPS}). */
  steps?: readonly SchemaStep[];
}

/** @throws DatabaseError `unsupported-node` unless `version` is a SQLite release without the WAL defect. */
export function assertSafeSqlite(version: string | undefined): void {
  const parts = (version ?? '').split('.').map(Number);
  const difference = SAFE_SQLITE.map((wanted, index) => (parts[index] ?? 0) - wanted).find(value => value !== 0) ?? 0;
  if (!(difference >= 0)) throw unsupportedNode(version);
}

const BUSY = Symbol('busy');

function unlessBusy<T>(step: () => T): T | typeof BUSY {
  try {
    return step();
  } catch (err) {
    if (isBusy(err)) return BUSY;
    throw err;
  }
}

/** Repeats a synchronous step while it reports `BUSY`, within the bounds of `wait`. */
async function whenFree<T>(wait: StorageWait, step: () => T | typeof BUSY, spinMs = SPIN_MS): Promise<T> {
  const started = performance.now();
  let spinUntil = started + spinMs;
  for (;;) {
    wait.throwIfCancelled();
    const result = step();
    if (result !== BUSY) return result;
    const elapsed = performance.now() - started;
    if (elapsed >= wait.timeoutMs) throw wait.expired();
    if (performance.now() < spinUntil) {
      await nextLoop();
      continue;
    }
    const pause = Math.min(1 + Math.random() * (MAX_PAUSE_MS - 1), wait.timeoutMs - elapsed);
    await delay(pause, undefined, wait.signal ? { signal: wait.signal } : undefined).catch(err => {
      // The next turn of the loop reports the cancellation with its reason.
      if (!wait.signal?.aborted) throw err;
    });
    if (spinMs) spinUntil = performance.now() + RESPIN_MS;
  }
}

function pragma(connection: DatabaseSync, name: 'application_id' | 'user_version'): number {
  return Number(connection.prepare(`PRAGMA ${name}`).get()?.[name]);
}

/**
 * Runs `body` in one transaction, all in one turn of the event loop.
 * @param check - Refuses the database by throwing; runs in the transaction, before `body`.
 * @param committed - Runs directly after the commit, before another connection is likely to begin.
 */
function runTransaction<T>(
  connection: DatabaseSync,
  mode: 'IMMEDIATE' | 'DEFERRED',
  check: () => void,
  body: () => T,
  wait: StorageWait,
  committed?: () => void,
): Promise<T> {
  return whenFree(wait, () => {
    if (connection.isTransaction) throw new Error('A database transaction cannot start inside another one.');
    try {
      const begun = unlessBusy(() => {
        connection.exec(`BEGIN ${mode}`);
        // A deferred transaction takes its snapshot here, so `body` does not meet a busy database.
        check();
      });
      if (begun === BUSY) return BUSY;
      const result = body();
      if (typeof (result as PromiseLike<unknown> | null | undefined)?.then === 'function') {
        // Its rejection would be unhandled; the error below reports the mistake.
        Promise.resolve(result).catch(() => {});
        throw new TypeError('The function of a database transaction must be synchronous, but it returned a promise.');
      }
      connection.exec('COMMIT');
      committed?.();
      return result;
    } finally {
      // Open after a failure only; some errors, such as a full disk, already rolled it back.
      if (connection.isTransaction) connection.exec('ROLLBACK');
    }
  });
}

/** An open connection to the database. */
export class Database {
  /** Absolute path of the database file. */
  readonly file: string;
  readonly #connection: DatabaseSync;
  readonly #readOnly: boolean;
  readonly #check: () => void;
  readonly #statements = new Map<string, StatementSync>();
  #checkpointAt = CHECKPOINT_PAGES;

  /** @internal Use {@link openDatabase}. */
  constructor(file: string, connection: DatabaseSync, readOnly: boolean, checkVersion: (version: number) => void) {
    this.file = file;
    this.#connection = connection;
    this.#readOnly = readOnly;
    this.#check = () => checkVersion(Number(this.#prepare('PRAGMA user_version').get()?.user_version));
  }

  readonly #prepare: Prepare = sql => {
    let statement = this.#statements.get(sql);
    if (!statement) {
      statement = this.#connection.prepare(sql);
      this.#statements.set(sql, statement);
    }
    return statement;
  };

  /**
   * Changes the database in one transaction that no other writer can interleave with.
   *
   * @typeParam T - Result of the transaction.
   * @param fn - Reads and writes through the statements of `prepare`. It is synchronous and runs at
   * most once; when it throws, nothing is changed.
   * @param options - Bounds of the wait for other writers (default: 5000 ms).
   * @returns The result of `fn`, after the commit.
   * @throws {@link LockTimeoutError} when other writers held the database for the whole timeout.
   * @throws ToolError `ABORTED` or `TIMEOUT` when the wait is cancelled or its budget expires.
   * @throws DatabaseError when the database cannot be used.
   */
  async transact<T>(fn: (prepare: Prepare) => T, options?: FileLockOptions): Promise<T> {
    // SQLite accepts BEGIN IMMEDIATE on a read-only connection and takes no write lock.
    if (this.#readOnly) throw new Error('This database connection is read-only.');
    return this.#run('IMMEDIATE', fn, options);
  }

  /**
   * Empties a log that has grown, right after a commit of this connection.
   * @remarks The automatic checkpoint of SQLite lets other writers append meanwhile, so under constant
   * writes from several processes it rarely reaches the end: with eight writers the log grew to
   * 850 MiB in 5 s. This one keeps the writers out while it runs, if none of them was faster.
   */
  #limitLog(): void {
    try {
      const log = Number(this.#prepare('PRAGMA wal_checkpoint(NOOP)').get()?.log);
      if (log < this.#checkpointAt) {
        if (log < CHECKPOINT_PAGES) this.#checkpointAt = CHECKPOINT_PAGES;
        return;
      }
      const busy = this.#prepare('PRAGMA wal_checkpoint(RESTART)').get()?.busy !== 0;
      // While a reader needs the log, trying at every commit would only cost time.
      this.#checkpointAt = busy ? log + CHECKPOINT_PAGES : CHECKPOINT_PAGES;
    } catch {
      // The commit stands. As in SQLite's own automatic checkpoint, a failure here is not one of the
      // transaction: the content stays in the log, and a lasting cause fails the next write.
    }
  }

  /**
   * Reads one consistent state of the database; writers go on meanwhile.
   *
   * @typeParam T - Result of the read.
   * @param fn - Reads through the statements of `prepare`; synchronous, and runs at most once.
   * @param options - Bounds of the wait while the database is recovered or closed by another process.
   * @returns The result of `fn`.
   * @throws The errors of {@link Database.transact}.
   */
  async read<T>(fn: (prepare: Prepare) => T, options?: FileLockOptions): Promise<T> {
    return this.#run('DEFERRED', fn, options);
  }

  async #run<T>(mode: 'IMMEDIATE' | 'DEFERRED', fn: (prepare: Prepare) => T, options?: FileLockOptions): Promise<T> {
    this.#assertOpen();
    try {
      return await runTransaction(
        this.#connection,
        mode,
        this.#check,
        () => fn(this.#prepare),
        storageWait(options),
        mode === 'IMMEDIATE' ? () => this.#limitLog() : undefined,
      );
    } catch (err) {
      this.#assertOpen();
      throw toDatabaseError(err, this.file);
    }
  }

  /**
   * Moves the log into the database and empties it, so that deleted content is in neither.
   *
   * @param options - Bounds of the wait for readers and writers (default: 5000 ms).
   * @returns True when the log is empty; false when another connection still used it at the timeout,
   * and deleted content can still be on the disk.
   * @throws ToolError `ABORTED` or `TIMEOUT` when the wait is cancelled or its budget expires.
   * @throws DatabaseError when the database cannot be used.
   */
  async checkpoint(options?: FileLockOptions): Promise<boolean> {
    this.#assertOpen();
    try {
      // No fast repetition: a reader can take long, and each attempt holds back the writers.
      await whenFree(
        storageWait(options),
        () => unlessBusy(() => (this.#prepare('PRAGMA wal_checkpoint(TRUNCATE)').get()?.busy === 0 ? true : BUSY)),
        0,
      );
      return true;
    } catch (err) {
      if (err instanceof LockTimeoutError) return false;
      this.#assertOpen();
      throw toDatabaseError(err, this.file);
    }
  }

  /** Closes the connection; a call that still waits for the database fails. Closing twice is allowed. */
  close(): void {
    this.#statements.clear();
    if (this.#connection.isOpen) this.#connection.close();
  }

  #assertOpen(): void {
    if (!this.#connection.isOpen) throw new Error('The database connection is closed.');
  }
}

/** Opens a connection to an existing file and sets what SQLite does not store in it. */
async function connect(file: string, readOnly: boolean, wait: StorageWait): Promise<DatabaseSync> {
  assertSafeSqlite(process.versions.sqlite);
  const { DatabaseSync } = process.getBuiltinModule('node:sqlite');
  // Without a mode, SQLite creates a file that disappeared since it was checked.
  const url = pathToFileURL(file);
  url.searchParams.set('mode', readOnly ? 'ro' : 'rw');
  const connection = new DatabaseSync(url, { readOnly, timeout: 0 });
  try {
    // Every statement on a new connection, whatever it reads, can meet the recovery by another process.
    await whenFree(wait, () =>
      unlessBusy(() => {
        // A Node.js built with a shared SQLite can load another version than it was compiled with.
        assertSafeSqlite(String(connection.prepare('SELECT sqlite_version() AS version').get()?.version));
        connection.exec(
          `PRAGMA trusted_schema = OFF; PRAGMA synchronous = NORMAL; PRAGMA secure_delete = ON; PRAGMA journal_size_limit = ${LOG_LIMIT_BYTES}; PRAGMA wal_autocheckpoint = 0;`,
        );
      }),
    );
    return connection;
  } catch (err) {
    connection.close();
    throw err;
  }
}

/** Applies the steps the database lacks, each in its own transaction, so that a crash loses at most one. */
async function applySteps(
  connection: DatabaseSync,
  current: number,
  steps: readonly SchemaStep[],
  checkVersion: (version: number) => void,
  wait: StorageWait,
): Promise<void> {
  for (const step of steps) {
    if (current >= step.version) continue;
    await runTransaction(
      connection,
      'IMMEDIATE',
      () => checkVersion(pragma(connection, 'user_version')),
      () => {
        // Another process can have applied it since `current` was read.
        if (pragma(connection, 'user_version') >= step.version) return;
        step.apply(connection);
        connection.exec(`PRAGMA user_version = ${step.version}`);
      },
      wait,
    );
  }
}

async function sizeOf(file: string): Promise<number | null> {
  try {
    const stats = await fs.stat(file);
    if (!stats.isFile()) throw unavailableDatabase(file, 'not a file');
    return stats.size;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw err;
  }
}

async function removeWithSideFiles(file: string): Promise<void> {
  for (const suffix of ['', '-wal', '-shm', '-journal']) await fs.rm(file + suffix, { force: true });
}

/** Builds a complete database under a temporary name and publishes it, unless another process was first. */
async function createDatabase(file: string, steps: readonly SchemaStep[], wait: StorageWait): Promise<void> {
  const prefix = `${file}.new-`;
  const temporary = `${prefix}${process.pid}-${randomUUID()}`;
  try {
    // SQLite gives its side files the permissions of the database file.
    await (await fs.open(temporary, 'wx', 0o600)).close();
    const connection = await connect(temporary, false, wait);
    try {
      // auto_vacuum has to come before the first page is written, which journal_mode does.
      connection.exec(`PRAGMA auto_vacuum = INCREMENTAL; PRAGMA journal_mode = WAL; PRAGMA application_id = ${APPLICATION_ID};`);
      await applySteps(connection, 0, steps, () => {}, wait);
    } finally {
      connection.close();
    }
    await fs.link(temporary, file).catch((err: NodeJS.ErrnoException) => {
      if (err.code !== 'EEXIST') throw err;
    });
  } finally {
    await removeWithSideFiles(temporary);
  }
  // Remains of a process that was killed while it created the database.
  for (const name of await fs.readdir(path.dirname(file))) {
    const pid = name.startsWith(path.basename(prefix)) ? Number.parseInt(name.slice(path.basename(prefix).length), 10) : NaN;
    if (pid > 0 && !alive(pid)) await fs.rm(path.join(path.dirname(file), name), { force: true });
  }
}

/**
 * Opens the database of a data directory, and creates it when there is none.
 *
 * @param dataDir - The data directory.
 * @param options - Access, creation and the bounds of the wait for other processes (default: 5000 ms).
 * @returns The open database; the caller closes it.
 * @throws DatabaseError when the database cannot be used; its `failure` names the reason.
 * @throws {@link LockTimeoutError}, or ToolError `ABORTED` or `TIMEOUT`, when the wait ends first.
 */
export async function openDatabase(dataDir: string, options: OpenDatabaseOptions = {}): Promise<Database> {
  const { readOnly = false, create = !readOnly, steps = SCHEMA_STEPS } = options;
  const directory = path.resolve(dataDir);
  const file = path.join(directory, DATABASE_FILE);
  const wait = storageWait(options);
  const target = steps[steps.length - 1].version;
  const checkVersion = (version: number) => {
    if (version === RETIRED_VERSION) throw retiredDatabase(file);
    if (schemaMajor(version) > schemaMajor(target)) throw newerDatabase(file, version);
  };

  wait.throwIfCancelled();
  // Before the first file is created: an unsafe SQLite must not leave anything behind.
  assertSafeSqlite(process.versions.sqlite);
  try {
    if (create && !readOnly) await fs.mkdir(directory, { recursive: true, mode: 0o700 });
    const filesystem = await networkFilesystem(directory).catch((err: NodeJS.ErrnoException) => {
      throw err.code === 'ENOENT' ? missingDatabase(file, err) : err;
    });
    if (filesystem) throw networkDatabase(file, filesystem);

    let size = await sizeOf(file);
    if (size === null) {
      const logLeft = (await sizeOf(`${file}-wal`)) !== null;
      // Another process can have created the database, and its log, between the two looks.
      size = await sizeOf(file);
      if (size === null) {
        if (logLeft) throw lostDatabase(file);
        if (!create || readOnly) throw missingDatabase(file);
        await createDatabase(file, steps, wait);
        size = await sizeOf(file);
      }
    }
    // SQLite takes an empty file for a new database, but a created one is never empty.
    if (size === 0) throw corruptDatabase(file);
    if (!readOnly) {
      // SQLite opens a file it cannot write for reading and fails at the first change only.
      await fs.access(file, fs.constants.W_OK);
      await fs.access(directory, fs.constants.W_OK);
    }

    const connection = await connect(file, readOnly, wait);
    try {
      const current = await whenFree(wait, () =>
        unlessBusy(() => {
          if (pragma(connection, 'application_id') !== APPLICATION_ID) throw foreignDatabase(file);
          const version = pragma(connection, 'user_version');
          checkVersion(version);
          if (readOnly && version < target) throw olderDatabase(file, version);
          return version;
        }),
      );
      if (!readOnly) await applySteps(connection, current, steps, checkVersion, wait);
      return new Database(file, connection, readOnly, checkVersion);
    } catch (err) {
      connection.close();
      throw err;
    }
  } catch (err) {
    throw toDatabaseError(err, file);
  }
}
