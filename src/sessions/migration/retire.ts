/**
 * Retires a database for its export while no server works with it, and takes that back.
 *
 * @packageDocumentation
 */
import { RETIRED_VERSION } from '../../storage/schema.js';
import { replaceVersion, type Database } from '../../storage/database.js';
import { otherActiveServer } from '../activity.js';
import { recordedProcessAlive, updateRecord, type ProcessAnswers, type RecordChange, type RecordWait } from '../record-update.js';
import { readExportEntry, replaceExportEntry, type ExportEntry } from './export-entry.js';
import type { WorkSeen } from './running-work.js';

/** A process that a record names for work that was running when it was written. */
interface Holder {
  /** What the process does, for an error. */
  work: string;
  pid: number;
  identity: string | null;
}

const HOLDERS = `
  SELECT 'session' AS what, handle, json_extract(record, '$.activePid') AS pid, json_extract(record, '$.activePidIdentity') AS identity
    FROM sessions WHERE json_extract(record, '$.activePid') IS NOT NULL
  UNION ALL
  SELECT 'task', handle, json_extract(record, '$.serverPid'), json_extract(record, '$.serverIdentity')
    FROM tasks WHERE json_extract(record, '$.state') = 'running'
  UNION ALL
  SELECT 'start of the task', handle, pid, identity FROM request_claims`;

const NEWEST = `
  SELECT max(at) AS at FROM (
    SELECT max(updated_at) AS at FROM tasks UNION ALL SELECT max(updated_at) FROM roots
    UNION ALL SELECT max(updated_at) FROM history_sessions UNION ALL SELECT max(created_at) FROM request_claims)`;

const NEWEST_SESSION = `SELECT max(json_extract(record, '$.lastUsedAt')) AS at FROM sessions`;

function holdersIn(database: Database): Holder[] {
  const holders: Holder[] = [];
  for (const { what, handle, pid, identity } of database.readNow(prepare => prepare(HOLDERS).all())) {
    // A damaged record names no process, as for the servers.
    if (typeof pid !== 'number') continue;
    holders.push({
      work: `the ${String(what)} ${String(handle)} is still running in process ${pid}`,
      pid,
      identity: typeof identity === 'string' ? identity : null,
    });
  }
  return holders;
}

const isAlive = ({ pid, identity }: Holder, answers?: ProcessAnswers) => recordedProcessAlive(pid, identity, answers);

export function isRetired(database: Database): boolean {
  return database.readNow(prepare => prepare('PRAGMA user_version').get()?.user_version) === RETIRED_VERSION;
}

/** The work that servers do with the database now. */
export function workInDatabase(dataDir: string, database: Database): WorkSeen {
  const server = otherActiveServer(dataDir);
  const work = server === undefined ? holdersIn(database).find(holder => isAlive(holder))?.work : `a server (process ${server}) is working`;
  const [written, used] = database.readNow(prepare => [prepare(NEWEST).get()?.at, prepare(NEWEST_SESSION).get()?.at]);
  const usedAt = Date.parse(String(used));
  return { work, newest: Math.max(typeof written === 'number' ? written : 0, Number.isFinite(usedAt) ? usedAt : 0) };
}

/**
 * Retires the database in one transaction, unless a record in it names a process that works.
 * @param entry - Says whose export this is; the version before is added.
 * @returns The stored entry; or, with nothing changed, the running work, or neither when the database is retired already:
 * a process that lost its lease can have done that right before.
 */
export async function retireDatabase(
  database: Database,
  entry: Omit<ExportEntry, 'userVersion'>,
  options: RecordWait,
): Promise<{ work?: string; entry?: ExportEntry }> {
  interface Seen {
    isDone: boolean;
    holders: Holder[];
  }
  return updateRecord<Seen, object, { work?: string; entry?: ExportEntry }>({
    place: {
      name: 'of the database',
      apply<C extends RecordChange<object, unknown>>(decide: () => C | undefined, wait?: RecordWait) {
        return database.transact(prepare => {
          const decided = decide();
          if (decided?.write) {
            const userVersion = replaceVersion(prepare, RETIRED_VERSION);
            const stored = Object.assign(decided.write, { userVersion }) as ExportEntry;
            replaceExportEntry(prepare, stored);
          }
          return decided;
        }, wait);
      },
    },
    read: () => ({ isDone: isRetired(database), holders: holdersIn(database) }),
    processes: ({ holders }, answers) => holders.forEach(holder => void isAlive(holder, answers)),
    change({ isDone, holders }, answers) {
      if (isDone) return { result: {} };
      const running = holders.find(holder => isAlive(holder, answers));
      if (running) return { result: { work: running.work } };
      const write = { ...entry } as ExportEntry;
      return { write, result: { entry: write } };
    },
    options,
  });
}

/**
 * Changes the entry of the export that `attempt` works on, or with null ends that export: the database is in use again.
 * @returns False, with nothing changed, when another call works on the export by now. The lease alone cannot tell
 * that: a process can be stopped between the look at it and the commit.
 */
export function changeExport(database: Database, attempt: string, change: (entry: ExportEntry) => ExportEntry | null): Promise<boolean> {
  return database.transact(prepare => {
    const entry = readExportEntry(database);
    if (entry?.attempt !== attempt) return false;
    const next = change(entry);
    replaceExportEntry(prepare, next);
    if (!next) replaceVersion(prepare, entry.userVersion);
    return true;
  });
}
