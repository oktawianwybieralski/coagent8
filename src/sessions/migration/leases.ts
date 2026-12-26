/**
 * The two leases under which the data of a directory changes its place, in either direction.
 *
 * @packageDocumentation
 */
import path from 'node:path';
import { ToolError } from '../../contracts/error.js';
import { LockTimeoutError, withFileLock, type HeldLease } from '../../storage/lock.js';
import { readIntent, type MigrationIntent } from './intent.js';
import type { LegacyFolders } from './legacy.js';
import type { WorkBounds } from './running-work.js';

/** Longest waits of a move, in milliseconds. */
export interface MoveBounds extends WorkBounds {
  /** For a folder that the system does not let this process move. */
  refusedMs: number;
  /** For another process that moves the same data. */
  leaseMs: number;
}

export const BOUNDS: MoveBounds = { workMs: 30_000, quietMs: 5000, pollMs: 500, refusedMs: 10_000, leaseMs: 120_000 };

/** Another process may work on the same data now. */
export class LeaseLostError extends ToolError {
  constructor(dataDir: string) {
    super(
      'SESSION_BUSY',
      `This process was stopped for so long while it moved the data in "${dataDir}" that another one may have taken over. It changed nothing more. Try again: the next call goes on from there.`,
    );
    this.name = 'LeaseLostError';
  }
}

/** What a move works with while it holds both leases. */
export interface Held {
  intent: MigrationIntent | null;
  folders: LegacyFolders;
  /** @throws LeaseLostError when one of the leases is no longer held; asked before each change. */
  guard: () => Promise<void>;
}

/** How long to wait for the leases. */
export interface LeaseWait {
  timeoutMs: number;
  abortSignal?: AbortSignal;
}

/** Runs `section` under a lease; a wait for it that is too long says who holds it up. */
async function underLease<T>(resource: string, wait: LeaseWait, section: (lease: HeldLease) => Promise<T>): Promise<T> {
  let isHeld = false;
  try {
    return await withFileLock(
      resource,
      lease => {
        isHeld = true;
        return section(lease);
      },
      wait,
    );
  } catch (err) {
    if (isHeld || !(err instanceof LockTimeoutError)) throw err;
    throw new ToolError(
      'SESSION_BUSY',
      `Another CoAgent8 process still moves the data beside "${resource}". Try again when it has finished.`,
      { cause: err },
    );
  }
}

/**
 * Reads the intent under the lease of the data directory, takes the second lease beside the sessions folder and goes on.
 * @param findFolders - Gives the old folders for the intent.
 */
export function underBothLeases<T>(
  dataDir: string,
  wait: LeaseWait,
  findFolders: (intent: MigrationIntent | null) => Promise<LegacyFolders>,
  section: (held: Held) => Promise<T>,
): Promise<T> {
  return underLease(path.join(dataDir, 'migration'), wait, async ofData => {
    const intent = await readIntent(dataDir);
    const folders = await findFolders(intent);
    // Also for a folder in the data directory: another data directory can use it as its sessions folder.
    return underLease(`${folders.sessions}.migration`, wait, ofSessions => {
      const guard = async () => {
        for (const lease of [ofData, ofSessions]) if (!(await lease.isHeld())) throw new LeaseLostError(dataDir);
      };
      return section({ intent, folders, guard });
    });
  });
}

/** An error of the system with what was done and what the person can do; any other error as it is. */
export function explained(cause: unknown, dataDir: string): Error {
  const err = cause instanceof Error ? cause : new Error(String(cause));
  if (!('syscall' in err)) return err;
  return new ToolError(
    'PROCESS_ERROR',
    `The move of the data in "${dataDir}" did not finish (${err.message}). Check that the disk has free space and that you can write to this directory, and try again.`,
    { cause: err },
  );
}
