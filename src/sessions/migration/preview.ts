/**
 * Says what a migration would do now, without doing any of it.
 *
 * @packageDocumentation
 */
import path from 'node:path';
import { ToolError } from '../../contracts/error.js';
import { storageWait } from '../../storage/lock.js';
import type { MigrationEntry } from './entry.js';
import { fencesOf, locationsOf } from './fence.js';
import { readLegacyState, type LegacyFolders } from './legacy.js';
import { explained } from './locks.js';
import { sessionsIn, type FoundSessions } from './others.js';
import { preflight, type LegacySources } from './preflight.js';
import { ownEntry, recreatedFolders, settledEntry } from './published.js';
import { WorkOnFiles, type RecordLocations } from './running-work.js';
import { Tally } from './tally.js';

/** The next step of a migration. `work` names work of an older version that it would wait for, `others` the other sessions folders it would read. */
export type MigrationPreview =
  /** The data is in the database, which `entry` describes. */
  | { next: 'nothing'; entry: MigrationEntry }
  /** There is no old data: an empty database would be created. */
  | { next: 'create'; others: string[] }
  | ({ next: 'migrate'; bytes: number; others: string[]; work?: string } & Pick<MigrationEntry, 'counts' | 'findings'>)
  /** An interrupted migration would go on, or a finished one get back what is missing of it. Once the database is published, `merged` names the folders that would be merged into their backups. */
  | { next: 'continue'; id: string; merged: (keyof LegacyFolders)[]; others: string[]; work?: string }
  /** The data was exported, and stays so until a migration is asked for, which would pass the checks of `preflight`. */
  | { next: 'exported'; exportedAt: string; others: string[] }
  /** The migration would fail with this error, and the data would be as before. */
  | { next: 'refused'; error: ToolError };

async function runningWork(dataDir: string, locations: () => Promise<RecordLocations>): Promise<{ work?: string }> {
  const { work } = await new WorkOnFiles(dataDir, locations).look();
  return work ? { work } : {};
}

const foldersIn = (others: FoundSessions[]) => others.flatMap(({ folder, path: source }) => (source ? [folder] : []));

async function readSources(dataDir: string, { sources, bytes }: LegacySources, found: FoundSessions[], abortSignal?: AbortSignal) {
  const { sessions, delegations, history } = sources;
  const others = foldersIn(found);
  const tally = new Tally();
  const folders = { sessions: sessions.path, delegations: delegations.path, history: history.path };
  for await (const item of readLegacyState(folders, sessionsIn(found))) {
    storageWait({ abortSignal }).throwIfCancelled();
    // Servers can work meanwhile, so a file that is gone by now is an ordinary case here.
    if (item.type !== 'finding' || item.reason !== 'vanished') tally.add(item);
  }
  const { counts, findings } = tally;
  if (!Object.values(sources).some(({ isPresent }) => isPresent) && !counts.session) return { next: 'create', others } as const;
  const work = await runningWork(dataDir, () =>
    Promise.resolve({ sessions: [sessions.path], delegations: [delegations.path], history: [history.path] }),
  );
  return { next: 'migrate', bytes, counts, findings, others, ...work } as const;
}

async function look(dataDir: string, sessionsDir: string, abortSignal?: AbortSignal): Promise<MigrationPreview> {
  const settled = await settledEntry(dataDir, { abortSignal, inspect: true });
  if (settled) return { next: 'nothing', entry: settled };
  const { intent, others: found, begins } = await preflight(dataDir, sessionsDir, { isAfterExport: true, abortSignal });
  const others = foldersIn(found);
  if (intent?.state === 'exported') return { next: 'exported', exportedAt: intent.exportedAt!, others };
  if (begins) return readSources(dataDir, begins, found, abortSignal);
  const entry = await ownEntry(dataDir, intent, { abortSignal, inspect: true });
  // Without an entry the intent is the one of an interrupted migration.
  const id = entry?.id ?? intent!.id;
  const fences = fencesOf(dataDir, id);
  // The migration refuses a file that is no fence.
  const recreated = await recreatedFolders(fences);
  const merged = entry ? recreated : [];
  const isWaiting = !entry || merged.length > 0;
  return { next: 'continue', id, merged, others, ...(isWaiting ? await runningWork(dataDir, () => locationsOf(fences)) : {}) };
}

/**
 * Says what `migrateLegacyState` would do now with the same directories. It takes no lock, so another process can change
 * that at any moment.
 *
 * @returns The next step; a refusal is one too.
 * @throws ToolError `ABORTED` after a cancellation.
 */
export async function previewMigration(
  dataDir: string,
  sessionsDir: string,
  { abortSignal }: { abortSignal?: AbortSignal } = {},
): Promise<MigrationPreview> {
  const directory = path.resolve(dataDir);
  try {
    return await look(directory, sessionsDir, abortSignal);
  } catch (err) {
    const error = explained(err, directory);
    if (error instanceof ToolError && error.code !== 'ABORTED') return { next: 'refused', error };
    throw error;
  }
}
