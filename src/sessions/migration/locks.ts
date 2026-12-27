/**
 * The lock under which the data of a directory changes its place, in either direction, and how long a move waits.
 *
 * @packageDocumentation
 */
import path from 'node:path';
import { ToolError } from '../../contracts/error.js';
import { LockTimeoutError } from '../../storage/lock.js';
import { withProcessLock } from '../../storage/process-lock.js';
import type { WorkBounds } from './running-work.js';

/** Longest waits of a move, in milliseconds. */
export interface MoveBounds extends WorkBounds {
  /** For a folder that the system does not let this process move. */
  refusedMs: number;
  /** For another process that moves the same data. */
  lockMs: number;
}

export const BOUNDS: MoveBounds = { workMs: 30_000, quietMs: 5000, pollMs: 500, refusedMs: 10_000, lockMs: 120_000 };

/** How long to wait for the lock. */
export interface LockWait {
  timeoutMs: number;
  abortSignal?: AbortSignal;
}

/**
 * Runs `section` under the lock of a data directory; a wait for it that is too long says who holds it up. It is the only
 * lock, since a move changes nothing outside the data directory.
 */
export function underDataLock<T>(dataDir: string, wait: LockWait, section: () => Promise<T>): Promise<T> {
  let isHeld = false;
  const run = () => {
    isHeld = true;
    return section();
  };
  return withProcessLock(path.join(dataDir, 'migration.lock'), run, wait).catch((err: unknown) => {
    if (isHeld || !(err instanceof LockTimeoutError)) throw err;
    throw new ToolError('SESSION_BUSY', `Another CoAgent8 process still moves the data in "${dataDir}". Try again when it has finished.`, {
      cause: err,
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
