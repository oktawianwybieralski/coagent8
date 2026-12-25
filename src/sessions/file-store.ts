/**
 * State as files: one JSON file for each record, with its own lock, and the files of the history. The
 * migration (#383) removes this store.
 *
 * @packageDocumentation
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { atomicWrite } from '../storage/lock.js';
import { readBoundedFileSync } from '../storage/read.js';
import { getSessionsDir } from './activity.js';
import { openFileHistory } from './history/file-store.js';
import { isRootHandle, isTaskHandle, sanitizeHandle } from './identity.js';
import { filePlace } from './record-update.js';
import { DamagedRecordError, type AgingRecordTable, type StateStore } from './record-store.js';

/** Bounds reading a damaged file: a task result is bounded by the tools' output limits, a root by its calls. */
const MAX_FILE_BYTES = 8 * 1024 * 1024;

/** How the records of one kind are named as files, and how long one can be. */
export interface RecordFiles {
  extension: string;
  isHandle: (handle: string) => boolean;
  /** Longest file that is read. */
  limit: number;
}

/** The files of each kind of record; a handle and the extension make a name. */
export const RECORD_FILES = {
  sessions: { extension: '.json', isHandle: handle => sanitizeHandle(handle) !== null, limit: 64 * 1024 },
  tasks: { extension: '.json', isHandle: isTaskHandle, limit: MAX_FILE_BYTES },
  roots: { extension: '.json', isHandle: isRootHandle, limit: MAX_FILE_BYTES },
  claims: { extension: '.json.starting', isHandle: isTaskHandle, limit: 1024 },
} satisfies Record<string, RecordFiles>;

interface FileTable extends RecordFiles {
  directory: () => string;
  /** Error codes that mean there is no record. */
  absent?: readonly string[];
}

function fileTable({ directory, extension, isHandle, limit, absent = ['ENOENT'] }: FileTable): AgingRecordTable {
  const fileOf = (handle: string) => path.join(directory(), `${handle}${extension}`);
  /** A group can hold any text, also a path, so its lock is named by a digest. */
  const groupLock = (group: string) =>
    path.join(directory(), `group-${crypto.createHash('sha256').update(group).digest('hex').slice(0, 32)}`);
  const writtenAt = (handle: string) => fs.statSync(fileOf(handle), { throwIfNoEntry: false })?.mtimeMs;
  const handles = () => {
    let names: string[];
    try {
      names = fs.readdirSync(directory());
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw err;
    }
    return names
      .filter(name => name.endsWith(extension))
      .map(name => name.slice(0, -extension.length))
      .filter(isHandle);
  };
  const read = (handle: string): unknown => {
    try {
      return JSON.parse(readBoundedFileSync(fileOf(handle), limit));
    } catch (err) {
      if (absent.includes((err as NodeJS.ErrnoException).code ?? '')) return undefined;
      throw new DamagedRecordError(`record ${handle}`, err);
    }
  };
  const isWrittenUntil = (handle: string, time: number): boolean => {
    try {
      return (writtenAt(handle) ?? Infinity) <= time;
    } catch {
      return true;
    }
  };
  return {
    directory,
    has: handle => fs.existsSync(fileOf(handle)),
    read,
    entries: () => handles().map(handle => ({ handle, name: `${handle}${extension}`, read: () => read(handle) })),
    write: (handle, record) => atomicWrite(fileOf(handle), JSON.stringify(record)),
    remove: handle => fsp.rm(fileOf(handle), { force: true }),
    place: (handle, group) => filePlace(fileOf(handle), group === undefined ? undefined : groupLock(group)),
    writtenAt,
    writtenUntil: time => handles().filter(handle => isWrittenUntil(handle, time)),
  };
}

/** The files of a data directory; the sessions folder can be elsewhere (`coagent8_SESSIONS_DIR`). */
export function openFileStore(dataDir: string): StateStore {
  const delegations = path.join(dataDir, 'delegations');
  return {
    sessions: fileTable({ ...RECORD_FILES.sessions, directory: getSessionsDir }),
    tasks: fileTable({
      ...RECORD_FILES.tasks,
      directory: () => delegations,
      // The data directory itself may be what failed: an end note then answers for the record.
      absent: ['ENOENT', 'ENOTDIR'],
    }),
    roots: fileTable({ ...RECORD_FILES.roots, directory: () => path.join(delegations, 'roots') }),
    claims: fileTable({ ...RECORD_FILES.claims, directory: () => delegations }),
    history: openFileHistory(),
    eraseRemoved: () => Promise.resolve(true),
    // Each record has a file and a lock of its own.
    isStoreFailure: () => false,
    close: () => {},
  };
}
