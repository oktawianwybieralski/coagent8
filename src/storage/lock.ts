/**
 * Atomic file lease and storage synchronization service.
 *
 * @remarks
 * ## Architecture & Concurrency Guarantees
 * - **Atomic `.lease` Protocol**: A lease is written to a temporary file and published with
 *   `link`, which fails when the lease exists. A lease is therefore never observable empty.
 * - **Ownership Tokens**: Every lease file contains `{ token: UUID, pid: number, createdAt: number }`.
 *   Token checks ensure a process releases only its own lease and reclaims only the one it judged stale.
 * - **Renewal**: The holder renews the lease's modification time every `LEASE_RENEW_MS`.
 * - **Stale Reclamation**: A lease is stale when its owner PID is dead, when it was not renewed
 *   for `LEASE_MAX_AGE_MS` (a reused PID cannot keep a dead owner's lease alive), or when it is
 *   unreadable and older than `UNREADABLE_LEASE_GRACE_MS`. Reclamation renames the lease aside,
 *   confirms it is the one judged stale and otherwise restores it, unless a newer lease exists by then.
 * - **In-Process Queue Serialization**: Serializes async operations targeting the same canonical
 *   resource path within the Node runtime using promise chaining, preventing unnecessary OS filesystem thrashing.
 *
 * @packageDocumentation
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { readBoundedFile } from './read.js';
import { ToolError } from '../contracts/error.js';
import type { BackendReadContext, ExecutionBudget } from '../contracts/execution.js';

/** Interval at which a holder renews its lease's modification time. */
const LEASE_RENEW_MS = 2000;
/** A lease not renewed for this long is stale whatever its PID reports. */
const LEASE_MAX_AGE_MS = 30000;
/** An unreadable lease (from a crash in an older release) is stale after this age. */
const UNREADABLE_LEASE_GRACE_MS = 2000;

interface LeaseOwner {
  token?: string;
  pid?: number;
  createdAt?: number;
}

/** Reads a lease's owner and modification time; `owner` is null when the content is not a lease. */
async function inspectLease(file: string): Promise<{ owner: LeaseOwner | null; mtimeMs: number } | null> {
  let mtimeMs: number;
  try {
    mtimeMs = (await fs.stat(file)).mtimeMs;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || (process.platform === 'win32' && (code === 'EPERM' || code === 'EBUSY'))) return null;
    throw err;
  }
  let owner: LeaseOwner | null = null;
  try {
    const parsed: unknown = JSON.parse(await readBoundedFile(file, 1024));
    if (parsed && typeof parsed === 'object' && typeof (parsed as LeaseOwner).token === 'string') owner = parsed as LeaseOwner;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || (process.platform === 'win32' && (code === 'EPERM' || code === 'EBUSY'))) return null;
    // Unparsable or oversized content is judged by age below; other I/O errors propagate.
    if (!(err instanceof SyntaxError) && code !== 'BUFFER_LIMIT') throw err;
  }
  return { owner, mtimeMs };
}

function isStale(lease: { owner: LeaseOwner | null; mtimeMs: number }, now = Date.now()): boolean {
  const age = now - lease.mtimeMs;
  if (!lease.owner) return age > UNREADABLE_LEASE_GRACE_MS;
  if (age > LEASE_MAX_AGE_MS) return true;
  return typeof lease.owner.pid === 'number' && !alive(lease.owner.pid);
}

/**
 * Checks whether an OS process with the given PID is currently active.
 *
 * @param pid - Process identifier to probe.
 * @returns True if the process exists (or access is restricted by EPERM), false if ESRCH.
 */
export function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/**
 * Creates a file whose content is on the disk when the call returns; its name is only after {@link syncDirectory}.
 * @param writtenAt - Time of the last write that the file gets, in epoch milliseconds (default: now).
 * @throws When the file exists.
 */
export async function createDurably(file: string, text: string, writtenAt?: number): Promise<void> {
  const handle = await fs.open(file, 'wx', 0o600);
  try {
    await handle.writeFile(text);
    if (writtenAt !== undefined) await handle.utimes(writtenAt / 1000, writtenAt / 1000);
    await handle.sync();
  } finally {
    await handle.close();
  }
}

/** Brings the names in a directory to the disk. Windows cannot open one for this; NTFS keeps names in its journal. */
export async function syncDirectory(directory: string): Promise<void> {
  if (process.platform === 'win32') return;
  const handle = await fs.open(directory, 'r');
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

/**
 * Performs an atomic file write using an isolated temporary file followed by atomic rename.
 * Retries on transient Windows EPERM/EBUSY errors.
 *
 * @param file - Target destination file path.
 * @param text - File content string to persist.
 * @param options - `isDurable`: the content of the file and its name in the directory are on the disk when the call returns.
 */
export async function atomicWrite(file: string, text: string, { isDurable = false } = {}): Promise<void> {
  const temp = `${file}.tmp.${randomUUID()}`;
  try {
    for (let attempt = 0; ; attempt++) {
      try {
        await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
        if (isDurable) await createDurably(temp, text);
        else await fs.writeFile(temp, text, { flag: 'wx', mode: 0o600 });
        break;
      } catch (err) {
        if (attempt >= 100 || (err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
        await delay(1);
      }
    }
    for (let attempt = 0; ; attempt++) {
      try {
        await fs.rename(temp, file);
        break;
      } catch (err) {
        if (attempt >= 100 || !['EPERM', 'EBUSY', 'EACCES'].includes((err as NodeJS.ErrnoException).code || '')) throw err;
        const wait = Math.min(50, 5 + Math.floor(attempt * 2) + Math.floor(Math.random() * 5));
        await delay(wait);
      }
    }
    if (isDurable) await syncDirectory(path.dirname(file));
  } finally {
    await fs.rm(temp, { force: true });
  }
}

/** A wait for local storage reached its timeout. */
export class LockTimeoutError extends Error {
  constructor() {
    super('Timed out waiting for local storage lock.');
    this.name = 'LockTimeoutError';
  }
}

export const inProcessLocks = new Map<string, Promise<void>>();

/**
 * Options configuring file lock acquisition (`EXEC-001-T09b`).
 */
export interface FileLockOptions {
  /** Maximum duration to wait before aborting with {@link LockTimeoutError} (default: 5000ms). */
  timeoutMs?: number;
  /** Optional cancellation signal for interrupting the wait. */
  abortSignal?: AbortSignal;
  /** Optional complete-call execution budget handle. */
  budget?: ExecutionBudget;
  /** Optional read or execution context containing abort signal and budget. */
  context?: BackendReadContext;
}

export function isAbortSignal(val: unknown): val is AbortSignal {
  return (
    val !== null &&
    typeof val === 'object' &&
    typeof (val as AbortSignal).addEventListener === 'function' &&
    typeof (val as AbortSignal).aborted === 'boolean'
  );
}

export function combineSignals(...signals: Array<AbortSignal | null | undefined>): AbortSignal | null {
  const activeSignals = signals.filter((s): s is AbortSignal => !!s);
  if (activeSignals.length === 0) return null;
  if (activeSignals.length === 1) return activeSignals[0];
  if (typeof AbortSignal.any === 'function') {
    return AbortSignal.any(activeSignals);
  }
  const controller = new AbortController();
  for (const s of activeSignals) {
    if (s.aborted) {
      controller.abort(s.reason);
      return controller.signal;
    }
    s.addEventListener('abort', () => controller.abort(s.reason), { once: true });
  }
  return controller.signal;
}

function toAbortError(reason: unknown, budget?: ExecutionBudget): ToolError {
  if (budget && (budget.isExecutionExpired() || budget.isTimedOut())) {
    const budgetReason = budget.abortReason();
    if (budgetReason instanceof ToolError) return budgetReason;
    return new ToolError('ABORTED', 'Execution budget expired while waiting for storage lock.');
  }
  if (reason instanceof ToolError) return reason;
  if (reason instanceof Error) {
    return new ToolError('ABORTED', reason.message, { cause: reason });
  }
  if (typeof reason === 'string' && reason.length > 0) {
    return new ToolError('ABORTED', reason);
  }
  return new ToolError('ABORTED', 'Lock acquisition was aborted.');
}

function parseFileLockOptions(options?: number | AbortSignal | FileLockOptions | BackendReadContext): {
  timeoutMs: number;
  abortSignal?: AbortSignal;
  budget?: ExecutionBudget;
  context?: BackendReadContext;
  /** The budget's remaining execution time, not the caller's timeout, bounds the wait. */
  budgetBound?: boolean;
} {
  if (options === undefined || options === null) {
    return { timeoutMs: 5000 };
  }
  if (typeof options === 'number') {
    return { timeoutMs: options };
  }
  if (isAbortSignal(options)) {
    return { timeoutMs: 5000, abortSignal: options };
  }
  if (typeof options === 'object') {
    const raw = options as FileLockOptions & BackendReadContext;
    const context = raw.context;
    const budget = raw.budget ?? context?.budget;
    const callerSignal =
      raw.abortSignal !== context?.abortSignal
        ? (combineSignals(raw.abortSignal, context?.abortSignal) ?? undefined)
        : (raw.abortSignal ?? context?.abortSignal);
    let timeoutMs = raw.timeoutMs ?? context?.timeoutMs ?? 5000;
    let budgetBound = false;
    if (budget) {
      const remaining = budget.remainingExecutionMs();
      if (Number.isFinite(remaining) && remaining <= timeoutMs) {
        timeoutMs = Math.max(0, remaining);
        budgetBound = true;
      }
    }
    return { timeoutMs, abortSignal: callerSignal, budget, context, budgetBound };
  }
  return { timeoutMs: 5000 };
}

/** The bounds of one wait for local storage: its deadline and the reasons to give it up. */
export interface StorageWait {
  /** Longest duration of the wait in milliseconds. */
  timeoutMs: number;
  /** @returns The milliseconds left of `timeoutMs` since the bounds were read; negative when it passed. */
  remainingMs(): number;
  /** Aborts when the caller cancels or the budget ends; null when neither can happen. */
  signal: AbortSignal | null;
  /** @throws ToolError when the caller cancelled or the budget expired. */
  throwIfCancelled(): void;
  /** @returns The error of a wait that reached `timeoutMs`. */
  expired(): Error;
}

/**
 * Reads the bounds of a wait from the options a storage call takes.
 * @param options - Timeout in milliseconds, cancellation signal, options object, or read context.
 * @returns The bounds; the wait has not been checked for cancellation yet.
 */
export function storageWait(options?: number | AbortSignal | FileLockOptions | BackendReadContext): StorageWait {
  const { timeoutMs, abortSignal, budget, budgetBound } = parseFileLockOptions(options);
  const signal = combineSignals(abortSignal, budget?.executionSignal);
  const deadline = performance.now() + timeoutMs;
  return {
    timeoutMs,
    remainingMs: () => deadline - performance.now(),
    signal,
    throwIfCancelled() {
      if (signal?.aborted) throw toAbortError(signal.reason, budget);
      if (budget && (budget.isCallerAborted() || budget.isExecutionExpired() || budget.isTimedOut())) {
        throw toAbortError(budget.abortReason(), budget);
      }
    },
    // A wait the budget bounds ends at the budget's deadline. The two are timed separately, so the
    // budget can still report a fraction of a millisecond left: the expiry is reported as the
    // budget's, not as a lock timeout.
    expired: () =>
      budgetBound ? new ToolError('TIMEOUT', 'Execution budget expired while waiting for storage lock.') : new LockTimeoutError(),
  };
}

/**
 * Publishes a complete lease file, or reports that a lease already exists.
 * @returns True when this call created the lease.
 */
async function publishLease(leaseFile: string, payload: string): Promise<boolean> {
  const temp = `${leaseFile}.tmp.${randomUUID()}`;
  await fs.writeFile(temp, payload, { flag: 'wx', mode: 0o600 });
  try {
    await fs.link(temp, leaseFile);
    return true;
  } catch (err) {
    // EEXIST: another owner holds the lease. Windows reports EPERM/EBUSY for a lease being deleted.
    if (['EEXIST', 'EPERM', 'EBUSY'].includes((err as NodeJS.ErrnoException).code || '')) return false;
    throw err;
  } finally {
    await fs.rm(temp, { force: true });
  }
}

/**
 * Removes a lease judged stale, unless it was replaced after the judgement.
 * @returns True when the stale lease was removed.
 * @remarks The lease is renamed aside first; a different lease found there is linked back.
 */
async function reclaimStaleLease(leaseFile: string, judged: { owner: LeaseOwner | null; mtimeMs: number }): Promise<boolean> {
  const reclaimFile = `${leaseFile}.reclaim.${randomUUID()}`;
  try {
    await fs.rename(leaseFile, reclaimFile);
  } catch (err) {
    // Another process reclaimed or released it first, or Windows is still deleting it.
    if (['ENOENT', 'EPERM', 'EBUSY'].includes((err as NodeJS.ErrnoException).code || '')) return false;
    throw err;
  }
  try {
    const moved = await inspectLease(reclaimFile);
    const same = moved !== null && moved.mtimeMs === judged.mtimeMs && moved.owner?.token === judged.owner?.token;
    if (moved && !same) {
      // A live owner's lease was caught in a race; put it back unless a newer lease exists.
      await fs.link(reclaimFile, leaseFile).catch((err: NodeJS.ErrnoException) => {
        if (err.code !== 'EEXIST') throw err;
      });
      return false;
    }
    return true;
  } finally {
    await fs.rm(reclaimFile, { force: true });
  }
}

/** The lease a critical section runs under. */
export interface HeldLease {
  /**
   * Whether this lease still is the one at its path. A process that was suspended can have lost it.
   * @remarks The lease is renewed before it is read, so nobody can judge it stale for some time after a
   * true answer. False also when the system does not let the lease be renewed or read for a while.
   */
  isHeld(): Promise<boolean>;
}

/** Renewals and reads that a program such as a virus scanner can refuse on Windows for a moment. */
const LEASE_CHECK_ATTEMPTS = 5;
const LEASE_CHECK_PAUSE_MS = 10;

/**
 * Renews the lease at the path.
 * @remarks It can be one that replaced ours. That is harmless: its owner lives, or it is judged stale one period after
 * the last renewal.
 * @returns Whether the system did it.
 */
async function renewLease(leaseFile: string): Promise<boolean> {
  const now = new Date();
  return fs.utimes(leaseFile, now, now).then(
    () => true,
    () => false,
  );
}

async function isLeaseOf(leaseFile: string, token: string): Promise<boolean> {
  for (let attempt = 1; ; attempt++) {
    const isRenewed = await renewLease(leaseFile);
    const lease = await inspectLease(leaseFile);
    if (lease && lease.owner?.token !== token) return false;
    if (lease && isRenewed) return true;
    if (attempt === LEASE_CHECK_ATTEMPTS) return false;
    await delay(LEASE_CHECK_PAUSE_MS);
  }
}

/**
 * Executes an asynchronous function within an exclusive file lease lock.
 *
 * Combines in-process FIFO promise queuing with OS-level `.lease` file acquisition.
 * Handles stale process detection, atomic reclamation, token-verified cleanup, and
 * safe cancellation of queued waiters (`EXEC-001-T09b`).
 *
 * @typeParam T - Result of the asynchronous critical section.
 * @param resource - Canonical path of the resource or directory to lock.
 * @param fn - Asynchronous critical section callback; it can ask whether its lease is still held.
 * @param timeoutMsOrOptions - Lock timeout in milliseconds, cancellation signal, options object, or read context (default: 5000ms).
 * @returns Resolves with the result of `fn`.
 * @throws {@link LockTimeoutError} if the lock cannot be acquired within the timeout.
 * @throws ToolError if the wait is aborted by signal or expired budget.
 */
export async function withFileLock<T>(
  resource: string,
  fn: (lease: HeldLease) => Promise<T>,
  timeoutMsOrOptions: number | AbortSignal | FileLockOptions | BackendReadContext = 5000,
): Promise<T> {
  const { budget } = parseFileLockOptions(timeoutMsOrOptions);
  const wait = storageWait(timeoutMsOrOptions);
  const { timeoutMs: effectiveTimeoutMs, signal: effectiveSignal } = wait;

  // Pre-flight check: if already cancelled or budget expired, reject immediately without entering queue or touching disk
  wait.throwIfCancelled();

  const canonical = path.resolve(resource);
  const started = Date.now();

  // In-process serialization to prevent internal async contention within the same Node process
  let prev = inProcessLocks.get(canonical) || Promise.resolve();
  let releaseInProcess!: () => void;
  const currentGate = new Promise<void>(resolve => {
    releaseInProcess = resolve;
  });
  const chainedLock = prev.then(
    () => currentGate,
    () => currentGate,
  );
  inProcessLocks.set(canonical, chainedLock);

  // Clean up queue tail when this turn and all preceding turns finish
  chainedLock.finally(() => {
    if (inProcessLocks.get(canonical) === chainedLock) {
      inProcessLocks.delete(canonical);
    }
  });

  const leaseFile = `${resource}.lease`;
  const myToken = randomUUID();
  const leasePayload = JSON.stringify({ token: myToken, pid: process.pid, createdAt: Date.now() });

  let acquiredInProcess = false;
  let owned = false;
  let renewal: NodeJS.Timeout | null = null;
  try {
    const queueTimeout = Math.max(1, effectiveTimeoutMs - (Date.now() - started));
    let timerHandle: NodeJS.Timeout | null = null;
    const timer = new Promise<never>((_, reject) => {
      timerHandle = setTimeout(() => reject(wait.expired()), queueTimeout);
    });

    let abortListener: (() => void) | null = null;
    const abortPromise = new Promise<never>((_, reject) => {
      if (effectiveSignal) {
        abortListener = () => {
          reject(toAbortError(effectiveSignal.reason, budget));
        };
        effectiveSignal.addEventListener('abort', abortListener, { once: true });
      }
    });

    try {
      await Promise.race([prev, timer, abortPromise]);
      acquiredInProcess = true;
    } catch (raceErr) {
      if (budget && (budget.isExecutionExpired() || budget.isTimedOut())) {
        throw toAbortError(budget.abortReason(), budget);
      }
      if (effectiveSignal?.aborted) {
        throw toAbortError(effectiveSignal.reason, budget);
      }
      throw raceErr;
    } finally {
      if (timerHandle) clearTimeout(timerHandle);
      if (abortListener && effectiveSignal) {
        effectiveSignal.removeEventListener('abort', abortListener);
      }
    }

    let collisionAttempt = 0;
    await fs.mkdir(path.dirname(leaseFile), { recursive: true, mode: 0o700 });
    for (;;) {
      wait.throwIfCancelled();

      if (await publishLease(leaseFile, leasePayload)) break;
      const lease = await inspectLease(leaseFile);
      if (lease && isStale(lease) && (await reclaimStaleLease(leaseFile, lease))) continue;

      const elapsed = Date.now() - started;
      if (elapsed >= effectiveTimeoutMs) {
        throw wait.expired();
      }
      // Jittered exponential backoff: 5ms -> 10ms -> 25ms -> 50ms, mitigating NTFS lock contention
      const baseDelay = 5;
      const maxDelay = 50;
      const exponential = Math.min(maxDelay, Math.floor(baseDelay * Math.pow(1.5, Math.min(collisionAttempt, 8))));
      const jitter = Math.floor(Math.random() * (baseDelay + 1));
      const waitTime = Math.min(exponential + jitter, Math.max(1, effectiveTimeoutMs - elapsed));
      collisionAttempt++;

      if (effectiveSignal) {
        try {
          await delay(waitTime, undefined, { signal: effectiveSignal });
        } catch (err) {
          if (effectiveSignal.aborted) {
            throw toAbortError(effectiveSignal.reason, budget);
          }
          throw err;
        }
      } else {
        await delay(waitTime);
      }
    }

    owned = true;
    wait.throwIfCancelled();

    renewal = setInterval(() => void renewLease(leaseFile), LEASE_RENEW_MS);
    renewal.unref();

    return await fn({ isHeld: () => isLeaseOf(leaseFile, myToken) });
  } finally {
    if (renewal) clearInterval(renewal);
    if (owned) {
      try {
        const current = await inspectLease(leaseFile);
        if (current?.owner?.token === myToken) await fs.rm(leaseFile, { force: true });
      } catch (err) {
        // The critical section's result stands; an unreleased lease expires after LEASE_MAX_AGE_MS.
        process.stderr.write(`Warning: could not release storage lease ${path.basename(leaseFile)}: ${(err as Error).message}\n`);
      }
    }
    releaseInProcess();
    if (acquiredInProcess && inProcessLocks.get(canonical) === chainedLock) {
      inProcessLocks.delete(canonical);
    }
  }
}
