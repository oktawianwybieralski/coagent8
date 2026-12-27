/**
 * Exports the database of a data directory back to the folders of 0.8 (#383).
 *
 * @remarks
 * Two commits divide it. The first retires the database: from then on no server writes to it. The second says that
 * the folders are complete; it is on the disk before the first fence goes, so a folder in the place of a fence
 * always means that nothing has to be written again. Before the first fence is removed a failure to write or place the
 * folders takes the first commit back; after it there is only forward, because an old server can work in the folders
 * from then on. A look at that fence that fails leaves the first commit.
 *
 * `delegations` and `history` come before `sessions`, since no turn of an old server starts without that one.
 *
 * @packageDocumentation
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { BRAND } from '../../brand.js';
import { ToolError } from '../../contracts/error.js';
import { DATABASE_FILE, hasDatabase, openDatabase, type Database } from '../../storage/database.js';
import { storageWait } from '../../storage/lock.js';
import { canonicalPath } from '../../workspace/identity.js';
import { readMigrationEntry, type MigrationEntry } from './entry.js';
import { moveRetiredAside, readExportEntry, replaceExportEntry, type ExportContent, type ExportEntry } from './export-entry.js';
import { FolderExport } from './export-folders.js';
import { fencesOf, isFolder, type Fences } from './fence.js';
import {
  foldersOf,
  isOwnPlace,
  isWithin,
  notesOf,
  realLocation,
  sessionsDirOf,
  writeIntent,
  type MigrationIntent,
  type NotedFolder,
} from './intent.js';
import type { LegacyFolders } from './legacy.js';
import { BOUNDS, explained, underBothLocks, underLock, type MoveBounds } from './locks.js';
import { isMovedBy, notesFor, recreatedFolders } from './published.js';
import { reportOf } from './report.js';
import { isRetired, retireDatabase, reuseDatabase, workInDatabase } from './retire.js';
import { RunningWork, RunningWorkError } from './running-work.js';

export interface ExportOptions {
  /** Cancels the export while the database can still be used again; later it has no effect. */
  abortSignal?: AbortSignal;
  bounds?: Partial<MoveBounds>;
}

/** What was exported, and where it is. */
export interface ExportReport extends ExportContent {
  /** The migration whose data this is. */
  id: string;
  exportedAt: string;
  folders: LegacyFolders;
  /**
   * The sessions folder of the migration, when it is not one of this data directory, also because that was moved or copied:
   * the sessions are then in the folder `sessions` of this data directory.
   */
  sharedSessionsDir?: string;
  /** Whether the retired database was moved aside. On Windows a program that has it open prevents that. */
  isDatabaseMoved: boolean;
}

/** No turn of an old server starts without `sessions`. */
const PLACING = ['delegations', 'history', 'sessions'] as const;

/** The export of one database under both locks. */
class Export {
  constructor(
    private readonly dataDir: string,
    private readonly moved: LegacyFolders,
    private readonly database: Database,
    private readonly abortSignal: AbortSignal | undefined,
    private readonly bounds: MoveBounds,
  ) {}

  async run(intent: MigrationIntent): Promise<Omit<ExportReport, 'isDatabaseMoved'>> {
    const migration = readMigrationEntry(this.database);
    const owner = migration?.id;
    if (!migration || owner !== intent.id) {
      throw new ToolError(
        'PROTOCOL_ERROR',
        `The database "${this.database.file}" belongs to ${owner ? `the migration ${owner}` : 'no migration'}, but migration.json to ${intent.id}. Nothing was changed. Put the database of that migration back and try again.`,
      );
    }
    const begun = this.#retiredEntry();
    if (begun) await this.#assertBegunHere(begun, intent);
    const sessionsDir = begun?.sessionsDir ?? (await this.#sessionsTarget(migration, notesOf(intent)));
    const run = () => this.#export(intent, migration, sessionsDir);
    // Without its parent it is the place of a data directory that was moved since, where nothing is to be created.
    if (sessionsDir === this.moved.sessions || !(await isFolder(path.dirname(sessionsDir)))) return run();
    // Another data directory can use the folder in this one as its sessions folder.
    return underLock(`${sessionsDir}.migration`, { timeoutMs: this.bounds.lockMs, abortSignal: this.abortSignal }, run);
  }

  async #export(intent: MigrationIntent, migration: MigrationEntry, sessionsDir: string): Promise<Omit<ExportReport, 'isDatabaseMoved'>> {
    let entry = await this.#retire(migration, sessionsDir, notesOf(intent));
    const folders = { ...this.moved, sessions: entry.sessionsDir };
    const fences = this.#fences(intent.id, folders);
    const writer = this.#writer(fences, entry);
    // Complete folders are written again as long as none is in its place: some of them can be lost.
    if (!entry.content || (await this.#isUnplaced(fences))) {
      try {
        entry = await this.#write(writer, entry);
        storageWait({ abortSignal: this.abortSignal }).throwIfCancelled();
      } catch (err) {
        throw await this.#undo(writer, entry, explained(err, this.dataDir));
      }
    }
    await this.#place(fences, writer, entry);
    const dataDirectory = await realLocation(this.dataDir);
    await writeIntent(this.dataDir, { ...intent, state: 'exported', exportedAt: entry.exportedAt, dataDirectory, folders });
    const { sessions: sharedSessionsDir } = this.moved;
    return {
      id: intent.id,
      exportedAt: entry.exportedAt,
      folders,
      ...(entry.sessionsDir === sharedSessionsDir ? {} : { sharedSessionsDir }),
      ...entry.content!,
    };
  }

  #fences(id: string, folders: LegacyFolders): Fences {
    return fencesOf(folders, { id, dataDir: this.dataDir, refusedMs: this.bounds.refusedMs });
  }

  #writer({ sessions, delegations, history }: Fences, { exportedAt }: ExportEntry): FolderExport {
    return new FolderExport(
      { database: this.database, exportedAt, abortSignal: this.abortSignal },
      { sessions: sessions.exported, delegations: delegations.exported, history: history.exported },
    );
  }

  /** The entry of a retired database, or null when the database is in use. */
  #retiredEntry(): ExportEntry | null {
    if (!isRetired(this.database)) return null;
    const entry = readExportEntry(this.database);
    if (entry) return entry;
    throw new ToolError(
      'PROTOCOL_ERROR',
      `The database "${this.database.file}" is retired, but does not say by which export. Nothing was changed. Restore it from a backup.`,
    );
  }

  /** @throws ToolError `PROTOCOL_ERROR` when the export began elsewhere: its sessions folder can be in use there. */
  async #assertBegunHere({ sessionsDir }: ExportEntry, intent: MigrationIntent): Promise<void> {
    const { sessions } = this.#fences(intent.id, { ...this.moved, sessions: sessionsDir });
    if (await isOwnPlace(this.dataDir, sessions, notesOf(intent))) return;
    throw new ToolError(
      'PROTOCOL_ERROR',
      `The export of the data in "${this.dataDir}" was interrupted while this data directory was at another place, and its sessions go to "${sessionsDir}". Nothing was changed. Move the directory back there and repeat the export; if this one is a copy, make it again after the export of the original has finished.`,
    );
  }

  /** Retires the database once no server works with it, or goes on with one that is retired. */
  async #retire(migration: MigrationEntry, sessionsDir: string, notes: NotedFolder[]): Promise<ExportEntry> {
    const { id } = migration;
    const retired = this.#retiredEntry();
    if (retired) return retired;
    await this.#assertFree(id, sessionsDir);
    const work = new RunningWork(() => Promise.resolve(workInDatabase(this.dataDir, this.database)), this.bounds, this.abortSignal);
    const deadline = performance.now() + this.bounds.workMs;
    for (;;) {
      await work.waitForNone(deadline);
      // Again, since the wait can be long.
      await this.#assertFree(id, sessionsDir);
      await this.#assertNoneRecreated(migration, notes);
      const outcome = await retireDatabase(
        this.database,
        { schemaVersion: 1, id, exportedAt: new Date().toISOString(), version: BRAND.SERVER_VERSION, sessionsDir },
        { abortSignal: this.abortSignal },
      );
      if ('entry' in outcome) return outcome.entry;
      // It began after the look; the next look waits for it.
      if (performance.now() >= deadline) throw new RunningWorkError(outcome.work);
    }
  }

  /** @throws ToolError `PROTOCOL_ERROR` when an old server has created a moved folder again: its files would be mixed with the exported ones. */
  async #assertNoneRecreated(migration: MigrationEntry, notes: NotedFolder[]): Promise<void> {
    const names = await recreatedFolders(this.dataDir, this.#fences(migration.id, this.moved), migration, notes);
    if (!names.length) return;
    throw new ToolError(
      'PROTOCOL_ERROR',
      `An older version of CoAgent8 has created these folders again after the migration: ${names.map(name => `"${this.moved[name]}"`).join(', ')}. Their files are not in the database, so the export would mix them with its own. Nothing was changed. Start the new version of CoAgent8: it waits until the older version has no running work, moves these files into the backups of the old folders and reports the folders. Then repeat the export, which leaves these files in the backups.`,
    );
  }

  /** The folder for the sessions: the one that this migration moved, when it is of this data directory, otherwise `sessions` in the data directory. */
  async #sessionsTarget(migration: MigrationEntry, notes: NotedFolder[]): Promise<string> {
    const { sessions } = this.moved;
    const own = await realLocation(path.join(this.dataDir, 'sessions'));
    const fences = this.#fences(migration.id, this.moved);
    const isTarget = (await isMovedBy(migration, fences, 'sessions')) && (await isOwnPlace(this.dataDir, fences.sessions, notes));
    return isTarget || canonicalPath(sessions) === canonicalPath(own) ? sessions : own;
  }

  /**
   * @throws ToolError `PROTOCOL_ERROR` when the place for the sessions has the fence of another migration, or is a folder
   * that the next call of the new version would not merge into a backup.
   */
  async #assertFree(id: string, sessions: string): Promise<void> {
    const fence = this.#fences(id, { ...this.moved, sessions }).sessions;
    const owner = await fence.owner();
    if (owner !== undefined && owner !== id) {
      throw new ToolError(
        'PROTOCOL_ERROR',
        `The sessions folder "${sessions}" was moved by the migration ${owner} of another data directory, which uses it too, so the sessions of "${this.dataDir}" have no place there. Nothing was changed. Export that data directory first.`,
      );
    }
    if (!(await isFolder(sessions))) return;
    if (sessions === this.moved.sessions) {
      if (isWithin(this.dataDir, sessions) || (await fence.isMoved())) return;
      throw new ToolError(
        'PROTOCOL_ERROR',
        `The sessions of "${this.dataDir}" have to be exported to "${sessions}", but there is a folder again, which another data directory can use, so the export would mix its sessions with them. Nothing was changed. Close the programs that use it, move this folder away and repeat the export. If its sessions are still needed, copy its files into the exported folder after that.`,
      );
    }
    throw new ToolError(
      'PROTOCOL_ERROR',
      `The sessions of "${this.dataDir}" have to be exported to "${sessions}", because their folder outside is not one of this data directory, but there is already a folder with that name, whose old sessions would be mixed with them. Nothing was changed. Move this folder away and repeat the export.`,
    );
  }

  async #write(writer: FolderExport, entry: ExportEntry): Promise<ExportEntry> {
    const content = await writer.write();
    const complete = { ...entry, content };
    await this.database.transact(prepare => replaceExportEntry(prepare, complete));
    return complete;
  }

  /** Whether the first fence still stands, so that no folder is in its place yet. */
  async #isUnplaced({ delegations }: Fences): Promise<boolean> {
    return (await delegations.owner()) === delegations.migration;
  }

  async #place(fences: Fences, writer: FolderExport, entry: ExportEntry): Promise<void> {
    try {
      for (const name of PLACING) {
        if ((await fences[name].exportState()) === 'missing') {
          throw new ToolError(
            'PROTOCOL_ERROR',
            `The exported folder "${fences[name].exported}" is gone. The database "${this.database.file}" still has its content.`,
          );
        }
      }
      for (const name of PLACING) {
        await fences[name].replace();
        await fences[name].sync();
      }
    } catch (err) {
      const cause = explained(err, this.dataDir);
      if (await this.#isUnplaced(fences)) throw await this.#undo(writer, entry, cause);
      throw new ToolError(
        cause instanceof ToolError ? cause.code : 'PROCESS_ERROR',
        `${cause.message} The export had already begun to put the folders in place, so it was not taken back. Nothing is lost. Repeat the export before you start 0.8: it goes on from there.`,
        { cause },
      );
    }
  }

  /**
   * Puts the database in use again and removes the written folders.
   * @returns The error for the caller: `cause`, and what could not be taken back.
   */
  async #undo(writer: FolderExport, entry: ExportEntry, cause: Error): Promise<Error> {
    try {
      // On a full disk the folders have taken the space. The next call writes them again in any case.
      await reuseDatabase(this.database, entry).catch(async () => {
        await writer.remove();
        await reuseDatabase(this.database, entry);
      });
    } catch (err) {
      return new ToolError(
        cause instanceof ToolError ? cause.code : 'PROCESS_ERROR',
        `${cause.message} After that, the database could not be put in use again: ${(err as Error).message} Nothing is lost. Repeat the export: it goes on from there.`,
        { cause },
      );
    }
    // The database is in use, so what stays here is only waste, which the next export removes.
    await writer.remove().catch(() => {});
    return cause;
  }
}

/** Removes what a call that ended or was stopped too early left of a complete export: the folders are in their places. */
async function clearExported(dataDir: string, folders: LegacyFolders, intent: MigrationIntent): Promise<void> {
  const { sessions, delegations, history } = fencesOf(folders, { id: intent.id, dataDir, refusedMs: 0 });
  const isOwn = await isOwnPlace(dataDir, sessions, notesOf(intent));
  for (const { exported } of [...(isOwn ? [sessions] : []), delegations, history]) {
    await fs.rm(exported, { recursive: true, force: true });
  }
  await moveRetiredAside(dataDir, intent.id);
}

/** What stands in for a lost `migration.json`, made from the entries of a database that an export has retired; null without such a database. */
async function retiredIntent(dataDir: string): Promise<MigrationIntent | null> {
  if (!(await hasDatabase(dataDir))) return null;
  const database = await openDatabase(dataDir, { create: false, acceptRetired: true });
  try {
    const migration = isRetired(database) ? readMigrationEntry(database) : null;
    const exported = migration && readExportEntry(database);
    if (!migration || exported?.id !== migration.id) return null;
    const folders = await foldersOf(dataDir, exported.sessionsDir, null);
    return {
      schemaVersion: 1,
      id: migration.id,
      state: 'done',
      startedAt: migration.importedAt,
      finishedAt: migration.importedAt,
      dataDirectory: await realLocation(dataDir),
      folders,
      sessionsFolders: notesFor(dataDir, folders.sessions, migration, null),
      report: reportOf(migration),
    };
  } finally {
    database.close();
  }
}

/** The intent of a finished migration, or the reason why there is nothing to export. */
async function exportable(dataDir: string, intent: MigrationIntent | null, folders: LegacyFolders): Promise<MigrationIntent> {
  const refuse = (message: string) => new ToolError('PROTOCOL_ERROR', message);
  if (intent?.state === 'exported') {
    await clearExported(dataDir, folders, intent).catch(() => {});
    throw refuse(`The data in "${dataDir}" was already exported to the files of 0.8 on ${intent.exportedAt}. Nothing was changed.`);
  }
  if (intent?.state !== 'done') {
    throw refuse(
      intent
        ? `The migration ${intent.id} of the data in "${dataDir}" has not finished, so there is nothing to export yet. Nothing was changed. Complete the migration first: it goes on from where it stopped.`
        : `There is no finished migration in "${dataDir}", so there is nothing to export. Nothing was changed.`,
    );
  }
  if (await hasDatabase(dataDir)) return intent;
  throw refuse(
    `The database "${path.join(dataDir, DATABASE_FILE)}" of the migration ${intent.id} is gone, so there is nothing to export. Nothing was changed. Restore it together with its -wal and -shm files, if there are any.`,
  );
}

/**
 * Exports the state of a data directory, so that a server of 0.8.3 or 0.8.4 can go on with it in the old folders.
 *
 * @returns The report, once the folders are in place. The database stays, retired, beside them.
 * @throws ToolError that says what to do. When the folders cannot be written or placed before the first fence is gone,
 * everything is taken back, unless the message says otherwise or a file that is no fence is in that fence's place;
 * after it a repeated call completes the export.
 * @throws DatabaseError when the database cannot be used.
 */
export async function exportLegacyState(dataDir: string, { abortSignal, bounds: given }: ExportOptions = {}): Promise<ExportReport> {
  const directory = path.resolve(dataDir);
  const bounds = { ...BOUNDS, ...given };
  const findFolders = async (found: MigrationIntent | null) => {
    const intent = found ?? (await retiredIntent(directory));
    return foldersOf(directory, intent ? sessionsDirOf(directory, intent) : path.join(directory, 'sessions'), intent);
  };
  const run = async (found: MigrationIntent | null, folders: LegacyFolders): Promise<ExportReport> => {
    const intent = await exportable(directory, found ?? (await retiredIntent(directory)), folders);
    const database = await openDatabase(directory, { create: false, acceptRetired: true });
    let report;
    try {
      report = await new Export(directory, folders, database, abortSignal, bounds).run(intent);
    } finally {
      database.close();
    }
    // The export is complete without it, so a refusal is no error of the call.
    return { ...report, isDatabaseMoved: await moveRetiredAside(directory, intent.id).catch(() => false) };
  };
  return underBothLocks(directory, { timeoutMs: bounds.lockMs, abortSignal }, findFolders, run).catch((err: unknown) => {
    throw explained(err, directory);
  });
}
