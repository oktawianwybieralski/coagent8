/**
 * Pure pagination of a validated, owned history snapshot.
 *
 * @packageDocumentation
 */

import type { History, HistoryPage, HistoryPageOptions, PaginatedHistoryEvent } from './types.js';
import type { ConversationEvent } from '../../contracts/index.js';
import { ToolError, validEventIdentifier } from '../../contracts/index.js';

export const PAGE_LIMIT = 240 * 1024;

type ForwardCursorPosition = { handle: string; after: number; offset?: number };
type BackwardCursorPosition = { handle: string; before: number; offset?: number };
type CursorPosition = ForwardCursorPosition | BackwardCursorPosition;
type TextPaginatedEvent = Extract<PaginatedHistoryEvent, { type: 'user_message' | 'assistant_message' }>;

export type PagePosition =
  | { direction: 'forward'; after: number; offset: number; revision?: string }
  /** Without `before`, the page begins at the latest event. */
  | { direction: 'backward'; before?: number; offset: number; revision?: string };

/** The latest time whose ISO form has a year of four digits. */
const LATEST_TIME = Date.parse('9999-12-31T23:59:59.999Z');

/**
 * What a page may contain, for a store that reads only this. With an `offset`, a backward page begins
 * inside the message at `before`.
 */
export type HistoryPageRange = PagePosition & { limit: number; messagesOnly: boolean; since?: string };

function decodeHistoryCursor(cursor: string, handle: string): PagePosition {
  if (cursor.length > 512) throw new ToolError('INPUT_LIMIT', 'Invalid history cursor.');
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
  } catch {
    throw new ToolError('INPUT_LIMIT', 'Invalid history cursor.');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new ToolError('INPUT_LIMIT', 'Invalid history cursor.');
  const c = parsed as Record<string, unknown>;
  if (c.handle !== handle || !validEventIdentifier(c.revision)) throw new ToolError('INPUT_LIMIT', 'Invalid history cursor.');

  const hasAfter = c.after !== undefined;
  const hasBefore = c.before !== undefined;
  if (hasAfter === hasBefore) throw new ToolError('INPUT_LIMIT', 'Invalid history cursor.');

  if (hasAfter) {
    if (
      typeof c.after !== 'number' ||
      !Number.isSafeInteger(c.after) ||
      c.after < 0 ||
      (c.offset != null && (typeof c.offset !== 'number' || !Number.isSafeInteger(c.offset) || c.offset < 0))
    ) {
      throw new ToolError('INPUT_LIMIT', 'Invalid history cursor.');
    }
    return { direction: 'forward', after: c.after, offset: c.offset || 0, revision: c.revision };
  }

  if (
    typeof c.before !== 'number' ||
    !Number.isSafeInteger(c.before) ||
    c.before < 0 ||
    (c.offset != null && (typeof c.offset !== 'number' || !Number.isSafeInteger(c.offset) || c.offset <= 0))
  ) {
    throw new ToolError('INPUT_LIMIT', 'Invalid history cursor.');
  }
  return { direction: 'backward', before: c.before, offset: c.offset || 0, revision: c.revision };
}

/**
 * Reports whether an opaque history cursor continues backwards toward older events.
 *
 * @param cursor - Opaque base64url cursor returned by {@link paginateHistory}.
 * @returns True if the cursor encodes a backward (`before`) position.
 */
export function isBackwardHistoryCursor(cursor?: string): boolean {
  if (!cursor || cursor.length > 512) return false;
  try {
    const parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as Record<string, unknown>;
    return (
      !!parsed && typeof parsed === 'object' && !Array.isArray(parsed) && typeof parsed.before === 'number' && parsed.after === undefined
    );
  } catch {
    return false;
  }
}

/**
 * Checks what a caller asks for and gives the range of the page.
 * @throws On malformed cursor, a cursor of the other direction, invalid edge, time or page size.
 */
export function historyPageRange(handle: string, cursor?: string, limit = 50, options: HistoryPageOptions = {}): HistoryPageRange {
  const { from, messagesOnly = false, since } = options;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw new ToolError('INPUT_LIMIT', 'History limit must be 1..100.');
  if (from !== undefined && from !== 'start' && from !== 'end')
    throw new ToolError('INPUT_LIMIT', 'History from must be "start" or "end".');
  if (since !== undefined && !Number.isFinite(Date.parse(since))) throw new ToolError('INPUT_LIMIT', 'History since must be a time.');
  const wanted = from === 'end' ? 'backward' : 'forward';
  let position: PagePosition = wanted === 'backward' ? { direction: wanted, offset: 0 } : { direction: wanted, after: 0, offset: 0 };
  if (cursor) {
    position = decodeHistoryCursor(cursor, handle);
    if (from !== undefined && position.direction !== wanted) throw new ToolError('INPUT_LIMIT', 'Invalid history cursor.');
  }
  if (since === undefined) return { ...position, limit, messagesOnly };
  // Stored times have the ISO form, so they can be compared as text. A later year begins with a plus sign, which sorts first.
  return { ...position, limit, messagesOnly, since: new Date(Math.min(Date.parse(since), LATEST_TIME)).toISOString() };
}

/**
 * Renders a bounded page of public events without reading or writing storage.
 *
 * @param h - Validated snapshot whose ownership has already been checked. It needs only the events of
 * the page's {@link HistoryPageRange} up to one after the page, which shows that there is another one.
 * @param handle - Exact session handle bound into continuation cursors.
 * @param cursor - Optional revision-bound base64url cursor, at most 512 characters.
 * @param limit - Maximum events, 1..100; defaults to 50.
 * @param options - Optional paging edge (`start` or `end`) and filters, which each page of a walk repeats.
 * @returns Events (oldest first), safe UTF-8 fragments, and an opaque continuation cursor.
 * @throws On malformed cursor, changed revision, invalid edge, or invalid page size.
 * @remarks
 * Metadata and text jointly consume the 240 KiB serialized page budget.
 * Event `sequence` values reflect stored log positions and may have gaps where
 * streaming deltas were combined; forward cursors seek `sequence > after` and
 * backward cursors seek `sequence < before` (or the matching `sequence` with a
 * byte `offset` for message fragments), so sequence gaps do not affect pagination.
 */
export function paginateHistory(h: History, handle: string, cursor?: string, limit = 50, options?: HistoryPageOptions): HistoryPage {
  const range = historyPageRange(handle, cursor, limit, options);
  if (range.revision !== undefined && range.revision !== h.revision) {
    throw new Error(
      'HISTORY_CHANGED: Conversation updated during pagination; restart without a cursor to read the current canonical messages.',
    );
  }
  const { messagesOnly, since } = range;
  const sourceEvents =
    messagesOnly || since !== undefined
      ? h.events.filter(
          e =>
            (!messagesOnly || e.type === 'user_message' || e.type === 'assistant_message') && (since === undefined || e.timestamp >= since),
        )
      : h.events;
  return range.direction === 'backward'
    ? paginateBackward(sourceEvents, h.revision, handle, range.before, range.offset, limit)
    : paginateForward(sourceEvents, h.revision, handle, range.after, range.offset, limit);
}

/**
 * How far a reader that keeps the latest events has got on its way back. Unlike a cursor it outlives a
 * new revision: what is stored after it began comes behind what it holds, and an earlier event keeps its
 * place and its turn. Only the text of a message can still change.
 */
export interface HistoryPlace {
  /** Of the oldest event the reader holds. */
  sequence: number;
  /** Tells a history that replaced the one the reader began with, whose numbers start anew. */
  turnId: string;
  /** For a message held from a byte offset on: that offset, and the text held from there. */
  part?: { offset: number; text: string };
}

/** The events before a place. */
export interface EarlierEvents {
  events: PaginatedHistoryEvent[];
  hasEarlier: boolean;
  /** The part held of the message at the place is out of date: the events begin with that message again. */
  isReadAgain: boolean;
}

/** What a store has to read for the events before a place, the event at the place with them. */
export function historyRangeBefore({ sequence, part }: HistoryPlace, limit: number): HistoryPageRange {
  // Any offset above 0 takes in the event at `before`; its own room comes on top of the limit.
  return { direction: 'backward', before: sequence, offset: part?.offset ?? 1, limit: limit + 1, messagesOnly: false };
}

/**
 * The events before a place, on whatever revision the history has now.
 *
 * @param h - As for {@link paginateHistory}, with the events of {@link historyRangeBefore}.
 * @returns Null when the history holds no event of that turn at that place any more.
 */
export function paginateBefore(h: History, handle: string, place: HistoryPlace, limit: number): EarlierEvents | null {
  const { sequence, turnId, part } = place;
  const held = h.events[findEventIndexBySequence(h.events, sequence)];
  if (held?.turnId !== turnId) return null;
  let isReadAgain = false;
  if (part) {
    // A message that was replaced, not only continued, may have other bytes at the offset.
    const shown = Buffer.from(part.text);
    const stored = Buffer.from('text' in held ? held.text : '');
    isReadAgain = !stored.subarray(part.offset, part.offset + shown.length).equals(shown);
  }
  const before = isReadAgain ? sequence + 1 : sequence;
  const offset = isReadAgain ? 0 : (part?.offset ?? 0);
  const page = paginateBackward(h.events, h.revision, handle, before, offset, limit);
  return { events: page.events, hasEarlier: page.nextCursor !== null, isReadAgain };
}

function serializedEventBytes(
  base: TextPaginatedEvent,
  text: string,
  offsetBytes: number,
  totalBytes: number,
  complete: boolean,
  includeFragment: boolean,
): number {
  const candidate: TextPaginatedEvent = includeFragment
    ? { ...base, text, fragment: { offsetBytes, totalBytes, complete } }
    : { ...base, text };
  return Buffer.byteLength(JSON.stringify(candidate));
}

function findForwardSplitEnd(base: TextPaginatedEvent, raw: Buffer, start: number, maxEventBytes: number): number {
  let best = start;
  let hi = Math.min(raw.length, start + Math.floor(maxEventBytes / 2));

  while (best < hi) {
    const mid = Math.floor((best + hi + 1) / 2);
    let probe = mid;
    // Align down to a UTF-8 lead byte so decoding does not introduce U+FFFD.
    while (probe > best && probe < raw.length && (raw[probe] & 0xc0) === 0x80) probe--;

    if (probe === best) {
      let charEnd = best + 1;
      while (charEnd < raw.length && (raw[charEnd] & 0xc0) === 0x80) charEnd++;
      const text = raw.subarray(start, charEnd).toString('utf8');
      if (serializedEventBytes(base, text, start, raw.length, charEnd === raw.length, true) <= maxEventBytes) {
        best = charEnd;
        if (hi < charEnd) hi = charEnd;
      } else {
        break;
      }
    } else {
      const text = raw.subarray(start, probe).toString('utf8');
      if (serializedEventBytes(base, text, start, raw.length, probe === raw.length, true) <= maxEventBytes) {
        best = probe;
      } else {
        hi = probe - 1;
      }
    }
  }

  if (best === start && start < raw.length) {
    throw new Error('History fragment cannot make progress within page budget.');
  }
  return best;
}

function findBackwardSplitStart(base: TextPaginatedEvent, raw: Buffer, end: number, maxEventBytes: number): number {
  let best = end;
  let lo = Math.max(0, end - Math.floor(maxEventBytes / 2));

  while (lo < best) {
    const mid = Math.floor((lo + best) / 2);
    let probe = mid;
    // Align up to a UTF-8 lead byte so neither end splits a multibyte character.
    while (probe < best && (raw[probe] & 0xc0) === 0x80) probe++;

    if (probe === best) {
      let charStart = best - 1;
      while (charStart > 0 && (raw[charStart] & 0xc0) === 0x80) charStart--;
      const text = raw.subarray(charStart, end).toString('utf8');
      if (serializedEventBytes(base, text, charStart, raw.length, end === raw.length, true) <= maxEventBytes) {
        best = charStart;
        if (lo > charStart) lo = charStart;
      } else {
        break;
      }
    } else {
      const text = raw.subarray(probe, end).toString('utf8');
      if (serializedEventBytes(base, text, probe, raw.length, end === raw.length, true) <= maxEventBytes) {
        best = probe;
      } else {
        lo = probe + 1;
      }
    }
  }

  if (best === end && end > 0) {
    throw new Error('History fragment cannot make progress within page budget.');
  }
  return best;
}

function paginateForward(
  sourceEvents: ConversationEvent[],
  revision: string,
  handle: string,
  after: number,
  offset: number,
  limit: number,
): HistoryPage {
  const events: PaginatedHistoryEvent[] = [];
  let bytes = 0;
  let nextPosition: CursorPosition | null = null;

  const startIdx = after > 0 ? findFirstEventIndexAfter(sourceEvents, after) : 0;
  for (let i = startIdx; i < sourceEvents.length; i++) {
    const e = sourceEvents[i];
    if (events.length >= limit) break;
    const copy: PaginatedHistoryEvent = { ...e };
    let fragmentPosition: ForwardCursorPosition | null = null;
    const maxEventBytes = PAGE_LIMIT - 1024 - bytes;

    if (copy.type === 'assistant_message' || copy.type === 'user_message') {
      const raw = Buffer.from(copy.text);
      const start = events.length === 0 ? offset : 0;
      if (start > raw.length || (start < raw.length && (raw[start] & 0xc0) === 0x80)) {
        throw new Error('Invalid history fragment offset.');
      }

      const wholeText = raw.subarray(start).toString('utf8');
      const wholeSize = serializedEventBytes(copy, wholeText, start, raw.length, true, start > 0);
      if (raw.length - start <= Math.floor(maxEventBytes / 2) && wholeSize <= maxEventBytes) {
        if (start > 0) {
          copy.fragment = { offsetBytes: start, totalBytes: raw.length, complete: true };
        }
        copy.text = wholeText;
      } else {
        if (events.length > 0) {
          // Break page before this large event
          break;
        }
        const end = findForwardSplitEnd(copy, raw, start, maxEventBytes);
        copy.fragment = { offsetBytes: start, totalBytes: raw.length, complete: end === raw.length };
        if (end < raw.length) {
          fragmentPosition = { handle, after: copy.sequence - 1, offset: end };
        }
        copy.text = raw.subarray(start, end).toString('utf8');
      }
    }

    const size = Buffer.byteLength(JSON.stringify(copy));
    if (bytes + size > PAGE_LIMIT - 1024) {
      if (events.length > 0) break;
      throw new Error('History event exceeds page budget.');
    }
    events.push(copy);
    bytes += size;
    nextPosition = fragmentPosition;
    if (nextPosition) break;
  }

  const last = events.at(-1)?.sequence ?? after;
  if (!nextPosition && sourceEvents.length > 0 && sourceEvents[sourceEvents.length - 1].sequence > last) {
    nextPosition = { handle, after: last };
  }
  const nextCursor = nextPosition ? Buffer.from(JSON.stringify({ ...nextPosition, revision })).toString('base64url') : null;
  return { schemaVersion: 1, sessionHandle: handle, revision, events, nextCursor };
}

function paginateBackward(
  sourceEvents: ConversationEvent[],
  revision: string,
  handle: string,
  before: number | undefined,
  offset: number,
  limit: number,
): HistoryPage {
  let endIdx: number;
  if (before === undefined) {
    endIdx = sourceEvents.length - 1;
  } else if (offset > 0) {
    endIdx = findEventIndexBySequence(sourceEvents, before);
    if (endIdx < 0 || (sourceEvents[endIdx].type !== 'assistant_message' && sourceEvents[endIdx].type !== 'user_message')) {
      throw new ToolError('INPUT_LIMIT', 'Invalid history cursor.');
    }
  } else {
    endIdx = findLastEventIndexBefore(sourceEvents, before);
  }

  const collectedReversed: PaginatedHistoryEvent[] = [];
  let bytes = 0;
  let nextPosition: BackwardCursorPosition | null = null;

  for (let i = endIdx; i >= 0; i--) {
    const e = sourceEvents[i];
    if (collectedReversed.length >= limit) break;
    const copy: PaginatedHistoryEvent = { ...e };
    let fragmentPosition: BackwardCursorPosition | null = null;
    const maxEventBytes = PAGE_LIMIT - 1024 - bytes;

    if (copy.type === 'assistant_message' || copy.type === 'user_message') {
      const raw = Buffer.from(copy.text);
      const end = collectedReversed.length === 0 && offset > 0 ? offset : raw.length;
      if (end > raw.length || (end < raw.length && (raw[end] & 0xc0) === 0x80)) {
        throw new Error('Invalid history fragment offset.');
      }

      const wholeText = raw.subarray(0, end).toString('utf8');
      const wholeSize = serializedEventBytes(copy, wholeText, 0, raw.length, end === raw.length, end < raw.length);
      if (end <= Math.floor(maxEventBytes / 2) && wholeSize <= maxEventBytes) {
        if (end < raw.length) {
          copy.fragment = { offsetBytes: 0, totalBytes: raw.length, complete: false };
        }
        copy.text = wholeText;
      } else {
        if (collectedReversed.length > 0) {
          // Break page before this large event
          break;
        }
        const start = findBackwardSplitStart(copy, raw, end, maxEventBytes);
        copy.fragment = { offsetBytes: start, totalBytes: raw.length, complete: end === raw.length };
        if (start > 0) {
          fragmentPosition = { handle, before: copy.sequence, offset: start };
        }
        copy.text = raw.subarray(start, end).toString('utf8');
      }
    }

    const size = Buffer.byteLength(JSON.stringify(copy));
    if (bytes + size > PAGE_LIMIT - 1024) {
      if (collectedReversed.length > 0) break;
      throw new Error('History event exceeds page budget.');
    }
    collectedReversed.push(copy);
    bytes += size;
    nextPosition = fragmentPosition;
    if (nextPosition) break;
  }

  const events = collectedReversed.reverse();
  if (!nextPosition && events.length > 0 && sourceEvents[0].sequence < events[0].sequence) {
    nextPosition = { handle, before: events[0].sequence };
  }
  const nextCursor = nextPosition ? Buffer.from(JSON.stringify({ ...nextPosition, revision })).toString('base64url') : null;
  return { schemaVersion: 1, sessionHandle: handle, revision, events, nextCursor };
}

function findFirstEventIndexAfter(events: ConversationEvent[], afterSeq: number): number {
  let low = 0,
    high = events.length - 1,
    ans = events.length;
  while (low <= high) {
    const mid = (low + high) >> 1;
    if (events[mid].sequence > afterSeq) {
      ans = mid;
      high = mid - 1;
    } else {
      low = mid + 1;
    }
  }
  return ans;
}

function findLastEventIndexBefore(events: ConversationEvent[], beforeSeq: number): number {
  let low = 0,
    high = events.length - 1,
    ans = -1;
  while (low <= high) {
    const mid = (low + high) >> 1;
    if (events[mid].sequence < beforeSeq) {
      ans = mid;
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }
  return ans;
}

function findEventIndexBySequence(events: ConversationEvent[], seq: number): number {
  let low = 0,
    high = events.length - 1;
  while (low <= high) {
    const mid = (low + high) >> 1;
    if (events[mid].sequence === seq) return mid;
    if (events[mid].sequence < seq) low = mid + 1;
    else high = mid - 1;
  }
  return -1;
}
