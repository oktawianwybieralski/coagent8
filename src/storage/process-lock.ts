/**
 * Exclusion between processes by a lock that the operating system holds for the process: it ends when the process
 * ends, however it ends, and never before. A lease (`lock.ts`) can be taken over from a process that is only stopped.
 *
 * @remarks
 * Node.js has no file locks of its own, so SQLite takes them, with `BEGIN EXCLUSIVE` on an empty file. Two rules keep
 * them working on POSIX:
 *
 * - The file is never deleted. A process that waits on a deleted file would get a lock that nobody else sees.
 * - Nothing else in this process opens the file, `node:fs` included: closing it anywhere drops all locks that the
 *   process has on it (https://www.sqlite.org/howtocorrupt.html, 2.2). SQLite itself keeps count of its connections.
 *
 * On a file system without working locks, such as some network drives, two computers are not kept apart.
 *
 * @packageDocumentation
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { ToolError } from '../contracts/error.js';
import { isSqliteError } from './database-error.js';
import { assertSafeSqlite, unlessBusy, whenFree } from './database.js';
import { storageWait, type FileLockOptions } from './lock.js';

/** Longest pause between two tries. On Windows SQLite blocks for about 25 ms in each one that finds the file locked. */
const MAX_PAUSE_MS = 200;

function lock(connection: DatabaseSync): void {
  // The transaction begins with a first page for the empty file, which would put a journal beside it.
  connection.prepare('PRAGMA journal_mode = MEMORY').get();
  connection.exec('BEGIN EXCLUSIVE');
  // On a file that this process may not write, SQLite begins a transaction that excludes nobody. This write, which is
  // rolled back, fails then.
  connection.exec('PRAGMA user_version = 0');
}

function unusable(file: string, err: unknown): unknown {
  if (!isSqliteError(err) && !(err instanceof Error && 'syscall' in err)) return err;
  return new ToolError(
    'PROCESS_ERROR',
    `The lock file "${file}" cannot be used (${err.message}). Nothing was changed. Check that the disk has free space, that you can write to this file and its folder, and that the drive supports file locks, and try again.`,
    { cause: err },
  );
}

/**
 * Runs `section` while no other call with the same file does, in this process or another one.
 * @param file - The lock file; it is created and stays, empty.
 * @param options - Bounds of the wait for the lock (default: 5000 ms).
 * @throws `LockTimeoutError`, or ToolError `ABORTED` or `TIMEOUT`, when the wait ends first; ToolError `PROCESS_ERROR`
 * that names the file when the system refuses it. `section` did not run then.
 */
export async function withProcessLock<T>(file: string, section: () => Promise<T>, options: FileLockOptions = {}): Promise<T> {
  const wait = storageWait(options);
  wait.throwIfCancelled();
  assertSafeSqlite(process.versions.sqlite);
  const { DatabaseSync } = process.getBuiltinModule('node:sqlite');
  let connection: DatabaseSync | undefined;
  try {
    await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
    const opened = (connection = new DatabaseSync(file, { timeout: 0 }));
    await whenFree(wait, () => unlessBusy(() => lock(opened)), 0, MAX_PAUSE_MS);
  } catch (err) {
    connection?.close();
    throw unusable(file, err);
  }
  try {
    return await section();
  } finally {
    try {
      connection.exec('ROLLBACK');
    } finally {
      connection.close();
    }
  }
}
