/**
 * One task where 0.8 keeps it, for a process that only reads and must not move the data.
 *
 * @packageDocumentation
 */
import path from 'node:path';
import { hasDatabase } from '../../storage/database.js';
import { BufferLimitError, readBoundedFileSync } from '../../storage/read.js';
import { DamagedRecordError } from '../record-store.js';
import { readIntent } from './intent.js';
import { RECORD_FILES } from './legacy-files.js';

/**
 * Whether to read from the folders of 0.8: before a migration has published the database, and after an export.
 * @throws ToolError `PROTOCOL_ERROR` when `migration.json` is not valid.
 */
export async function isInOldFolders(dataDir: string): Promise<boolean> {
  const state = (await readIntent(dataDir))?.state;
  // After an export the retired database can still be in its place; after a finished migration a missing one is lost.
  return state === 'exported' || (state !== 'done' && !(await hasDatabase(dataDir)));
}

/**
 * The stored value of a task, or undefined when there is none.
 * @param handle - A valid task handle, which becomes a part of the path.
 * @throws `DamagedRecordError` when its content cannot be interpreted, and the error of a refused read.
 */
export function readLegacyTask(dataDir: string, handle: string): unknown {
  const { extension, limit } = RECORD_FILES.tasks;
  try {
    return JSON.parse(readBoundedFileSync(path.join(dataDir, 'delegations', `${handle}${extension}`), limit));
  } catch (err) {
    const { code } = err as NodeJS.ErrnoException;
    // A file is in the place of a folder that was moved.
    if (code === 'ENOENT' || code === 'ENOTDIR') return undefined;
    if (err instanceof SyntaxError || err instanceof BufferLimitError) throw new DamagedRecordError(`record ${handle}`, err);
    throw err;
  }
}
