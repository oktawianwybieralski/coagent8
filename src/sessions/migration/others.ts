/**
 * Sessions folders of 0.8 that are not the one in the data directory. A migration only reads them, since other data
 * directories can use them: their files stay, and nothing is written beside them.
 *
 * @packageDocumentation
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { ToolError } from '../../contracts/error.js';
import { canonicalPath, isSameOrInside } from '../../workspace/identity.js';
import { backupOf, isFolder, placeAt } from './fence.js';
import type { MigrationIntent } from './intent.js';
import { ownFolders } from './legacy.js';
import { dataCommand } from './texts.js';

/** Such a folder by its real path, and where its records are now. Without `path` it is not read again. */
export interface FoundSessions {
  folder: string;
  path?: string;
}

/** The real path of a folder that may not exist. */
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

/** A folder that another data directory moves is at its place neither as a folder nor as a fence for a moment (#521). */
const AWAY_MS = 2000;
const AWAY_PAUSE_MS = 50;

/** What is at the place of a folder that was away, once something is there or the time for that is over. */
async function placeAfterMove(folder: string): ReturnType<typeof placeAt> {
  const until = performance.now() + AWAY_MS;
  for (;;) {
    await delay(AWAY_PAUSE_MS);
    const place = await placeAt(folder);
    if (place !== 'nothing' || performance.now() >= until) return place;
  }
}

/** Whether a sessions folder is neither the own one of the data directory nor one of the noted ones. */
export const isUnknown = (dataDir: string, sessionsDir: string, noted: string[]): boolean =>
  ![ownFolders(dataDir).sessions, ...noted].some(folder => canonicalPath(folder) === canonicalPath(sessionsDir));

/** @throws ToolError `INPUT_LIMIT` when the sessions folder holds the data directory, or is in one of its own folders. */
function assertOnlySessions(dataDir: string, sessionsDir: string): void {
  const [data, sessions] = [dataDir, sessionsDir].map(canonicalPath);
  const own = Object.values(ownFolders(dataDir)).map(canonicalPath);
  if (!isSameOrInside(data, sessions) && !own.some(folder => isSameOrInside(sessions, folder))) return;
  throw new ToolError(
    'INPUT_LIMIT',
    `The sessions folder "${sessionsDir}" is the data directory "${dataDir}", contains it, or is part of another folder in it, so its files cannot be taken for sessions. Nothing was changed. Set coagent8_SESSIONS_DIR to a folder that holds only sessions, move the session files there, and start again.`,
  );
}

/**
 * The noted folders and the one that `sessionsDir` names. One that is named and does not exist is left out: 0.8 never used it.
 * A folder is read once, since the times of its files do not tell which state of a session was read.
 * @param intent - The migration that has begun or was exported, if any.
 * @param onAway - Called when nothing is at the place of a noted folder that is to be read, before it is looked for again.
 * @throws ToolError that names the folder, when one that is to be read cannot be, or has its records only in the database
 * of another data directory.
 */
export async function findOthers(
  dataDir: string,
  sessionsDir: string,
  intent: MigrationIntent | null,
  onAway: () => void = () => {},
): Promise<FoundSessions[]> {
  const noted = intent?.others ?? [];
  const read = intent?.state === 'intent' ? (intent.previous?.others ?? []) : noted;
  const isNew = isUnknown(dataDir, sessionsDir, noted);
  if (isNew) assertOnlySessions(dataDir, sessionsDir);
  const found: FoundSessions[] = [];
  for (const folder of [...noted, ...(isNew ? [await realLocation(sessionsDir)] : [])]) {
    if (read.includes(folder)) {
      found.push({ folder });
      continue;
    }
    const isPending = noted.includes(folder);
    let place = await placeAt(folder);
    if (isPending && place === 'nothing') {
      onAway();
      place = await placeAfterMove(folder);
    }
    const backup = typeof place === 'object' ? backupOf(folder, place.migration) : undefined;
    if (place === 'folder' || (backup && (await isFolder(backup)))) found.push({ folder, path: backup ?? folder });
    else if (backup) {
      throw new ToolError(
        'PROTOCOL_ERROR',
        `The sessions folder "${folder}" belongs to the data directory "${path.dirname(folder)}", which keeps its sessions in a database now, and there is no backup of the folder to read. Nothing was changed. Export that data directory first ('${dataCommand('export --to-0.8', path.dirname(folder))}')${isPending ? '' : ', or remove coagent8_SESSIONS_DIR to go on without these sessions'}.`,
      );
    } else if (isPending) {
      throw new ToolError(
        'PROTOCOL_ERROR',
        `The sessions folder "${folder}", which the interrupted migration of "${dataDir}" has to read, cannot be reached. Nothing was changed. Make it available again, for example by connecting its drive, and start again. If it is gone for good, create an empty folder there.`,
      );
    }
  }
  return found;
}

/** The folders to read. */
export const sessionsIn = (found: FoundSessions[]): string[] => found.flatMap(({ path: directory }) => directory ?? []);
