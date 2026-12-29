/**
 * The records of one data directory as the panel reads them: a read-only connection that takes no writer
 * lock, creates and migrates nothing, and reads again only after another connection changed the database.
 *
 * @remarks
 * Without a `-wal` file no process has the database open, and it is opened as immutable, so no side file is
 * left behind. With one it is read like any reader of the database, which takes a place in its `-shm` index.
 *
 * @packageDocumentation
 */
import fs from 'node:fs';
import path from 'node:path';
import type { PanelWarning } from '../contracts/panel.js';
import { redactDiagnostic } from '../security/redaction.js';
import { databaseStore } from '../sessions/database-store.js';
import { isRootHandle, isTaskHandle } from '../sessions/identity.js';
import { progressEvent } from '../sessions/history/progress-line.js';
import { DamagedRecordError, type StateStore, type StoredEntry } from '../sessions/record-store.js';
import { isRootShaped, type RootRecord } from '../sessions/root-record.js';
import { parseSession } from '../sessions/session-record.js';
import { isTaskShaped, type DelegationTask, type TaskState } from '../sessions/task-record.js';
import type { SessionRecord } from '../sessions/types.js';
import { DATABASE_FILE, openDatabase, type Database } from '../storage/database.js';
import { DatabaseError } from '../storage/database-error.js';
import { LockTimeoutError } from '../storage/lock.js';
import { SCHEMA_STEPS } from '../storage/schema.js';

/** How long opening waits for another process before the next refresh tries again. */
const OPEN_TIMEOUT_MS = 500;
/** How long after a failed opening an unchanged database is tried again. */
const RETRY_MS = 5000;

export interface StoredTask {
  task: DelegationTask;
  handle: string;
  /** When the record was last written, told for a task recorded as running. */
  writtenAt?: number;
}

/** What one data directory holds of agents. */
export interface SourceRecords {
  tasks: StoredTask[];
  roots: RootRecord[];
  sessions: SessionRecord[];
  /** The latest event of the session of each entry recorded as running, by session handle. */
  progress: Map<string, string>;
}

/** A state a view can show; a record with another one is damaged. */
const TASK_STATES: Record<TaskState, true> = {
  running: true,
  completed: true,
  failed: true,
  cancelled: true,
  timed_out: true,
  interrupted: true,
  rate_limited: true,
};

const noRecords = (): SourceRecords => ({ tasks: [], roots: [], sessions: [], progress: new Map() });

export interface PanelDataSource {
  readonly dataDir: string;
  /** Reads what changed. A database that cannot be used gives a warning and no records, never an error. */
  refresh(): Promise<void>;
  records(): SourceRecords;
  warnings(): PanelWarning[];
  /** The open state, for reading a history; none while the database cannot be used. */
  store(): StateStore | undefined;
  close(): void;
}

/** The entries that can be read and are what `parse` expects, and how many are not. */
function readable<T>(entries: StoredEntry[], parse: (value: unknown, handle: string) => T | null): { found: T[]; damaged: number } {
  const found: T[] = [];
  let damaged = 0;
  for (const { handle, read } of entries) {
    try {
      const value = read();
      if (value === undefined) continue;
      const parsed = parse(value, handle);
      if (parsed) found.push(parsed);
      else damaged++;
    } catch (err) {
      if (!(err instanceof DamagedRecordError)) throw err;
      damaged++;
    }
  }
  return { found, damaged };
}

function readRecords(store: StateStore): { records: SourceRecords; damaged: number } {
  const tasks = readable<StoredTask>(store.tasks.entries(), (value, handle) =>
    isTaskHandle(handle) &&
    isTaskShaped(value) &&
    Object.hasOwn(TASK_STATES, value.state) &&
    typeof value.backend === 'string' &&
    typeof value.sessionHandle === 'string'
      ? { handle, task: value, ...(value.state === 'running' ? { writtenAt: store.tasks.writtenAt(handle) } : {}) }
      : null,
  );
  const roots = readable<RootRecord>(store.roots.entries(), (value, handle) =>
    isRootHandle(handle) && isRootShaped(value, handle) ? value : null,
  );
  const sessions = readable<SessionRecord>(store.sessions.entries(), parseSession);
  return {
    records: { tasks: tasks.found, roots: roots.found, sessions: sessions.found, progress: new Map() },
    damaged: tasks.damaged + roots.damaged + sessions.damaged,
  };
}

async function readProgress(store: StateStore, records: SourceRecords): Promise<void> {
  const running = new Set([
    ...records.tasks.filter(({ task }) => task.state === 'running').map(({ task }) => task.sessionHandle),
    ...records.sessions.filter(session => session.state === 'running').map(session => session.sessionHandle),
  ]);
  for (const handle of running) {
    try {
      const history = await store.history.read(handle, { direction: 'backward', offset: 0, limit: 1, messagesOnly: false });
      const latest = history?.events.at(0);
      if (latest) records.progress.set(handle, progressEvent(latest).text);
    } catch (err) {
      // A history that cannot be read costs its line only; an unusable database fails the next read of the records.
      if (err instanceof LockTimeoutError) return;
    }
  }
}

function warningOf(err: DatabaseError): PanelWarning {
  const kinds: Partial<Record<DatabaseError['failure'], PanelWarning['kind']>> = {
    missing: 'missing',
    older: 'older',
    newer: 'newer',
    corrupt: 'damaged',
    foreign: 'damaged',
  };
  return { kind: kinds[err.failure] ?? 'unavailable', message: redactDiagnostic(err.message, 512) };
}

/** @param dataDir - The data directory, which need not exist. */
export function createDataSource(dataDir: string): PanelDataSource {
  const file = path.join(dataDir, DATABASE_FILE);
  let records = noRecords();
  let warnings: PanelWarning[] = [];
  let open: { database: Database; store: StateStore; live: boolean; stamp: string; version?: number } | undefined;
  let failed: { stamp: string; at: number } | undefined;
  let knownLocal = false;
  let isClosed = false;

  const drop = () => {
    open?.database.close();
    open = undefined;
  };
  const without = (warning: PanelWarning) => {
    records = noRecords();
    warnings = [warning];
  };

  async function read(stamp: string, live: boolean): Promise<void> {
    if (!open) {
      const database = await openDatabase(dataDir, { inspect: true, knownLocal, timeoutMs: OPEN_TIMEOUT_MS });
      // Closed while it opened.
      if (isClosed) return database.close();
      knownLocal = true;
      open = { database, store: databaseStore(database), live, stamp };
    }
    const current = open;
    const changed = current.database.readNow(prepare => {
      const version = Number(prepare('PRAGMA data_version').get()?.data_version);
      if (version === current.version) return undefined;
      const schema = Number(prepare('PRAGMA user_version').get()?.user_version);
      if (schema < SCHEMA_STEPS.at(-1)!.version) return { version, older: true as const };
      return { version, older: false as const, ...readRecords(current.store) };
    });
    if (!changed) return;
    if (changed.older) {
      without({
        kind: 'older',
        message: 'The database has an older schema and is not read; a CoAgent8 server of this version updates it.',
      });
    } else {
      await readProgress(current.store, changed.records);
      records = changed.records;
      warnings = changed.damaged
        ? [{ kind: 'damaged', message: `${changed.damaged} stored record(s) cannot be read and are left out.` }]
        : [];
    }
    current.version = changed.version;
  }

  return {
    dataDir,
    async refresh() {
      if (isClosed) return;
      let stamp = '';
      try {
        const stats = fs.statSync(file, { throwIfNoEntry: false });
        if (!stats) {
          drop();
          without({ kind: 'missing', message: 'This data directory has no database yet.' });
          return;
        }
        const live = fs.existsSync(`${file}-wal`);
        stamp = `${live}:${stats.size}:${stats.mtimeMs}`;
        // An immutable connection notices no change, so a changed file is opened again.
        if (open && (open.live !== live || (!live && open.stamp !== stamp))) drop();
        if (!open && failed?.stamp === stamp && performance.now() - failed.at < RETRY_MS) return;
        await read(stamp, live);
        failed = undefined;
      } catch (err) {
        // Another process is in the way for a moment: what was read stands.
        if (err instanceof LockTimeoutError) return;
        drop();
        if (err instanceof DatabaseError) {
          // These are found in a file that the check of its place already passed.
          knownLocal ||= !['network', 'unavailable', 'missing', 'unsupported-node'].includes(err.failure);
          without(warningOf(err));
        } else if ((err as NodeJS.ErrnoException).code) {
          without({ kind: 'unavailable', message: redactDiagnostic((err as Error).message, 512) });
        } else throw err;
        failed = { stamp, at: performance.now() };
      }
    },
    records: () => records,
    warnings: () => warnings,
    store: () => open?.store,
    close() {
      isClosed = true;
      drop();
    },
  };
}
