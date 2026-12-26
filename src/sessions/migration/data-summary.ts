/**
 * What doctor says about the data of 0.8 that was moved into the database.
 *
 * @packageDocumentation
 */
import path from 'node:path';
import { getDataDir } from '../../paths.js';
import { usesDatabase } from '../state-choice.js';
import { backupsEndAt, isEnding } from './backups.js';
import { FOLDERS, fencesOf, isFolder } from './fence.js';
import { currentIntent, foldersOf, sessionsDirOf, type MigrationIntent } from './intent.js';
import { countsText, dayOf, findingLines, sharedLines } from './texts.js';

const STATES: Record<MigrationIntent['state'], (intent: MigrationIntent) => string> = {
  intent: () => 'the move into the database has not finished; the next call that needs the data goes on with it.',
  done: ({ finishedAt }) => `in the database since ${dayOf(finishedAt!)}.`,
  exported: ({ exportedAt }) => `exported to the files of 0.8 on ${dayOf(exportedAt!)}, and in use there.`,
};

/** The backups that this migration made and that are still there, with a last day when they go by themselves. */
async function backupLines(dataDir: string, intent: MigrationIntent): Promise<string[]> {
  const folders = await foldersOf(dataDir, sessionsDirOf(dataDir, intent), intent);
  const fences = fencesOf(folders, { id: intent.id, dataDir, refusedMs: 0 });
  const [ending, staying]: string[][] = [[], []];
  for (const name of FOLDERS) {
    const { backup } = fences[name];
    if (!(await isFolder(backup))) continue;
    (intent.state === 'done' && (await isEnding(dataDir, fences, name)) ? ending : staying).push(backup);
  }
  return [
    ...(ending.length ? [`Backups of the old folders, kept until ${dayOf(backupsEndAt(intent))}: ${ending.join(', ')}`] : []),
    ...(staying.length ? [`Backups of the old folders, kept: ${staying.join(', ')}`] : []),
  ];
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
    const { report } = intent;
    return [
      `Data in ${directory}: ${STATES[intent.state](intent)}`,
      ...(report ? [`Taken over from 0.8: ${countsText(report.counts)}.`, ...findingLines(report.findings), ...sharedLines(report)] : []),
      ...(await backupLines(directory, intent)),
    ];
  } catch (err) {
    return [`Data in ${directory}: ${(err as Error).message}`];
  }
}
