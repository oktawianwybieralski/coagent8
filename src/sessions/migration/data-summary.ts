/**
 * What doctor says about the data of 0.8 that was moved into the database.
 *
 * @packageDocumentation
 */
import path from 'node:path';
import { getDataDir } from '../../paths.js';
import { getSessionsDir } from '../activity.js';
import { backupsEndAt, keptData } from './backups.js';
import { isThere, placeAt } from './fence.js';
import { currentIntent, type MigrationIntent } from './intent.js';
import { isUnknown } from './others.js';
import { countsText, dayOf, findingLines, movedLine, readLine } from './texts.js';

const STATES: Record<MigrationIntent['state'], (intent: MigrationIntent) => string> = {
  intent: () => 'the move into the database has not finished; the next call that needs the data goes on with it.',
  done: ({ finishedAt }) => `in the database since ${dayOf(finishedAt!)}.`,
  exported: ({ exportedAt }) => `exported to the files of 0.8 on ${dayOf(exportedAt!)}, and in use there.`,
};

/** The backups of every migration that are still there, and the retired databases once they go by themselves, with their last day. */
export async function keptLines(dataDir: string, intent: MigrationIntent): Promise<string[]> {
  const { backups, databases, unending, isEnding } = await keptData(dataDir, intent);
  const until = isEnding ? ` until ${dayOf(backupsEndAt(intent))}` : '';
  return [
    ...(backups.length ? [`Backups of the old folders, kept${until}: ${backups.join(', ')}`] : []),
    ...(isEnding ? databases : []).map(
      file => `The retired database, which alone holds what the export left out, is kept${until}: ${file}`,
    ),
    ...(unending.length
      ? [`Backups of an earlier migration whose database is gone, kept until you delete them yourself: ${unending.join(', ')}`]
      : []),
  ];
}

/** What became of the other sessions folders that were read, as they are now. */
export function takenOverLines(others: string[]): Promise<string[]> {
  return Promise.all(
    others.map(async folder => {
      // What cannot be looked at is said to be as it was.
      const place = await placeAt(folder).catch(() => undefined);
      return typeof place === 'object' ? movedLine(folder, true) : readLine(folder, true);
    }),
  );
}

/**
 * Describes the data of a data directory from its `migration.json`, without opening the database or taking a lock.
 * @param dataDir - The data directory (default: the current one).
 * @returns A few lines, one of them for a file that is not valid; undefined without the file.
 */
export async function dataSummary(dataDir = getDataDir()): Promise<string[] | undefined> {
  const directory = path.resolve(dataDir);
  try {
    const intent = await currentIntent(directory);
    if (!intent) return undefined;
    const { report, others } = intent;
    const sessionsDir = getSessionsDir(directory);
    const isUnread =
      intent.state === 'done' && isUnknown(directory, sessionsDir, others) && (await isThere(sessionsDir).catch(() => false));
    return [
      `Data in ${directory}: ${STATES[intent.state](intent)}`,
      ...(report ? [`Taken over from 0.8: ${countsText(report.counts)}.`, ...findingLines(report.findings)] : []),
      ...(intent.state === 'done' ? await takenOverLines(others) : []),
      ...(isUnread
        ? [`Warning: coagent8_SESSIONS_DIR or coagent8_SESSIONS names ${sessionsDir}, whose sessions were not read into the database.`]
        : []),
      ...(await keptLines(directory, intent)),
    ];
  } catch (err) {
    return [`Data in ${directory}: ${(err as Error).message}`];
  }
}
