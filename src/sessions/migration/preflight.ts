/**
 * What is checked before a migration makes a lock file or anything else, and again under the lock.
 *
 * @remarks
 * Without the lock another process can be moving the same folders meanwhile. A folder that disappears while its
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
import { fencesOf, isFolder, type FencedSource } from './fence.js';
import { currentIntent, type MigrationIntent } from './intent.js';
import { ownFolders, type LegacyFolders } from './legacy.js';
import { findOthers, type FoundSessions } from './others.js';
import { assertNoTurns } from './running-work.js';

/** The files of an import, and as much again for the database with its log. */
const SPACE_FACTOR = 2;
const MIB = 1024 * 1024;

/** The own folders that a new migration would read, and the bytes in everything it reads. */
export interface LegacySources {
  sources: Record<keyof LegacyFolders, FencedSource>;
  bytes: number;
}

/** What a migration finds before it changes anything. */
export interface Preflight {
  intent: MigrationIntent | null;
  /** The other sessions folders it has to read; none when no import would follow. */
  others: FoundSessions[];
  /** Absent when no migration would begin: one goes on, is done, or is not asked for. */
  begins?: LegacySources;
}

/** @throws ToolError when an own folder is a link: a copy of the data directory would share its target. */
async function assertNoLinks(dataDir: string): Promise<void> {
  for (const folder of Object.values(ownFolders(dataDir))) {
    const stats = await fs.lstat(folder).catch((err: NodeJS.ErrnoException) => {
      if (err.code === 'ENOENT') return null;
      throw err;
    });
    if (!stats?.isSymbolicLink()) continue;
    throw new ToolError(
      'PROTOCOL_ERROR',
      `"${folder}" is a link, and CoAgent8 moves only folders that are in the data directory itself. Nothing was changed. Put the real folder in its place and start again.`,
    );
  }
}

/** @throws ToolError when nothing is left of a folder that was there when the interrupted migration began. */
async function assertNoneLost(dataDir: string, { id, existing = [], previous }: MigrationIntent): Promise<void> {
  const fences = fencesOf(dataDir, id);
  for (const name of existing) {
    const fence = fences[name];
    if ((await isFolder(fence.folder)) || (await isFolder(fence.backup))) continue;
    if (!(await fence.isOwn()) && (await fence.origin(!previous)).isPresent) continue;
    throw new ToolError(
      'PROTOCOL_ERROR',
      `The folder "${fence.folder}" was there when the migration ${id} began, and now neither it nor its backup is. Nothing was changed. If this data directory is a copy, it was made while the migration ran: make it again. Otherwise put the folder or its backup "${fence.backup}" back and start again.`,
    );
  }
}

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
 * Looks at a data directory, changes nothing in it, and refuses a migration that could not succeed there.
 * @param isAfterExport - Whether data that was exported is to be taken back.
 * @throws DatabaseError `network`; ToolError when the directory cannot be written, the space is missing, an own folder is
 * none that can be moved, or another sessions folder cannot be read or has running work.
 */
export async function preflight(
  dataDir: string,
  sessionsDir: string,
  { isAfterExport = false, abortSignal }: { isAfterExport?: boolean; abortSignal?: AbortSignal } = {},
): Promise<Preflight> {
  await assertNoLinks(dataDir);
  const intent = await currentIntent(dataDir);
  const isExported = intent?.state === 'exported';
  if (intent?.state === 'done' || (isExported && !isAfterExport)) return { intent, others: [] };
  const directory = await existing(dataDir);
  await assertLocal(path.join(dataDir, DATABASE_FILE), directory, storageWait({ abortSignal }));
  await assertWritable(directory);
  if (!isExported && (await hasDatabase(dataDir))) return { intent, others: [] };
  const isResumed = intent?.state === 'intent';
  if (isResumed) await assertNoneLost(dataDir, intent);
  const others = await findOthers(dataDir, sessionsDir, intent?.others ?? [], isResumed);
  await assertNoTurns(others);
  // An interrupted migration needs no space to be undone.
  if (isResumed) return { intent, others };
  const fences = fencesOf(dataDir, randomUUID());
  const sources = {
    sessions: await fences.sessions.origin(!isExported),
    delegations: await fences.delegations.origin(!isExported),
    history: await fences.history.origin(!isExported),
  };
  let bytes = 0;
  for (const folder of [...Object.values(sources), ...others].map(source => source.path)) if (folder) bytes += await sizeOf(folder);
  await assertSpace(directory, bytes);
  return { intent, others, begins: { sources, bytes } };
}
