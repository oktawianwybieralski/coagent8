/**
 * Cancels tasks and roots through their stored records, for a process that does not run the work: another
 * server, the live panel or the command line (#243). A server that runs a task reads its root anyway and stops
 * the task there; nothing here signals a process.
 *
 * @packageDocumentation
 */
import { ToolError } from '../contracts/error.js';
import { openDatabaseStore } from './database-store.js';
import { isRootHandle } from './identity.js';
import type { StateStore } from './record-store.js';
import type { RootTask } from './root-record.js';
import { cancelRoot, findStartingTask, isRootTaskServerAlive, readRoot, requestTaskCancel, type StartingTask } from './roots.js';
import { state } from './state.js';
import type { DelegationTask, TaskState } from './task-record.js';
import { readTask, readTaskState } from './tasks.js';

/** How long a cancel waits for the final state of what it stops. */
export const CANCEL_SETTLE_MS = 15 * 1000;
const SETTLE_POLL_MS = 100;

/** What a cancel may claim. */
export interface CancelResult {
  /** False when nothing was cancelled; true also when the cancel was requested and no end was observed. */
  cancelled: boolean;
  message: string;
  /** How a task stands that has no record to read a state from (#507). */
  state?: 'starting' | 'not_started';
  /** The other server process that took the session's turn after the stop in this one; `message` does not tell of it (#507). */
  turnTakenBy?: number;
}

/** Where the records are, and what bounds the wait for the end. */
export interface CancelOptions {
  /** The state to work in (default: the open one of this process's data directory). */
  store?: StateStore;
  waitMs?: number;
  /** Ends the wait early, as if it had run out; a request that was stored stays. */
  signal?: AbortSignal;
}

/** Looks until `look` gives a value or the wait is over, then returns what the last look gave. */
async function lookUntil<T>(look: () => T | undefined, { waitMs = CANCEL_SETTLE_MS, signal }: CancelOptions): Promise<T | undefined> {
  const deadline = performance.now() + waitMs;
  for (;;) {
    const found = look();
    if (found !== undefined || signal?.aborted || performance.now() >= deadline) return found;
    await new Promise(resolve => setTimeout(resolve, SETTLE_POLL_MS));
  }
}

const readState = (taskHandle: string, store: StateStore) => readTaskState(taskHandle, () => store.tasks.read(taskHandle));

/**
 * The record of a task, or its reservation while a live server starts it.
 * @param store - An open state to search instead of that of this process's data directory.
 * @returns Null when there is neither.
 * @throws What {@link readTask} and {@link findStartingTask} throw.
 */
export function findTaskToCancel(taskHandle: string, store?: StateStore): DelegationTask | StartingTask | null {
  const recorded = () => readTask(taskHandle, store && (() => store.tasks.read(taskHandle)));
  // A start gets its record before it leaves the root, so one in neither look can have got it between them.
  return recorded() ?? findStartingTask(taskHandle, store) ?? recorded();
}

/** Why there is nothing to cancel in a task, or undefined for one that runs. */
export function nothingToCancel(taskHandle: string, task: Pick<DelegationTask, 'state'> | null): CancelResult | undefined {
  if (!task) return { cancelled: false, message: `Task '${taskHandle}' not found.` };
  if (task.state === 'running') return undefined;
  return { cancelled: false, message: `Task '${taskHandle}' already ended (${task.state}); nothing to cancel.` };
}

/** The answer for a task whose cancel was observed to its end. */
export const taskCancelled = (taskHandle: string): CancelResult => ({
  cancelled: true,
  message: `Task '${taskHandle}' execution cancelled and final state stored.`,
});

/** The answer for a task whose start ended without a turn, as every start does that a cancel reached (#507). */
export const startEnded = (taskHandle: string): CancelResult => ({
  cancelled: true,
  message: `Task '${taskHandle}' did not start: its start ended before the first turn, so it has no record.`,
  state: 'not_started',
});

/**
 * What a cancel may claim: a task that ended in another state before the cancel took effect was not
 * cancelled, whatever the request reached.
 */
export function observedCancel<T extends CancelResult>(
  result: T,
  subject: string,
  tasks: readonly { taskHandle: string; state: string }[],
): T | CancelResult {
  const endedOtherwise =
    result.cancelled &&
    tasks.length > 0 &&
    tasks.every(({ state }) => state !== 'running' && state !== 'cancelled' && state !== 'unreadable');
  if (!endedOtherwise) return result;
  const ends = tasks.map(({ taskHandle, state }) => `${taskHandle} ended as ${state}`).join(', ');
  return { cancelled: false, message: `${subject} was not cancelled: ${ends}.` };
}

/**
 * What to add to the final message of a cancel: the turn that goes on in another server, or nothing. It is separate,
 * because {@link observedCancel} and {@link observedTaskCancel} can replace the message.
 */
export const turnTakenNotice = ({ turnTakenBy }: CancelResult): string =>
  turnTakenBy
    ? ` Another CoAgent8 server process (PID ${turnTakenBy}) has started a turn in the session since the cancel in this server, which goes on.`
    : '';

/** The answer for a task that had ended before the cancel, while its record does not say so yet. */
const endNotStored = (taskHandle: string): CancelResult => ({
  cancelled: false,
  message: `Task '${taskHandle}' had ended before the cancel; its final state is not stored yet.`,
});

/**
 * Makes the answer of a task cancel agree with the state given beside it, which can have been read after what
 * the answer was made from. Without a final state that can be read the answer stays.
 */
export function observedTaskCancel(result: CancelResult, taskHandle: string, state: TaskState | 'unreadable' | undefined): CancelResult {
  if (!state || state === 'running' || state === 'unreadable') return result;
  if (result.message === endNotStored(taskHandle).message) return nothingToCancel(taskHandle, { state })!;
  const reached = result.cancelled && state === 'cancelled' ? taskCancelled(taskHandle) : result;
  return observedCancel(reached, `Task '${taskHandle}'`, [{ taskHandle, state }]);
}

/** Stores the request in the root; a root that is gone, also since the caller saw it, holds no task (#507). */
async function requestInRoot(rootHandle: string, task: DelegationTask | StartingTask, store: StateStore) {
  try {
    return await requestTaskCancel(rootHandle, task, store);
  } catch (err) {
    if (err instanceof ToolError && err.code === 'SESSION_INVALID') return 'missing';
    throw err;
  }
}

/**
 * Asks the live server that runs or starts a task to cancel it, and waits for the end.
 * @param task - Its record, `running`, of another process, or its reservation there.
 * @returns What was observed. A server of a version without such requests does not answer one. `not_started` follows
 * the end of the reservation; the continuation claim and the `request_id` can be held for a moment after it.
 * @throws `SESSION_BUSY` when no root record holds the running task, so that its server cannot be asked; and
 * what a damaged root, a damaged record of a task that no root holds, or the store throws.
 */
export async function cancelTaskOfOtherServer(task: DelegationTask | StartingTask, options: CancelOptions = {}): Promise<CancelResult> {
  const { store = state() } = options;
  const { taskHandle, rootHandle, serverPid } = task;
  const wasStarting = 'starting' in task;
  const request = rootHandle === undefined ? 'missing' : await requestInRoot(rootHandle, task, store);
  if (request === 'missing') {
    // The caller's look is older than that at the root: the task can have got its record, and ended, since.
    const recorded = readTask(taskHandle, () => store.tasks.read(taskHandle));
    // A start that ended leaves its root.
    if (wasStarting && !recorded) return startEnded(taskHandle);
    const nothing = recorded && nothingToCancel(taskHandle, recorded);
    if (nothing) return nothing;
    throw new ToolError(
      'SESSION_BUSY',
      `Cannot cancel task '${taskHandle}': actively running in another CoAgent8 server process (PID ${serverPid}), and no root record holds it, through which that server is asked. Cancel it in the client that started it.`,
    );
  }
  const isRequestHeld = () =>
    readRoot(rootHandle!, store)?.tasks.some(entry => entry.taskHandle === taskHandle && entry.cancelRequestedAt && !entry.endedAt);
  /** The state the task ended in, or undefined while it runs or starts. */
  const endNow = () => {
    let now: TaskState | 'unreadable' | 'not_started' | undefined = readState(taskHandle, store);
    if (!now) {
      if (!wasStarting) return 'unreadable';
      if (isRequestHeld()) return undefined;
      // A record is written before its task leaves the root, so one still missing now was never written.
      now = readState(taskHandle, store) ?? 'not_started';
    }
    return now === 'running' ? undefined : now;
  };
  // A start can have ended since the last look of the wait.
  const ended = (await lookUntil(endNow, options)) ?? (wasStarting ? endNow() : undefined);
  if (ended === 'not_started') return startEnded(taskHandle);
  if (request === 'ended') {
    return ended ? nothingToCancel(taskHandle, { state: ended as TaskState })! : endNotStored(taskHandle);
  }
  if (ended === 'unreadable') {
    return { cancelled: true, message: `Task '${taskHandle}' cancellation requested, not confirmed: its record cannot be read.` };
  }
  if (ended) return observedTaskCancel(taskCancelled(taskHandle), taskHandle, ended);
  if (wasStarting && !readState(taskHandle, store)) {
    return {
      cancelled: true,
      message: `Task '${taskHandle}' cancellation requested, not confirmed: the CoAgent8 server that starts it (PID ${serverPid}) has not ended the start within the wait. Read its root ${rootHandle} again shortly; cancelling that root, with all its tasks, also reaches a server of an older version, which ignores the request.`,
      state: 'starting',
    };
  }
  return {
    cancelled: true,
    message: `Task '${taskHandle}' cancellation requested, not confirmed: the CoAgent8 server that runs it (PID ${serverPid}) stored no end within the wait. The task may still be stopping, or that server is of an older version that ignores the request. Read the task again shortly; cancelling its root ${rootHandle}, with all its tasks, also reaches an older server.`,
  };
}

/** What a root's cancellation reached: the tasks that had not ended in the root when it was marked cancelled. */
export interface RootCancellation {
  /**
   * Every reached task, in the order of the root; `entry` is its place there after the wait, none when its start was
   * refunded, and `state` that of its record at the same look, none without a record.
   */
  tasks: { taskHandle: string; entry?: RootTask; state?: TaskState | 'unreadable' }[];
  /** Reached tasks that ended within the wait, in whatever state; a refunded start is no task that ended. */
  ended: string[];
  /** Reached tasks of a live server that the root still held open, or whose record was `running`, when the wait ended. */
  running: string[];
  /** Reached tasks whose server process died while their turn may have run: on POSIX a guard normally ends them some seconds after it. */
  interrupted: string[];
}

/**
 * Marks a root cancelled, so that no task starts from here on and every server stops its tasks of it, and waits
 * for their end.
 * @param options - `onMarked` runs once the mark is stored, before the wait.
 * @returns What the tasks did within the wait.
 * @throws `SESSION_INVALID` when the data directory has no such root.
 */
export async function cancelStoredRoot(
  rootHandle: string,
  { onMarked, ...options }: CancelOptions & { onMarked?: () => void } = {},
): Promise<RootCancellation> {
  const marked = (await cancelRoot(rootHandle, options.store)).tasks;
  onMarked?.();
  const store = options.store ?? state();
  const reached = marked.filter(task => !task.endedAt);
  let states = new Map<string, TaskState | 'unreadable' | undefined>();
  const stateOf = (taskHandle: string) => (states.has(taskHandle) ? states.get(taskHandle) : readState(taskHandle, store));
  // A task leaves the root just before its final state is stored: a read after this cancel must find that state.
  const isStopping = (entry: RootTask) => isRootTaskServerAlive(entry) && (!entry.endedAt || stateOf(entry.taskHandle) === 'running');
  let entries: RootTask[] = [];
  let stopping = new Set<RootTask>();
  await lookUntil(() => {
    // Read before the root, which a task leaves first: no state here is ahead of the entries.
    states = new Map(reached.map(({ taskHandle }) => [taskHandle, readState(taskHandle, store)]));
    entries = readRoot(rootHandle, store)?.tasks ?? [];
    stopping = new Set(entries.filter(isStopping));
    return stopping.size ? undefined : true;
  }, options);
  const tasks = reached.map(({ taskHandle, startedAt }) => ({
    taskHandle,
    // A root can hold an earlier entry of the same handle.
    entry: entries.find(entry => entry.taskHandle === taskHandle && entry.startedAt === startedAt),
    state: states.get(taskHandle),
  }));
  const handlesOf = (holds: (entry: RootTask) => boolean) =>
    tasks.filter(({ entry }) => entry && holds(entry)).map(task => task.taskHandle);
  return {
    tasks,
    ended: handlesOf(entry => Boolean(entry.endedAt) && !stopping.has(entry)),
    running: handlesOf(entry => stopping.has(entry)),
    // Without a session the turn had not started, as the session is bound just before it.
    interrupted: handlesOf(entry => !entry.endedAt && !isRootTaskServerAlive(entry) && Boolean(entry.sessionHandle)),
  };
}

/** The outcome of a root cancel in words. */
export function rootCancelMessage(rootHandle: string, { ended, running, interrupted }: RootCancellation): string {
  const parts = [`Root ${rootHandle} is cancelled: ${ended.length} task(s) ended.`];
  if (running.length) parts.push(`Still stopping: ${running.join(', ')}; read the root again shortly.`);
  if (interrupted.length)
    parts.push(
      `Their server ended: on Linux and macOS their processes normally end within a minute, but one that started its own session may still run: ${interrupted.join(', ')}.`,
    );
  return parts.join(' ');
}

/** A cancel by handle in a named data directory, as it was observed. */
export type StoredCancel =
  | ({ taskHandle: string; state?: TaskState | 'unreadable' | CancelResult['state'] } & Omit<CancelResult, 'state'>)
  | ({ rootHandle: string } & CancelResult & Pick<RootCancellation, 'ended' | 'running' | 'interrupted'>);

/**
 * Cancels a task or a root of a data directory, which need not be the one of this process: its database is
 * opened for writing for this call only, and neither created nor given data of 0.8.
 * @param handle - A task or root handle.
 * @throws ToolError when the cancel is refused, and the errors of a database that cannot be used.
 */
export async function cancelInDataDir(dataDir: string, handle: string, options: Omit<CancelOptions, 'store'> = {}): Promise<StoredCancel> {
  const store = await openDatabaseStore(dataDir, { create: false });
  try {
    if (isRootHandle(handle)) {
      const reached = await cancelStoredRoot(handle, { ...options, store });
      const { ended, running, interrupted } = reached;
      return { rootHandle: handle, cancelled: true, ended, running, interrupted, message: rootCancelMessage(handle, reached) };
    }
    const live = findTaskToCancel(handle, store);
    const nothing = live && 'starting' in live ? undefined : nothingToCancel(handle, live);
    const result = nothing ?? (await cancelTaskOfOtherServer(live!, { ...options, store }));
    const now = readState(handle, store);
    return { taskHandle: handle, ...observedTaskCancel(result, handle, now), ...(now ? { state: now } : {}) };
  } finally {
    store.close();
  }
}
