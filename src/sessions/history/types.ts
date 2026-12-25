/**
 * History snapshot schemas, capacity limits, and validation helpers.
 *
 * @packageDocumentation
 */

import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { getDataDir } from '../../paths.js';
import { sanitizeHandle } from '../identity.js';
import { redactDiagnostic, redactCredentialFormats } from '../../security/index.js';
import type { AdapterEvent, ConversationEvent, ProviderId } from '../../contracts/index.js';
import { validEventIdentifier, PROVIDERS, ERROR_CODES } from '../../contracts/index.js';
import type { TokenUsage } from '../../contracts/index.js';

/** Maximum byte capacity for a single session's history log (10 MiB). */
export const SESSION_LIMIT = 10 * 1024 * 1024;

/** Maximum of what is accounted for all histories together (100 MiB). */
export const TOTAL_LIMIT = 100 * 1024 * 1024;

/** How long a history is kept after its last event. */
export const RETENTION_MS = 7 * 24 * 3600 * 1000;

/** Edge from which history pagination begins when no cursor is supplied. */
export type HistoryPageFrom = 'start' | 'end';

/** Options controlling direction and event filtering during history pagination. */
export interface HistoryPageOptions {
  /** Edge to start paging from when no cursor is supplied (`start` by default). */
  from?: HistoryPageFrom;
  /** When true, restrict events to `user_message` and `assistant_message` before slicing a page. */
  messagesOnly?: boolean;
  /**
   * Restrict events to those with this time or a later one. A streamed message keeps the time of its
   * first part until a whole message replaces it.
   */
  since?: string;
}

/** Byte-range metadata attached when an oversized message is split across history pages. */
export interface HistoryEventFragment {
  offsetBytes: number;
  totalBytes: number;
  complete: boolean;
}

/** Public conversation event returned by history pagination, with optional fragment metadata. */
export type PaginatedHistoryEvent = ConversationEvent & { fragment?: HistoryEventFragment };

/** One bounded page of consolidated conversation history. */
export interface HistoryPage {
  schemaVersion: 1;
  sessionHandle: string;
  revision: string;
  events: PaginatedHistoryEvent[];
  nextCursor: string | null;
}

/**
 * Materialized history snapshot representing all validated conversation events for a session.
 */
export type History = {
  schemaVersion: 1;
  sessionHandle: string;
  workspace: string;
  updatedAt: string;
  revision: string;
  nextSequence: number;
  events: ConversationEvent[];
};

/** Internal structure for cached history snapshots in memory. */
export interface CachedHistorySnapshot {
  history: History;
  jsonMtimeMs: number;
  jsonSize: number;
  logMtimeMs: number;
  logSize: number;
}

/**
 * Returns the resolved directory path where session event logs and snapshots are persisted.
 */
export function getHistoryDir(): string {
  return path.join(getDataDir(), 'history');
}

/** Stats of a file, or null when it does not exist; other I/O errors propagate. */
export async function statIfExists(file: string): Promise<{ size: number; mtimeMs: number } | null> {
  try {
    return await fs.stat(file);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw err;
  }
}

/** Size of a file, or 0 when it does not exist. */
export async function sizeIfExists(file: string): Promise<number> {
  return (await statIfExists(file))?.size ?? 0;
}

/** Computes the JSON snapshot file path for a session handle. */
export function fileFor(handle: string): string {
  if (!sanitizeHandle(handle)) throw new Error('Invalid history handle.');
  return path.join(getHistoryDir(), `${handle}.json`);
}

/** Computes the JSONL append log file path for a session handle. */
export function logFileFor(handle: string): string {
  if (!sanitizeHandle(handle)) throw new Error('Invalid history handle.');
  return path.join(getHistoryDir(), `${handle}.jsonl`);
}

/** The turn whose events are stored. */
export interface HistoryTurn {
  handle: string;
  workspace: string;
  provider: ProviderId;
  turnId: string;
}

/** Validates that an incoming event conforms to the strict conversation event contract. */
export function validateEvent(event: AdapterEvent): void {
  if (event.nativeEventId != null && !validEventIdentifier(event.nativeEventId)) {
    throw new Error('Invalid native event identifier.');
  }
  switch (event.type) {
    case 'assistant_delta':
    case 'assistant_message':
      if (!validEventIdentifier(event.messageId)) throw new Error('Invalid message identifier.');
      if (typeof event.text !== 'string') throw new Error('Invalid public message.');
      break;
    case 'user_message':
      if (typeof event.text !== 'string') throw new Error('Invalid public message.');
      break;
    case 'tool_started':
    case 'tool_finished':
      if (!validEventIdentifier(event.toolId) || !validEventIdentifier(event.name)) throw new Error('Invalid tool metadata.');
      if (event.type === 'tool_finished' && typeof event.success !== 'boolean') throw new Error('Invalid tool result.');
      break;
    case 'status':
    case 'warning':
      if (typeof event.message !== 'string') throw new Error('Invalid status.');
      break;
    case 'error':
      if (
        !event.error ||
        !ERROR_CODES.includes(event.error.code) ||
        typeof event.error.message !== 'string' ||
        typeof event.error.retryable !== 'boolean'
      ) {
        throw new Error('Invalid public error.');
      }
      break;
    case 'turn_finished':
      if (!['completed', 'failed', 'cancelled', 'timed_out'].includes(event.status)) throw new Error('Invalid terminal status.');
      if (event.usage !== undefined && !validUsage(event.usage)) throw new Error('Invalid token usage.');
      break;
    case 'turn_started':
      break;
    default:
      throw new Error('Invalid public event type.');
  }
}

/** Bound of an event besides the text of its message. */
const MAX_METADATA_BYTES = 8192;

/** Checks an event read from storage, which another program may have changed. */
export function validateStoredEvent(e: ConversationEvent, handle: string): void {
  validateEvent(e);
  if (
    e.schemaVersion !== 1 ||
    e.sessionHandle !== handle ||
    !Number.isSafeInteger(e.sequence) ||
    typeof e.eventId !== 'string' ||
    typeof e.turnId !== 'string' ||
    !Number.isFinite(Date.parse(e.timestamp))
  )
    throw new Error('Invalid history event.');
  if (Buffer.byteLength(JSON.stringify('text' in e ? { ...e, text: '' } : e)) > MAX_METADATA_BYTES)
    throw new Error('History event metadata exceeds storage limit.');
  if (!validEventIdentifier(e.eventId) || !validEventIdentifier(e.turnId) || !PROVIDERS.includes(e.provider))
    throw new Error('Invalid history event metadata.');
}

const USAGE_COUNTS = [
  'inputTokens',
  'cachedInputTokens',
  'cacheWriteInputTokens',
  'cacheWriteLongInputTokens',
  'outputTokens',
  'reasoningTokens',
  'totalTokens',
] as const;

/** Whether a value is a {@link TokenUsage} with only known non-negative integer counts and flags. */
function validUsage(value: unknown): value is TokenUsage {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const usage = value as Record<string, unknown>;
  if (usage.source !== 'provider') return false;
  return Object.keys(usage).every(
    key =>
      key === 'source' ||
      (key === 'incomplete' && usage[key] === true) ||
      ((USAGE_COUNTS as readonly string[]).includes(key) && Number.isSafeInteger(usage[key]) && (usage[key] as number) >= 0),
  );
}

/** Redacts sensitive content from an adapter event before persisting to history. */
export function sanitize(event: AdapterEvent): AdapterEvent {
  const native = event.nativeEventId ? { nativeEventId: event.nativeEventId } : {};
  switch (event.type) {
    case 'assistant_delta':
    case 'assistant_message':
      return { type: event.type, messageId: event.messageId, text: redactCredentialFormats(event.text), ...native };
    case 'user_message':
      return { type: event.type, text: redactCredentialFormats(event.text), ...native };
    case 'warning':
    case 'status':
      return { type: event.type, message: redactDiagnostic(event.message), ...native };
    case 'error':
      return {
        type: event.type,
        error: { code: event.error.code, retryable: event.error.retryable, message: redactDiagnostic(event.error.message) },
        ...native,
      };
    case 'tool_started':
      return { type: event.type, toolId: event.toolId, name: redactDiagnostic(event.name, 128), ...native };
    case 'tool_finished':
      return { type: event.type, toolId: event.toolId, name: redactDiagnostic(event.name, 128), success: event.success, ...native };
    case 'turn_started':
      return { type: event.type };
    case 'turn_finished':
      return { type: event.type, status: event.status, ...(event.usage && validUsage(event.usage) ? { usage: { ...event.usage } } : {}) };
  }
}

/** Numbers and dates an event of a turn, in the form it is stored and returned in. */
export function toConversationEvent(event: AdapterEvent, { handle, provider, turnId }: HistoryTurn, sequence: number): ConversationEvent {
  return {
    ...event,
    schemaVersion: 1,
    eventId: randomUUID(),
    sequence,
    timestamp: new Date().toISOString(),
    sessionHandle: handle,
    turnId,
    provider,
  };
}

/** Deep clones a single conversation event. */
export function cloneEvent(e: ConversationEvent): ConversationEvent {
  if (e.type === 'error') return { ...e, error: { ...e.error } };
  return { ...e };
}

/** Deep clones a full materialized history snapshot. */
export function cloneHistory(h: History): History {
  return {
    schemaVersion: h.schemaVersion,
    sessionHandle: h.sessionHandle,
    workspace: h.workspace,
    updatedAt: h.updatedAt,
    revision: h.revision,
    nextSequence: h.nextSequence,
    events: h.events.map(cloneEvent),
  };
}
