/**
 * Root records of asynchronous tasks of every role (#159, #161): one budget and one cancellation for the
 * tasks of a root.
 *
 * @remarks
 * Every reservation keeps other changes of the record out, so server processes sharing a data directory
 * cannot pass a limit together. A root of another data directory does not exist here and is refused.
 * The limits come from the user's configuration when the root is created; a calling agent cannot
 * raise them. A call is charged when it is reserved and refunded only when this process knows that
 * no turn started: an entry of a dead process keeps its charge. A worker finishing never finishes
 * the root: only the caller accepts the work, so a root has no succeeded state.
 *
 * The time limit counts running time (#228): the union of the tasks' intervals, from a reservation
 * to its end, so idle time between calls does not count and tasks running side by side count once.
 * Every write of the record notes the tasks it sees running (`seenAt`), and a running task's server
 * notes it every minute, so a task whose server died counts up to the last time it was seen, never
 * up to the next call. A continued session may run `graceMinutes` beyond the limit to finish its
 * task; a new task or child may not.
 *
 * Times of a root are read on its own timeline: the clock plus `clockOffsetMs`, which a write raises
 * whenever the clock is behind that timeline. Every write after the one creating the record also stores the
 * host's monotonic clock (`hostClock`), and on the same boot the timeline advances at least by what that
 * clock measured since, so a clock set back by any amount neither hides time nor adds any (#235). After a
 * detected reboot, or without a usable reading, such as after a write by a server from before #235, the
 * timeline goes on from the latest recorded time. A clock set forward counts the jump as running time,
 * which fails closed. A task's own server passes its running time, measured on a monotonic clock, with
 * every note and its end, so also without a usable reading it loses no time.
 *
 * @packageDocumentation
 */
import crypto from 'node:crypto';
import { ToolError } from '../contracts/index.js';
import { DEFAULT_ROOT_LIMITS, ROOT_LIMIT_BOUNDS, type RootLimits } from '../contracts/execution.js';
import { getConfigFile } from '../config.js';
import { redactDiagnostic } from '../security/redaction.js';
import { ownProcessIdentity } from './activity.js';
import { hostClockElapsedMs, readHostClock, type HostClockReading } from './host-clock.js';
import { isRootHandle } from './identity.js';
import { DamagedRecordError, type StateStore, type StoredEntry } from './record-store.js';
import { eachRecord, sweepRecords } from './record-sweep.js';
import { askNow, recordedProcessAlive, updateRecord, type ProcessAnswers } from './record-update.js';
import { isRootShaped, type RootRecord, type RootTask } from './root-record.js';
import { isStateOpen, openState, state } from './state.js';
import { writerMayStillRun } from './writer.js';

/** How often a running task's server reads its root, for a cancellation by another server process. */
export const ROOT_WATCH_MS = 1000;
/** Watch ticks between the notes a task's server writes that the task runs. */
export const ROOT_SEEN_TICKS = 60;
/** The longest a running task goes unnoted while its server lives (a minute). */
const ROOT_SEEN_INTERVAL_MS = ROOT_WATCH_MS * ROOT_SEEN_TICKS;
/** Roots without a running task older than this are removed when a task starts. */
const ROOT_RETENTION_MS = 7 * 24 * 3600 * 1000;

function assertRootHandle(handle: string): void {
  if (!isRootHandle(handle)) throw new ToolError('INPUT_LIMIT', 'Invalid root handle.');
}

/**
 * The root `read` gives, or null when there is none.
 * @throws {@link DamagedRecordError}, and what `read` throws when the store cannot be used.
 */
function toRoot(handle: string, read: () => unknown, store = state()): RootRecord | null {
  const what = () => `root record ${store.roots.place(handle).name}`;
  let record: unknown;
  try {
    record = read();
  } catch (err) {
    if (!(err instanceof DamagedRecordError)) throw err;
    throw new DamagedRecordError(what(), err);
  }
  if (record === undefined) return null;
  if (!isRootShaped(record, handle)) throw new DamagedRecordError(what());
  return record;
}

/**
 * Reads a root.
 * @param store - Where it is kept (default: the open state of this process's data directory).
 * @returns The record, or null when this data directory has none.
 * @throws `INPUT_LIMIT` for a malformed handle, `PROTOCOL_ERROR` for a record that is damaged.
 */
export function readRoot(handle: string, store?: StateStore): RootRecord | null {
  assertRootHandle(handle);
  const { roots } = store ?? state();
  return toRoot(handle, () => roots.read(handle), store);
}

/** Whether the server process of a task lives; only that process can stop or end the task. */
export function isRootTaskServerAlive(task: RootTask, answers: ProcessAnswers = askNow): boolean {
  return recordedProcessAlive(task.pid, task.pidIdentity, answers);
}

/**
 * Whether a task may still be using its root: not ended, and its server lives or its writer record does
 * not rule out a running worker (#186).
 */
export function isRootTaskActive(task: RootTask, answers: ProcessAnswers = askNow): boolean {
  if (task.endedAt) return false;
  if (isRootTaskServerAlive(task, answers)) return true;
  const { writer } = task;
  // Asked only once the server is known to be dead: until then it can still change its writer record.
  return writer ? answers(`writer ${writer.file} ${writer.token}`, () => writerMayStillRun(writer.file, writer.token)) : false;
}

/** The tasks using a root's places. */
export function runningTasks(root: RootRecord, answers: ProcessAnswers = askNow): RootTask[] {
  return root.tasks.filter(task => isRootTaskActive(task, answers));
}

/** Whether a task could start now as far as the root's concurrency goes. */
export function rootHasFreeSlot(root: RootRecord): boolean {
  return runningTasks(root).length < root.limits.maxConcurrent;
}

/**
 * Creates a root.
 * @param limits - The user's limits; later configuration changes do not touch this root.
 * @returns The new record.
 */
export async function createRoot(limits: Partial<RootLimits> = {}): Promise<RootRecord> {
  const now = Date.now();
  const effective: RootLimits = { ...DEFAULT_ROOT_LIMITS, ...limits };
  const record: RootRecord = {
    schemaVersion: 1,
    rootHandle: `root_${crypto.randomBytes(16).toString('hex')}`,
    state: 'open',
    limits: effective,
    createdAt: new Date(now).toISOString(),
    calls: 0,
    tasks: [],
  };
  await openState();
  await state().roots.write(record.rootHandle, record);
  return record;
}

/** A task's running time since its reservation, measured by its own server on a monotonic clock. */
export interface RootTaskElapsed {
  taskHandle: string;
  elapsedMs: number;
}

/**
 * Changes a root under its lock, at one instant of its timeline.
 * @param change - Gets the record, now on the root's timeline in epoch milliseconds, and the answers
 * about the processes of its unfinished tasks; it runs once and refuses by throwing.
 * @param measured - A running task's measured time, which the timeline does not fall behind.
 * @param store - An open state to change instead of that of this process's data directory.
 * @throws What `change` throws, after the time counted until then is stored; and what {@link updateRecord}
 * throws.
 */
async function updateRoot<T>(
  handle: string,
  change: (record: RootRecord, now: number, answers: ProcessAnswers) => T,
  measured?: RootTaskElapsed,
  store?: StateStore,
): Promise<T> {
  assertRootHandle(handle);
  // No wait when it is open: the questions are then asked before anything else can run.
  if (!store && !isStateOpen()) await openState();
  return updateRecord<RootRecord | null, RootRecord, T>({
    place: (store ?? state()).roots.place(handle),
    read: () => readRoot(handle, store),
    processes: (record, answers) => void (record && runningTasks(record, answers)),
    change: (record, answers) => {
      if (!record) throw new ToolError('SESSION_INVALID', `No root ${handle} in this data directory.`);
      const now = advanceRootClock(record, answers, measured);
      noteRunningTasks(record, now, answers);
      // A refused change still records what it counted, so a crash right after cannot give that time back.
      const counted = structuredClone(record);
      try {
        const result = change(record, now, answers);
        return { result, write: sealed(record) };
      } catch (err) {
        return { refusal: err as Error, write: sealed(counted) };
      }
    },
  });
}

/** The latest time a root records, in epoch milliseconds; -Infinity without one. */
function latestRecordedMs(record: RootRecord): number {
  let latest = -Infinity;
  for (const task of record.tasks) {
    for (const time of [task.startedAt, task.seenAt, task.endedAt]) {
      const parsed = time ? Date.parse(time) : NaN;
      if (Number.isFinite(parsed) && parsed > latest) latest = parsed;
    }
  }
  return latest;
}

function clockOffsetMs(record: RootRecord): number {
  const offset = record.clockOffsetMs;
  return typeof offset === 'number' && Number.isFinite(offset) && offset > 0 ? offset : 0;
}

/** The digest of a record without its reading. */
function recordDigest(record: RootRecord): string {
  const { hostClock: _reading, ...content } = record;
  return crypto.createHash('sha256').update(JSON.stringify(content)).digest('hex');
}

/** The record ready to be written, its reading bound to this content. */
function sealed(record: RootRecord): RootRecord {
  if (record.hostClock) record.hostClock.recordDigest = recordDigest(record);
  return record;
}

/**
 * Now on a root's timeline as the host's monotonic clock measured it since the last write.
 * @returns Epoch milliseconds, or undefined when the stored reading is missing, of another boot, or the
 * record changed since: a server from before #235 keeps the reading whatever it writes, also a time
 * or a clock offset that the reading does not fit.
 */
function measuredNow(record: RootRecord, reading: HostClockReading): number | undefined {
  const last = record.hostClock;
  if (!last || !Number.isFinite(last.timelineMs) || last.recordDigest !== recordDigest(record)) return undefined;
  const elapsed = hostClockElapsedMs(last, reading);
  return elapsed === undefined ? undefined : last.timelineMs + elapsed;
}

/**
 * Now on a root's timeline, in epoch milliseconds: the clock plus the root's offset, and never before
 * a time the record holds or the monotonic clock measured, also when it is read without the lock.
 */
export function rootNow(record: RootRecord): number {
  return Math.max(Date.now() + clockOffsetMs(record), measuredNow(record, readHostClock()) ?? -Infinity, latestRecordedMs(record));
}

/**
 * Notes a running task as seen at least its measured time after its start, so time it ran before a
 * clock was set back counts though no note recorded it; the clock offset then rises from there.
 */
function noteMeasured(record: RootRecord, measured: RootTaskElapsed): void {
  const task = record.tasks.findLast(entry => entry.taskHandle === measured.taskHandle && !entry.endedAt);
  const start = task ? Date.parse(task.startedAt) : NaN;
  if (!task || !Number.isFinite(start) || !Number.isFinite(measured.elapsedMs) || measured.elapsedMs <= 0) return;
  const floor = start + measured.elapsedMs;
  const seen = task.seenAt ? Date.parse(task.seenAt) : NaN;
  if (!(seen >= floor)) task.seenAt = new Date(floor).toISOString();
}

/**
 * Raises the root's clock offset when the clock is behind the root's timeline, so after a clock is set
 * back the timeline goes on from where it was instead of placing new work inside earlier intervals,
 * where the union would not count it. Runs under the record's lock, so servers agree on the offset.
 *
 * With a usable reading of the host's monotonic clock the time since the last write is known, and the
 * larger of it and the wall clock's counts. Where no boot has a name, a reboot can pass for the same
 * boot; the timeline then still goes on from the last write, and no server it noted has survived.
 *
 * Without one, every time written is the root's now, so a clock behind one was set back. Tasks running
 * then ran an unknown time since their last note, at most a note interval, so the timeline goes on a
 * full note interval after the latest written time and they are noted up to there: at most one interval
 * too many per change, which fails closed. Their measured time, given later, only raises their times
 * further.
 * @param answers - Which servers live, asked before the lock.
 * @param measured - A running task's measured time; applied after the check, so the drift of a
 * monotonic clock against the wall clock never reads as a clock set back.
 * @returns Now on the root's timeline.
 */
function advanceRootClock(record: RootRecord, answers: ProcessAnswers, measured?: RootTaskElapsed): number {
  const clock = Date.now() + clockOffsetMs(record);
  const written = latestRecordedMs(record);
  const reading = readHostClock();
  const measuredNowMs = measuredNow(record, reading);
  const setBackUnmeasured = measuredNowMs === undefined && clock < written;
  // Applied whether or not the check saw a change: without a usable reading, a clock set back by less
  // than the time since the last write passes it, and only this keeps what the task ran. A measured time
  // ahead of the clock, by drift or a set-back clock, raises the offset below by as much, so the next
  // write does not find the clock behind it and charges no note interval.
  if (measured) noteMeasured(record, measured);
  let now = Math.max(clock, measuredNowMs ?? -Infinity, latestRecordedMs(record));
  if (setBackUnmeasured && record.tasks.some(task => isRootTaskActive(task, answers))) {
    now = Math.max(now, written + ROOT_SEEN_INTERVAL_MS);
  }
  if (now > clock) record.clockOffsetMs = clockOffsetMs(record) + (now - clock);
  record.hostClock = { ...reading, timelineMs: now };
  return now;
}

/**
 * Notes every task seen running, so its time keeps counting if its server dies unseen. Every write
 * of the record does this, so what a check counted stays counted: a running task counts up to now,
 * and after its server dies up to this note.
 * @param now - Now on the root's timeline, never before a recorded time.
 */
function noteRunningTasks(record: RootRecord, now: number, answers: ProcessAnswers): void {
  for (const task of runningTasks(record, answers)) task.seenAt = new Date(now).toISOString();
}

/** Minutes a continued session may run beyond `maxMinutes`; records before #228 have the default. */
export function rootGraceMinutes(root: RootRecord): number {
  return root.limits.graceMinutes ?? DEFAULT_ROOT_LIMITS.graceMinutes;
}

/**
 * The running time of a root: the union of its tasks' intervals, so idle time between calls does not
 * count and tasks running side by side count once.
 * @param now - Reference time on the root's timeline, in epoch milliseconds; by default its now.
 * @param answers - Which servers live; by default asked at once, which can start a program.
 * @returns Milliseconds.
 */
export function rootRunningMs(root: RootRecord, now = rootNow(root), answers: ProcessAnswers = askNow): number {
  const intervals = root.tasks
    .map(task => {
      const start = Date.parse(task.startedAt);
      const seen = Date.parse(task.seenAt ?? task.startedAt);
      const end = task.endedAt ? Date.parse(task.endedAt) : isRootTaskActive(task, answers) ? Math.max(now, seen) : seen;
      return [start, Math.max(start, end)] as const;
    })
    .filter(([start, end]) => Number.isFinite(start) && Number.isFinite(end) && end > start)
    .sort((a, b) => a[0] - b[0]);
  let total = root.refundedMs ?? 0;
  let coveredTo = -Infinity;
  for (const [start, end] of intervals) {
    if (end <= coveredTo) continue;
    total += end - Math.max(start, coveredTo);
    coveredTo = end;
  }
  return total;
}

/**
 * Builds the `ROOT_LIMIT` error for a root whose running time (and optional grace) is exhausted.
 * @param record - Root record whose limits were reached.
 * @param usedMs - Running time counted against the root in milliseconds.
 * @param continuation - Whether the refused task continues a session of this root.
 */
export function rootTimeLimitError(record: Pick<RootRecord, 'rootHandle' | 'limits'>, usedMs: number, continuation = false): ToolError {
  const grace = rootGraceMinutes(record as RootRecord);
  const counted = 'counted while its tasks run, not between calls';
  const raise = `For more, raise rootLimits.maxMinutes (up to ${ROOT_LIMIT_BOUNDS.maxMinutes}) or rootLimits.graceMinutes in ${getConfigFile()}; it applies to new roots.`;
  // Past the grace too, a continuation would be refused as well, so the advice to continue is left out.
  if (continuation || grace === 0 || usedMs >= (record.limits.maxMinutes + grace) * 60_000) {
    return new ToolError(
      'ROOT_LIMIT',
      `Root ${record.rootHandle} used its ${record.limits.maxMinutes} minutes of running time${grace ? ` and the ${grace} more minutes a continued session gets` : ''} (${counted})${grace ? '' : '; rootLimits.graceMinutes is 0, so a continued session gets no more minutes'}. ${raise} Or start a new task without root_handle and session_handle, restating the work.`,
    );
  }
  return new ToolError(
    'ROOT_LIMIT',
    `Root ${record.rootHandle} used its ${record.limits.maxMinutes} minutes of running time (${counted}). To finish a task, continue its session with session_handle: a continued session gets ${grace} more minutes. ${raise} Or start a new root without root_handle.`,
  );
}

/**
 * Refuses a root that is cancelled or out of running time.
 * @param now - Now on the root's timeline.
 * @param answers - Which servers live, asked before the lock.
 * @param continuation - The task continues a session of this root, which may use the grace minutes.
 * @returns The milliseconds of running time left to it.
 */
function assertUsable(
  record: RootRecord,
  now: number,
  answers: ProcessAnswers,
  continuation = false,
): { remainingMs: number; baseRemainingMs: number } {
  if (record.state === 'cancelled') throw new ToolError('ABORTED', `Root ${record.rootHandle} was cancelled.`);
  const grace = rootGraceMinutes(record);
  const usedMs = rootRunningMs(record, now, answers);
  const baseRemainingMs = record.limits.maxMinutes * 60_000 - usedMs;
  const remainingMs = baseRemainingMs + (continuation ? grace : 0) * 60_000;
  if (remainingMs > 0) return { remainingMs, baseRemainingMs };
  throw rootTimeLimitError(record, usedMs, continuation);
}

function assertFreeSlot(record: RootRecord, answers: ProcessAnswers): void {
  const running = runningTasks(record, answers).length;
  if (running >= record.limits.maxConcurrent) {
    throw new ToolError('ROOT_LIMIT', `Root ${record.rootHandle} already runs ${running} tasks, its limit; wait for one to finish.`);
  }
}

function charge(record: RootRecord): void {
  if (record.calls >= record.limits.maxCalls) {
    throw new ToolError('ROOT_LIMIT', `Root ${record.rootHandle} used its ${record.limits.maxCalls} calls.`);
  }
  record.calls++;
}

/** Whether a root task already owns a worker session (initial, or a later turn such as a review). */
function taskHasSession(task: RootTask, sessionHandle: string): boolean {
  return task.sessionHandle === sessionHandle || Boolean(task.sessionHandles?.includes(sessionHandle));
}

/**
 * Reserves one task of a root, atomically with every limit it is subject to.
 * @param handle - Target root handle.
 * @param request - The task, its parent, the worker session it continues, and an optional monotonic clock.
 * @returns The task's depth, its parent, named or inherited, its deadline, remaining times, continuation flag,
 * and `accountedAtMs` captured monotonically at the accounting point inside the lock (before the awaited write).
 * @throws `ROOT_LIMIT` at a limit, `ABORTED` for a cancelled root, `SESSION_BUSY` while the same task
 * is reserved or when the root kept changing during the call, `INPUT_LIMIT` for a parent
 * outside the root or another than a continued session has, `SESSION_INVALID` without such a root.
 */
export function reserveRootTask(
  handle: string,
  request: { taskHandle: string; parentTask?: string; continues?: string; continuesTask?: string; clock?: () => number },
): Promise<{
  depth: number;
  parentTask?: string;
  deadlineMs: number;
  remainingMs: number;
  baseRemainingMs: number;
  continuation: boolean;
  accountedAtMs: number;
}> {
  return updateRoot(handle, (record, now, answers) => {
    // A continuation is classified once, here, and its entry keeps the class for its later rounds.
    // A seeded continuation has a fresh session, so it matches its predecessor by task handle (#330).
    const earlier =
      (request.continuesTask ? record.tasks.findLast(task => task.taskHandle === request.continuesTask) : undefined) ??
      (request.continues ? record.tasks.findLast(task => taskHasSession(task, request.continues!)) : undefined);
    const continuation = Boolean(earlier);
    const { remainingMs, baseRemainingMs } = assertUsable(record, now, answers, continuation);
    // Capture monotonic time at the accounting point inside the lock so lock wait is excluded and persistence is included.
    const accountedAtMs = (request.clock ?? (() => performance.now()))();
    if (record.tasks.some(task => task.taskHandle === request.taskHandle && isRootTaskActive(task, answers))) {
      throw new ToolError('SESSION_BUSY', `Task ${request.taskHandle} is already starting in this root.`);
    }
    // A parent must exist before its child, so the tree has no cycle; a repeated handle could otherwise name itself.
    if (request.parentTask === request.taskHandle) throw new ToolError('INPUT_LIMIT', 'A task cannot be its own parent.');
    const parent = request.parentTask ? record.tasks.find(task => task.taskHandle === request.parentTask) : undefined;
    if (request.parentTask && !parent) throw new ToolError('INPUT_LIMIT', `Task ${request.parentTask.slice(0, 80)} is not in this root.`);
    // A continuation keeps its place, so naming a shallower parent cannot buy depth.
    if (earlier && request.parentTask && request.parentTask !== earlier.parentTask) {
      throw new ToolError('INPUT_LIMIT', 'A continued session keeps its parent; omit parent_task.');
    }
    const depth = earlier?.depth ?? (parent ? parent.depth + 1 : 1);
    if (depth > record.limits.maxDepth) throw new ToolError('ROOT_LIMIT', `Root ${handle} allows a depth of ${record.limits.maxDepth}.`);
    if (request.parentTask && !earlier) {
      const maxChildren = record.limits.maxChildren ?? DEFAULT_ROOT_LIMITS.maxChildren;
      const children = new Set(
        record.tasks.filter(task => task.parentTask === request.parentTask && !task.continuation).map(task => task.taskHandle),
      );
      if (children.size >= maxChildren) {
        throw new ToolError('ROOT_LIMIT', `Task ${request.parentTask} already has ${children.size} children, the limit of root ${handle}.`);
      }
    }
    assertFreeSlot(record, answers);
    charge(record);
    const parentTask = request.parentTask ?? earlier?.parentTask;
    record.tasks.push({
      taskHandle: request.taskHandle,
      pid: process.pid,
      pidIdentity: ownProcessIdentity(),
      ...(parentTask ? { parentTask } : {}),
      depth,
      ...(earlier ? { continuation: true } : {}),
      startedAt: new Date(now).toISOString(),
    });
    // What is left is a length, so the deadline is on this process's clock, which its caller compares with.
    return {
      depth,
      ...(parentTask ? { parentTask } : {}),
      deadlineMs: Date.now() + remainingMs,
      remainingMs,
      baseRemainingMs,
      continuation,
      accountedAtMs,
    };
  });
}

/**
 * Binds a reserved task to its worker session just before the turn starts, the last point where a
 * cancellation can still prevent it.
 * @throws `ABORTED` for a cancelled root or a task whose cancel was requested, `ROOT_LIMIT` for a root out of time.
 */
export function bindRootTask(
  handle: string,
  taskHandle: string,
  sessionHandle: string,
  writer?: { file: string; token: string },
): Promise<void> {
  return updateRoot(handle, (record, now, answers) => {
    const task = record.tasks.findLast(entry => entry.taskHandle === taskHandle);
    if (!task) throw new ToolError('PROTOCOL_ERROR', `Task ${taskHandle} has no reservation in root ${handle}.`);
    if (task.cancelRequestedAt) throw new ToolError('ABORTED', `Task ${taskHandle} was cancelled.`);
    assertUsable(record, now, answers, Boolean(task.continuation));
    task.sessionHandle = sessionHandle;
    if (writer) task.writer = writer;
  });
}

/**
 * Charges one more backend turn of a running task, such as a fix round or a review;
 * records any extra session handles opened by the task so continuations keep the root, and lets
 * a continued session's turn use the grace minutes.
 * @throws `ROOT_LIMIT` at a limit, `ABORTED` for a cancelled root or a task whose cancel was requested.
 */
export function reserveRootCall(handle: string, taskHandle?: string, sessionHandle?: string): Promise<void> {
  return updateRoot(handle, (record, now, answers) => {
    const task = taskHandle ? record.tasks.findLast(entry => entry.taskHandle === taskHandle) : undefined;
    // The task's server may not have looked at the root since the request.
    if (task?.cancelRequestedAt) throw new ToolError('ABORTED', `Task ${taskHandle} was cancelled.`);
    assertUsable(record, now, answers, Boolean(task?.continuation));
    charge(record);
    if (sessionHandle && task && !taskHasSession(task, sessionHandle)) {
      task.sessionHandles = [...(task.sessionHandles ?? []), sessionHandle];
    }
  });
}

/**
 * Notes a running task as seen, so its time counts if its server dies; every write of the root does the same.
 * @param measured - The task's running time measured by its server, which a clock set back cannot shorten.
 */
export function touchRootTask(handle: string, measured?: RootTaskElapsed): Promise<void> {
  return updateRoot(handle, () => undefined, measured);
}

/**
 * Marks a task ended; its charge stays.
 * @param elapsedMs - The task's running time since its reservation on its server's monotonic clock;
 * its end is at least that long after its start.
 */
export function endRootTask(handle: string, taskHandle: string, elapsedMs?: number): Promise<void> {
  return updateRoot(
    handle,
    (record, now) => {
      const task = record.tasks.findLast(entry => entry.taskHandle === taskHandle && !entry.endedAt);
      if (task) task.endedAt = new Date(now).toISOString();
    },
    elapsedMs === undefined ? undefined : { taskHandle, elapsedMs },
  );
}

/**
 * Removes a reservation whose turn this process knows did not start and returns its charge; the time
 * it took, such as a form left open, stays counted in `refundedMs`, so the record does not grow.
 * @param elapsedMs - As for {@link endRootTask}.
 */
export function refundRootTask(handle: string, taskHandle: string, elapsedMs?: number): Promise<void> {
  return updateRoot(
    handle,
    (record, now, answers) => {
      const index = record.tasks.findLastIndex(entry => entry.taskHandle === taskHandle && !entry.endedAt);
      if (index < 0) return;
      record.tasks[index]!.endedAt = new Date(now).toISOString();
      const before = rootRunningMs(record, now, answers);
      record.tasks.splice(index, 1);
      // Later tasks start after it on the root's timeline, so its share cannot be counted twice.
      record.refundedMs = (record.refundedMs ?? 0) + Math.max(0, before - rootRunningMs(record, now, answers));
      record.calls = Math.max(0, record.calls - 1);
    },
    elapsedMs === undefined ? undefined : { taskHandle, elapsedMs },
  );
}

/**
 * Marks a root cancelled: no reservation succeeds from here on. Stopping its workers is the caller's.
 * @param store - An open state to change instead of that of this process's data directory.
 * @returns The record.
 * @throws `SESSION_INVALID` without such a root.
 */
export function cancelRoot(handle: string, store?: StateStore): Promise<RootRecord> {
  return updateRoot(
    handle,
    record => {
      record.state = 'cancelled';
      return record;
    },
    undefined,
    store,
  );
}

/**
 * Asks the server that runs a task to cancel it, by a mark in the task's entry of its root. The mark belongs to
 * that run: a later entry of the same handle or a later process with the same PID does not have it.
 * @param task - The task and the server its record names.
 * @param store - An open state to change instead of that of this process's data directory.
 * @returns `ended` when that run had left the root, `missing` when the root never held it; nothing is asked then.
 * @throws `SESSION_INVALID` without such a root.
 */
export function requestTaskCancel(
  handle: string,
  { taskHandle, serverPid, serverIdentity }: { taskHandle: string; serverPid: number; serverIdentity?: string },
  store?: StateStore,
): Promise<'requested' | 'ended' | 'missing'> {
  return updateRoot(
    handle,
    (record, now) => {
      const entry = record.tasks.findLast(
        task =>
          task.taskHandle === taskHandle &&
          task.pid === serverPid &&
          (!task.pidIdentity || !serverIdentity || task.pidIdentity === serverIdentity),
      );
      if (!entry) return 'missing';
      if (entry.endedAt) return 'ended';
      entry.cancelRequestedAt ??= new Date(now).toISOString();
      return 'requested';
    },
    undefined,
    store,
  );
}

/** Whether a task's own server has to stop it: its root is cancelled, or its latest entry there has a request. */
export function isTaskCancelRequested(root: RootRecord, taskHandle: string): boolean {
  if (root.state === 'cancelled') return true;
  return Boolean(root.tasks.findLast(task => task.taskHandle === taskHandle)?.cancelRequestedAt);
}

/** Removes a root that no task used; the time of refunded reservations goes with it. */
export async function removeUnusedRoot(handle: string): Promise<void> {
  assertRootHandle(handle);
  await openState();
  return updateRecord({
    place: state().roots.place(handle),
    read: () => readRoot(handle),
    change: record => ({ remove: record?.tasks.length === 0, result: undefined }),
  });
}

/** The first root with a task that `holds`, or null, and why the roots that could not be read were not looked at. */
function searchRoots(holds: (task: RootTask) => boolean, store = state()) {
  let found: RootRecord | null = null;
  const unread = eachRecord(store.roots.entries(), ({ handle, read }) => {
    if (found) return;
    const root = toRoot(handle, read, store);
    if (root?.tasks.some(holds)) found = root;
  });
  return { found: found as RootRecord | null, unread };
}

/**
 * The root with a task that `holds`, or null when no root has one.
 * @param sought - Names what is looked for in the error.
 * @throws `PROTOCOL_ERROR` without a match while a root is damaged.
 */
function findRoot(sought: string, holds: (task: RootTask) => boolean): RootRecord | null {
  const { found, unread } = searchRoots(holds);
  if (found || !unread.length) return found;
  // Severe on purpose: one damaged root refuses this lookup of each session or task without a readable root. Taking it
  // for no root would start work outside its limits.
  throw new ToolError(
    'PROTOCOL_ERROR',
    `${unread.map(({ error }) => error.message).join(' ')} The root of ${sought} could be ${unread.length > 1 ? 'one of these' : 'this one'}, and its limits would then be passed. Start a new task without session_handle and parent_task, restating the work.`,
  );
}

/**
 * The root that holds a worker session, so a continuation stays under its budget.
 * @throws `PROTOCOL_ERROR` when only a damaged root could hold it.
 */
export function findRootOfSession(sessionHandle: string): RootRecord | null {
  return findRoot(`session ${sessionHandle.slice(0, 80)}`, task => taskHasSession(task, sessionHandle));
}

/**
 * The root that holds a task.
 * @throws `PROTOCOL_ERROR` when only a damaged root could hold it.
 */
export function findRootOfTask(taskHandle: string): RootRecord | null {
  return findRoot(`task ${taskHandle.slice(0, 80)}`, task => task.taskHandle === taskHandle);
}

/** A task that its server has reserved in a root and that need not have a record yet. */
export interface StartingTask {
  taskHandle: string;
  rootHandle: string;
  serverPid: number;
  serverIdentity?: string;
  starting: true;
}

/**
 * Finds the reservation of a task without a record, held by a live server (#507).
 * @param store - An open state to search instead of that of this process's data directory.
 * @returns Null when no root holds one.
 * @throws `PROTOCOL_ERROR` when only a damaged root could hold it.
 */
export function findStartingTask(taskHandle: string, store?: StateStore): StartingTask | null {
  const holds = (task: RootTask) => task.taskHandle === taskHandle && !task.endedAt && isRootTaskServerAlive(task);
  const { found, unread } = searchRoots(holds, store);
  const entry = found?.tasks.findLast(holds);
  if (found && entry) {
    const { pid, pidIdentity } = entry;
    return {
      taskHandle,
      rootHandle: found.rootHandle,
      serverPid: pid,
      ...(pidIdentity ? { serverIdentity: pidIdentity } : {}),
      starting: true,
    };
  }
  if (!unread.length) return null;
  throw new ToolError(
    'PROTOCOL_ERROR',
    `Task ${taskHandle} has no record, and whether it is starting cannot be told: ${unread.map(({ error }) => error.message).join(' ')}`,
  );
}

/**
 * Removes roots past their retention that no running task uses. One that alone cannot be read or removed
 * is named in a warning and stays.
 * @param now - Reference time in epoch milliseconds.
 * @param keep - Root handle to spare, such as one the caller is about to reserve.
 * @throws When the roots cannot be listed, or with an error that concerns the whole store.
 */
export async function pruneRoots(now = Date.now(), keep?: string): Promise<void> {
  await openState();
  const { roots, isStoreFailure } = state();
  const isPast = (root: RootRecord | null): root is RootRecord =>
    root !== null && root.rootHandle !== keep && now - Date.parse(root.createdAt) >= ROOT_RETENTION_MS;
  const removeIfPast = async ({ handle, read }: StoredEntry) => {
    // Most roots are recent: they are told without their lock.
    if (!isPast(toRoot(handle, read))) return;
    await updateRecord({
      place: roots.place(handle),
      read: () => readRoot(handle),
      processes: (root, answers) => void (root && runningTasks(root, answers)),
      change: (root, answers) => ({ remove: isPast(root) && !runningTasks(root, answers).length, result: undefined }),
    });
  };
  await sweepRecords(roots.entries(), removeIfPast, isStoreFailure);
}
