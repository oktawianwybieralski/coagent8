/** Bounded Gemini public-event parsing, independent of process launch. @packageDocumentation */
import { BufferLimitError } from '../../execution/runtime/stream.js';
import { StreamReducer } from '../../execution/stream-reducer.js';
import { redactDiagnostic, toolFailureReason } from '../../security/redaction.js';
import { validEventIdentifier, type AdapterEvent, type ExecutionError, type TokenUsage } from '../../contracts/index.js';
import { ENDED_EARLY, failedResultUsage, sumUsage } from '../token-usage.js';
import { extractStructuredGeminiError } from './errors.js';
import { isValidModelIdentifier } from '../../models/identifier.js';
/** Distinct unknown event types reported per turn; later ones are ignored silently. */
const MAX_REPORTED_UNKNOWN_TYPES = 5;
/** Distinct denied action names kept per turn; the names identify a tool, never its operands. */
export const MAX_DENIED_ACTIONS = 5;
/** A denied action or tool name as agy reports it (`command`, `run_command`); anything else is not kept. */
const DENIED_ACTION_NAME = /^[A-Za-z][A-Za-z0-9_]{0,39}$/;
/** Effective permission mode identifier from agy's `init` event (`always-proceed`); anything else counts as not reported (#327). */
const PERMISSION_MODE = /^[A-Za-z][A-Za-z0-9_-]{0,39}$/;
/**
 * The permission named by a headless denial on stderr: agy 1.4.12 (2026-10-31) writes
 * `jetski: ... a tool required the "read_file" permission ... auto-denied`.
 */
const STDERR_DENIED_PERMISSION = /required the "([A-Za-z][A-Za-z0-9_]{0,39})" permission/;
/** Upper bound of the steps whose usage is kept, so a runaway stream cannot grow memory. */
const MAX_USAGE_STEPS = 10_000;
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;

/**
 * Recognizes a denial in the error of a tool step, by the texts measured on agy 1.6.3 on Windows
 * (2026-12-23, #327). A deny rule and a `PreToolUse` hook report no `denied_actions`, only this
 * error; the headless permission check, measured on a command, reports both.
 * @param message - `step_update.tool_info.error.message`.
 * @returns What stopped the tool, or `undefined` for any other error.
 */
function stepDenial(message: unknown): 'rule-or-hook' | 'headless' | undefined {
  if (typeof message !== 'string') return undefined;
  if (message === 'tool call denied by pre-tool hook' || message.startsWith('tool call denied by pre-tool hook: ')) return 'rule-or-hook';
  if (!message.startsWith('permission check failed for ')) return undefined;
  if (message.endsWith('Matches user-configured deny rule.')) return 'rule-or-hook';
  return message.includes(': user denied permission to run command:') ? 'headless' : undefined;
}

/**
 * Why a tool step failed. A recognized denial is named without the rest of its text, which quotes
 * the command or path that was denied.
 */
function stepFailureReason(message: unknown, denial: ReturnType<typeof stepDenial>): string {
  if (denial === 'headless') return 'denied by the headless permission check';
  if (denial === 'rule-or-hook') return 'denied by a deny rule or a pre-tool hook';
  return toolFailureReason(message) ?? 'step state ERROR';
}

/**
 * Reads one agy usage object.
 * @returns The counts, or undefined when it holds none.
 * @remarks `input_tokens` and `total_tokens` leave out `cache_read_tokens`, and `thinking_tokens`
 * is part of `output_tokens` (agy 1.6.4 on Windows, 2026-12-24). Here input and total count
 * the cached part, when the object states it.
 */
function readUsage(raw: unknown): TokenUsage | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const u = raw as Record<string, unknown>;
  const count = (value: unknown) => (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined);
  const read = count(u.cache_read_tokens),
    input = count(u.input_tokens),
    output = count(u.output_tokens),
    total = count(u.total_tokens),
    thinking = count(u.thinking_tokens);
  const usage: TokenUsage = {
    source: 'provider',
    ...(input !== undefined ? { inputTokens: input + (read ?? 0) } : {}),
    ...(read !== undefined ? { cachedInputTokens: read } : {}),
    ...(output !== undefined ? { outputTokens: output } : {}),
    ...(thinking !== undefined ? { reasoningTokens: thinking } : {}),
    ...(total !== undefined ? { totalTokens: total + (read ?? 0) } : {}),
  };
  return Object.keys(usage).length > 1 ? usage : undefined;
}

/**
 * Collects supported native event dialects into one bounded public result.
 * @param onEvent - Optional public-event callback; private thought/tool operands are omitted, and a failed
 * tool carries only the short reason of {@link toolFailureReason}.
 * @returns Line collector, independent denial evidence, and terminal snapshot.
 * @throws On malformed public metadata, duplicate terminals or byte/count overflow. Unknown
 * event types are ignored with one warning per type.
 * @remarks Process execution owns line decoding and cleanup. stderr denial never
 * creates a terminal event. stdout alone establishes native terminal identity.
 */
export function createGeminiCollector(onEvent?: (event: AdapterEvent) => void) {
  let nativeSessionId: string | null = null;
  let model: string | undefined;
  let permissionMode: string | undefined;
  let terminal = false;
  let terminalError: ExecutionError | undefined;
  let actionDenied = false;
  const deniedActions: string[] = [];
  // The headless check names its action (`command`) in `denied_actions` or stderr, and its step names
  // the tool (`run_command`): the step's name counts only when agy named none.
  let reportNamedAction = false;
  const headlessStepTools: string[] = [];
  let subagentFailureReported = false;
  let lengthLimited = false;
  // The turn's last step was the agent's text, reported finished, with no tool started after it.
  let answeredLast = false;
  const reducer = new StreamReducer({ maxTotalBytes: 512 * 1024, maxMessageBytes: 256 * 1024, maxTools: 50, maxMessages: 50 });
  const seen = new Set<string>();
  const ignoredTypes = new Set<string>();
  let messageId = 'assistant-1';
  let messageNumber = 1;
  let resultUsage: TokenUsage | undefined;
  let resultFailed = false;
  // Keyed by `step_index`: a later value of a step replaces the earlier one.
  const stepUsage = new Map<unknown, TokenUsage>();

  function recordDeniedAction(name: unknown, names = deniedActions): boolean {
    if (typeof name !== 'string' || !DENIED_ACTION_NAME.test(name)) return false;
    if (!names.includes(name) && names.length < MAX_DENIED_ACTIONS) names.push(name);
    return true;
  }

  function recordDeniedActions(list: unknown) {
    if (!Array.isArray(list) || list.length === 0) return;
    actionDenied = true;
    for (const entry of list) {
      if (recordDeniedAction((entry as Record<string, unknown> | null)?.action)) reportNamedAction = true;
    }
  }

  function checkMetadata(key: string, val: unknown) {
    if (val != null && !validEventIdentifier(val)) {
      throw new Error(`Invalid Gemini ${key} metadata.`);
    }
  }

  function line(raw: string) {
    const trimmed = raw.trim();
    if (!trimmed) return;
    if (!trimmed.startsWith('{')) {
      if (/^warning:\s*conversation.*not found/i.test(trimmed)) {
        onEvent?.({ type: 'warning', message: redactDiagnostic(trimmed) });
        return;
      }
      if (/^jetski:/i.test(trimmed)) {
        onEvent?.({ type: 'warning', message: redactDiagnostic(trimmed) });
        return;
      }
      return;
    }

    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('Invalid Gemini event.');
    }
    const e = parsed as Record<string, unknown>;

    for (const key of ['event_id', 'message_id', 'tool_id', 'tool_name', 'model', 'conversation_id']) {
      checkMetadata(key, e[key]);
    }

    if (typeof e.event_id === 'string') {
      if (seen.has(e.event_id)) return;
      if (seen.size >= 10000) throw new BufferLimitError('Too many native events.');
      seen.add(e.event_id);
    }

    const eventType = (e.event || e.type) as string | undefined;
    if (typeof eventType !== 'string' && typeof e.conversation_id !== 'string') {
      throw new Error('Gemini event has no type.');
    }

    // 1. Single-turn JSON payload (from agy --output-format json)
    if (!eventType && typeof e.conversation_id === 'string') {
      if (terminal) throw new Error('Invalid or duplicate Gemini terminal result.');
      terminal = true;
      if (UUID.test(e.conversation_id)) nativeSessionId = e.conversation_id;
      const statusStr = String(e.status || '').toLowerCase();
      if (!['success', 'error'].includes(statusStr)) throw new Error('Invalid or duplicate Gemini terminal result.');
      if (statusStr === 'error') {
        terminalError ||= extractStructuredGeminiError(e.error, typeof e.message === 'string' ? e.message : undefined);
      }
      recordDeniedActions(e.denied_actions);
      if (typeof e.response === 'string' && e.response) {
        reducer.setFinalAnswer(e.response);
        onEvent?.({ type: 'assistant_message', messageId: 'final', text: e.response });
      }
      resultUsage = readUsage(e.usage);
      resultFailed = statusStr === 'error';
      return;
    }

    // 2. Init event
    if (eventType === 'init') {
      const sid = (e.conversation_id || e.session_id) as string | undefined;
      if (sid != null && (typeof sid !== 'string' || !UUID.test(sid))) throw new Error('Invalid Gemini init metadata.');
      if (e.model != null && typeof e.model !== 'string') throw new Error('Invalid Gemini init metadata.');
      if (sid && nativeSessionId && nativeSessionId !== sid) throw new Error('Gemini changed session within a turn.');
      if (sid) nativeSessionId = sid;
      if (isValidModelIdentifier(e.model)) model = e.model;
      const initObj = e.init && typeof e.init === 'object' && !Array.isArray(e.init) ? (e.init as Record<string, unknown>) : undefined;
      const rawPermissionMode = initObj && Object.hasOwn(initObj, 'permission_mode') ? initObj.permission_mode : e.permission_mode;
      if (typeof rawPermissionMode === 'string' && PERMISSION_MODE.test(rawPermissionMode)) permissionMode = rawPermissionMode;
      return;
    }

    // 3. Step update event (agy stream-json)
    if (eventType === 'step_update') {
      const u = e.step_update as Record<string, unknown> | undefined;
      if (!u || typeof u !== 'object') throw new Error('Invalid Gemini step_update.');
      for (const key of ['conversation_id', 'tool_name']) checkMetadata(key, u[key]);

      if (u.step_type === 'user_input' || u.step_type === 'system_message') return;

      if (u.step_type === 'agent_response') {
        // Reported by agy's own consultation, not yet seen natively (#89).
        if (typeof u.finish_reason === 'string' && /^MAX_TOKENS$/i.test(u.finish_reason)) lengthLimited = true;
        answeredLast = u.state === 'DONE' || typeof u.finish_reason === 'string';
        if (typeof u.text_delta === 'string') {
          const key = `msg-${u.step_index ?? messageNumber}`;
          if (reducer.getTotalBytes() + Buffer.byteLength(u.text_delta) > reducer.maxTotalBytes) {
            throw new BufferLimitError('Public answer exceeds budget.');
          }
          reducer.upsertMessage(key, u.text_delta, { delta: true });
          if (reducer.getTotalBytes() > reducer.maxTotalBytes) throw new BufferLimitError('Public answer exceeds budget.');
          onEvent?.({ type: 'assistant_delta', messageId: key, text: u.text_delta });
        }
        const counts = readUsage(u.usage);
        const step = u.step_index ?? Symbol();
        if (counts && (stepUsage.has(step) || stepUsage.size < MAX_USAGE_STEPS)) {
          // A step's counts are only a part of the turn's.
          stepUsage.set(step, { ...counts, incomplete: true });
        }
        return;
      }

      if (u.step_type === 'tool') {
        answeredLast = false;
        const toolId = `tool-${u.step_index ?? reducer.getActiveTools().size + 1}`;
        const toolName = String(u.tool_name || (u.tool_info as Record<string, unknown>)?.name || 'tool');
        if (!validEventIdentifier(toolId) || !validEventIdentifier(toolName)) throw new Error('Invalid Gemini tool metadata.');

        if (u.state === 'ACTIVE') {
          if (reducer.recordTool(toolId, toolName, 'active')) {
            onEvent?.({ type: 'tool_started', toolId, name: toolName });
          }
        } else if (u.state === 'DONE' || u.state === 'ERROR') {
          const info = u.tool_info as { error?: { message?: unknown } } | undefined;
          const denial = u.state === 'ERROR' ? stepDenial(info?.error?.message) : undefined;
          if (denial) {
            actionDenied = true;
            recordDeniedAction(toolName, denial === 'headless' ? headlessStepTools : deniedActions);
          }
          if (reducer.recordTool(toolId, toolName, u.state === 'DONE' ? 'done' : 'error')) {
            const success = u.state === 'DONE';
            const reason = success ? {} : { reason: stepFailureReason(info?.error?.message, denial) };
            onEvent?.({ type: 'tool_finished', toolId, name: toolName, success, ...reason });
          }
        }
        return;
      }

      // A subagent start that a hook denied carries no error text, only an emptied list (agy 1.6.3,
      // 2026-12-23, #327), so it is reported as a failure and not as a denial.
      if (u.step_type === 'subagent' && u.state === 'ERROR') {
        const subagents = (u.subagent_info as { subagents?: unknown } | undefined)?.subagents;
        if (!subagentFailureReported && Array.isArray(subagents) && subagents.length === 0) {
          subagentFailureReported = true;
          onEvent?.({ type: 'warning', message: 'agy could not start a subagent and gave no reason; the answer may be incomplete.' });
        }
      }
      return;
    }

    // 4. Message event (legacy protocol)
    if (eventType === 'message') {
      if (e.role !== 'assistant') return;
      for (const key of ['thought', 'reasoning']) {
        if (e[key] != null && typeof e[key] !== 'boolean') throw new Error('Invalid Gemini thought metadata.');
      }
      if (e.thought === true || e.reasoning === true) return;
      if (typeof e.content !== 'string' || (e.delta != null && typeof e.delta !== 'boolean')) {
        throw new Error('Invalid Gemini public message.');
      }
      if (Buffer.byteLength(e.content) > reducer.maxMessageBytes) throw new BufferLimitError('Public message exceeds limit.');
      const key = typeof e.message_id === 'string' ? e.message_id : messageId;
      if (!reducer.getMessageMap().has(key) && reducer.getMessageMap().size >= reducer.maxMessages) {
        throw new BufferLimitError('Too many public messages.');
      }
      reducer.upsertMessage(key, e.content, { delta: e.delta === true });
      if (reducer.getTotalBytes() > reducer.maxTotalBytes) throw new BufferLimitError('Public answer exceeds budget.');
      if (reducer.getMessageMap().size > reducer.maxMessages) throw new BufferLimitError('Too many public messages.');
      onEvent?.({ type: e.delta === true ? 'assistant_delta' : 'assistant_message', messageId: key, text: e.content });
      return;
    }

    // 5. Tool events (legacy protocol)
    if (eventType === 'tool_use') {
      answeredLast = false;
      if (typeof e.tool_id !== 'string' || typeof e.tool_name !== 'string') throw new Error('Invalid Gemini tool event.');
      const activeTools = reducer.getActiveTools();
      if (activeTools.has(e.tool_id)) {
        if (activeTools.get(e.tool_id) !== e.tool_name) throw new Error('Gemini reused a tool identifier.');
        return;
      }
      if (activeTools.size >= 10000) throw new BufferLimitError('Too many tools.');
      reducer.recordTool(e.tool_id, e.tool_name, 'active');
      onEvent?.({ type: 'tool_started', toolId: e.tool_id, name: e.tool_name });
      messageId = `assistant-${++messageNumber}`;
      return;
    }
    if (eventType === 'tool_result') {
      const activeTools = reducer.getActiveTools();
      if (typeof e.tool_id !== 'string' || !activeTools.has(e.tool_id) || !['success', 'error'].includes(String(e.status))) {
        throw new Error('Invalid Gemini tool result.');
      }
      if (reducer.getFinishedTools().has(e.tool_id)) return;
      reducer.recordTool(e.tool_id, activeTools.get(e.tool_id)!, e.status === 'success' ? 'done' : 'error');
      const success = e.status === 'success';
      const error = typeof e.error === 'string' ? e.error : (e.error as { message?: unknown } | undefined)?.message;
      const reason = success ? {} : { reason: toolFailureReason(error) ?? 'status error' };
      onEvent?.({ type: 'tool_finished', toolId: e.tool_id, name: activeTools.get(e.tool_id)!, success, ...reason });
      return;
    }

    // 6. Error event
    if (eventType === 'error') {
      const detail = typeof e.message === 'string' ? e.message : JSON.stringify(e.error || 'Gemini error');
      if (e.severity === 'warning') {
        onEvent?.({ type: 'warning', message: redactDiagnostic(detail) });
      } else {
        terminalError = extractStructuredGeminiError(e.error, typeof e.message === 'string' ? e.message : undefined);
        onEvent?.({ type: 'error', error: terminalError });
      }
      return;
    }

    // 7. Result event (both agy stream-json and legacy)
    if (eventType === 'result') {
      if (terminal) throw new Error('Invalid or duplicate Gemini terminal result.');
      terminal = true;
      const resObj = e.result && typeof e.result === 'object' ? (e.result as Record<string, unknown>) : e;
      const statusStr = String(resObj.status || '').toLowerCase();
      if (!['success', 'error'].includes(statusStr)) throw new Error('Invalid or duplicate Gemini terminal result.');

      if (typeof resObj.conversation_id === 'string' && UUID.test(resObj.conversation_id)) {
        nativeSessionId ||= resObj.conversation_id;
      }

      if (statusStr === 'error') {
        terminalError ||= extractStructuredGeminiError(resObj.error, typeof resObj.message === 'string' ? resObj.message : undefined);
      }

      recordDeniedActions(resObj.denied_actions);

      if (typeof resObj.response === 'string' && resObj.response) {
        const hadMessages = reducer.getMessages().some(m => m.trim().length > 0);
        reducer.setFinalAnswer(resObj.response);
        if (!hadMessages) {
          onEvent?.({ type: 'assistant_message', messageId: 'final', text: resObj.response });
        }
      }

      resultUsage = readUsage(resObj.usage || resObj.stats);
      resultFailed = statusStr === 'error';
      return;
    }

    if (eventType === 'thought' || eventType === 'reasoning') return;
    // A newer agy may add event types; they carry nothing this collector publishes.
    const unknownType = String(eventType).slice(0, 80);
    if (!ignoredTypes.has(unknownType) && ignoredTypes.size < MAX_REPORTED_UNKNOWN_TYPES) {
      ignoredTypes.add(unknownType);
      onEvent?.({ type: 'warning', message: redactDiagnostic(`Ignored unknown Gemini event type: ${unknownType}`) });
    }
  }

  /**
   * A successful `result` states the whole turn; without its usage the steps' incomplete sum
   * stands. A turn without a `result` and without steps is {@link ENDED_EARLY}.
   */
  function turnUsage(): TokenUsage | undefined {
    const steps = sumUsage([...stepUsage.values()]);
    if (resultFailed) return failedResultUsage(resultUsage, steps);
    return resultUsage ?? steps ?? (terminal ? undefined : ENDED_EARLY);
  }

  function snapshot() {
    return {
      output: reducer.getFormattedOutput(),
      nativeSessionId,
      model,
      permissionMode,
      terminal,
      terminalError,
      actionDenied,
      deniedActions: reportNamedAction
        ? [...deniedActions]
        : [...new Set([...deniedActions, ...headlessStepTools])].slice(0, MAX_DENIED_ACTIONS),
      lengthLimited,
      answeredLast,
      usage: turnUsage(),
      truncated: reducer.isTruncated(),
    };
  }

  /** Records a headless denial from stderr, with the permission it names when that is readable. */
  function denyFromStderr(stderrLine?: string) {
    actionDenied = true;
    const permission = stderrLine ? STDERR_DENIED_PERMISSION.exec(stderrLine)?.[1] : undefined;
    if (recordDeniedAction(permission)) reportNamedAction = true;
  }

  return { line, snapshot, denyFromStderr };
}
