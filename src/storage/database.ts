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
import { statSync, type BigIntStats } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { DatabaseSync, StatementSync } from 'node:sqlite';
import { setImmediate as nextLoop, setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import {
  DatabaseError,
  corruptDatabase,
  foreignDatabase,
  fullDatabase,
  isBusy,
  isNoSpace,
  isSqliteError,
  lostDatabase,
  missingDatabase,
  movedDatabase,
  networkDatabase,
  newerDatabase,
  olderDatabase,
  retiredDatabase,
  toDatabaseError,
  unavailableDatabase,
  unsupportedNode,
} from './database-error.js';
import { LockTimeoutError, alive, storageWait, type FileLockOptions, type StorageWait } from './lock.js';
import { MountListError, networkFilesystem } from './network-directory.js';
import { APPLICATION_ID, RETIRED_VERSION, SCHEMA_STEPS, schemaMajor, type SchemaStep } from './schema.js';

/** Name of the database file in the data directory. */
export const DATABASE_FILE = 'coagent8.db';

/**
 * The first release line in which two connections that write or checkpoint at once cannot corrupt a
 * database in WAL mode. 3.44.6 and 3.50.7 have the fix too, but are not accepted, to keep one minimum.
 */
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

/** How often the removal of a published database's temporary name is tried, and the pause between. */
const REMOVE_ATTEMPTS = 4;
const REMOVE_PAUSE_MS = 25;
/**
 * Age from which a temporary file of a process that is not found is removed. A process in another
 * container is not found either, and a creation takes far less than this.
 */
const LEFTOVER_AGE_MS = 10 * 60 * 1000;
/** What follows the prefix of a temporary name: process number, UUID and the ending of a side file. */
const TEMPORARY_SUFFIX = /^(\d+)-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}(?:-wal|-shm|-journal)?$/;
/** More than SQLite asks for at once: it extends the index of the log by 32 KiB. */
const SPACE_PROBE_BYTES = 64 * 1024;

/**
 * Gives a statement that is compiled once per connection. It works only while the transaction
 * runs; later, for example after an `await`, calling it or asking its iterator for a row throws.
 */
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

/** @throws DatabaseError `unsupported-node` unless `version` is SQLite 3.51.3 or newer. */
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

/** Repeats a synchronous step while it reports `BUSY`, until the one deadline of `wait`. */
async function whenFree<T>(wait: StorageWait, step: () => T | typeof BUSY, spinMs = SPIN_MS): Promise<T> {
  let spinUntil = performance.now() + spinMs;
  for (;;) {
    wait.throwIfCancelled();
    const result = step();
    if (result !== BUSY) return result;
    const remaining = wait.remainingMs();
    if (remaining <= 0) throw wait.expired();
    if (performance.now() < spinUntil) {
      await nextLoop();
      continue;
    }
    const pause = Math.min(1 + Math.random() * (MAX_PAUSE_MS - 1), remaining);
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
 * @param check - Refuses the database by throwing; runs in the transaction and gives `body` its result.
 * @param committed - Runs directly after the commit, before another connection is likely to begin.
 */
function runTransaction<C, T>(
  connection: DatabaseSync,
  mode: 'IMMEDIATE' | 'DEFERRED',
  check: () => C,
  body: (checked: C) => T,
  wait: StorageWait,
  committed?: () => void,
): Promise<T> {
  return whenFree(wait, () => {
    if (connection.isTransaction) throw new Error('A database transaction cannot start inside another one.');
    try {
      const begun = unlessBusy(() => {
        connection.exec(`BEGIN ${mode}`);
        // A deferred transaction takes its snapshot here, so `body` does not meet a busy database.
        return { checked: check() };
      });
      if (begun === BUSY) return BUSY;
      const result = body(begun.checked);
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

/** Gives the rows of an iterator, and calls `check` before each. */
function* checkedRows<T>(rows: Iterator<T>, check: () => void): Generator<T> {
  try {
    for (;;) {
      check();
      const row = rows.next();
      if (row.done) return;
      yield row.value;
    }
  } finally {
    // An unfinished query keeps its state of the database in use.
    rows.return?.();
  }
}

/**
 * Moves the whole log into the database and empties it; repeats while another connection uses it.
 * @param check - Refuses the database by throwing; runs before each attempt.
 */
function emptyLog(connection: DatabaseSync, wait: StorageWait, check: () => void = () => {}): Promise<true> {
  const attempt = () => {
    check();
    return connection.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get()?.busy === 0 ? true : BUSY;
  };
  // No fast repetition: a reader can take long, and each attempt holds back the writers.
  return whenFree(wait, () => unlessBusy<true | typeof BUSY>(attempt), 0);
}

/** What a connection verifies again after it was opened. */
interface DatabaseCheck {
  /** Refuses a file that is no longer the one at its path. */
  inPlace(): void;
  /** Does that and refuses a version this code cannot use; returns the version. */
  all(): number;
}

/** An open connection to the database. */
export class Database {
  /** Absolute path of the database file. */
  readonly file: string;
  readonly #connection: DatabaseSync;
  readonly #readOnly: boolean;
  readonly #check: DatabaseCheck;
  readonly #statements = new Map<string, StatementSync>();
  readonly #guarded = new Map<string, StatementSync>();
  #checkpointAt = CHECKPOINT_PAGES;

  /** @internal Use {@link openDatabase}. */
  constructor(file: string, connection: DatabaseSync, readOnly: boolean, check: DatabaseCheck) {
    this.file = file;
    this.#connection = connection;
    this.#readOnly = readOnly;
    this.#check = check;
  }

  /** The statement as a transaction gets it: a write after the end would commit on its own. */
  readonly #prepareGuarded: Prepare = sql => {
    let guarded = this.#guarded.get(sql);
    if (!guarded) {
      const connection = this.#connection;
      const check = () => {
        if (!connection.isTransaction) throw new Error('A database statement was used after its transaction had ended.');
      };
      guarded = new Proxy(this.#prepare(sql), {
        get(statement, name) {
          check();
          const value: unknown = Reflect.get(statement, name, statement);
          if (typeof value !== 'function') return value;
          return (...args: unknown[]) => {
            check();
            const result: unknown = Reflect.apply(value, statement, args);
            return name === 'iterate' ? checkedRows(result as Iterator<unknown>, check) : result;
          };
        },
      });
      this.#guarded.set(sql, guarded);
    }
    return guarded;
  };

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
        this.#check.all,
        () => fn(this.#prepareGuarded),
        storageWait(options),
        mode === 'IMMEDIATE' ? () => this.#limitLog() : undefined,
      );
    } catch (err) {
      this.#assertOpen();
      throw await definedError(err, this.file);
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
      return await emptyLog(this.#connection, storageWait(options), this.#check.inPlace);
    } catch (err) {
      if (err instanceof LockTimeoutError) return false;
      this.#assertOpen();
      throw await definedError(err, this.file);
    }
  }

  /** Closes the connection; a call that still waits for the database fails. Closing twice is allowed. */
  close(): void {
    this.#statements.clear();
    this.#guarded.clear();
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
  check: () => number,
  wait: StorageWait,
): Promise<void> {
  for (const step of steps) {
    if (current >= step.version) continue;
    await runTransaction(
      connection,
      'IMMEDIATE',
      check,
      version => {
        // Another process can have applied it since `current` was read.
        if (version >= step.version) return;
        step.apply(connection);
        connection.exec(`PRAGMA user_version = ${step.version}`);
      },
      wait,
    );
  }
}

/** @returns The metadata of a file without opening it, or null when there is none. */
async function lookAt(file: string): Promise<BigIntStats | null> {
  try {
    const stats = await fs.stat(file, { bigint: true });
    if (!stats.isFile()) throw unavailableDatabase(file, 'not a file');
    return stats;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw err;
  }
}

function isSameFile(one: BigIntStats, other: BigIntStats | null | undefined): boolean {
  return one.dev === other?.dev && one.ino === other.ino;
}

/** The start of every temporary name next to `file`; the number of the process that uses it follows. */
const temporaryPrefix = (file: string) => `${file}.new-`;
const temporaryName = (file: string) => `${temporaryPrefix(file)}${process.pid}-${randomUUID()}`;

/**
 * Removes a temporary file with its side files, as far as that is possible.
 * @remarks It never fails: what is left is no error of the call, and a later opening removes it. On
 * Windows a program that has the name open, such as a virus scanner, can prevent the removal.
 */
async function removeTemporary(file: string, attempts: number): Promise<void> {
  for (const suffix of ['', '-wal', '-shm', '-journal']) {
    for (let attempt = 1; ; attempt++) {
      const removed = await fs.rm(file + suffix, { force: true }).then(
        () => true,
        () => false,
      );
      if (removed || attempt >= attempts) break;
      await delay(REMOVE_PAUSE_MS);
    }
  }
}

/**
 * Removes what earlier processes left, as far as that is possible: old files of dead ones, and
 * other names of the database itself, which would keep its content after the user deletes it.
 */
async function removeLeftovers(file: string, database: BigIntStats): Promise<void> {
  const prefix = path.basename(temporaryPrefix(file));
  // A directory that cannot be listed can still hold a usable database.
  const names = await fs.readdir(path.dirname(file)).catch(() => []);
  for (const name of names) {
    const pid = name.startsWith(prefix) ? TEMPORARY_SUFFIX.exec(name.slice(prefix.length))?.[1] : undefined;
    if (pid === undefined) continue;
    const leftover = path.join(path.dirname(file), name);
    const stats = await lookAt(leftover).catch(() => null);
    if (!stats) continue;
    const isAbandoned = Date.now() - Number(stats.mtimeMs) > LEFTOVER_AGE_MS && !alive(Number(pid));
    if (isAbandoned || isSameFile(database, stats)) await fs.rm(leftover, { force: true }).catch(() => {});
  }
}

/**
 * Gives an error its defined form, like {@link toDatabaseError}.
 * @remarks SQLite reports a used up quota, and a full disk while it extends the index of the log, as
 * a general I/O error without the reason, so the reason is found by writing a small file.
 */
async function definedError(err: unknown, file: string): Promise<unknown> {
  const defined = toDatabaseError(err, file);
  if (!isSqliteError(err) || !(defined instanceof DatabaseError) || defined.failure !== 'unavailable') return defined;
  const probe = temporaryName(file);
  try {
    await fs.writeFile(probe, Buffer.alloc(SPACE_PROBE_BYTES, 1), { flag: 'wx', mode: 0o600 });
    return defined;
  } catch (reason) {
    return isNoSpace(reason) ? fullDatabase(file, err) : defined;
  } finally {
    await removeTemporary(probe, 1);
  }
}

/** Builds a complete database under a temporary name and publishes it, unless another process was first. */
async function createDatabase(file: string, steps: readonly SchemaStep[], wait: StorageWait): Promise<void> {
  const temporary = temporaryName(file);
  try {
    // SQLite gives its side files the permissions of the database file.
    await (await fs.open(temporary, 'wx', 0o600)).close();
    const connection = await connect(temporary, false, wait);
    try {
      // auto_vacuum has to come before the first page is written, which journal_mode does.
      connection.exec(`PRAGMA auto_vacuum = INCREMENTAL; PRAGMA journal_mode = WAL; PRAGMA application_id = ${APPLICATION_ID};`);
      await applySteps(connection, 0, steps, () => pragma(connection, 'user_version'), wait);
      // Closing would do this too, but SQLite ignores a failure there (sqlite3PagerClose), and only
      // the file itself is published, without its log.
      await emptyLog(connection, wait);
    } finally {
      connection.close();
    }
    await fs.link(temporary, file).catch((err: NodeJS.ErrnoException) => {
      if (err.code !== 'EEXIST') throw err;
    });
  } finally {
    await removeTemporary(temporary, REMOVE_ATTEMPTS);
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

  wait.throwIfCancelled();
  // Before the first file is created: an unsafe SQLite must not leave anything behind.
  assertSafeSqlite(process.versions.sqlite);
  try {
    if (create && !readOnly) await fs.mkdir(directory, { recursive: true, mode: 0o700 });
    const filesystem = await networkFilesystem(directory, wait).catch((err: NodeJS.ErrnoException) => {
      if (err instanceof MountListError) throw unavailableDatabase(file, err.message, err);
      throw err.code === 'ENOENT' ? missingDatabase(file, err) : err;
    });
    if (filesystem) throw networkDatabase(file, filesystem);

    let found = await lookAt(file);
    if (!found) {
      const logLeft = (await lookAt(`${file}-wal`)) !== null;
      // Another process can have created the database, and its log, between the two looks.
      found = await lookAt(file);
      if (!found) {
        if (logLeft) throw lostDatabase(file);
        if (!create || readOnly) throw missingDatabase(file);
        await createDatabase(file, steps, wait);
        found = await lookAt(file);
        if (!found) throw missingDatabase(file);
      }
    }
    // SQLite takes an empty file for a new database, but a created one is never empty.
    if (found.size === 0n) throw corruptDatabase(file);
    if (!readOnly) {
      // SQLite opens a file it cannot write for reading and fails at the first change only.
      await fs.access(file, fs.constants.W_OK);
      await fs.access(directory, fs.constants.W_OK);
      await removeLeftovers(file, found);
    }

    const identity = found;
    const connection = await connect(file, readOnly, wait);
    let userVersion: StatementSync | undefined;
    const check: DatabaseCheck = {
      inPlace() {
        // Windows refuses to move or delete a file SQLite has open, since SQLite does not share it for
        // deletion (os_win.c). POSIX allows it, and SQLite then goes on with the old file.
        if (process.platform === 'win32') return;
        if (!isSameFile(identity, statSync(file, { bigint: true, throwIfNoEntry: false }))) throw movedDatabase(file);
      },
      all() {
        check.inPlace();
        userVersion ??= connection.prepare('PRAGMA user_version');
        const version = Number(userVersion.get()?.user_version);
        if (version === RETIRED_VERSION) throw retiredDatabase(file);
        if (schemaMajor(version) > schemaMajor(target)) throw newerDatabase(file, version);
        return version;
      },
    };
    try {
      const current = await whenFree(wait, () =>
        unlessBusy(() => {
          if (pragma(connection, 'application_id') !== APPLICATION_ID) throw foreignDatabase(file);
          const version = check.all();
          if (readOnly && version < target) throw olderDatabase(file, version);
          return version;
        }),
      );
      if (!readOnly) await applySteps(connection, current, steps, check.all, wait);
      return new Database(file, connection, readOnly, check);
    } catch (err) {
      connection.close();
      throw err;
    }
  } catch (err) {
    throw await definedError(err, file);
  }
}
