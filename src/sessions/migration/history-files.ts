/**
 * What the two history files of a session in 0.8 say: a `.jsonl` log that each write appended to, and a `.json`
 * snapshot of its combined events.
 *
 * @packageDocumentation
 */

import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import type { ConversationEvent } from '../../contracts/index.js';
import { validEventIdentifier } from '../../contracts/index.js';
import { readBoundedFile } from '../../storage/read.js';
import { SESSION_LIMIT, validateStoredEvent, type History } from '../history/types.js';

/**
 * The history in the text of a `.json` snapshot, whatever the numbers of its events.
 * @throws When it is otherwise no valid history of this session.
 */
export function parseSnapshotEvents(raw: string, handle: string): History {
  const h = JSON.parse(raw) as History;
  if (h.revision == null) h.revision = createHash('sha256').update(raw).digest('hex');
  if (!validEventIdentifier(h.revision)) throw new Error('Invalid history revision.');
  if (
    h.schemaVersion !== 1 ||
    h.sessionHandle !== handle ||
    typeof h.workspace !== 'string' ||
    !Number.isSafeInteger(h.nextSequence) ||
    !Array.isArray(h.events) ||
    !Number.isFinite(Date.parse(h.updatedAt))
  )
    throw new Error('Invalid history schema.');
  for (const e of h.events) validateStoredEvent(e, handle);
  return h;
}

/** What the text of a log gives. Lines are counted from 1. */
export interface ParsedHistoryLog {
  /** The combined events, with `damage` those before it. */
  history: History;
  /** The last line, when it is no JSON: a crash cut it. Its event is left out. */
  tornLine?: number;
  /** The first line that is not valid, and why; nothing after it was read. */
  damage?: { line: number; error: Error };
}

/**
 * Replays the text of a `.jsonl` log.
 *
 * @remarks
 * Preserves each event's stored `sequence` position while folding `assistant_delta`
 * chunks and final `assistant_message` or `turn_finished` updates into their initial
 * turn record, which leaves gaps wherever records were combined. The order of the stored
 * numbers is not checked.
 *
 * @param writtenAtMs - Time of the last write, for a log without a time of its own.
 */
export function parseHistoryLog(raw: string, handle: string, writtenAtMs: number): ParsedHistoryLog {
  const history: History = {
    schemaVersion: 1,
    sessionHandle: handle,
    workspace: '',
    updatedAt: new Date(writtenAtMs).toISOString(),
    revision: createHash('sha256').update(raw).digest('hex'),
    nextSequence: 1,
    events: [],
  };
  let line = 0;
  for (let lineStart = 0; lineStart < raw.length;) {
    line++;
    const nextNl = raw.indexOf('\n', lineStart);
    const lineEnd = nextNl === -1 ? raw.length : nextNl;
    const text = raw.slice(lineStart, lineEnd).trim();
    lineStart = nextNl === -1 ? raw.length : nextNl + 1;
    if (!text) continue;

    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch (error) {
      // If the last non-empty line was truncated/incomplete (e.g. abrupt process crash), ignore it
      if (raw.slice(lineStart).trim().length === 0) return { history, tornLine: line };
      return { history, damage: { line, error: error as Error } };
    }
    try {
      replayLogRecord(history, parsed);
    } catch (error) {
      return { history, damage: { line, error: error as Error } };
    }
  }
  return { history };
}

/**
 * Adds one record of a log to the history before it.
 * @throws When it is no valid record; the history is then unchanged.
 */
function replayLogRecord(history: History, parsed: unknown): void {
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('Invalid history record.');
  const item = parsed as Record<string, unknown>;
  if (item._type === 'header') {
    if (typeof item.workspace === 'string') history.workspace = item.workspace;
    if (typeof item.updatedAt === 'string' && Number.isFinite(Date.parse(item.updatedAt))) history.updatedAt = item.updatedAt;
    if (typeof item.nextSequence === 'number' && Number.isSafeInteger(item.nextSequence)) history.nextSequence = item.nextSequence;
    return;
  }
  const e = item as unknown as ConversationEvent;
  validateStoredEvent(e, history.sessionHandle);

  const { events } = history;
  if (e.type === 'assistant_delta') {
    const idx = events.findIndex(x => x.turnId === e.turnId && x.type === 'assistant_message' && x.messageId === e.messageId);
    if (idx >= 0) {
      (events[idx] as { text: string }).text += e.text;
    } else {
      events.push({
        ...e,
        type: 'assistant_message',
      });
    }
  } else if (e.type === 'assistant_message') {
    const idx = events.findIndex(x => x.turnId === e.turnId && x.type === 'assistant_message' && x.messageId === e.messageId);
    if (idx >= 0) {
      events[idx] = { ...e, sequence: events[idx].sequence };
    } else {
      events.push(e);
    }
  } else if (e.type === 'turn_finished') {
    const idx = events.findIndex(x => x.turnId === e.turnId && x.type === 'turn_finished');
    if (idx >= 0) {
      events[idx] = { ...e, sequence: events[idx].sequence };
    } else {
      events.push(e);
    }
  } else {
    events.push(e);
  }
  if (e.sequence >= history.nextSequence) history.nextSequence = e.sequence + 1;
  history.updatedAt = e.timestamp;
}

/** Bytes read to find a log's header: room for the longest Windows path (32,767 characters) in UTF-8. */
const LOG_HEAD_BYTES = 128 * 1024;

/** First non-blank line of a log, cut at `LOG_HEAD_BYTES`, whatever the size of the log. */
async function firstLogLine(file: string): Promise<string> {
  const fd = await fs.open(file, 'r');
  try {
    const head = Buffer.alloc(LOG_HEAD_BYTES);
    let filled = 0;
    while (filled < head.length) {
      const { bytesRead } = await fd.read(head, filled, head.length - filled, filled);
      if (!bytesRead) break;
      filled += bytesRead;
    }
    return head.toString('utf8', 0, filled).trimStart().split('\n', 1)[0];
  } finally {
    await fd.close();
  }
}

/**
 * Workspace that a stored history file names: the header line of a `.jsonl` log, or a `.json` snapshot.
 *
 * @returns Null when the file is missing, or its content is too damaged, or as a snapshot too large,
 * to say. Other I/O errors propagate: a file that cannot be read now may still name its workspace.
 */
export async function storedWorkspace(file: string): Promise<string | null> {
  try {
    const isLog = file.endsWith('.jsonl');
    const parsed: unknown = JSON.parse(isLog ? await firstLogLine(file) : await readBoundedFile(file, SESSION_LIMIT));
    if (!parsed || typeof parsed !== 'object') return null;
    const { _type, workspace } = parsed as { _type?: unknown; workspace?: unknown };
    if (isLog && _type !== 'header') return null;
    return typeof workspace === 'string' && workspace ? workspace : null;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (err instanceof SyntaxError || code === 'ENOENT' || code === 'BUFFER_LIMIT') return null;
    throw err;
  }
}
