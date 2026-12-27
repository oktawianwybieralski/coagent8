/**
 * The file `migration.json` of a data directory: which migration moves which folders, and whether it is done or
 * its data was exported again.
 *
 * @remarks
 * Of the progress it holds only what the disk cannot tell. Where an interrupted migration stopped is seen from the folders,
 * their backups and the database.
 *
 * @packageDocumentation
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { ToolError } from '../../contracts/error.js';
import { hasDatabase } from '../../storage/database.js';
import { atomicWrite } from '../../storage/lock.js';
import { canonicalPath, isSameOrInside } from '../../workspace/identity.js';
import { isFolders, isObject, isText } from './entry.js';
import { readText } from './legacy-files.js';
import { fencesOf, isAnyMoved, isFolder, type Fence } from './fence.js';
import type { LegacyFolders } from './legacy.js';
import { isReport, type MigrationReport } from './report.js';

/** A folder, and the real path that the data directory had when it was noted. */
export interface NotedFolder {
  folder: string;
  dataDirectory: string;
}

/** What `migration.json` says. */
export interface MigrationIntent {
  schemaVersion: 1;
  /** The migration; it is part of the names of the backups. */
  id: string;
  /**
   * `intent` from before the first folder is moved, `done` once the database is published, `exported` once the
   * folders are back with the data of the database.
   */
  state: 'intent' | 'done' | 'exported';
  startedAt: string;
  finishedAt?: string;
  /** Time of the export, with `exported`. */
  exportedAt?: string;
  /** The exported state this migration takes back; its undo returns to that. */
  previous?: MigrationIntent;
  /**
   * The real path of the data directory. Without it, the parent of `delegations` counts as that, which is wrong when
   * that folder is a link.
   */
  dataDirectory?: string;
  /** Absolute paths of the folders of 0.8, which hold a fence once they are moved; with `exported` those that got the data. */
  folders: LegacyFolders;
  /** Every sessions folder that a migration or an export used, since backups can be beside each; {@link writeIntent} adds to it. */
  sessionsFolders?: NotedFolder[];
  /** What the migration took over and found, from its end on. */
  report?: MigrationReport;
}

/** A report names up to 50 files, each with up to 255 characters that JSON can write as six bytes. */
const MAX_BYTES = 512 * 1024;
const MIGRATION_ID = /^[\w-]{1,80}$/;

const fileIn = (dataDir: string) => path.join(dataDir, 'migration.json');

const isAbsolute = (value: unknown) => isText(value) && path.isAbsolute(value);
const isNoted = (value: unknown) => isObject(value) && isAbsolute(value.folder) && isAbsolute(value.dataDirectory);

function isIntent(value: unknown): value is MigrationIntent {
  if (!isObject(value)) return false;
  const { schemaVersion, id, state, startedAt, exportedAt, previous, dataDirectory, folders, sessionsFolders, report } = value;
  const isState = state === 'intent' || state === 'done' || (state === 'exported' && isText(exportedAt));
  return (
    schemaVersion === 1 &&
    isMigrationId(id) &&
    isState &&
    isText(startedAt) &&
    isFolders(folders) &&
    (dataDirectory === undefined || isAbsolute(dataDirectory)) &&
    (sessionsFolders === undefined || (Array.isArray(sessionsFolders) && sessionsFolders.every(isNoted))) &&
    (report === undefined || isReport(report)) &&
    (previous === undefined || (isIntent(previous) && previous.state === 'exported'))
  );
}

/** Whether a text can stand in the name of a backup. */
export const isMigrationId = (value: unknown): value is string => typeof value === 'string' && MIGRATION_ID.test(value);

/**
 * Reads `migration.json`.
 * @returns Its content, or null when there is none.
 * @throws ToolError `PROTOCOL_ERROR` when it is not valid or cannot be read.
 */
export async function readIntent(dataDir: string): Promise<MigrationIntent | null> {
  const file = fileIn(dataDir);
  const text = await readText(file, MAX_BYTES);
  if (text === undefined) return null;
  let intent: unknown;
  try {
    intent = text === null ? undefined : JSON.parse(text);
  } catch {
    intent = undefined;
  }
  if (isIntent(intent)) return intent;
  throw new ToolError(
    'PROTOCOL_ERROR',
    `The file "${file}" is not valid, so CoAgent8 does not know which migration of the data it belongs to and changed nothing. Close every MCP client that runs CoAgent8, move this file away and start one of them again: it finds the backups of the folders by their names.`,
  );
}

/**
 * What the data directory is at: `migration.json`, but a migration after an export that has moved nothing counts as
 * that export. Its undo leaves the file like this when the disk is too full to write it. In a data directory that was
 * moved since, the paths of the intent do not tell what has moved, so it stays the intent.
 */
export async function currentIntent(dataDir: string): Promise<MigrationIntent | null> {
  const intent = await readIntent(dataDir);
  if (intent?.state !== 'intent' || !intent.previous || !isMadeHere(dataDir, intent) || (await hasDatabase(dataDir))) return intent;
  const fences = fencesOf(intent.folders, { id: intent.id, dataDir, refusedMs: 0 });
  return (await isAnyMoved(fences)) ? intent : intent.previous;
}

/** Whether an unfinished migration has moved the task records away, so that nobody finds one now. */
export async function areTasksOnTheWay(dataDir: string): Promise<boolean> {
  if ((await readIntent(dataDir))?.state !== 'intent' || (await hasDatabase(dataDir))) return false;
  return !(await isFolder(path.join(dataDir, 'delegations')));
}

/** Stores `migration.json` with the sessions folders of the one before; it survives a power loss once the call returned. */
export async function writeIntent(dataDir: string, intent: MigrationIntent): Promise<void> {
  const content = { ...intent, sessionsFolders: notesOf(await readIntent(dataDir), intent) };
  return atomicWrite(fileIn(dataDir), `${JSON.stringify(content, null, 2)}\n`, { isDurable: true });
}

export function removeIntent(dataDir: string): Promise<void> {
  return fs.rm(fileIn(dataDir), { force: true });
}

/** The real path of a folder that may not exist: two spellings of a shared folder have to give one lock and one backup. */
export async function realLocation(location: string): Promise<string> {
  const absolute = path.resolve(location);
  try {
    return await fs.realpath(absolute);
  } catch (err) {
    const parent = path.dirname(absolute);
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT' || parent === absolute) throw err;
    return path.join(await realLocation(parent), path.basename(absolute));
  }
}

/** Whether `inner` is `outer` or lies in it. */
export const isWithin = (outer: string, inner: string): boolean => isSameOrInside(canonicalPath(inner), canonicalPath(outer));

const dataDirectoryOf = ({ dataDirectory, folders }: MigrationIntent) => dataDirectory ?? path.dirname(folders.delegations);

/** Whether the intent names this data directory, which can have been moved or copied since. */
const isMadeHere = (dataDir: string, intent: MigrationIntent) => canonicalPath(dataDirectoryOf(intent)) === canonicalPath(dataDir);

const sessionsIn = (intent: MigrationIntent): NotedFolder => ({ folder: intent.folders.sessions, dataDirectory: dataDirectoryOf(intent) });

/** Where a noted folder is now: one in the data directory was moved with it. */
const placeOf = (dataDir: string, { folder, dataDirectory }: NotedFolder): string =>
  isSameOrInside(folder, dataDirectory) ? path.join(dataDir, path.relative(dataDirectory, folder)) : folder;

/** Where the sessions folder of an intent is, also after its data directory was moved. */
export const sessionsDirOf = (dataDir: string, intent: MigrationIntent): string => placeOf(dataDir, sessionsIn(intent));

/** The sessions folders that these intents used, the first note of each: a copy that notes one again is not its owner. */
export function notesOf(...intents: (MigrationIntent | null)[]): NotedFolder[] {
  const notes = new Map<string, NotedFolder>();
  for (const intent of intents) {
    for (const note of intent ? [...(intent.sessionsFolders ?? []), sessionsIn(intent)] : []) {
      if (!notes.has(note.folder)) notes.set(note.folder, note);
    }
  }
  return [...notes.values()];
}

/** Where the noted folders are now. */
export const placesOf = (dataDir: string, notes: NotedFolder[]): string[] => notes.map(note => placeOf(dataDir, note));

/**
 * Whether a sessions folder, and what is beside it, is of this data directory: the folder is in it, its fence names it, or
 * the folder was noted while the data directory was here. Nothing is written, moved or removed at another one. After a
 * move and in a copy the fence and the note name the other path. A fence of this migration that does so counts more than
 * the note.
 * @param id - The migration whose fence counts (default: any).
 */
export async function isOwnPlace(dataDir: string, fence: Fence, notes: NotedFolder[], id?: string): Promise<boolean> {
  if (isWithin(dataDir, fence.folder) || (await fence.isOfThisDirectory(id))) return true;
  const [place, here] = [fence.folder, dataDir].map(canonicalPath);
  const isNoted = notes.some(note => canonicalPath(placeOf(dataDir, note)) === place && canonicalPath(note.dataDirectory) === here);
  return isNoted && !(await fence.isOwn());
}

/**
 * The folders a migration works on: those of its intent while that names this data directory, otherwise the ones 0.8
 * uses for it.
 * @throws ToolError `PROTOCOL_ERROR` when the interrupted one belongs to another place: its folders can still be
 * in use there.
 */
export async function foldersOf(dataDir: string, sessionsDir: string, intent: MigrationIntent | null): Promise<LegacyFolders> {
  if (!intent) return oldFolders(dataDir, sessionsDir);
  if (isMadeHere(dataDir, intent)) return intent.folders;
  if (intent.state !== 'intent') return oldFolders(dataDir, sessionsDir);
  throw new ToolError(
    'PROTOCOL_ERROR',
    `The migration ${intent.id} in "${dataDir}" was interrupted while this data directory was at "${dataDirectoryOf(intent)}". Nothing was changed. Move the directory back there and start again; if this one is a copy, make it again after the migration of the original has finished.`,
  );
}

/**
 * The folders in which 0.8 keeps the state of a data directory.
 * @throws ToolError `INPUT_LIMIT` when the sessions folder cannot be moved on its own.
 */
async function oldFolders(dataDir: string, sessionsDir: string): Promise<LegacyFolders> {
  const [sessions, delegations, history] = await Promise.all(
    [sessionsDir, path.join(dataDir, 'delegations'), path.join(dataDir, 'history')].map(realLocation),
  );
  const holdsOther = [dataDir, delegations, history].some(other => isWithin(sessions, other));
  if (holdsOther || [delegations, history].some(other => isWithin(other, sessions))) {
    throw new ToolError(
      'INPUT_LIMIT',
      `The sessions folder "${sessions}" is the data directory "${dataDir}", contains it, or is part of another folder in it, so its files cannot be moved into the new database. Nothing was changed. Set coagent8_SESSIONS_DIR to a folder that holds only sessions, move the session files there, and start again.`,
    );
  }
  return { sessions, delegations, history };
}
