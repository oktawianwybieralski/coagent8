/**
 * The file `migration.json` of a data directory: which migration moves which folders, and whether it is done or
 * its data was exported again.
 *
 * @remarks
 * It holds only what the disk cannot tell. Where an interrupted migration stopped is seen from the folders,
 * their backups and the database.
 *
 * @packageDocumentation
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { ToolError } from '../../contracts/error.js';
import { atomicWrite } from '../../storage/lock.js';
import { canonicalPath, isSameOrInside } from '../../workspace/identity.js';
import { isFolders, isObject, isText } from './entry.js';
import { readText } from './legacy-files.js';
import type { LegacyFolders } from './legacy.js';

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
  /** Absolute paths of the folders of 0.8, which hold a fence once they are moved; with `exported` those that got the data. */
  folders: LegacyFolders;
}

const MAX_BYTES = 64 * 1024;
const MIGRATION_ID = /^[\w-]{1,80}$/;

const fileIn = (dataDir: string) => path.join(dataDir, 'migration.json');

function isIntent(value: unknown): value is MigrationIntent {
  if (!isObject(value)) return false;
  const { schemaVersion, id, state, startedAt, exportedAt, previous, folders } = value;
  const isState = state === 'intent' || state === 'done' || (state === 'exported' && isText(exportedAt));
  return (
    schemaVersion === 1 &&
    isMigrationId(id) &&
    isState &&
    isText(startedAt) &&
    isFolders(folders) &&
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

/** Stores `migration.json`; it survives a power loss once the call returned. */
export function writeIntent(dataDir: string, intent: MigrationIntent): Promise<void> {
  return atomicWrite(fileIn(dataDir), `${JSON.stringify(intent, null, 2)}\n`, { isDurable: true });
}

export function removeIntent(dataDir: string): Promise<void> {
  return fs.rm(fileIn(dataDir), { force: true });
}

/** The real path of a folder that may not exist: two spellings of a shared folder have to give one lease and one backup. */
async function realLocation(location: string): Promise<string> {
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

/** Where the sessions folder of an intent is, also after its data directory was moved. */
export function sessionsDirOf(dataDir: string, { folders: { sessions, delegations } }: MigrationIntent): string {
  const before = path.dirname(delegations);
  return isSameOrInside(sessions, before) ? path.join(dataDir, path.relative(before, sessions)) : sessions;
}

/**
 * The folders a migration works on: those of its intent while they are in this data directory, otherwise the ones 0.8
 * uses for it.
 * @throws ToolError `PROTOCOL_ERROR` when the interrupted one belongs to another place: its folders can still be
 * in use there.
 */
export async function foldersOf(dataDir: string, sessionsDir: string, intent: MigrationIntent | null): Promise<LegacyFolders> {
  if (!intent) return oldFolders(dataDir, sessionsDir);
  const isHere = canonicalPath(path.dirname(intent.folders.delegations)) === canonicalPath(dataDir);
  if (isHere) return intent.folders;
  if (intent.state !== 'intent') return oldFolders(dataDir, sessionsDir);
  throw new ToolError(
    'PROTOCOL_ERROR',
    `The migration ${intent.id} in "${dataDir}" was interrupted while this data directory was at "${path.dirname(intent.folders.delegations)}". Nothing was changed. Move the directory back there and start again; if this one is a copy, make it again after the migration of the original has finished.`,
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
