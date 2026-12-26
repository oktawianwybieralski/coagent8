/**
 * What the published database of a data directory says about the migration that filled it.
 *
 * @packageDocumentation
 */
import path from 'node:path';
import { ToolError } from '../../contracts/error.js';
import { DatabaseError } from '../../storage/database-error.js';
import { DATABASE_FILE, hasDatabase, openDatabase, type OpenDatabaseOptions } from '../../storage/database.js';
import { readMigrationEntry, type MigrationEntry } from './entry.js';
import { FOLDERS, fencesOf, isAnyMoved, isFolder, type Fences } from './fence.js';
import { foldersOf, isMigrationId, isWithin, readIntent, type MigrationIntent } from './intent.js';
import type { LegacyFolders } from './legacy.js';

/** How the database is opened; with `inspect` nothing is changed by it. */
export type Look = Pick<OpenDatabaseOptions, 'abortSignal' | 'inspect'>;

/** The entry of the database: null when it has none, undefined when there is no database. */
async function publishedEntry(dataDir: string, intent: MigrationIntent | null, look?: Look): Promise<MigrationEntry | null | undefined> {
  if (!(await hasDatabase(dataDir))) return undefined;
  const database = await openDatabase(dataDir, { create: false, ...look }).catch((err: unknown) => {
    if (!(err instanceof DatabaseError) || err.failure !== 'retired') throw err;
    // While `migration.json` says that the migration has not finished, an export is refused.
    const advice =
      intent?.state === 'intent'
        ? `Neither version can use this data now, and nothing was changed. The database "${path.join(dataDir, DATABASE_FILE)}" still has all of it, so keep that file.`
        : 'Repeat the export: it goes on from there. Until then neither version can use this data.';
    throw new ToolError(
      'PROTOCOL_ERROR',
      `The export of the data in "${dataDir}" to the files of 0.8 has begun and did not finish. ${advice}`,
      { cause: err },
    );
  });
  try {
    return readMigrationEntry(database);
  } finally {
    database.close();
  }
}

/**
 * The entry of the database that this data directory has from its migration.
 * @param intent - What `migration.json` says; an export that is taken back counts as none.
 * @returns Undefined when there is no database and none is missing.
 * @throws ToolError `PROTOCOL_ERROR` when the database is lost, is not the one of the migration or does not say whose it is.
 */
export async function ownEntry(
  dataDir: string,
  folders: LegacyFolders,
  intent: MigrationIntent | null,
  look?: Look,
): Promise<MigrationEntry | undefined> {
  const file = path.join(dataDir, DATABASE_FILE);
  const entry = await publishedEntry(dataDir, intent, look);
  if (entry === undefined) {
    if (intent?.state !== 'done') return undefined;
    throw new ToolError(
      'PROTOCOL_ERROR',
      `The data in "${dataDir}" was moved to coagent8.db by the migration ${intent.id}, as migration.json says, but coagent8.db is gone. No new database was created. Restore coagent8.db together with its -wal and -shm files, if there are any. The files as they were before the migration can still be in the folders whose names end in ".backup-0.8-${intent.id}".`,
    );
  }
  if (!entry || !isMigrationId(entry.id)) {
    throw new ToolError(
      'PROTOCOL_ERROR',
      `The database "${file}" does not say which migration filled it, so CoAgent8 does not know whether it has the data of the old folders, and changed nothing. Close every MCP client that runs CoAgent8 and move the database away together with its -wal and -shm files and migration.json; the next start then creates it from the old folders or their backups.`,
    );
  }
  if (
    intent &&
    intent.id !== entry.id &&
    (intent.state === 'done' || (await isAnyMoved(fencesOf(folders, { id: intent.id, dataDir, refusedMs: 0 }))))
  ) {
    throw new ToolError(
      'PROTOCOL_ERROR',
      `The database "${file}" belongs to the migration ${entry.id}, but migration.json and the backups of the old folders belong to ${intent.id}. Nothing was changed. Put the database of that migration back, or move this one away together with its -wal and -shm files, and start again.`,
    );
  }
  return entry;
}

/** The folders that a finished migration keeps a fence at. One outside that nothing connects with it can be in use by another data directory. */
export async function fencedFolders(dataDir: string, fences: Fences): Promise<(keyof LegacyFolders)[]> {
  const names: (keyof LegacyFolders)[] = [];
  for (const name of FOLDERS) if (isWithin(dataDir, fences[name].folder) || (await fences[name].isMoved())) names.push(name);
  return names;
}

/** Those of them that an old server created again, because somebody deleted the fence. */
export async function recreatedFolders(dataDir: string, fences: Fences): Promise<(keyof LegacyFolders)[]> {
  const names: (keyof LegacyFolders)[] = [];
  for (const name of await fencedFolders(dataDir, fences)) if (await isFolder(fences[name].folder)) names.push(name);
  return names;
}

/** The entry of a migration that is done and whose fences stand; undefined when there is something to do. */
export async function settledEntry(dataDir: string, sessionsDir: string, look?: Look): Promise<MigrationEntry | undefined> {
  const intent = await readIntent(dataDir);
  if (intent?.state !== 'done') return undefined;
  // An error says nothing yet: another process can work on the data, which the locks tell.
  const entry = await publishedEntry(dataDir, intent, look).catch(() => undefined);
  if (entry?.id !== intent.id) return undefined;
  const folders = await foldersOf(dataDir, sessionsDir, intent);
  const fences = fencesOf(folders, { id: intent.id, dataDir, refusedMs: 0 });
  for (const name of FOLDERS) {
    const fence = fences[name];
    const isOwn = isWithin(dataDir, folders[name]);
    if (isOwn ? !(await fence.stands()) : await fence.isBrokenMove()) return undefined;
  }
  return entry;
}
