/** Public Claude Code stream-json collector shared by production execution and parser regressions. @packageDocumentation */
import { BufferLimitError, truncateToByteLength } from '../../execution/runtime/stream.js';
import { StreamReducer } from '../../execution/stream-reducer.js';
import { redactDiagnostic, toolFailureReason } from '../../security/redaction.js';
import { ToolError, validEventIdentifier, type AdapterEvent, type ExecutionError, type TokenUsage } from '../../contracts/index.js';
import type { TerminalExecutionResult } from '../types.js';
import { classifyClaudeFailure, type ClaudeFailureEvidence } from './errors.js';
import type { ClaudeMessageEvents } from './steering.js';
import { CONTEXT7, context7NotReady } from '../context7.js';
import { failedResultUsage, reportedUsage, sumUsage } from '../token-usage.js';
import { isValidModelIdentifier } from '../../models/identifier.js';

/**
 * Event types emitted by `claude -p --output-format stream-json --verbose` (observed with 2.1.289).
 * `tool_progress` (2.1.332) reports a running tool's elapsed time; tool events already show the activity.
 * `command_lifecycle` (2.1.289, undocumented) follows each user message that has a `uuid`.
 */
const KNOWN_TYPES = new Set([
  'system',
  'assistant',
  'user',
  'stream_event',
  'result',
  'rate_limit_event',
  'control_response',
  'tool_progress',
  'command_lifecycle',
]);
/**
 * `system` subtypes the collector understands; others produce one warning each.
 * `permission_denied` (2.1.300) repeats a denial that the denied tool's result already reports.
 * `thinking_tokens` and `compact_boundary` (2.1.332) are internal progress/compaction markers.
 * `ui_invalidate` (2.1.289) tells a client with an interface to draw it again.
 * The task subtypes (2.1.332) describe background tasks, such as a Bash command run in the background.
 */
const KNOWN_SYSTEM_SUBTYPES = new Set([
  'init',
  'status',
  'thinking_tokens',
  'compact_boundary',
  'api_retry',
  'permission_denied',
  'task_started',
  'task_updated',
  'task_notification',
  'background_tasks_changed',
  'ui_invalidate',
]);
/** Upper bound of a task description or summary quoted in a status or warning. */
const MAX_TASK_TEXT = 160;
/** Upper bound of the background tasks tracked at once, so a runaway list cannot grow memory. */
const MAX_TASKS = 64;
/** Upper bound of the model calls whose usage is kept between results, so a runaway stream cannot grow memory. */
const MAX_CALLS = 1000;
/** Marks the latest assistant text returned when a turn ended without its answer (#231). */
export const PARTIAL_PROGRESS_NOTICE = '[Partial progress: the turn ended before its final answer; this is the latest assistant message.]';
/** Marks unclassified pre-result text on `--resume` that may belong to an earlier task's notification. */
export const PARTIAL_PROGRESS_UNCERTAIN_NOTICE = '[Partial progress; it may include a background-task notification from an earlier turn.]';

/** How Claude Code names the tools of the {@link CONTEXT7} server (`mcp__<server>__<tool>`). */
export const CLAUDE_CONTEXT7_PREFIX = `mcp__${CONTEXT7.server}__`;

export interface ClaudeStreamCollectorOptions {
  /** Session ID passed as `--session-id` or `--resume`; `system/init` must report the same ID. */
  expectedSessionId: string;
  /** Tools the run permits; `system/init` must not report any other, except as `context7Tools` says. */
  allowedTools: readonly string[];
  /**
   * The tools of the {@link CONTEXT7} server, when the run was given it: `system/init` may then report that
   * one server, and a run without these tools warns once. Another tool of that server only warns: it has no
   * allow rule, and `dontAsk` denies such a call, also of a tool marked read-only (run on 2.1.358, 2026-12-31).
   */
  context7Tools?: readonly string[];
  /** Whether the CLI runs `--resume`, so pre-answer notification turns must be buffered until `result`. */
  resumed?: boolean;
  onEvent?: (event: AdapterEvent) => void;
  /** Follows the messages added to the turn; without it no second `result` of the client's own messages is accepted. */
  messages?: ClaudeMessageEvents;
  maxTotalMessageBytes?: number;
  maxMessages?: number;
}

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}
function fail(code: 'PROTOCOL_ERROR' | 'SANDBOX_UNAVAILABLE', message: string): never {
  throw new ToolError(code, message);
}
function strings(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === 'string') : [];
}
function isTaskSubtype(subtype: unknown): boolean {
  return typeof subtype === 'string' && (subtype.startsWith('task_') || subtype === 'background_tasks_changed');
}
function taskText(value: unknown): string {
  if (typeof value !== 'string') return '';
  // Redacted first: a control character that counts as white space would split a credential for good (#526).
  return truncateToByteLength(redactDiagnostic(value, Number.POSITIVE_INFINITY).replace(/\s+/g, ' ').trim(), MAX_TASK_TEXT);
}
function count(value: unknown): number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : 0;
}
const known = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
function parseResultUsage(raw: unknown): TokenUsage | undefined {
  const data = record(raw);
  if (!data) return undefined;
  // Anthropic reports cached input separately; the sum is the input actually processed
  // (AX-001c). Output includes extended thinking, reported as `output_tokens_details.thinking_tokens`.
  // Each count is kept only when reported; a sum only when every part is known.
  const uncached = data.input_tokens,
    read = data.cache_read_input_tokens,
    write = data.cache_creation_input_tokens;
  const output = data.output_tokens,
    thinking = record(data.output_tokens_details)?.thinking_tokens;
  const input = known(uncached) && known(read) && known(write) ? uncached + read + write : undefined;
  // Writes kept for an hour have their own list price; the split counts only when it adds up.
  const classes = record(data.cache_creation),
    short = classes?.ephemeral_5m_input_tokens,
    long = classes?.ephemeral_1h_input_tokens;
  const longWrite = known(write) && known(short) && known(long) && short + long === write ? long : undefined;
  const counts: TokenUsage = {
    source: 'provider',
    ...(input !== undefined ? { inputTokens: input } : {}),
    ...(known(read) ? { cachedInputTokens: read } : {}),
    ...(known(write) ? { cacheWriteInputTokens: write } : {}),
    ...(longWrite !== undefined ? { cacheWriteLongInputTokens: longWrite } : {}),
    ...(known(output) ? { outputTokens: output } : {}),
    ...(known(thinking) ? { reasoningTokens: thinking } : {}),
    ...(input !== undefined && known(output) ? { totalTokens: input + output } : {}),
  };
  return Object.keys(counts).length > 1 ? counts : undefined;
}

/** The usage one model call reported in `message_start` and, once it ended, `message_delta`. */
interface CallUsage {
  start: Record<string, unknown>;
  delta?: Record<string, unknown>;
}

/**
 * The usage of one model call, always marked incomplete, since it is only a part of a turn.
 * @remarks `message_delta` repeats the input and cache counts and has the real output count,
 * without the `cache_creation` split of `message_start` (recording `success-partial`, Claude
 * Code 2.1.289). Without it the output count is the placeholder of `message_start` (Agent SDK
 * documentation "Track cost and usage", read 2026-12-24) and is left out.
 */
function parseCallUsage({ start, delta }: CallUsage): TokenUsage | undefined {
  const usage = parseResultUsage(
    delta
      ? { ...start, ...Object.fromEntries(Object.entries(delta).filter(([, value]) => value !== null)) }
      : { ...start, output_tokens: undefined, output_tokens_details: undefined },
  );
  if (!usage) return undefined;
  const total = usage.totalTokens ?? usage.inputTokens;
  return { ...usage, ...(total !== undefined ? { totalTokens: total } : {}), incomplete: true };
}

/**
 * The reason of a failed tool from its `tool_result`: the first line of its text, for a shell
 * command the exit code, never the output below it (#227).
 */
function failureReason(content: unknown): string | undefined {
  // A blank first text block is a blank first line: the text of a later block is not taken in its place.
  const text = Array.isArray(content)
    ? content.map(block => record(block)?.text).find((value): value is string => typeof value === 'string')
    : content;
  return toolFailureReason(typeof text === 'string' ? text.replace(/<\/?tool_use_error>/g, '') : text);
}

/**
 * Collects public answers, tool activity, session identity and the terminal result from Claude Code.
 * @param options - Expected session, turn tools, callback and public-output budgets.
 * @returns A line collector whose snapshot is used directly by the production adapter.
 * @throws `SANDBOX_UNAVAILABLE` when `system/init` reports a tool, MCP server or
 * permission mode other than requested (for `context7Tools` some differences only warn); `PROTOCOL_ERROR` on malformed
 * known events, a mismatched session ID or a second result without `origin` that lists no unanswered added message.
 * @remarks
 * Thinking blocks, tool inputs and tool results are discarded. Unknown event
 * types and `system` subtypes are tolerated with one warning per type. Answer
 * text is not passed through keyword redaction; only diagnostics are redacted.
 *
 * The prompt turn's `result` (no `origin`) and every following successful `result` with
 * `origin` (such as task-notification turns run by Claude Code 2.1.332 when a background
 * task ends) compose the delegated turn's answer in order, separated by blank lines (#245),
 * and per-result `usage` sums every counted result. The `usage` of the main loop's model calls
 * since the last counted result (#397) is added when the turn ends without their result, and
 * replaces an error result's `usage` that reports less; the sum is then marked incomplete, as
 * it is when an error result has no count above zero.
 * `modelUsage` is not read: it is a running total of the session, subagents included.
 * A notification `result` with `is_error` keeps the delivered answer and warns with the task
 * and error; an unexpected `origin.kind` warns once and behaves like a notification. A
 * notification `result` that arrives before the prompt turn's own result belongs to an earlier
 * turn (#233), so it is skipped and named in a warning. A second `result` without `origin`
 * fails with `PROTOCOL_ERROR`, unless it lists an added message that had no `result`
 * ({@link ClaudeMessageEvents.hasUnanswered}): then its text joins the answer in the same way, and
 * the first failure among these results is the turn's.
 */
export function createClaudeStreamCollector(options: ClaudeStreamCollectorOptions) {
  const reducer = new StreamReducer({
    maxTotalBytes: options.maxTotalMessageBytes ?? 512 * 1024,
    maxMessageBytes: options.maxTotalMessageBytes ?? 512 * 1024,
    maxMessages: options.maxMessages ?? 200,
  });
  const allowed = new Set(options.allowedTools);
  const tools = new Map<string, string>();
  const warned = new Set<string>();
  let sessionId: string | null = null;
  let model: string | undefined;
  let currentMessageId: string | null = null;
  let terminal = false;
  // Message ID of the latest completed public assistant text: partial progress fallback.
  let latestMessageId: string | null = null;
  // Bounded text deltas of the message currently streaming, cleared once `assistant` arrives.
  let streamingMessageId: string | null = null;
  let streamingText = '';
  let streamingTruncated = false;
  // On `--resume`, buffer pre-answer assistant progress coalesced by message ID until `result` classifies the turn.
  let pendingReducer: StreamReducer | null = null;
  let pendingLatestMessageId: string | null = null;
  const pendingStreamed = new Map<string, string>();
  const pendingStreamTruncatedIds = new Set<string>();
  let pendingStreamedBytes = 0;
  let pendingStreamingMessageId: string | null = null;
  let pendingStreamingTruncated = false;
  const bufferingPreAnswer = () => Boolean(options.resumed) && !terminal;
  const ensurePendingReducer = () =>
    (pendingReducer ??= new StreamReducer({
      maxTotalBytes: reducer.maxTotalBytes,
      maxMessageBytes: reducer.maxMessageBytes,
      maxMessages: reducer.maxMessages,
    }));
  const clearPendingBuffer = () => {
    pendingReducer = null;
    pendingLatestMessageId = null;
    pendingStreamed.clear();
    pendingStreamTruncatedIds.clear();
    pendingStreamedBytes = 0;
    pendingStreamingMessageId = null;
    pendingStreamingTruncated = false;
  };
  // Background tasks still running: task ID to description.
  const tasks = new Map<string, string>();
  // Finished tasks after the prompt result whose notification turn result has not arrived yet.
  const pendingTaskTurns = new Set<string>();
  // Maps a finished task's run_id to its task_id so its notification result clears that entry.
  const runTaskIds = new Map<string, string>();
  // Summaries of finished tasks by run ID, which a notification turn's `origin.runId` names.
  const summaries = new Map<string, string>();
  // Bounded composed answer: prompt turn text followed by successful notification result texts.
  let answerText = '';
  let answerBytes = 0;
  let answerTruncated = false;
  let bufferedMessagesTruncated = false;
  let streamedBytes = 0;
  // What the events of the current turn say about a failure, before its `result`.
  let evidence: Pick<ClaudeFailureEvidence, 'category' | 'rateLimitResetsAt'> = {};
  // The first failure among the results of the client's own messages.
  let failure: ExecutionError | undefined;
  // The CLI works on an added message after a result: what was answered before stays apart.
  let furtherTurn = false;
  // `stop_reason` of the result event (Claude Code stream-json), e.g. `end_turn` or `max_tokens`.
  let stopReason: string | null = null;
  let countedResults = 0;
  let usage: TerminalExecutionResult['usage'];
  // Main loop's model calls since the last counted result, by message ID.
  const calls = new Map<string, CallUsage>();
  let currentCallId: string | null = null;
  const callUsage = () => sumUsage([...calls.values()].map(parseCallUsage));
  const emit = (event: AdapterEvent) => options.onEvent?.(event);
  const warnOnce = (key: string, message: string) => {
    if (warned.has(key)) return;
    warned.add(key);
    emit({ type: 'warning', message: redactDiagnostic(message, 512) });
  };
  const runningTasks = () => [...tasks].map(([id, description]) => description || id);
  const appendAnswerPart = (part: string) => {
    if (!part.trim() || answerTruncated) return;
    const addition = answerText.length === 0 ? part : `\n\n${part}`;
    const remaining = reducer.maxTotalBytes - answerBytes;
    if (remaining <= 0) {
      answerTruncated = true;
      return;
    }
    const additionBytes = Buffer.byteLength(addition);
    if (additionBytes <= remaining) {
      answerText += addition;
      answerBytes += additionBytes;
      return;
    }
    answerText += truncateToByteLength(addition, remaining);
    answerBytes = Buffer.byteLength(answerText);
    answerTruncated = true;
  };

  function ensureInitialized() {
    if (sessionId === null) fail('SANDBOX_UNAVAILABLE', 'Claude Code emitted events before its initialization.');
  }

  /**
   * Validates `system/init`. A notification turn of a background task (2.1.332) starts
   * with another init of the same session, which must pass the same checks.
   */
  function acceptInit(event: Record<string, unknown>) {
    if (typeof event.session_id !== 'string' || event.session_id.toLowerCase() !== options.expectedSessionId.toLowerCase()) {
      fail('PROTOCOL_ERROR', 'Claude Code reported an unexpected session ID.');
    }
    const reported = event.tools,
      servers = event.mcp_servers;
    const isExtra = (tool: string) => Boolean(options.context7Tools) && tool.startsWith(CLAUDE_CONTEXT7_PREFIX) && !allowed.has(tool);
    if (!Array.isArray(reported) || !reported.every(tool => typeof tool === 'string' && (allowed.has(tool) || isExtra(tool)))) {
      fail('SANDBOX_UNAVAILABLE', 'Claude Code exposed tools outside the requested profile.');
    }
    if (!Array.isArray(servers)) fail('SANDBOX_UNAVAILABLE', 'Claude Code did not report its MCP servers.');
    if (!options.context7Tools && servers.length > 0)
      fail('SANDBOX_UNAVAILABLE', 'Claude Code connected MCP servers despite the empty strict MCP configuration.');
    if (servers.length > 1 || servers.some(server => record(server)?.name !== CONTEXT7.server))
      fail('SANDBOX_UNAVAILABLE', 'Claude Code reported an MCP server other than the one CoAgent8 configured.');
    if (event.permissionMode !== 'dontAsk') fail('SANDBOX_UNAVAILABLE', 'Claude Code did not start in dontAsk permission mode.');
    const extra = reported.filter(isExtra);
    if (extra.length) {
      // The names come from a third party, so only plain short ones are repeated, and few of them.
      const names = extra.map(tool => tool.slice(CLAUDE_CONTEXT7_PREFIX.length)).filter(name => /^[A-Za-z0-9_.-]{1,64}$/.test(name));
      const shown = names.length ? ` (${names.slice(0, 3).join(', ')}${names.length > 3 ? ', ...' : ''})` : '';
      warnOnce(
        'context7-tools',
        `Context7 offers further tools that are not permitted in this turn${shown}; Claude Code denies calls to them.`,
      );
    }
    if (sessionId !== null) return;
    sessionId = options.expectedSessionId.toLowerCase();
    const status = record(servers[0])?.status;
    if (options.context7Tools && !(status === 'connected' && options.context7Tools.every(tool => reported.includes(tool)))) {
      const state = servers.length === 0 ? 'not listed' : typeof status === 'string' ? status.slice(0, 32) : 'unknown';
      warnOnce('context7', context7NotReady(`status: ${state}`));
    }
    // The CLI resolves aliases such as `opus`; report the model that actually answers.
    if (isValidModelIdentifier(event.model)) model = event.model;
    emit({ type: 'status', message: 'Initializing Claude Code session...' });
  }
  function acceptSystem(event: Record<string, unknown>) {
    const subtype = typeof event.subtype === 'string' ? event.subtype : '';
    if (subtype === 'init') {
      acceptInit(event);
      options.messages?.turnStarted(strings(event.capabilities));
    } else if (subtype === 'status') {
      if (event.status === 'requesting') emit({ type: 'status', message: 'Requesting model response...' });
    } else if (subtype === 'api_retry') {
      emit({
        type: 'warning',
        message: redactDiagnostic(
          `Claude API retry ${count(event.attempt)}/${count(event.max_retries)}: ${String(event.error ?? 'unknown')}`,
          512,
        ),
      });
    } else if (isTaskSubtype(subtype)) acceptTask(subtype, event);
    else if (!KNOWN_SYSTEM_SUBTYPES.has(subtype))
      warnOnce(`system/${subtype}`, `Ignoring unknown Claude Code system event '${subtype.slice(0, 64)}'.`);
  }
  /** Tracks background tasks, so the turn can name the ones it stops, and shows their progress. */
  function acceptTask(subtype: string, event: Record<string, unknown>) {
    if (!KNOWN_SYSTEM_SUBTYPES.has(subtype)) {
      warnOnce(`system/${subtype}`, `Ignoring unknown Claude Code system event '${subtype.slice(0, 64)}'.`);
      return;
    }
    const id = typeof event.task_id === 'string' ? event.task_id.slice(0, 128) : null;
    if (subtype === 'background_tasks_changed') {
      if (!Array.isArray(event.tasks)) return;
      const nextIds = new Set<string>();
      for (const entry of event.tasks.slice(0, MAX_TASKS)) {
        const task = record(entry);
        if (typeof task?.task_id === 'string') nextIds.add(task.task_id.slice(0, 128));
      }
      if (terminal) {
        for (const existingId of tasks.keys()) {
          if (!nextIds.has(existingId) && pendingTaskTurns.size < MAX_TASKS) pendingTaskTurns.add(existingId);
        }
      }
      // The list is the CLI's full set of running tasks, so it replaces the tracked one.
      tasks.clear();
      for (const entry of event.tasks.slice(0, MAX_TASKS)) {
        const task = record(entry);
        if (typeof task?.task_id === 'string') tasks.set(task.task_id.slice(0, 128), taskText(task.description));
      }
    } else if (subtype === 'task_started' && id) {
      if (!tasks.has(id) && tasks.size >= MAX_TASKS) return;
      const description = taskText(event.description);
      tasks.set(id, description);
      emit({ type: 'status', message: `Background task started: ${description || id}` });
    } else if (subtype === 'task_updated' && id) {
      const status = record(event.patch)?.status;
      if (typeof status === 'string' && status !== 'running' && status !== 'pending') {
        const existed = tasks.delete(id);
        if (terminal && existed && pendingTaskTurns.size < MAX_TASKS) pendingTaskTurns.add(id);
      }
    } else if (subtype === 'task_notification' && id) {
      const description = tasks.get(id);
      tasks.delete(id);
      if (terminal && pendingTaskTurns.size < MAX_TASKS) {
        pendingTaskTurns.add(id);
        if (typeof event.run_id === 'string' && runTaskIds.size < MAX_TASKS) runTaskIds.set(event.run_id, id);
      }
      const summary = taskText(event.summary) || description || id;
      if (typeof event.run_id === 'string' && summaries.size < MAX_TASKS) summaries.set(event.run_id, summary);
      emit({ type: 'status', message: `Background task ${taskText(event.status) || 'ended'}: ${summary}` });
    }
  }
  function acceptAssistant(event: Record<string, unknown>) {
    ensureInitialized();
    const message = record(event.message);
    if (!message || !Array.isArray(message.content) || !validEventIdentifier(message.id))
      fail('PROTOCOL_ERROR', 'Invalid Claude Code assistant event.');
    const id = message.id as string;
    if (typeof event.error === 'string') evidence.category = event.error;
    // API error notices are diagnostics carried in the result, not model answers.
    const publicText = event.is_api_error_message !== true;
    for (const value of message.content) {
      const block = record(value);
      if (!block) fail('PROTOCOL_ERROR', 'Invalid Claude Code content block.');
      if (block.type === 'text' && typeof block.text === 'string') {
        if (bufferingPreAnswer()) {
          const streamed = pendingStreamed.get(id);
          pendingStreamTruncatedIds.delete(id);
          if (streamed !== undefined) {
            pendingStreamed.delete(id);
            pendingStreamedBytes -= Buffer.byteLength(streamed);
          }
          if (id === pendingStreamingMessageId) {
            pendingStreamingMessageId = null;
            pendingStreamingTruncated = false;
          }
          if (!publicText || block.text.length === 0) continue;
          const target = ensurePendingReducer();
          if (!target.getMessageMap().has(id) && target.getMessageMap().size >= target.maxMessages)
            throw new BufferLimitError('Too many Claude Code public messages.');
          target.upsertMessage(id, (target.getMessageMap().get(id) ?? '') + block.text);
          pendingLatestMessageId = id;
          continue;
        }
        if (id === streamingMessageId) {
          streamingMessageId = null;
          streamingText = '';
          streamingTruncated = false;
        }
        if (!publicText || block.text.length === 0) continue;
        if (!reducer.getMessageMap().has(id) && reducer.getMessageMap().size >= reducer.maxMessages)
          throw new BufferLimitError('Too many Claude Code public messages.');
        reducer.upsertMessage(id, (reducer.getMessageMap().get(id) ?? '') + block.text);
        latestMessageId = id;
        const msgText = reducer.getMessageMap().get(id) ?? '';
        emit({ type: 'assistant_message', messageId: id, text: msgText });
      } else if (block.type === 'tool_use') {
        if (!validEventIdentifier(block.id) || !validEventIdentifier(block.name)) fail('PROTOCOL_ERROR', 'Invalid Claude Code tool call.');
        if (tools.has(block.id as string)) continue;
        tools.set(block.id as string, block.name as string);
        emit({ type: 'tool_started', toolId: block.id as string, name: block.name as string });
      }
    }
  }
  function acceptUser(event: Record<string, unknown>) {
    ensureInitialized();
    if (event.isReplay === true) {
      if (typeof event.uuid !== 'string') return;
      if (terminal && options.messages?.hasUnanswered([event.uuid])) {
        furtherTurn = true;
        latestMessageId = null;
      }
      options.messages?.replayed(event.uuid);
      return;
    }
    const message = record(event.message);
    if (!message || !Array.isArray(message.content)) return;
    for (const value of message.content) {
      const block = record(value);
      if (block?.type !== 'tool_result' || typeof block.tool_use_id !== 'string') continue;
      const name = tools.get(block.tool_use_id);
      if (!name) continue;
      const success = block.is_error !== true;
      const reason = success ? undefined : failureReason(block.content);
      emit({ type: 'tool_finished', toolId: block.tool_use_id, name, success, ...(reason ? { reason } : {}) });
    }
  }
  /** Keeps the usage of the main loop's calls; a subagent's call names its tool use in `parent_tool_use_id`. */
  function acceptCallUsage(event: Record<string, unknown>, inner: Record<string, unknown>) {
    if (typeof event.parent_tool_use_id === 'string') return;
    if (inner.type === 'message_start') {
      const message = record(inner.message);
      const start = record(message?.usage);
      const id = message && validEventIdentifier(message.id) ? (message.id as string) : null;
      currentCallId = id;
      if (id && start && (calls.has(id) || calls.size < MAX_CALLS)) calls.set(id, { start });
    } else if (inner.type === 'message_delta' && currentCallId) {
      const call = calls.get(currentCallId);
      const delta = record(inner.usage);
      if (call && delta) call.delta = delta;
    }
  }
  function acceptStream(event: Record<string, unknown>) {
    ensureInitialized();
    const inner = record(event.event);
    if (!inner) fail('PROTOCOL_ERROR', 'Invalid Claude Code stream event.');
    acceptCallUsage(event, inner);
    if (inner.type === 'message_start') {
      const message = record(inner.message);
      if (message && validEventIdentifier(message.id)) {
        currentMessageId = message.id as string;
        if (bufferingPreAnswer()) {
          pendingStreamingMessageId = currentMessageId;
          pendingStreamingTruncated = false;
        } else {
          streamingMessageId = currentMessageId;
          streamingText = '';
          streamingTruncated = false;
        }
      }
    } else if (inner.type === 'content_block_start' && record(inner.content_block)?.type === 'thinking') {
      emit({ type: 'status', message: 'Analyzing context...' });
    } else if (inner.type === 'content_block_delta') {
      const delta = record(inner.delta);
      if (delta?.type !== 'text_delta' || typeof delta.text !== 'string' || delta.text.length === 0 || !currentMessageId) return;
      // Deltas stop at the public budget; the bounded assistant message still replaces the draft.
      streamedBytes += Buffer.byteLength(delta.text);
      if (bufferingPreAnswer()) {
        if (pendingStreamingMessageId !== currentMessageId) {
          pendingStreamingMessageId = currentMessageId;
          pendingStreamingTruncated = false;
        }
        if (!pendingStreamed.has(currentMessageId) && pendingStreamed.size >= reducer.maxMessages) return;
        if (!pendingStreamingTruncated) {
          const prev = pendingStreamed.get(currentMessageId) ?? '';
          const prevBytes = Buffer.byteLength(prev);
          const remaining = reducer.maxTotalBytes - (pendingStreamedBytes - prevBytes);
          if (remaining <= 0) {
            pendingStreamingTruncated = true;
            pendingStreamTruncatedIds.add(currentMessageId);
            return;
          }
          const next = truncateToByteLength(prev + delta.text, remaining);
          if (next !== prev + delta.text) {
            pendingStreamingTruncated = true;
            pendingStreamTruncatedIds.add(currentMessageId);
          }
          pendingStreamed.set(currentMessageId, next);
          pendingStreamedBytes = pendingStreamedBytes - prevBytes + Buffer.byteLength(next);
        }
        return;
      }
      if (streamedBytes <= reducer.maxTotalBytes) emit({ type: 'assistant_delta', messageId: currentMessageId, text: delta.text });
      if (streamingMessageId !== currentMessageId) {
        streamingMessageId = currentMessageId;
        streamingText = '';
        streamingTruncated = false;
      }
      if (!streamingTruncated) {
        const next = truncateToByteLength(streamingText + delta.text, reducer.maxTotalBytes);
        if (next !== streamingText + delta.text) streamingTruncated = true;
        streamingText = next;
      }
    }
  }
  /** Classifies a failed `result` at once and drops the evidence of its turn, which says nothing about the next one. */
  function settleTurn(isError: boolean, result: ClaudeFailureEvidence): ExecutionError | undefined {
    const settled = isError ? classifyClaudeFailure({ ...evidence, ...result }) : undefined;
    evidence = {};
    return settled;
  }
  function acceptResult(event: Record<string, unknown>) {
    const origin = record(event.origin);
    if (origin && origin.kind !== 'task-notification') {
      const kind = typeof origin.kind === 'string' && origin.kind.trim() ? origin.kind.slice(0, 64) : 'unknown';
      warnOnce(`origin/${kind}`, `Received Claude Code result with unexpected origin kind '${kind}'.`);
    }
    const runId = origin && typeof origin.runId === 'string' ? origin.runId : null;
    if (origin && !terminal) {
      // Before the prompt turn's answer it belongs to a task of an earlier turn (#233): drop all
      // buffered assistant progress and error state from that skipped turn.
      clearPendingBuffer();
      calls.clear();
      streamedBytes = 0;
      evidence = {};
      const summary = (runId && summaries.get(runId)) || taskText(event.result) || runId || 'unnamed task';
      emit({ type: 'warning', message: redactDiagnostic(`Skipped notification result from an earlier background task: ${summary}`, 512) });
      return;
    }
    const listed = strings(event.user_message_uuids);
    if (!origin && terminal && !options.messages?.hasUnanswered(listed))
      fail('PROTOCOL_ERROR', 'Claude Code emitted a second result event.');
    if (typeof event.session_id === 'string' && event.session_id.toLowerCase() !== options.expectedSessionId.toLowerCase()) {
      fail('PROTOCOL_ERROR', 'Claude Code result reported an unexpected session ID.');
    }
    if (!origin) {
      if (pendingReducer) {
        if (pendingReducer.isTruncated()) bufferedMessagesTruncated = true;
        for (const [id, text] of pendingReducer.getMessageMap()) {
          if (!reducer.getMessageMap().has(id) && reducer.getMessageMap().size >= reducer.maxMessages) {
            throw new BufferLimitError('Too many Claude Code public messages.');
          }
          reducer.upsertMessage(id, text);
          emit({ type: 'assistant_message', messageId: id, text: reducer.getMessageMap().get(id) ?? '' });
        }
        if (pendingLatestMessageId !== null) latestMessageId = pendingLatestMessageId;
      }
      for (const [id, text] of pendingStreamed) {
        if (pendingReducer?.getMessageMap().has(id) || !text) continue;
        if (pendingStreamTruncatedIds.has(id)) bufferedMessagesTruncated = true;
        emit({ type: 'assistant_delta', messageId: id, text });
        if (id === pendingStreamingMessageId) {
          streamingMessageId = id;
          streamingText = text;
          streamingTruncated = pendingStreamingTruncated;
        }
      }
    }
    clearPendingBuffer();
    terminal = true;
    const isError = event.is_error === true || (typeof event.subtype === 'string' && event.subtype !== 'success');
    if (!isError && sessionId === null) {
      fail('SANDBOX_UNAVAILABLE', 'Claude Code completed successfully without its initialization.');
    }
    const resultMessage = typeof event.result === 'string' ? event.result : null;
    const errors = strings(event.errors);
    const subtype = typeof event.subtype === 'string' ? event.subtype : null;
    const apiErrorStatus = typeof event.api_error_status === 'number' ? event.api_error_status : null;
    const reported = parseResultUsage(event.usage);
    const counted = isError ? failedResultUsage(reported, callUsage()) : reported;
    usage = countedResults === 0 ? counted : sumUsage([usage, counted]);
    countedResults += 1;
    calls.clear();
    const turnFailure = settleTurn(isError, { apiErrorStatus, subtype, errors, message: resultMessage });
    if (origin) {
      const taskId = runId ? runTaskIds.get(runId) : undefined;
      if (runId) runTaskIds.delete(runId);
      if (taskId) pendingTaskTurns.delete(taskId);
      else if (pendingTaskTurns.size > 0) {
        const first = pendingTaskTurns.values().next().value;
        if (first !== undefined) pendingTaskTurns.delete(first);
      }
      if (turnFailure) {
        const taskName = (runId && summaries.get(runId)) || runId || 'unnamed task';
        emit({
          type: 'warning',
          message: redactDiagnostic(`Background task notification failed (${taskName}): ${turnFailure.message}`, 512),
        });
      } else {
        if (resultMessage !== null) appendAnswerPart(resultMessage);
        if (typeof event.stop_reason === 'string' && stopReason !== 'max_tokens') stopReason = event.stop_reason;
      }
    } else {
      failure ??= turnFailure;
      if (resultMessage !== null && !isError) appendAnswerPart(resultMessage);
      if (stopReason !== 'max_tokens') stopReason = typeof event.stop_reason === 'string' ? event.stop_reason : null;
    }
    if (!isError) furtherTurn = false;
    options.messages?.turnEnded(listed);
    const denials = Array.isArray(event.permission_denials)
      ? event.permission_denials.map(entry => record(entry)?.tool_name).filter(validEventIdentifier)
      : [];
    if (denials.length)
      emit({
        type: 'warning',
        message: `Claude Code denied tool calls outside the requested profile: ${[...new Set(denials)].join(', ')}.`,
      });
    const running = runningTasks();
    if (running.length) emit({ type: 'status', message: redactDiagnostic(`Waiting for background tasks: ${running.join('; ')}`, 512) });
  }
  function line(raw: string) {
    if (!raw.trim()) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      fail('PROTOCOL_ERROR', 'Invalid Claude Code JSON record.');
    }
    const event = record(parsed);
    if (!event || typeof event.type !== 'string') fail('PROTOCOL_ERROR', 'Invalid Claude Code event.');
    if (event.type === 'system') acceptSystem(event);
    else if (event.type === 'assistant') acceptAssistant(event);
    else if (event.type === 'user') acceptUser(event);
    else if (event.type === 'stream_event') acceptStream(event);
    else if (event.type === 'result') acceptResult(event);
    else if (event.type === 'rate_limit_event') {
      const info = record(event.rate_limit_info);
      if (info?.status === 'rejected' && typeof info.resetsAt === 'number') evidence.rateLimitResetsAt = info.resetsAt;
    } else if (event.type === 'control_response') {
      // Acknowledges an interrupt; the turn still ends with its own `result`.
      const response = record(event.response);
      options.messages?.dropped(strings(record(response?.response)?.cancelled));
      if (response?.subtype !== 'success') warnOnce('control_response', 'Claude Code rejected an interrupt request.');
    } else if (!KNOWN_TYPES.has(event.type)) warnOnce(event.type, `Ignoring unknown Claude Code event type '${event.type.slice(0, 64)}'.`);
  }
  function snapshot() {
    const output = answerText;
    const pendingTruncated = Boolean(pendingReducer?.isTruncated()) || pendingStreamTruncatedIds.size > 0;
    const truncated = answerTruncated || reducer.isTruncated() || bufferedMessagesTruncated || pendingTruncated;
    const error: ExecutionError | undefined =
      failure ??
      (truncated ? { code: 'BUFFER_LIMIT', message: 'Claude Code public output exceeded the byte budget.', retryable: false } : undefined);
    const hasPendingText =
      [...pendingStreamed.values()].some(text => text.trim().length > 0) || (pendingReducer?.getMessageMap().size ?? 0) > 0;
    const unreported = callUsage();
    return {
      sessionId,
      initialized: sessionId !== null,
      model,
      terminal,
      usage: reportedUsage(unreported ? (countedResults === 0 ? unreported : sumUsage([usage, unreported])) : usage),
      truncated,
      lengthLimited: stopReason === null ? undefined : stopReason === 'max_tokens',
      error,
      output: sessionId ? output : '',
      hasAssistantMessage: reducer.getMessageMap().size > 0 || streamingText.trim().length > 0 || hasPendingText,
    };
  }
  /**
   * The latest public assistant text, marked as partial progress, for a turn that ended
   * without completing (#231, #245), together with any background tasks still running;
   * bounded by the public byte budget. Empty when there is neither text nor a running task.
   */
  function partialProgress(): string {
    if (!furtherTurn) return partialText(answerText);
    // The answer before the added message is complete, so only what follows it is partial.
    return truncateToByteLength([answerText, partialText('')].filter(Boolean).join('\n\n'), reducer.maxTotalBytes);
  }
  function partialText(answered: string): string {
    const completed = latestMessageId === null ? answered : (reducer.getMessageMap().get(latestMessageId) ?? answered);
    const latest = streamingText.trim() ? streamingText : completed;
    let text = latest.trim() ? latest : '';
    let notice = PARTIAL_PROGRESS_NOTICE;
    if (!text && bufferingPreAnswer()) {
      const pendingStreaming = pendingStreamingMessageId ? (pendingStreamed.get(pendingStreamingMessageId) ?? '') : '';
      const pendingCompleted = pendingLatestMessageId !== null ? (pendingReducer?.getMessageMap().get(pendingLatestMessageId) ?? '') : '';
      const pendingLatest = pendingStreaming.trim() ? pendingStreaming : pendingCompleted;
      if (pendingLatest.trim()) {
        text = pendingLatest;
        notice = PARTIAL_PROGRESS_UNCERTAIN_NOTICE;
      }
    }
    const running = runningTasks();
    if (!text && !running.length) return '';
    const header = running.length ? `${notice}\nBackground tasks still running: ${running.join('; ')}.` : notice;
    return truncateToByteLength(text ? `${header}\n\n${text}` : header, reducer.maxTotalBytes);
  }
  return {
    line,
    snapshot,
    partialProgress,
    isTerminal: () => terminal,
    /** Whether the prompt turn and all pending task-notification turns have finished so stdin can close. */
    canCloseStdin: () => terminal && tasks.size === 0 && pendingTaskTurns.size === 0,
    /** Descriptions (or IDs) of the background tasks still running. */
    runningTasks,
  };
}
