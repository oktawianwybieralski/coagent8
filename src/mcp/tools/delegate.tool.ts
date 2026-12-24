/**
 * The `delegate` tool (`DELEGATE-001w`): another backend makes a change in the workspace, and
 * the result reports what the server observed changing, separate from the worker's report.
 *
 * @packageDocumentation
 */
import type { ToolArguments, ToolProgress } from '../arguments.js';
import { EXECUTION_PARAMETERS } from '../schema.js';
import { CANONICAL_TOOL_NAMES } from '../constants.js';
import { formatExecutionResult } from '../result.js';
import { executeDelegation, startDelegation, type DelegationStart, type Supervise } from '../../execution/delegation.js';
import { approveChecks, parseCheckCommand, type CheckApprovalPrompt } from '../../execution/checks.js';
import { reviewOnAnotherBackend, superviseChange } from '../../execution/loop.js';
import { getCallerProvider, resolveBackend } from '../../execution/routing.js';
import { loadConfig, resolveExecutionLimits, resolveTurnTimeout } from '../../config.js';
import { executeReview } from './review.tool.js';
import { formatTaskOutcome, formatTaskStarted, resolveExecutionMode, waitCommand } from './async-task.js';
import { findRootOfSession } from '../../sessions/roots.js';
import { assertTaskTextFits, findLatestFinishedDelegateTask, taskMessageRefusal } from '../../sessions/tasks.js';
import type { ExecutionRequest, TaskOptions } from '../../execution/controller.js';
import { stripAnsi } from '../../execution/cli-output.js';
import type { TaskExecutionResult } from '../../contracts/execution.js';
import { normalizeScopeEntry } from '../../workspace/changes.js';
import { ToolError } from '../../contracts/error.js';

/** Arguments of `delegate`; its `scope` is a path list, unlike the review range of `review`. */
export type DelegateArguments = Omit<ToolArguments, 'scope'> & {
  task?: string;
  scope?: string[];
  checks?: string[];
  loop?: boolean;
  mode?: 'async' | 'sync';
  request_id?: string;
  root_handle?: string;
  parent_task?: string;
};

/** The refusal of the removed delegated coordinator, naming what replaces it (#212). */
export const COORDINATE_REMOVED =
  'coordinate was removed: start the workers yourself with delegate and root_handle, follow them with session, and stop one with cancel.';

/** Scope entries and checks accepted at most. */
const MAX_LIST_ENTRIES = 50;

export function getCanonicalDelegateToolDefinition() {
  return {
    name: CANONICAL_TOOL_NAMES.DELEGATE,
    description:
      'Another agent edits code here, no commits; returns task_handle (mode async default) or waits (sync), plus files seen changing. Review it.',
    inputSchema: {
      type: 'object',
      properties: {
        // An empty task is refused by the handler; `minLength` would cost bytes on every Codex request.
        task: { type: 'string', description: 'Change and acceptance; name files, do not paste.' },
        scope: { type: 'array', items: { type: 'string' }, description: 'Paths it may edit.' },
        checks: { type: 'array', items: { type: 'string' }, description: 'Commands.' },
        loop: { type: 'boolean', description: 'Server checks, review.' },
        request_id: { type: 'string' },
        root_handle: { type: 'string' },
        parent_task: { type: 'string' },
        ...EXECUTION_PARAMETERS,
        // Said in full on consult; the budget of the tool definitions counts every copy.
        backend: { ...EXECUTION_PARAMETERS.backend, description: 'As in consult.' },
        reasoning_effort: { ...EXECUTION_PARAMETERS.reasoning_effort, description: 'As in consult.' },
        output_price_below: { ...EXECUTION_PARAMETERS.output_price_below, description: 'As in consult.' },
        mode: { ...EXECUTION_PARAMETERS.mode, description: 'async (default) or sync; see consult.' },
        timeout_ms: { ...EXECUTION_PARAMETERS.timeout_ms, description: 'As in consult.' },
      },
      required: ['task'],
    },
  };
}

function list(values: unknown, name: string): string[] {
  const entries = Array.isArray(values) ? values.filter((v): v is string => typeof v === 'string' && v.trim().length > 0) : [];
  if (entries.length > MAX_LIST_ENTRIES) throw new ToolError('INPUT_LIMIT', `Too many ${name} entries (at most ${MAX_LIST_ENTRIES}).`);
  return entries.map(v => v.trim());
}

/**
 * Builds the worker's prompt: the task, its scope and checks, and the rules of a delegated change.
 * @param task - Task description and acceptance criteria.
 * @param scope - Workspace-relative paths the worker may edit; empty allows the whole workspace.
 * @param checks - Commands the worker should run before reporting.
 * @param loop - Whether the server runs checks and an independent review after the worker finishes.
 * @param resultSection - When true, requests a trailing fixed `RESULT` section (#288).
 */
export function delegatePrompt(
  task: string,
  scope: readonly string[],
  checks: readonly string[],
  loop = false,
  resultSection = false,
): string {
  return [
    '[TASK: DELEGATED CODE CHANGE]',
    'Another agent delegates this change to you. Make it by editing files in this workspace, then report.',
    `Change only: ${scope.length ? scope.join(', ') : 'files in this workspace'}.`,
    ...(scope.length
      ? [
          'Other agents may be changing other paths of this work tree right now: leave them alone, also when a check fails there, and report it.',
        ]
      : []),
    'Do not commit, push, reset, stash, check out or switch branches, and do not change Git configuration or files outside the workspace; leave your changes in the working tree.',
    ...(loop ? ['The server runs the checks below and an independent review after you finish, and returns failures to you.'] : []),
    checks.length
      ? 'Run the checks below and fix failures your change causes.'
      : "Run the project's relevant tests or checks if there are any, and fix failures your change causes.",
    // Turns run without a sandbox (#211), but a backend or the system can still refuse an action.
    'A command that fails for another reason is no denial: try another way to make the change.',
    'If a command is denied or cannot start, do not work around the restriction: report that check as NOT_RUN; the calling agent runs it.',
    ...(resultSection
      ? [
          'End your answer with this exact section after any other text:',
          'RESULT',
          'Changed: <path> - <why>   (one line per file, or "Changed: none")',
          'Check: <command>: PASS | FAIL | NOT_RUN   (one line per check, or "Check: none")',
          'Undone: <what is left undone, or none>',
        ]
      : ['End with a short report: the files you changed and why, each check with PASS, FAIL or NOT_RUN, and anything left undone.']),
    'TASK:',
    task,
    checks.length ? 'CHECKS:' : '',
    ...checks.map(check => `- ${check}`),
  ]
    .filter(Boolean)
    .join('\n');
}

const RESULT_SECTION_LINE = /^(?:Changed|Check|Undone):/;
const REQUIRED_RESULT_FIELDS = ['Changed', 'Check', 'Undone'] as const;
const MISSING_RESULT_SECTION_WARNING = "The worker's answer has no RESULT section.";

function trimBlankEdgeRange(cleanLines: readonly string[], start: number, end: number): [number, number] {
  let lo = start;
  while (lo < end && cleanLines[lo].trim() === '') lo++;
  let hi = end;
  while (hi > lo && cleanLines[hi - 1].trim() === '') hi--;
  return [lo, hi];
}

function joinOr(items: readonly string[]): string {
  if (items.length <= 1) return items[0] ?? '';
  return `${items.slice(0, -1).join(', ')} or ${items[items.length - 1]}`;
}

/** Finds the last exact `RESULT` line outside CommonMark fenced code blocks (backtick or tilde fences). */
function findLastUnfencedResultIndex(cleanLines: readonly string[]): number {
  let resultIndex = -1;
  let fenceChar = '';
  let fenceLen = 0;

  for (let i = 0; i < cleanLines.length; i++) {
    const line = cleanLines[i];
    if (!fenceChar) {
      const open = line.match(/^[ ]{0,3}(`{3,}|~{3,})(.*)$/);
      if (open && (open[1][0] === '~' || !open[2].includes('`'))) {
        fenceChar = open[1][0];
        fenceLen = open[1].length;
        continue;
      }
      if (line === 'RESULT') resultIndex = i;
    } else {
      const close = line.match(/^[ ]{0,3}(`{3,}|~{3,})[ ]*$/);
      if (close && close[1][0] === fenceChar && close[1].length >= fenceLen) {
        fenceChar = '';
        fenceLen = 0;
      }
    }
  }
  return resultIndex;
}

function hasFieldValue(line: string, field: (typeof REQUIRED_RESULT_FIELDS)[number]): boolean {
  return line.startsWith(`${field}:`) && line.slice(field.length + 1).trim().length > 0;
}

/**
 * Extracts a complete trailing `RESULT` section (containing non-empty `Changed:`, `Check:`, and
 * `Undone:` lines after the last unfenced `RESULT` header line) from worker output so it can be
 * presented as the final block before the footer (#288). Detection strips ANSI sequences while
 * keeping the remaining `output` text as it was. Missing or incomplete sections leave `output`
 * unchanged and return a warning describing what is missing.
 * @param output - Raw worker answer text.
 * @returns Remaining worker prose, extracted `resultSection` when complete, and any `warning`.
 */
export function extractResultSection(output: string): { output: string; resultSection?: string; warning?: string } {
  const rawLines = output.split(/\r?\n/);
  const cleanLines = rawLines.map(stripAnsi);
  const resultIndex = findLastUnfencedResultIndex(cleanLines);
  if (resultIndex < 0) return { output, warning: MISSING_RESULT_SECTION_WARNING };

  // Collect contiguous section lines (`Changed:`, `Check:`, `Undone:`, allowing blank lines between them).
  let sectionEnd = resultIndex + 1;
  for (let i = resultIndex + 1; i < cleanLines.length; i++) {
    const line = cleanLines[i];
    if (RESULT_SECTION_LINE.test(line)) {
      sectionEnd = i + 1;
    } else if (line.trim() !== '') {
      break;
    }
  }

  const [secLo, secHi] = trimBlankEdgeRange(cleanLines, resultIndex + 1, sectionEnd);
  const sectionBody = cleanLines.slice(secLo, secHi);
  const missingFields = REQUIRED_RESULT_FIELDS.filter(field => !sectionBody.some(line => hasFieldValue(line, field)));
  if (missingFields.length > 0) {
    return {
      output,
      warning: `The worker's RESULT section is incomplete: missing ${joinOr(missingFields)}.`,
    };
  }

  const [beforeLo, beforeHi] = trimBlankEdgeRange(cleanLines, 0, resultIndex);
  const [afterLo, afterHi] = trimBlankEdgeRange(cleanLines, sectionEnd, rawLines.length);
  const before = rawLines.slice(beforeLo, beforeHi);
  const after = rawLines.slice(afterLo, afterHi);
  const prose = before.length && after.length ? [...before, '', ...after] : before.length ? before : after;
  return {
    output: prose.join('\n'),
    resultSection: ['RESULT', ...sectionBody].join('\n'),
  };
}

function withResultSection(outcome: TaskExecutionResult, enabled: boolean): TaskExecutionResult {
  if (!enabled) return outcome;
  const hasOutput = stripAnsi(outcome.result.output).trim().length > 0;
  if (!hasOutput && (outcome.result.error || outcome.isError)) return outcome;

  const { output, resultSection, warning } = extractResultSection(outcome.result.output);
  const warnings = warning ? [...outcome.warnings, warning] : outcome.warnings;
  if (output === outcome.result.output && resultSection === outcome.resultSection && warnings === outcome.warnings) {
    return outcome;
  }
  return {
    ...outcome,
    ...(output === outcome.result.output ? {} : { result: { ...outcome.result, output } }),
    ...(resultSection !== undefined ? { resultSection } : {}),
    ...(warnings === outcome.warnings ? {} : { warnings }),
  };
}

/**
 * Builds the task description passed to the loop's independent reviewer, combining the original task
 * and every follow-up message sent since (#330). Without a stored original task, the messages alone
 * describe the change.
 */
export function formatLoopReviewTask(originalTask: string | undefined, messages: readonly string[]): string {
  if (!messages.length) return originalTask ?? '';
  if (!originalTask && messages.length === 1) return messages[0];
  const heading = originalTask ? `${originalTask}\n\nFollow-up messages sent since:` : 'Messages sent to the worker, oldest first:';
  return [heading, ...messages.map((msg, i) => `${i + 1}. ${msg}`)].join('\n');
}

/** The loop of one delegation: the review runs on another backend, in one session across rounds. */
function loopSupervisor(
  reviewTask: (acceptedMessages: readonly string[]) => string,
  checks: readonly string[],
  workspaceCwd: string,
  clock: TaskOptions['clock'],
): Supervise {
  let reviewSession: string | undefined;
  let reviewBackend: string | undefined;
  return (first, turn) =>
    superviseChange(first, {
      checks,
      cwd: workspaceCwd,
      signal: turn.signal,
      remainingMs: () => turn.budget?.remainingExecutionMs() ?? Number.POSITIVE_INFINITY,
      runMessages: turn.runMessages,
      fix: turn.fix,
      review: async () => {
        const task = reviewTask(turn.messages());
        // The backend and its session stay across rounds, so a later round compares with the earlier one.
        const reviewed = await reviewOnAnotherBackend(
          first.provider,
          async excluded =>
            reviewBackend && !excluded.has(reviewBackend)
              ? reviewBackend
              : (
                  await resolveBackend('auto', {
                    context: turn.context,
                    eligible: async id =>
                      excluded.has(id)
                        ? new ToolError('CLI_NOT_FOUND', `${id} wrote this change, runs this client or could not review it.`)
                        : undefined,
                  })
                ).id,
          backend =>
            turn.inRound(round =>
              executeReview(
                {
                  backend,
                  scope: 'uncommitted',
                  instructions: `A change delegated with this task: ${task}`,
                  ...(backend === reviewBackend && reviewSession ? { session_handle: reviewSession } : {}),
                },
                workspaceCwd,
                turn.signal,
                null,
                { ...round, clock },
              ),
            ),
          getCallerProvider(),
        );
        reviewBackend = reviewed.provider ?? reviewBackend;
        reviewSession = reviewed.result.error?.code === 'SESSION_INVALID' ? undefined : (reviewed.sessionHandle ?? reviewSession);
        return reviewed;
      },
    });
}

/**
 * What only a looped delegation adds: the approval of its checks and the supervision of its rounds.
 * @throws `INPUT_LIMIT` for a check that cannot run: refused now, not after the worker's turn.
 */
function loopParts(
  reviewTask: (acceptedMessages: readonly string[]) => string,
  checks: readonly string[],
  workspaceCwd: string,
  options: DelegateHandlerOptions,
): { approve: (signal: AbortSignal | null) => Promise<void>; supervise: Supervise } {
  checks.forEach(parseCheckCommand);
  return {
    approve: async signal => {
      await approveChecks(checks, loadConfig().allowedChecks ?? [], options.askChecks, signal);
    },
    supervise: loopSupervisor(reviewTask, checks, workspaceCwd, options.clock),
  };
}

export { waitCommand };

/** Caller-supplied execution options shared by `delegate` and `session` action `send` (#330). */
export type DelegateHandlerOptions = Pick<TaskOptions, 'askConsent' | 'budget' | 'context' | 'clock' | 'warnings'> & {
  clientName?: string;
  askChecks?: CheckApprovalPrompt;
};

/** Input for starting an asynchronous `delegate` turn, shared by `handleDelegate` and `session` action `send`. */
export interface AsyncDelegateRequest {
  prompt: string;
  publicInput: string;
  /** Returns the current task summary passed to the loop reviewer, including messages accepted while running (#330). */
  reviewTask: (acceptedMessages: readonly string[]) => string;
  scope: readonly string[];
  checks: readonly string[];
  loop: boolean;
  request: ExecutionRequest;
  workspaceCwd: string;
  abortSignal?: AbortSignal | null;
  requestId?: string;
  customFingerprint?: string;
  /** See {@link DelegationStart.root}. */
  root?: Omit<NonNullable<DelegationStart['root']>, 'limits'>;
  taskMetadata?: DelegationStart['taskMetadata'];
  beforeLaunch?: DelegationStart['beforeLaunch'];
  rollbackLaunch?: DelegationStart['rollbackLaunch'];
  /** The model and effort are the ones an earlier task ran with (#330). */
  recordedSelection?: boolean;
  /** Reported when `session` action `send` starts the task (#330). */
  delivery?: 'continued';
  startWarnings?: readonly string[];
  options?: DelegateHandlerOptions;
}

/**
 * Starts an asynchronous `delegate` task with shared loop supervision, check parsing/approval,
 * exclusive work-tree locking and `RESULT` section formatting. Used by both `handleDelegate` and
 * `session` action `send` so continued looped tasks stay supervised (#330).
 */
export async function startAsyncDelegate(input: AsyncDelegateRequest) {
  const options = input.options ?? {};
  const config = loadConfig();
  const limits = resolveExecutionLimits(config);
  const { loop, checks, scope, workspaceCwd } = input;
  const looped = loop ? loopParts(input.reviewTask, checks, workspaceCwd, options) : undefined;
  const resultSection = config.delegate?.resultSection === true;
  const started = await startDelegation({
    prompt: input.prompt,
    publicInput: input.publicInput,
    ...looped,
    exclusive: loop,
    messagePrompt: messages => delegatePrompt(messages.join('\n\n'), scope, checks, loop, resultSection),
    root: {
      ...(input.root?.handle ? { handle: input.root.handle } : {}),
      ...(input.root?.parentTask ? { parentTask: input.root.parentTask } : {}),
      ...(input.root?.continuesTask ? { continuesTask: input.root.continuesTask } : {}),
      ...(input.root?.freshSession ? { freshSession: true } : {}),
      limits: config.rootLimits,
    },
    limits,
    args: input.request,
    cwd: workspaceCwd,
    scope,
    checks,
    ...(input.customFingerprint ? { customFingerprint: input.customFingerprint } : {}),
    requestId: input.requestId,
    requestSignal: input.abortSignal ?? null,
    callerBudget: options.budget,
    ...(input.taskMetadata ? { taskMetadata: input.taskMetadata } : {}),
    ...(input.beforeLaunch ? { beforeLaunch: input.beforeLaunch } : {}),
    ...(input.rollbackLaunch ? { rollbackLaunch: input.rollbackLaunch } : {}),
    format: outcome => formatTaskOutcome(withResultSection(outcome, resultSection)),
    options: {
      requireEnvelope: false,
      askConsent: options.askConsent,
      warnings: options.warnings,
      clock: options.clock,
      ...(input.recordedSelection ? { recordedSelection: true } : {}),
    },
  });
  if ('outcome' in started) return formatExecutionResult(withResultSection(started.outcome, resultSection));
  return formatTaskStarted(started.task, {
    role: 'delegate',
    clientName: options.clientName,
    warnings: input.startWarnings,
    ...(input.delivery ? { delivery: input.delivery } : {}),
  });
}

/**
 * Runs a delegated change.
 * @throws `INPUT_LIMIT` for a scope entry that is absolute or leaves the workspace, or too many entries.
 */
export async function handleDelegate(
  args: DelegateArguments,
  workspaceCwd: string,
  abortSignal: AbortSignal | null = null,
  onProgress: ToolProgress = null,
  options: DelegateHandlerOptions = {},
) {
  if ((args as { coordinate?: unknown }).coordinate !== undefined) throw new ToolError('INPUT_LIMIT', COORDINATE_REMOVED);
  const task = typeof args.task === 'string' ? args.task.trim() : '';
  if (!task) throw new ToolError('INPUT_LIMIT', 'task is required.');
  const scope = list(args.scope, 'scope').map(entry => {
    const normalized = normalizeScopeEntry(entry);
    if (normalized === null)
      throw new ToolError('INPUT_LIMIT', `Scope entry '${entry.slice(0, 120)}' is absolute or leaves the workspace.`);
    return normalized;
  });
  const checks = list(args.checks, 'checks');
  const wholeWorkspace = scope.includes('');
  const effectiveScope = wholeWorkspace ? [] : scope;
  // History keeps what was asked: the task, its scope and its checks.
  const publicInput = [
    task,
    effectiveScope.length ? `Scope: ${effectiveScope.join(', ')}` : '',
    checks.length ? `Checks: ${checks.join('; ')}` : '',
  ]
    .filter(Boolean)
    .join('\n');
  const {
    scope: _scope,
    checks: _checks,
    task: _task,
    loop: loopArgument,
    mode,
    request_id: requestId,
    root_handle: rootHandle,
    parent_task: parentTask,
    ...request
  } = args;
  const effectiveMode = resolveExecutionMode(mode, 'async');
  const config = loadConfig();
  const limits = resolveExecutionLimits(config);
  const resolvedTimeoutMs =
    request.timeout_ms !== undefined || !options.budget ? resolveTurnTimeout(effectiveMode, request.timeout_ms, limits) : undefined;
  const loop = loopArgument === true;
  const resultSection = config.delegate?.resultSection === true;
  const prompt = delegatePrompt(task, effectiveScope, checks, loop, resultSection);
  if (effectiveMode === 'async') {
    const continuingSession =
      typeof request.session_handle === 'string' && request.session_handle.trim() ? request.session_handle.trim() : undefined;
    let storedOriginalTask: string | undefined;
    let storedMessages: readonly string[] | undefined;
    let reviewTask: (acceptedMessages: readonly string[]) => string = accepted => formatLoopReviewTask(task, accepted);
    const startWarnings: string[] = [];
    if (continuingSession) {
      // Carry forward the original task and messages from the session's latest finished delegate
      // record instead of mistaking a short follow-up for the original task (#330). Never refuse
      // the delegate call when no earlier text exists or the combined chain exceeds stored bounds.
      const earlier = findLatestFinishedDelegateTask(continuingSession, workspaceCwd);
      const earlierMessages = Array.isArray(earlier?.messages) ? earlier.messages : [];
      const refusal = taskMessageRefusal(earlier?.originalTask, earlierMessages, task);
      if (!refusal) {
        storedOriginalTask = earlier?.originalTask;
        storedMessages = [...earlierMessages, task];
        const baseOriginal = storedOriginalTask;
        const baseMessages = storedMessages;
        reviewTask = accepted => formatLoopReviewTask(baseOriginal, [...baseMessages, ...accepted]);
      } else {
        startWarnings.push(
          `The task text of this session is not kept with this task: ${refusal} ${loop ? 'The loop reviewer sees only this task text, and session' : 'Session'} action "send" cannot start a new session for it.`,
        );
      }
    } else {
      assertTaskTextFits(task);
      storedOriginalTask = task;
    }
    const outputPriceBelow =
      typeof request.output_price_below === 'number' && Number.isFinite(request.output_price_below)
        ? request.output_price_below
        : undefined;
    return startAsyncDelegate({
      prompt,
      publicInput,
      reviewTask,
      scope: effectiveScope,
      checks,
      loop,
      request,
      workspaceCwd,
      abortSignal,
      requestId: typeof requestId === 'string' && requestId ? requestId : undefined,
      root: {
        ...(rootHandle ? { handle: rootHandle } : {}),
        ...(parentTask ? { parentTask } : {}),
      },
      taskMetadata: {
        loop,
        ...(storedOriginalTask !== undefined ? { originalTask: storedOriginalTask } : {}),
        ...(storedMessages?.length ? { messages: storedMessages } : {}),
        ...(outputPriceBelow !== undefined ? { outputPriceBelow } : {}),
      },
      startWarnings,
      options,
    });
  }
  const looped = loop ? loopParts(() => task, checks, workspaceCwd, options) : undefined;
  // A synchronous call has no task, so nothing could stop or count it under a root.
  if (rootHandle || parentTask) throw new ToolError('INPUT_LIMIT', 'root_handle and parent_task need mode async.');
  if (typeof request.session_handle === 'string' && findRootOfSession(request.session_handle)) {
    throw new ToolError('INPUT_LIMIT', 'This session belongs to a root; continue it with mode async.');
  }
  const { askChecks: _askChecks, clientName: _clientName, ...taskOptions } = options;
  const syncRequest = resolvedTimeoutMs !== undefined ? { ...request, timeout_ms: resolvedTimeoutMs } : request;
  const outcome = await executeDelegation(prompt, publicInput, syncRequest, workspaceCwd, effectiveScope, abortSignal, onProgress, {
    requireEnvelope: false,
    ...taskOptions,
    supervise: looped?.supervise,
    exclusive: loop,
    approveStart: looped?.approve,
  });
  return formatExecutionResult(withResultSection(outcome, resultSection));
}
