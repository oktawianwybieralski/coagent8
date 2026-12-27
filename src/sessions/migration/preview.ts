/**
 * Says what a migration would do now, without doing any of it.
 *
 * @packageDocumentation
 */
import path from 'node:path';
import { ToolError } from '../../contracts/error.js';
import { storageWait } from '../../storage/lock.js';
import type { MigrationEntry } from './entry.js';
import { FOLDERS, fencesOf, locationsOf, sharedSessionsOf } from './fence.js';
import { readLegacyState, type LegacyFolders } from './legacy.js';
import { explained } from './locks.js';
import { preflight, type LegacySources } from './preflight.js';
import { notesFor, ownEntry, recreatedFolders, settledEntry } from './published.js';
import { WorkOnFiles, type RecordLocations } from './running-work.js';
import { Tally } from './tally.js';

/** The next step of a migration. `work` names work of an older version that it would wait for. */
export type MigrationPreview =
  /** The data is in the database, which `entry` describes. */
  | { next: 'nothing'; entry: MigrationEntry }
  /** There is no old data: an empty database would be created. */
  | ({ next: 'create' } & Pick<MigrationEntry, 'sharedSessions'>)
  | ({ next: 'migrate'; folders: LegacyFolders; bytes: number; work?: string } & Pick<
      MigrationEntry,
      'counts' | 'findings' | 'sharedSessions'
    >)
  /** An interrupted migration would go on, or a finished one get back what is missing of it. Once the database is published, `merged` names the folders that would be merged into their backups. */
  | { next: 'continue'; id: string; merged: (keyof LegacyFolders)[]; work?: string }
  /** The data was exported, and stays so until a migration is asked for, which would pass the checks of `preflight`. */
  | { next: 'exported'; exportedAt: string }
  /** The migration would fail with this error, and the data would be as before. */
  | { next: 'refused'; error: ToolError };

async function runningWork(dataDir: string, locations: () => Promise<RecordLocations>): Promise<{ work?: string }> {
  const { work } = await new WorkOnFiles(dataDir, locations).look();
  return work ? { work } : {};
}

async function readSources(dataDir: string, folders: LegacyFolders, begins: LegacySources, abortSignal?: AbortSignal) {
  const { sources, bytes } = begins;
  const { sessions, delegations, history } = sources;
  if (!Object.values(sources).some(({ isPresent }) => isPresent)) return { next: 'create', ...sharedSessionsOf(sessions) } as const;
  const tally = new Tally();
  for await (const item of readLegacyState({ sessions: sessions.path, delegations: delegations.path, history: history.path })) {
    storageWait({ abortSignal }).throwIfCancelled();
    // Servers can work meanwhile, so a file that is gone by now is an ordinary case here.
    if (item.type !== 'finding' || item.reason !== 'vanished') tally.add(item);
  }
  const { counts, findings } = tally;
  const work = await runningWork(dataDir, () =>
    Promise.resolve({ sessions: [sessions.path], delegations: [delegations.path], history: [history.path] }),
  );
  return { next: 'migrate', folders, bytes, counts, findings, ...sharedSessionsOf(sessions), ...work } as const;
}

async function look(dataDir: string, sessionsDir: string, abortSignal?: AbortSignal): Promise<MigrationPreview> {
  const settled = await settledEntry(dataDir, sessionsDir, { abortSignal, inspect: true });
  if (settled) return { next: 'nothing', entry: settled };
  const { intent, folders, begins } = await preflight(dataDir, sessionsDir, { isAfterExport: true, abortSignal });
  if (intent?.state === 'exported') return { next: 'exported', exportedAt: intent.exportedAt! };
  if (begins) return readSources(dataDir, folders, begins, abortSignal);
  const entry = await ownEntry(dataDir, folders, intent, { abortSignal, inspect: true });
  // Without an entry the intent is the one of an interrupted migration.
  const id = entry?.id ?? intent!.id;
  const fences = fencesOf(folders, { id, dataDir, refusedMs: 0 });
  // The migration refuses a file that is no fence.
  if (!entry) for (const name of FOLDERS) await fences[name].stands();
  const merged = entry ? await recreatedFolders(dataDir, fences, entry, notesFor(dataDir, folders.sessions, entry, intent)) : [];
  const isWaiting = !entry || merged.length > 0;
  return { next: 'continue', id, merged, ...(isWaiting ? await runningWork(dataDir, () => locationsOf(fences)) : {}) };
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
