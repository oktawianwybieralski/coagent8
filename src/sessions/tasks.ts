/**
 * Durable records of asynchronous tasks of every role (`DELEGATE-001c`, `e`).
 *
 * @remarks
 * A record is written before a waiter can see the worker finish, so a wake-up finds the
 * complete result, or the note that it could not be stored. The work outlives the MCP request, not the
 * server; the record stays, and a running one whose server process is gone reads as `interrupted`.
 *
 * @packageDocumentation
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ToolError, type TaskRole } from '../contracts/index.js';
import { getDataDir } from '../paths.js';
import { redactDiagnostic } from '../security/redaction.js';
import { readBoundedFileSync } from '../storage/read.js';
import { canonicalPath } from '../workspace/identity.js';
import { ownProcessIdentity } from './activity.js';
import { againArguments, messageSession } from './continue-arguments.js';
import { isTaskHandle } from './identity.js';
import { DamagedRecordError, type AgingRecordTable, type EntryFilter } from './record-store.js';
import { readRoot } from './roots.js';
import { sweepRecords } from './record-sweep.js';
import { askNow, recordedProcessAlive, updateRecord, type ProcessAnswers, type RecordChange, type RecordPlace } from './record-update.js';
import { getSession, rateLimitRetentionDeadlineMs, roleProfile } from './session.js';
import { openState, state } from './state.js';
import { isTaskShaped, type DelegationTask, type TaskState } from './task-record.js';

/** Bounds reading a damaged file. */
const MAX_TASK_BYTES = 8 * 1024 * 1024;
/** Longest stored original text of a task, refused rather than cut (#330). */
export const MAX_STORED_TASK_BYTES = 256 * 1024;
/** Longest single follow-up message sent through `session` action `send`, refused rather than cut (#330). */
export const MAX_TASK_MESSAGE_BYTES = 64 * 1024;
/** Longest combined task text and follow-up messages stored on a task chain (#330). */
export const MAX_STORED_TASK_CHAIN_BYTES = 512 * 1024;
/** Maximum number of follow-up messages in one task chain (#330). */
export const MAX_TASK_MESSAGES = 100;
/** Finished records older than this are removed when a new task starts, a `rate_limited` one not before its own deadline. */
const TASK_RETENTION_MS = 7 * 24 * 3600 * 1000;

/**
 * Ensures the original text of a task fits the stored bound, refusing rather than cutting it.
 * @throws `INPUT_LIMIT` when the UTF-8 byte length exceeds {@link MAX_STORED_TASK_BYTES}.
 */
export function assertTaskTextFits(text: string): void {
  if (Buffer.byteLength(text, 'utf8') > MAX_STORED_TASK_BYTES) {
    throw new ToolError('INPUT_LIMIT', `task exceeds the ${MAX_STORED_TASK_BYTES} byte limit.`);
  }
}

/**
 * The texts a new task stores. One in an earlier session keeps those of its latest finished task of the
 * same role, so that a short follow-up is not taken for the original request (#330).
 * @returns Nothing but `refusal` when the chain would not fit its bounds.
 * @throws `INPUT_LIMIT` when the text of a new session is too long.
 */
export function storedTaskTexts(
  role: TaskRole,
  text: string,
  workspace: string,
  sessionHandle?: string,
): Pick<DelegationTask, 'originalTask' | 'messages'> & { refusal?: string } {
  if (!sessionHandle) {
    assertTaskTextFits(text);
    return { originalTask: text };
  }
  const earlier = findLatestFinishedTask(role, sessionHandle, workspace);
  const earlierMessages = Array.isArray(earlier?.messages) ? earlier.messages : [];
  const refusal = taskMessageRefusal(earlier?.originalTask, earlierMessages, text);
  if (refusal) return { refusal };
  return {
    ...(earlier?.originalTask !== undefined ? { originalTask: earlier.originalTask } : {}),
    messages: [...earlierMessages, text],
  };
}

/** Whether the record holds what a message needs to continue the task; those of `consult` and `review` before #477 do not. */
export function holdsTaskRequest(task: DelegationTask): boolean {
  if (task.role === 'review') return task.originalTask !== undefined && task.reviewRequest !== undefined;
  if (task.role === 'consult') return task.originalTask !== undefined || Boolean(task.messages?.length);
  return true;
}

/**
 * Why a follow-up message or the resulting message chain does not fit the stored bounds (#330).
 * @returns The reason, or undefined when it fits; nothing is ever cut to fit.
 */
export function taskMessageRefusal(
  originalTask: string | undefined,
  earlierMessages: readonly string[],
  message: string,
): string | undefined {
  if (Buffer.byteLength(message, 'utf8') > MAX_TASK_MESSAGE_BYTES) return `message exceeds the ${MAX_TASK_MESSAGE_BYTES} byte limit.`;
  if (earlierMessages.length >= MAX_TASK_MESSAGES) {
    return `Task message chain reached the limit of ${MAX_TASK_MESSAGES} messages; start a new task instead.`;
  }
  const bytes = [originalTask ?? '', ...earlierMessages, message].reduce((total, text) => total + Buffer.byteLength(text, 'utf8'), 0);
  return bytes > MAX_STORED_TASK_CHAIN_BYTES
    ? `Task text and follow-up messages exceed the ${MAX_STORED_TASK_CHAIN_BYTES} byte limit; start a new task instead.`
    : undefined;
}

/** Identifies one `send` call: a hash of its `request_id`, then the fingerprint of what it asked (#330). */
export function messageRequestKey(requestId: string, fingerprint: string): string {
  return `${crypto.createHash('sha256').update(requestId).digest('hex')}:${fingerprint}`;
}

/**
 * Whether a `send` call was already accepted.
 * @throws `INPUT_LIMIT` when its `request_id` stands for another message.
 */
export function isRepeatedMessage(accepted: readonly string[], key: string): boolean {
  if (accepted.includes(key)) return true;
  if (!accepted.some(other => other.startsWith(key.slice(0, key.indexOf(':') + 1)))) return false;
  throw new ToolError('INPUT_LIMIT', 'This request_id was already used for a different message.');
}

function assertTaskHandle(handle: string): void {
  if (!isTaskHandle(handle)) throw new ToolError('INPUT_LIMIT', 'Invalid task handle.');
}

/**
 * A task handle.
 * @param idempotencyKey - The caller's request id with its workspace: the same key gives the same
 * handle, so a repeated start after a lost response finds the existing task.
 * @returns A new handle.
 */
export function createTaskHandle(idempotencyKey?: string): string {
  const id = idempotencyKey
    ? crypto.createHash('sha256').update(idempotencyKey).digest('hex').slice(0, 32)
    : crypto.randomBytes(16).toString('hex');
  return `task_${id}`;
}

/** Whether a state is final. */
export function isTaskFinished(state: TaskState): boolean {
  return state !== 'running';
}

/** In-flight continuation claims owned by this process, keyed by `taskHandle` to `successorHandle`. */
const activeContinuationClaims = new Map<string, string>();

/** Shared liveness check for process-owned claims (`claimTaskRequest`, `claimTaskContinuation`). */
function isClaimHolderAlive(pid: unknown, identity: unknown, answers: ProcessAnswers = askNow): boolean {
  return typeof pid === 'number' && recordedProcessAlive(pid, typeof identity === 'string' ? identity : undefined, answers);
}

/** Whether a task record or end note already exists for `handle`. */
function hasTaskRecord(handle: string): boolean {
  return isTaskHandle(handle) && (state().tasks.has(handle) || Boolean(readEndNote(handle)));
}

/**
 * Returns the blocking successor handle of `task`, or `undefined` when `task` has no active or
 * confirmed continuation and may be claimed (#330).
 *
 * A continuation blocks when its successor already has a task record, when the record has no
 * claimer PID (confirmed or legacy claim), when another live server process holds the claim, or
 * when this process still holds it in flight. A claim whose successor has no record and whose
 * owner died or released it in this process (for example after a failed rollback write) is stale
 * and may be taken over.
 */
export function activeContinuationOf(task: DelegationTask, answers: ProcessAnswers = askNow): string | undefined {
  const successor = task.continuedBy;
  if (!successor) return undefined;
  if (hasTaskRecord(successor)) return successor;
  if (typeof task.continuedByPid !== 'number') return successor;
  if (task.continuedByPid === process.pid) {
    const sameIdentity = !task.continuedByIdentity || task.continuedByIdentity === ownProcessIdentity();
    return sameIdentity && activeContinuationClaims.get(task.taskHandle) === successor ? successor : undefined;
  }
  return isClaimHolderAlive(task.continuedByPid, task.continuedByIdentity, answers) ? successor : undefined;
}

/**
 * Whether the root leaves a task no way on by message: it was cancelled, which stops a running task before it gets one, or
 * it is damaged, which refuses a message to an ended task and not to a running one.
 */
function isRootClosed(task: DelegationTask): boolean {
  if (!task.rootHandle) return false;
  try {
    return readRoot(task.rootHandle)?.state === 'cancelled';
  } catch {
    return task.state !== 'running';
  }
}

/**
 * How a caller goes on from a task: a message to the task `send`, else a new call with `again`. A task that
 * is being continued right now would take a message only in a moment: `wait`, which no caller may take for `send`.
 */
export type WayOn = { send: string } | { wait: string } | { again: string };

/** What is said of a task whose way on is `wait`. */
export function waitText(taskHandle: string): string {
  return `Task ${taskHandle} is being continued right now; send to it again in a moment.`;
}

/**
 * Every advice about a task is written from this answer, so that no text names a call that is refused. It
 * follows the continuations of the task to the last one, reading single records by their handles. A
 * condition which passes by itself (a turn that holds the session) does not change the way on.
 */
export function wayOn(task: DelegationTask): WayOn {
  // Nothing of a broken chain can be named: a cycle, or a successor that is damaged or gone.
  const broken = { again: 'the full request' };
  const seen = new Set([task.taskHandle]);
  let last = task;
  let claimed = false;
  for (let next = activeContinuationOf(last); next; next = activeContinuationOf(last)) {
    if (seen.has(next) || seen.size > MAX_TASK_MESSAGES) return broken;
    seen.add(next);
    let successor: DelegationTask | null;
    try {
      successor = readTask(next);
    } catch {
      return broken;
    }
    if (!successor) {
      if (last.continuedByPid === undefined) return broken;
      // A claim still held: its start records the successor or gives the claim back, and either way `last` answers right.
      claimed = true;
      break;
    }
    last = successor;
  }
  const closed = isRootClosed(last);
  // A running task takes a message itself, whatever its session record and its stored request say by now.
  const running = last.state === 'running';
  const isRefused = !running && messageSession(last, last.workspace).refused;
  // A chain that refuses one byte takes no message at all. A running task counts what still waits.
  const chain = [...(last.messages ?? []), ...(running ? (last.queuedMessages ?? []) : [])];
  const isFull = taskMessageRefusal(last.originalTask, chain, 'x') !== undefined;
  if (!closed && !isFull && (running || holdsTaskRequest(last)) && !isRefused) {
    return claimed ? { wait: last.taskHandle } : { send: last.taskHandle };
  }
  const session = closed || !last.sessionHandle ? null : getSession(last.sessionHandle, { workspace: last.workspace });
  return { again: againArguments(last.role ?? 'delegate', session, last.sessionHandle) };
}

/** The refusal of a message to a task that `successor` continues; its notices say the same words. */
export function continuedError(task: DelegationTask, successor: string): ToolError {
  const way = wayOn(task);
  const continued = `Task ${task.taskHandle} was already continued by ${successor}`;
  let text: string;
  if ('again' in way) text = `${continued}; call ${task.role ?? 'delegate'} again with ${way.again} instead.`;
  else if ('send' in way) text = `${continued}; send to ${way.send} instead.`;
  else {
    const state =
      way.wait === task.taskHandle
        ? `Task ${task.taskHandle} is being continued by ${successor} right now`
        : `${continued}, which is being continued right now`;
    text = `${state}; send to ${way.wait} again in a moment.`;
  }
  return new ToolError('SESSION_BUSY', text);
}

/**
 * Changes a task record. `change` gets it as {@link readTask} shows it, or null when there is none.
 * @param processes - What else `change` asks about processes.
 */
async function updateTask<T>(
  handle: string,
  change: (task: DelegationTask | null, answers: ProcessAnswers) => RecordChange<DelegationTask, T>,
  processes?: (task: DelegationTask, answers: ProcessAnswers) => void,
): Promise<T> {
  assertTaskHandle(handle);
  await openState();
  const shown = (task: DelegationTask | null, answers: ProcessAnswers) => task && asShown(task, answers);
  return updateRecord({
    place: state().tasks.place(handle),
    read: () => readStoredTask(handle),
    processes: (stored, answers) => {
      const task = shown(stored, answers);
      if (task) processes?.(task, answers);
    },
    change: (stored, answers) => change(shown(stored, answers), answers),
  });
}

/**
 * Clears the pending claimer PID and identity on `taskHandle` once its successor record is
 * stored, making `continuedBy` final even if the successor is pruned before `taskHandle` (#330).
 */
async function confirmTaskContinuation(taskHandle: string, successorHandle: string): Promise<void> {
  if (!isTaskHandle(taskHandle)) return;
  let preview: DelegationTask | null;
  try {
    preview = readTask(taskHandle);
  } catch {
    return;
  }
  if (!preview || preview.continuedBy !== successorHandle) return;
  if (preview.continuedByPid === undefined && preview.continuedByIdentity === undefined) return;
  try {
    await updateTask(taskHandle, current => {
      if (!current || current.continuedBy !== successorHandle) return { result: undefined };
      if (current.continuedByPid === undefined && current.continuedByIdentity === undefined) return { result: undefined };
      const { continuedByPid: _pid, continuedByIdentity: _id, ...confirmed } = current;
      return { write: confirmed, result: undefined };
    });
  } catch (err) {
    process.stderr.write(
      `CoAgent8: continuation confirmation on ${taskHandle} was not recorded: ${redactDiagnostic((err as Error).message)}\n`,
    );
  }
}

/**
 * Writes a task record atomically.
 * @param task - The record.
 */
export async function writeTask(task: DelegationTask): Promise<void> {
  assertTaskHandle(task.taskHandle);
  await openState();
  // A new task of a reused handle: a note of the earlier one must not answer for it.
  if (task.state === 'running') removeEndNote(task.taskHandle);
  await state().tasks.write(task.taskHandle, task);
  if (task.continues) {
    if (activeContinuationClaims.get(task.continues) === task.taskHandle) {
      activeContinuationClaims.delete(task.continues);
    }
    await confirmTaskContinuation(task.continues, task.taskHandle);
  }
}

/**
 * Atomically marks an ended task as continued by `successorHandle` under the record's lock,
 * enforcing at most one successor per task (#330). Allows takeover when a previous claim left no
 * successor record and its claiming process died or already released the claim in this process.
 * @throws `SESSION_INVALID` when the task does not exist, `SESSION_BUSY` when it is still running
 * or has an active or confirmed continuation.
 */
export async function claimTaskContinuation(taskHandle: string, successorHandle: string): Promise<DelegationTask> {
  type Claim = { record: DelegationTask; continued?: string };
  const claim = (current: DelegationTask | null, answers: ProcessAnswers): RecordChange<DelegationTask, Claim> => {
    if (!current) throw new ToolError('SESSION_INVALID', `No task ${taskHandle.slice(0, 80)}.`);
    if (current.state === 'running') {
      throw new ToolError('SESSION_BUSY', `Task ${taskHandle} is still running; wait for it to finish before continuing it.`);
    }
    const existing = activeContinuationOf(current, answers);
    // Refused after the change: the words of the refusal read other records.
    if (existing) return { result: { record: current, continued: existing } };
    const identity = ownProcessIdentity();
    const { continuedByPid: _oldPid, continuedByIdentity: _oldIdentity, ...base } = current;
    const updated: DelegationTask = {
      ...base,
      continuedBy: successorHandle,
      continuedByPid: process.pid,
      ...(identity ? { continuedByIdentity: identity } : {}),
    };
    return { write: updated, result: { record: updated }, stored: () => activeContinuationClaims.set(taskHandle, successorHandle) };
  };
  const { record, continued } = await updateTask(taskHandle, claim, activeContinuationOf);
  if (continued) throw continuedError(record, continued);
  return record;
}

/**
 * Removes `continuedBy` from `taskHandle` when a continuation start failed before a turn started,
 * touching the record only when it still names `successorHandle` and no successor record exists (#330).
 */
export async function releaseTaskContinuation(taskHandle: string, successorHandle: string): Promise<void> {
  if (activeContinuationClaims.get(taskHandle) === successorHandle) {
    activeContinuationClaims.delete(taskHandle);
  }
  await updateTask(taskHandle, current => {
    if (!current || current.continuedBy !== successorHandle || hasTaskRecord(successorHandle)) return { result: undefined };
    const { continuedBy: _removed, continuedByPid: _pid, continuedByIdentity: _id, ...rest } = current;
    return { write: rest, result: undefined };
  });
}

/** A task record of a list, which need not have its result. */
export type ListedTask = Omit<DelegationTask, 'result'>;

/** The task records as readers see them, without those that {@link storedTask} refuses. */
function shownTasks(filter?: EntryFilter): ListedTask[] {
  return state()
    .tasks.entries(filter)
    .flatMap(({ handle, read }) => {
      try {
        const task = storedTask(handle, read);
        return task ? [asShown(task)] : [];
      } catch {
        return [];
      }
    });
}

/**
 * The finished task records of `workspace` whose sessions a task of `role` can share, the one that ended
 * last at the end. A record of an interrupted task counts from its start.
 */
function finishedTasks(role: TaskRole, workspace: string, filter?: EntryFilter): ListedTask[] {
  const canonicalWorkspace = canonicalPath(workspace);
  const found = shownTasks(filter).filter(
    task =>
      roleProfile(task.role ?? 'delegate') === roleProfile(role) &&
      isTaskFinished(task.state) &&
      canonicalPath(task.workspace) === canonicalWorkspace,
  );
  const started = (task: ListedTask) => Date.parse(task.startedAt) || 0;
  const ended = (task: ListedTask) => (task.finishedAt && Date.parse(task.finishedAt)) || started(task);
  const messages = (task: ListedTask) => (Array.isArray(task.messages) ? task.messages.length : 0);
  return found.sort((a, b) => ended(a) - ended(b) || started(a) - started(b) || messages(a) - messages(b));
}

/**
 * The most recently finished task record of `role` belonging to `sessionHandle` in `workspace` (#330).
 */
function findLatestFinishedTask(role: TaskRole, sessionHandle: string, workspace: string): ListedTask | null {
  return (
    finishedTasks(role, workspace, { sessionHandle })
      .filter(task => task.sessionHandle === sessionHandle && (task.role ?? 'delegate') === role)
      .at(-1) ?? null
  );
}

/**
 * The way to send a message about a finished review of a session that matches: to the latest that takes one
 * now, else to one that will in a moment.
 */
export function findReviewTask(
  sessionHandle: string,
  workspace: string,
  matches: (task: ListedTask) => boolean,
): Exclude<WayOn, { again: string }> | undefined {
  const matching = finishedTasks('review', workspace, { sessionHandle }).filter(
    task => task.role === 'review' && task.sessionHandle === sessionHandle && holdsTaskRequest(task) && matches(task),
  );
  let waiting: { wait: string } | undefined;
  for (const task of matching.reverse()) {
    const way = wayOn(task);
    if ('send' in way) return way;
    if ('wait' in way) waiting ??= way;
  }
  return waiting;
}

/** The handles of the tasks that run in a session, so a cancel of the session can report how they ended. */
export async function runningSessionTasks(sessionHandle: string): Promise<string[]> {
  await openState();
  return shownTasks({ sessionHandle })
    .filter(task => task.sessionHandle === sessionHandle && task.state === 'running')
    .map(task => task.taskHandle);
}

/**
 * The finished task records of one CLI session, over all its session records, the one that ended last
 * at the end (#363). A record without a `nativeSessionId`, such as an interrupted task's, belongs to it
 * when an earlier one of these shares its session record or is the task it continues.
 */
export function nativeSessionTasks(role: TaskRole, backend: string, workspace: string, nativeSessionId: string): ListedTask[] {
  const sessions = new Set<string>();
  const handles = new Set<string>();
  return finishedTasks(role, workspace).filter(task => {
    if (task.backend !== backend) return false;
    const belongs = task.nativeSessionId
      ? task.nativeSessionId === nativeSessionId
      : sessions.has(task.sessionHandle) || (task.continues !== undefined && handles.has(task.continues));
    if (belongs) {
      sessions.add(task.sessionHandle);
      handles.add(task.taskHandle);
    }
    return belongs;
  });
}

/**
 * Strips the stored request and `messages` from finished task records belonging to
 * `sessionHandle` (and `workspace` when given), regardless of `coagent8_HISTORY` (#330).
 * Reports any matching task handles that were skipped because the task is still running (for
 * example a looped task between turns whose session is idle).
 * @returns Count of stripped records, handles of skipped running tasks, and the tasks for which this failed
 * and why (a damaged one also when its session is not known).
 */
export async function stripSessionTaskTexts(
  sessionHandle: string,
  workspace?: string,
): Promise<{ stripped: number; skippedRunning: string[]; notStripped: { taskHandle: string; reason: string }[] }> {
  await openState();
  const canonicalWorkspace = workspace ? canonicalPath(workspace) : undefined;
  const holdsTexts = (task: ListedTask | null): task is ListedTask =>
    task !== null &&
    task.sessionHandle === sessionHandle &&
    (!canonicalWorkspace || canonicalPath(task.workspace) === canonicalWorkspace) &&
    (task.originalTask !== undefined ||
      task.reviewRequest !== undefined ||
      task.messages !== undefined ||
      task.queuedMessages !== undefined);
  const strip = async (handle: string, read: () => unknown): Promise<'stripped' | 'running' | undefined> => {
    // Reads of the record itself: an end note can answer for a damaged one, which still has its texts.
    read();
    const listed = storedTask(handle, read);
    if (!holdsTexts(listed)) return undefined;
    if (!isTaskFinished(asShown(listed).state)) return 'running';
    state().tasks.read(handle);
    return updateTask<'stripped' | 'running' | undefined>(handle, current => {
      if (!current || !holdsTexts(current)) return { result: undefined };
      if (!isTaskFinished(current.state)) return { result: 'running' };
      const {
        originalTask: _task,
        reviewRequest: _review,
        messages: _messages,
        queuedMessages: _queued,
        nativeSessionId: _native,
        ...rest
      } = current;
      return { write: { ...rest, result: withoutNoticeTexts(rest.result) }, result: 'stripped' };
    });
  };
  let stripped = 0;
  const skippedRunning: string[] = [];
  const notStripped: { taskHandle: string; reason: string }[] = [];
  for (const { handle, read } of state().tasks.entries({ sessionHandle })) {
    try {
      const outcome = await strip(handle, read);
      if (outcome === 'stripped') stripped++;
      else if (outcome === 'running') skippedRunning.push(handle);
    } catch (err) {
      // Named to the caller, so that one task does not keep the others from being cleaned.
      notStripped.push({ taskHandle: handle, reason: redactDiagnostic((err as Error).message, 256) });
    }
  }
  return { stripped, skippedRunning, notStripped };
}

/** The warning in a task's result that names an accepted message the worker never got (#330). */
export function undeliveredNotice(message: string, reason: string): string {
  // Redacted before it is cut, so no part of a credential is left at the cut.
  const text = redactDiagnostic(message, Number.POSITIVE_INFINITY).replace(/\s+/g, ' ').trim();
  return `Message not delivered (${redactDiagnostic(reason, 200)}): "${text.length > 200 ? `${text.slice(0, 200)}...` : text}"`;
}

/** Removes the message texts, each up to the end of its line, of {@link undeliveredNotice} from a stored result. */
function withoutNoticeTexts(result: DelegationTask['result']): DelegationTask['result'] {
  return result && { ...result, text: result.text.replace(/(Message not delivered \([^\n]*?\)): "[^\n]*/g, '$1') };
}

/**
 * Forgets a closed session's native id in the readable task records of its workspace, so no message
 * resumes it (#330). Records of other CoAgent8 sessions count too: a session that expired is continued under
 * a new handle with the same native id. A running task stores its id only when it ends, from a
 * session that is then still open.
 * @param nativeSessionId - The id the session record held before the close, if it still existed.
 */
export async function forgetNativeSession(sessionHandle: string, workspace: string, nativeSessionId?: string | null): Promise<void> {
  await openState();
  const canonicalWorkspace = canonicalPath(workspace);
  /** The record as stored, when it holds a native id of this workspace. */
  const holder = (read: () => unknown): DelegationTask | undefined => {
    try {
      const task = read() as DelegationTask;
      return task.nativeSessionId !== undefined && canonicalPath(task.workspace) === canonicalWorkspace ? task : undefined;
    } catch {
      return undefined;
    }
  };
  const holders = (filter: EntryFilter) =>
    state()
      .tasks.entries(filter)
      .flatMap(({ handle, read }) => {
        const task = holder(read);
        return task ? [{ handle, task }] : [];
      });
  const closed = new Set(
    holders({ sessionHandle })
      .filter(({ task }) => task.sessionHandle === sessionHandle)
      .map(({ task }) => task.nativeSessionId!),
  );
  if (nativeSessionId) closed.add(nativeSessionId);
  for (const id of closed) {
    for (const { handle, task } of holders({ nativeSessionId: id })) {
      if (task.nativeSessionId !== id) continue;
      await updateRecord({
        place: state().tasks.place(handle),
        read: () => holder(() => state().tasks.read(handle)),
        change: current => {
          if (current?.nativeSessionId !== id) return { result: undefined };
          const { nativeSessionId: _removed, ...rest } = current;
          return { write: rest, result: undefined };
        },
      });
    }
  }
}

interface RequestClaim {
  pid?: unknown;
  identity?: unknown;
  token?: unknown;
}

/**
 * Claims a request id while its task has no record yet, so two identical starts cannot both run.
 * A task's record is written before its turn starts, so a dead owner without one started no turn.
 * Every step keeps other changes of the claim out: a reader never sees half a claim, and a release or a
 * takeover removes only the claim it read.
 * @returns Gives the claim up; idempotent, and it never rejects: the claim then ages out.
 * @throws `SESSION_BUSY` while a live server process holds the claim.
 */
export async function claimTaskRequest(handle: string): Promise<() => Promise<void>> {
  assertTaskHandle(handle);
  await openState();
  const { claims } = state();
  const place = claims.place(handle);
  const token = crypto.randomUUID();
  const readHolder = (): RequestClaim | null => {
    try {
      return (claims.read(handle) ?? null) as RequestClaim | null;
    } catch (err) {
      // A damaged claim counts as one without an owner.
      if (err instanceof DamagedRecordError) return {};
      throw err;
    }
  };
  await updateRecord({
    place,
    read: readHolder,
    processes: (holder, answers) => void isClaimHolderAlive(holder?.pid, holder?.identity, answers),
    change: (holder, answers) => {
      if (isClaimHolderAlive(holder?.pid, holder?.identity, answers)) {
        throw new ToolError('SESSION_BUSY', 'The same request_id is still starting; read its task shortly.');
      }
      return { write: { pid: process.pid, identity: ownProcessIdentity(), token }, result: undefined };
    },
  });
  let released = false;
  return async () => {
    if (released) return;
    released = true;
    try {
      await updateRecord({ place, read: readHolder, change: holder => ({ remove: holder?.token === token, result: undefined }) });
    } catch (err) {
      process.stderr.write(`CoAgent8: the claim on ${handle} was not removed: ${(err as Error).message}\n`);
    }
  };
}

/** Attempts to store a final record before the result is given up; a full disk may clear. */
const FINAL_WRITE_ATTEMPTS = 3;
const FINAL_WRITE_RETRY_MS = 200;

/**
 * Stores a final record, so that a waiter learns the end of the worker. After failed attempts the
 * result is replaced by a short note, which fits where the result did not.
 * @param task - The final record.
 * @param write - Writes a record.
 * @returns Whether a final record was stored.
 */
export async function writeFinalTask(task: DelegationTask, write: (task: DelegationTask) => Promise<void> = writeTask): Promise<boolean> {
  for (let attempt = 1; attempt <= FINAL_WRITE_ATTEMPTS; attempt++) {
    try {
      await write(task);
      return true;
    } catch {
      await new Promise(resolve => setTimeout(resolve, FINAL_WRITE_RETRY_MS));
    }
  }
  const note: DelegationTask = {
    ...task,
    state: 'failed',
    result: {
      text: 'The worker ended, but its result could not be stored. Inspect the work tree with git status and git diff.',
      isError: true,
    },
  };
  try {
    await write(note);
    return true;
  } catch {
    return writeEndNote(note);
  }
}

const END_NOTE_FILE = /^task_[a-f0-9]{32}-[a-f0-9]{16}\.json(\.\d+\.tmp)?$/;

/** One data directory's note: another's task can have the same handle. */
function endNoteName(handle: string): string {
  const store = crypto.createHash('sha256').update(path.resolve(getDataDir())).digest('hex').slice(0, 16);
  return `${handle}-${store}.json`;
}

/**
 * Where end notes go. A waiter is told the server's, as its temporary directory can differ.
 * @param waiterDirectory - The directory a waiter was given; it is checked like any other.
 */
export function endNotesPath(waiterDirectory = process.env.coagent8_END_NOTES_DIR): string {
  return waiterDirectory || path.join(os.tmpdir(), `coagent8-notes-${process.getuid?.() ?? 'user'}`);
}

/**
 * The directory of end notes: outside the data directory, this user's alone.
 * @returns Its path, or null when it cannot be trusted, such as a link or another user's directory.
 */
function endNotesDir(create: boolean): string | null {
  const dir = endNotesPath();
  try {
    if (create) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const stat = fs.lstatSync(dir);
    if (!stat.isDirectory()) return null;
    // On Windows the temporary directory is private to the user's profile.
    if (process.getuid && (stat.uid !== process.getuid() || (stat.mode & 0o077) !== 0)) return null;
    return dir;
  } catch {
    return null;
  }
}

/**
 * Stores the end of a task outside the data directory, which has just refused it (#121).
 * @returns Whether a reader can now learn the end.
 */
function writeEndNote(note: DelegationTask): boolean {
  const dir = endNotesDir(true);
  if (!dir) return false;
  const file = path.join(dir, endNoteName(note.taskHandle));
  const temporary = `${file}.${process.pid}.tmp`;
  // End notes only tell readers that a task ended: no task text, message or native session id goes into tmpdir (#330).
  const {
    originalTask: _task,
    reviewRequest: _review,
    messages: _messages,
    queuedMessages: _queued,
    nativeSessionId: _native,
    ...compact
  } = note;
  try {
    fs.writeFileSync(temporary, JSON.stringify(compact), { mode: 0o600, flag: 'wx' });
    fs.renameSync(temporary, file);
    return true;
  } catch {
    try {
      fs.rmSync(temporary, { force: true });
    } catch {
      // Removed with the directory's old notes.
    }
    return false;
  }
}

/**
 * The end note of a task.
 * @param handle - The task handle.
 * @param startedAt - The start of the task the reader has a record of: a note of an earlier task
 * with the same handle does not count.
 */
function readEndNote(handle: string, startedAt?: string): DelegationTask | null {
  const dir = endNotesDir(false);
  if (!dir || !isTaskHandle(handle)) return null;
  try {
    const file = path.join(dir, endNoteName(handle));
    if (Date.now() - fs.statSync(file).mtimeMs >= TASK_RETENTION_MS) return null;
    const note = JSON.parse(readBoundedFileSync(file, MAX_TASK_BYTES)) as DelegationTask;
    return startedAt === undefined || note.startedAt === startedAt ? note : null;
  } catch {
    return null;
  }
}

/** @throws When the note stays: the new task must not start with it in place. */
function removeEndNote(handle: string): void {
  const dir = endNotesDir(false);
  if (dir) fs.rmSync(path.join(dir, endNoteName(handle)), { force: true });
}

/** Removes end notes past the retention of task records. */
async function pruneEndNotes(now: number): Promise<void> {
  const dir = endNotesDir(false);
  if (!dir) return;
  // A waiter can name any directory: only files named like a note are removed.
  const notes = fs
    .readdirSync(dir)
    .filter(name => END_NOTE_FILE.test(name))
    .map(name => ({ name }));
  await sweepRecords(notes, ({ name }) => {
    const file = path.join(dir, name);
    const modified = fs.statSync(file, { throwIfNoEntry: false })?.mtimeMs;
    if (modified !== undefined && now - modified >= TASK_RETENTION_MS) fs.rmSync(file, { force: true });
  });
}

/**
 * The task `read` gives, with the state it was stored in, or its end note.
 * @throws {@link DamagedRecordError} without an end note, and what `read` throws when the store cannot be used.
 */
function storedTask(handle: string, read: () => unknown): DelegationTask | null {
  let task: DelegationTask | undefined;
  try {
    const value = read();
    if (value !== undefined && !isTaskShaped(value)) throw new DamagedRecordError(`task record ${handle}`);
    task = value;
  } catch (err) {
    // The data directory itself may be what failed, so a note can answer for its record.
    const note = readEndNote(handle);
    if (note) return note;
    if (!(err instanceof DamagedRecordError)) throw err;
    throw new DamagedRecordError(`task record ${handle}`, err);
  }
  if (task === undefined) return readEndNote(handle);
  if (task.state !== 'running') return task;
  const ended = readEndNote(handle, task.startedAt);
  // A note holds no task text ({@link writeEndNote}): the record it answers for still does.
  if (ended) {
    const { originalTask, reviewRequest, messages, queuedMessages } = task;
    return {
      ...ended,
      ...(originalTask !== undefined ? { originalTask } : {}),
      ...(reviewRequest !== undefined ? { reviewRequest } : {}),
      ...(messages !== undefined ? { messages } : {}),
      ...(queuedMessages !== undefined ? { queuedMessages } : {}),
    };
  }
  return task;
}

function readStoredTask(handle: string, read = () => state().tasks.read(handle)): DelegationTask | null {
  assertTaskHandle(handle);
  return storedTask(handle, read);
}

/** A stored record as readers see it: a running one of a dead server is `interrupted`. */
function asShown<T extends ListedTask>(task: T, answers: ProcessAnswers = askNow): T {
  if (task.state !== 'running') return task;
  return recordedProcessAlive(task.serverPid, task.serverIdentity, answers) ? task : { ...task, state: 'interrupted' };
}

/**
 * Reads a task record.
 * @param handle - The task handle.
 * @param read - Gives the stored value (default: the one in the open state).
 * @returns The record, or null when there is none. A running record of a dead server reads as
 * `interrupted`: the worker ended with its server, and partial changes stay for inspection.
 * @throws `PROTOCOL_ERROR` for a damaged record without an end note, `INPUT_LIMIT` for a malformed handle, and what
 * `read` throws when the store cannot be used.
 */
export function readTask(handle: string, read?: () => unknown): DelegationTask | null {
  const task = readStoredTask(handle, read);
  return task && asShown(task);
}

/**
 * The state of one task among several, whose report an unreadable record must not prevent.
 * @param read - As for {@link readTask}.
 * @returns `unreadable` for a damaged record, undefined when there is none.
 * @throws `INPUT_LIMIT` for a malformed handle.
 */
export function readTaskState(handle: string, read?: () => unknown): TaskState | 'unreadable' | undefined {
  try {
    return readTask(handle, read)?.state;
  } catch (err) {
    if (err instanceof DamagedRecordError) return 'unreadable';
    throw err;
  }
}

/**
 * What a reader is told about a finished task.
 * @param task - The record.
 * @returns The result. An interrupted task gets a warning instead of a final answer: its stored
 * result is not final, and on POSIX its processes normally end some seconds after a server that died, but
 * one that left their process group stays (#186).
 */
export function finishedTaskText(task: DelegationTask): string {
  if (task.state === 'rate_limited') {
    const notice = rateLimitedNotice(task);
    return task.result ? `${notice}\n\n${task.result.text}` : notice;
  }
  if (task.state !== 'interrupted') return task.result?.text ?? 'The worker ended without a result.';
  const kind = task.role === 'review' ? 'review' : task.role === 'consult' ? 'consult' : 'delegation';
  const queuedCount = Array.isArray(task.queuedMessages) ? task.queuedMessages.length : 0;
  const queuedNote =
    queuedCount > 0
      ? ` ${queuedCount} accepted ${queuedCount === 1 ? 'message was' : 'messages were'} not delivered before the server ended.`
      : '';
  const way = wayOn(task);
  const successor = activeContinuationOf(task);
  const send = !successor && 'send' in way ? `continue with session (action "send", task_handle=${way.send})` : '';
  let instead = '';
  if (successor) instead = ` ${continuedError(task, successor).message}`;
  else if ('again' in way) instead = ` To continue, call ${task.role ?? 'delegate'} again with ${way.again}.`;
  const warning =
    kind === 'delegation'
      ? `The server ended before this delegation finished. On Linux and macOS its processes normally end within a minute, but one that started its own session may still be running: check them, then inspect the work tree with git status before you edit${send ? ` or ${send}` : ''}.${instead}${queuedNote}`
      : `The server ended before this ${kind} finished. On Linux and macOS its processes normally end within a minute, but one that started its own session may still be running: check them before you ${send || 'retry'}.${instead}${queuedNote}`;
  return task.result ? `${warning}\n\nStored before the server ended, not final:\n\n${task.result.text}` : warning;
}

const TOOL_OF_ROLE: Readonly<Record<TaskRole, string>> = Object.freeze({ delegate: 'delegate', review: 'review', consult: 'consult' });

/** Bound of one presented scope path. */
const PRESENTED_ENTRY_BYTES = 512;

/**
 * The scope and checks of a task as a reader may see them. The record keeps them as given. A check
 * command can carry a credential in a separate argument (`--password value`) that no redaction
 * rule recognizes, so checks are never presented, only counted; scope paths are redacted.
 * @param task - The record.
 * @returns Redacted, bounded scope paths when the record has a scope, and the number of checks.
 */
export function presentedTaskRequest(task: Pick<DelegationTask, 'scope' | 'checks'>): {
  scope?: string[];
  checksCount: number;
} {
  return {
    ...(Array.isArray(task.scope) ? { scope: task.scope.map(entry => redactDiagnostic(String(entry), PRESENTED_ENTRY_BYTES)) } : {}),
    checksCount: Array.isArray(task.checks) ? task.checks.length : 0,
  };
}

/**
 * What a caller is told of a task that stopped at its provider's limit (#262, #330): when the
 * limit resets, and how to continue ({@link wayOn}).
 * @param task - A `rate_limited` record.
 */
export function rateLimitedNotice(task: DelegationTask): string {
  const isDelegate = (task.role ?? 'delegate') === 'delegate';
  const tool = TOOL_OF_ROLE[task.role ?? 'delegate'];
  const kept = isDelegate
    ? 'The work done so far is kept in the workspace: inspect it with git status and git diff.'
    : `The ${tool} turn was told to leave the workspace unchanged, but nothing enforces that: check git status.`;
  const way = wayOn(task);
  const successor = activeContinuationOf(task);
  let next: string;
  if (successor) next = continuedError(task, successor).message;
  else if ('wait' in way) next = waitText(way.wait);
  else if ('send' in way) {
    next = `To continue after it resets without restating the task, call session with action "send", task_handle=${way.send} and a short message such as "continue"; or choose another backend for a new ${tool} call.`;
  } else next = `To continue after it resets, call ${tool} again with ${way.again}; or choose another backend for a new session.`;
  const lines = [
    "The turn stopped at the provider's limit (RATE_LIMITED); it is not resumed automatically.",
    kept,
    `The limit resets at ${task.resumeAfter ?? 'unknown'}.`,
    next,
  ];
  if (isDelegate) {
    const { scope, checksCount } = presentedTaskRequest(task);
    lines.push(
      `Original scope: ${scope?.length ? scope.join(', ') : 'the whole workspace'}.`,
      `Original checks: ${checksCount ? `${checksCount}${'send' in way ? ' (kept by session send)' : ''}` : 'none'}.`,
    );
  }
  return lines.join('\n');
}

/**
 * Removes finished task records past their retention, with old claims and end notes. One that alone cannot
 * be removed, or that cannot be read and has no end note to tell its state, is named in a warning and stays.
 * @param now - Reference time in epoch milliseconds.
 * @throws When the end notes or the records cannot be listed, or with an error that concerns the whole store.
 */
export async function pruneTasks(now = Date.now()): Promise<void> {
  try {
    await pruneEndNotes(now);
  } finally {
    // The notes are in another directory: a failure to list them says nothing about the records.
    await pruneStoredTasks(now);
  }
}

/** Removes old task records and claims; see {@link pruneTasks}. */
async function pruneStoredTasks(now: number): Promise<void> {
  await openState();
  const { tasks, claims, isStoreFailure } = state();
  const limit = now - TASK_RETENTION_MS;
  const isPast = (written: number | undefined): written is number => written !== undefined && written <= limit;
  // A claim left by a dead process is taken over by its request; one that never returns ages out.
  const removeClaim = ({ handle, place }: { handle: string; place: RecordPlace }) =>
    updateRecord({
      place,
      read: () => claims.writtenAt(handle),
      change: written => ({ remove: isPast(written), result: undefined }),
    });
  const removeTask = ({ handle, place }: { handle: string; place: RecordPlace }) =>
    updateRecord({
      place,
      read: () => ({ written: tasks.writtenAt(handle), task: readStoredTask(handle) }),
      processes: ({ task }, answers) => void (task && asShown(task, answers)),
      change: ({ written, task }, answers) => ({
        remove: isPast(written) && task !== null && isTaskPastRetention(asShown(task, answers), written, now),
        result: undefined,
      }),
    });
  const old = (table: AgingRecordTable) =>
    table.writtenUntil(limit).map(handle => {
      const place = table.place(handle);
      return { handle, place, name: place.name };
    });
  await sweepRecords(old(claims), removeClaim, isStoreFailure);
  await sweepRecords(old(tasks), removeTask, isStoreFailure);
}

/** Whether a task record last written before the retention may go. */
function isTaskPastRetention(task: DelegationTask, written: number, now: number): boolean {
  if (!isTaskFinished(task.state)) return false;
  // Keep a rate_limited task record until its bounded resumeAfter plus the session's idle lifetime (#330).
  if (task.state !== 'rate_limited' || !task.resumeAfter) return true;
  const finishedMs = task.finishedAt ? Date.parse(task.finishedAt) : Number.NaN;
  const keepUntil = rateLimitRetentionDeadlineMs(Number.isFinite(finishedMs) ? finishedMs : written, task.resumeAfter);
  return keepUntil === null || now > keepUntil;
}
