import type { ToolArguments, ToolProgress } from '../arguments.js';
import { EXECUTION_PARAMETERS } from '../schema.js';
import type { TaskOptions } from '../../execution/controller.js';
import { openCallScope, runTask, type CallScopeOptions } from '../../execution/task.js';
import { CANONICAL_TOOL_NAMES, HOST_TOOL_GUIDANCE, LEAVE_WORKSPACE_GUIDANCE } from '../constants.js';
import { formatExecutionResult } from '../result.js';
import { loadConfig, resolveExecutionLimits, resolveTurnTimeout } from '../../config.js';
import { startBackgroundTask, type TaskContinuation } from '../../execution/delegation.js';
import { afterFurtherTurn } from '../../execution/earlier-turns.js';
import { runSteerable, runWithMessages } from '../../execution/message-turns.js';
import { storedTaskTexts } from '../../sessions/tasks.js';
import { formatTaskOutcome, formatTaskStarted, resolveExecutionMode } from './async-task.js';

export function getCanonicalConsultToolDefinition() {
  return {
    name: CANONICAL_TOOL_NAMES.CONSULT,
    description: 'Second opinion on a question, design, bug or plan. Sync by default; see mode for async.',
    inputSchema: {
      type: 'object',
      properties: {
        proposal: { type: 'string', description: 'Self-contained question or plan; name files instead of pasting them. Bad: "thoughts?"' },
        task_type: {
          type: 'string',
          enum: ['architecture', 'debug', 'implementation'],
          description: 'Omit for plain question; else analysis kind.',
        },
        context_files: {
          type: 'array',
          items: { type: 'string' },
          description: 'Workspace paths the agent reads itself; only the paths are sent.',
        },
        // Accepted alias of context_files.
        file_paths: { type: 'array', items: { type: 'string' } },
        specific_questions: { type: 'string', description: 'Extra questions or criteria.' },
        request_id: { type: 'string' },
        ...EXECUTION_PARAMETERS,
      },
      required: ['proposal'],
    },
  };
}

/** Per-call options of a consult. */
export type ConsultOptions = Pick<TaskOptions, 'warnings' | 'askConsent' | 'onTurnStart' | 'beforeExtraTurn' | 'onSteerable'> &
  CallScopeOptions & {
    /** Connected MCP client name for wake-up capability detection in async mode. */
    clientName?: string;
    /** Set when the task continues an ended one (#477). */
    continuation?: TaskContinuation;
  };

/** What a consult asks, without the guidance that every consult gets. */
function consultRequest(args: ToolArguments) {
  const taskType = args.task_type;
  const rawFiles = Array.isArray(args.context_files) ? args.context_files : Array.isArray(args.file_paths) ? args.file_paths : [];
  const files = rawFiles.filter(f => typeof f === 'string' && f.trim().length > 0);

  // A task type is the caller's request for a specific kind of analysis. Without one the
  // question is passed on as asked: a default focus such as "trade-offs and technical
  // advice" made backends append engineering sections to plain questions (CONTEXT-001).
  const focus =
    taskType === 'architecture'
      ? { header: '[TASK: ARCHITECTURAL & CODE ANALYSIS]', questions: 'Architectural evaluation, dependency structure, and code design.' }
      : taskType === 'debug'
        ? {
            header: '[TASK: ROOT CAUSE ANALYSIS]',
            questions: 'Root cause diagnosis, stack trace analysis, and step-by-step fix recommendation.',
          }
        : taskType === 'implementation'
          ? {
              header: '[TASK: CODE IMPLEMENTATION]',
              questions: 'Implementation design, component architecture, and interface specifications.',
            }
          : null;
  const questions = args.specific_questions || focus?.questions;
  const header = focus?.header;
  const body = [
    focus ? 'PROPOSAL / SPECIFICATION:' : '',
    args.proposal,
    questions ? 'QUESTIONS / FOCUS:' : '',
    questions,
    files.length > 0 ? `\nTarget files:\n${files.join('\n')}` : '',
  ]
    .filter(Boolean)
    .join('\n');
  // Read from the text: the request of a new session for an ended consult has the header and files only there (#477).
  return { header, body, usesTools: Boolean(focus) || /^(?:\[TASK: .+\]|Target files:)$/m.test(body) };
}

/** Runs a consult turn and returns its unformatted outcome. */
export async function executeConsult(
  args: ToolArguments,
  workspaceCwd: string,
  abortSignal: AbortSignal | null = null,
  onProgress: ToolProgress = null,
  options: ConsultOptions = {},
) {
  const call = openCallScope(args.timeout_ms, abortSignal, options);
  call.assertLive('Request cancelled before consult execution.');

  const { header, body, usesTools } = consultRequest(args);
  const prompt = [
    header,
    // The answer is read in the caller's context and saved to a file by agy above about 4 KB.
    'Answer what is asked, conclusion first, concisely, without preamble or sections nobody asked for.',
    // A limit of the turn otherwise reads as the caller's wish (#130).
    'If something you need is out of reach, say so: the server sets what this turn can reach.',
    usesTools ? HOST_TOOL_GUIDANCE : LEAVE_WORKSPACE_GUIDANCE,
    body,
  ]
    .filter(Boolean)
    .join('\n');

  try {
    return await runTask('consult', {
      prompt,
      publicInput: args.proposal + (args.specific_questions ? '\n' + args.specific_questions : ''),
      args: { ...args, backend: args.backend },
      cwd: workspaceCwd,
      abortSignal,
      onProgress,
      options: {
        warnings: options.warnings,
        askConsent: options.askConsent,
        onTurnStart: options.onTurnStart,
        beforeExtraTurn: options.beforeExtraTurn,
        onSteerable: options.onSteerable,
        budget: call.budget,
        context: call.readContext,
        tracker: call.tracker,
        clock: options.clock,
        onTiming: options.onTiming,
        ...(options.continuation?.recordedSelection ? { recordedSelection: true } : {}),
      },
    });
  } finally {
    call.dispose();
  }
}

/**
 * Runs a consult turn synchronously or asynchronously depending on `args.mode` (default `'sync'`).
 * @remarks Callers validate `proposal` once at their boundary: the `consult` schema
 * requires a non-empty string, and `run` and the deprecated aliases check their own
 * request argument (AUD-P2-4).
 */
export async function handleConsult(
  toolName: string,
  args: ToolArguments,
  workspaceCwd: string,
  abortSignal: AbortSignal | null = null,
  onProgress: ToolProgress = null,
  options: ConsultOptions = {},
) {
  const mode = resolveExecutionMode(args.mode, 'sync');
  const config = loadConfig();
  const limits = resolveExecutionLimits(config);
  const resolvedTimeoutMs =
    args.timeout_ms !== undefined || !options.budget ? resolveTurnTimeout(mode, args.timeout_ms, limits) : undefined;
  if (mode === 'async') {
    const publicInput = args.proposal + (args.specific_questions ? '\n' + args.specific_questions : '');
    const { root, recordedSelection, startWarnings = [], ...continued } = options.continuation ?? {};
    const warnings = [...startWarnings];
    if (!options.continuation) {
      const { header, body } = consultRequest(args);
      const { refusal, ...texts } = storedTaskTexts(
        'consult',
        [header, body].filter(Boolean).join('\n'),
        workspaceCwd,
        args.session_handle?.trim(),
      );
      if (refusal) {
        // A message it takes while it runs is kept, and is then enough to go on in its session.
        warnings.push(
          `The question is not kept with this task: ${refusal} Once it has ended, session action "send" cannot continue it, unless it got a message while it ran.`,
        );
      }
      continued.taskMetadata = {
        ...texts,
        ...(args.output_price_below !== undefined ? { outputPriceBelow: args.output_price_below } : {}),
      };
    }
    const started = await startBackgroundTask({
      ...continued,
      role: 'consult',
      publicInput,
      args,
      cwd: workspaceCwd,
      scope: [],
      fingerprintInput: {
        proposal: args.proposal,
        task_type: args.task_type,
        context_files: args.context_files,
        file_paths: args.file_paths,
        specific_questions: args.specific_questions,
      },
      requestId: typeof args.request_id === 'string' && args.request_id ? args.request_id : undefined,
      requestSignal: abortSignal,
      callerBudget: options.budget,
      root: { ...root, limits: config.rootLimits },
      limits,
      format: formatTaskOutcome,
      options: {
        requireEnvelope: false,
        askConsent: options.askConsent,
        warnings: options.warnings,
        clock: options.clock,
        recordedSelection,
      },
      run: env => {
        const turn = (turnArgs: ToolArguments, turnOptions: ConsultOptions) =>
          runSteerable(env.messages, steerable =>
            executeConsult(turnArgs, workspaceCwd, env.signal, null, {
              warnings: options.warnings,
              clock: options.clock,
              onTiming: options.onTiming,
              continuation: options.continuation,
              ...turnOptions,
              ...steerable,
            }),
          );
        // A message is a question of its own in the same session: what the first one asked is not asked again.
        const { task_type: _type, context_files: _files, file_paths: _paths, specific_questions: _questions, ...laterArgs } = args;
        return runWithMessages({
          messages: env.messages,
          bounds: { budget: env.budget, signal: env.signal, clock: options.clock, beforeRound: env.beforeRound },
          first: () =>
            turn(args, {
              askConsent: options.askConsent,
              budget: env.budget,
              context: env.context,
              onTurnStart: env.onTurnStart,
              beforeExtraTurn: env.beforeRound,
            }),
          turn: (texts, round, last) =>
            turn({ ...laterArgs, proposal: texts.join('\n\n'), session_handle: last.sessionHandle ?? undefined }, round),
          join: afterFurtherTurn,
          onDelivered: env.onMessagesDelivered,
        });
      },
    });
    if ('outcome' in started) return formatExecutionResult(started.outcome);
    return formatTaskStarted(started.task, {
      role: 'consult',
      clientName: options.clientName,
      warnings,
      ...(options.continuation ? { delivery: 'continued' as const } : {}),
    });
  }
  const syncArgs = resolvedTimeoutMs !== undefined ? { ...args, timeout_ms: resolvedTimeoutMs } : args;
  return formatExecutionResult(await executeConsult(syncArgs, workspaceCwd, abortSignal, onProgress, options));
}
