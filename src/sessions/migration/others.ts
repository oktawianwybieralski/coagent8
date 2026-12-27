/**
 * Sessions folders of 0.8 that are not the one in the data directory. A migration only reads them, since other data
 * directories can use them: their files stay, and nothing is written beside them.
 *
 * @packageDocumentation
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { ToolError } from '../../contracts/error.js';
import { canonicalPath, isSameOrInside } from '../../workspace/identity.js';
import type { OtherSessions } from './entry.js';
import { backupOf, isFolder, placeAt } from './fence.js';
import { ownFolders, type MoreSessions } from './legacy.js';
import { dataCommand } from './texts.js';

/** Such a folder, and where its records are now. Without `path` it is passed over: it was read before, and is not there. */
export interface FoundSessions extends OtherSessions {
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

const isSame = (one: string, other: string) => canonicalPath(one) === canonicalPath(other);

/** Whether a sessions folder is neither the own one of the data directory nor one of the noted ones. */
export const isUnknown = (dataDir: string, sessionsDir: string, noted: OtherSessions[]): boolean =>
  ![ownFolders(dataDir).sessions, ...noted.map(({ folder }) => folder)].some(folder => isSame(folder, sessionsDir));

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
 * @param isResumed - Whether the notes are those of an interrupted migration. It has to read each of them that no earlier
 * one has read.
 * @throws ToolError that names the folder, when it cannot be read, or when one that is named or was never read has its records only in the
 * database of another data directory.
 */
export async function findOthers(
  dataDir: string,
  sessionsDir: string,
  noted: OtherSessions[],
  isResumed: boolean,
): Promise<FoundSessions[]> {
  const isNew = isUnknown(dataDir, sessionsDir, noted);
  if (isNew) assertOnlySessions(dataDir, sessionsDir);
  const found: FoundSessions[] = [];
  for (const other of [...noted, ...(isNew ? [{ folder: await realLocation(sessionsDir) } as OtherSessions] : [])]) {
    const { folder, readAt } = other;
    const isPending = isResumed && !readAt && noted.includes(other);
    const place = await placeAt(folder);
    const backup = typeof place === 'object' ? backupOf(folder, place.migration) : undefined;
    if (place === 'folder' || (backup && (await isFolder(backup)))) found.push({ ...other, path: backup ?? folder });
    else if (backup && (!readAt || isSame(folder, sessionsDir))) {
      throw new ToolError(
        'PROTOCOL_ERROR',
        `The sessions in "${folder}" were moved into the database of the data directory "${path.dirname(folder)}", and their backup is gone, so they are only there. Nothing was changed. Export that data directory first ('${dataCommand('export --to-0.8', path.dirname(folder))}')${isPending ? '' : ', or remove coagent8_SESSIONS_DIR to go on without these sessions'}.`,
      );
    } else if (isPending) {
      throw new ToolError(
        'PROTOCOL_ERROR',
        `The sessions folder "${folder}", which the interrupted migration of "${dataDir}" has to read, cannot be reached. Nothing was changed. Make it available again, for example by connecting its drive, and start again. If it is gone for good, create an empty folder there.`,
      );
    } else if (readAt) found.push(other);
  }
  return found;
}

/** What is noted about the folders: `readAt` changes only for those that are read. */
export const notesOf = (found: FoundSessions[], readAt?: string): OtherSessions[] =>
  found.map(({ path: source, ...noted }) => (source && readAt ? { ...noted, readAt } : noted));

/** The folders to read, with the time from which on a file is new to the migration. */
export const sessionsIn = (found: FoundSessions[]): MoreSessions[] =>
  found.flatMap(({ path: directory, readAt }) => (directory ? [{ directory, ...(readAt ? { after: Date.parse(readAt) } : {}) }] : []));
