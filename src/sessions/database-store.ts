/**
 * State in the SQLite database of a data directory (#381).
 *
 * @packageDocumentation
 */
import { BufferLimitError } from '../contracts/error.js';
import { DatabaseError } from '../storage/database-error.js';
import { openDatabase, type OpenDatabaseOptions, type Prepare } from '../storage/database.js';
import { LockTimeoutError } from '../storage/lock.js';
import { openDatabaseHistory } from './history/database-store.js';
import type { RecordChange } from './record-update.js';
import { DamagedRecordError, type AgingRecordTable, type StateStore } from './record-store.js';

/**
 * Longest stored text of one record or result. A longer one is refused when it is written, so that
 * the end of a task can still be stored with a short note in place of its result.
 */
const MAX_TEXT_BYTES = 8 * 1024 * 1024;

type Row = Record<string, unknown>;

function toText(value: unknown): string {
  const text = JSON.stringify(value);
  if (Buffer.byteLength(text) > MAX_TEXT_BYTES) throw new BufferLimitError('The record is too long for the database.');
  return text;
}

function toObject(text: unknown): object {
  const value: unknown = JSON.parse(text as string);
  if (!value || typeof value !== 'object') throw new TypeError('The stored value is not an object.');
  return value;
}

/** How records of one kind are laid out in their table. */
interface Layout {
  table: string;
  /** Columns of a record, besides `handle`. */
  toColumns(record: object): Record<string, string | number | null>;
  toRecord(row: Row): unknown;
  /** Columns a list reads. */
  listed: string;
  /** Column with the time of the last write. */
  writtenAt?: string;
}

const SESSIONS: Layout = {
  table: 'sessions',
  toColumns: record => ({ record: toText(record) }),
  toRecord: row => toObject(row.record),
  listed: 'record',
};

const TASKS: Layout = {
  table: 'tasks',
  toColumns: task => {
    const { result, ...record } = task as { result?: unknown };
    return { record: toText(record), result: result === undefined ? null : toText(result), updated_at: Date.now() };
  },
  toRecord: row => ({ ...toObject(row.record), ...(row.result ? { result: toObject(row.result) } : {}) }),
  listed: 'record',
  writtenAt: 'updated_at',
};

const ROOTS: Layout = {
  table: 'roots',
  toColumns: record => ({ record: toText(record), updated_at: Date.now() }),
  toRecord: row => toObject(row.record),
  listed: 'record',
};

const CLAIMS: Layout = {
  table: 'request_claims',
  toColumns: claim => {
    const { pid, identity, token } = claim as { pid: number; identity?: string; token: string };
    return { pid, identity: identity ?? null, token, created_at: Date.now() };
  },
  toRecord: ({ pid, identity, token }) => ({ pid, identity, token }),
  listed: 'pid, identity, token',
  writtenAt: 'created_at',
};

type OpenDatabase = Awaited<ReturnType<typeof openDatabase>>;

function databaseTable(database: OpenDatabase, { table, toColumns, toRecord, listed, writtenAt = '' }: Layout): AgingRecordTable {
  const interpret = (handle: string, row: Row): unknown => {
    try {
      return toRecord(row);
    } catch (err) {
      throw new DamagedRecordError(`record ${handle}`, err);
    }
  };
  const store = (prepare: Prepare, handle: string, record: object) => {
    const columns = toColumns(record);
    const names = Object.keys(columns);
    prepare(
      `INSERT INTO ${table} (handle, ${names.join(', ')}) VALUES (?${', ?'.repeat(names.length)})
       ON CONFLICT (handle) DO UPDATE SET ${names.map(name => `${name} = excluded.${name}`).join(', ')}`,
    ).run(handle, ...Object.values(columns));
  };
  const remove = (prepare: Prepare, handle: string) => void prepare(`DELETE FROM ${table} WHERE handle = ?`).run(handle);
  return {
    has: handle => database.readNow(prepare => prepare(`SELECT 1 FROM ${table} WHERE handle = ?`).get(handle)) !== undefined,
    read(handle) {
      const row = database.readNow(prepare => prepare(`SELECT * FROM ${table} WHERE handle = ?`).get(handle));
      return row && interpret(handle, row);
    },
    entries({ sessionHandle, nativeSessionId } = {}) {
      const [column, value] = sessionHandle ? ['session_handle', sessionHandle] : ['native_session_id', nativeSessionId];
      const rows = database.readNow(prepare => {
        const list = `SELECT handle, ${listed} FROM ${table}`;
        if (!value) return prepare(`${list} ORDER BY handle`).all();
        // A damaged record can lack the session handle; a sound one often lacks the native id.
        const damaged = sessionHandle ? ` OR ${column} IS NULL` : '';
        return prepare(`${list} WHERE ${column} = ?${damaged} ORDER BY handle`).all(value);
      });
      return rows.map(row => {
        const handle = row.handle as string;
        return { handle, name: handle, read: () => interpret(handle, row) };
      });
    },
    write: (handle, record, options) => database.transact(prepare => store(prepare, handle, record), options),
    remove: handle => database.transact(prepare => remove(prepare, handle)),
    // A transaction keeps out every other change, so a group needs nothing more.
    place: handle => ({
      name: handle,
      apply<C extends RecordChange<object, unknown>>(decide: () => C | undefined, options?: Parameters<typeof database.transact>[1]) {
        let decided: C | undefined;
        return database.transact(
          prepare => {
            decided = decide();
            if (decided?.write !== undefined) store(prepare, handle, decided.write);
            else if (decided?.remove) remove(prepare, handle);
            return decided;
          },
          options,
          () => decided?.stored?.(),
        );
      },
    }),
    writtenAt: handle =>
      database.readNow(prepare => prepare(`SELECT ${writtenAt} AS at FROM ${table} WHERE handle = ?`).get(handle))?.at as
        number | undefined,
    writtenUntil: time =>
      database
        .readNow(prepare => prepare(`SELECT handle FROM ${table} WHERE ${writtenAt} <= ?`).all(time))
        .map(row => row.handle as string),
  };
}

/**
 * Opens the database of a data directory as its state.
 * @throws DatabaseError when it cannot be used, and the errors of a wait for other processes.
 */
export async function openDatabaseStore(dataDir: string, options?: OpenDatabaseOptions): Promise<StateStore> {
  const database = await openDatabase(dataDir, options);
  const sessions = databaseTable(database, SESSIONS);
  return {
    sessions,
    tasks: databaseTable(database, TASKS),
    roots: databaseTable(database, ROOTS),
    claims: databaseTable(database, CLAIMS),
    history: openDatabaseHistory(database, sessions),
    eraseRemoved: () => database.checkpoint(),
    isStoreFailure: err => err instanceof DatabaseError || err instanceof LockTimeoutError,
    close: () => database.close(),
  };
}
