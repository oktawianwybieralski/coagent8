import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  ListResourcesRequestSchema,
  ListResourceTemplatesRequestSchema,
  ReadResourceRequestSchema,
  RootsListChangedNotificationSchema,
} from '@modelcontextprotocol/sdk/types.js';
import { fileURLToPath } from 'node:url';
import type { Tool, Resource, ResourceTemplate } from '@modelcontextprotocol/sdk/types.js';
import { createProgressReporter } from './progress.js';
import { askForm } from './approval-form.js';
import { chooseWorkspace, deletedSessionWorkspace, type ResolvedWorkspace } from '../workspace/workspace.js';
import { redactDiagnostic } from '../security/redaction.js';
import { COORDINATE_REMOVED } from './tools/delegate.tool.js';
import { ensureHostConsent, HOST_EXECUTION_NOTICE, type HostConsentPrompt } from '../execution/host-consent.js';
import { BRAND } from '../brand.js';
import { CANONICAL_TOOL_NAMES, SERVER_INSTRUCTIONS } from './constants.js';
import { SERVER_ICONS } from '../generated/server-icon.js';
import { doctorToolDefinition, handleDoctor } from './tools/doctor.tool.js';
import {
  sessionToolDefinition,
  cancelToolDefinition,
  handleSession,
  handleCancelSession,
  publicSessionRecord,
} from './tools/session.tool.js';
import { getCanonicalReviewToolDefinition, handleReview } from './tools/review.tool.js';
import { getCanonicalConsultToolDefinition, handleConsult } from './tools/consult.tool.js';
import { getCanonicalDelegateToolDefinition, handleDelegate, type DelegateArguments } from './tools/delegate.tool.js';
import { handleLegacyAlias, isLegacyAlias, legacyAliasToolDefinitions } from './tools/legacy.js';
import { runToolDefinition, handleRun, type RunArguments } from './tools/run.tool.js';
import { issueToolDefinition, handleIssue } from './tools/issue.tool.js';
import { formatExecutionResult, setResultStyle, withWorkspace } from './result.js';
import {
  ToolError,
  errorCodeOf,
  terminalStatusOf,
  type ExecutionBudget,
  type BackendReadContext,
  type MonotonicClock,
  type TaskRole,
} from '../contracts/index.js';
import { createExecutionBudget } from '../execution/runtime/budget.js';
import { listSessions } from '../sessions/session.js';
import { canonicalPath } from '../workspace/identity.js';
import { sanitizeHandle } from '../sessions/identity.js';
import { beginServerActivity } from '../sessions/activity.js';
import { getHistory } from '../sessions/history/index.js';
import type { MoveBounds } from '../sessions/migration/locks.js';
import { openSettledState, openState, state, type OpenStateOptions } from '../sessions/state.js';
import { readTask } from '../sessions/tasks.js';
import type { DelegationTask } from '../sessions/task-record.js';
import { continuedTimeoutMs } from './tools/task-message.js';
import { composeExecutionCancellation, type ConsentPrompt } from '../execution/controller.js';
import { CHECK_APPROVAL_REMEDY, type CheckApprovalPrompt } from '../execution/checks.js';
import { providerForClient, setCallerProvider } from '../execution/routing.js';
import { isValidModelIdentifier } from '../models/identifier.js';
import { resolveExecutionLimits, resolveTurnTimeout } from '../config.js';
import { DEPRECATED_TOOLS_MODE } from '../execution/task.js';
import { assertSessionTakesMode, resolveExecutionMode } from './tools/async-task.js';
import type { ToolArguments } from './arguments.js';
import { withPresentNames } from './old-names.js';

export { SERVER_INSTRUCTIONS };

export type ToolDefinition = Omit<Tool, 'inputSchema' | 'outputSchema'> & {
  inputSchema: { type: string; properties?: Record<string, object>; required?: string[] };
  outputSchema?: { type: string; [key: string]: unknown };
};

const executionNames = new Set<string>([
  CANONICAL_TOOL_NAMES.CONSULT,
  CANONICAL_TOOL_NAMES.REVIEW,
  CANONICAL_TOOL_NAMES.DELEGATE,
  CANONICAL_TOOL_NAMES.ANALYZE,
  CANONICAL_TOOL_NAMES.DEBUG,
  CANONICAL_TOOL_NAMES.IMPLEMENT,
  CANONICAL_TOOL_NAMES.RUN,
]);

/** Opens the state for a resource request, whose error the client shows as it is. */
async function openStateForResource(options: OpenStateOptions): Promise<void> {
  await openState(options).catch((cause: Error) => {
    throw new ToolError(errorCodeOf(cause), redactDiagnostic(cause.message), { cause });
  });
}

function buildToolDefinitionsWithSchemas(tools: ToolDefinition[]): Tool[] {
  return tools.map(tool => {
    // Execution tools declare no outputSchema: their result is markdown only (CONTEXT-001).
    const { outputSchema, ...definition } = tool;

    // The brand icon is declared once, on the server; tools carry no copy of it.
    return {
      ...definition,
      inputSchema: { ...tool.inputSchema, type: 'object' as const, additionalProperties: false },
      ...(outputSchema ? { outputSchema: outputSchema as Tool['outputSchema'] } : {}),
    };
  });
}

/**
 * Canonical domain tools: five of the SURFACE-001 public contract and `delegate` (`DELEGATE-001w`).
 */
export function getCoreCanonicalTools(): ToolDefinition[] {
  return [
    getCanonicalConsultToolDefinition(),
    getCanonicalReviewToolDefinition(),
    getCanonicalDelegateToolDefinition(),
    doctorToolDefinition,
    sessionToolDefinition,
    issueToolDefinition,
  ];
}

/**
 * Legacy tools aliased to consult. They stay callable through 1.0.x (removal planned for v1.1.0)
 * but are not advertised, so their definitions cost no client context.
 */
export function getLegacyAliasTools(): ToolDefinition[] {
  return legacyAliasToolDefinitions();
}

export function getAllCallableToolDefinitions(): Tool[] {
  return buildToolDefinitionsWithSchemas([...getCoreCanonicalTools(), ...getLegacyAliasTools(), cancelToolDefinition, runToolDefinition]);
}

/**
 * Returns the advertised tool definitions: the core tools, for every client.
 */
export function createToolDefinitions(): Tool[] {
  return buildToolDefinitionsWithSchemas(getCoreCanonicalTools());
}

/**
 * Recursive subset of JSON Schema supported by {@link validateToolArguments}.
 *
 * @remarks
 * This describes the validator's supported keywords, not the full JSON Schema
 * specification. Nested properties and array items use the same subset.
 */
export type Schema = {
  type?: string | string[];
  properties?: Record<string, Schema>;
  required?: string[];
  enum?: unknown[];
  items?: Schema;
  minLength?: number;
  minimum?: number;
  maximum?: number;
  additionalProperties?: boolean;
};

export function validateToolArguments(value: unknown, schema: Schema, field = 'arguments'): Record<string, unknown> {
  function validate(v: unknown, s: Schema, name: string): void {
    if (s.enum && !s.enum.includes(v)) throw new ToolError('INPUT_LIMIT', `Invalid ${name}: expected one of ${s.enum.join(', ')}.`);
    const types = Array.isArray(s.type) ? s.type : [s.type];
    if (
      s.type &&
      !types.some(t =>
        t === 'object'
          ? !!v && typeof v === 'object' && !Array.isArray(v)
          : t === 'array'
            ? Array.isArray(v)
            : t === 'integer'
              ? Number.isSafeInteger(v)
              : t === 'null'
                ? v === null
                : typeof v === t,
      )
    )
      throw new ToolError('INPUT_LIMIT', `Invalid ${name}: expected ${types.join(' or ')}.`);
    if (typeof v === 'string' && !v.trim() && s.minLength !== 0)
      throw new ToolError('INPUT_LIMIT', `Invalid ${name}: string must not be empty.`);
    if (typeof v === 'string' && s.minLength && v.length < s.minLength)
      throw new ToolError('INPUT_LIMIT', `Invalid ${name}: string too short.`);
    if (typeof v === 'number' && (!Number.isFinite(v) || (s.minimum != null && v < s.minimum) || (s.maximum != null && v > s.maximum)))
      throw new ToolError('INPUT_LIMIT', `Invalid ${name}: outside allowed range.`);
    if (Array.isArray(v) && s.items) v.forEach((entry, i) => validate(entry, s.items!, `${name}[${i}]`));
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      const obj = v as Record<string, unknown>;
      for (const key of s.required || []) if (obj[key] == null) throw new ToolError('INPUT_LIMIT', `Missing required ${name}.${key}.`);
      for (const [key, entry] of Object.entries(obj)) {
        if (!s.properties?.[key]) {
          if (s.additionalProperties === false) throw new ToolError('INPUT_LIMIT', `Unknown ${name}.${key}.`);
        } else validate(entry, s.properties[key], `${name}.${key}`);
      }
    }
  }
  const args = value ?? {};
  validate(args, schema, field);
  return args as Record<string, unknown>;
}

/** The role whose turns a call of an execution tool starts; the deprecated tools ask for advice. */
function calledRole(name: string, action: unknown): TaskRole {
  if (name === CANONICAL_TOOL_NAMES.DELEGATE) return 'delegate';
  return name === CANONICAL_TOOL_NAMES.REVIEW || (name === CANONICAL_TOOL_NAMES.RUN && action === 'review') ? 'review' : 'consult';
}

/** Bound on the client's answer to roots/list. */
const ROOTS_TIMEOUT_MS = 5000;

/** The task a `send` call names, or null. */
function messagedTask(args: { task_handle?: string }): DelegationTask | null {
  const handle = args.task_handle?.trim();
  return handle ? readTask(handle) : null;
}

export function createServer(options?: { clock?: MonotonicClock; moveBounds?: Partial<MoveBounds> }): Server {
  const serverClock = options?.clock;
  composeExecutionCancellation();
  const server = new Server(
    {
      name: BRAND.SERVER_NAME,
      title: BRAND.NAME,
      version: BRAND.SERVER_VERSION,
      websiteUrl: `https://github.com/${BRAND.GITHUB_OWNER}/${BRAND.GITHUB_REPO}`,
      icons: SERVER_ICONS.map(icon => ({ ...icon, sizes: [...icon.sizes] })),
    },
    // No resources/list_changed notifications are sent, so listChanged is not declared.
    { capabilities: { tools: {}, resources: {} }, instructions: SERVER_INSTRUCTIONS },
  );

  server.oninitialized = () => {
    const client = server.getClientVersion()?.name;
    setCallerProvider(providerForClient(client));
    setResultStyle(client);
  };

  // Client roots are read once per connection and again after the client reports a change.
  let clientRoots: Promise<string[]> | null = null;
  server.setNotificationHandler(RootsListChangedNotificationSchema, async () => {
    clientRoots = null;
  });
  async function workspaceRoots(): Promise<string[] | null> {
    if (!server.getClientCapabilities()?.roots) return null;
    clientRoots ??= server
      .listRoots(undefined, { timeout: ROOTS_TIMEOUT_MS })
      .then(result => result.roots.filter(root => root.uri.startsWith('file:')).map(root => fileURLToPath(root.uri)))
      .catch((cause: unknown) => {
        clientRoots = null;
        throw new ToolError('INPUT_LIMIT', 'Validation Error: The client did not answer roots/list; pass workspace_path.', { cause });
      });
    return clientRoots;
  }
  async function resolveWorkspace(rawPath: string | undefined): Promise<ResolvedWorkspace> {
    return chooseWorkspace(rawPath, rawPath ? null : await workspaceRoots());
  }

  // A model the governance policy asks for runs only after the user approves it in the client
  // (AUD-P1-7). Without form elicitation there is no prompt and the controller refuses it.
  function consentPrompt(signal: AbortSignal, budget: ExecutionBudget): ConsentPrompt | undefined {
    if (!server.getClientCapabilities()?.elicitation?.form) return undefined;
    return async ({ backend, model, reason, offerRemember, budget: taskBudget, abortSignal: reqSignal }) => {
      const answer = await askForm(
        server,
        {
          message: `${BRAND.NAME}: run '${model}' on ${backend}? ${reason}`,
          requestedSchema: {
            type: 'object',
            required: ['approve'],
            properties: {
              approve: { type: 'boolean', title: `Run ${model}`, default: true },
              ...(offerRemember ? { remember: { type: 'boolean', title: `Do not ask again for ${model}`, default: false } } : {}),
            },
          },
        },
        // A short task's budget keeps less for its teardown, so its execution time can end after the call's.
        { name: `approval request for model '${model}'`, signals: [signal, reqSignal, taskBudget?.executionSignal], budget },
      );

      // Only an accepted form with the box checked is consent (CUR-003); a missing field is not.
      const approved = answer.action === 'accept' && answer.content?.approve === true;
      return {
        approved,
        unanswered: answer.action === 'cancel',
        declined: answer.action === 'decline',
        remember: approved && offerRemember && answer.content?.remember === true,
        backend,
        model,
      };
    };
  }

  /** The one-time form for running agents on the host without a sandbox (#211). */
  function hostConsentPrompt(budget: ExecutionBudget): HostConsentPrompt | undefined {
    if (!server.getClientCapabilities()?.elicitation?.form) return undefined;
    return async signal => {
      const answer = await askForm(
        server,
        {
          message: `${BRAND.NAME}: ${HOST_EXECUTION_NOTICE} Allow this from now on?`,
          requestedSchema: {
            type: 'object',
            required: ['approve'],
            properties: { approve: { type: 'boolean', title: 'Run agents on this computer', default: false } },
          },
        },
        { name: 'consent request', signals: [signal], budget },
      );
      // Only an accepted form with the box checked is consent, as for models (CUR-003).
      return {
        approved: answer.action === 'accept' && answer.content?.approve === true,
        declined: answer.action === 'decline',
        unanswered: answer.action === 'cancel',
      };
    };
  }

  /** The form for checks the server would run (`DELEGATE-001f2`); only a checked box approves. */
  function checkApprovalPrompt(budget: ExecutionBudget, purpose: 'delegate' | 'review' = 'delegate'): CheckApprovalPrompt | undefined {
    if (!server.getClientCapabilities()?.elicitation?.form) return undefined;
    return async (checks, signal) => {
      const answer = await askForm(
        server,
        {
          message: `${BRAND.NAME}: ${purpose === 'review' ? "before the review, run these commands with your account's rights, outside any sandbox? They execute the code under review." : "after the worker, run these commands with your account's rights, outside any sandbox? They execute code the worker may have changed."}\n${checks.map(check => `- ${check}`).join('\n')}`,
          requestedSchema: {
            type: 'object',
            required: ['approve'],
            properties: { approve: { type: 'boolean', title: 'Run these commands', default: false } },
          },
        },
        {
          name: 'approval request for these checks',
          signals: [signal],
          budget,
          remedy: `${CHECK_APPROVAL_REMEDY} ${purpose === 'review' ? 'No model turn started.' : 'No worker started.'}`,
        },
      );
      if (answer.action === 'accept') return answer.content?.approve === true ? 'approved' : 'unchecked';
      return answer.action === 'decline' ? 'declined' : 'unanswered';
    };
  }

  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: createToolDefinitions() }));

  // Resources show only the sessions of the connection's workspace (client root or server
  // directory), the same scope the session tool enforces.
  server.setRequestHandler(ListResourcesRequestSchema, async () => {
    let sessions: ReturnType<typeof listSessions> = [];
    // A client can list resources by itself, so this moves no data; a read of one tells why there are no sessions.
    if (await openSettledState()) {
      try {
        sessions = listSessions((await resolveWorkspace(undefined)).path);
      } catch (err) {
        // Without one workspace (several roots, or a home-directory launch) only the index is listed.
        if (!(err instanceof ToolError && err.code === 'INPUT_LIMIT') && !state().isStoreFailure(err)) throw err;
      }
    }
    const resources: Resource[] = [
      {
        uri: 'coagent8://sessions',
        name: 'Active Sessions',
        description: 'List of active CoAgent8 conversation sessions with metadata and turn state.',
        mimeType: 'application/json',
      },
      ...sessions.map(s => ({
        uri: `coagent8://sessions/${s.sessionHandle}/history`,
        name: `Session History: ${s.sessionHandle}`,
        description: `Durable conversation event history for session ${s.sessionHandle} (${s.backend}).`,
        mimeType: 'application/json',
      })),
    ];
    return { resources };
  });

  server.setRequestHandler(ListResourceTemplatesRequestSchema, async () => {
    const resourceTemplates: ResourceTemplate[] = [
      {
        uriTemplate: 'coagent8://sessions/{id}/history',
        name: 'Session History',
        description: 'Durable event log history for a specific session handle.',
        mimeType: 'application/json',
      },
    ];
    return { resourceTemplates };
  });

  server.setRequestHandler(ReadResourceRequestSchema, async (request, extra) => {
    await openStateForResource({ abortSignal: extra.signal, bounds: options?.moveBounds });
    const uri = request.params.uri;
    const workspace = (await resolveWorkspace(undefined)).path;
    if (uri === 'coagent8://sessions') {
      const sessions = listSessions(workspace).map(publicSessionRecord);
      return {
        contents: [
          {
            uri,
            mimeType: 'application/json',
            text: JSON.stringify(sessions),
          },
        ],
      };
    }

    const match = uri.match(/^coagent8:\/\/sessions\/([^/]+)\/history$/);
    if (match) {
      const handle = match[1];
      if (!sanitizeHandle(handle)) throw new Error(`Invalid session handle in URI: ${handle}`);
      const h = await getHistory(handle);
      if (!h || h.workspace !== canonicalPath(workspace)) throw new Error(`Session history not found in this workspace: ${handle}`);
      return {
        contents: [
          {
            uri,
            mimeType: 'application/json',
            text: JSON.stringify(h),
          },
        ],
      };
    }

    throw new Error(`Resource not found: ${uri}`);
  });

  server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
    const name = request.params.name;
    const progress = createProgressReporter(server, request.params._meta?.progressToken);
    let budget: ExecutionBudget | undefined;
    let endActivity: (() => void) | undefined;
    let messaged: DelegationTask | null = null;
    try {
      const definition = getAllCallableToolDefinitions().find(tool => tool.name === name);
      if (!definition) throw new ToolError('INPUT_LIMIT', `Unknown tool: ${name}`);
      // The tool schemas validate each declared primitive/array field here;
      // handlers receive the corresponding narrowed contributor type.
      // A removed argument is refused with its replacement, not as an unknown one (#212).
      if (
        name === CANONICAL_TOOL_NAMES.DELEGATE &&
        (request.params.arguments as Record<string, unknown> | undefined)?.coordinate !== undefined
      ) {
        throw new ToolError('INPUT_LIMIT', COORDINATE_REMOVED);
      }
      const schema = definition.inputSchema as Schema;
      const named = withPresentNames(name, request.params.arguments, (parameter, value, field) =>
        validateToolArguments(value, schema.properties![parameter], field),
      );
      const args = validateToolArguments(named, schema) as ToolArguments;
      const isSessionSend = name === CANONICAL_TOOL_NAMES.SESSION && args.action === 'send';
      const isIssue = name === CANONICAL_TOOL_NAMES.ISSUE || (name === CANONICAL_TOOL_NAMES.RUN && args.action === 'issue');
      const startsTurns = isSessionSend || (executionNames.has(name) && !isIssue);
      // Refused here, before anything is reserved, when no activity file can show the turn (#379).
      endActivity = beginServerActivity({ required: startsTurns });
      // State that cannot be used is reported here, before a consent form or a turn. A readiness check and a bug
      // report need no state, and have to work when it cannot be opened.
      if (name !== CANONICAL_TOOL_NAMES.DOCTOR && !isIssue) await openState({ abortSignal: extra.signal, bounds: options?.moveBounds });

      switch (name) {
        case CANONICAL_TOOL_NAMES.DOCTOR:
          return await handleDoctor(args as { backend?: string; detail?: string; scope?: string }, extra.signal);
        case CANONICAL_TOOL_NAMES.ISSUE:
          return await handleIssue(args);
        case CANONICAL_TOOL_NAMES.CANCEL:
          return await handleCancelSession(args);
        case CANONICAL_TOOL_NAMES.SESSION: {
          // Before any workspace is resolved: without workspace_path, cancel stays unscoped, as the
          // handle alone identifies the turn.
          if (args.action === 'cancel') return await handleSession(args);
          // Sessions of a deleted directory can still be listed, read and closed; action send
          // starts a turn and refuses a deleted workspace via resolveWorkspace below (#330).
          if (!isSessionSend) {
            const deleted = deletedSessionWorkspace(args.workspace_path);
            if (deleted) return await handleSession(args, deleted);
          }
          break;
        }
      }
      if (!startsTurns) {
        const { path: cwd } = await resolveWorkspace(args.workspace_path as string | undefined);
        // The issue action returns a bug report, not an execution result.
        return name === CANONICAL_TOOL_NAMES.RUN ? await handleRun(args, cwd, extra.signal, progress) : await handleSession(args, cwd);
      }
      const role = calledRole(name, args.action);
      const isDeprecated = name === CANONICAL_TOOL_NAMES.RUN || isLegacyAlias(name);
      const mode = isSessionSend ? 'async' : resolveExecutionMode(args.mode ?? (isDeprecated ? DEPRECATED_TOOLS_MODE : undefined), role);
      // A continued task keeps the timeout it was started with, so this call's budget must not cut it (#330).
      if (isSessionSend) messaged = messagedTask(args as { task_handle?: string });
      const requestedMs = isSessionSend ? continuedTimeoutMs(messaged) : args.timeout_ms;
      const resolvedTimeoutMs = resolveTurnTimeout(mode, requestedMs, resolveExecutionLimits());
      budget = createExecutionBudget({
        totalBudgetMs: resolvedTimeoutMs,
        parentSignal: extra.signal,
        clock: serverClock,
      });
      const workspace = await resolveWorkspace(args.workspace_path as string | undefined);
      const cwd = workspace.path;
      // Before the first form: the user is not asked about a call that cannot run.
      assertSessionTakesMode(mode, role, args.session_handle, cwd);
      const readContext: BackendReadContext = {
        abortSignal: budget.executionSignal,
        budget,
        timeoutMs: budget.remainingExecutionMs(),
      };
      const consent = { askConsent: consentPrompt(extra.signal, budget) };
      const execOptions = { ...consent, budget, context: readContext, ...(serverClock ? { clock: serverClock } : {}) };
      // Every call that can start a model turn needs the user's consent to run agents on the host (#211).
      await ensureHostConsent(hostConsentPrompt(budget), extra.signal);
      switch (name) {
        case CANONICAL_TOOL_NAMES.SESSION:
          return withWorkspace(
            await handleSession(args, cwd, {
              abortSignal: extra.signal,
              ...execOptions,
              clientName: server.getClientVersion()?.name,
              askChecks: checkApprovalPrompt(budget, messaged?.role === 'review' ? 'review' : 'delegate'),
            }),
            workspace,
          );
        case CANONICAL_TOOL_NAMES.RUN:
          return withWorkspace(await handleRun(args, cwd, extra.signal, progress, execOptions), workspace);
        case CANONICAL_TOOL_NAMES.REVIEW:
          return withWorkspace(
            await handleReview(name, args, cwd, extra.signal, progress, {
              ...execOptions,
              clientName: server.getClientVersion()?.name,
              askChecks: checkApprovalPrompt(budget, 'review'),
            }),
            workspace,
          );
        case CANONICAL_TOOL_NAMES.CONSULT:
          return withWorkspace(
            await handleConsult(name, args, cwd, extra.signal, progress, {
              ...execOptions,
              clientName: server.getClientVersion()?.name,
            }),
            workspace,
          );
        case CANONICAL_TOOL_NAMES.DELEGATE:
          // The schema validated `scope` and `checks` as string lists.
          return withWorkspace(
            await handleDelegate(args as unknown as DelegateArguments, cwd, extra.signal, progress, {
              ...execOptions,
              clientName: server.getClientVersion()?.name,
              askChecks: checkApprovalPrompt(budget),
            }),
            workspace,
          );
        case CANONICAL_TOOL_NAMES.ANALYZE:
        case CANONICAL_TOOL_NAMES.DEBUG:
        case CANONICAL_TOOL_NAMES.IMPLEMENT:
          return withWorkspace(await handleLegacyAlias(name, args, cwd, extra.signal, progress, execOptions), workspace);
        default:
          throw new ToolError('INPUT_LIMIT', `Unknown tool: ${name}`);
      }
    } catch (err) {
      const message = redactDiagnostic((err as Error).message);
      const raw = request.params.arguments;
      const isSessionSendError = name === CANONICAL_TOOL_NAMES.SESSION && raw?.action === 'send';
      if (executionNames.has(name) || isSessionSendError) {
        const provider = typeof raw?.backend === 'string' && ['codex', 'agy', 'claude'].includes(raw.backend) ? raw.backend : null;
        const code = errorCodeOf(err);
        // A call refused before launch names the model the caller asked for, not "provider default".
        const requestedModel = typeof raw?.model === 'string' && isValidModelIdentifier(raw.model) ? raw.model : undefined;
        const elapsedMs = budget
          ? typeof budget.elapsedMs === 'function'
            ? budget.elapsedMs()
            : Math.max(0, Math.round(budget.totalBudgetMs - budget.remainingTotalMs()))
          : 0;
        return formatExecutionResult(
          provider,
          {
            status: terminalStatusOf(code),
            isError: true,
            output: '',
            ...(requestedModel ? { model: requestedModel } : {}),
            truncated: false,
            continuationAvailable: false,
            error: { code, message, retryable: false },
          },
          '',
          sanitizeHandle(typeof raw?.session_handle === 'string' ? raw.session_handle : null),
          { turn: 0, toolCount: 0, durationMs: elapsedMs, totalMs: elapsedMs, historyAvailable: false },
          {
            requireEnvelope: calledRole(name, raw?.action) === 'review' || messaged?.role === 'review',
          },
        );
      }
      const typed = name === CANONICAL_TOOL_NAMES.SESSION || name === CANONICAL_TOOL_NAMES.CANCEL;
      const text = typed ? `Error [${errorCodeOf(err)}]: ${message}` : `${BRAND.NAME}: ${message}`;
      return { isError: true, content: [{ type: 'text', text }] };
    } finally {
      endActivity?.();
      budget?.dispose();
      progress.close();
    }
  });
  return server;
}
