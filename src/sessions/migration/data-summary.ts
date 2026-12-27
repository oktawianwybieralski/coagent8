/**
 * What doctor says about the data of 0.8 that was moved into the database.
 *
 * @packageDocumentation
 */
import path from 'node:path';
import { getDataDir } from '../../paths.js';
import { getSessionsDir } from '../activity.js';
import { usesDatabase } from '../state-choice.js';
import { backupsEndAt, hasRetiredDatabase, isInUse } from './backups.js';
import { fencesOf, isFolder, isThere } from './fence.js';
import { currentIntent, type MigrationIntent } from './intent.js';
import { isUnknown } from './others.js';
import { countsText, dayOf, findingLines, otherLines } from './texts.js';

const STATES: Record<MigrationIntent['state'], (intent: MigrationIntent) => string> = {
  intent: () => 'the move into the database has not finished; the next call that needs the data goes on with it.',
  done: ({ finishedAt }) => `in the database since ${dayOf(finishedAt!)}.`,
  exported: ({ exportedAt }) => `exported to the files of 0.8 on ${dayOf(exportedAt!)}, and in use there.`,
};

/** The database that an export retired, when it goes by itself after the migration; empty otherwise. */
export async function retiredLines(dataDir: string, intent: MigrationIntent): Promise<string[]> {
  if (intent.state !== 'done' || !(await hasRetiredDatabase(dataDir)) || !(await isInUse(dataDir, intent))) return [];
  return [`The retired database, which alone holds what the export left out, is kept until ${dayOf(backupsEndAt(intent))}.`];
}

/** The backups that this migration made and that are still there, with a last day when they go by themselves. */
export async function backupLines(dataDir: string, intent: MigrationIntent): Promise<string[]> {
  const backups: string[] = [];
  for (const { backup } of Object.values(fencesOf(dataDir, intent.id))) if (await isFolder(backup)) backups.push(backup);
  if (!backups.length) return [];
  const isEnding = intent.state === 'done' && (await isInUse(dataDir, intent));
  return [`Backups of the old folders, kept${isEnding ? ` until ${dayOf(backupsEndAt(intent))}` : ''}: ${backups.join(', ')}`];
}

/**
 * Describes the data of a data directory from its `migration.json`, without opening the database or taking a lock.
 * @param dataDir - The data directory (default: the current one).
 * @returns A few lines, one of them for a file that is not valid; undefined without the file, and where state is kept in files.
 */
export async function dataSummary(dataDir = getDataDir()): Promise<string[] | undefined> {
  if (!usesDatabase()) return undefined;
  const directory = path.resolve(dataDir);
  try {
    const intent = await currentIntent(directory);
    if (!intent) return undefined;
    const { report, others } = intent;
    const read = others.filter(({ readAt }) => readAt).map(({ folder }) => folder);
    const sessionsDir = getSessionsDir(directory);
    const isUnread =
      intent.state === 'done' && isUnknown(directory, sessionsDir, others) && (await isThere(sessionsDir).catch(() => false));
    return [
      `Data in ${directory}: ${STATES[intent.state](intent)}`,
      ...(report ? [`Taken over from 0.8: ${countsText(report.counts)}.`, ...findingLines(report.findings)] : []),
      ...(intent.state === 'done' ? otherLines(read, true) : []),
      ...(isUnread
        ? [`Warning: coagent8_SESSIONS_DIR or coagent8_SESSIONS names ${sessionsDir}, whose sessions were not read into the database.`]
        : []),
      ...(await backupLines(directory, intent)),
    ];
  } catch (err) {
    return [`Data in ${directory}: ${(err as Error).message}`];
  }
}
