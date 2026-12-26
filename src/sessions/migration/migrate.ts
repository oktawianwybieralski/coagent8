/**
 * Moves the state of a data directory from the files of 0.8 into its database (#383). The server does not call it yet.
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
 * Between these points the disk itself tells the next step. Whoever holds both leases takes it; a process that
 * lost one, for example while the computer slept, stops and looks at the disk again under new ones.
 *
 * @packageDocumentation
 */
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { ToolError } from '../../contracts/error.js';
import { DatabaseError } from '../../storage/database-error.js';
import { hasDatabase, openDatabase, removeUnpublishedDatabases } from '../../storage/database.js';
import { storageWait, syncDirectory } from '../../storage/lock.js';
import { canonicalPath } from '../../workspace/identity.js';
import { readMigrationEntry, type MigrationEntry } from './entry.js';
import { moveRetiredAside } from './export-entry.js';
import { FOLDERS, fencesOf, isFolder, type Fences } from './fence.js';
import { importLegacyState } from './import.js';
import {
  isMigrationId,
  foldersOf,
  isWithin,
  readIntent,
  removeIntent,
  sessionsDirOf,
  writeIntent,
  type MigrationIntent,
} from './intent.js';
import { BOUNDS, LeaseLostError, explained, underBothLeases, type Held, type MoveBounds } from './leases.js';
import { RunningWork, RunningWorkError, WorkOnFiles } from './running-work.js';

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
  /** Whether this call published the database; false also when it lost a lease before it was done. */
  isNew: boolean;
}

/** One look at the data of a directory under both leases, and what follows from it. */
class Migration {
  /** The migration this process moves folders for, once it knows. */
  current: MigrationIntent | null = null;

  constructor(
    readonly dataDir: string,
    private readonly held: Held,
    private readonly abortSignal: AbortSignal | undefined,
    private readonly bounds: MoveBounds,
  ) {}

  #fences(id: string): Fences {
    const { folders, guard } = this.held;
    return fencesOf(folders, { id, dataDir: this.dataDir, guard, refusedMs: this.bounds.refusedMs });
  }

  /** @param isAfterExport - Whether data that was exported is to be taken back. */
  async run(found: MigrationIntent | null, isAfterExport: boolean): Promise<MigrationResult> {
    const previous = found?.state === 'exported' ? found : undefined;
    const intent = previous ? null : found;
    if (previous) {
      if (!isAfterExport) throw exportedError(this.dataDir, previous);
      await this.#assertExportedSessions(previous);
      await this.held.guard();
      await this.#clearRetired(previous);
    }
    const published = await publishedEntry(this.dataDir, this.abortSignal);
    if (published !== undefined) return { entry: await this.#finish(intent, published), isNew: false };
    if (intent?.state === 'done') {
      throw new ToolError(
        'PROTOCOL_ERROR',
        `The data in "${this.dataDir}" was moved to coagent8.db by the migration ${intent.id}, as migration.json says, but coagent8.db is gone. No new database was created. Restore coagent8.db together with its -wal and -shm files, if there are any. The files as they were before the migration can still be in the folders whose names end in ".backup-0.8-${intent.id}".`,
      );
    }
    const current: MigrationIntent = intent ?? {
      schemaVersion: 1,
      id: randomUUID(),
      state: 'intent',
      startedAt: new Date().toISOString(),
      ...(previous ? { previous } : {}),
      folders: this.held.folders,
    };
    this.current = current;
    const fences = this.#fences(current.id);
    let result: MigrationResult;
    try {
      await this.#raise(fences, current, intent !== null);
      result = await this.#import(fences, current.id);
    } catch (cause) {
      throw await this.#undo(fences, explained(cause, this.dataDir));
    }
    return { ...result, entry: await this.#finish(current, result.entry) };
  }

  /**
   * What a process does that lost its lease: it finishes a migration whose database is published, and
   * leaves any other to the next call.
   * @param lost - The migration it worked on.
   */
  async conclude(lost: MigrationIntent | null, intent: MigrationIntent | null): Promise<MigrationResult | undefined> {
    if (intent?.state === 'exported') return undefined;
    const published = await publishedEntry(this.dataDir, this.abortSignal);
    // Its last change can also have put a folder back that the other one had fenced.
    if (published !== undefined) return { entry: await this.#finish(intent, published, published?.id === lost?.id), isNew: false };
    // Its last change can have come after another process had put everything back.
    if (lost && intent === null) await this.#lower(this.#fences(lost.id));
    return undefined;
  }

  /** Fences the folders while no old server works; as long as one does, they are put back. */
  async #raise(fences: Fences, intent: MigrationIntent, isWritten: boolean): Promise<void> {
    const files = new WorkOnFiles(this.dataDir, () => locationsOf(fences));
    const work = new RunningWork(() => files.look(), this.bounds, this.abortSignal);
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
          await this.held.guard();
          await writeIntent(this.dataDir, intent);
          isWritten = true;
        }
        for (const name of FOLDERS) {
          await fences[name].raise(assertNone);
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
    await this.held.guard();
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
      ...(sessions.sharedWith ? { sharedSessions: { migration: sessions.sharedWith, isBackupMissing: !sessions.isPresent } } : {}),
      beforePublish: async () => {
        // A folder that is not there reads as an empty one, so this has to be the same as before.
        if (!sources.areFenced || !isDeepStrictEqual(await sourcesNow(), sources)) {
          throw new ToolError('PROTOCOL_ERROR', `The old folders of "${this.dataDir}" were changed during the migration. Try again.`);
        }
        await this.held.guard();
      },
    });
  }

  async #lower(fences: Fences): Promise<void> {
    for (const name of FOLDERS.toReversed()) await fences[name].lower();
    for (const name of FOLDERS) await fences[name].sync();
  }

  /**
   * Puts everything back after a failure, unless the database is published.
   * @returns The error for the caller: `cause`, and what could not be put back, or a LeaseLostError when another
   * process may work on the data by now.
   */
  async #undo(fences: Fences, cause: Error): Promise<Error> {
    if (cause instanceof LeaseLostError) return cause;
    try {
      await this.held.guard();
      // A process that was stopped right before it publishes its database can no longer do that afterwards.
      await removeUnpublishedDatabases(this.dataDir);
      if (await hasDatabase(this.dataDir)) return cause;
      await this.#lower(fences);
      await this.held.guard();
      // An export stays one: a server that starts now must not take its data back by itself.
      if (this.current?.previous) await writeIntent(this.dataDir, this.current.previous);
      else await removeIntent(this.dataDir);
      return cause;
    } catch (err) {
      if (err instanceof LeaseLostError) return err;
      return new ToolError(
        cause instanceof ToolError ? cause.code : 'PROCESS_ERROR',
        `${cause.message} After that, not every old folder could be put back: ${(err as Error).message} No data is lost: the files are in the folders whose names contain ".backup-0.8-", and the next start goes on from there.`,
        { cause },
      );
    }
  }

  /**
   * Accepts the published database: makes sure that the fences stand, and writes `done`.
   * @param isOwn - Whether it is known that this migration moved all three folders.
   */
  async #finish(intent: MigrationIntent | null, entry: MigrationEntry | null, isOwn = false): Promise<MigrationEntry> {
    const file = path.join(this.dataDir, 'coagent8.db');
    if (!entry || !isMigrationId(entry.id)) {
      throw new ToolError(
        'PROTOCOL_ERROR',
        `The database "${file}" does not say which migration filled it, so CoAgent8 does not know whether it has the data of the old folders, and changed nothing. Close every MCP client that runs CoAgent8 and move the database away together with its -wal and -shm files and migration.json; the next start then creates it from the old folders or their backups.`,
      );
    }
    if (intent && intent.id !== entry.id && (intent.state === 'done' || (await isAnyMoved(this.#fences(intent.id))))) {
      throw new ToolError(
        'PROTOCOL_ERROR',
        `The database "${file}" belongs to the migration ${entry.id}, but migration.json and the backups of the old folders belong to ${intent.id}. Nothing was changed. Put the database of that migration back, or move this one away together with its -wal and -shm files, and start again.`,
      );
    }
    const fences = this.#fences(entry.id);
    for (const name of FOLDERS) {
      // A folder outside that nothing connects with this migration can be in use by another data directory.
      if (isOwn || isWithin(this.dataDir, this.held.folders[name]) || (await fences[name].isMoved())) {
        await fences[name].raise(() => Promise.resolve(), false);
      }
    }
    if (intent?.state === 'done') return entry;
    for (const name of FOLDERS) await fences[name].sync();
    await syncDirectory(this.dataDir);
    await this.held.guard();
    const now = new Date().toISOString();
    await writeIntent(this.dataDir, {
      schemaVersion: 1,
      id: entry.id,
      state: 'done',
      startedAt: intent?.startedAt ?? now,
      finishedAt: now,
      folders: this.held.folders,
    });
    return entry;
  }

  /**
   * Makes sure that the sessions are read from the folder they were exported to, as long as it is there.
   * @throws ToolError `PROTOCOL_ERROR` when 0.8 is to use another one: its sessions would be taken for all.
   */
  async #assertExportedSessions(previous: MigrationIntent): Promise<void> {
    const { sessions } = this.held.folders;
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
    if (await moveRetiredAside(this.dataDir, id, this.held.guard)) return;
    throw new ToolError(
      'SESSION_BUSY',
      `The database "${path.join(this.dataDir, 'coagent8.db')}", whose data was exported, cannot be moved aside, because a program still has it open: an MCP client that runs the new version of CoAgent8, or a database tool. Nothing was changed. Close it and try again.`,
    );
  }
}

async function isAnyMoved(fences: Fences): Promise<boolean> {
  for (const name of FOLDERS) if (await fences[name].isMoved()) return true;
  return false;
}

async function locationsOf(fences: Fences) {
  return {
    sessions: await fences.sessions.locations(),
    delegations: await fences.delegations.locations(),
    history: await fences.history.locations(),
  };
}

/** Data that was exported belongs to the old version until somebody asks for it. */
const exportedError = (dataDir: string, { exportedAt }: MigrationIntent) =>
  new ToolError(
    'PROTOCOL_ERROR',
    `The data in "${dataDir}" was exported to the files of 0.8 on ${exportedAt} and is in the old folders now. This version of CoAgent8 does not take it back by itself, and changed nothing. Continue with the old version, or ask for the migration explicitly.`,
  );

/** The entry of the database: null when it has none, undefined when there is no database. */
async function publishedEntry(dataDir: string, abortSignal?: AbortSignal): Promise<MigrationEntry | null | undefined> {
  if (!(await hasDatabase(dataDir))) return undefined;
  const database = await openDatabase(dataDir, { create: false, abortSignal }).catch((err: unknown) => {
    if (!(err instanceof DatabaseError) || err.failure !== 'retired') throw err;
    throw new ToolError(
      'PROTOCOL_ERROR',
      `The export of the data in "${dataDir}" to the files of 0.8 has begun and did not finish. Repeat the export: it goes on from there. Until then neither version can use this data.`,
      { cause: err },
    );
  });
  try {
    return readMigrationEntry(database);
  } finally {
    database.close();
  }
}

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
  const wait = { timeoutMs: bounds.leaseMs, abortSignal };
  let lost: MigrationIntent | null = null;

  const underBoth = <T>(section: (migration: Migration, intent: MigrationIntent | null) => Promise<T>) =>
    underBothLeases(
      directory,
      wait,
      // After an export the user can have moved the sessions; the migration compares the folder with the recorded one.
      intent => foldersOf(directory, sessionsDir, intent?.state === 'exported' ? null : (intent ?? lost)),
      held => section(new Migration(directory, held, abortSignal, bounds), held.intent),
    );

  const settled = await settledEntry(directory, sessionsDir, abortSignal);
  if (settled) return { entry: settled, isNew: false };
  try {
    return await underBoth(async (migration, intent) => {
      try {
        return await migration.run(intent, isAfterExport);
      } finally {
        lost = migration.current ?? intent;
      }
    });
  } catch (err) {
    if (!(err instanceof LeaseLostError)) throw explained(err, directory);
    const finished = await underBoth((migration, intent) => migration.conclude(lost, intent));
    if (finished) return finished;
    throw err;
  }
}

/** The entry of a migration that is done and whose fences stand; undefined when there is something to do. */
async function settledEntry(dataDir: string, sessionsDir: string, abortSignal?: AbortSignal): Promise<MigrationEntry | undefined> {
  const intent = await readIntent(dataDir);
  if (intent?.state !== 'done') return undefined;
  const entry = await publishedEntry(dataDir, abortSignal);
  if (entry?.id !== intent.id) return undefined;
  const folders = await foldersOf(dataDir, sessionsDir, intent);
  const fences = fencesOf(folders, { id: intent.id, dataDir, guard: () => Promise.resolve(), refusedMs: 0 });
  for (const name of FOLDERS) {
    const fence = fences[name];
    const isOwn = isWithin(dataDir, folders[name]);
    if (isOwn ? !(await fence.stands()) : await fence.isBrokenMove()) return undefined;
  }
  return entry;
}
