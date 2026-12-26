/**
 * Stores one thing read from the 0.8 folders in the database, and checks what the database gives back.
 *
 * @packageDocumentation
 */
import { setImmediate as nextLoop } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';
import { BufferLimitError, ToolError } from '../../contracts/error.js';
import type { Database } from '../../storage/database.js';
import { databaseStore, storeWrittenRecord } from '../database-store.js';
import { storeWrittenHistory } from '../history/database-store.js';
import type { HistoryStore } from '../history/store.js';
import type { History } from '../history/types.js';
import { DamagedRecordError, type RecordTable } from '../record-store.js';
import type { RecordWait } from '../record-update.js';
import type { LegacyHistory, LegacyRecord } from './legacy.js';

/** A record, or null in its place when it is damaged. */
export type ImportedRecord = Omit<LegacyRecord, 'record'> & { record: object | null };

/** Events that one step of a comparison reads; long texts end a step earlier. */
const EVENTS_PER_STEP = 500;

export const TABLES = { session: 'sessions', task: 'tasks', root: 'roots' } as const;

/** What the store gives for a handle: the record, null when it refuses it as damaged, undefined when there is none. */
function readBack(table: RecordTable, handle: string): unknown {
  try {
    return table.read(handle);
  } catch (err) {
    if (err instanceof DamagedRecordError) return null;
    throw err;
  }
}

/** Reads a history of the database in steps, because a long one at once blocks the event loop; the last step has no events. */
export async function* historySteps(store: HistoryStore, handle: string): AsyncGenerator<History> {
  for (let after = 0; ;) {
    const step = await store.read(handle, { direction: 'forward', after, offset: 0, limit: EVENTS_PER_STEP, messagesOnly: false });
    if (!step) return;
    yield step;
    if (!step.events.length) return;
    after = step.events[step.events.length - 1].sequence;
    await nextLoop();
  }
}

async function isHistoryStored(store: HistoryStore, { handle, history, writtenAt }: LegacyHistory): Promise<boolean> {
  const { schemaVersion, sessionHandle, workspace, revision, nextSequence, events } = history;
  const updatedAt = new Date(writtenAt).toISOString();
  let compared = 0;
  let isEnded = false;
  for await (const { events: next, ...head } of historySteps(store, handle)) {
    if (!isDeepStrictEqual(head, { schemaVersion, sessionHandle, workspace, updatedAt, revision, nextSequence })) return false;
    if (!isDeepStrictEqual(next, events.slice(compared, compared + next.length))) return false;
    compared += next.length;
    isEnded = !next.length;
  }
  return isEnded && compared === events.length;
}

/**
 * Stores a record or a history that the database does not have, and compares what its reader then gives.
 * @param wait - Its cancellation is noticed at each transaction.
 * @throws ToolError `PROTOCOL_ERROR` that names the item, when it cannot be stored or comes back different.
 * @throws DatabaseError, or ToolError `ABORTED` or `TIMEOUT`, for a failure that is not about the item.
 */
export async function importItem(database: Database, item: ImportedRecord | LegacyHistory, wait: RecordWait): Promise<void> {
  const { handle, writtenAt } = item;
  const what = item.type === 'history' ? `history of session ${handle}` : `${item.kind} record ${handle}`;
  const store = databaseStore(database);
  let isStored: boolean;
  try {
    if (item.type === 'history') {
      await storeWrittenHistory(database, item.history, writtenAt, wait);
      isStored = await isHistoryStored(store.history, item);
    } else {
      const table = TABLES[item.kind];
      await database.transact(prepare => storeWrittenRecord(prepare, table, handle, item.record, writtenAt), wait);
      // A long result has blocked the event loop once by now.
      await nextLoop();
      isStored =
        isDeepStrictEqual(readBack(store[table], handle), item.record) &&
        (table !== 'tasks' || store.tasks.writtenAt(handle) === writtenAt);
    }
  } catch (err) {
    if (err instanceof ToolError && !(err instanceof BufferLimitError)) throw err;
    throw new ToolError('PROTOCOL_ERROR', `The ${what} cannot be stored in the database: ${(err as Error).message}`, { cause: err });
  }
  if (!isStored) throw new ToolError('PROTOCOL_ERROR', `The ${what} came back from the database different from its file.`);
}
