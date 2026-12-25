/**
 * Durable records of asynchronous delegations (`DELEGATE-001c`, `e`).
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
import { ToolError, errorCodeOf, type ReviewVerdict, type TaskRole, type TimeoutBound } from '../contracts/index.js';
import { getDataDir } from '../paths.js';
import { redactDiagnostic } from '../security/redaction.js';
import { atomicWrite } from '../storage/lock.js';
import { readBoundedFileSync } from '../storage/read.js';
import { canonicalPath } from '../workspace/identity.js';
import { ownProcessIdentity } from './activity.js';
import { sweepRecords } from './record-sweep.js';
import { askNow, recordedProcessAlive, updateRecord, type ProcessAnswers, type RecordChange } from './record-update.js';
import { rateLimitRetentionDeadlineMs } from './session.js';

/**
 * State of a task. `rate_limited` is final like `failed`: the turn stopped at the provider's limit
 * (`RATE_LIMITED`), its work stays in the workspace, and the caller continues the session (#262).
 */
export type TaskState = 'running' | 'completed' | 'failed' | 'cancelled' | 'timed_out' | 'interrupted' | 'rate_limited';

export interface DelegationTask {
  schemaVersion: 1;
  taskHandle: string;
  state: TaskState;
  /** Tool role that started the task; omitted in records written before `review` and `consult` added async mode. */
  role?: TaskRole;
  workspace: string;
  sessionHandle: string;
  backend: string;
  model: string | null;
  /** The server process that owns the worker. */
  serverPid: number;
  /** Identity of `serverPid`, so a reused PID is not taken for the running server. */
  serverIdentity?: string;
  startedAt: string;
  finishedAt?: string;
  /** The calling agent's own session, when its client exposes one; a label, never an authority. */
  callerSession?: string;
  /** Hash of the request behind a caller's request id. */
  requestFingerprint?: string;
  /** The root whose budget and cancellation this task shares; absent on a synchronous-era record. */
  rootHandle?: string;
  /** The task the caller named as this one's parent. */
  parentTask?: string;
  /** Place in the root's tree, the first level being 1. */
  depth?: number;
  /** Workspace-relative paths the worker may change; empty or absent means the whole workspace. */
  scope?: readonly string[];
  /** The checks the caller gave a `delegate` task, restated when it has to be continued. */
  checks?: readonly string[];
  /** Whether a `delegate` task runs the server-owned loop; absent on records written before #330. */
  loop?: boolean;
  /** Original task text of a `delegate` task, kept to seed a fresh session or brief a loop reviewer (#330). */
  originalTask?: string;
  /** Follow-up messages delivered to this task chain so far via `session` action `send` (#330). */
  messages?: readonly string[];
  /** Follow-up messages accepted for a running `delegate` task and not yet delivered (#330). */
  queuedMessages?: readonly string[];
  /** {@link messageRequestKey} of each message that came with a `request_id` while this task ran (#330). */
  messageRequests?: readonly string[];
  /** Task handle of the ended task this task continues (#330). */
  continues?: string;
  /** Task handle of the single successor task that continued this task (#330). */
  continuedBy?: string;
  /** Server process PID that claimed `continuedBy` before the successor record existed (#330). */
  continuedByPid?: number;
  /** Process identity of `continuedByPid`, so a reused PID is not taken for the claiming server. */
  continuedByIdentity?: string;
  /** Explicit reasoning effort passed to the task, kept for continuations and seeds (#330). */
  reasoningEffort?: string;
  /** The CLI's own session id when a `delegate` task ended, so it can continue after the session record expired (#330). */
  nativeSessionId?: string;
  /**
   * What the CLI's session held when a `delegate` task ended, stored with `nativeSessionId` (#363):
   * the hash of the project instructions, or null for none. Absent, or a hash that no text has, means
   * not known.
   */
  projectInstructionsHash?: string | null;
  /** Explicit `timeout_ms` passed to the task, kept for continuations (#330). */
  requestedTimeoutMs?: number;
  /** Explicit `output_price_below` passed to the task, kept for continuations and seeds (#330). */
  outputPriceBelow?: number;
  /** For `rate_limited`: when the provider's limit resets (ISO 8601), if its error said so. */
  resumeAfter?: string;
  /** Effective turn budget in milliseconds when the task started. */
  timeoutMs?: number;
  /** Which limit bounded `timeoutMs`. */
  timeoutBound?: TimeoutBound;
  /** Server-derived review verdict for `review` tasks. */
  review?: {
    verdict: ReviewVerdict;
    reason?: string;
    snapshot?: string;
  };
  /** The complete result as the tool formats it, written before the state turns terminal. */
  result?: { text: string; isError: boolean };
}

const TASK_HANDLE = /^task_[a-f0-9]{32}$/;
/** A result is bounded by the tool's own output limits; this bounds reading a damaged file. */
const MAX_TASK_BYTES = 8 * 1024 * 1024;
/** Longest stored original task text for a `delegate` task, refused rather than cut (#330). */
export const MAX_STORED_TASK_BYTES = 256 * 1024;
/** Longest single follow-up message sent through `session` action `send`, refused rather than cut (#330). */
export const MAX_TASK_MESSAGE_BYTES = 64 * 1024;
/** Longest combined task text and follow-up messages stored on a task chain (#330). */
export const MAX_STORED_TASK_CHAIN_BYTES = 512 * 1024;
/** Maximum number of follow-up messages in one task chain (#330). */
export const MAX_TASK_MESSAGES = 100;
/** Finished records older than this are removed when a new task starts. */
const TASK_RETENTION_MS = 7 * 24 * 3600 * 1000;

/**
 * Ensures the original `delegate` task text fits the stored bound, refusing rather than cutting it.
 * @throws `INPUT_LIMIT` when the UTF-8 byte length exceeds {@link MAX_STORED_TASK_BYTES}.
 */
export function assertTaskTextFits(task: string): void {
  if (Buffer.byteLength(task, 'utf8') > MAX_STORED_TASK_BYTES) {
    throw new ToolError('INPUT_LIMIT', `task exceeds the ${MAX_STORED_TASK_BYTES} byte limit.`);
  }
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
    return `Task message chain reached the limit of ${MAX_TASK_MESSAGES} messages; start a new delegate task instead.`;
  }
  const bytes = [originalTask ?? '', ...earlierMessages, message].reduce((total, text) => total + Buffer.byteLength(text, 'utf8'), 0);
  return bytes > MAX_STORED_TASK_CHAIN_BYTES
    ? `Task text and follow-up messages exceed the ${MAX_STORED_TASK_CHAIN_BYTES} byte limit; start a new delegate task instead.`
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

function tasksDir(): string {
  return path.join(getDataDir(), 'delegations');
}

function taskFile(handle: string): string {
  if (!TASK_HANDLE.test(handle)) throw new ToolError('INPUT_LIMIT', 'Invalid task handle.');
  return path.join(tasksDir(), `${handle}.json`);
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

/** Shared liveness check for process-owned file claims (`claimTaskRequest`, `claimTaskContinuation`). */
function isClaimHolderAlive(pid: unknown, identity: unknown, answers: ProcessAnswers = askNow): boolean {
  return typeof pid === 'number' && recordedProcessAlive(pid, typeof identity === 'string' ? identity : undefined, answers);
}

/** Whether a task record or end note already exists on disk for `handle`. */
function hasTaskRecord(handle: string): boolean {
  if (!TASK_HANDLE.test(handle)) return false;
  return fs.existsSync(taskFile(handle)) || Boolean(readEndNote(handle));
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
 * Changes a task record. `change` gets it as {@link readTask} shows it, or null when there is none.
 * @param processes - What else `change` asks about processes.
 */
function updateTask<T>(
  handle: string,
  change: (task: DelegationTask | null, answers: ProcessAnswers) => RecordChange<DelegationTask, T>,
  processes?: (task: DelegationTask, answers: ProcessAnswers) => void,
): Promise<T> {
  const shown = (task: DelegationTask | null, answers: ProcessAnswers) => task && asShown(task, answers);
  return updateRecord({
    file: taskFile(handle),
    read: () => readStoredTask(handle),
    processes: (stored, answers) => {
      const task = shown(stored, answers);
      if (task) processes?.(task, answers);
    },
    change: (stored, answers) => change(shown(stored, answers), answers),
  });
}

/**
 * Clears the pending claimer PID and identity on `taskHandle` once its successor record exists on
 * disk, making `continuedBy` final even if the successor is pruned before `taskHandle` (#330).
 */
async function confirmTaskContinuation(taskHandle: string, successorHandle: string): Promise<void> {
  if (!TASK_HANDLE.test(taskHandle)) return;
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
      `CoAgent8: continuation confirmation on ${taskHandle} was not recorded: ${redactDiagnostic((err as Error).message, 512)}\n`,
    );
  }
}

/**
 * Writes a task record atomically.
 * @param task - The record.
 */
export async function writeTask(task: DelegationTask): Promise<void> {
  // A new task of a reused handle: a note of the earlier one must not answer for it.
  if (task.state === 'running') removeEndNote(task.taskHandle);
  fs.mkdirSync(tasksDir(), { recursive: true, mode: 0o700 });
  await atomicWrite(taskFile(task.taskHandle), JSON.stringify(task));
  if (task.continues) {
    if (activeContinuationClaims.get(task.continues) === task.taskHandle) {
      activeContinuationClaims.delete(task.continues);
    }
    await confirmTaskContinuation(task.continues, task.taskHandle);
  }
}

/**
 * Atomically marks an ended task as continued by `successorHandle` under the task file's lock,
 * enforcing at most one successor per task (#330). Allows takeover when a previous claim left no
 * successor record and its claiming process died or already released the claim in this process.
 * @throws `SESSION_INVALID` when the task does not exist, `SESSION_BUSY` when it is still running
 * or has an active or confirmed continuation.
 */
export async function claimTaskContinuation(taskHandle: string, successorHandle: string): Promise<DelegationTask> {
  const claim = (current: DelegationTask | null, answers: ProcessAnswers): RecordChange<DelegationTask, DelegationTask> => {
    if (!current) throw new ToolError('SESSION_INVALID', `No task ${taskHandle.slice(0, 80)}.`);
    if (current.state === 'running') {
      throw new ToolError('SESSION_BUSY', `Task ${taskHandle} is still running; wait for it to finish before continuing it.`);
    }
    const existing = activeContinuationOf(current, answers);
    if (existing) {
      throw new ToolError('SESSION_BUSY', `Task ${taskHandle} was already continued by ${existing}; send to ${existing} instead.`);
    }
    const identity = ownProcessIdentity();
    const { continuedByPid: _oldPid, continuedByIdentity: _oldIdentity, ...base } = current;
    const updated: DelegationTask = {
      ...base,
      continuedBy: successorHandle,
      continuedByPid: process.pid,
      ...(identity ? { continuedByIdentity: identity } : {}),
    };
    return { write: updated, result: updated, stored: () => activeContinuationClaims.set(taskHandle, successorHandle) };
  };
  return updateTask(taskHandle, claim, activeContinuationOf);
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

/**
 * The finished `delegate` task records of `workspace`, the one that ended last at the end. A record
 * of an interrupted task counts from its start.
 */
function finishedDelegateTasks(workspace: string): DelegationTask[] {
  let names: string[];
  try {
    names = fs.readdirSync(tasksDir());
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw err;
  }
  const canonicalWorkspace = canonicalPath(workspace);
  const found: DelegationTask[] = [];
  for (const name of names) {
    if (!name.endsWith('.json')) continue;
    const handle = name.slice(0, -'.json'.length);
    if (!TASK_HANDLE.test(handle)) continue;
    let task: DelegationTask | null;
    try {
      task = readTask(handle);
    } catch {
      continue;
    }
    if (!task || (task.role ?? 'delegate') !== 'delegate' || !isTaskFinished(task.state)) continue;
    if (canonicalPath(task.workspace) !== canonicalWorkspace) continue;
    found.push(task);
  }
  const started = (task: DelegationTask) => Date.parse(task.startedAt) || 0;
  const ended = (task: DelegationTask) => (task.finishedAt && Date.parse(task.finishedAt)) || started(task);
  const messages = (task: DelegationTask) => (Array.isArray(task.messages) ? task.messages.length : 0);
  return found.sort((a, b) => ended(a) - ended(b) || started(a) - started(b) || messages(a) - messages(b));
}

/**
 * Finds the most recently finished `delegate` task record belonging to `sessionHandle` in
 * `workspace`, so an async `delegate` continuing a session via `session_handle` can carry forward
 * its original task text and follow-up messages (#330).
 */
export function findLatestFinishedDelegateTask(sessionHandle: string, workspace: string): DelegationTask | null {
  return (
    finishedDelegateTasks(workspace)
      .filter(task => task.sessionHandle === sessionHandle)
      .at(-1) ?? null
  );
}

/**
 * The finished `delegate` task records of one CLI session, over all its session records, the one
 * that ended last at the end (#363). A record without a `nativeSessionId`, such as an interrupted
 * task's, belongs to it when an earlier one of these shares its session record or is the task it
 * continues.
 */
export function nativeSessionTasks(backend: string, workspace: string, nativeSessionId: string): DelegationTask[] {
  const sessions = new Set<string>();
  const handles = new Set<string>();
  return finishedDelegateTasks(workspace).filter(task => {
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
 * Strips stored `originalTask` and `messages` from finished task records belonging to
 * `sessionHandle` (and `workspace` when given), regardless of `coagent8_HISTORY` (#330).
 * Reports any matching task handles that were skipped because the task is still running (for
 * example a looped task between turns whose session is idle).
 * @returns Count of stripped records and handles of skipped running tasks.
 */
export async function stripSessionTaskTexts(
  sessionHandle: string,
  workspace?: string,
): Promise<{ stripped: number; skippedRunning: string[] }> {
  let names: string[];
  try {
    names = fs.readdirSync(tasksDir());
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { stripped: 0, skippedRunning: [] };
    throw err;
  }
  const canonicalWorkspace = workspace ? canonicalPath(workspace) : undefined;
  let stripped = 0;
  const skippedRunning: string[] = [];
  for (const name of names) {
    if (!name.endsWith('.json')) continue;
    const handle = name.slice(0, -'.json'.length);
    if (!TASK_HANDLE.test(handle)) continue;
    let task: DelegationTask | null;
    try {
      task = readTask(handle);
    } catch {
      continue;
    }
    if (!task || task.sessionHandle !== sessionHandle) continue;
    if (canonicalWorkspace && canonicalPath(task.workspace) !== canonicalWorkspace) continue;
    if (task.originalTask === undefined && task.messages === undefined && task.queuedMessages === undefined) continue;
    if (!isTaskFinished(task.state)) {
      skippedRunning.push(task.taskHandle);
      continue;
    }
    const outcome = await updateTask<'stripped' | 'running' | undefined>(handle, current => {
      if (!current || current.sessionHandle !== sessionHandle) return { result: undefined };
      if (canonicalWorkspace && canonicalPath(current.workspace) !== canonicalWorkspace) return { result: undefined };
      if (current.originalTask === undefined && current.messages === undefined && current.queuedMessages === undefined) {
        return { result: undefined };
      }
      if (!isTaskFinished(current.state)) return { result: 'running' };
      const { originalTask: _task, messages: _messages, queuedMessages: _queued, nativeSessionId: _native, ...rest } = current;
      return { write: { ...rest, result: withoutNoticeTexts(rest.result) }, result: 'stripped' };
    });
    if (outcome === 'stripped') stripped++;
    else if (outcome === 'running') skippedRunning.push(task.taskHandle);
  }
  return { stripped, skippedRunning };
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
 * Forgets a closed session's native id in every task record of its workspace, so no message resumes
 * it (#330). Records of other CoAgent8 sessions count too: a session that expired is continued under
 * a new handle with the same native id. A running task stores its id only when it ends, from a
 * session that is then still open.
 * @param nativeSessionId - The id the session record held before the close, if it still existed.
 */
export async function forgetNativeSession(sessionHandle: string, workspace: string, nativeSessionId?: string | null): Promise<void> {
  let names: string[];
  try {
    names = fs.readdirSync(tasksDir());
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw err;
  }
  const canonicalWorkspace = canonicalPath(workspace);
  const read = (file: string): DelegationTask | undefined => {
    try {
      const task = JSON.parse(readBoundedFileSync(file, MAX_TASK_BYTES)) as DelegationTask;
      return task.nativeSessionId !== undefined && canonicalPath(task.workspace) === canonicalWorkspace ? task : undefined;
    } catch {
      return undefined;
    }
  };
  const files = names.filter(name => name.endsWith('.json') && TASK_HANDLE.test(name.slice(0, -'.json'.length)));
  const holders = files.flatMap(name => {
    const file = path.join(tasksDir(), name);
    const task = read(file);
    return task ? [{ file, task }] : [];
  });
  const closed = new Set(holders.filter(({ task }) => task.sessionHandle === sessionHandle).map(({ task }) => task.nativeSessionId));
  if (nativeSessionId) closed.add(nativeSessionId);
  for (const { file, task } of holders) {
    if (!closed.has(task.nativeSessionId)) continue;
    await updateRecord({
      file,
      read: () => read(file),
      change: current => {
        if (!current || !closed.has(current.nativeSessionId)) return { result: undefined };
        const { nativeSessionId: _removed, ...rest } = current;
        return { write: rest, result: undefined };
      },
    });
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
 * Every step runs under the claim's lock: a reader never sees half a claim, and a release or a
 * takeover removes only the claim it read.
 * @returns Gives the claim up; idempotent, and it never rejects: the claim then ages out.
 * @throws `SESSION_BUSY` while a live server process holds the claim.
 */
export async function claimTaskRequest(handle: string): Promise<() => Promise<void>> {
  const file = `${taskFile(handle)}.starting`;
  const token = crypto.randomUUID();
  const readHolder = (): RequestClaim | null => {
    try {
      return JSON.parse(readBoundedFileSync(file, 1024)) as RequestClaim;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
      // A claim that cannot be read or parsed, also when the system refuses the read, counts as one without an owner.
      return {};
    }
  };
  await updateRecord({
    file,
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
      await updateRecord({ file, read: readHolder, change: holder => ({ remove: holder?.token === token, result: undefined }) });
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
  const { originalTask: _task, messages: _messages, queuedMessages: _queued, nativeSessionId: _native, ...compact } = note;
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
  if (!dir || !TASK_HANDLE.test(handle)) return null;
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
  const notes = fs.readdirSync(dir).filter(name => END_NOTE_FILE.test(name));
  await sweepRecords(notes, name => {
    const file = path.join(dir, name);
    const modified = fs.statSync(file, { throwIfNoEntry: false })?.mtimeMs;
    if (modified !== undefined && now - modified >= TASK_RETENTION_MS) fs.rmSync(file, { force: true });
  });
}

/** The system's code when it refused to read a record; undefined when the content is what is wrong. */
export function refusedReadCode(err: unknown): string | undefined {
  // Our own byte limit: a file over it is no valid record, however often it is read.
  if (err instanceof ToolError) return undefined;
  return (err as NodeJS.ErrnoException | undefined)?.code;
}

/** Whether a parsed record has what tells its state and whose it is. */
function isTaskShaped(value: unknown): value is DelegationTask {
  const task = value as Partial<DelegationTask> | null;
  return typeof task?.state === 'string' && typeof task.workspace === 'string';
}

/**
 * Reads a task record with the state it was stored in, or its end note.
 * @throws `PROTOCOL_ERROR` for a record without an end note that is damaged or that the system refuses to
 * read, `INPUT_LIMIT` for a malformed handle.
 */
function readStoredTask(handle: string): DelegationTask | null {
  const file = taskFile(handle);
  let task: DelegationTask;
  try {
    const stored: unknown = JSON.parse(readBoundedFileSync(file, MAX_TASK_BYTES));
    if (!isTaskShaped(stored)) throw new Error('Not a task record.');
    task = stored;
  } catch (err) {
    // The data directory itself may be what failed, so a note can answer for its record.
    const code = (err as NodeJS.ErrnoException).code;
    const note = readEndNote(handle);
    if (note) return note;
    if (code === 'ENOENT' || code === 'ENOTDIR') return null;
    const refused = refusedReadCode(err);
    throw new ToolError('PROTOCOL_ERROR', `The task record ${handle} ${refused ? `cannot be read (${refused})` : 'is not valid'}.`, {
      cause: err,
    });
  }
  if (task.state !== 'running') return task;
  const ended = readEndNote(handle, task.startedAt);
  // A note holds no task text ({@link writeEndNote}): the record it answers for still does.
  if (ended) {
    const { originalTask, messages, queuedMessages } = task;
    return {
      ...ended,
      ...(originalTask !== undefined ? { originalTask } : {}),
      ...(messages !== undefined ? { messages } : {}),
      ...(queuedMessages !== undefined ? { queuedMessages } : {}),
    };
  }
  return task;
}

/** A stored record as readers see it: a running one of a dead server is `interrupted`. */
function asShown(task: DelegationTask, answers: ProcessAnswers = askNow): DelegationTask {
  if (task.state !== 'running') return task;
  return recordedProcessAlive(task.serverPid, task.serverIdentity, answers) ? task : { ...task, state: 'interrupted' };
}

/**
 * Reads a task record.
 * @param handle - The task handle.
 * @returns The record, or null when there is none. A running record of a dead server reads as
 * `interrupted`: the worker ended with its server, and partial changes stay for inspection.
 * @throws `PROTOCOL_ERROR` for a record without an end note that is damaged or that the system refuses to
 * read, `INPUT_LIMIT` for a malformed handle.
 */
export function readTask(handle: string): DelegationTask | null {
  const task = readStoredTask(handle);
  return task && asShown(task);
}

/**
 * The state of one task among several, whose report an unreadable record must not prevent.
 * @returns `unreadable` for a record that is damaged or cannot be read, undefined when there is none.
 * @throws `INPUT_LIMIT` for a malformed handle.
 */
export function readTaskState(handle: string): TaskState | 'unreadable' | undefined {
  try {
    return readTask(handle)?.state;
  } catch (err) {
    if (errorCodeOf(err) === 'PROTOCOL_ERROR') return 'unreadable';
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
  const warning =
    kind === 'delegation'
      ? `The server ended before this delegation finished. On Linux and macOS its processes normally end within a minute, but one that started its own session may still be running: check them, then inspect the work tree with git status before you edit or continue with session (action "send", task_handle=${task.taskHandle}).${queuedNote}`
      : `The server ended before this ${kind} finished. On Linux and macOS its processes normally end within a minute, but one that started its own session may still be running: check them before you retry.`;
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
 * limit resets, and how to continue without restating a `delegate` task.
 * @param task - A `rate_limited` record.
 */
export function rateLimitedNotice(task: DelegationTask): string {
  const isDelegate = (task.role ?? 'delegate') === 'delegate';
  const tool = TOOL_OF_ROLE[task.role ?? 'delegate'];
  const kept = isDelegate
    ? 'The work done so far is kept in the workspace: inspect it with git status and git diff.'
    : `The ${tool} turn was told to leave the workspace unchanged, but nothing enforces that: check git status.`;
  const handle = task.sessionHandle ? `session_handle=${task.sessionHandle}` : 'the same session_handle';
  const lines = [
    "The turn stopped at the provider's limit (RATE_LIMITED); it is not resumed automatically.",
    kept,
    `The limit resets at ${task.resumeAfter ?? 'unknown'}.`,
    isDelegate
      ? `To continue after it resets without restating the task, call session with action "send", task_handle=${task.taskHandle} and a short message such as "continue"; or choose another backend for a new delegate call.`
      : `To continue after it resets, call ${tool} again with ${handle} and a short task such as "continue the task you started"; or choose another backend for a new session.`,
  ];
  if (isDelegate) {
    const { scope, checksCount } = presentedTaskRequest(task);
    lines.push(
      `Original scope: ${scope?.length ? scope.join(', ') : 'the whole workspace'}.`,
      `Original checks: ${checksCount ? `${checksCount} (kept by session send)` : 'none'}.`,
    );
  }
  return lines.join('\n');
}

/** When a file was last written, or undefined when it does not exist. */
function modifiedMs(file: string): number | undefined {
  return fs.statSync(file, { throwIfNoEntry: false })?.mtimeMs;
}

/** Removes one old task record or claim; see {@link pruneTasks}. */
async function pruneTaskFile(name: string, now: number): Promise<void> {
  const file = path.join(tasksDir(), name);
  const isPast = (modified: number | undefined): modified is number => modified !== undefined && now - modified >= TASK_RETENTION_MS;
  // Most files are recent: they are told without their lock.
  if (!isPast(modifiedMs(file))) return;
  // A claim left by a dead process is taken over by its request; one that never returns ages out.
  if (name.endsWith('.json.starting')) {
    await updateRecord({ file, read: () => modifiedMs(file), change: modified => ({ remove: isPast(modified), result: undefined }) });
    return;
  }
  const handle = name.slice(0, -'.json'.length);
  await updateRecord({
    file,
    read: () => ({ modified: modifiedMs(file), task: readStoredTask(handle) }),
    processes: ({ task }, answers) => void (task && asShown(task, answers)),
    change: ({ modified, task }, answers) => ({
      remove: isPast(modified) && task !== null && isTaskPastRetention(asShown(task, answers), modified, now),
      result: undefined,
    }),
  });
}

/**
 * Removes finished task records past their retention, with old claims and end notes. One that cannot be
 * removed, or that cannot be read and has no end note to tell its state, is named in a warning and stays.
 * @param now - Reference time in epoch milliseconds.
 * @throws When the end notes or the records cannot be listed.
 */
export async function pruneTasks(now = Date.now()): Promise<void> {
  try {
    await pruneEndNotes(now);
  } finally {
    // The notes are in another directory: a failure to list them says nothing about the records.
    let names: string[] = [];
    try {
      names = fs.readdirSync(tasksDir());
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    }
    const stored = names.filter(
      name => name.endsWith('.json.starting') || (name.endsWith('.json') && TASK_HANDLE.test(name.slice(0, -'.json'.length))),
    );
    await sweepRecords(stored, name => pruneTaskFile(name, now));
  }
}

/** Whether a task record whose file is past the retention may go. */
function isTaskPastRetention(task: DelegationTask, modified: number, now: number): boolean {
  if (!isTaskFinished(task.state)) return false;
  // Keep a rate_limited task record until its bounded resumeAfter plus the session's idle lifetime (#330).
  if (task.state !== 'rate_limited' || !task.resumeAfter) return true;
  const finishedMs = task.finishedAt ? Date.parse(task.finishedAt) : Number.NaN;
  const keepUntil = rateLimitRetentionDeadlineMs(Number.isFinite(finishedMs) ? finishedMs : modified, task.resumeAfter);
  return keepUntil === null || now > keepUntil;
}
