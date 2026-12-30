/** Public Codex app-server notification collector shared by production execution and parser regressions. @packageDocumentation */
import { BufferLimitError, truncateToByteLength } from '../../execution/runtime/stream.js';
import { StreamReducer } from '../../execution/stream-reducer.js';
import { redactDiagnostic, redactCredentialFormats, toolFailureReason } from '../../security/redaction.js';
import { ToolError, validEventIdentifier, type AdapterEvent, type ExecutionError, type TokenUsage } from '../../contracts/index.js';
import type { TerminalExecutionResult } from '../types.js';
import { classifyCodexTurnError } from './errors.js';

export interface CodexStreamCollectorOptions {
  onEvent?: (event: AdapterEvent) => void;
  onProgress?: ((message: string) => void) | null;
  /** Told the `clientUserMessageId` of a user message once the model went on working after it. */
  onUserMessage?: (clientId: string) => void;
  nativeSessionId?: string | null;
  maxTotalMessageBytes?: number;
  maxMessages?: number;
  maxTextPerMessage?: number;
}
function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}
function protocolError(message: string): never {
  throw new ToolError('PROTOCOL_ERROR', message);
}
function count(value: unknown): number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : 0;
}
/** Codex `TokenUsageBreakdown` fields mapped to {@link TokenUsage} (AX-001b). */
const USAGE_FIELDS = [
  ['inputTokens', 'inputTokens'],
  ['cachedInputTokens', 'cachedInputTokens'],
  ['cacheWriteInputTokens', 'cacheWriteInputTokens'],
  ['outputTokens', 'outputTokens'],
  ['reasoningOutputTokens', 'reasoningTokens'],
  ['totalTokens', 'totalTokens'],
] as const;
type UsageCounts = Partial<Record<(typeof USAGE_FIELDS)[number][1], number>>;
/** The known non-negative counts of a breakdown; a missing field stays unknown. */
function breakdown(value: Record<string, unknown>): UsageCounts {
  const counts: UsageCounts = {};
  for (const [from, to] of USAGE_FIELDS) {
    const n = value[from];
    if (typeof n === 'number' && Number.isSafeInteger(n) && n >= 0) counts[to] = n;
  }
  return counts;
}
/**
 * Thread item types reported as tool activity; their operands and output stay private.
 * `status` says whether the type has a status field (app-server protocol, `v2/ThreadItem.ts` of
 * Codex 0.136, 0.160 and 0.180): such an item succeeded only as `completed`. A `webSearch` has
 * none, so it is finished when it completes; Codex reports no failed search (#227).
 */
const TOOL_ITEMS: Record<string, { name: string; status: boolean }> = {
  commandExecution: { name: 'shell command', status: true },
  mcpToolCall: { name: 'MCP tool', status: true },
  webSearch: { name: 'web search', status: false },
  fileChange: { name: 'file change', status: true },
  dynamicToolCall: { name: 'tool', status: true },
};
/** Whether a completed tool item failed, and what it says about why, without its output. */
function toolOutcome(item: Record<string, unknown>, hasStatus: boolean): { success: boolean; reason?: string } {
  const failedStatus = item.status === undefined ? hasStatus : item.status !== 'completed';
  const exited = item.exitCode != null && item.exitCode !== 0;
  if (!failedStatus && !exited && item.error == null && item.success !== false) return { success: true };
  const facts = [
    failedStatus ? (typeof item.status === 'string' ? `status ${item.status}` : 'no status reported') : '',
    exited ? `exit code ${String(item.exitCode)}` : '',
    item.success === false ? 'reported success: false' : '',
  ];
  const error = typeof item.error === 'string' ? item.error : record(item.error)?.message;
  const reason = toolFailureReason(error) ?? toolFailureReason(facts.filter(Boolean).join(', '));
  return { success: false, ...(reason ? { reason } : {}) };
}

/**
 * Collects validated answers, tool activity, usage and terminal state from `codex app-server`
 * notifications (protocol of Codex CLI 0.160).
 * @param options - Owned callback and bounded public-output budgets, in bytes/counts.
 * @returns A collector fed with notifications by the app-server session, whose snapshot is
 * used directly by the production adapter.
 * @throws On malformed notifications for the run's thread or a second terminal event.
 * @remarks
 * Notifications for other threads (for example sub-agents) are ignored. Private reasoning,
 * raw commands and tool output are discarded; a failed tool keeps only the short reason of {@link toolFailureReason}. Latest public snapshots replace drafts,
 * including under budget pressure. Truncation is explicit; the adapter returns
 * BUFFER_LIMIT rather than claiming a complete answer. Turn usage is the sum of
 * `tokenUsage.last` over the turn's `thread/tokenUsage/updated` notifications, which the
 * server emits once per model request.
 */
export function createCodexStreamCollector(options: CodexStreamCollectorOptions = {}) {
  const reducer = new StreamReducer({
    maxTotalBytes: options.maxTotalMessageBytes ?? 512 * 1024,
    maxMessages: options.maxMessages ?? 50,
    maxMessageBytes: options.maxTextPerMessage ?? 512 * 1024,
  });
  let threadId = options.nativeSessionId ?? null;
  let turnId: string | null = null;
  let initialized = false;
  let terminal = false;
  let interrupted = false;
  let providerError: ExecutionError | undefined;
  // `total` accumulates over the thread, `last` is one model request. The turn's usage is the
  // last total minus the total before the turn (first total minus first last), so a repeated
  // update counts once and a resumed thread's earlier turns are excluded.
  let usageBaseline: UsageCounts | null = null,
    usageTotal: UsageCounts | null = null;
  let streamedBytes = 0;
  const commentaryIds = new Set<string>();
  let finalAnswerSeen = false;
  /** Messages the turn recorded, waiting for the model's next item. */
  const recordedMessages: string[] = [];
  const denials: Array<{ path?: string; operation?: string; reason?: string }> = [];
  const emit = (event: AdapterEvent) => {
    options.onEvent?.(event);
    if (event.type === 'status') options.onProgress?.(event.message);
  };

  function extractToolDenial(item: Record<string, unknown>): { path?: string; operation?: string; reason?: string } | null {
    const text = [
      typeof item.aggregatedOutput === 'string' ? item.aggregatedOutput : '',
      typeof item.aggregated_output === 'string' ? item.aggregated_output : '',
      typeof item.output === 'string' ? item.output : '',
      typeof item.error === 'string'
        ? item.error
        : item.error && typeof (item.error as Record<string, unknown>).message === 'string'
          ? (item.error as Record<string, unknown>).message
          : '',
    ]
      .filter(Boolean)
      .join(' ');

    const command = typeof item.command === 'string' ? item.command : '';
    const isFailed =
      item.status === 'failed' ||
      (typeof item.exitCode === 'number' && item.exitCode !== 0) ||
      (typeof item.exit_code === 'number' && item.exit_code !== 0) ||
      Boolean(item.error);

    if (!isFailed) return null;

    const isDenied =
      /permission\s+denied|unauthorizedaccessexception|itemexistsunauthorizedaccesserror|access\s+is\s+denied|odmowa\s+dost[eę]pu|blocked\s+by\s+policy|operation\s+not\s+permitted/i.test(
        text,
      );
    if (!isDenied) return null;

    let reason = 'Permission denied';
    if (/blocked\s+by\s+policy/i.test(text)) reason = 'Blocked by policy';
    else if (/unauthorizedaccessexception|unauthorized/i.test(text)) reason = 'Unauthorized access';
    else if (/odmowa\s+dost[eę]pu|access\s+is\s+denied|permission\s+denied/i.test(text)) reason = 'Permission denied';

    let operation = 'command';
    // Writing first: a write command often reads its result back in the same line (#127).
    if (/Set-Content|Add-Content|Out-File|New-Item|WriteAll|mkdir\s|md\s|Copy-Item|Move-Item|Remove-Item|>/i.test(command))
      operation = 'write';
    else if (/Get-Content|cat\s|type\s|head\s|tail\s/i.test(command)) operation = 'read';
    else if (/git\s/i.test(command)) operation = 'git';

    let path: string | undefined;
    const explicitPathMatch = command.match(/(?:^|\s)-(?:LiteralPath|Path)\s+['"]?([^'"\s;,)]+)/i);
    if (explicitPathMatch) {
      path = explicitPathMatch[1];
    } else {
      const gitMatch = command.match(/git[^\r\n]+show[^\r\n]+:([^'"\s;,)]+)/i);
      if (gitMatch) {
        path = gitMatch[1];
      } else {
        const gcTokens = command.match(/Get-Content\s+([^|\r\n;]+)/i);
        if (gcTokens) {
          const parts = gcTokens[1].trim().split(/\s+/);
          for (const part of parts) {
            if (!part.startsWith('-') && !part.startsWith('$')) {
              path = part.replace(/^['"]|['"]$/g, '');
              break;
            }
          }
        }
        if (!path) {
          const errPathMatch = text.match(/(?:PermissionDenied:\s*\(([^)]+)\)|failed\s+to\s+stat\s+'([^']+)')/i);
          if (errPathMatch) {
            let raw = errPathMatch[1] || errPathMatch[2];
            if (raw.endsWith(':String')) raw = raw.slice(0, -':String'.length);
            path = raw;
          }
        }
      }
    }

    if (path) {
      path = path
        .trim()
        .replace(/^['"]|['"]$/g, '')
        .replace(/\\/g, '/');
    }

    return { path, operation, reason };
  }
  function acceptMessage(item: Record<string, unknown>) {
    if (!validEventIdentifier(item.id) || typeof item.text !== 'string') protocolError('Invalid public Codex message.');
    const id = item.id as string;
    const text = redactCredentialFormats(item.text);
    // `phase` (Codex 0.160): `commentary` is interim narration between tool calls,
    // `final_answer` the answer. The history keeps both; the answer is the final text once
    // there is one. Without a phase every message stays part of the answer.
    if (item.phase === 'commentary') commentaryIds.add(id);
    if (item.phase === 'commentary' && finalAnswerSeen) {
      emit({ type: 'assistant_message', messageId: id, text });
      return;
    }
    if (item.phase === 'final_answer' && !finalAnswerSeen) {
      finalAnswerSeen = true;
      reducer.removeMessages(commentaryIds);
    }
    // Commentary over the count budget is dropped and marked as truncated by the reducer;
    // the final answer removes it with that mark (CUR-005). Answer messages fail at once.
    if (item.phase !== 'commentary' && !reducer.getMessageMap().has(id) && reducer.getMessageMap().size >= reducer.maxMessages)
      throw new BufferLimitError('Too many Codex public messages.');
    reducer.upsertMessage(id, text);
    emit({ type: 'assistant_message', messageId: id, text: reducer.getMessageMap().get(id) ?? '' });
  }
  function acceptItem(method: string, item: Record<string, unknown> | null) {
    if (!item || typeof item.type !== 'string') protocolError('Codex item is missing.');
    const started = method === 'item/started';
    if (item.type === 'userMessage') {
      if (started && typeof item.clientId === 'string') recordedMessages.push(item.clientId);
      return;
    }
    // Codex also records a message that arrives while the turn ends, without asking the model again.
    // A compaction is an item of the server, not of the model.
    if (started && item.type !== 'contextCompaction') for (const clientId of recordedMessages.splice(0)) options.onUserMessage?.(clientId);
    if (item.type === 'agentMessage') {
      if (started) emit({ type: 'status', message: 'Formulating findings...' });
      else acceptMessage(item);
      return;
    }
    if (item.type === 'reasoning') {
      if (started) emit({ type: 'status', message: 'Analyzing context and architecture...' });
      return;
    }
    // An unknown type is not reported: nothing says how it ends.
    const tool = Object.hasOwn(TOOL_ITEMS, item.type) ? TOOL_ITEMS[item.type] : undefined;
    if (!tool) return;
    if (!validEventIdentifier(item.id)) protocolError('Invalid Codex tool ID.');
    if (started) {
      emit({ type: 'status', message: `Executing ${tool.name}...` });
      emit({ type: 'tool_started', toolId: item.id as string, name: item.type });
    } else {
      emit({ type: 'tool_finished', toolId: item.id as string, name: item.type, ...toolOutcome(item, tool.status) });
      const denial = extractToolDenial(item);
      if (denial) {
        const key = `${denial.operation}:${denial.path}:${denial.reason}`;
        if (!denials.some(d => `${d.operation}:${d.path}:${d.reason}` === key) && denials.length < 20) {
          denials.push(denial);
        }
      }
    }
  }
  function acceptUsage(params: Record<string, unknown>) {
    const usage = record(params.tokenUsage);
    const last = record(usage?.last),
      total = record(usage?.total);
    if (!last || !total) protocolError('Invalid Codex token usage.');
    const totals = breakdown(total!),
      lasts = breakdown(last!);
    if (!usageBaseline) {
      usageBaseline = {};
      for (const [, field] of USAGE_FIELDS) {
        if (totals[field] !== undefined && lasts[field] !== undefined) usageBaseline[field] = Math.max(0, totals[field]! - lasts[field]!);
      }
    }
    usageTotal = totals;
  }
  function acceptTurnCompleted(params: Record<string, unknown>) {
    const turn = record(params.turn);
    if (!turn || typeof turn.status !== 'string') protocolError('Invalid Codex turn completion.');
    if (turnId !== null && turn.id !== turnId) return;
    if (terminal) protocolError('Codex emitted a second terminal event.');
    terminal = true;
    if (turn.status === 'failed') {
      providerError = classifyCodexTurnError(turn.error, 'Codex turn failed.');
    } else if (turn.status === 'interrupted') {
      interrupted = true;
    } else if (turn.status !== 'completed') protocolError(`Codex turn ended with status '${turn.status.slice(0, 32)}'.`);
  }
  /**
   * Accepts one server notification. The app-server session routes responses and
   * server requests elsewhere.
   */
  function notify(method: string, value: unknown) {
    const params = record(value);
    if (!params) protocolError('Invalid Codex notification.');
    // Thread-scoped notifications for other threads (sub-agents) are not this run's answer.
    if (typeof params.threadId === 'string' && threadId !== null && params.threadId !== threadId) return;
    if (method === 'error') {
      const error = record(params.error);
      if (params.willRetry === true)
        emit({ type: 'warning', message: redactDiagnostic(`Codex is retrying: ${String(error?.message ?? 'unknown error')}`, 512) });
      else providerError = classifyCodexTurnError(error, 'Codex reported an error.');
      return;
    }
    if (method === 'turn/completed') {
      acceptTurnCompleted(params);
      return;
    }
    // The server keeps sending thread status updates after the turn; they carry no answer.
    if (terminal) return;
    if (method === 'turn/started') emit({ type: 'status', message: 'Starting task analysis...' });
    else if (method === 'item/started' || method === 'item/completed') acceptItem(method, record(params.item));
    else if (method === 'item/agentMessage/delta') {
      if (!validEventIdentifier(params.itemId) || typeof params.delta !== 'string') protocolError('Invalid Codex message delta.');
      // Deltas stop at the public budget; the completed message still replaces the draft.
      streamedBytes += Buffer.byteLength(params.delta);
      if (streamedBytes <= reducer.maxTotalBytes) emit({ type: 'assistant_delta', messageId: params.itemId as string, text: params.delta });
    } else if (method === 'thread/tokenUsage/updated') {
      if (turnId === null || params.turnId === turnId) acceptUsage(params);
    }
  }
  /** Records the thread verified by the session's `thread/start` or `thread/resume` response. */
  function initialize(id: string) {
    if (initialized || !validEventIdentifier(id) || (options.nativeSessionId && options.nativeSessionId !== id))
      protocolError('Codex returned an inconsistent thread ID.');
    initialized = true;
    threadId = id;
    emit({ type: 'status', message: 'Initializing Codex session...' });
  }
  /** Records the turn started by the session; notifications for other turns are ignored. */
  function beginTurn(id: string) {
    if (!validEventIdentifier(id)) protocolError('Codex returned an invalid turn ID.');
    turnId = id;
  }
  /** Parses one notification line (`{"method": ..., "params": ...}`), as used by parser regressions. */
  function line(raw: string) {
    if (!raw.trim()) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      protocolError('Invalid Codex JSONL record.');
    }
    const message = record(parsed);
    if (!message || typeof message.method !== 'string') protocolError('Invalid Codex notification.');
    notify(message.method, message.params);
  }
  function snapshot() {
    const joined = [...reducer.getMessageMap().values()].join('\n\n');
    const output = truncateToByteLength(joined, reducer.maxTotalBytes);
    const truncated = reducer.isTruncated() || output !== joined;
    let usage: TerminalExecutionResult['usage'];
    if (usageTotal && usageBaseline) {
      usage = { source: 'provider' };
      for (const [, field] of USAGE_FIELDS) {
        const end = usageTotal[field],
          start = usageBaseline[field];
        if (end !== undefined && start !== undefined) usage[field] = Math.max(0, end - start);
      }
    }
    return {
      threadId,
      turnId,
      initialized,
      terminal,
      interrupted,
      usage,
      truncated,
      output,
      denials: [...denials],
      error:
        providerError ||
        (truncated
          ? { code: 'BUFFER_LIMIT' as const, message: 'Codex public output exceeded the byte budget.', retryable: false }
          : undefined),
    };
  }
  return { notify, initialize, beginTurn, line, snapshot, isTerminal: () => terminal };
}
