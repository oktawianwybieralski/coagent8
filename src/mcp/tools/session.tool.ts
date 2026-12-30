import type { ToolArguments, ToolProgress } from '../arguments.js';
import {
  closeSession,
  assertSessionWorkspace,
  cancelSession,
  listSessions,
  getSession,
  sessionState,
  sessionWorkspace,
} from '../../sessions/session.js';
import {
  cancelRootTasks,
  cancelTaskHandle,
  captureDelegation,
  observeTaskChanges,
  type ProgressChange,
} from '../../execution/delegation.js';
import { CANONICAL_TOOL_NAMES } from '../constants.js';
import { WORKSPACE_PARAMETER } from '../schema.js';
import {
  deleteBackedUpSession,
  deleteHistory,
  getTurnMapping,
  isBackwardHistoryCursor,
  sessionHistory,
  type HistoryPageFrom,
  type PaginatedHistoryEvent,
} from '../../sessions/history/index.js';
import type { ToolStarted } from '../../sessions/history/store.js';
import { unfinishedTool } from '../../sessions/history/unfinished-tool.js';
import { state } from '../../sessions/state.js';
import { resolveWorkspacePath } from '../../workspace/workspace.js';
import { ToolError } from '../../contracts/index.js';
import { DEFAULT_ROOT_LIMITS } from '../../contracts/execution.js';
import { redactDiagnostic } from '../../security/redaction.js';
import {
  activeContinuationOf,
  finishedTaskText,
  presentedTaskRequest,
  readTask,
  readTaskState,
  runningSessionTasks,
  forgetNativeSession,
  stripSessionTaskTexts,
} from '../../sessions/tasks.js';
import type { DelegationTask } from '../../sessions/task-record.js';
import { isRootTaskActive, readRoot, rootGraceMinutes, rootNow, rootRunningMs, runningTasks } from '../../sessions/roots.js';
import type { RootTask } from '../../sessions/root-record.js';
import type { SessionRecord } from '../../sessions/types.js';
import { handleSendTaskMessage, type SendTaskMessageOptions } from './task-message.js';

export type { SendTaskMessageOptions };

export const sessionToolDefinition = {
  name: CANONICAL_TOOL_NAMES.SESSION,
  description: 'List/history/close sessions; read task/root; send to task (may edit); cancel.',
  inputSchema: {
    type: 'object',
    properties: {
      action: { type: 'string', enum: ['list', 'history', 'messages', 'close', 'task', 'root', 'send', 'cancel'] },
      task_handle: { type: 'string' },
      root_handle: { type: 'string' },
      mine: { type: 'boolean' },
      session_handle: { type: 'string' },
      cursor: { type: 'string', description: 'history.' },
      limit: { type: 'integer', minimum: 1, maximum: 100, description: 'history.' },
      from: { type: 'string', enum: ['start', 'end'], description: 'history: end=latest.' },
      delete_history: { type: 'boolean' },
      message: { type: 'string', description: 'send.' },
      request_id: { type: 'string' },
      ...WORKSPACE_PARAMETER,
    },
    required: ['action'],
  },
};

export const cancelToolDefinition = {
  name: CANONICAL_TOOL_NAMES.CANCEL,
  description: '[Deprecated: Use session with action="cancel" instead] Stop the running turn: interrupt if possible, then end the CLI.',
  inputSchema: {
    type: 'object',
    properties: {
      session_handle: { type: 'string' },
      task_handle: { type: 'string' },
      root_handle: { type: 'string' },
      ...WORKSPACE_PARAMETER,
    },
  },
};

/**
 * A session record as shown to clients: the workspace path with the home directory as `~`.
 * `activePid` identifies the CoAgent8 server process owning the active turn, not the backend CLI child PID.
 */
export function publicSessionRecord(record: SessionRecord): SessionRecord {
  return { ...record, workspace: redactDiagnostic(record.workspace, 1024) };
}

/**
 * Lists, pages history, closes sessions, reads tasks/roots, sends a follow-up message to a
 * task, or cancels.
 * @param args - Validated session-tool arguments.
 * @param resolved - Workspace resolved by the server; direct callers default from the argument/cwd.
 * Action `cancel` does not use it: a handle alone identifies what to stop.
 * @param sendOptions - Execution options (budget, consent prompts, client name) used by action `send`.
 */
export async function handleSession(args: ToolArguments, resolved?: string, sendOptions: SendTaskMessageOptions = {}) {
  const action = args?.action;
  if (!action || !sessionToolDefinition.inputSchema.properties.action.enum.includes(action)) {
    throw new ToolError(
      'INPUT_LIMIT',
      'Validation Error: action must be one of "list", "history", "messages", "close", "task", "root", "send", "cancel".',
    );
  }
  if (action === 'cancel') return handleCancelSession(args);
  const workspace = resolved ?? resolveWorkspacePath(args.workspace_path);
  if (action === 'send') {
    return handleSendTaskMessage(args as { task_handle?: unknown; message?: unknown; request_id?: unknown }, workspace, sendOptions);
  }
  if (action === 'root') return rootReport((args as { root_handle?: unknown }).root_handle);
  if (action === 'task') {
    const handle = (args as { task_handle?: unknown }).task_handle;
    if (typeof handle !== 'string' || !handle)
      throw new ToolError('INPUT_LIMIT', 'Validation Error: task_handle is required for action task.');
    const task = readTask(handle);
    if (!task) throw new ToolError('SESSION_INVALID', `No task ${handle.slice(0, 80)}.`);
    const activeContinuedBy = activeContinuationOf(task);
    const header = [
      `task_handle: ${task.taskHandle}`,
      ...(task.continues ? [`continues: ${task.continues}`] : []),
      ...(activeContinuedBy ? [`continued_by: ${activeContinuedBy}`] : []),
      `session_handle: ${task.sessionHandle}`,
      `state: ${task.state}`,
      ...(task.state === 'rate_limited' ? [`resume_after: ${task.resumeAfter ?? 'unknown'}`] : []),
    ].join('\n');
    // A stored result is final only with the state: until then the writer is still held.
    const running = task.state === 'running';
    const body = running ? 'The worker is still running.' : finishedTaskText(task);
    // The record keeps the checks as given; a check can carry a credential in a separate argument,
    // so they are only counted here, and scope paths are redacted. Stored task text, follow-up
    // messages, queued messages, request keys and internal continuation claimer PIDs are omitted here (#330).
    const {
      checks: _checks,
      originalTask: _originalTask,
      reviewRequest: _reviewRequest,
      nativeSessionId: _nativeSessionId,
      projectInstructionsHash: _projectInstructionsHash,
      messages: _messages,
      queuedMessages: _queuedMessages,
      messageRequests: _messageRequests,
      continuedBy: _continuedBy,
      continuedByPid: _continuedByPid,
      continuedByIdentity: _continuedByIdentity,
      ...shown
    } = task;
    const progress = await taskProgress(task);
    return {
      content: [{ type: 'text' as const, text: `${header}\n\n${body}\n\n${formatTaskProgress(progress)}` }],
      structuredContent: {
        ...shown,
        ...(activeContinuedBy ? { continuedBy: activeContinuedBy } : {}),
        ...(running ? { result: undefined } : {}),
        workspace: redactDiagnostic(task.workspace, 1024),
        ...presentedTaskRequest(task),
        progress,
      },
      ...(task.state === 'interrupted' || task.state === 'rate_limited' || (!running && task.result?.isError) ? { isError: true } : {}),
    };
  }
  if (action === 'list') {
    const caller = process.env.CLAUDE_CODE_SESSION_ID;
    const onlyMine = (args as { mine?: unknown }).mine === true;
    if (onlyMine && !caller) {
      throw new ToolError('INPUT_LIMIT', 'This client exposes no session id to filter by; list without mine.');
    }
    const sessions = listSessions(workspace)
      .filter(session => !onlyMine || session.callerSession === caller)
      .map(publicSessionRecord);
    if (!sessions.length) {
      return {
        content: [{ type: 'text' as const, text: '> CoAgent8: No active sessions found.' }],
        structuredContent: { schemaVersion: 1, sessions: [] },
      };
    }
    const lines = ['## Active CoAgent8 Sessions', ''];
    for (const s of sessions) {
      lines.push(`- \`${s.sessionHandle}\`: ${s.backend} (${s.model || 'default'}) - turns: ${s.turnCount || 0} - state: ${s.state}`);
    }
    return {
      content: [{ type: 'text' as const, text: lines.join('\n') }],
      structuredContent: { schemaVersion: 1, sessions },
    };
  }
  if (action === 'history' || action === 'messages') {
    if (!args.session_handle || typeof args.session_handle !== 'string') {
      throw new ToolError('INPUT_LIMIT', 'Validation Error: session_handle is required for action "history".');
    }
    const rawFrom = (args as { from?: unknown }).from;
    if (rawFrom !== undefined && rawFrom !== 'start' && rawFrom !== 'end') {
      throw new ToolError('INPUT_LIMIT', 'Validation Error: from must be "start" or "end".');
    }
    return await handleSessionHistory(
      { ...args, session_handle: args.session_handle, messages_only: action === 'messages', from: rawFrom },
      workspace,
    );
  }
  if (action === 'close') {
    if (!args.session_handle || typeof args.session_handle !== 'string') {
      throw new ToolError('INPUT_LIMIT', 'Validation Error: session_handle is required for action "close".');
    }
    return await handleCloseSession(args, workspace);
  }
  throw new ToolError('INPUT_LIMIT', `Unknown action: ${action}`);
}

/** Latest events shown in a task's progress. */
const PROGRESS_EVENTS = 10;
/** Events per history page of the progress scan. */
const PROGRESS_PAGE_EVENTS = 50;
/** Pages the progress scan reads at most, so a long turn bounds the read. */
const PROGRESS_SCAN_PAGES = 4;
/** Characters of the last assistant text shown. */
const PROGRESS_TEXT_CHARS = 400;
/** Changed paths listed in the text. */
const PROGRESS_LISTED_FILES = 30;

type Unavailable = 'unavailable';

/** One history event in a task's progress. */
export interface ProgressEvent {
  at: string;
  type: PaginatedHistoryEvent['type'];
  text: string;
}

/** What a task has done so far, read from its record, its session history and its workspace. */
export interface TaskProgress {
  /** Since the start, to the end of a finished task. */
  elapsedMs: number | null;
  budgetMs: number | null;
  /**
   * The latest tool started in the task's latest turn and not finished; null when none runs, and
   * `unavailable` when the bounded history scan cannot tell.
   */
  currentTool: { name: string; toolId: string; startedAt: string; runningMs: number } | null | Unavailable;
  recentEvents: ProgressEvent[] | Unavailable;
  /**
   * The end of the latest assistant message, at most 400 characters, redacted
   * as a whole before it is cut; `partial` when the message is too large to read whole here, so its
   * redaction could not see all of it.
   */
  lastAssistantText: string | null | 'partial' | Unavailable;
  /**
   * Files changed so far, from Git status entries (no file content is read): `total` counts every
   * path, `paths` lists the first 30. Null outside a Git work tree, and for
   * a task that changes no files or has ended (its result lists what it changed).
   */
  changedFiles:
    | { since: 'task_start' | 'uncommitted'; basis: 'git_status'; total: number; paths: ProgressChange[]; headMoved: boolean }
    | null
    | Unavailable;
}

/** History-derived text for public output: redacted like every diagnostic, on one line. */
function publicLine(text: string, max: number): string {
  const flat = redactDiagnostic(text, 16 * 1024)
    .replace(/\s+/g, ' ')
    .trim();
  return flat.length <= max ? flat : `${flat.slice(0, max)}...`;
}

/**
 * The end of a whole message for public output. The complete message is redacted first, so a cut
 * never removes the context redaction needs to recognize a value.
 */
function publicTail(text: string): string {
  // No byte limit: a placeholder can be longer than the value it replaces, so any multiple of the
  // input could still cut the end. The history already bounds a message to 1 MiB.
  const flat = redactDiagnostic(text, Number.POSITIVE_INFINITY).replace(/\s+/g, ' ').trim();
  return flat.length <= PROGRESS_TEXT_CHARS ? flat : `...${flat.slice(-PROGRESS_TEXT_CHARS)}`;
}

function progressEvent(e: PaginatedHistoryEvent): ProgressEvent {
  const text = (() => {
    switch (e.type) {
      case 'tool_started':
        return `tool started: ${publicLine(e.name, 128)}`;
      case 'tool_finished':
        return `tool finished: ${publicLine(e.name, 128)} (${e.success ? 'ok' : e.reason ? `error: ${publicLine(e.reason, 200)}` : 'error'})`;
      case 'status':
        return `status: ${publicLine(e.message, 200)}`;
      case 'warning':
        return `warning: ${publicLine(e.message, 200)}`;
      case 'error':
        return `error ${e.error.code}: ${publicLine(e.error.message, 200)}`;
      case 'turn_started':
        return 'turn started';
      case 'turn_finished':
        return `turn finished: ${e.status}`;
      case 'user_message':
        return `user message (${e.fragment?.totalBytes ?? Buffer.byteLength(e.text)} bytes)`;
      default:
        return `assistant message (${e.fragment?.totalBytes ?? Buffer.byteLength(e.text)} bytes)`;
    }
  })();
  return { at: e.timestamp, type: e.type, text };
}

/** The latest events of a session, oldest first, read backwards for a bounded number of pages. */
async function scanLatestEvents(task: DelegationTask): Promise<{ events: PaginatedHistoryEvent[]; complete: boolean }> {
  const bySequence = new Map<number, PaginatedHistoryEvent>();
  let cursor: string | undefined;
  for (let page = 0; page < PROGRESS_SCAN_PAGES; page++) {
    let read;
    try {
      read = await sessionHistory(task.sessionHandle, task.workspace, cursor, PROGRESS_PAGE_EVENTS, { from: 'end' });
    } catch (err) {
      // The first page is the answer; a later page fails when the worker wrote meanwhile.
      if (page === 0) throw err;
      return { events: [...bySequence.values()].sort((a, b) => a.sequence - b.sequence), complete: false };
    }
    // A large message comes in fragments, latest first: its end is what progress shows.
    for (const e of read.events) if (!bySequence.has(e.sequence)) bySequence.set(e.sequence, e);
    if (!read.nextCursor) return { events: [...bySequence.values()].sort((a, b) => a.sequence - b.sequence), complete: true };
    cursor = read.nextCursor;
  }
  return { events: [...bySequence.values()].sort((a, b) => a.sequence - b.sequence), complete: false };
}

/**
 * The latest tool of the latest turn that started and has not finished. Starts and finishes are
 * matched by their tool id only. A start found without its finish is running, as its finish could
 * only come after it; that no tool runs in a turn that has not ended is known only when the scan
 * holds the whole turn and every finish in it matched a start.
 * @param complete - Whether the scan reached the start of the history.
 * @returns The tool, null when none runs, or `unavailable` when the scan cannot tell.
 */
function runningTool(events: readonly PaginatedHistoryEvent[], complete: boolean): ToolStarted | null | Unavailable {
  const latest = events.at(-1);
  if (!latest) return complete ? null : 'unavailable';
  const turn = events.filter(e => e.turnId === latest.turnId);
  if (turn.some(e => e.type === 'turn_finished')) return null;
  const { tool, unmatched } = unfinishedTool(turn);
  if (tool) return tool;
  const wholeTurn = complete || turn[0]!.type === 'turn_started' || events[0]!.turnId !== latest.turnId;
  return wholeTurn && !unmatched ? null : 'unavailable';
}

/**
 * Reads what a task has done so far without disturbing its worker. Each part that cannot be read
 * is `unavailable`; this never throws. History-derived text is redacted like every diagnostic.
 */
async function taskProgress(task: DelegationTask, now = Date.now()): Promise<TaskProgress> {
  const running = task.state === 'running';
  const started = Date.parse(task.startedAt);
  const ended = running ? now : Date.parse(task.finishedAt ?? '');
  const progress: TaskProgress = {
    elapsedMs: Number.isFinite(started) && Number.isFinite(ended) ? Math.max(0, ended - started) : null,
    budgetMs: typeof task.timeoutMs === 'number' && Number.isFinite(task.timeoutMs) ? task.timeoutMs : null,
    currentTool: 'unavailable',
    recentEvents: 'unavailable',
    lastAssistantText: 'unavailable',
    changedFiles: null,
  };
  try {
    const { events, complete } = await scanLatestEvents(task);
    progress.recentEvents = events.slice(-PROGRESS_EVENTS).map(progressEvent);
    const message = events.findLast(e => e.type === 'assistant_message');
    // A fragment is only part of its message: what precedes it may be what redaction must see.
    progress.lastAssistantText = message ? (message.fragment ? 'partial' : publicTail(message.text)) : complete ? null : 'unavailable';
    const tool = running ? runningTool(events, complete) : null;
    progress.currentTool =
      tool && tool !== 'unavailable'
        ? {
            name: publicLine(tool.name, 128),
            toolId: publicLine(tool.toolId, 128),
            startedAt: tool.timestamp,
            runningMs: Math.max(0, now - Date.parse(tool.timestamp)) || 0,
          }
        : tool;
  } catch {
    // Reported as unavailable; the task's own state is still answered.
  }
  // A finished delegation lists what it changed in its result; reviews and consults change nothing.
  if (running && (task.role === undefined || task.role === 'delegate')) {
    try {
      const changes = await observeTaskChanges(task.taskHandle, task.workspace);
      progress.changedFiles = changes && {
        since: changes.since,
        total: changes.changed.length,
        basis: 'git_status',
        paths: changes.changed.slice(0, PROGRESS_LISTED_FILES).map(change => ({ ...change, path: redactDiagnostic(change.path, 512) })),
        headMoved: changes.headMoved,
      };
    } catch {
      progress.changedFiles = 'unavailable';
    }
  }
  return progress;
}

/** A duration as hours, minutes and seconds. */
function formatDuration(ms: number): string {
  const seconds = Math.floor(ms / 1000);
  const h = Math.floor(seconds / 3600),
    m = Math.floor((seconds % 3600) / 60),
    s = seconds % 60;
  return h ? `${h}h ${m}m` : m ? `${m}m ${s}s` : `${s}s`;
}

/** Time of day of an ISO timestamp, in UTC. */
function clock(iso: string): string {
  return /T(\d\d:\d\d:\d\d)/.exec(iso)?.[1] ?? iso;
}

function formatTaskProgress(progress: TaskProgress): string {
  const lines = ['Progress:'];
  const { elapsedMs, budgetMs } = progress;
  if (elapsedMs === null) lines.push('Elapsed: unavailable');
  else if (budgetMs)
    lines.push(
      `Elapsed: ${formatDuration(elapsedMs)} of ${formatDuration(budgetMs)} budget (${Math.floor((elapsedMs / budgetMs) * 100)}%)`,
    );
  else lines.push(`Elapsed: ${formatDuration(elapsedMs)}`);
  const tool = progress.currentTool;
  if (tool === 'unavailable') lines.push('Current tool: unavailable');
  else if (tool)
    lines.push(`Current tool: ${tool.name}, running for ${formatDuration(tool.runningMs)} (since ${clock(tool.startedAt)} UTC)`);
  else lines.push('Current tool: none running');
  if (progress.recentEvents === 'unavailable') lines.push('Recent events: unavailable');
  else if (!progress.recentEvents.length) lines.push('Recent events: none yet');
  else {
    lines.push(`Recent events (latest ${progress.recentEvents.length}, UTC):`);
    for (const e of progress.recentEvents) lines.push(`- ${clock(e.at)} ${e.text}`);
  }
  if (progress.lastAssistantText === 'unavailable') lines.push('Last assistant text: unavailable');
  else if (progress.lastAssistantText === 'partial')
    lines.push('Last assistant text: omitted, the message is too large to read whole here; read it with action history.');
  else if (progress.lastAssistantText) lines.push(`Last assistant text: ${progress.lastAssistantText}`);
  const files = progress.changedFiles;
  if (files === 'unavailable') lines.push('Changed files: unavailable');
  else if (files) {
    const label = files.since === 'task_start' ? 'since the task started (by Git status)' : 'uncommitted in the workspace (by Git status)';
    if (!files.total) lines.push(`Changed files ${label}: none`);
    else {
      lines.push(`Changed files ${label} (${files.total}):`);
      for (const change of files.paths) {
        if (change.kind === 'cleaned') {
          lines.push(`- ${change.path} (no longer uncommitted: committed, reverted or deleted)`);
          continue;
        }
        const letter = change.kind === 'added' ? 'A' : change.kind === 'deleted' ? 'D' : 'M';
        const note = change.dirtyBefore ? ' (already uncommitted before the task; may also have changed)' : '';
        lines.push(`- ${letter} ${change.path}${note}`);
      }
      if (files.total > files.paths.length) lines.push(`- and ${files.total - files.paths.length} more`);
    }
    if (files.headMoved) lines.push('HEAD moved since the task started.');
  }
  return lines.join('\n');
}

/**
 * A task of a root as its record has it; a reservation has no record until its turn is about to start.
 * @param entry - Its place in the root, none once the reservation was refunded.
 */
function rootTaskState(taskHandle: string, entry: RootTask | undefined) {
  return readTaskState(taskHandle) ?? (entry && isRootTaskActive(entry) ? 'starting' : 'not_started');
}

/** What a root may use, what it used and how its tasks stand; a root has no state of acceptance. */
function rootReport(handle: unknown) {
  if (typeof handle !== 'string' || !handle)
    throw new ToolError('INPUT_LIMIT', 'Validation Error: root_handle is required for action root.');
  const root = readRoot(handle);
  if (!root) throw new ToolError('SESSION_INVALID', `No root ${handle.slice(0, 80)} in this data directory.`);
  const tasks = root.tasks.map(task => ({
    taskHandle: task.taskHandle,
    ...(task.parentTask ? { parentTask: task.parentTask } : {}),
    depth: task.depth,
    state: rootTaskState(task.taskHandle, task),
  }));
  // On the root's timeline, so a clock set back does not shorten the report.
  const runningMinutes = rootRunningMs(root, rootNow(root)) / 60_000;
  const lines = [
    `root_handle: ${root.rootHandle}`,
    `state: ${root.state}`,
    `calls: ${root.calls} of ${root.limits.maxCalls}`,
    `running: ${runningTasks(root).length} of ${root.limits.maxConcurrent}`,
    `children per task: ${root.limits.maxChildren ?? DEFAULT_ROOT_LIMITS.maxChildren}`,
    `depth limit: ${root.limits.maxDepth}`,
    `running time: ${Math.floor(runningMinutes)} of ${root.limits.maxMinutes} minutes, ${rootGraceMinutes(root)} more for a continued session (idle time between calls does not count)`,
    '',
    ...tasks.map(
      task =>
        `- ${task.taskHandle}: ${task.state === 'unreadable' ? 'unreadable (its record cannot be read)' : task.state}${task.parentTask ? ` (parent ${task.parentTask})` : ''}`,
    ),
    '',
    'Finished tasks do not make the root accepted: check and review the work yourself.',
  ];
  // The host's clock reading, with the Linux boot_id, is internal to the time accounting.
  const { hostClock: _hostClock, ...record } = root;
  return {
    content: [{ type: 'text' as const, text: lines.join('\n') }],
    structuredContent: { ...record, tasks, runningMinutes: Math.floor(runningMinutes), graceMinutes: rootGraceMinutes(root) },
  };
}

/** Tasks listed with their states in the answer of a root cancel. */
const CANCEL_LISTED_TASKS = 30;

/** A task that a cancel reached and its state afterwards. */
export interface CancelledTask {
  taskHandle: string;
  state: ReturnType<typeof rootTaskState>;
}

/** Cancels a root and reports what its tasks did within the wait. */
async function cancelRootHandle(rootHandle: string) {
  const { tasks: reached, ended, running, interrupted } = await cancelRootTasks(rootHandle);
  const tasks: CancelledTask[] = reached
    .slice(0, CANCEL_LISTED_TASKS)
    .map(({ taskHandle, entry }) => ({ taskHandle, state: rootTaskState(taskHandle, entry) }));
  const omittedTasks = reached.length - tasks.length;
  const parts = [`Root ${rootHandle} is cancelled: ${ended.length} task(s) ended.`];
  if (running.length) parts.push(`Still stopping: ${running.join(', ')}; read the root again shortly.`);
  if (interrupted.length)
    parts.push(
      `Their server ended: on Linux and macOS their processes normally end within a minute, but one that started its own session may still run: ${interrupted.join(', ')}.`,
    );
  const message = parts.join(' ');
  const lines = [`> CoAgent8: ${message}`, ...tasks.map(task => `- ${task.taskHandle}: ${task.state}`)];
  if (omittedTasks) lines.push(`- and ${omittedTasks} more; read them with action root.`);
  return {
    content: [{ type: 'text' as const, text: lines.join('\n') }],
    structuredContent: {
      schemaVersion: 1,
      rootHandle,
      cancelled: true,
      ended,
      running,
      interrupted,
      tasks,
      omittedTasks,
      message,
    },
  };
}

/**
 * What a cancel may claim: a task that ended in another state before the cancel took effect was not
 * cancelled, whatever the request reached.
 */
function observedCancel(result: { cancelled: boolean; message: string }, subject: string, tasks: CancelledTask[]) {
  const endedOtherwise =
    result.cancelled &&
    tasks.length > 0 &&
    tasks.every(({ state }) => state !== 'running' && state !== 'cancelled' && state !== 'unreadable');
  if (!endedOtherwise) return result;
  const ends = tasks.map(({ taskHandle, state }) => `${taskHandle} ended as ${state}`).join(', ');
  return { cancelled: false, message: `${subject} was not cancelled: ${ends}.` };
}

/**
 * Cancels the active turn of a session or running background task owned by this CoAgent8 server
 * process (`activePid`), cancels a root, or reclaims a stale turn lease from a dead server process.
 * The answer gives states read afterwards, a root cancel for 30 tasks at most; one can still be `running`.
 * @throws Only for a cancel that was refused, or whose state cannot be read or written; an end that
 * was not observed within the wait is an answer.
 */
export async function handleCancelSession(args: {
  session_handle?: string;
  task_handle?: string;
  root_handle?: string;
  workspace_path?: string;
}) {
  // For a direct caller an empty string is a handle that was not passed; MCP refuses it before this.
  const handles = [args?.session_handle, args?.task_handle, args?.root_handle].filter(Boolean);
  if (handles.length !== 1 || typeof handles[0] !== 'string') {
    throw new ToolError('INPUT_LIMIT', 'Validation Error: pass exactly one of task_handle, session_handle or root_handle.');
  }
  if (args.root_handle) return cancelRootHandle(args.root_handle);
  const workspace = args.workspace_path ? resolveWorkspacePath(args.workspace_path) : undefined;
  if (args.task_handle) {
    const taskHandle = args.task_handle;
    const requested = await cancelTaskHandle(taskHandle, workspace);
    const state = readTaskState(taskHandle);
    const result = observedCancel(requested, `Task '${taskHandle}'`, state ? [{ taskHandle, state }] : []);
    return {
      content: [{ type: 'text' as const, text: `> CoAgent8: ${result.message}${state ? `\nState: ${state}` : ''}` }],
      structuredContent: {
        schemaVersion: 1,
        taskHandle,
        cancelled: result.cancelled,
        ...(state ? { state } : {}),
        message: result.message,
      },
    };
  }
  const sessionHandle = args.session_handle!;
  // Looked up before the cancel, so a delegation that ends during it still reports its outcome.
  const awaitDelegation = captureDelegation(sessionHandle);
  // Before anything acts on it: a wrong workspace must stop nothing.
  if (workspace) assertSessionWorkspace(sessionHandle, workspace);
  // The task of this server is known from the capture: its record can turn final before the list is read.
  // The list adds a task of another server, which runs on while its session is idle between two turns.
  const own = awaitDelegation.taskHandle;
  const taskHandles = new Set([...(own ? [own] : []), ...(await runningSessionTasks(sessionHandle))]);
  const requested = await cancelSession(sessionHandle, workspace);
  // A delegation's task turns final after its evidence and release: wait, so a read that follows
  // does not report the worker as running (#136).
  // Also when no turn was running any more: the delegation may still be storing its final state.
  // A wait that ran out covered the delegation too: only look whether it has ended.
  const settled = await awaitDelegation(requested.timedOut ? 0 : undefined);
  // Every state is read here, once: what ran on through a wait can have ended in a later one.
  const state = sessionState(sessionHandle);
  const tasks: CancelledTask[] = [...taskHandles].map(taskHandle => ({ taskHandle, state: readTaskState(taskHandle) ?? 'unreadable' }));
  // The end can be stored just after the look at the delegation: the state read last decides.
  const ownState = tasks.find(task => task.taskHandle === own)?.state;
  const isPending = settled === 'pending' && (ownState === 'running' || ownState === 'unreadable');
  // Without a readable session only the end of its delegation tells that of the turn.
  const hasTurnEnded = !requested.timedOut || (state ? state !== 'running' : Boolean(own) && !isPending);
  if (requested.timedOut && hasTurnEnded) {
    requested.message = `Session '${sessionHandle}' ${isPending ? 'cancellation requested' : 'execution cancelled'}.`;
  }
  const result = hasTurnEnded ? observedCancel(requested, `Session '${sessionHandle}'`, tasks) : requested;
  if (isPending) result.message += ' The delegation has not stored its final state yet; read its task again shortly.';
  if (settled === 'unstored')
    result.message += ' The delegation ended, but its final state could not be stored: check the work tree with git status.';
  const lines = [`> CoAgent8: ${result.message}`];
  if (state) lines.push(`Session state: ${state}`);
  lines.push(...tasks.map(task => `- ${task.taskHandle}: ${task.state}`));
  return {
    content: [{ type: 'text' as const, text: lines.join('\n') }],
    structuredContent: {
      schemaVersion: 1,
      sessionHandle,
      cancelled: result.cancelled,
      ...(state ? { state } : {}),
      tasks,
      message: result.message,
    },
  };
}

/**
 * Closes a session and, with `delete_history`, removes its history and stored task texts, and the session from the
 * backups of the migration.
 * @remarks The removals are independent: a failure of one does not keep what another removes.
 * @returns What was and what was not removed; `isError` when a requested removal failed, also for a
 * damaged task record that may be one of this session. The texts of a running task, and removed content that
 * another process keeps in the files of the database in use, are named without it.
 * @throws When the handle is missing or invalid, the session is busy, its record names another
 * workspace, or its lock stays held: the session is then not closed. Also when the CLI's session id
 * cannot be removed from the task records: the session is then already closed, and closing it again
 * tries once more, as long as a task record of the session still holds that id. `delete_history` has
 * removed nothing in any of these cases.
 */
export async function handleCloseSession(args: ToolArguments, workspace = resolveWorkspacePath(args.workspace_path)) {
  if (typeof args.session_handle !== 'string' || !args.session_handle)
    throw new ToolError('INPUT_LIMIT', 'Validation Error: session_handle is required for action "close".');
  const nativeSessionId = getSession(args.session_handle, { workspace })?.threadId;
  const closed = await closeSession(args.session_handle, workspace, { keepHistory: Boolean(args.delete_history) });
  await forgetNativeSession(args.session_handle, workspace, nativeSessionId);
  let text = closed
    ? `Session '${args.session_handle}' closed successfully.`
    : `Session '${args.session_handle}' not found or already closed.`;
  let failed = false;
  if (args.delete_history) {
    let recordedWorkspace: string | null = null;
    try {
      recordedWorkspace = sessionWorkspace(args.session_handle);
      const removed = await deleteHistory(args.session_handle, workspace, recordedWorkspace);
      text += removed.length ? ' Its stored history was removed.' : ' No stored history was found.';
    } catch (err) {
      failed = true;
      text += ` History removal failed: ${redactDiagnostic((err as Error).message)}`;
    }
    try {
      const { stripped, skippedRunning, notStripped } = await stripSessionTaskTexts(args.session_handle, workspace);
      if (stripped) text += ` Stored task text was removed from ${stripped} finished task record(s).`;
      if (skippedRunning.length) {
        text += ` Stored task text was not removed for still-running task(s): ${skippedRunning.join(', ')}. Once they finish, or after cancel, close with delete_history again to remove it.`;
      }
      if (notStripped.length) {
        failed = true;
        text += ` Removal of stored task text failed, and it can still be stored in: ${notStripped.map(({ taskHandle, reason }) => `${taskHandle} (${reason})`).join(', ')}. Close with delete_history again to retry; the text in a damaged record stays until that record is removed.`;
      }
    } catch (err) {
      failed = true;
      text += ` Removal of stored task text failed, so some may remain: ${redactDiagnostic((err as Error).message)}`;
    }
    try {
      const { removed, kept } = await deleteBackedUpSession(args.session_handle, workspace, recordedWorkspace);
      if (removed.length) text += ' It was also removed from the backups of the migration.';
      if (kept.length) {
        failed = true;
        const named = kept.map(({ path, reason }) => `${redactDiagnostic(path)} (${redactDiagnostic(reason)})`);
        text += ` It is still, or can still be, in these backups or folders of 0.8: ${named.join(', ')}. Close with delete_history again to retry, or delete what is yours there yourself.`;
      }
    } catch (err) {
      failed = true;
      text += ` Removal from the backups of the migration failed: ${redactDiagnostic((err as Error).message)}`;
    }
    // Whatever failed above, something can have been removed, now or by an earlier call.
    const unerased = (reason: string) =>
      ` The removed history and task texts can still be in the database files on the disk, because ${reason}. Close with delete_history again to remove them.`;
    try {
      if (!(await state().eraseRemoved())) text += unerased('another process was reading them');
    } catch (err) {
      failed = true;
      text += unerased(`emptying the log failed (${redactDiagnostic((err as Error).message)})`);
    }
  }
  return {
    content: [{ type: 'text', text: failed ? `Error [HISTORY_ERROR]: ${text}` : text }],
    ...(failed ? { isError: true } : {}),
  };
}

function formatFragmentMessageText(
  text: string,
  fragment: { offsetBytes: number; complete: boolean } | undefined,
  isBackward: boolean,
): string {
  if (!fragment) return text;
  let formatted = text;
  if (fragment.offsetBytes > 0) {
    const prefix = isBackward ? '*[beginning of message on older page...]*' : '*[continued from previous page]*';
    formatted = `${prefix}\n\n${formatted}`;
  }
  if (!fragment.complete) {
    const suffix = isBackward ? '*[rest of message on newer (previous) page]*' : '*[message continued on next page...]*';
    formatted = `${formatted}\n\n${suffix}`;
  }
  return formatted;
}

/**
 * Pages and renders public conversation history for a session handle.
 *
 * @remarks
 * Each event's `sequence` is its stored log position. Consolidated snapshots
 * combine streaming deltas into messages and deduplicate repeated snapshots,
 * so gaps in `sequence` numbering do not indicate lost events. Lifecycle events
 * (`turn_started`, `tool_started`, `tool_finished`, `status`, `turn_finished`)
 * are rendered in the Markdown view unless `messages_only` is set.
 */
export async function handleSessionHistory(
  args: {
    session_handle: string;
    workspace_path?: string;
    cursor?: string;
    limit?: number;
    messages_only?: boolean;
    from?: HistoryPageFrom;
  },
  workspace = resolveWorkspacePath(args.workspace_path),
) {
  if (args.from !== undefined && args.from !== 'start' && args.from !== 'end') {
    throw new ToolError('INPUT_LIMIT', 'Validation Error: from must be "start" or "end".');
  }
  const history = await sessionHistory(args.session_handle, workspace, args.cursor, args.limit, {
    from: args.from,
    messagesOnly: args.messages_only === true,
  });
  if (!history.events.length) {
    return { content: [{ type: 'text' as const, text: 'No public events found on this page.' }], structuredContent: history };
  }

  const isBackward =
    args.from === 'end' || isBackwardHistoryCursor(args.cursor) || isBackwardHistoryCursor(history.nextCursor ?? undefined);
  const turnNumberMap = await getTurnMapping(args.session_handle, workspace);
  const sections: string[] = [`## Session History: \`${args.session_handle}\``];
  let lastTurn = 0;

  for (const e of history.events) {
    const turn = turnNumberMap.get(e.turnId) || 1;
    if (turn !== lastTurn) {
      if (lastTurn !== 0) sections.push('---');
      sections.push(`### Turn ${turn}`);
      lastTurn = turn;
    }

    if (e.type === 'user_message') {
      sections.push(`**User:**\n\n${formatFragmentMessageText(e.text, e.fragment, isBackward)}`);
    } else if (e.type === 'assistant_message') {
      sections.push(`**Assistant (${e.provider}):**\n\n${formatFragmentMessageText(e.text, e.fragment, isBackward)}`);
    } else if (e.type === 'turn_started') {
      sections.push(`*Turn started (${e.timestamp})*`);
    } else if (e.type === 'tool_started') {
      sections.push(`*Tool \`${e.name}\` started (${e.timestamp})*`);
    } else if (e.type === 'tool_finished') {
      sections.push(`*Tool \`${e.name}\` finished (${e.success ? 'success' : e.reason ? `error: ${e.reason}` : 'error'})*`);
    } else if (e.type === 'status') {
      sections.push(`*Status: ${e.message}*`);
    } else if (e.type === 'turn_finished') {
      sections.push(`*Turn status: \`${e.status}\`*`);
    } else if (e.type === 'error') {
      sections.push(`> Error [${e.error.code}]: ${e.error.message}`);
    } else if (e.type === 'warning') {
      sections.push(`> Warning: ${e.message}`);
    }
  }

  if (history.nextCursor) {
    const label = isBackwardHistoryCursor(history.nextCursor) ? 'Older page available' : 'Next page available';
    sections.push(`---\n*${label}. Pass cursor:* \`${history.nextCursor}\``);
  }

  const text = sections.filter(Boolean).join('\n\n').trim();
  return { content: [{ type: 'text' as const, text: text || 'No public events on this page.' }], structuredContent: history };
}
