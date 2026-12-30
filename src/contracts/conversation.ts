/**
 * Shared conversation events, status, and payload contracts.
 *
 * @packageDocumentation
 */

import type { ProviderId } from './provider.js';
import type { ErrorCode, ExecutionError } from './error.js';

/**
 * Tokens one turn used, as the backend reported them (`AX-001a`).
 * @remarks An absent field is unknown, never zero. `inputTokens` counts every input token
 * the model processed, cached ones included; `cachedInputTokens` and
 * `cacheWriteInputTokens` are the parts read from and written to the prompt cache, and
 * `cacheWriteLongInputTokens` the part of the writes kept for an hour instead of minutes.
 * `outputTokens` counts every output token, reasoning included; `reasoningTokens` is the
 * reasoning part. `incomplete` marks counts the backend did not report in full, so each is a
 * lower bound. These are counts, not billing: a subscription CLI may charge nothing per
 * token, and a list-price equivalent is a separate calculation.
 */
export interface TokenUsage {
  source: 'provider';
  inputTokens?: number;
  cachedInputTokens?: number;
  cacheWriteInputTokens?: number;
  cacheWriteLongInputTokens?: number;
  outputTokens?: number;
  reasoningTokens?: number;
  totalTokens?: number;
  incomplete?: true;
}

/** Typed by {@link TokenUsage}, so that a count added there and not here is a type error. */
const COUNT_NAMES: Record<Exclude<keyof TokenUsage, 'source' | 'incomplete'>, true> = {
  inputTokens: true,
  cachedInputTokens: true,
  cacheWriteInputTokens: true,
  cacheWriteLongInputTokens: true,
  outputTokens: true,
  reasoningTokens: true,
  totalTokens: true,
};

/** The names of the counts of a {@link TokenUsage}. */
export const TOKEN_COUNTS = Object.keys(COUNT_NAMES) as readonly (keyof typeof COUNT_NAMES)[];

export type TerminalStatus = 'completed' | 'failed' | 'cancelled' | 'timed_out';

/**
 * The terminal status of work that an error stopped. A cancellation and an ended time limit are
 * not failures of the work (#199): `ABORTED` is `cancelled`, `TIMEOUT` is `timed_out`, and any
 * other code is `failed`.
 */
export function terminalStatusOf(code: ErrorCode): Exclude<TerminalStatus, 'completed'> {
  if (code === 'ABORTED') return 'cancelled';
  return code === 'TIMEOUT' ? 'timed_out' : 'failed';
}

export type ConversationPayload =
  | { type: 'turn_started' }
  | { type: 'user_message'; text: string }
  | { type: 'assistant_delta'; messageId: string; text: string }
  | { type: 'assistant_message'; messageId: string; text: string }
  | { type: 'tool_started'; toolId: string; name: string }
  /** `reason` says why a call failed: one bounded, redacted line, never the tool's whole output (#227). */
  | { type: 'tool_finished'; toolId: string; name: string; success: boolean; reason?: string }
  | { type: 'status'; message: string }
  /** A `priority` warning keeps its place when a result's warnings are capped; history does not store the flag. */
  | { type: 'warning'; message: string; priority?: true }
  | { type: 'error'; error: ExecutionError }
  /** `usage` is optional: older histories and backends without counts have none (AX-001f). */
  | { type: 'turn_finished'; status: TerminalStatus; usage?: TokenUsage };

export type ConversationEvent = ConversationPayload & {
  schemaVersion: 1;
  eventId: string;
  sequence: number;
  timestamp: string;
  sessionHandle: string;
  turnId: string;
  provider: ProviderId;
  nativeEventId?: string;
};

/** Adapters emit public payloads; the pipeline owns IDs, ordering and persistence. */
export type AdapterEvent = ConversationPayload & { nativeEventId?: string };

const EVENT_METADATA_BYTES = 256;

export function validEventIdentifier(value: unknown): value is string {
  return (
    typeof value === 'string' && value.length > 0 && Buffer.byteLength(value) <= EVENT_METADATA_BYTES && !/[\x00-\x1f\x7f]/.test(value)
  );
}
