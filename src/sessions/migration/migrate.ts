/**
 * Moves the state of a data directory from the files of 0.8 into its database (#383).
 *
 * @remarks
 * The publication of the database is the one point after which nothing is undone. Why an interrupted
 * migration can always go on, also after a power loss, rests on the order in which things are on the disk:
 *
 * 1. `migration.json` with the id is synced before the first folder is moved, so a backup has its intent.
 * 2. All three folders are fenced and the directories synced before the import begins, so that no old
 *    server writes to what it reads.
 * 3. The database is complete before `link` publishes it, and its name is synced before `done` is written,
 *    so `done` without a database means that the database was lost.
 * 4. On the way back the folders are in place and synced before `migration.json` is removed.
 *
 * Between these points the disk itself tells the next step, and whoever holds both locks takes it.
 *
 * @packageDocumentation
 */
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { ToolError } from '../../contracts/error.js';
import { hasDatabase, removeUnpublishedDatabases } from '../../storage/database.js';
import { storageWait, syncDirectory } from '../../storage/lock.js';
import { canonicalPath } from '../../workspace/identity.js';
import type { MigrationEntry } from './entry.js';
import { moveRetiredAside } from './export-entry.js';
import { FOLDERS, fencesOf, isAnyMoved, isFolder, locationsOf, sharedSessionsOf, type Fences } from './fence.js';
import { importLegacyState } from './import.js';
import { noteEarlierSessions, realLocation, removeIntent, sessionsDirOf, writeIntent, type MigrationIntent } from './intent.js';
import type { LegacyFolders } from './legacy.js';
import { BOUNDS, explained, underBothLocks, type MoveBounds } from './locks.js';
import { foldersFor, preflight } from './preflight.js';
import { fencedFolders, ownEntry, recreatedFolders, settledEntry } from './published.js';
import { reportOf, withMerged } from './report.js';
import { RunningWork, RunningWorkError, WorkOnFiles } from './running-work.js';
import { dataCommand } from './texts.js';

export interface MigrationOptions {
  /** Cancels the migration; the folders are then put back, unless the database is already published. */
  abortSignal?: AbortSignal;
  bounds?: Partial<MoveBounds>;
  /** Takes the data back after an export to the files of 0.8 (default: that is refused). */
  isAfterExport?: boolean;
}

/** The database of a data directory after its migration. */
export interface MigrationResult {
  /** The report of the import. */
  entry: MigrationEntry;
  /** Whether this call published the database. */
  isNew: boolean;
}

/** One look at the data of a directory under both locks, and what follows from it. */
class Migration {
  constructor(
    readonly dataDir: string,
    private readonly folders: LegacyFolders,
    private readonly abortSignal: AbortSignal | undefined,
    private readonly bounds: MoveBounds,
  ) {}

  #fences(id: string): Fences {
    return fencesOf(this.folders, { id, dataDir: this.dataDir, refusedMs: this.bounds.refusedMs });
  }

  #runningWork(fences: Fences): RunningWork {
    const files = new WorkOnFiles(this.dataDir, () => locationsOf(fences));
    return new RunningWork(() => files.look(), this.bounds, this.abortSignal);
  }

  /** @param isAfterExport - Whether data that was exported is to be taken back. */
  async run(found: MigrationIntent | null, isAfterExport: boolean): Promise<MigrationResult> {
    const previous = found?.state === 'exported' ? found : undefined;
    const intent = previous ? null : found;
    if (previous) {
      if (!isAfterExport) throw exportedError(this.dataDir, previous);
      await this.#assertExportedSessions(previous);
      await this.#clearRetired(previous);
    }
    const published = await ownEntry(this.dataDir, this.folders, intent, { abortSignal: this.abortSignal });
    if (published) return { entry: await this.#finish(intent, published), isNew: false };
    const current: MigrationIntent = intent ?? {
      schemaVersion: 1,
      id: randomUUID(),
      state: 'intent',
      startedAt: new Date().toISOString(),
      ...(previous ? { previous, ...noteEarlierSessions(this.dataDir, previous, this.folders.sessions) } : {}),
      dataDirectory: await realLocation(this.dataDir),
      folders: this.folders,
    };
    const fences = this.#fences(current.id);
    let result: MigrationResult;
    try {
      await this.#raise(fences, current, intent !== null);
      result = await this.#import(fences, current.id);
    } catch (cause) {
      throw await this.#undo(fences, current, explained(cause, this.dataDir));
    }
    return { ...result, entry: await this.#finish(current, result.entry) };
  }

  /** Fences the folders while no old server works; as long as one does, they are put back. */
  async #raise(fences: Fences, intent: MigrationIntent, isWritten: boolean): Promise<void> {
    const work = this.#runningWork(fences);
    const deadline = performance.now() + this.bounds.workMs;
    const assertNone = async () => {
      storageWait({ abortSignal: this.abortSignal }).throwIfCancelled();
      await work.assertNone();
    };
    for (let isFirst = true; ; isFirst = false) {
      try {
        // An interrupted migration can have moved a folder from under a turn that still runs.
        if (isFirst && isWritten && (await isAnyMoved(fences))) await assertNone();
        await work.waitForNone(deadline);
        if (!isWritten) {
          await writeIntent(this.dataDir, intent);
          isWritten = true;
        }
        for (const name of FOLDERS) {
          // An older backup is from before the export and out of date: its folder was deleted since then.
          await fences[name].raise(assertNone, intent.previous && Date.parse(intent.previous.exportedAt!));
          // A turn can have begun between the look and the move; it shows in the record it wrote.
          if (name === 'sessions') await assertNone();
        }
        for (const name of FOLDERS) await fences[name].sync();
        return;
      } catch (err) {
        if (!(err instanceof RunningWorkError) || performance.now() >= deadline) throw err;
        await this.#lower(fences);
      }
    }
  }

  async #import(fences: Fences, id: string): Promise<MigrationResult> {
    await removeUnpublishedDatabases(this.dataDir);
    const sourcesNow = async () => ({
      sessions: await fences.sessions.source(),
      delegations: await fences.delegations.source(),
      history: await fences.history.source(),
      areFenced: (await Promise.all(FOLDERS.map(name => fences[name].stands()))).every(Boolean),
    });
    const sources = await sourcesNow();
    const { sessions, delegations, history } = sources;
    return importLegacyState(this.dataDir, { sessions: sessions.path, delegations: delegations.path, history: history.path }, id, {
      abortSignal: this.abortSignal,
      ...sharedSessionsOf(sessions),
      beforePublish: async () => {
        // A folder that is not there reads as an empty one, so this has to be the same as before.
        if (!sources.areFenced || !isDeepStrictEqual(await sourcesNow(), sources)) {
          throw new ToolError('PROTOCOL_ERROR', `The old folders of "${this.dataDir}" were changed during the migration. Try again.`);
        }
      },
    });
  }

  async #lower(fences: Fences): Promise<void> {
    for (const name of FOLDERS.toReversed()) await fences[name].lower();
    for (const name of FOLDERS) await fences[name].sync();
  }

  /**
   * Puts everything back after a failure, unless the database is published.
   * @returns The error for the caller: `cause`, and what could not be put back.
   */
  async #undo(fences: Fences, { previous }: MigrationIntent, cause: Error): Promise<Error> {
    try {
      if (await hasDatabase(this.dataDir)) return cause;
      await this.#lower(fences);
      // An export stays one: a server that starts now must not take its data back by itself.
      if (previous) await writeIntent(this.dataDir, previous);
      else await removeIntent(this.dataDir);
      return cause;
    } catch (err) {
      const { message } = err as Error;
      let hasBackup = false;
      for (const name of FOLDERS) hasBackup ||= await isFolder(fences[name].backup).catch(() => true);
      const isMoved = hasBackup || (await isAnyMoved(fences).catch(() => true));
      const failure = isMoved
        ? `not every old folder could be put back: ${message}`
        : `migration.json could not be ${previous ? 'restored' : 'removed'}: ${message}`;
      const place = hasBackup
        ? 'the files are in the folders whose names contain ".backup-0.8-", and the next start goes on from there'
        : 'the files are in the old folders';
      return new ToolError(
        cause instanceof ToolError ? cause.code : 'PROCESS_ERROR',
        `${cause.message} After that, ${failure} No data is lost: ${place}.`,
        { cause },
      );
    }
  }

  /**
   * Accepts the published database: makes sure that the fences stand, and writes `done`. A folder that has to keep
   * its fence and was created again is merged into its backup once no work runs there.
   */
  async #finish(intent: MigrationIntent | null, entry: MigrationEntry): Promise<MigrationEntry> {
    const isDone = intent?.state === 'done';
    const fences = this.#fences(entry.id);
    const now = new Date().toISOString();
    const done: MigrationIntent = {
      schemaVersion: 1,
      id: entry.id,
      state: 'done',
      startedAt: intent?.startedAt ?? now,
      finishedAt: now,
      dataDirectory: await realLocation(this.dataDir),
      folders: this.folders,
      ...(intent?.earlierSessions ? { earlierSessions: intent.earlierSessions } : {}),
      report: intent?.report ?? reportOf(entry),
    };
    const work = this.#runningWork(fences);
    if ((await recreatedFolders(this.dataDir, fences, entry)).length) await work.waitForNone(performance.now() + this.bounds.workMs);
    for (const name of await fencedFolders(this.dataDir, fences, entry)) {
      let isReported = false;
      const beforeMerge = async () => {
        await work.assertNone();
        // A move that the system refuses is tried again many times.
        if (isReported) return;
        done.finishedAt = new Date().toISOString();
        done.report = withMerged(done.report!, this.folders, name);
        // Before the merge: after it nothing on the disk tells that there was one.
        await writeIntent(this.dataDir, { ...done, state: isDone ? 'done' : 'intent' });
        isReported = true;
      };
      await fences[name].raise(beforeMerge, Infinity);
    }
    if (isDone) return entry;
    for (const name of FOLDERS) await fences[name].sync();
    await syncDirectory(this.dataDir);
    await writeIntent(this.dataDir, done);
    return entry;
  }

  /**
   * Makes sure that the sessions are read from the folder they were exported to, as long as it is there.
   * @throws ToolError `PROTOCOL_ERROR` when 0.8 is to use another one: its sessions would be taken for all.
   */
  async #assertExportedSessions(previous: MigrationIntent): Promise<void> {
    const { sessions } = this.folders;
    const exported = sessionsDirOf(this.dataDir, previous);
    if (canonicalPath(exported) === canonicalPath(sessions) || !(await isFolder(exported))) return;
    const isFenced = await this.#fences(previous.id).sessions.stands();
    throw new ToolError(
      'PROTOCOL_ERROR',
      `The sessions of "${this.dataDir}" were exported to "${exported}", but the sessions folder is "${sessions}" now, so sessions would be left out. Nothing was changed. Set coagent8_SESSIONS_DIR to "${exported}" and start again${isFenced ? '' : `; or, to use the other folder, move the files of "${exported}" there and remove that folder, so that only one is left`}.`,
    );
  }

  /** Moves the database of an export out of the way of a new one. */
  async #clearRetired({ id }: MigrationIntent): Promise<void> {
    if (await moveRetiredAside(this.dataDir, id)) return;
    throw new ToolError(
      'SESSION_BUSY',
      `The database "${path.join(this.dataDir, 'coagent8.db')}", whose data was exported, cannot be moved aside, because a program still has it open: an MCP client that runs the new version of CoAgent8, or a database tool. Nothing was changed. Close it and try again.`,
    );
  }
}

/** Data that was exported belongs to the old version until somebody asks for it. */
const exportedError = (dataDir: string, { exportedAt }: MigrationIntent) =>
  new ToolError(
    'PROTOCOL_ERROR',
    `The data in "${dataDir}" was exported to the files of 0.8 on ${exportedAt} and is in the old folders now. This version of CoAgent8 does not take it back by itself, and changed nothing. Continue with the old version, or run '${dataCommand('migrate --apply', dataDir)}' to move it into the database again.`,
  );

/**
 * Makes sure that `coagent8.db` holds the data of a data directory and that no server of 0.8 can write to its old
 * folders any more. A call after that is cheap; one after an interruption goes on where that stopped. An empty data
 * directory gets the fences and an empty database.
 *
 * @param sessionsDir - The sessions folder of 0.8, which can lie elsewhere. An interrupted migration keeps its own.
 * @returns Once the database is published and `migration.json` says so.
 * @throws ToolError that says what to do. Before the database is published everything is put back then, as far as
 * the message does not say otherwise; afterwards nothing is, and the next call completes the rest.
 * @throws DatabaseError when the database cannot be created or opened.
 */
export async function migrateLegacyState(
  dataDir: string,
  sessionsDir: string,
  { abortSignal, bounds: given, isAfterExport = false }: MigrationOptions = {},
): Promise<MigrationResult> {
  const directory = path.resolve(dataDir);
  const bounds = { ...BOUNDS, ...given };
  const settled = await settledEntry(directory, sessionsDir, { abortSignal });
  if (settled) return { entry: settled, isNew: false };
  const run = async () => {
    await preflight(directory, sessionsDir, { isAfterExport, abortSignal });
    return underBothLocks(
      directory,
      { timeoutMs: bounds.lockMs, abortSignal },
      intent => foldersFor(directory, sessionsDir, intent),
      (intent, folders) => new Migration(directory, folders, abortSignal, bounds).run(intent, isAfterExport),
    );
  };
  return run().catch((err: unknown) => {
    throw explained(err, directory);
  });
}
