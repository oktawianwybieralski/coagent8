/**
 * The file `migration.json` of a data directory: which migration moves its data, and whether that is done or
 * the data was exported again.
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
import { areOthers, isMigrationId, isObject, isText } from './entry.js';
import { readText } from './legacy-files.js';
import { FOLDERS, fencesOf, isAnyMoved, isFolder, isThere } from './fence.js';
import type { LegacyFolders } from './legacy.js';
import { isReport, type MigrationReport } from './report.js';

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
  /** The own folders that had content when the migration began: one of which nothing is left is an error, and no empty one. */
  existing?: (keyof LegacyFolders)[];
  /** The real paths of the other sessions folders. With `intent` and no database, those that `previous` lacks are still to be read. */
  others: string[];
  /** What the migration took over and found, from its end on. */
  report?: MigrationReport;
}

/** A report names up to 50 files, each with up to 255 characters that JSON can write as six bytes. */
const MAX_BYTES = 512 * 1024;

const fileIn = (dataDir: string) => path.join(dataDir, 'migration.json');

function isIntent(value: unknown): value is MigrationIntent {
  if (!isObject(value)) return false;
  const { schemaVersion, id, state, startedAt, exportedAt, previous, existing, others, report } = value;
  const isState = state === 'intent' || state === 'done' || (state === 'exported' && isText(exportedAt));
  return (
    schemaVersion === 1 &&
    isMigrationId(id) &&
    isState &&
    isText(startedAt) &&
    areOthers(others) &&
    (existing === undefined || (Array.isArray(existing) && existing.every(name => FOLDERS.includes(name as keyof LegacyFolders)))) &&
    (report === undefined || isReport(report)) &&
    (previous === undefined || (isIntent(previous) && previous.state === 'exported'))
  );
}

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
 * that export. Its undo leaves the file like this when the disk is too full to write it.
 */
export async function currentIntent(dataDir: string): Promise<MigrationIntent | null> {
  const intent = await readIntent(dataDir);
  if (intent?.state !== 'intent' || !intent.previous || (await hasDatabase(dataDir))) return intent;
  const fences = fencesOf(dataDir, intent.id);
  if (await isAnyMoved(fences)) return intent;
  // In a copy that was made during the move, a folder can be missing without a trace.
  for (const name of intent.existing ?? []) if (!(await isThere(fences[name].folder))) return intent;
  return intent.previous;
}

/** Whether an unfinished migration has moved the task records away, so that nobody finds one now. */
export async function areTasksOnTheWay(dataDir: string): Promise<boolean> {
  if ((await readIntent(dataDir))?.state !== 'intent' || (await hasDatabase(dataDir))) return false;
  return !(await isFolder(path.join(dataDir, 'delegations')));
}

/** Stores `migration.json`; it survives a power loss once the call returned. */
export function writeIntent(dataDir: string, intent: MigrationIntent): Promise<void> {
  return atomicWrite(fileIn(dataDir), `${JSON.stringify(intent, null, 2)}\n`, { isDurable: true });
}

export function removeIntent(dataDir: string): Promise<void> {
  return fs.rm(fileIn(dataDir), { force: true });
}
