/**
 * Shared MCP presentation and mode validation for asynchronous execution tools (`delegate`, `review`, `consult`).
 *
 * @packageDocumentation
 */
import { ToolError, type TaskExecutionResult, type TaskRole } from '../../contracts/index.js';
import { getDataDir, getRuntimePath } from '../../paths.js';
import type { DelegationTask } from '../../sessions/task-record.js';
import { endNotesPath, isTaskFinished } from '../../sessions/tasks.js';
import { formatExecutionResult, TIMEOUT_BOUND_LABELS } from '../result.js';

/** Clients observed to start a new agent turn when a background command exits (`DELEGATE-001a`). */
const BACKGROUND_WAKE_CLIENTS = /^claude-code/i;

/**
 * Validates `mode` and returns the effective execution mode for a tool.
 * @param mode - Caller-supplied mode argument.
 * @param defaultMode - Tool's default mode (`'async'` for `delegate`, `'sync'` for `review` and `consult`).
 * @throws `ToolError` (`INPUT_LIMIT`) when `mode` is neither `'async'`, `'sync'`, nor `undefined`.
 */
export function resolveExecutionMode(mode: unknown, defaultMode: 'async' | 'sync'): 'async' | 'sync' {
  if (mode === undefined) return defaultMode;
  if (mode === 'async' || mode === 'sync') return mode;
  throw new ToolError('INPUT_LIMIT', 'mode must be async or sync.');
}

/**
 * Formats a {@link TaskExecutionResult} into the text/error pair persisted on a {@link DelegationTask}.
 */
export function formatTaskOutcome(outcome: TaskExecutionResult): { text: string; isError: boolean } {
  const formatted = formatExecutionResult(outcome);
  return { text: formatted.content.map(part => part.text).join('\n'), isError: Boolean(formatted.isError) };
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

/**
 * Formats the immediate handle response returned when an asynchronous tool call starts or queues a
 * follow-up message on a running delegation.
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
      ? 'Message was accepted; delegation already finished.'
      : delivery === 'steered'
        ? 'Message added to the running turn of the delegation.'
        : 'Message queued for the running delegation.'
    : `${label} ${finished ? 'already finished.' : 'started.'}`;
  const footer =
    accepted && !finished
      ? `${delivery === 'steered' ? 'The worker gets the message with its next model request, or as the next turn if this one completes first.' : 'The message runs as the next turn after the current one completes.'} The same wait goes on; do not start another wait.${editWarning}`
      : finished
        ? 'Read the result with the session tool, action task.'
        : wakeup === 'background_wait'
          ? `Start wait_argv now as a background command: you are woken when it exits.${editWarning}`
          : `Read the result later with the session tool, action task, or run wait_argv.${editWarning}`;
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
    ...(finished || accepted || !task.rootHandle || options.role !== 'delegate'
      ? []
      : [
          'For more workers under the same limits pass root_handle; cancel with root_handle stops them all. A worker finishing does not accept the work: that stays yours.',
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
    },
  };
}
