/**
 * Conversation history snapshot reading, LRU caching, crash recovery, and removal on request.
 *
 * @remarks
 * Reads consolidated `.json` snapshots or replays append-only `.jsonl` deltas.
 * Each event's `sequence` is its 1-based stored log position; consolidating
 * streaming `assistant_delta` records into an `assistant_message` keeps the
 * first record's `sequence` while advancing `nextSequence`, so sequence gaps in
 * consolidated history are expected and do not indicate lost events.
 * Recovers from ungraceful process crashes by ignoring torn trailing lines,
 * and maintains an in-memory snapshot cache bounded to 64 entries.
 *
 * @packageDocumentation
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { withFileLock, LockTimeoutError } from '../../storage/lock.js';
import { readBoundedFile } from '../../storage/read.js';
import { canonicalPath } from '../../workspace/identity.js';
import { redactDiagnostic } from '../../security/index.js';
import type { ConversationEvent } from '../../contracts/index.js';
import { validEventIdentifier, PROVIDERS } from '../../contracts/index.js';
import type { History, HistoryPage, HistoryPageOptions, CachedHistorySnapshot } from './types.js';
import { SESSION_LIMIT, getHistoryDir, fileFor, logFileFor, statIfExists, validateEvent, cloneHistory } from './types.js';
import { paginateHistory } from './page.js';
import { setHistoryEvictionCallback, adjustCapacityMeta } from './retention.js';

const historyCache = new Map<string, CachedHistorySnapshot>();
const MAX_HISTORY_CACHE_ENTRIES = 64;

// Connect retention eviction to history cache invalidation
setHistoryEvictionCallback(invalidateHistoryCache);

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
        if (
          e.schemaVersion !== 1 ||
          e.sessionHandle !== handle ||
          !Number.isSafeInteger(e.sequence) ||
          e.sequence <= seq ||
          typeof e.eventId !== 'string' ||
          typeof e.turnId !== 'string' ||
          !Number.isFinite(Date.parse(e.timestamp))
        )
          throw new Error('Invalid history event.');
        seq = e.sequence;
        validateEvent(e);
        if (
          Buffer.byteLength(
            JSON.stringify(
              e.type === 'assistant_message' || e.type === 'assistant_delta' || e.type === 'user_message' ? { ...e, text: '' } : e,
            ),
          ) > 8192
        )
          throw new Error('History event metadata exceeds storage limit.');
        if (!validEventIdentifier(e.eventId) || !validEventIdentifier(e.turnId) || !PROVIDERS.includes(e.provider))
          throw new Error('Invalid history event metadata.');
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
          if (
            Buffer.byteLength(
              JSON.stringify(
                e.type === 'assistant_message' || e.type === 'assistant_delta' || e.type === 'user_message' ? { ...e, text: '' } : e,
              ),
            ) > 8192
          )
            throw new Error('History event metadata exceeds storage limit.');
          if (!validEventIdentifier(e.eventId) || !validEventIdentifier(e.turnId) || !PROVIDERS.includes(e.provider))
            throw new Error('Invalid history event metadata.');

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

/**
 * Loads the complete conversation history for a given session handle.
 * Reads the `.jsonl` log, or the `.json` snapshot when it is as new as the log or there is no log.
 *
 * @param handle - Validated session handle string (e.g. `syn_sess_abc123`).
 * @returns History snapshot, or null if no history exists.
 * @throws When the stored history is damaged beyond a torn last line, or cannot be read.
 */
export async function getHistory(handle: string): Promise<History | null> {
  return await load(handle);
}

/**
 * Paginates through conversation history events for a given session handle.
 *
 * @remarks
 * Returned events carry their original stored `sequence` position; because
 * streaming deltas are combined into consolidated messages, gaps between
 * consecutive `sequence` values are normal and do not mean lost events.
 *
 * @param handle - Session handle to paginate.
 * @param workspace - Calling workspace path for ownership enforcement.
 * @param cursor - Optional opaque continuation cursor from a previous page.
 * @param limit - Page size limit (1..100, default 50).
 * @param options - Optional paging edge (`start` or `end`) and message-only filtering.
 * @returns Page object containing schemaVersion, sessionHandle, revision, events array, and nextCursor.
 */
export async function sessionHistory(
  handle: string,
  workspace: string,
  cursor?: string,
  limit = 50,
  options?: HistoryPageOptions,
): Promise<HistoryPage> {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw new Error('History limit must be 1..100.');
  if (options?.from !== undefined && options.from !== 'start' && options.from !== 'end') {
    throw new Error('History from must be "start" or "end".');
  }
  const h = await load(handle);
  if (!h || h.workspace !== canonicalPath(workspace)) throw new Error('History not found in this workspace.');
  return paginateHistory(h, handle, cursor, limit, options);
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
async function storedWorkspace(file: string): Promise<string | null> {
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

/**
 * Permanently removes the history files (.jsonl log and .json snapshot) of a session, damaged ones
 * too, and takes their bytes off the directory total.
 *
 * @remarks
 * Ownership is decided from what can still be read, not from a full load, which refuses a damaged
 * history (#421). One source that names another workspace is enough to refuse. A file that names the
 * workspace goes after one that does not, and stays when that one could not be removed: what is left
 * can then still be told to belong to the caller on another try.
 *
 * @param handle - Session handle to delete.
 * @param workspace - Calling workspace path for verification.
 * @param recordedWorkspace - Workspace in the session's own record, when there is one.
 * @returns Names of the removed files; empty when none was stored.
 * @throws When the handle is invalid or the history belongs to another workspace. Also when nothing
 * says whose it is, a file cannot be read to tell, a storage lock stays held, or a file cannot be
 * removed: these errors name the files that stay. Any other I/O error passes through as it is,
 * before a file is removed.
 */
export async function deleteHistory(handle: string, workspace: string, recordedWorkspace?: string | null): Promise<string[]> {
  const files = [fileFor(handle), logFileFor(handle)];
  const findStored = async () => {
    const found: Array<{ file: string; name: string; size: number }> = [];
    for (const file of files) {
      const stat = await statIfExists(file);
      if (stat) found.push({ file, name: path.basename(file), size: stat.size });
    }
    return found;
  };
  // Asked before the lock, since taking it would create a missing history directory.
  const present = await findStored();
  if (!present.length) return [];

  const dir = getHistoryDir();
  const stillIn = (names: string[]) => `Still in ${redactDiagnostic(dir)}: ${names.join(', ')}.`;
  try {
    return await withFileLock(path.join(dir, `${handle}.lock`), async () => {
      const stored = await findStored();
      if (!stored.length) return [];

      const caller = canonicalPath(workspace);
      const owners = recordedWorkspace ? [canonicalPath(recordedWorkspace)] : [];
      const naming: typeof stored = [];
      const silent: typeof stored = [];
      const unreadable: string[] = [];
      for (const entry of stored) {
        try {
          const owner = await storedWorkspace(entry.file);
          if (owner) owners.push(owner);
          (owner ? naming : silent).push(entry);
        } catch (err) {
          unreadable.push(`${entry.name} (${(err as NodeJS.ErrnoException).code ?? 'unknown error'})`);
        }
      }
      if (owners.some(owner => owner !== caller)) throw new Error('History workspace mismatch.');
      const allNames = stored.map(entry => entry.name);
      if (unreadable.length) {
        throw new Error(
          `Could not read which workspace the history belongs to: ${unreadable.join(', ')}. ${stillIn(allNames)} Try again, or delete these files yourself if the history is yours.`,
        );
      }
      if (!owners.length) {
        throw new Error(
          `The history is damaged and nothing readable says which workspace it belongs to. ${stillIn(allNames)} ` +
            'Delete these files yourself if the history is yours; otherwise CoAgent8 removes them after seven days without a change.',
        );
      }

      const removed: string[] = [];
      const kept: string[] = [];
      // Removed and accounted under one lock: a sweep in between would leave the files out of the
      // total, and their bytes would then be subtracted twice.
      await withFileLock(path.join(dir, '.capacity.lock'), async () => {
        let removedBytes = 0;
        const remove = async ({ file, name, size }: (typeof stored)[number]) => {
          try {
            await fs.rm(file, { force: true });
            removed.push(name);
            removedBytes += size;
          } catch (err) {
            kept.push(`${name} (${(err as NodeJS.ErrnoException).code ?? 'unknown error'})`);
          }
        };
        for (const entry of silent) await remove(entry);
        if (kept.length) kept.push(...naming.map(({ name }) => `${name} (kept to show whose history it is)`));
        else for (const entry of naming) await remove(entry);
        historyCache.delete(handle);
        if (!removedBytes) return;
        try {
          await adjustCapacityMeta(path.join(dir, '.capacity.meta'), -removedBytes);
        } catch {
          // A total left high only makes the next eviction earlier, and the next sweep recomputes
          // it: the files are gone, which is what the caller asked for.
        }
      });
      if (kept.length) {
        throw new Error(
          `Some files could not be removed. ${stillIn(kept)}${removed.length ? ` Removed: ${removed.join(', ')}.` : ''} Try again, or delete them yourself.`,
        );
      }
      return removed;
    });
  } catch (err) {
    // Both locks are taken before the first removal.
    if (!(err instanceof LockTimeoutError)) throw err;
    throw new Error(
      `The history storage is busy, so nothing was removed. ${stillIn(present.map(entry => entry.name))} Try again shortly.`,
      {
        cause: err,
      },
    );
  }
}

/**
 * Builds a mapping of turnId UUIDs to 1-based chronological turn sequence numbers.
 *
 * @param handle - Session handle to inspect.
 * @param workspace - Calling workspace path.
 * @returns Map from turnId string to 1-based turn number.
 */
export async function getTurnMapping(handle: string, workspace: string): Promise<Map<string, number>> {
  const h = await load(handle);
  const map = new Map<string, number>();
  if (!h || h.workspace !== canonicalPath(workspace)) return map;
  let turn = 0;
  for (const e of h.events) {
    if (!map.has(e.turnId)) {
      turn++;
      map.set(e.turnId, turn);
    }
  }
  return map;
}
