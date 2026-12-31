import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import {
  abortOutcome,
  EVENT_LINE_LIMIT_HINT,
  MAX_EVENT_LINE_BYTES,
  runCommand,
  type StdinChannel,
  type StdinSession,
} from '../../execution/process.js';
import { trackLaunch, type Launch } from '../launch.js';
import { redactDiagnostic } from '../../security/redaction.js';
import { isValidModelIdentifier } from '../../models/identifier.js';
import { CLAUDE_CONTEXT7_PREFIX, createClaudeStreamCollector } from './collector.js';
import { createClaudeSteering } from './steering.js';
import { parseClaudeUsage } from './usage.js';
import {
  DEFAULT_PROBE_TIMEOUT_MS,
  type AdapterProbeResult,
  type BackendReadContext,
  type CatalogModel,
  type ExecutionOptions,
  type ModelCatalog,
  type TerminalExecutionResult,
  type CliAdapter,
} from '../types.js';
import {
  DEFAULT_EXECUTION_TIMEOUT_MS,
  MAX_EXECUTION_TIMEOUT_MS,
  ToolError,
  type ExecutionError,
  type ExecutionProfile,
} from '../../contracts/index.js';
import { MIN_CLAUDE_VERSION, supportsClaudeVersion } from './version.js';
import { turnEnvironment, writeTurnArtifact } from '../../execution/nested-turn.js';
import { configuredBackendCommand } from '../executable.js';
import { probeVersion } from '../probe.js';
import { CONTEXT7, CONTEXT7_START_TIMEOUT_MS, hasContext7Key, withContext7Note } from '../context7.js';
export const id = 'claude',
  name = 'Claude Code CLI';
/**
 * Built-in tools of every turn (#211, owner decision 2026-11-21): files, commands and the web.
 * `--restricted` removes every other built-in tool; none is limited to the workspace.
 */
export const CLAUDE_TOOLS = Object.freeze(['Read', 'Glob', 'Grep', 'Edit', 'Write', 'Bash', 'WebFetch', 'WebSearch']);
/**
 * Settings of a turn: hooks off, and an allow rule for each tool, so `dontAsk` denies none of them.
 * @param tools - The tools of the turn.
 */
export function claudeTurnSettings(tools: readonly string[] = CLAUDE_TOOLS): string {
  return JSON.stringify({ disableAllHooks: true, permissions: { allow: [...tools] } });
}
/** Context7's tools as Claude Code names them, in `system/init` and in allow rules. */
export const CLAUDE_CONTEXT7_TOOLS = Object.freeze(CONTEXT7.tools.map(tool => `${CLAUDE_CONTEXT7_PREFIX}${tool}`));
/**
 * The `--mcp-config` of a turn with Context7. Claude Code replaces `${NAME}` in a header with the
 * environment variable (documentation "Environment variable expansion"; run on 2.1.358, 2026-12-31), so the
 * value is not in the arguments. An unset variable would be sent as that text, so the header is then left out.
 */
function claudeContext7Config(): string {
  const headers = hasContext7Key() ? { headers: { Authorization: `Bearer \${${CONTEXT7.keyVariable}}` } } : {};
  return JSON.stringify({ mcpServers: { [CONTEXT7.server]: { type: 'http', url: CONTEXT7.url, ...headers } } });
}
/**
 * Bounds the wait for Context7 (Claude Code environment variables; run on 2.1.358, 2026-12-31).
 * `MCP_TIMEOUT` ends the connection attempt and `CLAUDE_CODE_MCP_STARTUP_WAIT_MS` the wait before the
 * first turn; with either alone `system/init` said `pending` for a server that never answered. Without the discovery cache a
 * server is reported by its connection, not by an earlier tool list.
 */
const CLAUDE_CONTEXT7_ENV = Object.freeze({
  MCP_TIMEOUT: String(CONTEXT7_START_TIMEOUT_MS),
  CLAUDE_CODE_MCP_STARTUP_WAIT_MS: String(CONTEXT7_START_TIMEOUT_MS),
  MCP_DISCOVERY_CACHE: '0',
});
export const VALID_REASONING_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];
const SESSION_ID_PATTERN = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const claudeCommand = () => configuredBackendCommand('claude');
/**
 * Appended to every turn's system prompt so Claude runs commands and servers synchronously
 * instead of detaching processes or ending a turn just to wait (#245).
 */
export const CLAUDE_TURN_SYSTEM_PROMPT =
  'Do not leave commands, servers or watchers running when you answer, and do not detach processes (no &, nohup or start). Run a server only inside one command that also runs its checks and stops it, and never end a turn only to wait for something.';
/** Claude Code's effort variable, which takes precedence over its `--effort` option. */
export const CLAUDE_EFFORT_ENV = 'CLAUDE_CODE_EFFORT_LEVEL';
/** Default foreground Bash timeout (10 min) when background tasks are disabled (#245). */
export const CLAUDE_BASH_DEFAULT_TIMEOUT_MS = 600_000;

/**
 * Builds the environment for one Claude Code turn (#245): disables background tasks so
 * shell commands stay in the foreground, and raises the Bash timeouts so long builds and
 * test suites can finish within the turn's remaining time (bounded, at least the default).
 */
export function claudeTurnEnvironment(timeoutMs?: number, base?: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const remaining =
    timeoutMs !== undefined && Number.isFinite(timeoutMs) && timeoutMs > 0 ? Math.trunc(timeoutMs) : DEFAULT_EXECUTION_TIMEOUT_MS;
  const maxTimeoutMs = Math.max(CLAUDE_BASH_DEFAULT_TIMEOUT_MS, Math.min(MAX_EXECUTION_TIMEOUT_MS, remaining));
  return {
    ...turnEnvironment(base),
    CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: '1',
    BASH_DEFAULT_TIMEOUT_MS: String(CLAUDE_BASH_DEFAULT_TIMEOUT_MS),
    BASH_MAX_TIMEOUT_MS: String(maxTimeoutMs),
  };
}

/**
 * The effort a turn passes to Claude Code: the explicit one, else the CoAgent8 configured default.
 * An explicit effort Claude Code does not know is dropped, and its own (inherited) effort applies.
 */
function appliedClaudeEffort(explicit?: string, configured?: string): string | undefined {
  const effort = (explicit || configured)?.toLowerCase();
  return effort && VALID_REASONING_EFFORTS.includes(effort) ? effort : undefined;
}

/** The effort a Claude Code turn really runs at, or `undefined` for the CLI's own default (#307). */
export function effectiveClaudeEffort(explicit?: string, configured?: string): string | undefined {
  return appliedClaudeEffort(explicit, configured) ?? claudeInheritedEffort();
}

/**
 * Reads the inherited reasoning effort from the environment a Claude Code turn launches with
 * ({@link CLAUDE_EFFORT_ENV}), normalized to lower case, or `undefined` when unset or blank (#307).
 * @param base - Base environment to inspect; defaults to this process's environment.
 * @returns The trimmed lower-case effort string, or `undefined` when absent or blank.
 */
function claudeInheritedEffort(base?: NodeJS.ProcessEnv): string | undefined {
  const env = claudeTurnEnvironment(undefined, base);
  const raw =
    process.platform === 'win32'
      ? Object.entries(env).find(([key]) => key.toUpperCase() === CLAUDE_EFFORT_ENV)?.[1]
      : env[CLAUDE_EFFORT_ENV];
  const trimmed = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  return trimmed || undefined;
}
/** User settings, which can choose the default model; a change invalidates cached probes and observed models. */
const claudeSettingsPath = () => path.join(process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'), 'settings.json');

/** Caps caller timeout to the operation's default bound (`EXEC-001-T08d`). */
function boundReadTimeout(context: BackendReadContext | undefined, defaultMs: number): number {
  if (context?.timeoutMs !== undefined && Number.isFinite(context.timeoutMs) && context.timeoutMs > 0) {
    return Math.min(context.timeoutMs, defaultMs);
  }
  return defaultMs;
}

/**
 * Reads installation, version and local login state without calling a model.
 * @remarks `claude auth status` reports the CLI's own login state (exit 0 when
 * logged in, 1 when not). Token validity is proven only by an execution.
 * The tools of every run are checked against `system/init`.
 */
export async function probe(context?: BackendReadContext): Promise<AdapterProbeResult> {
  const versionProbe = await probeVersion(id, name, 'Claude probe', context, { emptyVersion: 'unknown' });
  if (!versionProbe.resolved) return versionProbe.unresolved;
  const { command, installed, version, probeError, probeTimeoutMs } = versionProbe;
  const abortSignal = context?.abortSignal ?? context?.budget?.executionSignal;
  const executionSupported = installed && supportsClaudeVersion(version);
  let authStatus = 'unknown',
    authMethod: string | undefined;
  const authEvidence: string[] = [];
  if (installed) {
    if (abortSignal?.aborted) {
      throw new ToolError(...abortOutcome(abortSignal, 'Claude probe cancelled before reading auth status.'));
    }
    if (context?.budget?.isExecutionExpired() || context?.budget?.isTimedOut()) {
      throw new ToolError('TIMEOUT', 'Execution budget expired before reading Claude auth status.');
    }
    const auth = await runCommand(command, ['auth', 'status', '--json'], {
      timeoutMs: boundReadTimeout(context, 10000),
      abortSignal,
    });
    if (abortSignal?.aborted || auth.error?.code === 'ABORTED' || auth.status === 'cancelled') {
      if (context?.budget?.isTimedOut() || context?.budget?.isExecutionExpired()) {
        throw new ToolError('TIMEOUT', 'Execution budget expired during Claude probe.');
      }
      throw new ToolError(...abortOutcome(abortSignal, 'Claude probe cancelled.'));
    }
    if (auth.status !== 'completed' && (context?.budget?.isExecutionExpired() || context?.budget?.isTimedOut())) {
      throw new ToolError('TIMEOUT', 'Execution budget expired during Claude probe.');
    }
    let parsed: Record<string, unknown> | null = null;
    try {
      const value: unknown = JSON.parse(auth.stdout);
      parsed = value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
    } catch {
      authEvidence.push(`claude auth status returned no JSON (${auth.error?.code ?? `exit ${auth.exitCode}`}).`);
    }
    if (parsed && typeof parsed.loggedIn === 'boolean') {
      authStatus = parsed.loggedIn ? 'authenticated' : 'unauthenticated';
      authMethod = typeof parsed.authMethod === 'string' ? parsed.authMethod : undefined;
      authEvidence.push(
        `claude auth status: loggedIn=${parsed.loggedIn}${authMethod ? `, authMethod=${authMethod}` : ''}; token validity is proven only by an execution.`,
      );
    }
  } else if (probeError === 'timeout') {
    authEvidence.push('Claude Code CLI did not answer its version probe in time.');
  } else if (probeError === 'failed') {
    authEvidence.push('Claude Code CLI version probe failed.');
  } else {
    authEvidence.push('Claude Code CLI not found.');
  }
  if (installed && !executionSupported)
    authEvidence.push(
      `Claude Code ${version} is older than ${MIN_CLAUDE_VERSION.join('.')}, which the restricted profile and model reporting need.`,
    );
  return {
    id,
    name,
    installed,
    ...(probeError ? { probeError } : {}),
    ...(probeTimeoutMs !== undefined ? { probeTimeoutMs } : {}),
    version,
    command,
    configPath: claudeSettingsPath(),
    authStatus,
    authMethod,
    authEvidence,
    loginHint: 'claude auth login',
    supportedReasoningEfforts: VALID_REASONING_EFFORTS,
    modelSource: 'models and aliases from stream-json initialize; an unlisted name is resolved from system/init',
    executionSupported,
    capabilities: { resume: true, streaming: true, reasoningEffort: true },
  };
}

/**
 * Runs `claude -p /usage`, a local command, in the restricted profile with stream-json output.
 * @param model - The `--model` to pass; omitted for the model Claude Code runs without one.
 * @param probe - Probe result whose version is checked; `--version` runs when it has none.
 * @param context - Optional cancellation and deadline context (`EXEC-001-T08d`).
 * @returns The model `system/init` reports and the usage text, or undefined when the CLI is
 * older than {@link MIN_CLAUDE_VERSION}, fails, or reports any model turn or cost.
 * @remarks Nothing reaches a model on a verified version; a turn or cost a later version
 * might report discards the run.
 */
async function runLocalUsage(
  model: string | undefined,
  probe?: AdapterProbeResult,
  context?: BackendReadContext,
): Promise<{ model?: string; usage: string } | undefined> {
  const abortSignal = context?.abortSignal ?? context?.budget?.executionSignal;
  if (abortSignal?.aborted) {
    throw new ToolError(...abortOutcome(abortSignal, 'Claude usage read cancelled before launch.'));
  }
  if (context?.budget?.isExecutionExpired() || context?.budget?.isTimedOut()) {
    throw new ToolError('TIMEOUT', 'Execution budget expired before reading Claude usage.');
  }
  let version = probe?.version;
  if (!version || version === 'unknown') {
    const verRes = await runCommand(claudeCommand(), ['--version'], {
      timeoutMs: boundReadTimeout(context, DEFAULT_PROBE_TIMEOUT_MS),
      abortSignal,
    });
    if (abortSignal?.aborted || verRes.error?.code === 'ABORTED' || verRes.status === 'cancelled') {
      if (context?.budget?.isTimedOut() || context?.budget?.isExecutionExpired()) {
        throw new ToolError('TIMEOUT', 'Execution budget expired reading Claude version.');
      }
      throw new ToolError(...abortOutcome(abortSignal, 'Claude usage read cancelled.'));
    }
    if (verRes.status !== 'completed') {
      if (context?.budget?.isExecutionExpired() || context?.budget?.isTimedOut()) {
        throw new ToolError('TIMEOUT', 'Execution budget expired reading Claude version.');
      }
      return undefined;
    }
    version = verRes.stdout.trim();
  }
  if (!supportsClaudeVersion(version)) return undefined;

  if (abortSignal?.aborted) {
    throw new ToolError(...abortOutcome(abortSignal, 'Claude usage read cancelled before running usage command.'));
  }
  if (context?.budget?.isExecutionExpired() || context?.budget?.isTimedOut()) {
    throw new ToolError('TIMEOUT', 'Execution budget expired before running Claude usage command.');
  }

  const res = await runCommand(
    claudeCommand(),
    [
      '-p',
      '--restricted',
      '--tools',
      '',
      '--permission-mode',
      'dontAsk',
      '--permission-prompts',
      'none',
      '--settings',
      '{"disableAllHooks":true}',
      '--strict-mcp-config',
      '--mcp-config',
      '{"mcpServers":{}}',
      '--no-session-persistence',
      ...(model ? ['--model', model] : []),
      '--output-format',
      'stream-json',
      '--verbose',
      '/usage',
    ],
    {
      timeoutMs: boundReadTimeout(context, 15000),
      abortSignal,
    },
  );
  if (abortSignal?.aborted || res.error?.code === 'ABORTED' || res.status === 'cancelled') {
    if (context?.budget?.isTimedOut() || context?.budget?.isExecutionExpired()) {
      throw new ToolError('TIMEOUT', 'Execution budget expired during Claude usage read.');
    }
    throw new ToolError(...abortOutcome(abortSignal, 'Claude usage read cancelled.'));
  }
  if (res.status !== 'completed' && (context?.budget?.isExecutionExpired() || context?.budget?.isTimedOut())) {
    throw new ToolError('TIMEOUT', 'Execution budget expired during Claude usage read.');
  }
  if (res.status !== 'completed') return undefined;
  let reported: unknown, result: Record<string, unknown> | undefined;
  for (const line of res.stdout.split(/\r?\n/)) {
    let event: Record<string, unknown>;
    try {
      event = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }
    if (event?.type === 'system' && event.subtype === 'init') reported = event.model;
    else if (event?.type === 'result') result = event;
  }
  if (
    result?.is_error !== false ||
    result.local_command !== 'usage' ||
    result.num_turns !== 0 ||
    result.total_cost_usd !== 0 ||
    typeof result.result !== 'string'
  )
    return undefined;
  return { ...(isValidModelIdentifier(reported) ? { model: reported } : {}), usage: result.result };
}

/**
 * Reads subscription limits from `claude -p /usage`, a local command that makes no model call.
 * @param probe - Optional probe result with pre-collected version to avoid re-invoking `--version`.
 * @param context - Optional cancellation and deadline context (`EXEC-001-T08d`).
 * @returns Measured quota, or `undefined` when the CLI is older than the verified version,
 * the run reports a model turn or cost, or it prints no limits (API-key billing).
 */
export async function inspectQuota(probe?: AdapterProbeResult, context?: BackendReadContext): Promise<AdapterProbeResult['quota']> {
  const abortSignal = context?.abortSignal ?? context?.budget?.executionSignal;
  if (abortSignal?.aborted) {
    throw new ToolError(...abortOutcome(abortSignal, 'Claude quota read cancelled before launch.'));
  }
  if (context?.budget?.isExecutionExpired() || context?.budget?.isTimedOut()) {
    throw new ToolError('TIMEOUT', 'Execution budget expired before reading Claude quota.');
  }
  const run = await runLocalUsage(undefined, probe, context);
  return run ? parseClaudeUsage(run.usage) : undefined;
}

/**
 * Asks Claude Code which concrete model it runs for a name or alias, or without one (its
 * account default, as the restricted profile sees it), from `system/init` of a local
 * `/usage` run: no model turn and no cost.
 * @param requested - The model or alias; omitted for the default.
 * @param probe - Probe result whose version is checked.
 * @param context - Optional cancellation and deadline context (`EXEC-001-T08d`).
 */
export async function observeModel(
  requested?: string,
  probe?: AdapterProbeResult,
  context?: BackendReadContext,
): Promise<string | undefined> {
  const abortSignal = context?.abortSignal ?? context?.budget?.executionSignal;
  if (abortSignal?.aborted) {
    throw new ToolError(...abortOutcome(abortSignal, 'Claude model observation cancelled before launch.'));
  }
  if (context?.budget?.isExecutionExpired() || context?.budget?.isTimedOut()) {
    throw new ToolError('TIMEOUT', 'Execution budget expired before observing Claude model.');
  }
  if (requested !== undefined && !isValidModelIdentifier(requested)) return undefined;
  return (await runLocalUsage(requested, probe, context))?.model;
}

/** Upper bound for the catalog read; 0.9 s measured on Claude Code 2.1.294 (2026-10-08). */
const MODEL_LIST_TIMEOUT_MS = 15_000;

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

/**
 * Reads the model list of a stream-json `initialize` control response (Claude Code 2.1.294):
 * entries `{ value, resolvedModel, supportedEffortLevels }`, where `value` is a name the CLI
 * accepts and `resolvedModel` the concrete model it runs. Entries resolving to one model
 * become one catalog model with the other names as aliases; the `default` entry marks the
 * account default.
 * @returns The catalog, or undefined when the response lists no valid model.
 */
export function parseClaudeModels(response: unknown): ModelCatalog | undefined {
  const entries = record(response)?.models;
  if (!Array.isArray(entries)) return undefined;
  const models = new Map<string, CatalogModel>();
  for (const item of entries.map(record)) {
    const value = item?.value;
    const concrete = item?.resolvedModel ?? value;
    if (!isValidModelIdentifier(value) || !isValidModelIdentifier(concrete)) continue;
    const efforts = Array.isArray(item!.supportedEffortLevels)
      ? item!.supportedEffortLevels.filter(
          (effort): effort is string => typeof effort === 'string' && VALID_REASONING_EFFORTS.includes(effort),
        )
      : [];
    const model = models.get(concrete) ?? { id: concrete, efforts };
    if (value !== concrete && !model.aliases?.includes(value)) model.aliases = [...(model.aliases ?? []), value];
    if (value === 'default') model.isDefault = true;
    models.set(concrete, model);
  }
  return models.size ? { models: [...models.values()], source: 'claude stream-json initialize', acceptsUnlisted: true } : undefined;
}

/**
 * Lists the models Claude Code offers, with the concrete model each alias runs, from the
 * `initialize` control request of a restricted stream-json session that receives no user
 * message: no model turn and no cost.
 * @param probe - The current probe; an unsupported version is not asked.
 * @param context - Optional cancellation and deadline context (`EXEC-001-T08d`).
 * @returns The catalog, or undefined when the CLI does not answer, is older than
 * {@link MIN_CLAUDE_VERSION}, or reports a turn or result, which discards the run.
 */
export async function listModels(probe?: AdapterProbeResult, context?: BackendReadContext): Promise<ModelCatalog | undefined> {
  const abortSignal = context?.abortSignal ?? context?.budget?.executionSignal;
  if (abortSignal?.aborted) {
    throw new ToolError(...abortOutcome(abortSignal, 'Claude model list cancelled before launch.'));
  }
  if (context?.budget?.isExecutionExpired() || context?.budget?.isTimedOut()) {
    throw new ToolError('TIMEOUT', 'Execution budget expired before reading Claude models.');
  }
  if (probe && !probe.executionSupported) return undefined;
  const requestId = randomUUID();
  let channel: StdinChannel | undefined,
    response: unknown,
    turned = false;
  const timeoutMs = boundReadTimeout(context, MODEL_LIST_TIMEOUT_MS);
  try {
    const result = await runCommand(
      claudeCommand(),
      [
        '-p',
        '--restricted',
        '--tools',
        '',
        '--permission-mode',
        'dontAsk',
        '--permission-prompts',
        'none',
        '--settings',
        '{"disableAllHooks":true}',
        '--strict-mcp-config',
        '--mcp-config',
        '{"mcpServers":{}}',
        '--no-session-persistence',
        '--input-format',
        'stream-json',
        '--output-format',
        'stream-json',
        '--verbose',
      ],
      {
        timeoutMs,
        maxBufferBytes: 512 * 1024,
        maxLineBytes: 512 * 1024,
        abortSignal,
        session: {
          start(opened) {
            channel = opened;
            opened.send({ type: 'control_request', request_id: requestId, request: { subtype: 'initialize' } });
          },
          interrupt(opened) {
            opened.close();
          },
        },
        onStdoutLine(line) {
          let event: Record<string, unknown> | null;
          try {
            event = record(JSON.parse(line));
          } catch {
            event = null;
          }
          if (!event) return;
          if (event.type === 'result' || event.type === 'assistant') turned = true;
          const answer = record(event.response);
          if (event.type === 'control_response' && answer?.request_id === requestId) {
            response = answer.subtype === 'success' ? answer.response : undefined;
            // Closing stdin before any user message ends the session without a turn.
            channel?.close();
          }
        },
      },
    );
    if (abortSignal?.aborted || result.error?.code === 'ABORTED' || result.status === 'cancelled') {
      if (context?.budget?.isTimedOut() || context?.budget?.isExecutionExpired()) {
        throw new ToolError('TIMEOUT', 'Execution budget expired reading Claude models.');
      }
      throw new ToolError(...abortOutcome(abortSignal, 'Claude model list cancelled.'));
    }
    if (result.status !== 'completed' && (context?.budget?.isExecutionExpired() || context?.budget?.isTimedOut())) {
      throw new ToolError('TIMEOUT', 'Execution budget expired reading Claude models.');
    }
    if (turned || result.status !== 'completed') return undefined;
    return parseClaudeModels(response);
  } finally {
    channel?.close();
  }
}

/**
 * Runs one Claude Code turn in restricted print mode with the profile's tools.
 * @remarks Subscription (OAuth) and API-key authentication both work. Each run
 * fails closed with `SANDBOX_UNAVAILABLE` unless `system/init` reports only
 * {@link CLAUDE_TOOLS},
 * no MCP server and `dontAsk`; with `context7` (#227) also {@link CLAUDE_CONTEXT7_TOOLS} and that one
 * server, whose state and further tools decide about a warning, not about the turn. A new turn
 * pins a fresh `--session-id`; a continuation passes `--resume`. The prompt is one
 * stream-json user message on stdin, which stays open so cancellation and deadlines
 * can interrupt the turn (`control_request` `interrupt`) before the process is stopped.
 * When background tasks keep the CLI alive after the prompt result (#245), the adapter
 * waits within the turn's deadline and returns the latest result once the CLI exits. A
 * turn that times out or is cancelled returns its latest public text marked as partial
 * progress together with any background tasks still running (#231).
 * With `onSteerable` the turn also takes messages ({@link createClaudeSteering}); the turn the CLI
 * starts for one that came too late for this turn is part of the same result.
 */
export async function executeClaude(prompt: string, options: ExecutionOptions = {}): Promise<TerminalExecutionResult> {
  return trackLaunch(launch => runClaudeTurn(prompt, options, launch));
}

async function runClaudeTurn(prompt: string, options: ExecutionOptions, launch: Launch): Promise<TerminalExecutionResult> {
  const rejected = (code: ExecutionError['code'], message: string, model?: string): TerminalExecutionResult => ({
    status: 'failed',
    isError: true,
    output: '',
    model,
    error: { code, message: redactDiagnostic(message), retryable: false },
    errorDetail: redactDiagnostic(message),
    truncated: false,
    continuationAvailable: false,
  });
  const model: unknown = options.model;
  if (model === undefined)
    return rejected('INPUT_LIMIT', 'No Claude model selected; the controller passes the model Claude Code reported.');
  if (!isValidModelIdentifier(model)) return rejected('INPUT_LIMIT', 'Invalid Claude model identifier.');
  const resumeRaw = options.nativeSessionId || options.threadId || null;
  const resumeId = typeof resumeRaw === 'string' ? resumeRaw.trim().toLowerCase() : null;
  if (resumeId && !SESSION_ID_PATTERN.test(resumeId)) return rejected('SESSION_INVALID', 'Invalid native Claude session ID.', model);
  const sessionId = (resumeId || randomUUID()).toLowerCase();
  // --restricted keeps OAuth/subscription auth (unlike --bare) and ignores user/project/local settings.
  const tools = CLAUDE_TOOLS;
  const allowedTools = options.context7 ? [...CLAUDE_TOOLS, ...CLAUDE_CONTEXT7_TOOLS] : CLAUDE_TOOLS;
  const turnArtifacts: string[] = [];
  const projectSettings = options.projectProfile?.claudeSettings;
  let settingsArg: string;
  if (projectSettings) {
    settingsArg = writeTurnArtifact(
      'claude-settings',
      '.json',
      JSON.stringify({
        permissions: { allow: [...allowedTools] },
        ...(projectSettings.hooks !== undefined ? { hooks: projectSettings.hooks } : { disableAllHooks: true }),
        ...(projectSettings.attribution !== undefined ? { attribution: projectSettings.attribution } : {}),
      }),
    );
    turnArtifacts.push(settingsArg);
  } else {
    settingsArg = claudeTurnSettings(allowedTools);
  }
  // Also on a resumed turn (#363): Claude Code keeps the recorded system prompt until a compaction, then
  // takes this launch's (CLI reference "System prompt flags in resumed conversations"; run on 2.1.357, 2026-12-23).
  const projectInstructions = options.projectProfile?.instructionsText;
  let systemPromptArgs: string[];
  if (projectInstructions) {
    const promptFile = writeTurnArtifact('claude-system-prompt', '.txt', `${CLAUDE_TURN_SYSTEM_PROMPT}\n\n${projectInstructions}`);
    turnArtifacts.push(promptFile);
    systemPromptArgs = ['--append-system-prompt-file', promptFile];
  } else {
    systemPromptArgs = ['--append-system-prompt', CLAUDE_TURN_SYSTEM_PROMPT];
  }
  const args = [
    '-p',
    '--restricted',
    '--tools',
    tools.join(','),
    '--permission-mode',
    'dontAsk',
    '--permission-prompts',
    'none',
    '--settings',
    settingsArg,
    '--strict-mcp-config',
    '--mcp-config',
    options.context7 ? claudeContext7Config() : '{"mcpServers":{}}',
    '--input-format',
    'stream-json',
    '--output-format',
    'stream-json',
    '--verbose',
    '--include-partial-messages',
    ...systemPromptArgs,
    '--model',
    model,
  ];
  const effort = options.reasoningEffort?.toLowerCase();
  const applied = appliedClaudeEffort(options.reasoningEffort, options.defaultReasoningEffort);
  if (applied) args.push('--effort', applied);
  else if (effort)
    options.onEvent?.({
      type: 'warning',
      message: redactDiagnostic(`Ignoring unsupported Claude reasoning effort '${effort.slice(0, 32)}'.`),
    });
  args.push(resumeId ? '--resume' : '--session-id', sessionId);
  let channel: StdinChannel | undefined;
  const closeWhenDone = () => {
    if (collector.canCloseStdin() && !steering?.isWaiting()) channel?.close();
  };
  // Only then, since the CLI repeats the whole prompt too, as one line of its stream.
  const steering = options.onSteerable ? createClaudeSteering({ onSteerable: options.onSteerable, onIdle: closeWhenDone }) : undefined;
  if (steering) args.push('--replay-user-messages');
  const collector = createClaudeStreamCollector({
    expectedSessionId: sessionId,
    allowedTools,
    ...(options.context7 ? { context7Tools: CLAUDE_CONTEXT7_TOOLS } : {}),
    resumed: Boolean(resumeId),
    onEvent: options.onEvent,
    messages: steering?.events,
  });
  const session: StdinSession = {
    start(opened, input) {
      channel = opened;
      steering?.open(opened);
      opened.send({ type: 'user', ...(steering ? { uuid: steering.promptUuid } : {}), message: { role: 'user', content: input } });
    },
    // Claude answers with a `control_response` and ends the turn with an error `result`.
    interrupt(opened) {
      steering?.interrupt();
      // Without `cancel_queued` the CLI would go on with a waiting message after the interrupt.
      const request = { subtype: 'interrupt', ...(steering ? { cancel_queued: true } : {}) };
      opened.send({ type: 'control_request', request_id: randomUUID(), request });
    },
    hasPendingTurn: () => Boolean(steering?.hasPendingTurn()),
  };
  // stdin is closed only once the prompt result and every pending task-notification turn have
  // completed with no tasks still running and no added message waiting for its turn: Claude 2.1.289
  // did not exit on EOF mid-turn, and an open stdin lets cancellation/deadlines interrupt those turns.
  const onStdoutLine = (line: string) => {
    try {
      collector.line(line);
    } finally {
      closeWhenDone();
    }
  };
  let result: Awaited<ReturnType<typeof runCommand>>;
  try {
    result = await launch(
      runCommand(claudeCommand(), args, {
        cwd: options.cwd,
        // An inherited CLAUDE_CODE_EFFORT_LEVEL outranks --effort, so an applied effort sets it too;
        // without one the inherited value (the CLI's default) stays.
        env: {
          ...claudeTurnEnvironment(options.timeoutMs),
          ...(applied ? { [CLAUDE_EFFORT_ENV]: applied } : {}),
          ...(options.context7 ? CLAUDE_CONTEXT7_ENV : {}),
        },
        // Before the task text, not in the system prompt: a resumed session keeps its recorded one (#363).
        // The CLI reports its servers only after this message, so the note says what holds without the tools.
        stdinInput: options.context7 ? withContext7Note(prompt) : prompt,
        session,
        abortSignal: options.abortSignal,
        timeoutMs: options.timeoutMs,
        maxBufferBytes: 512 * 1024,
        maxLineBytes: options.maxEventLineBytes !== undefined ? options.maxEventLineBytes : MAX_EVENT_LINE_BYTES,
        lineLimitHint: EVENT_LINE_LIMIT_HINT,
        onStdoutLine,
      }),
    );
  } finally {
    steering?.end();
    for (const artifact of turnArtifacts) {
      fs.rmSync(artifact, { force: true });
    }
  }
  const snapshot = collector.snapshot();
  let error = result.error || snapshot.error;
  if (!error && !snapshot.terminal) {
    error =
      result.status === 'completed'
        ? { code: 'PROTOCOL_ERROR', message: 'Claude Code exited without a result event.', retryable: false }
        : {
            code: 'PROCESS_ERROR',
            message: redactDiagnostic(result.stderr.trim() || `Claude Code exited with code ${result.exitCode}.`),
            retryable: false,
          };
  }
  if (!error && !snapshot.initialized) {
    error = { code: 'SANDBOX_UNAVAILABLE', message: 'Claude Code completed without its initialization.', retryable: false };
  }
  if (!error && result.status !== 'completed')
    error = {
      code: 'PROCESS_ERROR',
      message: `Claude Code exited with code ${result.exitCode} after a successful result.`,
      retryable: false,
    };
  const status = result.status === 'cancelled' || result.status === 'timed_out' ? result.status : error ? 'failed' : 'completed';
  const nativeSessionId = snapshot.initialized ? sessionId : null;
  const nonResumableCodes = [
    'PROTOCOL_ERROR',
    'SESSION_INVALID',
    'CLI_NOT_FOUND',
    'SANDBOX_UNAVAILABLE',
    'AUTH_REQUIRED',
    'MODEL_UNAVAILABLE',
    'POLICY_DENIED',
  ];
  const continuationAvailable =
    !!nativeSessionId &&
    (status === 'completed' || (Boolean(snapshot.hasAssistantMessage) && !nonResumableCodes.includes(error?.code || '')));
  const stopped = status === 'cancelled' || status === 'timed_out' || result.error?.code === 'BUFFER_LIMIT';
  return {
    status,
    isError: status !== 'completed',
    output: stopped ? collector.partialProgress() : snapshot.output,
    model: snapshot.model ?? model,
    threadId: nativeSessionId,
    nativeSessionId,
    error,
    errorDetail: error?.message,
    exitCode: result.exitCode,
    signal: result.signal,
    usage: snapshot.usage,
    truncated: snapshot.truncated || error?.code === 'BUFFER_LIMIT',
    ...(snapshot.lengthLimited === undefined ? {} : { lengthLimited: snapshot.lengthLimited }),
    continuationAvailable,
  };
}
export const execute = executeClaude;
export const claudeAdapter: CliAdapter = {
  id,
  name,
  nativeSessionBoundToCwd: true,
  projectInstructionsDelivery: 'native',
  probe,
  observeModel,
  listModels,
  execute,
  inspectQuota,
};
export default claudeAdapter;
