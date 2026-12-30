/**
 * Shared MCP presentation and mode validation for asynchronous execution tools (`delegate`, `review`, `consult`).
 *
 * @packageDocumentation
 */
import { ToolError, type TaskExecutionResult, type TaskRole } from '../../contracts/index.js';
import { DEFAULT_MODES, type ExecutionMode } from '../../execution/task.js';
import { getDataDir, getRuntimePath } from '../../paths.js';
import { sessionContinuation } from '../../sessions/continue-arguments.js';
import type { DelegationTask, FormattedTaskOutcome } from '../../sessions/task-record.js';
import { findRootOfSession } from '../../sessions/roots.js';
import { getSession, unavailableSessionState } from '../../sessions/session.js';
import { endNotesPath, isTaskFinished, readTask, wayOn } from '../../sessions/tasks.js';
import { canonicalPath } from '../../workspace/identity.js';
import { estimatedCost, formatExecutionResult, TIMEOUT_BOUND_LABELS } from '../result.js';

/** Clients observed to start a new agent turn when a background command exits (`DELEGATE-001a`). */
const BACKGROUND_WAKE_CLIENTS = /^claude-code/i;

/**
 * Validates `mode` and returns the effective execution mode of a call.
 * @param mode - Caller-supplied mode argument.
 * @param role - Role whose default applies without one.
 * @throws `ToolError` (`INPUT_LIMIT`) when `mode` is neither `'async'`, `'sync'`, nor `undefined`.
 */
export function resolveExecutionMode(mode: unknown, role: TaskRole): ExecutionMode {
  if (mode === undefined) return DEFAULT_MODES[role];
  if (mode === 'async' || mode === 'sync') return mode;
  throw new ToolError('INPUT_LIMIT', 'mode must be async or sync.');
}

/** The sentence of a tool's description that states the default mode of its role. */
export function describeMode(role: TaskRole): string {
  return DEFAULT_MODES[role] === 'sync' ? 'Mode sync (default) or async.' : 'Mode async (default) or sync.';
}

/**
 * The place in a root that a call asks for.
 * @throws `INPUT_LIMIT` for a synchronous call that names one: it has no task, so nothing could stop or count
 * it under a root.
 */
export function requestedPlace(
  mode: ExecutionMode,
  args: { root_handle?: string; parent_task?: string },
): { handle?: string; parentTask?: string } {
  const { root_handle: handle, parent_task: parentTask } = args;
  if (mode === 'sync' && (handle || parentTask)) {
    throw new ToolError('INPUT_LIMIT', 'root_handle and parent_task need mode: async.');
  }
  return { ...(handle ? { handle } : {}), ...(parentTask ? { parentTask } : {}) };
}

/**
 * Refuses a synchronous call in a session that belongs to a root: it has no task, so the root could neither
 * count nor stop it.
 * @param role - Role whose turn the call starts.
 * @param workspace - Workspace of the call; a task of another one is not named.
 * @throws `INPUT_LIMIT` that names the calls which go on in the session, `SESSION_INVALID` or, under a
 * cancelled root, `ABORTED` that names the ways out when a call of the role cannot go on in it in any mode,
 * and `PROTOCOL_ERROR` when only a damaged root could hold it.
 */
export function assertSessionTakesMode(mode: ExecutionMode, role: TaskRole, sessionHandle: string | undefined, workspace: string): void {
  const handle = sessionHandle?.trim();
  if (mode === 'async' || !handle) return;
  const root = findRootOfSession(handle);
  if (!root) return;
  // A session of a loop's reviewer is in the root too, but a message to that task goes to its worker.
  const entry = root.tasks.findLast(task => task.sessionHandle === handle);
  const stored = entry ? readTask(entry.taskHandle) : null;
  const task = stored && canonicalPath(stored.workspace) === canonicalPath(workspace) ? stored : null;
  const taskRole = task ? (task.role ?? 'delegate') : role;
  // Only delegate continues a session of delegate, and it continues no other.
  const tool = (taskRole === 'delegate') === (role === 'delegate') ? role : taskRole;
  const way = task ? wayOn(task) : undefined;
  const send = way && 'send' in way ? `, or call session with action "send", task_handle=${way.send} and a message` : '';
  if (root.state === 'cancelled') {
    throw new ToolError(
      'ABORTED',
      `The root of this session was cancelled, so it takes no further ${role} call. Call ${role} without session_handle. No turn started.`,
    );
  }
  const session = getSession(handle, { workspace });
  // A first turn that still runs has no thread of the CLI yet.
  const isRunning = task?.state === 'running';
  if (!isRunning && sessionContinuation(tool, session) === 'none') {
    // Said here: the refusal of the turn itself comes after the form that asks for consent to run agents.
    const state = unavailableSessionState(handle, workspace);
    const why = session ? 'never reached its CLI' : state ? `is ${state}` : 'is not available in this workspace';
    throw new ToolError(
      'SESSION_INVALID',
      `This session ${why} and takes no further ${role} call. Call ${role} without session_handle${send}. No turn started.`,
    );
  }
  // The session takes no second turn while this one runs.
  const when = isRunning ? `Once task ${task.taskHandle} has ended, call` : 'Call';
  throw new ToolError(
    'INPUT_LIMIT',
    `This session belongs to a root, which cannot count or stop a synchronous call. ${when} ${tool} with mode: async and this session_handle${send}. No turn started.`,
  );
}

/**
 * Formats a {@link TaskExecutionResult} into what a {@link DelegationTask} keeps of it: the text and
 * error flag, and the turn's usage with its estimated cost as numbers.
 */
export function formatTaskOutcome(outcome: TaskExecutionResult): FormattedTaskOutcome {
  const formatted = formatExecutionResult(outcome);
  const { usage } = outcome.result;
  const cost = estimatedCost(usage, outcome.listPrice);
  return {
    text: formatted.content.map(part => part.text).join('\n'),
    isError: Boolean(formatted.isError),
    ...(usage ? { usage } : {}),
    ...(cost ? { cost } : {}),
  };
}

/**
 * Builds the `coagent8 wait` command for a task handle using this server's runtime and data store.
 */
export function waitCommand(taskHandle: string): { argv: string[]; env: Record<string, string> } {
  return {
    argv: [process.execPath, getRuntimePath(), 'wait', '--data-dir', getDataDir(), '--notes-dir', endNotesPath(), taskHandle],
    // VS Code's Electron runs a script only with this set.
    env: process.versions.electron ? { ELECTRON_RUN_AS_NODE: '1' } : {},
  };
}

const ROLE_LABELS: Readonly<Record<TaskRole, string>> = Object.freeze({
  delegate: 'Delegation',
  review: 'Review',
  consult: 'Consult',
});

/** When an accepted message runs, as its sender is told. */
function messageTiming(role: TaskRole, steered: boolean): string {
  if (role === 'review') {
    return 'After the verdict of the running round the message starts a new round of this review, whose verdict is then that of the task; it changes no earlier verdict or finding.';
  }
  return steered
    ? `The ${role === 'delegate' ? 'worker' : 'agent'} gets the message with its next model request, or as the next turn if this one completes first.`
    : 'The message runs as the next turn after the current one completes.';
}

/**
 * Formats the immediate handle response returned when an asynchronous tool call starts or queues a
 * follow-up message on a running task.
 * @param task - Recorded task handle and metadata.
 * @param options - Role label, connected client name for wake-up guidance, start warnings and optional `send` delivery mode.
 */
export function formatTaskStarted(
  task: DelegationTask,
  options: { role: TaskRole; clientName?: string; warnings?: readonly string[]; delivery?: 'steered' | 'queued' | 'continued' },
) {
  const { argv, env } = waitCommand(task.taskHandle);
  const wakeup = BACKGROUND_WAKE_CLIENTS.test(options.clientName ?? '') ? 'background_wait' : 'none';
  const finished = isTaskFinished(task.state);
  const label = ROLE_LABELS[options.role];
  const warnings = options.warnings?.filter(Boolean) ?? [];
  const delivery = options.delivery;
  const editWarning =
    options.role === 'delegate'
      ? ' Do not edit this work tree while the worker runs.'
      : options.role === 'review'
        ? ' Do not edit this work tree while the review runs.'
        : '';
  const boundLine =
    task.timeoutMs !== undefined && task.timeoutBound
      ? `budget: ${task.timeoutMs} ms (${TIMEOUT_BOUND_LABELS[task.timeoutBound]})`
      : undefined;
  const accepted = delivery === 'steered' || delivery === 'queued';
  const heading = accepted
    ? finished
      ? `Message was accepted; ${label.toLowerCase()} already finished.`
      : delivery === 'steered'
        ? `Message added to the running turn of the ${label.toLowerCase()}.`
        : `Message queued for the running ${label.toLowerCase()}.`
    : `${label} ${finished ? 'already finished.' : 'started.'}`;
  const footer =
    accepted && !finished
      ? `${messageTiming(options.role, delivery === 'steered')} The same wait goes on; do not start another wait.${editWarning}`
      : finished
        ? 'Read the result with the session tool, action task.'
        : wakeup === 'background_wait'
          ? `Start wait_argv now as a background command: you are woken when it exits.${editWarning}`
          : `Run wait_argv now in the foreground and wait for its end: it prints the result. If your shell ends it early, the task goes on: run it again. If it cannot run or ends without the result, read the result with the session tool, action task.${editWarning}`;
  const lines = [
    heading,
    `task_handle: ${task.taskHandle}`,
    ...(delivery ? [`delivery: ${delivery}`] : []),
    ...(task.continues ? [`continues: ${task.continues}`] : []),
    ...(task.rootHandle ? [`root_handle: ${task.rootHandle}`] : []),
    `session_handle: ${task.sessionHandle}`,
    `state: ${task.state}`,
    ...(boundLine ? [boundLine] : []),
    `wakeup: ${wakeup}`,
    `wait_argv: ${JSON.stringify(argv)}`,
    ...(Object.keys(env).length ? [`wait_env: ${JSON.stringify(env)}`] : []),
    ...(warnings.length ? ['', ...warnings.map(warning => `Warning: ${warning}`)] : []),
    '',
    footer,
    ...(finished || accepted || !task.rootHandle
      ? []
      : [
          `For more tasks under the same limits pass root_handle; session with action cancel and root_handle stops them all.${options.role === 'delegate' ? ' A worker finishing does not accept the work: that stays yours.' : ''}`,
        ]),
  ];
  return {
    content: [{ type: 'text' as const, text: lines.join('\n') }],
    structuredContent: {
      schemaVersion: 1,
      taskHandle: task.taskHandle,
      ...(delivery ? { delivery } : {}),
      ...(task.continues ? { continues: task.continues } : {}),
      ...(task.rootHandle ? { rootHandle: task.rootHandle } : {}),
      ...(task.parentTask ? { parentTask: task.parentTask } : {}),
      sessionHandle: task.sessionHandle,
      state: task.state,
      ...(task.timeoutMs !== undefined ? { timeoutMs: task.timeoutMs } : {}),
      ...(task.timeoutBound ? { timeoutBound: task.timeoutBound } : {}),
      ...(warnings.length ? { warnings } : {}),
      wakeup,
      waitArgv: argv,
      waitEnv: env,
      // Some clients show the model only this object, not the text.
      next: footer,
    },
  };
}
