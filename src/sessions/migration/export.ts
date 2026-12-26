/**
 * Exports the database of a data directory back to the folders of 0.8 (#383). The server does not call it yet.
 *
 * @remarks
 * Two commits divide it. The first retires the database: from then on no server writes to it. The second says that
 * the folders are complete; it is on the disk before the first fence goes, so a folder in the place of a fence
 * always means that nothing has to be written again. Before the first fence is removed a failure takes the first
 * commit back; after it there is only forward, because an old server can work in the folders from then on.
 *
 * `delegations` and `history` come before `sessions`, since no turn of an old server starts without that one.
 *
 * @packageDocumentation
 */
import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { BRAND } from '../../brand.js';
import { ToolError } from '../../contracts/error.js';
import { DATABASE_FILE, hasDatabase, openDatabase, type Database } from '../../storage/database.js';
import { storageWait } from '../../storage/lock.js';
import { canonicalPath, isSameOrInside } from '../../workspace/identity.js';
import { readMigrationEntry } from './entry.js';
import { moveRetiredAside, readExportEntry, type ExportContent, type ExportEntry } from './export-entry.js';
import { FolderExport } from './export-folders.js';
import { fencesOf, type Fences } from './fence.js';
import { foldersOf, writeIntent, type MigrationIntent } from './intent.js';
import { BOUNDS, LeaseLostError, explained, underBothLeases, type Held, type MoveBounds } from './leases.js';
import type { LegacyFolders } from './legacy.js';
import { migrateLegacyState } from './migrate.js';
import { changeExport, isRetired, retireDatabase, workInDatabase } from './retire.js';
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
   * The sessions folder of the migration, when it belongs to another data directory: the sessions are then in the folder
   * `sessions` of this data directory.
   */
  sharedSessionsDir?: string;
  /** Whether the retired database was moved aside. On Windows a program that has it open prevents that. */
  isDatabaseMoved: boolean;
}

/** No turn of an old server starts without `sessions`. */
const PLACING = ['delegations', 'history', 'sessions'] as const;

/** The export of one database under both leases. */
class Export {
  constructor(
    private readonly dataDir: string,
    private readonly held: Held,
    private readonly database: Database,
    private readonly attempt: string,
    private readonly abortSignal: AbortSignal | undefined,
    private readonly bounds: MoveBounds,
  ) {}

  async run(intent: MigrationIntent): Promise<Omit<ExportReport, 'isDatabaseMoved'>> {
    const owner = readMigrationEntry(this.database)?.id;
    if (owner !== intent.id) {
      throw new ToolError(
        'PROTOCOL_ERROR',
        `The database "${this.database.file}" belongs to ${owner ? `the migration ${owner}` : 'no migration'}, but migration.json to ${intent.id}. Nothing was changed. Put the database of that migration back and try again.`,
      );
    }
    let entry = await this.#retire(intent.id);
    const folders = { ...this.held.folders, sessions: entry.sessionsDir };
    const fences = this.#fences(intent.id, folders);
    const writer = this.#writer(fences, entry);
    // Complete folders are written again as long as none is in its place: some of them can be lost.
    if (!entry.content || (await this.#isUnplaced(fences))) {
      try {
        entry = await this.#write(writer, entry);
        storageWait({ abortSignal: this.abortSignal }).throwIfCancelled();
      } catch (err) {
        const cause = explained(err, this.dataDir);
        throw cause instanceof LeaseLostError ? cause : await this.#undo(writer, cause);
      }
    }
    await this.#place(fences, writer, entry);
    await this.held.guard();
    await writeIntent(this.dataDir, { ...intent, state: 'exported', exportedAt: entry.exportedAt });
    const { sessions: sharedSessionsDir } = this.held.folders;
    return {
      id: intent.id,
      exportedAt: entry.exportedAt,
      folders,
      ...(entry.sessionsDir === sharedSessionsDir ? {} : { sharedSessionsDir }),
      ...entry.content!,
    };
  }

  /**
   * What a process does that lost its lease, once it has both again: it takes its own export back when nobody went on
   * with it and the first fence still stands.
   * @param lost - The error of the loss.
   * @returns The error for the caller: `lost`, and what could not be taken back.
   */
  async conclude(id: string, lost: LeaseLostError): Promise<Error> {
    const entry = this.#retiredEntry();
    if (entry?.attempt !== this.attempt) return lost;
    const fences = this.#fences(id, { ...this.held.folders, sessions: entry.sessionsDir });
    return (await this.#isUnplaced(fences)) ? this.#undo(this.#writer(fences, entry), lost) : lost;
  }

  #fences(id: string, folders: LegacyFolders): Fences {
    return fencesOf(folders, { id, dataDir: this.dataDir, guard: this.held.guard, refusedMs: this.bounds.refusedMs });
  }

  #writer({ sessions, delegations, history }: Fences, { exportedAt }: ExportEntry): FolderExport {
    return new FolderExport(
      { database: this.database, exportedAt, abortSignal: this.abortSignal },
      { sessions: sessions.exported, delegations: delegations.exported, history: history.exported },
      async change => {
        await this.held.guard();
        return change();
      },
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

  /** Goes on with the export of an earlier call, which can then change nothing more. */
  async #takeOver(): Promise<ExportEntry | null> {
    const entry = this.#retiredEntry();
    if (!entry) return null;
    await this.held.guard();
    if (!(await changeExport(this.database, entry.attempt, found => ({ ...found, attempt: this.attempt }))))
      throw new LeaseLostError(this.dataDir);
    return { ...entry, attempt: this.attempt };
  }

  /** Retires the database once no server works with it, or goes on with one that is retired. */
  async #retire(id: string): Promise<ExportEntry> {
    const work = new RunningWork(() => Promise.resolve(workInDatabase(this.dataDir, this.database)), this.bounds, this.abortSignal);
    const deadline = performance.now() + this.bounds.workMs;
    for (;;) {
      const taken = await this.#takeOver();
      if (taken) return taken;
      const sessionsDir = await this.#sessionsTarget(id);
      await work.waitForNone(deadline);
      await this.held.guard();
      const outcome = await retireDatabase(
        this.database,
        {
          schemaVersion: 1,
          id,
          attempt: this.attempt,
          exportedAt: new Date().toISOString(),
          version: BRAND.SERVER_VERSION,
          sessionsDir,
        },
        { abortSignal: this.abortSignal },
      );
      if (outcome.entry) return outcome.entry;
      // It began after the look; the next look waits for it.
      if (outcome.work && performance.now() >= deadline) throw new RunningWorkError(outcome.work);
    }
  }

  /** The folder for the sessions: the one of the migration, unless another data directory moved it. */
  async #sessionsTarget(id: string): Promise<string> {
    const { folders } = this.held;
    const own = path.join(path.dirname(folders.delegations), 'sessions');
    const isOwn = (await this.#fences(id, folders).sessions.isMoved()) || canonicalPath(folders.sessions) === canonicalPath(own);
    const target = isOwn ? folders.sessions : own;
    const owner = await this.#fences(id, { ...folders, sessions: target }).sessions.owner();
    if (owner === undefined || owner === id) return target;
    throw new ToolError(
      'PROTOCOL_ERROR',
      `The sessions folder "${target}" was moved by the migration ${owner} of another data directory, which uses it too, so the sessions of "${this.dataDir}" have no place there. Nothing was changed. Export that data directory first.`,
    );
  }

  async #write(writer: FolderExport, entry: ExportEntry): Promise<ExportEntry> {
    const content = await writer.write();
    await this.#change(found => ({ ...found, content }));
    return { ...entry, content };
  }

  async #change(change: (entry: ExportEntry) => ExportEntry | null): Promise<void> {
    await this.held.guard();
    if (!(await changeExport(this.database, this.attempt, change))) throw new LeaseLostError(this.dataDir);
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
      if (cause instanceof LeaseLostError) throw cause;
      if (await this.#isUnplaced(fences)) throw await this.#undo(writer, cause);
      throw new ToolError(
        cause instanceof ToolError ? cause.code : 'PROCESS_ERROR',
        `${cause.message} The export had already begun to put the folders in place, so it was not taken back. Nothing is lost. Repeat the export before you start 0.8: it goes on from there.`,
        { cause },
      );
    }
  }

  /**
   * Puts the database in use again and removes the written folders, under leases that are held.
   * @returns The error for the caller: `cause`, and what could not be taken back.
   */
  async #undo(writer: FolderExport, cause: Error): Promise<Error> {
    const reuse = () => this.#change(() => null);
    try {
      try {
        await reuse();
      } catch (err) {
        // On a full disk the folders have taken the space. The next call writes them again in any case.
        if (err instanceof LeaseLostError) throw err;
        await writer.remove();
        await reuse();
      }
    } catch (err) {
      if (err instanceof LeaseLostError) return err;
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
async function clearExported(dataDir: string, { folders, guard }: Held, id: string): Promise<void> {
  const places = [folders, { ...folders, sessions: path.join(dataDir, 'sessions') }];
  for (const place of places) {
    for (const { exported } of Object.values(fencesOf(place, { id, dataDir, guard, refusedMs: 0 }))) {
      await guard();
      await fs.rm(exported, { recursive: true, force: true });
    }
  }
  await moveRetiredAside(dataDir, id, guard);
}

/** The intent of a finished migration, or the reason why there is nothing to export. */
async function exportable(dataDir: string, held: Held): Promise<MigrationIntent> {
  const { intent } = held;
  const refuse = (message: string) => new ToolError('PROTOCOL_ERROR', message);
  if (intent?.state === 'exported') {
    await clearExported(dataDir, held, intent.id).catch(() => {});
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

/** Where the sessions folder of a migration is, also after its data directory was moved. */
function sessionsDirOf(dataDir: string, intent: MigrationIntent | null): string {
  if (!intent) return path.join(dataDir, 'sessions');
  const { sessions, delegations } = intent.folders;
  const before = path.dirname(delegations);
  return isSameOrInside(sessions, before) ? path.join(dataDir, path.relative(before, sessions)) : sessions;
}

/**
 * Exports the state of a data directory, so that a server of 0.8.3 or 0.8.4 can go on with it in the old folders.
 *
 * @returns The report, once the folders are in place. The database stays, retired, beside them.
 * @throws ToolError that says what to do. Until the first folder is in its place, everything is taken back then,
 * as far as the message does not say otherwise; after it a repeated call completes the export.
 * @throws DatabaseError when the database cannot be used.
 */
export async function exportLegacyState(dataDir: string, { abortSignal, bounds: given }: ExportOptions = {}): Promise<ExportReport> {
  const directory = path.resolve(dataDir);
  const bounds = { ...BOUNDS, ...given };
  const attempt = randomUUID();
  let sessionsDir = '';
  const findFolders = (intent: MigrationIntent | null) => {
    sessionsDir = sessionsDirOf(directory, intent);
    return foldersOf(directory, sessionsDir, intent);
  };
  const withDatabase = async <T>(held: Held, section: (work: Export) => Promise<T>): Promise<T> => {
    const database = await openDatabase(directory, { create: false, acceptRetired: true });
    try {
      return await section(new Export(directory, held, database, attempt, abortSignal, bounds));
    } finally {
      database.close();
    }
  };
  try {
    return await underBothLeases(directory, { timeoutMs: bounds.leaseMs, abortSignal }, findFolders, async held => {
      const intent = await exportable(directory, held);
      const report = await withDatabase(held, work => work.run(intent));
      // The export is complete without it, so a refusal is no error of the call.
      return { ...report, isDatabaseMoved: await moveRetiredAside(directory, intent.id, held.guard).catch(() => false) };
    });
  } catch (err) {
    if (!(err instanceof LeaseLostError)) throw explained(err, directory);
    let error: Error = err;
    const isDatabaseThere = await underBothLeases(directory, { timeoutMs: bounds.leaseMs }, findFolders, async held => {
      if (held.intent?.state === 'exported') await clearExported(directory, held, held.intent.id).catch(() => {});
      if (held.intent?.state !== 'done' || !(await hasDatabase(directory))) return false;
      error = await withDatabase(held, work => work.conclude(held.intent!.id, err));
      return true;
    });
    // Its last change can have removed a fence after another process had put the database in use again.
    if (isDatabaseThere) await migrateLegacyState(directory, sessionsDir, { bounds }).catch(() => {});
    throw error;
  }
}
