/**
 * The record of a root, and what tells a valid one from a damaged one, whatever store it comes from.
 *
 * @packageDocumentation
 */
import type { RootLimits } from '../contracts/execution.js';
import type { HostClockReading } from './host-clock.js';

/** One task of a root. */
export interface RootTask {
  taskHandle: string;
  /** The worker's session; present once the turn is about to start. */
  sessionHandle?: string;
  /** Additional worker sessions opened by this task (e.g. a review turn of its loop). */
  sessionHandles?: string[];
  /** The task's writer record, where a worker that has not ended yet after its server shows. */
  writer?: { file: string; token: string };
  pid: number;
  pidIdentity?: string;
  parentTask?: string;
  depth: number;
  /** Continues an earlier task's session, so it is no further child of its parent. */
  continuation?: boolean;
  startedAt: string;
  /** The last time the task was seen running; its end when its server died without recording one. */
  seenAt?: string;
  endedAt?: string;
  /** When another process asked the task's server to cancel it; the server stops the task at its next look (#243). */
  cancelRequestedAt?: string;
}

/** The durable record of a root. */
export interface RootRecord {
  schemaVersion: 1;
  rootHandle: string;
  state: 'open' | 'cancelled';
  limits: RootLimits;
  createdAt: string;
  /** Records before #228 only: the wall-clock deadline, no longer read. */
  deadlineAt?: string;
  /** Running time of removed reservations that reached no turn, beyond what other tasks covered. */
  refundedMs?: number;
  /** Added to the clock for the root's timeline after a clock was set back; absent before, meaning 0. */
  clockOffsetMs?: number;
  /**
   * The host's monotonic clock at the last write, the timeline's now then and a digest of the rest of
   * the record as written; absent before #235 and until a new record's first later write.
   */
  hostClock?: HostClockReading & { timelineMs: number; recordDigest?: string };
  calls: number;
  tasks: RootTask[];
}

/** Whether a stored value is a root of this handle. */
export function isRootShaped(value: unknown, handle: string): value is RootRecord {
  if (!value) return false;
  const record = value as Partial<RootRecord>;
  return (
    record.schemaVersion === 1 &&
    record.rootHandle === handle &&
    typeof record.createdAt === 'string' &&
    Number.isFinite(Date.parse(record.createdAt)) &&
    Array.isArray(record.tasks) &&
    record.tasks.every(task => typeof task?.taskHandle === 'string') &&
    typeof record.calls === 'number' &&
    Boolean(record.limits)
  );
}
