/**
 * Sending a follow-up message to a task through `session` action `send` (#330, #477): starts one linked
 * task when the task has ended; a `delegate` task that runs in this server gets the message in its running
 * turn or as the next one.
 *
 * @remarks
 * A `consult` goes on in its session. A `review` gets a new round: the target is collected and the checks
 * run again, and the verdict is that of the new round. Keeps the original task's role, scope, checks,
 * loop supervision, backend, model, explicit reasoning effort, price limit and workspace without
 * restating the task, and its root while that is stored. An ended `delegate` or `consult` whose CoAgent8 session record expired continues the CLI's own session, under a
 * new record unless one holds it already. When that is not possible (closed, invalidated or no native
 * session), a fresh session on the same backend, model and effort is seeded with the original task,
 * earlier messages, and for a `delegate` its scope, checks and a notice to inspect the work tree first.
 *
 * @packageDocumentation
 */
import crypto from 'node:crypto';
import { loadConfig, resolveExecutionLimits } from '../../config.js';
import { ToolError, type TaskRole } from '../../contracts/index.js';
import type { ExecutionRequest } from '../../execution/controller.js';
import { sendToRunningTask, type TaskContinuation } from '../../execution/delegation.js';
import { carriedInstructionsHash } from '../../execution/project-instructions.js';
import { truncateToByteLength } from '../../execution/runtime/stream.js';
import { MAX_PASSED_ON_BYTES, reportsBlocker } from '../../review/index.js';
import { isRecordedProcessAlive } from '../../sessions/activity.js';
import { readRoot } from '../../sessions/roots.js';
import { closeSession, continueNativeSession, getSession, unavailableSessionState } from '../../sessions/session.js';
import {
  activeContinuationOf,
  claimTaskContinuation,
  createTaskHandle,
  holdsTaskRequest,
  isRepeatedMessage,
  messageRequestKey,
  nativeSessionTasks,
  readTask,
  releaseTaskContinuation,
  taskMessageRefusal,
} from '../../sessions/tasks.js';
import type { DelegationTask } from '../../sessions/task-record.js';
import type { SessionRecord } from '../../sessions/types.js';
import { normalizeScopeEntry } from '../../workspace/changes.js';
import { canonicalPath } from '../../workspace/identity.js';
import { resolveWorkspacePath } from '../../workspace/workspace.js';
import { formatTaskStarted } from './async-task.js';
import { handleConsult } from './consult.tool.js';
import { delegatePrompt, formatLoopReviewTask, startAsyncDelegate, type DelegateHandlerOptions } from './delegate.tool.js';
import { handleReview } from './review.tool.js';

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

/** The request that starts a fresh session when the earlier one of an ended task cannot be continued (#330). */
function seededRequest(role: TaskRole, originalTask: string, earlierMessages: readonly string[], newMessage: string): string {
  return [
    'This is a fresh session continuing an earlier attempt whose native session is no longer available.',
    ...(role === 'delegate'
      ? ['The work tree may already hold changes of the earlier attempt; inspect it with git status and git diff first before editing.']
      : []),
    '',
    'ORIGINAL TASK:',
    originalTask,
    ...(earlierMessages.length ? ['', 'EARLIER MESSAGES:', ...earlierMessages.map((msg, i) => `${i + 1}. ${msg}`)] : []),
    '',
    'NEW MESSAGE:',
    newMessage,
  ].join('\n');
}

/**
 * What a new review round gets of the last round that judged the whole change and of those after it, newest
 * first: each result with a P1 or P2 finding, as it is stored.
 * @param warnings - Gets a warning when a round cannot be read any more or its result is cut.
 */
function earlierResults(last: DelegationTask, warnings: string[]): string {
  const results: string[] = [];
  let left = MAX_PASSED_ON_BYTES;
  for (let round = last; ;) {
    const { taskHandle, continues } = round;
    const text = round.result?.text ?? '';
    if (reportsBlocker(text)) {
      const kept = truncateToByteLength(text, left, '');
      left -= Buffer.byteLength(kept);
      results.push(`Review round ${taskHandle}:`, kept);
      if (kept !== text) {
        results.push(`[The result is cut here; the whole is in session action "task", task_handle=${taskHandle}.]`);
        warnings.push(`The result of the earlier review ${taskHandle} was cut in the request of this one: it is too long.`);
      }
    }
    if (round.review?.judgedWhole || !continues) return results.join('\n');
    let earlier: DelegationTask | null = null;
    try {
      earlier = readTask(continues);
    } catch {
      // Reported below, like a record that was removed.
    }
    if (!earlier) {
      warnings.push(`The review ${continues} cannot be read, so its findings are not in this request.`);
      return results.join('\n');
    }
    round = earlier;
  }
}

/** The explicit timeout a task was started with, cut to a limit lowered since: the caller cannot change it. */
export function continuedTimeoutMs(task: DelegationTask | null): number | undefined {
  return task?.requestedTimeoutMs === undefined
    ? undefined
    : Math.min(task.requestedTimeoutMs, resolveExecutionLimits(loadConfig()).asyncMaxMs);
}

/** The messages of this process that are starting in one CLI session. */
interface NativeSessionUse {
  starts: number;
  /** The session record one of them created. */
  created?: string;
  /** The end of that record when nothing used it. */
  closing?: Promise<unknown>;
}

/** By CLI session, while messages of this process are starting in it. */
const nativeSessionUses = new Map<string, NativeSessionUse>();

/**
 * Runs the start of one message in a CLI session whose session record expired. The last start of this
 * process to end closes the record that one of them created, unless a turn was started in it, here or by another server.
 * @param key - Names the CLI session.
 */
async function withNativeSession<T>(key: string, workspace: string, start: (use: NativeSessionUse) => Promise<T>): Promise<T> {
  let use = nativeSessionUses.get(key);
  // A message sent during the close would still find the record live and then be refused in it.
  for (; use?.closing; use = nativeSessionUses.get(key)) await use.closing;
  use ??= { starts: 0 };
  nativeSessionUses.set(key, use);
  // Counted before the record is looked for, so no other start closes the one that is found.
  use.starts++;
  try {
    return await start(use);
  } finally {
    if (--use.starts === 0) {
      if (use.created) {
        use.closing = closeSession(use.created, workspace, { onlyUnused: true }).catch(() => undefined);
        await use.closing;
      }
      nativeSessionUses.delete(key);
    }
  }
}

/** The live session record of a CLI's own session, or a new one with what the task's records know of it. */
function sessionOfNative(prev: DelegationTask, workspace: string, nativeSessionId: string) {
  // A later task may have changed what the CLI's session holds, also under another session record (#363).
  const role = prev.role ?? 'delegate';
  const records = nativeSessionTasks(role, prev.backend, workspace, nativeSessionId);
  const projectInstructionsHash = carriedInstructionsHash(records.map(task => task.projectInstructionsHash));
  return continueNativeSession(role, prev.backend, workspace, nativeSessionId, {
    ...(prev.model ? { model: prev.model } : {}),
    ...(projectInstructionsHash ? { projectInstructionsHash } : {}),
  });
}

/**
 * Another server closes the record it created when its own message started nothing, also while a message
 * of this one is starting in it. No turn runs in a closed record; the task itself can still be continued.
 */
function closedMeanwhile(err: unknown, sessionHandle: string, workspace: string): unknown {
  const code = err instanceof ToolError ? err.code : undefined;
  if (code !== 'SESSION_INVALID' && code !== 'SESSION_BUSY') return err;
  if (unavailableSessionState(sessionHandle, workspace) !== 'closed') return err;
  return new ToolError(
    'SESSION_BUSY',
    `Session '${sessionHandle}' was closed while the message was being sent; nothing was started. Send the message again to continue the task.`,
    { cause: err },
  );
}

/**
 * Sends a follow-up message to a task: starts one linked task when it has ended (in its native session or
 * in a new one), or hands it to a `delegate` task that is running in this server.
 * @throws `INPUT_LIMIT` for missing/empty arguments, records that do not hold their request, oversized messages/chains
 * or mismatched `request_id`; `SESSION_INVALID` for unknown tasks, workspace mismatches or seeds
 * without stored task text; `SESSION_BUSY` for a running `consult` or `review`, closing tasks, tasks
 * running in another live server, already-continued tasks, busy sessions or overlapping writers; and all consent, price, check and root refusals.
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

  const fingerprint = requestId ? sendRequestFingerprint(prev.taskHandle, message) : undefined;
  const requestKey = requestId && fingerprint ? messageRequestKey(requestId, fingerprint) : undefined;
  const idempotentHandle = requestId ? createTaskHandle(`${verifiedWorkspace}\n${requestId}`) : undefined;
  if (idempotentHandle) {
    const existing = readTask(idempotentHandle);
    if (existing) {
      if (existing.requestFingerprint !== fingerprint) {
        throw new ToolError('INPUT_LIMIT', `request_id '${requestId!.slice(0, 80)}' was already used for a different request.`);
      }
      return formatTaskStarted(existing, { role, clientName: options.clientName, delivery: 'continued' });
    }
  }
  const accepted = (task: DelegationTask, delivery: 'steered' | 'queued') =>
    formatTaskStarted(task, { role, clientName: options.clientName, delivery });
  const repeated = requestKey ? isRepeatedMessage(prev.messageRequests ?? [], requestKey) : false;
  if (prev.state === 'running') {
    if (role !== 'delegate') {
      throw new ToolError(
        'SESSION_BUSY',
        `Task ${prev.taskHandle} is still running, and a ${role} takes no message meanwhile; send it again once the task has ended.`,
      );
    }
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

  if (!holdsTaskRequest(prev)) {
    const usable = prev.sessionHandle && getSession(prev.sessionHandle, { workspace: verifiedWorkspace });
    throw new ToolError(
      'INPUT_LIMIT',
      `The record of this ${role} task does not hold its request: an earlier CoAgent8 version wrote it, the request was too long to keep, or delete_history removed it. Call ${role} again with the full request${usable ? ` and session_handle=${prev.sessionHandle}` : ''}.`,
    );
  }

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

  const recordState = prev.sessionHandle ? unavailableSessionState(prev.sessionHandle, verifiedWorkspace) : undefined;
  const nativeSessionId = recordState === 'closed' || recordState === 'invalidated' ? undefined : prev.nativeSessionId;
  const existingSession = prev.sessionHandle
    ? getSession(prev.sessionHandle, { backend: prev.backend, workspace: verifiedWorkspace })
    : null;
  if (existingSession) assertNoTurn(existingSession);
  const resumedId = existingSession ? undefined : nativeSessionId;
  const shouldSeed = !existingSession?.threadId && !resumedId;
  if (shouldSeed && prev.originalTask === undefined) {
    throw new ToolError(
      'SESSION_INVALID',
      `This task record has no stored task text and its session cannot be continued; start a new ${role} call with the full task instead.`,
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
  if (role === 'delegate' && prev.loop === undefined) {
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
  const text = shouldSeed ? seededRequest(role, prev.originalTask!, earlierMessages, message) : message;
  const earlierRounds = role === 'review' ? earlierResults(prev, startWarnings) : '';
  const reviewTask = (acceptedMessages: readonly string[]) =>
    formatLoopReviewTask(prev.originalTask, [...nextMessages, ...acceptedMessages]);

  const requestIn = (session: SessionRecord | null): ExecutionRequest => ({
    backend: prev.backend,
    ...(shouldSeed ? {} : { session_handle: session!.sessionHandle }),
    ...(prev.model && (shouldSeed || prev.model !== session!.model) ? { model: prev.model } : {}),
    ...(prev.reasoningEffort ? { reasoning_effort: prev.reasoningEffort } : {}),
    ...(prev.outputPriceBelow !== undefined ? { output_price_below: prev.outputPriceBelow } : {}),
    ...(prev.requestedTimeoutMs !== undefined ? { timeout_ms: continuedTimeoutMs(prev) } : {}),
  });
  // A record written before #330 does not say whether it had an explicit effort, so it gets the
  // treatment of an ordinary request: the session's effort and the check against the CLI's list.
  const recordedSelection = role !== 'delegate' || prev.loop !== undefined;

  const { abortSignal, ...delegateOptions } = options;
  /** @param freshSession - Whether the session was created for this start. */
  const startIn = (session: SessionRecord | null, freshSession = false) => {
    const continuation: TaskContinuation = {
      customFingerprint: fingerprint,
      root: { ...root, freshSession },
      taskMetadata: {
        ...(role === 'delegate' ? { loop } : {}),
        ...(prev.originalTask !== undefined ? { originalTask: prev.originalTask } : {}),
        ...(prev.reviewRequest ? { reviewRequest: prev.reviewRequest } : {}),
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
      startWarnings,
    };
    const asked = { ...requestIn(session), mode: 'async' as const, request_id: requestId };
    if (role === 'consult') {
      return handleConsult(role, { ...asked, proposal: text }, verifiedWorkspace, abortSignal, null, { ...delegateOptions, continuation });
    }
    if (role === 'review') {
      const { target, reviewerChecks } = prev.reviewRequest!;
      // As instructions the messages add to the full review, and an unchanged tree is no repeat of the earlier request.
      const instructions = formatLoopReviewTask(prev.originalTask, nextMessages);
      return handleReview(
        role,
        { ...asked, scope: target, reviewer_checks: reviewerChecks, checks, instructions },
        verifiedWorkspace,
        abortSignal,
        null,
        { ...delegateOptions, continuation, earlierRounds },
      );
    }
    return startAsyncDelegate({
      ...continuation,
      prompt: delegatePrompt(text, effectiveScope, checks, loop, resultSection),
      publicInput: message,
      reviewTask,
      scope: effectiveScope,
      checks,
      loop,
      request: requestIn(session),
      workspaceCwd: verifiedWorkspace,
      abortSignal: abortSignal ?? null,
      requestId,
      delivery: 'continued',
      options: delegateOptions,
    });
  };
  if (!resumedId) return startIn(existingSession);
  // The session record expires hours before the CLI forgets its own session: another record continues it.
  const nativeKey = `${prev.backend}\n${canonicalPath(verifiedWorkspace)}\n${resumedId}`;
  return withNativeSession(nativeKey, verifiedWorkspace, async use => {
    const { session, created } = await sessionOfNative(prev, verifiedWorkspace, resumedId);
    if (created) use.created = session.sessionHandle;
    assertNoTurn(session);
    return startIn(session, created).catch((err: unknown) => {
      throw closedMeanwhile(err, session.sessionHandle, verifiedWorkspace);
    });
  });
}

/** @throws `SESSION_BUSY` while a live server runs a turn in the session. */
function assertNoTurn(session: SessionRecord): void {
  if (isRecordedProcessAlive(session.activePid, session.activePidIdentity)) {
    throw new ToolError('SESSION_BUSY', `Session '${session.sessionHandle}' is currently busy executing another turn.`);
  }
}
