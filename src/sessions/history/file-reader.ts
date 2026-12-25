/**
 * Reads the history files of a session: consolidated `.json` snapshots, or the append-only `.jsonl`
 * log they are made from.
 *
 * @remarks
 * Consolidating streaming `assistant_delta` records into an `assistant_message` keeps the first
 * record's `sequence` while advancing `nextSequence`.
 * Recovers from ungraceful process crashes by ignoring torn trailing lines,
 * and maintains an in-memory snapshot cache bounded to 64 entries.
 *
 * @packageDocumentation
 */

import fs from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { readBoundedFile } from '../../storage/read.js';
import type { ConversationEvent } from '../../contracts/index.js';
import { validEventIdentifier } from '../../contracts/index.js';
import type { History, CachedHistorySnapshot } from './types.js';
import { SESSION_LIMIT, fileFor, logFileFor, statIfExists, validateStoredEvent, cloneHistory } from './types.js';

const historyCache = new Map<string, CachedHistorySnapshot>();
const MAX_HISTORY_CACHE_ENTRIES = 64;

/**
 * Clears the in-memory history snapshot cache.
 * Useful for tests or state resets.
 */
export function clearHistoryCache(): void {
  historyCache.clear();
}

/**
 * Invalidates the in-memory history snapshot cache for a specific session handle.
 *
 * @param handle - Session handle to invalidate.
 */
export function invalidateHistoryCache(handle: string): void {
  historyCache.delete(handle);
}

/**
 * Low-level history loader with automatic cache management and crash recovery.
 *
 * @remarks
 * Preserves each event's stored `sequence` position while folding `assistant_delta`
 * chunks and final `assistant_message` or `turn_finished` updates into their initial
 * turn record. Resulting `sequence` values remain strictly increasing with gaps
 * wherever intermediate delta records were combined.
 *
 * @param handle - Valid session handle.
 * @param forceLog - If true, bypasses the JSON snapshot and replays the JSONL log directly.
 * @returns History snapshot, or null when there is no history, with `forceLog` also when there is no log.
 * @throws When the stored history is damaged beyond a torn last line, or cannot be read.
 */
export async function load(handle: string, forceLog = false): Promise<History | null> {
  const jsonFile = fileFor(handle);
  const logFile = logFileFor(handle);

  let jsonStat: { mtimeMs: number; size: number } | null = null;
  let logStat: { mtimeMs: number; size: number } | null = null;
  jsonStat = await statIfExists(jsonFile);
  logStat = await statIfExists(logFile);

  if (!jsonStat && !logStat) {
    historyCache.delete(handle);
    return null;
  }

  const currentJsonMtime = jsonStat?.mtimeMs ?? 0;
  const currentJsonSize = jsonStat?.size ?? 0;
  const currentLogMtime = logStat?.mtimeMs ?? 0;
  const currentLogSize = logStat?.size ?? 0;

  if (!forceLog) {
    const cached = historyCache.get(handle);
    if (
      cached &&
      cached.jsonMtimeMs === currentJsonMtime &&
      cached.jsonSize === currentJsonSize &&
      cached.logMtimeMs === currentLogMtime &&
      cached.logSize === currentLogSize
    ) {
      historyCache.delete(handle);
      historyCache.set(handle, cached);
      return cloneHistory(cached.history);
    }
  }

  // Prefer jsonFile only if no logFile exists or jsonFile was updated at or after logFile
  if (!forceLog && jsonStat && (!logStat || jsonStat.mtimeMs >= logStat.mtimeMs)) {
    try {
      const raw = await readBoundedFile(jsonFile, SESSION_LIMIT);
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
      let seq = 0;
      for (const e of h.events) {
        validateStoredEvent(e, handle);
        if (e.sequence <= seq) throw new Error('Invalid history event.');
        seq = e.sequence;
      }
      if (h.nextSequence <= seq) throw new Error('Invalid history sequence counter.');

      historyCache.delete(handle);
      if (historyCache.size >= MAX_HISTORY_CACHE_ENTRIES) {
        const oldest = historyCache.keys().next().value;
        if (oldest) historyCache.delete(oldest);
      }
      historyCache.set(handle, {
        history: cloneHistory(h),
        jsonMtimeMs: currentJsonMtime,
        jsonSize: currentJsonSize,
        logMtimeMs: currentLogMtime,
        logSize: currentLogSize,
      });
      return cloneHistory(h);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw err;
    }
  }

  // Load from append-only logFile (.jsonl)
  if (logStat) {
    try {
      const raw = await readBoundedFile(logFile, SESSION_LIMIT);
      let schemaVersion: 1 = 1;
      let sessionHandle = handle;
      let workspace = '';
      let updatedAt = new Date(logStat.mtimeMs).toISOString();
      let nextSequence = 1;
      const events: ConversationEvent[] = [];

      let lineStart = 0;
      while (lineStart < raw.length) {
        const nextNl = raw.indexOf('\n', lineStart);
        const lineEnd = nextNl === -1 ? raw.length : nextNl;
        const line = raw.slice(lineStart, lineEnd).trim();
        lineStart = nextNl === -1 ? raw.length : nextNl + 1;
        if (!line) continue;

        let parsed: unknown;
        try {
          parsed = JSON.parse(line);
        } catch (parseErr) {
          // If the last non-empty line was truncated/incomplete (e.g. abrupt process crash), ignore it
          if (lineStart >= raw.length || raw.slice(lineStart).trim().length === 0) {
            break;
          }
          throw parseErr;
        }

        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('Invalid history record.');
        const item = parsed as Record<string, unknown>;
        if (item._type === 'header') {
          if (item.schemaVersion === 1) schemaVersion = 1;
          if (typeof item.workspace === 'string') workspace = item.workspace;
          if (typeof item.updatedAt === 'string' && Number.isFinite(Date.parse(item.updatedAt))) updatedAt = item.updatedAt;
          if (typeof item.nextSequence === 'number' && Number.isSafeInteger(item.nextSequence)) nextSequence = item.nextSequence;
        } else {
          const e = item as unknown as ConversationEvent;
          validateStoredEvent(e, handle);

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
          if (e.sequence >= nextSequence) nextSequence = e.sequence + 1;
          updatedAt = e.timestamp;
        }
      }

      const revision = createHash('sha256').update(raw).digest('hex');
      const h: History = { schemaVersion, sessionHandle, workspace, updatedAt, revision, nextSequence, events };
      if (!forceLog) {
        historyCache.delete(handle);
        if (historyCache.size >= MAX_HISTORY_CACHE_ENTRIES) {
          const oldest = historyCache.keys().next().value;
          if (oldest) historyCache.delete(oldest);
        }
        historyCache.set(handle, {
          history: cloneHistory(h),
          jsonMtimeMs: currentJsonMtime,
          jsonSize: currentJsonSize,
          logMtimeMs: currentLogMtime,
          logSize: currentLogSize,
        });
      }
      return cloneHistory(h);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw err;
    }
  }

  return null;
}

/** Bytes read per step while scanning a log backward for its last record. */
const TAIL_BLOCK_BYTES = 8 * 1024;

/**
 * Finds a torn final record left by a crash (AUDIT-001-A16-A18).
 *
 * @remarks Reads backward in 8 KiB blocks (`TAIL_BLOCK_BYTES`) until it holds the last
 * non-blank line whole, so it reads about one record instead of the whole log (up to
 * `SESSION_LIMIT`), which `load()` has read already. Records have no size limit: the scan
 * continues to the file start if needed. Lines are split on `\n` bytes and decoded whole, so
 * UTF-8 sequences never break. Semantics match the former whole-file scan: trailing blank
 * lines are ignored, a final record that parses is kept (with or without its newline), and
 * an unparsable one is removed together with everything after it.
 * @param logFile - The `.jsonl` log, read under the history lock.
 * @param size - Its current size in bytes.
 * @returns The byte length to truncate the log to, or `null` when its last record is whole
 * or it holds only blank lines.
 */
export async function tornTailOffset(logFile: string, size: number): Promise<number | null> {
  const handle = await fs.open(logFile, 'r');
  try {
    let tail = Buffer.alloc(0);
    let position = size;
    while (position > 0) {
      const length = Math.min(TAIL_BLOCK_BYTES, position);
      position -= length;
      const block = Buffer.alloc(length);
      // A read may return fewer bytes than asked; fill the block, and on an early end of file
      // (the log shrank) keep the log as it is rather than judge a record from a gap.
      for (let filled = 0; filled < length;) {
        const { bytesRead } = await handle.read(block, filled, length - filled, position + filled);
        if (bytesRead === 0) return null;
        filled += bytesRead;
      }
      tail = Buffer.concat([block, tail]);
      // Lines after the first `\n` in `tail` are complete; the first one is complete only at the file start.
      let end = tail.length;
      // A negative offset would count from the end of the buffer, so the search stops at index 0.
      const previousNewline = (before: number) => (before > 0 ? tail.lastIndexOf(0x0a, before - 1) : -1);
      for (let newline = previousNewline(end); ; newline = previousNewline(newline)) {
        if (newline < 0 && position > 0) break;
        const start = newline + 1;
        const line = tail.subarray(start, end).toString('utf8').trim();
        if (line.length > 0) {
          try {
            JSON.parse(line);
            return null;
          } catch {
            return position + start;
          }
        }
        if (newline < 0) return null;
        end = newline;
      }
    }
    return null;
  } finally {
    await handle.close();
  }
}
