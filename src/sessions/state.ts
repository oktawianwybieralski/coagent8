/**
 * The state of the data directory this process works with: where it is kept, and its opening by the
 * first call that needs it.
 *
 * @remarks
 * Users keep state in files until their data is migrated (#383). The database is chosen only with
 * `COAGENT8_TEST_STATE=sqlite` inside the hermetic test environment, so that no user can split their
 * state by setting a variable. The choice is made once for each data directory.
 *
 * @packageDocumentation
 */
import { getDataDir } from '../paths.js';
import { openDatabaseStore } from './database-store.js';
import { openFileStore } from './file-store.js';
import type { StateStore } from './record-store.js';

/** The opened state of each data directory, or why it could not be opened. */
const opened = new Map<string, { store: StateStore } | { failure: unknown }>();
const opening = new Map<string, Promise<void>>();

/** Whether state is kept in the SQLite database. */
export function usesDatabase(): boolean {
  return process.env.COAGENT8_TEST_STATE === 'sqlite' && Boolean(process.env.COAGENT8_TEST_ENVIRONMENT);
}

/** Whether {@link state} gives the state of the current data directory without {@link openState}. */
export function isStateOpen(): boolean {
  const known = opened.get(getDataDir());
  return known ? 'store' in known : !usesDatabase();
}

/**
 * Opens the state of the current data directory; a later call finds it open. Whatever reads or
 * changes state awaits this first.
 * @param options - `readOnly` for a process that only reads: it creates nothing.
 * @throws DatabaseError when the database cannot be used; the next call tries again.
 */
export async function openState(options: { readOnly?: boolean } = {}): Promise<void> {
  if (isStateOpen()) return;
  const dataDir = getDataDir();
  let running = opening.get(dataDir);
  if (!running) {
    running = openDatabaseStore(dataDir, options)
      .then(
        store => void opened.set(dataDir, { store }),
        (failure: unknown) => {
          opened.set(dataDir, { failure });
          throw failure;
        },
      )
      .finally(() => opening.delete(dataDir));
    opening.set(dataDir, running);
  }
  await running;
}

/**
 * The open state of the current data directory.
 * @throws What {@link openState} threw when it failed, or an error when nothing opened it.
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

/** Closes the state of every data directory; the next call opens it again. */
export function closeState(): void {
  for (const known of opened.values()) if ('store' in known) known.store.close();
  opened.clear();
}
