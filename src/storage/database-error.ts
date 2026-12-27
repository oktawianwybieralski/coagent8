/**
 * Failures of the SQLite database, each with a text that says what the user can do.
 *
 * @remarks
 * A text that names the database gives its full path, which is not redacted here.
 *
 * @packageDocumentation
 */

import path from 'node:path';
import { ToolError, type ErrorCode } from '../contracts/error.js';
import { MIN_NODE_VERSION, MIN_SQLITE_VERSION } from '../contracts/node-requirement.js';

/** Why the database cannot be used. */
export type DatabaseFailure =
  'corrupt' | 'foreign' | 'newer' | 'older' | 'retired' | 'missing' | 'read-only' | 'full' | 'network' | 'unsupported-node' | 'unavailable';

/** Content that cannot be interpreted is `PROTOCOL_ERROR`, like a damaged record file. */
const UNREADABLE_CONTENT: ReadonlySet<DatabaseFailure> = new Set(['corrupt', 'foreign', 'newer', 'older', 'retired']);

/** The database cannot be used; `failure` names the reason for code, the message for the user. */
export class DatabaseError extends ToolError {
  constructor(
    readonly failure: DatabaseFailure,
    message: string,
    options?: ErrorOptions,
  ) {
    const code: ErrorCode = UNREADABLE_CONTENT.has(failure) ? 'PROTOCOL_ERROR' : 'PROCESS_ERROR';
    super(code, message, options);
    this.name = 'DatabaseError';
  }
}

/** A log belongs to one file: next to another copy SQLite would write it into that copy. */
const MOVE_AWAY = 'move the file away together with its -wal and -shm files';

/** The file is damaged; it is neither repaired nor replaced. */
export function corruptDatabase(file: string, cause?: unknown): DatabaseError {
  return new DatabaseError(
    'corrupt',
    `The CoAgent8 database "${file}" is damaged. CoAgent8 did not repair or replace it. Close every MCP client that runs CoAgent8, then ${MOVE_AWAY}. After that, copy a backup to its place, or start with empty data.`,
    { cause },
  );
}

/** The file is a SQLite database of another program. */
export function foreignDatabase(file: string): DatabaseError {
  return new DatabaseError(
    'foreign',
    `"${file}" is not a CoAgent8 database. CoAgent8 did not replace it. Move it to another place, or set coagent8_DIR to another data directory.`,
  );
}

/** A newer CoAgent8 changed the schema in a way this version cannot read. */
export function newerDatabase(file: string, version: number): DatabaseError {
  return new DatabaseError(
    'newer',
    `The CoAgent8 database "${file}" was written by a newer version of CoAgent8 (schema ${version}). Update CoAgent8 and restart the MCP client.`,
  );
}

/** The schema lacks steps that a read-only connection cannot apply. */
export function olderDatabase(file: string, version: number): DatabaseError {
  return new DatabaseError(
    'older',
    `The CoAgent8 database "${file}" still has the schema of an older version (${version}), and a read-only command cannot update it. Restart the MCP client so that its CoAgent8 server updates the database, then try again.`,
  );
}

/** An export to an older version has retired the database. It can still run, have stopped in between, or be taken back later. */
export function retiredDatabase(file: string): DatabaseError {
  return new DatabaseError(
    'retired',
    `An export to an older version of CoAgent8 has taken the database "${file}" out of use. While the export runs, neither version can use the data: wait for its end. If it succeeded, continue with that older version. If it failed and was taken back, try again. If it was interrupted, repeat it with 'coagent8 data export --to-0.8 --data-dir="${path.dirname(file)}"'.`,
  );
}

/** There is no database, and this call must not create one. */
export function missingDatabase(file: string, cause?: unknown): DatabaseError {
  return new DatabaseError(
    'missing',
    `The CoAgent8 database "${file}" does not exist. Check that coagent8_DIR names the right data directory; if the file was deleted or moved, restore it.`,
    { cause },
  );
}

/** The write-ahead log is there without its database, so the database was removed. */
export function lostDatabase(file: string): DatabaseError {
  return new DatabaseError(
    'missing',
    `The CoAgent8 database "${file}" is missing, but its log "${file}-wal" is still there. No new database was created. If you moved the file, put this same file back next to its log. Otherwise move the -wal and -shm files away first, then copy a backup to its place or start with empty data.`,
  );
}

/** The open connection no longer writes to the file that others find at the path. */
export function movedDatabase(file: string, cause?: unknown): DatabaseError {
  return new DatabaseError(
    'missing',
    `The CoAgent8 database "${file}" was moved, deleted or replaced while it was open. Nothing more is saved to the old file. A later call opens the file that is there by then. Only if you put another file in its place yourself, close every MCP client that runs CoAgent8 and move the -wal and -shm files of the old file away before you start them again.`,
    { cause },
  );
}

/** The user may not write the file or its directory. */
export function readOnlyDatabase(file: string, cause?: unknown): DatabaseError {
  return new DatabaseError(
    'read-only',
    `The CoAgent8 database "${file}" cannot be written. Give your user write permission for the file and its directory, or set coagent8_DIR to a directory you can write.`,
    { cause },
  );
}

/** The disk, the user's quota or the page limit of the database is used up. */
export function fullDatabase(file: string, cause?: unknown): DatabaseError {
  return new DatabaseError(
    'full',
    `There is no space left to write the CoAgent8 database "${file}": the disk is full or your quota is used up. Nothing was saved by this attempt. Free some disk space, then try again.`,
    { cause },
  );
}

/** The directory is shared over a network, where SQLite's shared memory does not work. */
export function networkDatabase(file: string, filesystem: string): DatabaseError {
  return new DatabaseError(
    'network',
    `The CoAgent8 database "${file}" would be in a network directory (${filesystem}), where several servers can damage it. Set coagent8_DIR to a directory on a local disk; to keep the sessions so far, close all clients and copy this directory there first.`,
  );
}

/** The SQLite of this Node.js is older than the accepted minimum. */
export function unsupportedNode(sqliteVersion: string | undefined): DatabaseError {
  return new DatabaseError(
    'unsupported-node',
    `CoAgent8 needs SQLite ${MIN_SQLITE_VERSION} or newer to store its data safely, and Node.js ${process.versions.node} has ${sqliteVersion ?? 'none'}. Install Node.js ${MIN_NODE_VERSION} or newer with SQLite ${MIN_SQLITE_VERSION} or newer, and restart the MCP client.`,
  );
}

/** Access failed in a way that no other failure names; `detail` says how. */
export function unavailableDatabase(file: string, detail: string, cause?: unknown): DatabaseError {
  return new DatabaseError(
    'unavailable',
    `The CoAgent8 database "${file}" cannot be opened, read or written (${detail}). Check the disk and that the directory exists and is accessible, then try again.`,
    { cause },
  );
}

/** An error `node:sqlite` raises for a SQLite result code. */
export interface SqliteError extends Error {
  /** The extended result code; its low byte is the primary one (https://www.sqlite.org/rescode.html). */
  errcode: number;
}

/** Whether SQLite raised the error. */
export function isSqliteError(err: unknown): err is SqliteError {
  return err instanceof Error && (err as NodeJS.ErrnoException).code === 'ERR_SQLITE_ERROR' && 'errcode' in err;
}

/**
 * Whether another connection was in the way, so that the same step can succeed later.
 * @remarks `SQLITE_PROTOCOL` (15) is a lost race for the locks of the write-ahead log.
 */
export function isBusy(err: unknown): boolean {
  return isSqliteError(err) && [5, 15].includes(err.errcode & 0xff);
}

/** Whether the file system refused to store more: the disk is full or the quota is used up. */
export function isNoSpace(err: unknown): boolean {
  return ['ENOSPC', 'EDQUOT'].includes((err as NodeJS.ErrnoException).code ?? '');
}

/**
 * Gives an error of SQLite or the file system its defined form.
 * @param err - The thrown value.
 * @param file - The database file.
 * @returns A {@link DatabaseError} for a file system error and for the SQLite result codes mapped
 * here; otherwise `err` itself, such as any other SQLite error or an error of the caller.
 */
export function toDatabaseError(err: unknown, file: string): unknown {
  if (isSqliteError(err)) {
    switch (err.errcode & 0xff) {
      case 8: // SQLITE_READONLY
        // SQLITE_READONLY_DBMOVED: the file was moved or deleted under the open connection.
        return err.errcode === 1032 ? movedDatabase(file, err) : readOnlyDatabase(file, err);
      case 11: // SQLITE_CORRUPT
      case 26: // SQLITE_NOTADB
        return corruptDatabase(file, err);
      case 13: // SQLITE_FULL
        return fullDatabase(file, err);
      case 3: // SQLITE_PERM
      case 10: // SQLITE_IOERR
      case 14: // SQLITE_CANTOPEN
        return unavailableDatabase(file, `SQLite error ${err.errcode}: ${err.message}`, err);
      default:
        return err;
    }
  }
  if (err instanceof Error && 'syscall' in err) {
    const code = (err as NodeJS.ErrnoException).code ?? 'unknown error';
    if (['EACCES', 'EPERM', 'EROFS'].includes(code)) return readOnlyDatabase(file, err);
    if (isNoSpace(err)) return fullDatabase(file, err);
    return unavailableDatabase(file, code, err);
  }
  return err;
}
