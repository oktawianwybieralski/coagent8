/**
 * History in the SQLite database of a data directory (#382).
 *
 * @remarks
 * A removal has two parts: one transaction takes the history away from readers, then its content is
 * deleted in short steps, because deleting 10 MiB at once can block the event loop too long. Content
 * that a crash left between the parts goes with the next removal.
 *
 * @packageDocumentation
 */

import { randomUUID } from 'node:crypto';
import { setImmediate as nextLoop } from 'node:timers/promises';
import { ToolError, type AdapterEvent, type ConversationEvent } from '../../contracts/index.js';
import type { Database, Prepare } from '../../storage/database.js';
import { LockTimeoutError } from '../../storage/lock.js';
import { canonicalPath } from '../../workspace/identity.js';
import { sanitizeHandle } from '../identity.js';
import { DamagedRecordError, type RecordTable } from '../record-store.js';
import { recordedProcessAlive, updateRecord, type RecordPlace, type RecordWait } from '../record-update.js';
import { readEvents, readRunningTool, readTurnIds, insertEvent, storeEvent } from './database-events.js';
import type { HistoryAppender, HistoryStore } from './store.js';
import { RETENTION_MS, SESSION_LIMIT, TOTAL_LIMIT, toConversationEvent, type History, type HistoryTurn } from './types.js';

/** Time a step of a removal or an import takes before its commit. */
const STEP_MS = 10;
/** Events deleted by one statement: well under a millisecond of work. */
const EVENTS_PER_DELETE = 100;
/** Pages given back to the file system by one step. */
const PAGES_PER_STEP = 256;
/** How often a write makes room before it is refused, since another process can use the room up first. */
const MAX_ROOM_ATTEMPTS = 100;

interface SessionRow {
  id: number;
  handle: string;
  workspace: string;
  next_sequence: number;
  revision: string;
  bytes: number;
  updated_at: number;
}

function sessionRow(prepare: Prepare, handle: string): SessionRow | undefined {
  if (!sanitizeHandle(handle)) throw new Error('Invalid history handle.');
  return prepare('SELECT * FROM history_sessions WHERE handle = ?').get(handle) as SessionRow | undefined;
}

/** Takes a history away from readers; a new one of the same session begins again. */
const hide = (prepare: Prepare, handle: string) =>
  void prepare('UPDATE history_sessions SET handle = NULL, removed_handle = handle WHERE handle = ?').run(handle);

const storedBytes = (prepare: Prepare) => prepare('SELECT coalesce(sum(bytes), 0) AS bytes FROM history_sessions').get()!.bytes as number;

/** What is stored once the content of removed histories is deleted. */
const readableBytes = (prepare: Prepare) =>
  prepare('SELECT coalesce(sum(bytes), 0) AS bytes FROM history_sessions WHERE handle IS NOT NULL').get()!.bytes as number;

/** The size an event is accounted for with: the one of its line in a log. */
const accountedBytes = (event: ConversationEvent) => Buffer.byteLength(JSON.stringify(event)) + 1;

/** Stores what is known of a history besides its events, and gives its id. */
function storeSession(prepare: Prepare, session: Omit<SessionRow, 'id'>): number {
  const { handle, workspace, next_sequence, revision, bytes, updated_at } = session;
  const { id } = prepare(
    `INSERT INTO history_sessions (handle, workspace, next_sequence, revision, bytes, updated_at) VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT (handle) DO UPDATE SET next_sequence = excluded.next_sequence, revision = excluded.revision,
       bytes = excluded.bytes, updated_at = excluded.updated_at
     RETURNING id`,
  ).get(handle, workspace, next_sequence, revision, bytes, updated_at)!;
  return id as number;
}

/** Repeats a step in transactions of its own until it reports that nothing is left. */
async function inSteps(database: Database, step: (prepare: Prepare) => boolean, wait?: RecordWait): Promise<void> {
  while (await database.transact(step, wait)) await nextLoop();
}

/**
 * Stores a whole history that was written elsewhere, for a session that has none, with its numbers, times
 * and revision. It is done in several transactions, so until the end a reader sees a part of it.
 * @param writtenAt - Time of its last write in whole milliseconds, from which its retention counts; it
 * takes the place of `updatedAt`.
 * @throws When two events have the same number, and what {@link Database.transact} throws.
 */
export async function storeWrittenHistory(database: Database, history: History, writtenAt: number, wait?: RecordWait): Promise<void> {
  const { sessionHandle: handle, workspace, nextSequence: next_sequence, revision, events } = history;
  const id = await database.transact(
    prepare => storeSession(prepare, { handle, workspace, next_sequence, revision, bytes: 0, updated_at: writtenAt }),
    wait,
  );
  let stored = 0;
  await inSteps(
    database,
    prepare => {
      const until = performance.now() + STEP_MS;
      let bytes = 0;
      while (stored < events.length && performance.now() < until) {
        const event = events[stored++];
        insertEvent(prepare, id, event);
        bytes += accountedBytes(event);
      }
      prepare('UPDATE history_sessions SET bytes = bytes + ? WHERE id = ?').run(bytes, id);
      return stored < events.length;
    },
    wait,
  );
}

/**
 * Stores the events of a turn and accounts for them as for lines of a log, so that a message that was
 * streamed and then sent whole counts twice, as in the files.
 * @returns 0, or with nothing stored the bytes to account for when they do not fit into the total limit.
 */
function storeEvents(prepare: Prepare, turn: HistoryTurn, owner: string, events: AdapterEvent[]): number {
  const session = sessionRow(prepare, turn.handle);
  if (session && session.workspace !== owner) throw new Error('History workspace mismatch.');
  let sequence = session?.next_sequence ?? 1;
  const stored = events.map(event => toConversationEvent(event, turn, sequence++));
  const added = stored.reduce((sum, event) => sum + accountedBytes(event), 0);
  const bytes = (session?.bytes ?? 0) + added;
  if (bytes > SESSION_LIMIT) throw new Error('History session limit reached.');
  if (storedBytes(prepare) + added > TOTAL_LIMIT) return added;
  const id = storeSession(prepare, {
    handle: turn.handle,
    workspace: owner,
    next_sequence: sequence,
    revision: randomUUID(),
    bytes,
    updated_at: Date.now(),
  });
  for (const event of stored) storeEvent(prepare, id, event);
  return 0;
}

/** The process a session record names for its running turn. */
function turnProcess(sessions: RecordTable, handle: string): { pid?: number | null; identity?: string | null } {
  try {
    const record = sessions.read(handle) as { activePid?: number | null; activePidIdentity?: string | null } | undefined;
    return { pid: record?.activePid, identity: record?.activePidIdentity };
  } catch (err) {
    // A damaged record names no process, as in the files.
    if (err instanceof DamagedRecordError) return {};
    throw err;
  }
}

/**
 * The histories of a database.
 * @param sessions - Session records of the same database: a session whose turn runs keeps its history.
 */
export function openDatabaseHistory(database: Database, sessions: RecordTable): HistoryStore {
  /** Deletes the content of removed histories. */
  async function deleteRemoved(wait?: RecordWait): Promise<void> {
    const next = (prepare: Prepare) => prepare('SELECT id FROM history_sessions WHERE handle IS NULL LIMIT 1').get()?.id as number;
    if (database.readNow(next) === undefined) return;
    await inSteps(
      database,
      prepare => {
        const until = performance.now() + STEP_MS;
        const id = next(prepare);
        if (id === undefined) return false;
        const texts = prepare('DELETE FROM history_texts WHERE id = (SELECT id FROM history_texts WHERE history_id = ? LIMIT 1)');
        const events = prepare(
          'DELETE FROM history_events WHERE history_id = ? AND seq IN (SELECT seq FROM history_events WHERE history_id = ? LIMIT ?)',
        );
        do {
          if (!texts.run(id).changes && !events.run(id, id, EVENTS_PER_DELETE).changes) {
            prepare('DELETE FROM history_sessions WHERE id = ?').run(id);
            return next(prepare) !== undefined;
          }
        } while (performance.now() < until);
        return true;
      },
      wait,
    );
  }

  /** Gives the free pages of the database back to the file system. */
  async function returnFreePages(wait?: RecordWait): Promise<void> {
    if (!database.readNow(prepare => prepare('PRAGMA freelist_count').get()?.freelist_count)) return;
    await inSteps(database, prepare => prepare(`PRAGMA incremental_vacuum(${PAGES_PER_STEP})`).all().length === PAGES_PER_STEP, wait);
  }

  /** The place of a history for a change that can only take it away from readers; its content stays until {@link deleteRemoved}. */
  const historyPlace = (handle: string): RecordPlace => ({
    name: `history ${handle}`,
    apply(decide, options) {
      let decided: ReturnType<typeof decide>;
      return database.transact(
        prepare => {
          decided = decide();
          if (decided?.remove) hide(prepare, handle);
          return decided;
        },
        options,
        () => decided?.stored?.(),
      );
    },
  });

  /**
   * Takes a history away from readers, unless it was written since it was listed or its session has a running turn.
   * @param isNeeded - Asked in the transaction, so that no other process can have made the removal needless.
   */
  async function removeIdle({ handle, updated_at }: SessionRow, wait?: RecordWait, isNeeded = () => true): Promise<void> {
    try {
      await updateRecord({
        place: historyPlace(handle),
        read: () => ({
          turn: turnProcess(sessions, handle),
          writtenAt: database.readNow(prepare => prepare('SELECT updated_at FROM history_sessions WHERE handle = ?').get(handle))
            ?.updated_at,
        }),
        processes: ({ turn }, answers) => void recordedProcessAlive(turn.pid, turn.identity, answers),
        change: ({ turn, writtenAt }, answers) => {
          const isIdle = writtenAt === updated_at && !recordedProcessAlive(turn.pid, turn.identity, answers);
          return { remove: isIdle && isNeeded(), result: undefined };
        },
        options: wait,
      });
    } catch (err) {
      // New turns kept beginning in the session, so its history is in use.
      if (!(err instanceof ToolError && err.code === 'SESSION_BUSY')) throw err;
    }
  }

  /** The histories written last at `time` or before, the oldest first. */
  const writtenUntil = (time: number) =>
    database.readNow(prepare =>
      prepare('SELECT * FROM history_sessions WHERE updated_at <= ? AND handle IS NOT NULL ORDER BY updated_at').all(time),
    ) as unknown as SessionRow[];

  /**
   * Removes other histories, the oldest first, until so many bytes more fit into the total limit.
   * @returns Whether they fit now.
   */
  async function makeRoom(bytes: number, keep?: string, wait?: RecordWait): Promise<boolean> {
    const isFull = () => database.readNow(readableBytes) + bytes > TOTAL_LIMIT;
    for (const history of writtenUntil(Date.now())) {
      if (!isFull()) break;
      if (history.handle !== keep) await removeIdle(history, wait, isFull);
    }
    await deleteRemoved(wait);
    await returnFreePages(wait);
    return !isFull();
  }

  async function prune(keep?: string, wait?: RecordWait): Promise<void> {
    for (const history of writtenUntil(Date.now() - RETENTION_MS)) if (history.handle !== keep) await removeIdle(history, wait);
    if (!(await makeRoom(0, keep, wait))) throw new Error('History total limit reached.');
  }

  return {
    read: (handle, range) =>
      database.read(prepare => {
        const session = sessionRow(prepare, handle);
        if (!session) return null;
        return {
          schemaVersion: 1,
          sessionHandle: handle,
          workspace: session.workspace,
          updatedAt: new Date(session.updated_at).toISOString(),
          revision: session.revision,
          nextSequence: session.next_sequence,
          events: readEvents(prepare, session, range),
        };
      }),
    runningTool: handle =>
      database.read(prepare => {
        const session = sessionRow(prepare, handle);
        return session ? { workspace: session.workspace, tool: readRunningTool(prepare, session) } : null;
      }),
    turnIds: handle =>
      database.read(prepare => {
        const session = sessionRow(prepare, handle);
        return session ? { workspace: session.workspace, turnIds: readTurnIds(prepare, session) } : null;
      }),
    appender(turn): HistoryAppender {
      const owner = canonicalPath(turn.workspace);
      let hasPruned = false;
      return async (events, _isStreaming, wait) => {
        if (!hasPruned) {
          hasPruned = true;
          await prune(turn.handle, wait);
        }
        for (let attempt = 0; ; attempt++) {
          const bytes = await database.transact(prepare => storeEvents(prepare, turn, owner, events), wait);
          if (!bytes) return;
          if (attempt === MAX_ROOM_ATTEMPTS || !(await makeRoom(bytes, turn.handle, wait))) throw new Error('History total limit reached.');
        }
      };
    },
    async remove(handle, workspace, recordedWorkspace) {
      const caller = canonicalPath(workspace);
      const isRecordedElsewhere = Boolean(recordedWorkspace) && canonicalPath(recordedWorkspace!) !== caller;
      let isStored: boolean;
      try {
        isStored = await database.transact(prepare => {
          const session = sessionRow(prepare, handle);
          if (!session) {
            // An earlier removal can have left content, which goes below.
            const left = prepare('SELECT 1 FROM history_sessions WHERE removed_handle = ? AND workspace = ?').get(handle, caller);
            return left !== undefined;
          }
          if (isRecordedElsewhere || session.workspace !== caller) throw new Error('History workspace mismatch.');
          hide(prepare, handle);
          return true;
        });
      } catch (err) {
        if (!(err instanceof LockTimeoutError)) throw err;
        throw new Error('The history storage is busy, so nothing was removed. Try again shortly.', { cause: err });
      }
      try {
        await deleteRemoved();
      } catch (err) {
        throw new Error(
          `The history can no longer be read, but its content is not all deleted yet: ${(err as Error).message} Try again; the next removal or turn deletes it too.`,
          { cause: err },
        );
      }
      // The content is deleted and overwritten, so the removal is complete; a later one or a turn returns the pages.
      await returnFreePages().catch(() => {});
      return isStored ? [handle] : [];
    },
    prune: ({ keep, wait } = {}) => prune(keep, wait),
  };
}
