/**
 * What is checked before a migration makes a lock file or anything else.
 *
 * @remarks
 * No lock is held, so another process can be moving the same folders meanwhile. A folder that disappears while its
 * size is taken therefore counts as nothing, and what is found here can be out of date.
 *
 * @packageDocumentation
 */
import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { ToolError } from '../../contracts/error.js';
import { DATABASE_FILE, assertLocal, hasDatabase } from '../../storage/database.js';
import { storageWait } from '../../storage/lock.js';
import { canonicalPath } from '../../workspace/identity.js';
import { fencesOf, isFolder, type FencedSource } from './fence.js';
import { currentIntent, foldersOf, sessionsDirOf, type MigrationIntent } from './intent.js';
import type { LegacyFolders } from './legacy.js';

/** The files of an import, and as much again for the database with its log. */
const SPACE_FACTOR = 2;
const MIB = 1024 * 1024;

/** The old folders that a new migration would read, and the bytes in them. */
export interface LegacySources {
  sources: Record<keyof LegacyFolders, FencedSource>;
  bytes: number;
}

/** What a migration finds before it takes its locks. */
export interface Preflight {
  intent: MigrationIntent | null;
  folders: LegacyFolders;
  /** Absent when no migration would begin: one goes on, is done, or is not asked for. */
  begins?: LegacySources;
}

/** The folders of a migration. After an export the user can have moved the sessions, so those of the intent do not count then. */
export const foldersFor = (dataDir: string, sessionsDir: string, intent: MigrationIntent | null): Promise<LegacyFolders> =>
  foldersOf(dataDir, sessionsDir, intent?.state === 'exported' ? null : intent);

/** The path itself, or the nearest directory above it that exists. */
async function existing(target: string): Promise<string> {
  const stats = await fs.stat(target).catch((err: NodeJS.ErrnoException) => {
    if (err.code === 'ENOENT') return null;
    throw err;
  });
  const parent = path.dirname(target);
  return stats || parent === target ? target : existing(parent);
}

/** @throws ToolError `PROCESS_ERROR`. On Windows only a refusal of the system at the first change tells that rights are missing. */
async function assertWritable(directory: string): Promise<void> {
  await fs.access(directory, fs.constants.W_OK | fs.constants.X_OK).catch((err: NodeJS.ErrnoException) => {
    throw new ToolError(
      'PROCESS_ERROR',
      `CoAgent8 cannot write to the directory "${directory}" (${err.code}), so it cannot move its data into the new database. Nothing was changed. Give your user write permission for this directory and try again.`,
      { cause: err },
    );
  });
}

async function sizeOf(folder: string): Promise<number> {
  // What cannot be listed or read is no matter of space: the import names it.
  const entries = await fs.readdir(folder, { recursive: true, withFileTypes: true }).catch(() => []);
  let bytes = 0;
  for (const entry of entries) {
    if (entry.isDirectory()) continue;
    const stats = await fs.stat(path.join(entry.parentPath, entry.name)).catch(() => null);
    if (stats?.isFile()) bytes += stats.size;
  }
  return bytes;
}

/** @throws ToolError `PROCESS_ERROR` when the disk has too little space for the import of so many bytes. */
async function assertSpace(directory: string, bytes: number): Promise<void> {
  // Some file systems do not tell their size, by an error or by 0 blocks.
  const disk = await fs.statfs(directory).catch(() => null);
  if (!disk?.blocks) return;
  const [free, needed] = [disk.bavail * disk.bsize, bytes * SPACE_FACTOR];
  if (free >= needed) return;
  throw new ToolError(
    'PROCESS_ERROR',
    `The disk of "${directory}" has ${Math.floor(free / MIB)} MiB of free space, and moving the data of CoAgent8 into the new database needs about ${Math.ceil(needed / MIB)} MiB. Nothing was changed. Free some disk space and try again.`,
  );
}

/**
 * Makes sure that the sessions are read from the folder they were exported to, as long as it is there.
 * @throws ToolError `PROTOCOL_ERROR` when 0.8 is to use another one: its sessions would be taken for all.
 */
export async function assertExportedSessions(dataDir: string, folders: LegacyFolders, previous: MigrationIntent): Promise<void> {
  const { sessions } = folders;
  const exported = sessionsDirOf(dataDir, previous);
  if (canonicalPath(exported) === canonicalPath(sessions) || !(await isFolder(exported))) return;
  const isFenced = await fencesOf(folders, { id: previous.id, dataDir, refusedMs: 0 }).sessions.stands();
  throw new ToolError(
    'PROTOCOL_ERROR',
    `The sessions of "${dataDir}" were exported to "${exported}", but the sessions folder is "${sessions}" now, so sessions would be left out. Nothing was changed. Set coagent8_SESSIONS_DIR to "${exported}" and start again${isFenced ? '' : `; or, to use the other folder, move the files of "${exported}" there and remove that folder, so that only one is left`}.`,
  );
}

/**
 * Looks at a data directory, changes nothing in it, and refuses a migration that could not succeed there.
 * @param isAfterExport - Whether data that was exported is to be taken back.
 * @throws DatabaseError `network`; ToolError when a directory cannot be written, the space is missing, the old folders
 * are none that can be moved, or exported sessions would be left out.
 */
export async function preflight(
  dataDir: string,
  sessionsDir: string,
  { isAfterExport = false, abortSignal }: { isAfterExport?: boolean; abortSignal?: AbortSignal } = {},
): Promise<Preflight> {
  const intent = await currentIntent(dataDir);
  const folders = await foldersFor(dataDir, sessionsDir, intent);
  const isExported = intent?.state === 'exported';
  if (intent?.state === 'done' || (isExported && !isAfterExport)) return { intent, folders };
  if (isExported) await assertExportedSessions(dataDir, folders, intent);
  const directory = await existing(dataDir);
  await assertLocal(path.join(dataDir, DATABASE_FILE), directory, storageWait({ abortSignal }));
  // A folder behind a link gets its fence and its backup beside the target.
  const parents = await Promise.all(Object.values(folders).map(folder => existing(path.dirname(folder))));
  for (const target of new Set([directory, ...parents])) await assertWritable(target);
  // An interrupted migration needs no space to be undone, and a published database has its data.
  if (intent?.state === 'intent' || (!isExported && (await hasDatabase(dataDir)))) return { intent, folders };
  const fences = fencesOf(folders, { id: randomUUID(), dataDir, refusedMs: 0 });
  // A backup from before the export is out of date.
  const since = isExported ? Date.parse(intent.exportedAt!) : undefined;
  const sources = {
    sessions: await fences.sessions.origin(since),
    delegations: await fences.delegations.origin(since),
    history: await fences.history.origin(since),
  };
  let bytes = 0;
  for (const { path: folder } of Object.values(sources)) bytes += await sizeOf(folder);
  await assertSpace(directory, bytes);
  return { intent, folders, begins: { sources, bytes } };
}
