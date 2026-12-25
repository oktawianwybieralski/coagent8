/**
 * Events of a history as rows of the database, inside a transaction of the caller.
 *
 * @packageDocumentation
 */

import type { SQLInputValue } from 'node:sqlite';
import type { ConversationEvent } from '../../contracts/index.js';
import type { Prepare } from '../../storage/database.js';
import { PAGE_LIMIT, type HistoryPageRange } from './page.js';
import type { ToolStarted } from './store.js';
import { validateStoredEvent } from './types.js';

/** What the rows of a history are found by, and the session they belong to. */
export interface StoredHistory {
  id: number;
  handle: string;
}

interface EventRow {
  seq: number;
  turn_id: string;
  type: ConversationEvent['type'];
  at: string;
  item_id: string | null;
  body: string;
  /** Null for an event that is no message. */
  text: string | null;
}

const COLUMNS = 'e.seq, e.turn_id, e.type, e.at, e.item_id, e.body';
const TEXT = `iif(e.type IN ('user_message', 'assistant_message'),
  (SELECT group_concat(t.text, '' ORDER BY t.part) FROM history_texts t WHERE t.history_id = e.history_id AND t.seq = e.seq),
  NULL) AS text`;

/**
 * The content of a JSON string. Node.js 24.15 cuts a text at a NUL when it reads it (`src/node_sqlite.cc`),
 * and UTF-8 has no halves of a surrogate pair, which two parts of a message can divide.
 */
const toFragment = (text: string) => JSON.stringify(text).slice(1, -1);

function toEvent(row: EventRow, handle: string): ConversationEvent {
  const { eventId, provider, ...payload } = JSON.parse(row.body) as Record<string, unknown>;
  const { type } = row;
  const item = row.item_id === null ? {} : { [type === 'assistant_message' ? 'messageId' : 'toolId']: row.item_id };
  const text = row.text === null ? {} : { text: JSON.parse(`"${row.text}"`) as string };
  const event = {
    type,
    ...item,
    ...text,
    ...payload,
    schemaVersion: 1,
    eventId,
    sequence: row.seq,
    timestamp: row.at,
    sessionHandle: handle,
    turnId: row.turn_id,
    provider,
  } as ConversationEvent;
  validateStoredEvent(event, handle);
  return event;
}

/** The events of a history, all or those a page can hold, in their order. */
export function readEvents(prepare: Prepare, { id, handle }: StoredHistory, range?: HistoryPageRange): ConversationEvent[] {
  const conditions = ['e.history_id = ?'];
  const values: SQLInputValue[] = [id];
  const narrow = (condition: string, ...bound: SQLInputValue[]) => {
    conditions.push(condition);
    values.push(...bound);
  };
  const isBackward = range?.direction === 'backward';
  const isInsideMessage = range !== undefined && range.offset > 0;
  const after = range?.direction === 'forward' ? range.after : 0;
  if (range?.direction === 'backward' && range.before !== undefined) narrow(isInsideMessage ? 'e.seq <= ?' : 'e.seq < ?', range.before);
  if (range?.messagesOnly) narrow("e.type IN ('user_message', 'assistant_message')");
  if (range?.since === undefined) narrow('e.seq > ?', after);
  else {
    narrow('e.at >= ?', range.since);
    // One lower bound: of two, SQLite searches with one and compares the other with every row from there.
    narrow('e.seq >= max(? + 1, (SELECT min(seq) FROM history_events WHERE history_id = ? AND at >= ?))', after, id, range.since);
  }
  // One event more shows that there is another page.
  values.push(range ? range.limit + 1 : -1);
  const rows = prepare(
    `SELECT ${COLUMNS}, ${TEXT} FROM history_events e WHERE ${conditions.join(' AND ')} ORDER BY e.seq ${isBackward ? 'DESC' : 'ASC'} LIMIT ?`,
  ).iterate(...values) as Iterable<unknown> as Iterable<EventRow>;
  const events: ConversationEvent[] = [];
  let pageBytes = 0;
  for (const row of rows) {
    const event = toEvent(row, handle);
    events.push(event);
    // Texts can be long: what follows a full page is not read.
    if (range && pageBytes > PAGE_LIMIT) break;
    const isCut = isInsideMessage && events.length === 1;
    // Not the stored form, which can be longer than the text is on the page.
    pageBytes += !isCut && 'text' in event ? Buffer.byteLength(event.text) : 0;
  }
  return isBackward ? events.reverse() : events;
}

/** The position of the event of a turn that a later one continues or replaces. */
function mergedPosition(prepare: Prepare, id: number, turnId: string, type: ConversationEvent['type'], itemId: string | null) {
  // Both conditions on the type: the first one makes the partial index usable.
  const row = prepare(
    `SELECT seq FROM history_events
     WHERE type IN ('assistant_message', 'turn_finished') AND type = ? AND history_id = ? AND turn_id = ? AND item_id IS ?`,
  ).get(type, id, turnId, itemId);
  return row?.seq as number | undefined;
}

/**
 * The tool the latest turn started last and has not finished; null when there is none or the turn has ended.
 * @remarks Reads back from the latest event only as far as the answer needs.
 */
export function readRunningTool(prepare: Prepare, { id, handle }: StoredHistory): ToolStarted | null {
  const rows = prepare(`SELECT ${COLUMNS}, NULL AS text FROM history_events e WHERE e.history_id = ? ORDER BY e.seq DESC`).iterate(id);
  const finished = new Set<string | null>();
  let turnId: string | undefined;
  for (const row of rows as Iterable<unknown> as Iterable<EventRow>) {
    if (turnId === undefined) {
      turnId = row.turn_id;
      if (mergedPosition(prepare, id, turnId, 'turn_finished', null) !== undefined) return null;
    }
    if (row.turn_id !== turnId) return null;
    if (row.type === 'tool_finished') finished.add(row.item_id);
    else if (row.type === 'tool_started' && !finished.has(row.item_id)) return toEvent(row, handle) as ToolStarted;
  }
  return null;
}

/** The turns of a history in the order of their first events. */
export function readTurnIds(prepare: Prepare, { id }: StoredHistory): string[] {
  const rows = prepare('SELECT turn_id FROM history_events WHERE history_id = ? GROUP BY turn_id ORDER BY min(seq)').all(id);
  return rows.map(row => row.turn_id as string);
}

/** Stores an event, or merges it into the one it continues or replaces. */
export function storeEvent(prepare: Prepare, id: number, event: ConversationEvent): void {
  const { type, sequence, turnId, timestamp, sessionHandle: _handle, schemaVersion: _version, ...rest } = event;
  const { messageId, toolId, text, ...body } = rest as { messageId?: string; toolId?: string; text?: string };
  const itemId = messageId ?? toolId ?? null;
  const storedType = type === 'assistant_delta' ? 'assistant_message' : type;
  const earlier = mergedPosition(prepare, id, turnId, storedType, itemId);
  const seq = earlier ?? sequence;
  if (earlier === undefined) {
    prepare('INSERT INTO history_events (history_id, seq, turn_id, type, at, item_id, body) VALUES (?, ?, ?, ?, ?, ?, ?)').run(
      id,
      seq,
      turnId,
      storedType,
      timestamp,
      itemId,
      JSON.stringify(body),
    );
  } else if (type !== 'assistant_delta') {
    prepare('UPDATE history_events SET at = ?, body = ? WHERE history_id = ? AND seq = ?').run(timestamp, JSON.stringify(body), id, seq);
    prepare('DELETE FROM history_texts WHERE history_id = ? AND seq = ?').run(id, seq);
  }
  if (text !== undefined) {
    prepare('INSERT INTO history_texts (history_id, seq, part, text) VALUES (?, ?, ?, ?)').run(id, seq, sequence, toFragment(text));
  }
}
