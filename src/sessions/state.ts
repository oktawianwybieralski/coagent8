/**
 * The state of the data directory this process works with: where it is kept, and its opening by the
 * first call that needs it.
 *
 * @remarks
 * With the database, opening first moves the data of 0.8 into it, except for a process that only reads.
 *
 * @packageDocumentation
 */
import path from 'node:path';
import { getDataDir } from '../paths.js';
import { redactDiagnostic } from '../security/redaction.js';
import { hasDatabase } from '../storage/database.js';
import { storageWait } from '../storage/lock.js';
import { getSessionsDir } from './activity.js';
import { openDatabaseStore } from './database-store.js';
import { openFileStore } from './file-store.js';
import { removeEndedBackups } from './migration/backups.js';
import { readIntent } from './migration/intent.js';
import type { MoveBounds } from './migration/locks.js';
import { migrateLegacyState } from './migration/migrate.js';
import { settledEntry } from './migration/published.js';
import type { StateStore } from './record-store.js';
import { usesDatabase } from './state-choice.js';

export { usesDatabase };

/** The opened state of each data directory, or why it could not be opened. */
const opened = new Map<string, { store: StateStore } | { failure: unknown }>();
const opening = new Map<string, { done: Promise<void>; controller: AbortController }>();
/** The removal of ended backups in each data directory whose data this process opened to change it. */
const removals = new Map<string, { done: Promise<void>; controller: AbortController }>();

export interface OpenStateOptions {
  /**
   * For a process that only reads: it creates and moves nothing. Until the database is published it reads the files,
   * and each further call looks again.
   */
  readOnly?: boolean;
  /** Ends the wait of this call; the opening goes on, and a later call joins it. */
  abortSignal?: AbortSignal;
  /** Longest waits of the migration, for the call that begins it (default: those of the migration). */
  bounds?: Partial<MoveBounds>;
}

/** Whether {@link state} gives the state of the current data directory without {@link openState}. */
export function isStateOpen(): boolean {
  const known = opened.get(getDataDir());
  return known ? 'store' in known && known.store.isCurrent() : !usesDatabase();
}

async function openMigrated(dataDir: string, sessionsDir: string, abortSignal: AbortSignal, bounds?: Partial<MoveBounds>) {
  await migrateLegacyState(dataDir, sessionsDir, { abortSignal, bounds });
  // The database is there now. One that is gone again must not be replaced by an empty one.
  return openDatabaseStore(dataDir, { create: false, abortSignal });
}

/** Begins the removal of ended backups, once in a process for a data directory; the opening does not wait for it. */
function beginRemoval(dataDir: string, sessionsDir: string): void {
  if (removals.has(dataDir)) return;
  const controller = new AbortController();
  const { signal } = controller;
  const done = removeEndedBackups(dataDir, sessionsDir, { abortSignal: signal }).catch((err: Error) => {
    if (!signal.aborted) process.stderr.write(`Warning: ${redactDiagnostic(err.message)}\n`);
  });
  removals.set(dataDir, { done, controller });
}

async function openToRead(dataDir: string, abortSignal: AbortSignal): Promise<StateStore> {
  const state = (await readIntent(dataDir))?.state;
  // After an export the retired database can still be in its place; after a finished migration a missing one is lost.
  const isInFiles = state === 'exported' || (state !== 'done' && !(await hasDatabase(dataDir)));
  return isInFiles ? { ...openFileStore(dataDir), isCurrent: () => false } : openDatabaseStore(dataDir, { readOnly: true, abortSignal });
}

function beginOpening(dataDir: string, { readOnly, bounds }: OpenStateOptions) {
  const controller = new AbortController();
  const { signal } = controller;
  const before = opened.get(dataDir);
  if (before && 'store' in before) before.store.close();
  const sessionsDir = getSessionsDir();
  const done = (readOnly ? openToRead(dataDir, signal) : openMigrated(dataDir, sessionsDir, signal, bounds))
    .then(
      store => {
        opened.set(dataDir, { store });
        if (!readOnly && !signal.aborted) beginRemoval(dataDir, sessionsDir);
      },
      (failure: unknown) => {
        opened.set(dataDir, { failure });
        throw failure;
      },
    )
    .finally(() => opening.delete(dataDir));
  // Every caller can have given up its wait by then.
  done.catch(() => {});
  const begun = { done, controller };
  opening.set(dataDir, begun);
  return begun;
}

/**
 * Opens the state of the current data directory for {@link state}; a later call finds it open. With the database, the
 * data of 0.8 is moved into it first, once for all calls that wait meanwhile.
 * @throws DatabaseError when the database cannot be used, and the errors of the migration; the next call tries again.
 * ToolError `ABORTED`, or the reason of the signal when that is a ToolError, once this call is cancelled.
 */
export async function openState(options: OpenStateOptions = {}): Promise<void> {
  if (isStateOpen()) return;
  const dataDir = getDataDir();
  const { abortSignal } = options;
  const wait = storageWait({ abortSignal });
  wait.throwIfCancelled();
  const { done } = opening.get(dataDir) ?? beginOpening(dataDir, options);
  if (!abortSignal) return done;
  let onAbort = () => {};
  const cancelled = new Promise<void>(resolve => {
    onAbort = resolve;
    abortSignal.addEventListener('abort', onAbort, { once: true });
  });
  try {
    await Promise.race([done, cancelled.then(() => wait.throwIfCancelled())]);
  } finally {
    abortSignal.removeEventListener('abort', onAbort);
  }
}

/**
 * Opens the state only when no data has to be moved for it.
 * @returns Whether it is open. A reason why it cannot be opened is left to {@link openState}.
 */
export async function openSettledState(): Promise<boolean> {
  if (isStateOpen()) return true;
  try {
    if (!(await settledEntry(path.resolve(getDataDir()), getSessionsDir()))) return false;
    await openState();
    return true;
  } catch {
    return false;
  }
}

/**
 * Cancels every opening that runs, and waits for its end: the migration has put the folders back or, once the database is
 * published, leaves what is still to do to the next opening. The removal of ended backups stops in the same way.
 */
export async function stopOpening(): Promise<void> {
  const running = [...opening.values(), ...removals.values()];
  for (const { controller } of running) controller.abort(new Error('CoAgent8 is shutting down.'));
  await Promise.allSettled(running.map(({ done }) => done));
}

/**
 * The open state of the current data directory.
 * @throws What {@link openState} threw when it failed, or an error when the database was not opened.
 */
export function state(): StateStore {
  const dataDir = getDataDir();
  let known = opened.get(dataDir);
  if (!known) {
    if (usesDatabase()) throw new Error('The state was read before it was opened.');
    known = { store: openFileStore(dataDir) };
    opened.set(dataDir, known);
  }
  if ('failure' in known) throw known.failure;
  return known.store;
}

/** Closes the state of every data directory; {@link openState} opens it again. */
export function closeState(): void {
  for (const known of opened.values()) if ('store' in known) known.store.close();
  opened.clear();
}
