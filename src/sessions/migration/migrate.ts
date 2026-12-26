/**
 * Moves the state of a data directory from the files of 0.8 into its database (#383). Nothing uses it yet.
 *
 * @remarks
 * The publication of the database is the one point after which nothing is undone. Why an interrupted
 * migration can always go on, also after a power loss, rests on the order in which things are on the disk:
 *
 * 1. `migration.json` with the id is synced before the first folder is moved, so a backup has its intent.
 * 2. The folders of all three are fenced and the directories synced before the import begins, so a
 *    database never stands beside a folder that an old server can write to.
 * 3. The database is complete before `link` publishes it, and its name is synced before `done` is written,
 *    so `done` without a database means that the database was lost.
 * 4. On the way back the folders are in place and synced before `migration.json` is removed.
 *
 * Between these points the disk itself tells the next step. Whoever holds both leases takes it; a process that
 * lost one, for example while the computer slept, changes nothing more and looks at the disk again.
 *
 * @packageDocumentation
 */
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { ToolError } from '../../contracts/error.js';
import { hasDatabase, openDatabase, removeUnpublishedDatabases } from '../../storage/database.js';
import { LockTimeoutError, storageWait, syncDirectory, withFileLock, type HeldLease } from '../../storage/lock.js';
import { readMigrationEntry, type MigrationEntry } from './entry.js';
import { Fence, type FenceContext } from './fence.js';
import { importLegacyState } from './import.js';
import { isMigrationId, foldersOf, isWithin, readIntent, removeIntent, writeIntent, type MigrationIntent } from './intent.js';
import type { LegacyFolders } from './legacy.js';
import { RunningWork, RunningWorkError, type WorkBounds } from './running-work.js';

/** Longest waits of a migration, in milliseconds. */
export interface MigrationBounds extends WorkBounds {
  /** For a folder that the system does not let this process move. */
  refusedMs: number;
  /** For another process that migrates the same data. */
  leaseMs: number;
}

const BOUNDS: MigrationBounds = { workMs: 30_000, quietMs: 5000, pollMs: 500, refusedMs: 10_000, leaseMs: 120_000 };

export interface MigrationOptions {
  /** Cancels the migration; the folders are then put back, unless the database is already published. */
  abortSignal?: AbortSignal;
  bounds?: Partial<MigrationBounds>;
}

/** The database of a data directory after its migration. */
export interface MigrationResult {
  /** The report of the import. */
  entry: MigrationEntry;
  /** Whether this call published the database. */
  isNew: boolean;
}

/** `sessions` is first, because every turn of an old server writes there before its backend starts. */
const ORDER = ['sessions', 'delegations', 'history'] as const;

type Fences = Record<keyof LegacyFolders, Fence>;

/** Another process may work on the same data now. */
class LeaseLostError extends ToolError {
  constructor(dataDir: string) {
    super(
      'SESSION_BUSY',
      `This process was stopped for so long while it moved the data in "${dataDir}" to the new database that another one may have taken over. It changed nothing more. Try again: the next start goes on from there.`,
    );
    this.name = 'LeaseLostError';
  }
}

/** One look at the data of a directory under both leases, and what follows from it. */
class Migration {
  readonly #bounds: MigrationBounds;
  /** The migration this process moves folders for, once it knows. */
  current: MigrationIntent | null = null;

  constructor(
    readonly dataDir: string,
    private readonly folders: LegacyFolders,
    private readonly leases: readonly HeldLease[],
    private readonly abortSignal: AbortSignal | undefined,
    bounds: MigrationBounds,
  ) {
    this.#bounds = bounds;
  }

  readonly #guard = async (): Promise<void> => {
    for (const lease of this.leases) if (!(await lease.isHeld())) throw new LeaseLostError(this.dataDir);
  };

  #fences(id: string): Fences {
    const context: FenceContext = { id, dataDir: this.dataDir, guard: this.#guard, refusedMs: this.#bounds.refusedMs };
    const { sessions, delegations, history } = this.folders;
    return {
      sessions: new Fence(sessions, context, true),
      delegations: new Fence(delegations, context, false),
      history: new Fence(history, context, false),
    };
  }

  async run(intent: MigrationIntent | null): Promise<MigrationResult> {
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
      folders: this.folders,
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
   * What a process does that lost its lease: it takes what another one finished, and starts nothing.
   * @param lost - The migration it worked on.
   */
  async conclude(lost: MigrationIntent | null, intent: MigrationIntent | null): Promise<MigrationResult | undefined> {
    const published = await publishedEntry(this.dataDir, this.abortSignal);
    // Its last change can also have put a folder back that the other one had fenced.
    if (published !== undefined) return { entry: await this.#finish(intent, published, published?.id === lost?.id), isNew: false };
    // Its last change can have come after another process had put everything back.
    if (lost && intent === null) await this.#lower(this.#fences(lost.id));
    return undefined;
  }

  /** Fences the folders while no old server works; as long as one does, they are put back. */
  async #raise(fences: Fences, intent: MigrationIntent, isWritten: boolean): Promise<void> {
    const work = new RunningWork(this.dataDir, () => locationsOf(fences), this.#bounds, this.abortSignal);
    const deadline = performance.now() + this.#bounds.workMs;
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
          await this.#guard();
          await writeIntent(this.dataDir, intent);
          isWritten = true;
        }
        for (const name of ORDER) {
          await fences[name].raise(assertNone);
          // A turn can have begun between the look and the move; it shows in the record it wrote.
          if (name === 'sessions') await assertNone();
        }
        for (const name of ORDER) await fences[name].sync();
        return;
      } catch (err) {
        if (!(err instanceof RunningWorkError) || performance.now() >= deadline) throw err;
        await this.#lower(fences);
      }
    }
  }

  async #import(fences: Fences, id: string): Promise<MigrationResult> {
    await this.#guard();
    await removeUnpublishedDatabases(this.dataDir);
    const sourcesNow = async () => ({
      sessions: await fences.sessions.source(),
      delegations: await fences.delegations.source(),
      history: await fences.history.source(),
      areFenced: (await Promise.all(ORDER.map(name => fences[name].stands()))).every(Boolean),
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
        await this.#guard();
      },
    });
  }

  async #lower(fences: Fences): Promise<void> {
    for (const name of ORDER.toReversed()) await fences[name].lower();
    for (const name of ORDER) await fences[name].sync();
  }

  /**
   * Puts everything back after a failure, unless the database is published.
   * @returns The error for the caller: `cause`, and what could not be put back.
   * @throws LeaseLostError when another process may work on the data by now.
   */
  async #undo(fences: Fences, cause: Error): Promise<Error> {
    if (cause instanceof LeaseLostError) return cause;
    try {
      await this.#guard();
      // A process that was stopped right before it publishes its database can no longer do that afterwards.
      await removeUnpublishedDatabases(this.dataDir);
      if (await hasDatabase(this.dataDir)) return cause;
      await this.#lower(fences);
      await this.#guard();
      await removeIntent(this.dataDir);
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
    for (const name of ORDER) {
      // A folder outside that nothing connects with this migration can be in use by another data directory.
      if (isOwn || isWithin(this.dataDir, this.folders[name]) || (await fences[name].isMoved())) {
        await fences[name].raise(() => Promise.resolve(), false);
      }
    }
    if (intent?.state === 'done') return entry;
    for (const name of ORDER) await fences[name].sync();
    await syncDirectory(this.dataDir);
    await this.#guard();
    const now = new Date().toISOString();
    await writeIntent(this.dataDir, {
      schemaVersion: 1,
      id: entry.id,
      state: 'done',
      startedAt: intent?.startedAt ?? now,
      finishedAt: now,
      folders: this.folders,
    });
    return entry;
  }
}

async function isAnyMoved(fences: Fences): Promise<boolean> {
  for (const name of ORDER) if (await fences[name].isMoved()) return true;
  return false;
}

async function locationsOf(fences: Fences) {
  return {
    sessions: await fences.sessions.locations(),
    delegations: await fences.delegations.locations(),
    history: await fences.history.locations(),
  };
}

/** An error of the system with what was done and what the person can do; any other error as it is. */
function explained(cause: unknown, dataDir: string): Error {
  const err = cause instanceof Error ? cause : new Error(String(cause));
  if (!('syscall' in err)) return err;
  return new ToolError(
    'PROCESS_ERROR',
    `The migration of the data in "${dataDir}" to the new database did not finish (${err.message}). Check that the disk has free space and that you can write to this directory, and try again.`,
    { cause: err },
  );
}

/** The entry of the database: null when it has none, undefined when there is no database. */
async function publishedEntry(dataDir: string, abortSignal?: AbortSignal): Promise<MigrationEntry | null | undefined> {
  if (!(await hasDatabase(dataDir))) return undefined;
  const database = await openDatabase(dataDir, { create: false, abortSignal });
  try {
    return readMigrationEntry(database);
  } finally {
    database.close();
  }
}

/** Runs `section` under a lease; a wait for it that is too long says who holds it up. */
async function underLease<T>(
  resource: string,
  options: { timeoutMs: number; abortSignal?: AbortSignal },
  section: (lease: HeldLease) => Promise<T>,
) {
  let isHeld = false;
  try {
    return await withFileLock(
      resource,
      lease => {
        isHeld = true;
        return section(lease);
      },
      options,
    );
  } catch (err) {
    if (isHeld || !(err instanceof LockTimeoutError)) throw err;
    throw new ToolError(
      'SESSION_BUSY',
      `Another CoAgent8 process still moves the data beside "${resource}" to the new database. Try again when it has finished.`,
      { cause: err },
    );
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
  { abortSignal, bounds: given }: MigrationOptions = {},
): Promise<MigrationResult> {
  const directory = path.resolve(dataDir);
  const bounds = { ...BOUNDS, ...given };
  const wait = { timeoutMs: bounds.leaseMs, abortSignal };
  let lost: MigrationIntent | null = null;

  /** Reads the intent under the first lease, takes the second one beside the sessions folder it names, and goes on. */
  const underBoth = <T>(section: (migration: Migration, intent: MigrationIntent | null) => Promise<T>) =>
    underLease(path.join(directory, 'migration'), wait, async ofData => {
      const intent = await readIntent(directory);
      const folders = await foldersOf(directory, sessionsDir, intent ?? lost);
      // Also for a folder in the data directory: another data directory can use it as its sessions folder.
      return underLease(`${folders.sessions}.migration`, wait, ofSessions =>
        section(new Migration(directory, folders, [ofData, ofSessions], abortSignal, bounds), intent),
      );
    });

  const settled = await settledEntry(directory, sessionsDir, abortSignal);
  if (settled) return { entry: settled, isNew: false };
  try {
    return await underBoth(async (migration, intent) => {
      try {
        return await migration.run(intent);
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
  const context = { id: intent.id, dataDir, guard: () => Promise.resolve(), refusedMs: 0 };
  for (const name of ORDER) {
    const fence = new Fence(folders[name], context, true);
    const isOwn = isWithin(dataDir, folders[name]);
    if (isOwn ? !(await fence.stands()) : await fence.isBrokenMove()) return undefined;
  }
  return entry;
}
