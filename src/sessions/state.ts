/**
 * The state of the data directory this process works with, and its opening by the first call that needs it.
 *
 * @remarks
 * Opening first moves the data of 0.8 into the database, except for a process that only reads.
 *
 * @packageDocumentation
 */
import path from 'node:path';
import { getDataDir } from '../paths.js';
import { redactDiagnostic } from '../security/redaction.js';
import { ToolError } from '../contracts/error.js';
import { storageWait } from '../storage/lock.js';
import { getSessionsDir } from './activity.js';
import { openDatabaseStore } from './database-store.js';
import { removeEndedBackups } from './migration/backups.js';
import type { MoveBounds } from './migration/locks.js';
import { migrateLegacyState } from './migration/migrate.js';
import { settledEntry } from './migration/published.js';
import type { StateStore } from './record-store.js';

/** The opened state of each data directory, or why it could not be opened. */
const opened = new Map<string, { store: StateStore } | { failure: unknown }>();
const opening = new Map<string, { done: Promise<void>; controller: AbortController }>();
/** The removal of ended backups in each data directory whose data this process opened to change it. */
const removals = new Map<string, { done: Promise<void>; controller: AbortController }>();
/** From {@link stopOpening} to {@link closeState}: an opening that began then would be cut off by the end of the process. */
let isStopping = false;
const SHUTTING_DOWN = 'CoAgent8 is shutting down.';

export interface OpenStateOptions {
  /** For a process that only reads: it creates no database or folder and moves no data, and fails while there is no database. */
  readOnly?: boolean;
  /** Ends the wait of this call; the opening goes on, and a later call joins it. */
  abortSignal?: AbortSignal;
  /** Longest waits of the migration, for the call that begins it (default: those of the migration). */
  bounds?: Partial<MoveBounds>;
}

/** Whether {@link state} gives the state of the current data directory without {@link openState}. */
export function isStateOpen(): boolean {
  const known = opened.get(getDataDir());
  return known !== undefined && 'store' in known && known.store.isCurrent();
}

async function openMigrated(dataDir: string, sessionsDir: string, abortSignal: AbortSignal, bounds?: Partial<MoveBounds>) {
  await migrateLegacyState(dataDir, sessionsDir, { abortSignal, bounds });
  // The database is there now. One that is gone again must not be replaced by an empty one.
  return openDatabaseStore(dataDir, { create: false, abortSignal });
}

/** Begins the removal of ended backups, once in a process for a data directory; the opening does not wait for it. */
function beginRemoval(dataDir: string): void {
  if (removals.has(dataDir)) return;
  const controller = new AbortController();
  const { signal } = controller;
  const done = removeEndedBackups(dataDir, { abortSignal: signal }).catch((err: Error) => {
    if (!signal.aborted) process.stderr.write(`Warning: ${redactDiagnostic(err.message)}\n`);
  });
  removals.set(dataDir, { done, controller });
}

function beginOpening(dataDir: string, { readOnly, bounds }: OpenStateOptions) {
  const controller = new AbortController();
  const { signal } = controller;
  const before = opened.get(dataDir);
  if (before && 'store' in before) before.store.close();
  const sessionsDir = getSessionsDir();
  const done = (
    readOnly ? openDatabaseStore(dataDir, { readOnly, abortSignal: signal }) : openMigrated(dataDir, sessionsDir, signal, bounds)
  )
    .then(
      store => {
        opened.set(dataDir, { store });
        if (!readOnly && !signal.aborted) beginRemoval(dataDir);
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
 * Opens the state of the current data directory for {@link state}; a later call finds it open. The data of 0.8 is
 * moved into the database first, once for all calls that wait meanwhile.
 * @throws DatabaseError when the database cannot be used, and the errors of the migration; the next call tries again.
 * ToolError `ABORTED`, or the reason of the signal when that is a ToolError, once this call is cancelled; `ABORTED` also
 * after {@link stopOpening}, unless the state is open.
 */
export async function openState(options: OpenStateOptions = {}): Promise<void> {
  if (isStateOpen()) return;
  if (isStopping) throw new ToolError('ABORTED', SHUTTING_DOWN);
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
    if (!(await settledEntry(path.resolve(getDataDir())))) return false;
    await openState();
    return true;
  } catch {
    return false;
  }
}

/**
 * Cancels every opening that runs, and waits for its end: the migration has put the folders back or, once the database is
 * published, leaves what is still to do to the next opening. The removal of ended backups stops in the same way. Until
 * {@link closeState} no other opening begins.
 */
export async function stopOpening(): Promise<void> {
  isStopping = true;
  const running = [...opening.values(), ...removals.values()];
  for (const { controller } of running) controller.abort(new Error(SHUTTING_DOWN));
  await Promise.allSettled(running.map(({ done }) => done));
}

/**
 * The open state of the current data directory.
 * @throws What {@link openState} threw when it failed, or an error when the database was not opened.
 */
export function state(): StateStore {
  const known = opened.get(getDataDir());
  if (!known) throw new Error('The state was read before it was opened.');
  if ('failure' in known) throw known.failure;
  return known.store;
}

/** Closes the state of every data directory; {@link openState} opens it again. */
export function closeState(): void {
  for (const known of opened.values()) if ('store' in known) known.store.close();
  opened.clear();
  isStopping = false;
}
