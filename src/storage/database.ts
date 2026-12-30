/**
 * The SQLite database of a data directory: `<data directory>/coagent8.db`, for state that several
 * server processes read and write at the same time.
 *
 * @remarks
 * - **Opening** checks the SQLite version, the file system, which program the file belongs to and its
 *   schema version. A database that fails a check is neither repaired nor replaced, and a lost one
 *   whose `-wal` file is still there is not replaced.
 * - **Creation** builds the whole database under a temporary name, with the content its creator gives,
 *   and publishes it with `link`, so the file is never visible half made, and one of several creators wins.
 * - **Waiting**: the busy timeout of SQLite is 0, so that an asynchronous call can repeat a busy step
 *   without blocking the event loop.
 * - **Loading**: `node:sqlite` is loaded when a database is opened, not with this module, because
 *   server start and the VS Code extension bundle, which contains storage code, must not load it (#379).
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
import { MIN_SQLITE_VERSION, isOlderVersion } from '../contracts/node-requirement.js';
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
import { LockTimeoutError, alive, storageWait, syncDirectory, type FileLockOptions, type StorageWait } from './lock.js';
import { MountListError, networkFilesystem } from './network-directory.js';
import { APPLICATION_ID, RETIRED_VERSION, SCHEMA_STEPS, schemaMajor, type SchemaStep } from './schema.js';

/** Name of the database file in the data directory. */
export const DATABASE_FILE = 'coagent8.db';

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
/** Pages in the log from which a commit tries to empty it, as SQLite does by default; more after a busy attempt. */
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
/**
 * How long {@link Database.readNow} blocks at most while another process recovers the log, and the pause
 * between its attempts. A reader waits for nothing else.
 */
const READ_NOW_MS = 100;
const READ_NOW_PAUSE_MS = 1;
const PAUSE = new Int32Array(new SharedArrayBuffer(4));
/** More than SQLite asks for at once: it extends the index of the log by 32 KiB. */
const SPACE_PROBE_BYTES = 64 * 1024;

/**
 * Gives a statement that is compiled once per connection. It works only while a transaction of
 * that connection is open; with none, for example after an `await`, calling it throws. An iterator
 * ends with the transaction it was made in; asking an unfinished one for a row later throws.
 */
export type Prepare = (sql: string) => StatementSync;

/** What bounds a wait for other processes, in every form {@link storageWait} takes. */
type WaitOptions = Parameters<typeof storageWait>[0];

/**
 * The content of a database from its creation on. It is not asked for when the database exists, and it is
 * lost when another process publishes one first, so only what is stored tells whose content that is.
 * What a function throws ends the creation, and nothing is published; an error of the file system is
 * reported as one of the database.
 */
export interface InitialContent {
  /**
   * Stores the content in the new database, which nobody else can see yet. The connection is only valid
   * until the end of the call, and the call does not count as a wait for other processes.
   */
  fill(database: Database): void | Promise<void>;
  /** Runs when the file is complete, as the last step before it is published; it prevents that by throwing. */
  beforePublish?(): void | Promise<void>;
}

/** How a database is opened; the lock options bound the wait for other processes. */
export interface OpenDatabaseOptions extends FileLockOptions {
  /** Open for reading; the database must exist and, without `inspect`, its schema must not lack a step. */
  readOnly?: boolean;
  /** Create a database that does not exist (default: true unless `readOnly`). */
  create?: boolean;
  /**
   * Open for a short look: read-only and without creating a database, whatever `readOnly` and `create` say, also when the
   * schema lacks a step. Without a log beside the database no file is left behind, and changes that another process makes
   * meanwhile are not noticed.
   */
  inspect?: boolean;
  /**
   * An earlier call for this directory found it local, so it is not asked again; on macOS the
   * question starts `mount`.
   */
  knownLocal?: boolean;
  /**
   * Runs when this call has asked and found the directory local. The opening can still fail after that,
   * so a caller that waits for the database to be returned would have the question asked again.
   */
  onLocal?: () => void;
  /** The schema to apply (default: {@link SCHEMA_STEPS}). */
  steps?: readonly SchemaStep[];
  /** What a database that this call creates holds from the start (default: nothing). */
  content?: InitialContent;
  /**
   * A retired database is accepted and gets no schema steps, and each commit is on the disk when it returns, because
   * files outside the database rest on it (default: a retired database is refused).
   */
  acceptRetired?: boolean;
  /** Name of the file in the data directory, for one that was moved aside (default: {@link DATABASE_FILE}). */
  name?: string;
}

/** @throws DatabaseError `unsupported-node` unless `version` is SQLite {@link MIN_SQLITE_VERSION} or newer. */
export function assertSafeSqlite(version: string | undefined): void {
  if (isOlderVersion(version, MIN_SQLITE_VERSION)) throw unsupportedNode(version);
}

/** Another connection was in the way of a step. */
export const BUSY = Symbol('busy');

/** Runs a step of SQLite; another connection that is in the way is a result, for {@link whenFree}, and no error. */
export function unlessBusy<T>(step: () => T): T | typeof BUSY {
  try {
    return step();
  } catch (err) {
    if (isBusy(err)) return BUSY;
    throw err;
  }
}

/** Repeats a synchronous step while it reports `BUSY`, until the one deadline of `wait`. */
export async function whenFree<T>(wait: StorageWait, step: () => T | typeof BUSY, spinMs = SPIN_MS, maxPauseMs = MAX_PAUSE_MS): Promise<T> {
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
    const pause = Math.min(1 + Math.random() * (maxPauseMs - 1), remaining);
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
 * @returns The result of `body`, or `BUSY` when the transaction could not begin.
 */
function attemptTransaction<C, T>(
  connection: DatabaseSync,
  mode: 'IMMEDIATE' | 'DEFERRED',
  check: () => C,
  body: (checked: C) => T,
  committed?: () => void,
): T | typeof BUSY {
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
}

/** Repeats {@link attemptTransaction} until it can begin. */
function runTransaction<C, T>(
  connection: DatabaseSync,
  mode: 'IMMEDIATE' | 'DEFERRED',
  check: () => C,
  body: (checked: C) => T,
  wait: StorageWait,
  committed?: () => void,
): Promise<T> {
  return whenFree(wait, () => attemptTransaction(connection, mode, check, body, committed));
}

/**
 * Gives the rows of an iterator while it is in `open`, and takes it out at the end.
 * @throws When somebody else took it out: the transaction that ended it can be followed by another one.
 */
function* checkedRows<T>(rows: Iterator<T>, open: Set<Iterator<unknown>>): Generator<T> {
  try {
    for (;;) {
      if (!open.has(rows)) throw usedTooLate();
      const row = rows.next();
      if (row.done) return;
      yield row.value;
    }
  } finally {
    if (open.delete(rows)) rows.return?.();
  }
}

function usedTooLate(): Error {
  return new Error('A database statement was used after its transaction had ended.');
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
export interface DatabaseCheck {
  /** Refuses a file that is no longer the one at its path. */
  inPlace(): void;
  /** Does that and refuses a version this code cannot use; returns the version. */
  all(): number;
  /** Whether a check found the file retired, moved, deleted or replaced. */
  isWithdrawn: boolean;
}

/** An open connection to the database. */
export class Database {
  /** Absolute path of the database file, also before it is published there. */
  readonly file: string;
  readonly #connection: DatabaseSync;
  readonly #readOnly: boolean;
  readonly #check: DatabaseCheck;
  readonly #statements = new Map<string, StatementSync>();
  readonly #guarded = new Map<string, StatementSync>();
  /** Queries of the running transaction whose rows were not all read. */
  readonly #openRows = new Set<Iterator<unknown>>();
  #checkpointAt = CHECKPOINT_PAGES;

  /** @internal Use {@link openDatabase}. */
  constructor(file: string, connection: DatabaseSync, readOnly: boolean, check: DatabaseCheck) {
    this.file = file;
    this.#connection = connection;
    this.#readOnly = readOnly;
    this.#check = check;
  }

  /**
   * Whether a transaction ever found the database retired, or its file moved, deleted or replaced. It stays true when that
   * is taken back, although the connection works again then.
   */
  get isWithdrawn(): boolean {
    return this.#check.isWithdrawn;
  }

  /** The statement as a transaction gets it: a write after the end would commit on its own. */
  readonly #prepareGuarded: Prepare = sql => {
    let guarded = this.#guarded.get(sql);
    if (!guarded) {
      const connection = this.#connection;
      const openRows = this.#openRows;
      const check = () => {
        if (!connection.isTransaction) throw usedTooLate();
      };
      guarded = new Proxy(this.#prepare(sql), {
        get(statement, name) {
          check();
          const value: unknown = Reflect.get(statement, name, statement);
          if (typeof value !== 'function') return value;
          return (...args: unknown[]) => {
            check();
            const result: unknown = Reflect.apply(value, statement, args);
            if (name !== 'iterate') return result;
            const rows = result as Iterator<unknown>;
            openRows.add(rows);
            return checkedRows(rows, openRows);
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
   * Runs the function of a transaction and ends the queries it left unfinished: over the commit or the
   * rollback, one would keep the connection at this state of the database, where later reads are old and
   * a write fails with `SQLITE_BUSY_SNAPSHOT`.
   */
  #runFunction<T>(fn: (prepare: Prepare) => T): T {
    try {
      return fn(this.#prepareGuarded);
    } finally {
      for (const rows of this.#openRows) rows.return?.();
      this.#openRows.clear();
    }
  }

  /**
   * Changes the database in one transaction that no other writer can interleave with.
   *
   * @typeParam T - Result of the transaction.
   * @param fn - Reads and writes through the statements of `prepare`. It is synchronous and runs at
   * most once; when it throws, nothing is changed.
   * @param options - Bounds of the wait for other writers (default: 5000 ms).
   * @param committed - Runs once the change is committed, before other code of this process can see it;
   * it must not throw.
   * @returns The result of `fn`, after the commit.
   * @throws `LockTimeoutError` when other writers held the database for the whole timeout.
   * @throws ToolError `ABORTED` or `TIMEOUT` when the wait is cancelled or its budget expires.
   * @throws DatabaseError when the database cannot be used.
   */
  async transact<T>(fn: (prepare: Prepare) => T, options?: WaitOptions, committed?: () => void): Promise<T> {
    // SQLite accepts BEGIN IMMEDIATE on a read-only connection and takes no write lock.
    if (this.#readOnly) throw new Error('This database connection is read-only.');
    return this.#run('IMMEDIATE', fn, options, () => {
      committed?.();
      this.#limitLog();
    });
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
      // transaction: the content stays in the log.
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

  /**
   * Reads one consistent state of the database at once. Called while a transaction of this connection
   * runs, it reads the state of that transaction, its own changes included.
   *
   * @remarks Writers do not hold it up. Only the recovery of the log by another process does, after a
   * crash; this call then blocks the event loop, for 100 ms at most.
   * @typeParam T - Result of the read.
   * @param fn - Reads through the statements of `prepare`; synchronous, and runs at most once.
   * @returns The result of `fn`.
   * @throws `LockTimeoutError` when the recovery took longer.
   * @throws DatabaseError when the database cannot be used.
   */
  readNow<T>(fn: (prepare: Prepare) => T): T {
    this.#assertOpen();
    if (this.#connection.isTransaction) return fn(this.#prepareGuarded);
    const deadline = performance.now() + READ_NOW_MS;
    try {
      for (;;) {
        const result = attemptTransaction(this.#connection, 'DEFERRED', this.#check.all, () => this.#runFunction(fn));
        if (result !== BUSY) return result;
        if (performance.now() >= deadline) throw new LockTimeoutError();
        Atomics.wait(PAUSE, 0, 0, READ_NOW_PAUSE_MS);
      }
    } catch (err) {
      throw toDatabaseError(err, this.file);
    }
  }

  async #run<T>(mode: 'IMMEDIATE' | 'DEFERRED', fn: (prepare: Prepare) => T, options?: WaitOptions, committed?: () => void): Promise<T> {
    this.#assertOpen();
    try {
      return await runTransaction(this.#connection, mode, this.#check.all, () => this.#runFunction(fn), storageWait(options), committed);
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
async function connect(file: string, readOnly: boolean, wait: StorageWait, isImmutable = false): Promise<DatabaseSync> {
  assertSafeSqlite(process.versions.sqlite);
  const { DatabaseSync } = process.getBuiltinModule('node:sqlite');
  // Without a mode, SQLite creates a file that disappeared since it was checked.
  const url = pathToFileURL(file);
  url.searchParams.set('mode', readOnly ? 'ro' : 'rw');
  // Otherwise a connection that only reads creates the side files and cannot remove them (measured with SQLite 3.53).
  if (isImmutable) url.searchParams.set('immutable', '1');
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

/** Whether a data directory has a database, whatever its state. */
export async function hasDatabase(dataDir: string): Promise<boolean> {
  return (await lookAt(path.join(dataDir, DATABASE_FILE))) !== null;
}

/**
 * Changes the version of a database inside a transaction of the caller. With {@link RETIRED_VERSION} each
 * connection that was opened without `acceptRetired` fails from its next transaction on.
 * @returns The version before.
 */
export function replaceVersion(prepare: Prepare, version: number): number {
  const before = Number(prepare('PRAGMA user_version').get()?.user_version);
  prepare(`PRAGMA user_version = ${version}`).run();
  return before;
}

/**
 * Moves a database away with its log, which can hold commits that the file lacks; a repeated call takes along what
 * an interrupted one left.
 * @param name - Follows `coagent8.db.` in the new name.
 * @returns Whether the path is free now. Windows refuses while a program has the database open.
 */
export async function moveDatabaseAside(dataDir: string, name: string): Promise<boolean> {
  const file = path.join(dataDir, DATABASE_FILE);
  const aside = `${file}.${name}`;
  // The file goes first: a log without its file is noticed, a file without its log is not.
  for (const ending of ['', '-wal', '-shm']) {
    if (!(await lookAt(file + ending))) continue;
    if (await lookAt(aside + ending)) return false;
    if (ending && !(await lookAt(aside))) return false;
    try {
      await fs.rename(file + ending, aside + ending);
    } catch (err) {
      if (['EPERM', 'EBUSY', 'EACCES'].includes((err as NodeJS.ErrnoException).code ?? '')) return false;
      throw err;
    }
  }
  await syncDirectory(dataDir);
  return true;
}

function isSameFile(one: BigIntStats, other: BigIntStats | null | undefined): boolean {
  return one.dev === other?.dev && one.ino === other.ino;
}

/** The version a database has once all steps are applied. */
const targetVersion = (steps: readonly SchemaStep[]) => steps[steps.length - 1].version;

/** The start of every temporary name next to `file`; the number of the process that uses it follows. */
const temporaryPrefix = (file: string) => `${file}.new-`;
const temporaryName = (file: string) => `${temporaryPrefix(file)}${process.pid}-${randomUUID()}`;

/**
 * Removes a temporary file with its side files, as far as that is possible.
 * @remarks It never fails: what is left is no error of the call, and a later opening for writing
 * removes it under the conditions of {@link removeLeftovers}. On Windows a program that has the name
 * open, such as a virus scanner, can prevent the removal.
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
 * temporary names of the database itself, which would keep its content after the user deletes it.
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
 * Removes the databases of a data directory that were not published, whatever their age. One that another
 * process has open stays on Windows.
 * @remarks Only for a caller that keeps every other creation out: a creation whose file is removed
 * publishes nothing.
 */
export async function removeUnpublishedDatabases(dataDir: string): Promise<void> {
  const prefix = path.basename(temporaryPrefix(DATABASE_FILE));
  const names = await fs.readdir(dataDir);
  const files = names.filter(name => name.startsWith(prefix) && TEMPORARY_SUFFIX.test(name.slice(prefix.length)));
  for (const file of new Set(files.map(name => name.replace(/-(?:wal|shm|journal)$/, '')))) {
    await removeTemporary(path.join(dataDir, file), REMOVE_ATTEMPTS);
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

/**
 * What a connection to the database of `file` verifies again.
 * @param location - The path the connection was opened at, where the file is `identity`.
 */
function connectionCheck(
  file: string,
  location: string,
  identity: BigIntStats,
  connection: DatabaseSync,
  steps: readonly SchemaStep[],
  acceptRetired = false,
): DatabaseCheck {
  const target = targetVersion(steps);
  let userVersion: StatementSync | undefined;
  const withdrawn = (error: DatabaseError) => {
    check.isWithdrawn = true;
    return error;
  };
  const check: DatabaseCheck = {
    isWithdrawn: false,
    inPlace() {
      // Windows refuses to move or delete a file SQLite has open, since SQLite does not share it for
      // deletion (os_win.c). POSIX allows it, and SQLite then goes on with the old file.
      if (process.platform === 'win32') return;
      if (!isSameFile(identity, statSync(location, { bigint: true, throwIfNoEntry: false }))) throw withdrawn(movedDatabase(file));
    },
    all() {
      check.inPlace();
      userVersion ??= connection.prepare('PRAGMA user_version');
      const version = Number(userVersion.get()?.user_version);
      if (version === RETIRED_VERSION && !acceptRetired) throw withdrawn(retiredDatabase(file));
      if (schemaMajor(version) > schemaMajor(target)) throw newerDatabase(file, version);
      return version;
    },
  };
  return check;
}

/**
 * Builds a complete database under a temporary name and publishes it, unless another process was first.
 * @param options - What to build, and the bounds that a wait after the filling begins with again.
 */
async function createDatabase(file: string, wait: StorageWait, options: OpenDatabaseOptions): Promise<void> {
  const { steps = SCHEMA_STEPS, content } = options;
  const temporary = temporaryName(file);
  try {
    // SQLite gives its side files the permissions of the database file.
    await (await fs.open(temporary, 'wx', 0o600)).close();
    const connection = await connect(temporary, false, wait);
    try {
      // On macOS the name could otherwise be on the disk before the content, which is only in the cache of the drive.
      connection.exec('PRAGMA fullfsync = ON');
      // auto_vacuum has to come before the first page is written, which journal_mode does.
      connection.exec(`PRAGMA auto_vacuum = INCREMENTAL; PRAGMA journal_mode = WAL; PRAGMA application_id = ${APPLICATION_ID};`);
      await applySteps(connection, 0, steps, () => pragma(connection, 'user_version'), wait);
      if (content) {
        const identity = await fs.stat(temporary, { bigint: true });
        await content.fill(new Database(file, connection, false, connectionCheck(file, temporary, identity, connection, steps)));
        wait = storageWait(options);
      }
      // Closing would do this too, but SQLite ignores a failure there (sqlite3PagerClose), and only
      // the file itself is published, without its log.
      await emptyLog(connection, wait);
    } finally {
      connection.close();
    }
    await content?.beforePublish?.();
    wait.throwIfCancelled();
    await fs.link(temporary, file).catch((err: NodeJS.ErrnoException) => {
      if (err.code !== 'EEXIST') throw err;
    });
  } finally {
    await removeTemporary(temporary, REMOVE_ATTEMPTS);
  }
}

/**
 * Refuses a place for a database that several computers can share.
 * @param directory - An existing directory: the one of `file`, or the nearest one above it.
 * @throws DatabaseError `network`; `unavailable` when the system does not tell; `missing` without the directory. The
 * errors of the file system and of `wait` as they are.
 */
export async function assertLocal(file: string, directory: string, wait: StorageWait): Promise<void> {
  const filesystem = await networkFilesystem(directory, wait).catch((err: NodeJS.ErrnoException) => {
    if (err instanceof MountListError) throw unavailableDatabase(file, err.message, err);
    throw err.code === 'ENOENT' ? missingDatabase(file, err) : err;
  });
  if (filesystem) throw networkDatabase(file, filesystem);
}

/**
 * Opens the database of a data directory, and creates it when there is none.
 *
 * @param dataDir - The data directory.
 * @param options - Access, creation and the bounds of the wait for other processes (default: 5000 ms).
 * @returns The open database; the caller closes it.
 * @throws DatabaseError when the database cannot be used; its `failure` names the reason.
 * @throws `LockTimeoutError`, or ToolError `ABORTED` or `TIMEOUT`, when the wait ends first.
 */
export async function openDatabase(dataDir: string, options: OpenDatabaseOptions = {}): Promise<Database> {
  const { inspect = false, steps = SCHEMA_STEPS, content, acceptRetired, name = DATABASE_FILE } = options;
  const readOnly = inspect || (options.readOnly ?? false);
  const create = !inspect && (options.create ?? !readOnly);
  const directory = path.resolve(dataDir);
  const file = path.join(directory, name);
  let wait = storageWait(options);

  wait.throwIfCancelled();
  // Before the directory is created, as far as `process.versions` tells; a loaded SQLite that
  // differs from it is found only by a connection.
  assertSafeSqlite(process.versions.sqlite);
  try {
    if (create && !readOnly) await fs.mkdir(directory, { recursive: true, mode: 0o700 });
    if (!options.knownLocal) {
      await assertLocal(file, directory, wait);
      options.onLocal?.();
    }

    let found = await lookAt(file);
    if (!found) {
      const logLeft = (await lookAt(`${file}-wal`)) !== null;
      // Another process can have created the database, and its log, between the two looks.
      found = await lookAt(file);
      if (!found) {
        if (logLeft) throw lostDatabase(file);
        if (!create || readOnly) throw missingDatabase(file);
        await createDatabase(file, wait, options);
        if (content) wait = storageWait(options);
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

    // With a log, the database alone can lack the last commits.
    const isImmutable = inspect && (await lookAt(`${file}-wal`)) === null;
    const connection = await connect(file, readOnly, wait, isImmutable);
    const check = connectionCheck(file, file, found, connection, steps, acceptRetired);
    try {
      // Without fullfsync a sync on macOS leaves the content in the cache of the drive.
      if (acceptRetired) connection.exec('PRAGMA synchronous = FULL; PRAGMA fullfsync = ON;');
      const current = await whenFree(wait, () =>
        unlessBusy(() => {
          if (pragma(connection, 'application_id') !== APPLICATION_ID) throw foreignDatabase(file);
          const version = check.all();
          if (readOnly && !inspect && version < targetVersion(steps)) throw olderDatabase(file, version);
          return version;
        }),
      );
      if (!readOnly && current !== RETIRED_VERSION) await applySteps(connection, current, steps, check.all, wait);
      return new Database(file, connection, readOnly, check);
    } catch (err) {
      connection.close();
      throw err;
    }
  } catch (err) {
    throw await definedError(err, file);
  }
}
