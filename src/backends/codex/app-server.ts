/**
 * One turn over the `codex app-server` JSON-RPC protocol (Codex CLI 0.160; the isolation checks were measured on 0.162).
 *
 * @remarks
 * Messages are newline-delimited JSON-RPC 2.0 without the `jsonrpc` field. The session
 * performs the `initialize`/`initialized` handshake, starts or resumes the thread, fails
 * closed unless the server reports full access ({@link CODEX_SANDBOX}) with `approvalPolicy: "never"`,
 * starts one turn and closes stdin when the turn completes, which ends the server. An
 * interrupt sends `turn/interrupt`; the server then completes the turn with
 * `status: "interrupted"`. A message for the running turn goes in with `turn/steer`; it counts as
 * delivered when the server reports it as an item of the turn and the model starts another item
 * after it (measured on 0.162 and 0.180), and a refused one never fails the turn. Server-initiated requests (approvals, user input, tool calls)
 * are answered with a JSON-RPC error: this client never grants anything.
 *
 * Inherited tools are removed before the turn (`CUR-002`). The server starts with the
 * features in {@link CODEX_DISABLED_FEATURES} turned off; the thread starts with every
 * MCP server of the effective configuration (`config/read` for the turn's directory,
 * project layers included) disabled. An empty `mcp_servers` table cannot do this, because
 * Codex merges configuration layers. The turn starts only after the server reports, for
 * that thread, each of those features off and every MCP server, plugin servers included,
 * `disabled`.
 *
 * With `context7` (#227) one server is added for the thread alone, never to a configuration file, and is
 * the only one that may be enabled ({@link CONTEXT7}). Codex reads the key from the environment variable
 * the request names (`bearer_token_env_var`). `mcpServerStatus/list` answers once the connection stands or
 * failed, at the latest after `startup_timeout_sec` (source of 0.180.0-alpha.5.1, measured 2026-12-31).
 *
 * @packageDocumentation
 */
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { BRAND } from '../../brand.js';
import { ToolError, validEventIdentifier, type AdapterEvent, type ExecutionError, type SteerTurn } from '../../contracts/index.js';
import type { StdinChannel, StdinSession } from '../../execution/process.js';
import { CONTEXT7, CONTEXT7_START_TIMEOUT_MS, context7Unavailable, hasContext7Key, withContext7Note } from '../context7.js';
import { classifyCodexTurnError } from './errors.js';
import type { createCodexStreamCollector } from './collector.js';
import { isValidModelIdentifier } from '../../models/identifier.js';

/**
 * Codex features that give a turn tools or commands beyond the shell and file edits: connectors
 * and plugins, browser and computer control, MCP installation for skills, tool suggestions,
 * user hooks and subagents (whose threads this client cannot inspect). Codex 0.162 enables
 * all but `multi_agent_v2` by default and ignores names it does not know.
 */
export const CODEX_DISABLED_FEATURES = [
  'apps',
  'plugins',
  'remote_plugin',
  'browser_use',
  'browser_use_external',
  'computer_use',
  'in_app_browser',
  'skill_mcp_dependency_install',
  'tool_suggest',
  'hooks',
  'multi_agent',
  'multi_agent_v2',
] as const;

/**
 * The access of every Codex turn (#211, owner decision 2026-11-21): no sandbox, so commands,
 * writes and network reach what the user's account reaches. `mode` is requested, `type` is what
 * the server must report.
 */
export const CODEX_SANDBOX = { mode: 'danger-full-access', type: 'dangerFullAccess' } as const;

/**
 * Arguments of every `codex app-server` launch: full access ({@link CODEX_SANDBOX}), no approvals
 * and the features in {@link CODEX_DISABLED_FEATURES} off. Windows commands run without the user's
 * PowerShell profile (`allow_login_shell=false`, which Codex turns into `-NoProfile`): a profile
 * adds output to every command, and under the default execution policy of Windows PowerShell it
 * fails on every command.
 */
export function codexAppServerArgs(): string[] {
  return [
    'app-server',
    '-c',
    `sandbox_mode="${CODEX_SANDBOX.mode}"`,
    '-c',
    'approval_policy="never"',
    ...(process.platform === 'win32' ? ['-c', 'allow_login_shell=false'] : []),
    ...CODEX_DISABLED_FEATURES.flatMap(feature => ['-c', `features.${feature}=false`]),
  ];
}

/**
 * The environment of a Codex launch on Windows without the user's app execution alias
 * directory (`%LOCALAPPDATA%\Microsoft\WindowsApps`) on `PATH`. Codex runs commands with the
 * first `pwsh.exe` on `PATH`, and a Microsoft Store PowerShell's alias there cannot start under
 * Codex's earlier restricted token (`CreateProcessAsUserW` error 5), which denied every command;
 * without it Codex falls back to `powershell.exe`. Other platforms get `env` unchanged.
 */
export function codexLaunchEnvironment(env: NodeJS.ProcessEnv, platform: NodeJS.Platform = process.platform): NodeJS.ProcessEnv {
  if (platform !== 'win32') return env;
  // Windows environment names are case-insensitive; Node keeps the spelling it received.
  const name = (key: string) => Object.keys(env).find(candidate => candidate.toUpperCase() === key);
  const pathKey = name('PATH');
  const localAppData = name('LOCALAPPDATA');
  if (!pathKey || !localAppData || !env[localAppData]) return env;
  const aliases = path.win32.join(env[localAppData]!, 'Microsoft', 'WindowsApps').toLowerCase();
  const kept = (env[pathKey] || '')
    .split(';')
    .filter(entry => path.win32.normalize(entry.trim()).replace(/\\+$/, '').toLowerCase() !== aliases);
  return { ...env, [pathKey]: kept.join(';') };
}

/** Pages read at most from a paginated isolation check before it fails closed. */
const MAX_CHECK_PAGES = 20;

/**
 * Checks the access a `thread/start` or `thread/resume` result reports: full access and no approvals.
 * @returns A reason the thread does not match, or null when it does.
 */
export function codexSandboxMismatch(result: Record<string, unknown>): string | null {
  if (record(result.sandbox)?.type !== CODEX_SANDBOX.type) return `Codex did not confirm the ${CODEX_SANDBOX.mode} access.`;
  if (result.approvalPolicy !== 'never') return 'Codex did not confirm that approvals are disabled.';
  return null;
}

export interface CodexAppSessionOptions {
  collector: ReturnType<typeof createCodexStreamCollector>;
  /** Thread to resume; a new thread is started when absent. */
  threadId?: string | null;
  model: string;
  effort: string;
  cwd: string;
  /** The user turned Context7 on for Codex turns (#227). */
  context7?: boolean;
  onEvent?: (event: AdapterEvent) => void;
  /** Told how to add a message to the turn, once the server started it. */
  onSteerable?: (steer: SteerTurn) => void;
}

const REQUEST = { initialize: 1, thread: 2, turn: 3, interrupt: 4, config: 5, features: 6, mcpStatus: 7 } as const;
/** Codex reports the client's id of a steered message since 0.136; before, its delivery cannot be known. */
const MIN_STEER_MINOR = 136;
/** The first `turn/steer` request; each further one counts up. */
const FIRST_STEER_REQUEST = 100;
/** Requests whose failure means the server cannot show that the turn runs without inherited tools. */
const ISOLATION_REQUESTS: readonly unknown[] = [REQUEST.config, REQUEST.features, REQUEST.mcpStatus];

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}
function typed(code: ExecutionError['code'], message: string): ToolError {
  return new ToolError(code, message);
}
function isolationFailure(detail: string): ToolError {
  return typed('SANDBOX_UNAVAILABLE', `Codex did not confirm a turn without inherited MCP servers or plugins: ${detail}`);
}

/**
 * Names of the MCP servers in a `config/read` result.
 * @throws `SANDBOX_UNAVAILABLE` when the result has no configuration or `mcp_servers` is not a table.
 */
export function configuredCodexMcpServers(result: unknown): string[] {
  const config = record(record(result)?.config);
  if (!config) throw isolationFailure('config/read returned no configuration.');
  if (config.mcp_servers === undefined || config.mcp_servers === null) return [];
  const servers = record(config.mcp_servers);
  if (!servers) throw isolationFailure('mcp_servers is not a table.');
  return Object.keys(servers);
}

/**
 * Checks one `experimentalFeature/list` page of the thread.
 * @returns The cursor of the next page, or null after the last one.
 * @throws `SANDBOX_UNAVAILABLE` when a feature of {@link CODEX_DISABLED_FEATURES} is enabled.
 */
export function checkCodexFeaturePage(result: unknown): string | null {
  const page = record(result);
  if (!page || !Array.isArray(page.data)) throw isolationFailure('experimentalFeature/list returned no features.');
  for (const entry of page.data) {
    const feature = record(entry);
    if (typeof feature?.name !== 'string') throw isolationFailure('experimentalFeature/list returned a feature without a name.');
    if ((CODEX_DISABLED_FEATURES as readonly string[]).includes(feature.name) && feature.enabled !== false) {
      throw isolationFailure(`feature '${feature.name}' is still enabled.`);
    }
  }
  return typeof page.nextCursor === 'string' && page.nextCursor ? page.nextCursor : null;
}

/** The thread configuration of the Context7 server; the key is named, never copied. */
function context7Server(): Record<string, unknown> {
  return {
    url: CONTEXT7.url,
    enabled_tools: [...CONTEXT7.tools],
    startup_timeout_sec: CONTEXT7_START_TIMEOUT_MS / 1000,
    ...(hasContext7Key() ? { bearer_token_env_var: CONTEXT7.keyVariable } : {}),
  };
}

/**
 * Checks the {@link CONTEXT7} entry of a status page: the server this client asked for, not one of a
 * plugin or an environment, at the expected URL and with none but the expected tools.
 * @returns Its connection state, and whether both tools can be called.
 * @throws `SANDBOX_UNAVAILABLE` when any of that differs or the server reports no URL.
 */
function checkContext7Status(server: Record<string, unknown>): { state: string; ready: boolean } {
  if (server.httpUrl !== CONTEXT7.url || server.pluginId != null || server.environmentId != null)
    throw isolationFailure(`MCP server '${CONTEXT7.server}' is not the one CoAgent8 configured.`);
  const tools = Object.keys(record(server.tools) ?? {});
  if (tools.some(tool => !CONTEXT7.tools.includes(tool)))
    throw isolationFailure(`MCP server '${CONTEXT7.server}' offers an unexpected tool.`);
  const state = typeof server.runtimeStatus === 'string' ? server.runtimeStatus.slice(0, 32) : 'unknown';
  return { state, ready: state === 'connected' && CONTEXT7.tools.every(tool => tools.includes(tool)) };
}

/**
 * Checks one `mcpServerStatus/list` page of the thread: every server must be `disabled`
 * and offer no tools.
 * @param onContext7 - Given only when this client added the {@link CONTEXT7} server: takes its state in
 * place of the check above.
 * @returns The cursor of the next page, or null after the last one.
 * @throws `SANDBOX_UNAVAILABLE` naming the first server that is not disabled.
 */
export function checkCodexMcpStatusPage(result: unknown, onContext7?: (status: { state: string; ready: boolean }) => void): string | null {
  const page = record(result);
  if (!page || !Array.isArray(page.data)) throw isolationFailure('mcpServerStatus/list returned no servers.');
  for (const entry of page.data) {
    const server = record(entry);
    const name = typeof server?.name === 'string' ? server.name.slice(0, 64) : '(unnamed)';
    if (onContext7 && server?.name === CONTEXT7.server) {
      onContext7(checkContext7Status(server));
      continue;
    }
    const tools = record(server?.tools);
    if (server?.runtimeStatus !== 'disabled' || (tools && Object.keys(tools).length)) {
      throw isolationFailure(`MCP server '${name}' is not disabled.`);
    }
  }
  return typeof page.nextCursor === 'string' && page.nextCursor ? page.nextCursor : null;
}

/**
 * Creates the stdin session and stdout line handler for one Codex app-server turn.
 * @param options - Collector, thread, model, effort and working directory of the turn.
 * @returns `session` for `runCommand`, `line` for its `onStdoutLine`, `onUserMessage` for the
 * collector and `end`, to be called once the process ended.
 * @throws From `line`: `SANDBOX_UNAVAILABLE` when the server does not confirm the access mode
 * of {@link CODEX_SANDBOX}, `SESSION_INVALID` for an unknown thread, `PROTOCOL_ERROR` on malformed messages,
 * and typed provider errors for failed requests.
 */
export function createCodexAppSession(options: CodexAppSessionOptions) {
  const { collector } = options;
  let channel: StdinChannel | undefined;
  let prompt = '';
  let interruptRequested = false,
    interruptSent = false;
  let warnedRequest = false;
  let resolvedModel: string | undefined;
  let threadId: string | undefined;
  let checkPages = 0;
  /** The thread was started with the Context7 server. */
  let context7Added = false;
  /** What the current status list says about it. */
  let context7: { state: string; ready: boolean } | undefined;
  /** Its start ended, as the server notified. */
  let context7Settled = false;
  let context7Rechecked = false;
  /** Runs while a start is awaited that the status list did not wait for. */
  let context7Timer: NodeJS.Timeout | undefined;

  /** Messages for the running turn the server has not answered yet, by request id. */
  const steerAnswers = new Map<number, (accepted: boolean) => void>();
  /** Messages the turn has not taken yet, by `clientUserMessageId`. */
  const undelivered = new Map<string, () => void>();
  let steerRequests = 0;
  let canSteer = false;

  const send = (message: Record<string, unknown>) => channel?.send(message) ?? false;
  // Every failure ends the server: no turn is left running after the run stops.
  const fail = (error: Error): never => {
    channel?.close();
    throw error;
  };
  // An isolation check that throws ends the server like any other failure.
  const checked = <T>(check: () => T): T => {
    try {
      return check();
    } catch (err) {
      return fail(err as Error);
    }
  };
  function sendInterrupt() {
    const { threadId, turnId } = collector.snapshot();
    if (interruptSent || !threadId || !turnId) return;
    interruptSent = true;
    send({ id: REQUEST.interrupt, method: 'turn/interrupt', params: { threadId, turnId } });
  }

  const steer: SteerTurn = (text, onDelivered) => {
    const { threadId, turnId } = collector.snapshot();
    if (interruptRequested || collector.isTerminal()) return Promise.resolve(false);
    const id = FIRST_STEER_REQUEST + steerRequests++;
    const clientUserMessageId = randomUUID();
    const sent = send({
      id,
      method: 'turn/steer',
      params: { threadId, expectedTurnId: turnId, clientUserMessageId, input: [{ type: 'text', text, text_elements: [] }] },
    });
    if (!sent) return Promise.resolve(false);
    undelivered.set(clientUserMessageId, onDelivered);
    return new Promise(resolve => steerAnswers.set(id, resolve));
  };
  /** The model works on a message this client added. */
  function onUserMessage(clientId: string) {
    const deliver = undelivered.get(clientId);
    undelivered.delete(clientId);
    deliver?.();
  }
  /** The turn is over: a message without an answer was not accepted, and nothing is awaited. */
  function end() {
    clearTimeout(context7Timer);
    context7Timer = undefined;
    for (const answer of steerAnswers.values()) answer(false);
    steerAnswers.clear();
  }

  function onInitialized(result: Record<string, unknown>) {
    // `<client>/<Codex version> (<system>)`
    const version = /\/(\d+)\.(\d+)\./.exec(String(result.userAgent));
    canSteer = !!version && (Number(version[1]) > 0 || Number(version[2]) >= MIN_STEER_MINOR);
    send({ method: 'initialized' });
    // The effective configuration for the turn's directory names every inherited MCP server.
    send({ id: REQUEST.config, method: 'config/read', params: { cwd: options.cwd } });
  }
  function warnWithoutContext7(reason: string) {
    options.onEvent?.({ type: 'warning', message: context7Unavailable(reason) });
  }
  function onConfig(result: unknown) {
    const servers = checked(() => configuredCodexMcpServers(result));
    const thread: Record<string, unknown> = {
      model: options.model,
      cwd: options.cwd,
      approvalPolicy: 'never',
      sandbox: CODEX_SANDBOX.mode,
    };
    // Codex merges a thread's server into a configured one of the same name, so that one is only disabled.
    context7Added = Boolean(options.context7) && !servers.includes(CONTEXT7.server);
    const threadServers = {
      ...Object.fromEntries(servers.map(name => [name, { enabled: false }])),
      ...(context7Added ? { [CONTEXT7.server]: context7Server() } : {}),
    };
    if (Object.keys(threadServers).length) thread.config = { mcp_servers: threadServers };
    if (options.context7 && !context7Added)
      warnWithoutContext7(`the Codex configuration has an MCP server named ${CONTEXT7.server}, which stays disabled`);
    send(
      options.threadId
        ? // `excludeTurns` keeps the response from carrying the whole thread history.
          { id: REQUEST.thread, method: 'thread/resume', params: { ...thread, threadId: options.threadId, excludeTurns: true } }
        : { id: REQUEST.thread, method: 'thread/start', params: thread },
    );
  }
  function requestPage(id: typeof REQUEST.features | typeof REQUEST.mcpStatus, cursor: string | null) {
    if (++checkPages > MAX_CHECK_PAGES) fail(isolationFailure('too many result pages.'));
    const params: Record<string, unknown> = { threadId, ...(cursor ? { cursor } : {}) };
    if (id === REQUEST.features) send({ id, method: 'experimentalFeature/list', params });
    else send({ id, method: 'mcpServerStatus/list', params: { ...params, detail: 'toolsAndAuthOnly' } });
  }
  function onThread(result: Record<string, unknown>) {
    // Started and resumed threads are both checked: a resumed thread could keep another policy.
    const mismatch = codexSandboxMismatch(result);
    if (mismatch) fail(typed('SANDBOX_UNAVAILABLE', mismatch));
    const id = record(result.thread)?.id;
    if (typeof id !== 'string') fail(typed('PROTOCOL_ERROR', 'Codex returned a thread without an ID.'));
    // The thread reports the model chosen from the request or the Codex configuration.
    if (isValidModelIdentifier(result.model)) resolvedModel = result.model;
    threadId = id as string;
    requestPage(REQUEST.features, null);
  }
  function onFeatures(result: unknown) {
    const next = checked(() => checkCodexFeaturePage(result));
    requestPage(next ? REQUEST.features : REQUEST.mcpStatus, next);
  }
  function onMcpStatus(result: unknown) {
    const next = checked(() =>
      checkCodexMcpStatusPage(
        result,
        context7Added
          ? status => {
              if (context7) throw isolationFailure(`MCP server '${CONTEXT7.server}' is listed twice.`);
              context7 = status;
            }
          : undefined,
      ),
    );
    if (next) {
      requestPage(REQUEST.mcpStatus, next);
      return;
    }
    if (context7?.state === 'starting' && !context7Rechecked) {
      if (context7Settled) recheckContext7();
      else context7Timer = setTimeout(recheckContext7, CONTEXT7_START_TIMEOUT_MS);
      return;
    }
    if (context7Added && !context7?.ready) warnWithoutContext7(`status: ${context7?.state ?? 'not listed'}`);
    startTurn();
  }
  /** Reads the status list once more, after the start ended or its time is over. */
  function recheckContext7() {
    clearTimeout(context7Timer);
    context7Timer = undefined;
    context7Rechecked = true;
    context7 = undefined;
    if (!interruptRequested) requestPage(REQUEST.mcpStatus, null);
  }
  function onServerStartup(params: unknown) {
    const update = record(params);
    if (!context7Added || update?.name !== CONTEXT7.server || update.threadId !== threadId || update.status === 'starting') return;
    context7Settled = true;
    if (context7Timer) recheckContext7();
  }
  function startTurn() {
    collector.initialize(threadId as string);
    send({
      id: REQUEST.turn,
      method: 'turn/start',
      params: {
        threadId,
        input: [{ type: 'text', text: context7?.ready ? withContext7Note(prompt) : prompt, text_elements: [] }],
        effort: options.effort,
      },
    });
  }
  function onTurn(result: Record<string, unknown>) {
    const id = record(result.turn)?.id;
    if (typeof id !== 'string') fail(typed('PROTOCOL_ERROR', 'Codex returned a turn without an ID.'));
    collector.beginTurn(id as string);
    if (interruptRequested) sendInterrupt();
    else if (canSteer) options.onSteerable?.(steer);
  }
  function onResponse(id: unknown, message: Record<string, unknown>) {
    const error = record(message.error);
    if (id === REQUEST.interrupt) {
      // A turn that already ended rejects the interrupt; its completion is authoritative.
      return;
    }
    if (typeof id === 'number' && id >= FIRST_STEER_REQUEST && id < FIRST_STEER_REQUEST + steerRequests) {
      // Refused, for example during a compaction: the message waits for a turn of its own.
      steerAnswers.get(id)?.(!error);
      steerAnswers.delete(id);
      return;
    }
    if (error) {
      const text = typeof error.message === 'string' ? error.message : 'Codex rejected a request.';
      if (id === REQUEST.thread && options.threadId && /no rollout found|not found/i.test(text))
        fail(typed('SESSION_INVALID', 'Codex thread not found.'));
      // A server without these requests (not verified on versions before 0.162) cannot show the turn's tools.
      if (ISOLATION_REQUESTS.includes(id)) fail(isolationFailure(`the server rejected the check (${text.slice(0, 120)}).`));
      const classified = classifyCodexTurnError({ message: text }, 'Codex rejected a request.');
      fail(typed(classified.code, classified.message));
    }
    const result = record(message.result);
    if (!result) fail(typed('PROTOCOL_ERROR', 'Codex returned a response without a result.'));
    if (id === REQUEST.initialize) onInitialized(result as Record<string, unknown>);
    else if (id === REQUEST.config) onConfig(result);
    else if (id === REQUEST.thread) onThread(result as Record<string, unknown>);
    else if (id === REQUEST.features) onFeatures(result);
    else if (id === REQUEST.mcpStatus) onMcpStatus(result);
    else if (id === REQUEST.turn) onTurn(result as Record<string, unknown>);
    else fail(typed('PROTOCOL_ERROR', 'Codex answered an unknown request.'));
  }

  const session: StdinSession = {
    start(opened, input) {
      channel = opened;
      prompt = input;
      send({
        id: REQUEST.initialize,
        method: 'initialize',
        params: {
          clientInfo: { name: BRAND.PACKAGE_NAME, title: BRAND.NAME, version: BRAND.SERVER_VERSION },
          // `excludeTurns` on `thread/resume` is an experimental field.
          capabilities: { experimentalApi: true, requestAttestation: false },
        },
      });
    },
    interrupt(opened) {
      interruptRequested = true;
      // Before the turn exists there is nothing to interrupt; EOF ends the server.
      if (!collector.snapshot().turnId) {
        opened.close();
        return;
      }
      sendInterrupt();
    },
  };

  function line(raw: string) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      fail(typed('PROTOCOL_ERROR', 'Invalid Codex JSON-RPC record.'));
    }
    const message = record(parsed);
    if (!message) fail(typed('PROTOCOL_ERROR', 'Invalid Codex JSON-RPC message.'));
    const msg = message as Record<string, unknown>;
    const hasId = typeof msg.id === 'number' || (typeof msg.id === 'string' && validEventIdentifier(msg.id));
    if (hasId && typeof msg.method === 'string') {
      if (!warnedRequest) {
        warnedRequest = true;
        options.onEvent?.({
          type: 'warning',
          message: `Declined a Codex '${msg.method.slice(0, 64)}' request; ${BRAND.NAME} grants no approvals.`,
        });
      }
      send({
        id: msg.id,
        error: { code: -32601, message: `${BRAND.NAME} runs Codex without approvals and does not answer server requests.` },
      });
      return;
    }
    if (hasId) onResponse(msg.id, msg);
    else if (typeof msg.method === 'string') {
      if (msg.method === 'mcpServer/startupStatus/updated') onServerStartup(msg.params);
      try {
        collector.notify(msg.method, msg.params);
      } finally {
        if (collector.isTerminal()) {
          end();
          channel?.close();
        }
      }
    } else fail(typed('PROTOCOL_ERROR', 'Invalid Codex JSON-RPC message.'));
  }

  return { session, line, onUserMessage, end, resolvedModel: () => resolvedModel };
}
