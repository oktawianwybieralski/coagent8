/**
 * Sending a follow-up message to a `delegate` task through `session` action `send` (#330): adds
 * the message to the running turn or queues it for the next one when the task runs in this server, or starts one linked
 * continuation turn when the task has ended.
 *
 * @remarks
 * Keeps the original task's role, scope, checks, loop supervision, backend, model, explicit
 * reasoning effort, price limit and workspace without restating the task, and its root while that is
 * stored. An ended task whose CoAgent8 session record expired continues the CLI's own session, under a
 * new record unless one holds it already. When that is not possible (closed, invalidated or no native
 * session), a fresh session on the same backend, model and effort is seeded with the original task,
 * earlier messages, scope, checks and a notice to inspect the work tree first.
 *
 * @packageDocumentation
 */
import crypto from 'node:crypto';
import { loadConfig, resolveExecutionLimits } from '../../config.js';
import { ToolError } from '../../contracts/index.js';
import type { ExecutionRequest } from '../../execution/controller.js';
import { sendToRunningTask } from '../../execution/delegation.js';
import { carriedInstructionsHash } from '../../execution/project-instructions.js';
import { isRecordedProcessAlive } from '../../sessions/activity.js';
import { readRoot } from '../../sessions/roots.js';
import { closeSession, createSession, getSession, listSessions, unavailableSessionState, updateSession } from '../../sessions/session.js';
import type { SessionRecord } from '../../sessions/types.js';
import {
  activeContinuationOf,
  claimTaskContinuation,
  createTaskHandle,
  isRepeatedMessage,
  messageRequestKey,
  nativeSessionTasks,
  readTask,
  releaseTaskContinuation,
  taskMessageRefusal,
  type DelegationTask,
} from '../../sessions/tasks.js';
import { normalizeScopeEntry } from '../../workspace/changes.js';
import { canonicalPath } from '../../workspace/identity.js';
import { resolveWorkspacePath } from '../../workspace/workspace.js';
import { formatTaskStarted } from './async-task.js';
import { delegatePrompt, formatLoopReviewTask, startAsyncDelegate, type DelegateHandlerOptions } from './delegate.tool.js';

/** Execution options passed from the MCP server (or direct caller) to `session` action `send`. */
export interface SendTaskMessageOptions extends DelegateHandlerOptions {
  abortSignal?: AbortSignal | null;
}

/**
 * Stable fingerprint of a `session` action `send` request id: hashes only `task_handle` and
 * `message` so a repeated `request_id` still returns the existing task even when the first call
 * continued the native session and a later retry would seed (#330).
 */
export function sendRequestFingerprint(taskHandle: string, message: string): string {
  return crypto
    .createHash('sha256')
    .update(JSON.stringify({ action: 'send', taskHandle, message }))
    .digest('hex');
}

/**
 * Builds the prompt for seeding a fresh session when an ended `delegate` task's earlier session
 * cannot be continued (#330).
 */
export function seededDelegatePrompt(
  originalTask: string,
  earlierMessages: readonly string[],
  newMessage: string,
  scope: readonly string[],
  checks: readonly string[],
  loop = false,
  resultSection = false,
): string {
  const body = [
    'This is a fresh session continuing an earlier attempt whose native session is no longer available.',
    'The work tree may already hold changes of the earlier attempt; inspect it with git status and git diff first before editing.',
    '',
    'ORIGINAL TASK:',
    originalTask,
    ...(earlierMessages.length ? ['', 'EARLIER MESSAGES:', ...earlierMessages.map((msg, i) => `${i + 1}. ${msg}`)] : []),
    '',
    'NEW MESSAGE:',
    newMessage,
  ].join('\n');
  return delegatePrompt(body, scope, checks, loop, resultSection);
}

/** The explicit timeout a task was started with, cut to a limit lowered since: the caller cannot change it. */
export function continuedTimeoutMs(task: DelegationTask | null): number | undefined {
  return task?.requestedTimeoutMs === undefined
    ? undefined
    : Math.min(task.requestedTimeoutMs, resolveExecutionLimits(loadConfig()).asyncMaxMs);
}

/** Session records being stored or closed for a CLI's own session, so a message sent meanwhile waits for the outcome. */
const nativeSessionStarts = new Map<string, Promise<unknown>>();

/** By session handle, the records created here for a CLI's own session, while starts of this process use them. */
const newNativeSessions = new Map<string, { starts: number; launched: boolean }>();

/** Creates the session record that continues a CLI's own session, with what the task's records know of it. */
async function createNativeSession(prev: DelegationTask, workspace: string, nativeSessionId: string): Promise<SessionRecord> {
  const session = await createSession(prev.backend, workspace, nativeSessionId, 'workspace-write', 'delegate');
  try {
    // A later task may have changed what the CLI's session holds, also under another session record (#363).
    const records = nativeSessionTasks(prev.backend, workspace, nativeSessionId);
    const projectInstructionsHash = carriedInstructionsHash(records.map(task => task.projectInstructionsHash));
    const carried = { ...(prev.model ? { model: prev.model } : {}), ...(projectInstructionsHash ? { projectInstructionsHash } : {}) };
    const created = Object.keys(carried).length ? ((await updateSession(session.sessionHandle, carried)) ?? session) : session;
    newNativeSessions.set(created.sessionHandle, { starts: 0, launched: false });
    return created;
  } catch (err) {
    // Left live, the record would continue the CLI's session without what the tasks know of it. A fault that
    // also fails this close leaves it so until it expires; the caller learns the first error either way.
    await closeSession(session.sessionHandle, workspace).catch(() => undefined);
    throw err;
  }
}

/**
 * Sends a follow-up message to a `delegate` task: adds it to the running turn or queues it for the
 * next one when the task is running in this server, or starts one linked continuation turn when it has ended (either in its
 * native session or in a freshly seeded session).
 * @throws `INPUT_LIMIT` for missing/empty arguments, non-delegate tasks, oversized messages/chains
 * or mismatched `request_id`; `SESSION_INVALID` for unknown tasks, workspace mismatches or seeds
 * without stored task text; `SESSION_BUSY` for closing tasks, tasks running in another live server,
 * already-continued tasks, busy sessions or overlapping writers; and all delegate consent/price/root refusals.
 */
export async function handleSendTaskMessage(
  args: { task_handle?: unknown; message?: unknown; request_id?: unknown },
  workspace: string,
  options: SendTaskMessageOptions = {},
) {
  const taskHandle = typeof args.task_handle === 'string' ? args.task_handle.trim() : '';
  if (!taskHandle) throw new ToolError('INPUT_LIMIT', 'Validation Error: task_handle is required for action "send".');
  const message = typeof args.message === 'string' ? args.message.trim() : '';
  if (!message) throw new ToolError('INPUT_LIMIT', 'Validation Error: message must be a non-empty string for action "send".');
  const requestId = typeof args.request_id === 'string' && args.request_id.trim() ? args.request_id.trim() : undefined;

  // Send starts a turn and needs an existing workspace directory.
  const verifiedWorkspace = resolveWorkspacePath(workspace);

  const prev = readTask(taskHandle);
  if (!prev) throw new ToolError('SESSION_INVALID', `No task ${taskHandle.slice(0, 80)}.`);
  if (canonicalPath(prev.workspace) !== canonicalPath(verifiedWorkspace)) {
    throw new ToolError('SESSION_INVALID', `Task ${prev.taskHandle} belongs to another workspace.`);
  }
  const role = prev.role ?? 'delegate';
  if (role !== 'delegate') {
    const sessionHint = prev.sessionHandle ? `session_handle=${prev.sessionHandle}` : 'its session_handle';
    throw new ToolError(
      'INPUT_LIMIT',
      `session action "send" only continues delegate tasks; this task is a ${role} task. Call ${role} with ${sessionHint} instead.`,
    );
  }

  const fingerprint = requestId ? sendRequestFingerprint(prev.taskHandle, message) : undefined;
  const requestKey = requestId && fingerprint ? messageRequestKey(requestId, fingerprint) : undefined;
  const idempotentHandle = requestId ? createTaskHandle(`${verifiedWorkspace}\n${requestId}`) : undefined;
  if (idempotentHandle) {
    const existing = readTask(idempotentHandle);
    if (existing) {
      if (existing.requestFingerprint !== fingerprint) {
        throw new ToolError('INPUT_LIMIT', `request_id '${requestId!.slice(0, 80)}' was already used for a different request.`);
      }
      return formatTaskStarted(existing, { role: 'delegate', clientName: options.clientName, delivery: 'continued' });
    }
  }
  const accepted = (task: DelegationTask, delivery: 'steered' | 'queued') =>
    formatTaskStarted(task, { role: 'delegate', clientName: options.clientName, delivery });
  const repeated = requestKey ? isRepeatedMessage(prev.messageRequests ?? [], requestKey) : false;
  if (prev.state === 'running') {
    const sent = await sendToRunningTask(prev.taskHandle, message, requestKey);
    const now = readTask(prev.taskHandle) ?? prev;
    if (sent === 'steered' || sent === 'queued') return accepted(now, sent);
    if (repeated) return accepted(now, 'queued');
    if (now.state !== 'running') {
      // It ended meanwhile. A continuation could undo a cancel that came at the same moment, so the caller decides.
      throw new ToolError(
        'SESSION_BUSY',
        `Task ${prev.taskHandle} ended (${now.state}) while the message was being sent; nothing was started. Send it again to continue the task.`,
      );
    }
    throw new ToolError(
      'SESSION_BUSY',
      sent === 'ended'
        ? `Task ${prev.taskHandle} is ending and takes no more messages; send it again once the task has ended.`
        : `Task ${prev.taskHandle} runs in another CoAgent8 server process (PID ${prev.serverPid}), which alone can take a message for it. Send it from there, or wait for the task to end.`,
    );
  }
  if (repeated) return accepted(prev, 'queued');

  const earlierMessages = Array.isArray(prev.messages) ? prev.messages : [];
  const refusal = taskMessageRefusal(prev.originalTask, earlierMessages, message);
  if (refusal) throw new ToolError('INPUT_LIMIT', refusal);

  const activeSuccessor = activeContinuationOf(prev);
  if (activeSuccessor && activeSuccessor !== idempotentHandle) {
    throw new ToolError(
      'SESSION_BUSY',
      `Task ${prev.taskHandle} was already continued by ${activeSuccessor}; send to ${activeSuccessor} instead.`,
    );
  }

  const nativeKey = `${prev.backend}\n${canonicalPath(verifiedWorkspace)}\n${prev.nativeSessionId}`;
  // From the end of this wait to the entry below nothing awaits, so two messages to this server process
  // never both miss the other's record.
  for (let start = nativeSessionStarts.get(nativeKey); start; start = nativeSessionStarts.get(nativeKey)) {
    // Its failure is reported to its own caller.
    await start.catch(() => undefined);
  }
  // The session record expires hours before the CLI forgets its own session: another record continues it.
  const recordState = prev.sessionHandle ? unavailableSessionState(prev.sessionHandle, verifiedWorkspace) : undefined;
  const nativeSessionId = recordState === 'closed' || recordState === 'invalidated' ? undefined : prev.nativeSessionId;
  let existingSession = prev.sessionHandle ? getSession(prev.sessionHandle, { backend: prev.backend, workspace: verifiedWorkspace }) : null;
  // Reusing a live record of the CLI's session lets its turn refuse a second run; another server process
  // can still create a second record at the same time.
  if (!existingSession && nativeSessionId) {
    existingSession =
      listSessions(verifiedWorkspace).find(session => session.backend === prev.backend && session.threadId === nativeSessionId) ?? null;
  }
  if (existingSession && isRecordedProcessAlive(existingSession.activePid, existingSession.activePidIdentity)) {
    throw new ToolError('SESSION_BUSY', `Session '${existingSession.sessionHandle}' is currently busy executing another turn.`);
  }
  const resumesNative = !existingSession && Boolean(nativeSessionId);
  const shouldSeed = !existingSession?.threadId && !resumesNative;
  if (shouldSeed && !prev.originalTask) {
    throw new ToolError(
      'SESSION_INVALID',
      'This task record has no stored task text and its session cannot be continued; start a new delegate call with the full task instead.',
    );
  }

  const scopeEntries = Array.isArray(prev.scope) ? prev.scope : [];
  const normalizedScope = scopeEntries.map(entry => {
    const normalized = normalizeScopeEntry(entry);
    if (normalized === null) {
      throw new ToolError('INPUT_LIMIT', `Scope entry '${entry.slice(0, 120)}' is absolute or leaves the workspace.`);
    }
    return normalized;
  });
  const effectiveScope = normalizedScope.includes('') ? [] : normalizedScope;
  const checks = Array.isArray(prev.checks) ? [...prev.checks] : [];
  const loop = prev.loop === true;

  const startWarnings: string[] = [];
  if (prev.loop === undefined) {
    startWarnings.push('The earlier task record does not say whether loop was enabled; continuing without the server loop.');
  }
  let root: { handle?: string; continuesTask?: string } = {};
  if (prev.rootHandle) {
    const existingRoot = readRoot(prev.rootHandle);
    if (existingRoot) {
      root = { handle: prev.rootHandle, continuesTask: prev.taskHandle };
    } else {
      startWarnings.push(`Earlier root ${prev.rootHandle} was pruned; started a new root.`);
    }
  }

  const config = loadConfig();
  const resultSection = config.delegate?.resultSection === true;
  const nextMessages = [...earlierMessages, message];
  const prompt = shouldSeed
    ? seededDelegatePrompt(prev.originalTask!, earlierMessages, message, effectiveScope, checks, loop, resultSection)
    : delegatePrompt(message, effectiveScope, checks, loop, resultSection);
  const reviewTask = (acceptedMessages: readonly string[]) =>
    formatLoopReviewTask(prev.originalTask, [...nextMessages, ...acceptedMessages]);

  if (resumesNative) {
    const start = createNativeSession(prev, verifiedWorkspace, nativeSessionId!);
    nativeSessionStarts.set(nativeKey, start);
    try {
      existingSession = await start;
    } finally {
      nativeSessionStarts.delete(nativeKey);
    }
  }
  const request: ExecutionRequest = {
    backend: prev.backend,
    ...(shouldSeed ? {} : { session_handle: existingSession!.sessionHandle }),
    ...(prev.model && (shouldSeed || prev.model !== existingSession!.model) ? { model: prev.model } : {}),
    ...(prev.reasoningEffort ? { reasoning_effort: prev.reasoningEffort } : {}),
    ...(prev.outputPriceBelow !== undefined ? { output_price_below: prev.outputPriceBelow } : {}),
    ...(prev.requestedTimeoutMs !== undefined ? { timeout_ms: continuedTimeoutMs(prev) } : {}),
  };
  // A record written before #330 does not say whether it had an explicit effort, so it gets the
  // treatment of an ordinary request: the session's effort and the check against the CLI's list.
  const recordedSelection = prev.loop !== undefined;

  const { abortSignal, ...delegateOptions } = options;
  // Nothing awaits between finding the record and this count, so the last start cannot close it in between.
  const newSession = existingSession ? newNativeSessions.get(existingSession.sessionHandle) : undefined;
  if (newSession) newSession.starts++;
  const started = startAsyncDelegate({
    prompt,
    publicInput: message,
    reviewTask,
    scope: effectiveScope,
    checks,
    loop,
    request,
    workspaceCwd: verifiedWorkspace,
    abortSignal: abortSignal ?? null,
    requestId,
    customFingerprint: fingerprint,
    root: { ...root, freshSession: resumesNative },
    taskMetadata: {
      loop,
      ...(prev.originalTask !== undefined ? { originalTask: prev.originalTask } : {}),
      messages: nextMessages,
      continues: prev.taskHandle,
      ...(prev.outputPriceBelow !== undefined ? { outputPriceBelow: prev.outputPriceBelow } : {}),
    },
    beforeLaunch: async successorHandle => {
      await claimTaskContinuation(prev.taskHandle, successorHandle);
    },
    rollbackLaunch: async successorHandle => {
      await releaseTaskContinuation(prev.taskHandle, successorHandle);
    },
    recordedSelection,
    delivery: 'continued',
    startWarnings,
    options: delegateOptions,
  });
  if (!newSession) return started;
  try {
    const result = await started;
    if ('structuredContent' in result) newSession.launched = true;
    return result;
  } finally {
    if (--newSession.starts === 0) {
      const { sessionHandle } = existingSession!;
      newNativeSessions.delete(sessionHandle);
      // Another message may have started a task in the record, so only the last start knows that nothing uses it.
      if (!newSession.launched) {
        const closing = closeSession(sessionHandle, verifiedWorkspace).catch(() => undefined);
        // A message sent during the close would still find the record live and then be refused in it.
        nativeSessionStarts.set(nativeKey, closing);
        await closing;
        if (nativeSessionStarts.get(nativeKey) === closing) nativeSessionStarts.delete(nativeKey);
      }
    }
  }
}
