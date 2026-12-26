/**
 * Imports the state that 0.8 keeps in files into a new database (#383). Nothing uses it yet.
 *
 * @remarks
 * The database is published only when everything in it was compared with its source, so there is either no
 * database or a complete one, and an import that failed can simply be repeated. The old folders are only read.
 *
 * @packageDocumentation
 */
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { BRAND } from '../../brand.js';
import { ToolError } from '../../contracts/error.js';
import { openDatabase, type Database } from '../../storage/database.js';
import { storageWait } from '../../storage/lock.js';
import { readMigrationEntry, storeMigrationEntry, type MigrationEntry } from './entry.js';
import { importItem, type ImportedRecord } from './import-item.js';
import type { LegacyFinding, LegacyReason } from './legacy-files.js';
import { readLegacyState, type LegacyFolders, type LegacyHistory } from './legacy.js';

export interface ImportOptions {
  /** Said in the entry when the sessions come from the backup of another migration. */
  sharedSessions?: MigrationEntry['sharedSessions'];
  /** Cancels the import between two steps. */
  abortSignal?: AbortSignal;
  /** Runs when the database is complete, as the last step before it is published; it prevents that by throwing. */
  beforePublish?: () => void | Promise<void>;
}

/** The published database of a migration. */
export interface ImportResult {
  /** The report as the database holds it. */
  entry: MigrationEntry;
  /** Whether this call published it; otherwise another one of the same migration did. */
  isNew: boolean;
}

/** Files that every folder of a server can hold, and of which nothing has to be kept. */
const ROUTINE: ReadonlySet<LegacyReason> = new Set(['claim', 'lock', 'temporary', 'size-cache']);

/** The damaged record a finding stands for, or undefined when it stands for none. */
function damagedRecord({ kind, handle, reason, writtenAt }: LegacyFinding): ImportedRecord | undefined {
  const isDamaged = reason === 'damaged' || reason === 'not-a-file';
  if (!isDamaged || !kind || kind === 'history' || handle === undefined || writtenAt === undefined) return undefined;
  return { type: 'record', kind, handle, record: null, writtenAt };
}

/** Stores everything from the folders, then the entry `identity` belongs to. */
async function fill(
  database: Database,
  identity: Pick<MigrationEntry, 'id' | 'attempt' | 'folders' | 'sharedSessions'>,
  abortSignal: AbortSignal | undefined,
): Promise<void> {
  const counts = { session: 0, task: 0, root: 0, history: 0 };
  const findings: MigrationEntry['findings'] = { routine: {}, others: [] };
  let events = 0;
  const store = async (item: ImportedRecord | LegacyHistory) => {
    await importItem(database, item, { abortSignal });
    counts[item.type === 'history' ? 'history' : item.kind]++;
    if (item.type === 'history') events += item.history.events.length;
  };

  for await (const item of readLegacyState(identity.folders)) {
    storageWait({ abortSignal }).throwIfCancelled();
    if (item.type !== 'finding') {
      await store(item);
      continue;
    }
    if (item.reason === 'vanished') {
      const message = `The file ${item.file} disappeared from the old folder ${item.folder} during the import, so another program changes this folder.`;
      throw new ToolError('PROTOCOL_ERROR', message);
    }
    if (ROUTINE.has(item.reason)) findings.routine[item.reason] = (findings.routine[item.reason] ?? 0) + 1;
    else findings.others.push(item);
    const damaged = damagedRecord(item);
    if (damaged) await store(damaged);
  }

  const rows = {
    sessions: counts.session,
    tasks: counts.task,
    roots: counts.root,
    history_sessions: counts.history,
    history_events: events,
  };
  await database.transact(
    prepare => {
      for (const [table, given] of Object.entries(rows)) {
        const stored = prepare(`SELECT count(*) AS n FROM ${table}`).get()?.n;
        if (stored !== given) throw new ToolError('PROTOCOL_ERROR', `The table ${table} has ${stored} rows instead of ${given}.`);
      }
      const at = new Date().toISOString();
      storeMigrationEntry(prepare, { schemaVersion: 1, ...identity, importedAt: at, version: BRAND.SERVER_VERSION, counts, findings });
    },
    { abortSignal },
  );
}

/**
 * Creates the database of a data directory with the state from the old folders, unless this migration has
 * already done so.
 *
 * @remarks A failure after the publication, such as a cancellation in that moment, leaves the complete
 * database; the next call then reports it as published earlier.
 * @param folders - The old folders. No server may write to them.
 * @param id - Names the migration. A database of another one is refused and stays as it is.
 * @returns The report, once the database is published and closed again.
 * @throws ToolError `PROTOCOL_ERROR` when something cannot be read, stored or compared, when a file disappears,
 * or when the database that exists is not of this migration; `ABORTED` after a cancellation.
 * @throws DatabaseError when the database cannot be created or opened.
 */
export async function importLegacyState(
  dataDir: string,
  folders: LegacyFolders,
  id: string,
  { abortSignal, beforePublish, sharedSessions }: ImportOptions = {},
): Promise<ImportResult> {
  const [sessions, delegations, history] = [folders.sessions, folders.delegations, folders.history].map(folder => path.resolve(folder));
  const identity = {
    id,
    attempt: randomUUID(),
    folders: { sessions, delegations, history },
    ...(sharedSessions ? { sharedSessions } : {}),
  };
  const database = await openDatabase(dataDir, {
    abortSignal,
    content: { fill: filled => fill(filled, identity, abortSignal), beforePublish },
  });
  try {
    const entry = readMigrationEntry(database);
    if (entry?.id !== id) {
      const found = entry ? `was filled by the migration ${entry.id} on ${entry.importedAt}` : 'was not filled by a migration';
      throw new ToolError(
        'PROTOCOL_ERROR',
        `The database "${database.file}" exists and ${found}, so the migration ${id} did not change it.`,
      );
    }
    return { entry, isNew: entry.attempt === identity.attempt };
  } finally {
    database.close();
  }
}
