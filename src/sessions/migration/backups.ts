/**
 * What a migration leaves for a way back, the backups of the old folders and the databases an export retired: how long
 * they are kept, their removal, and the removal of one session from them.
 *
 * @remarks
 * This deletes data, so a name is touched when its id is one of this data directory. The time ends only what the id of
 * `migration.json` or of a retired database accounts for: any other backup can be the only copy of its data. A session is
 * also removed from the migrations that something beside `delegations` or `history` names. It is looked for beside each
 * sessions folder that `migration.json` notes. Such a folder can be shared, and other ids beside it can belong to somebody
 * else, so a copy of these is only named.
 *
 * Before an ended backup is deleted, it gets another name, so that no migration takes what a stopped process left of it
 * for old data.
 *
 * @packageDocumentation
 */
import type { Dirent } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { DATABASE_FILE, hasDatabase, openDatabase } from '../../storage/database.js';
import { storageWait, syncDirectory } from '../../storage/lock.js';
import { canonicalPath } from '../../workspace/identity.js';
import { readBoundedFile } from '../../storage/read.js';
import { databaseStore } from '../database-store.js';
import { RECORD_FILES } from '../file-store.js';
import { storedWorkspace } from '../history/file-removal.js';
import { sanitizeHandle } from '../identity.js';
import { DamagedRecordError, type StateStore } from '../record-store.js';
import { isObject, isText } from './entry.js';
import { BACKUP, BACKUP_DAYS, EXPORTED, FOLDERS, OLDER, fencesOf, type Fence, type Fences } from './fence.js';
import { currentIntent, foldersOf, isWithin, notedSessions, readIntent, type MigrationIntent } from './intent.js';
import { TEMPORARY, UUID, handleIn, type LegacyFolders } from './legacy.js';
import { underBothLocks } from './locks.js';
import { settledEntry } from './published.js';

/** A backup whose content is being deleted. */
const EXPIRED = '.expired-0.8-';
/** A database after an export, with the endings of its side files. */
const RETIRED = new RegExp(`^${DATABASE_FILE.replace('.', '\\.')}\\.retired-(${UUID})(-wal|-shm)?$`);
const IS_UUID = new RegExp(`^${UUID}$`);
const OLDER_NAME = new RegExp(`^${OLDER.replaceAll('.', '\\.')}(${UUID})-\\d+-(.+)$`);
/** Longest wait for a process that moves the data. */
const LOCK_MS = 5000;

/** When the backups of a finished migration end, in epoch milliseconds; NaN when `migration.json` does not tell. */
export const backupsEndAt = ({ finishedAt }: MigrationIntent): number => Date.parse(finishedAt ?? '') + BACKUP_DAYS * 24 * 3600 * 1000;

/** Something a migration left, by its place on the disk. */
interface Left {
  id: string;
  path: string;
  /** `exported` is what an export wrote and did not put in place; `side` is a side file of a retired database. */
  kind: 'backup' | 'expired' | 'exported' | 'older' | 'side' | 'database';
  /** The old folder it is of. */
  folder?: keyof LegacyFolders;
  /** With `older`, the path the file had in the folder, with `-` for each separator. */
  file?: string;
  /** Nothing tells that it is of this data directory. */
  isOutside?: boolean;
}

const listed = (directory: string): Promise<Dirent[]> =>
  fs.readdir(directory, { withFileTypes: true }).catch((err: NodeJS.ErrnoException) => {
    if (err.code === 'ENOENT' || err.code === 'ENOTDIR') return [];
    throw err;
  });

/** What is beside one old folder, of any migration. A link is no backup. */
async function leftBeside(folder: string, name: keyof LegacyFolders): Promise<Left[]> {
  const directory = path.dirname(folder);
  const base = path.basename(folder);
  const left: Left[] = [];
  for (const entry of await listed(directory)) {
    if (!entry.name.startsWith(base)) continue;
    const rest = entry.name.slice(base.length);
    const item = { path: path.join(directory, entry.name), folder: name };
    for (const [kind, prefix] of [
      ['backup', BACKUP],
      ['expired', EXPIRED],
      ['exported', EXPORTED],
    ] as const) {
      const id = rest.startsWith(prefix) ? rest.slice(prefix.length) : '';
      if (entry.isDirectory() && IS_UUID.test(id)) left.push({ ...item, kind, id });
    }
    const older = OLDER_NAME.exec(rest);
    if (older) left.push({ ...item, kind: 'older', id: older[1], file: older[2] });
  }
  return left;
}

/**
 * Whether what is beside a folder is of this data directory: the folder is in it, its fence names it, or the folder was
 * noted while the data directory was here. After a move and in a copy these name the other path. A fence of this
 * migration that does so counts more than the note, which a copy writes itself when it has lost `migration.json`.
 */
async function isInside(dataDir: string, fence: Fence, intent: MigrationIntent | null): Promise<boolean> {
  if (isWithin(dataDir, fence.folder) || (await fence.isOfThisDirectory())) return true;
  const place = canonicalPath(fence.folder);
  return notedSessions(dataDir, intent).some(({ folder, isHere }) => isHere && canonicalPath(folder) === place) && !(await fence.isOwn());
}

/** The retired databases of a data directory, with their side files. */
const retiredIn = async (dataDir: string): Promise<Left[]> =>
  (await listed(dataDir)).flatMap((entry): Left[] => {
    const [, id, side] = (entry.isFile() && RETIRED.exec(entry.name)) || [];
    return id ? [{ id, path: path.join(dataDir, entry.name), kind: side ? 'side' : 'database' }] : [];
  });

export const hasRetiredDatabase = async (dataDir: string): Promise<boolean> =>
  (await retiredIn(dataDir)).some(({ kind }) => kind === 'database');

/** What is left of the migrations of a data directory. */
interface Leavings {
  all: Left[];
  /** The part that goes when the time is over. */
  ending: Left[];
  /** What could not be searched. */
  unsearched: Kept[];
}

/** Looks beside the folders in use and every noted sessions folder. */
async function leftOf(dataDir: string, fences: Fences, intent: MigrationIntent | null): Promise<Leavings> {
  const databases = await retiredIn(dataDir);
  const noted = notedSessions(dataDir, intent).map(({ folder }) => ({ name: 'sessions' as const, fence: fences.sessions.at(folder) }));
  const inUse = FOLDERS.map(name => ({ name, fence: fences[name] }));
  const beside: Left[] = [];
  const unsearched = new Map<string, Kept>();
  for (const { name, fence } of new Map([...inUse, ...noted].map(place => [canonicalPath(place.fence.folder), place])).values()) {
    try {
      const items = await leftBeside(fence.folder, name);
      const isOutside = items.length > 0 && !(await isInside(dataDir, fence, intent));
      beside.push(...items.map(item => ({ ...item, isOutside })));
    } catch (err) {
      const parent = path.dirname(fence.folder);
      unsearched.set(parent, unsearchable(parent, err));
    }
  }
  const accounted = new Set([intent?.id, ...databases.filter(({ kind }) => kind === 'database').map(({ id }) => id)]);
  const known = new Set(accounted);
  for (const { id, folder, isOutside } of beside) if (!isOutside && folder !== 'sessions') known.add(id);
  const all = [...beside.map(item => ({ ...item, isOutside: item.isOutside || !known.has(item.id) })), ...databases];
  // A database accounts for what could not be seen.
  const isKept = ({ kind }: Left) => unsearched.size > 0 && (kind === 'database' || kind === 'side');
  const ending = all.filter(item => !item.isOutside && accounted.has(item.id) && !isKept(item));
  return { all, ending, unsearched: [...unsearched.values()] };
}

/** Whether there is a database, and the folders are those of this migration. They are not when the files of an earlier one were put back. */
export const isInUse = async (dataDir: string, { delegations, history }: Fences) =>
  (await hasDatabase(dataDir)) && (await delegations.isOwn()) && (await history.isOwn());

/** Whether {@link removeEndedBackups} removes the backup of a folder when its time is over. */
export const isEnding = async (dataDir: string, fences: Fences, name: keyof LegacyFolders, intent: MigrationIntent): Promise<boolean> =>
  (await isInUse(dataDir, fences)) && (await isInside(dataDir, fences[name], intent));

const fencesFor = async (dataDir: string, sessionsDir: string, intent: MigrationIntent | null): Promise<Fences> =>
  fencesOf(await foldersOf(dataDir, sessionsDir, intent), { id: intent?.id ?? '', dataDir, refusedMs: 0 });

/** Deletes a file, a folder or a link itself. */
const discard = (target: string) => fs.rm(target, { recursive: true, force: true, maxRetries: 3 });

async function removeLeft({ path: target, kind, id }: Left): Promise<void> {
  if (kind !== 'backup') return discard(target);
  const expired = target.slice(0, -(BACKUP.length + id.length)) + EXPIRED + id;
  await fs.rename(target, expired);
  // After a power loss the backup must not have its old name and a part of its files. On Windows the sync does nothing.
  await syncDirectory(path.dirname(target));
  await discard(expired);
}

/** The databases come last: they tell whose the rest is. The rest of a backup has the name the next one gets. */
const ORDER: Record<Left['kind'], number> = { expired: 0, exported: 1, older: 2, backup: 3, side: 4, database: 5 };

export interface RemovalOptions {
  abortSignal?: AbortSignal;
  /** Longest wait for each of the two locks (default: 5000 ms). */
  lockMs?: number;
}

/**
 * Removes the backups and retired databases of a data directory, when the last migration finished {@link BACKUP_DAYS}
 * days ago, its database has its entry and its own fences stand. Of an earlier migration they go while its retired
 * database is there. The fences stay.
 * @throws Error that names what could not be removed; what comes after it of the same migration is left. ToolError
 * `SESSION_BUSY` when another process moves the data, and what reading `migration.json` throws. A later call goes on.
 */
export async function removeEndedBackups(
  dataDir: string,
  sessionsDir: string,
  { abortSignal, lockMs = LOCK_MS }: RemovalOptions = {},
): Promise<void> {
  const directory = path.resolve(dataDir);
  const wait = storageWait({ abortSignal });
  const isDue = (intent: MigrationIntent | null) => intent?.state === 'done' && Date.now() >= backupsEndAt(intent);
  const findLeft = async (intent: MigrationIntent | null) => {
    const fences = await fencesFor(directory, sessionsDir, intent);
    const { ending, unsearched } = await leftOf(directory, fences, intent);
    return (await isInUse(directory, fences)) ? { ending, unsearched } : { ending: [], unsearched: [] };
  };

  const seen = await readIntent(directory);
  if (!isDue(seen)) return;
  const found = await findLeft(seen);
  if (!found.ending.length && !found.unsearched.length) return;
  const failures = await underBothLocks(
    directory,
    { timeoutMs: lockMs, abortSignal },
    intent => foldersOf(directory, sessionsDir, intent),
    async intent => {
      const failed = new Map<string, string>();
      if (!isDue(intent) || !(await settledEntry(directory, sessionsDir, { abortSignal, inspect: true }))) return failed;
      const { ending, unsearched } = await findLeft(intent);
      for (const { path: folder, reason } of unsearched) failed.set(folder, `what is in "${folder}" (${reason})`);
      for (const item of ending.sort((a, b) => ORDER[a.kind] - ORDER[b.kind])) {
        wait.throwIfCancelled();
        // What is left of a migration keeps the evidence whose it is.
        if (failed.has(item.id)) continue;
        await removeLeft(item).catch((err: Error) => failed.set(item.id, `"${item.path}" (${err.message})`));
      }
      return failed;
    },
  );
  if (failures.size) {
    throw new Error(
      `These backups of the migration are over ${BACKUP_DAYS} days old and could not be removed: ${[...failures.values()].join(', ')}.`,
    );
  }
}

/** Something that was not deleted. */
export interface Kept {
  path: string;
  reason: string;
}

/** The copies of a session that were deleted, and those that were not. */
export interface BackupDeletion {
  removed: string[];
  kept: Kept[];
}

const NOT_YOURS = 'it belongs to another workspace';
const NOBODYS = 'nothing readable says which workspace it belongs to';
const OUTSIDE = 'nothing beside it says that it belongs to this data directory';
const reasonOf = (err: unknown) => (err as NodeJS.ErrnoException).code ?? (err as Error).message;
const unsearchable = (target: string, err: unknown): Kept => ({ path: target, reason: `it could not be searched: ${reasonOf(err)}` });
/** The name a file was to get, when a killed write left it with a temporary one. */
const finalName = (name: string) => name.replace(TEMPORARY, '');

/** The files of a session in what a migration left: its record, its log and its snapshot, also from a killed write. */
async function copiesIn(left: Left[], handle: string, unsearched: Kept[]): Promise<string[]> {
  const copies: string[] = [];
  for (const { path: target, folder, kind, file } of left) {
    if (folder !== 'sessions' && folder !== 'history') continue;
    const names = [`${handle}.json`, ...(folder === 'history' ? [`${handle}.jsonl`] : [])];
    if (kind === 'older') {
      if (names.includes(finalName(file!))) copies.push(target);
      continue;
    }
    try {
      for (const { name } of await listed(target)) if (names.includes(finalName(name))) copies.push(path.join(target, name));
    } catch (err) {
      unsearched.push(unsearchable(target, err));
    }
  }
  return copies;
}

/** Deletes one file of what a migration left. */
async function deleteCopy(file: string, result: BackupDeletion): Promise<boolean> {
  try {
    const directory = path.dirname(file);
    // The time of a backup tells which one is the newest.
    const { atime, mtime } = await fs.stat(directory);
    await fs.rm(file, { force: true });
    result.removed.push(file);
    await fs.utimes(directory, atime, mtime).catch(() => {});
    return true;
  } catch (err) {
    result.kept.push({ path: file, reason: reasonOf(err) });
    return false;
  }
}

/**
 * Deletes the files of a session. One that names another workspace is enough to refuse all of them. A file that names the
 * workspace goes last, so that what is left can still be told to belong to the caller.
 */
async function deleteCopies(files: string[], workspace: string, recorded: string | undefined, result: BackupDeletion): Promise<void> {
  const keep = (kept: string[], reason: string) => void result.kept.push(...kept.map(file => ({ path: file, reason })));
  const caller = canonicalPath(workspace);
  const owners = recorded ? [canonicalPath(recorded)] : [];
  const [naming, silent]: string[][] = [[], []];
  for (const file of files) {
    try {
      const owner = await storedWorkspace(file);
      if (owner) owners.push(canonicalPath(owner));
      (owner ? naming : silent).push(file);
    } catch (err) {
      return keep(files, `the system did not let CoAgent8 read whose it is: ${reasonOf(err)}`);
    }
  }
  if (owners.some(owner => owner !== caller)) return keep(files, NOT_YOURS);
  if (!owners.length) return keep(files, NOBODYS);
  let isRefused = false;
  for (const file of [...silent, ...naming]) {
    if (isRefused && naming.includes(file)) {
      keep([file], 'kept to show whose session it is');
      continue;
    }
    if (!(await deleteCopy(file, result))) isRefused = true;
  }
}

/** Whether a task is one of the session, and why it stays if it is one that is not the caller's. */
function claimOf(record: unknown, handle: string, workspace: string): { isOfSession: boolean; refusal?: string } {
  if (!isObject(record) || record.sessionHandle !== handle) return { isOfSession: false };
  if (!isText(record.workspace)) return { isOfSession: true, refusal: NOBODYS };
  return { isOfSession: true, refusal: canonicalPath(record.workspace) === canonicalPath(workspace) ? undefined : NOT_YOURS };
}

/**
 * Deletes a task file of the session and the workspace. A damaged one stays, and is named when the handle of the session is in it.
 * @param keepReason - Why a file of the session stays and is named in any case.
 */
async function deleteTaskFile(
  file: string,
  handle: string,
  workspace: string,
  result: BackupDeletion,
  keepReason: string | undefined,
): Promise<void> {
  let text: string;
  try {
    // One try for each file: a folder that cannot be read would hold the locks for long.
    text = await readBoundedFile(file, RECORD_FILES.tasks.limit);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
      result.kept.push({ path: file, reason: `it could not be read to see whose it is: ${reasonOf(err)}` });
    }
    return;
  }
  let record: unknown;
  try {
    record = JSON.parse(text);
  } catch {
    if (text.includes(handle)) result.kept.push({ path: file, reason: 'it is damaged and has the handle of the session in it' });
    return;
  }
  const { isOfSession, refusal = isOfSession ? keepReason : undefined } = claimOf(record, handle, workspace);
  if (refusal) result.kept.push({ path: file, reason: refusal });
  else if (isOfSession) await deleteCopy(file, result);
}

const isTaskName = (name: string) => handleIn(finalName(name), RECORD_FILES.tasks) !== undefined;

/** Deletes the tasks of a session from the backups of `delegations`, with a read of every task file in them. */
async function deleteTaskFiles(left: Left[], handle: string, workspace: string, result: BackupDeletion): Promise<void> {
  for (const { path: target, kind, isOutside } of left) {
    const deleteFile = (file: string) => deleteTaskFile(file, handle, workspace, result, isOutside ? OUTSIDE : undefined);
    if (kind === 'older') {
      await deleteFile(target);
      continue;
    }
    try {
      for (const entry of await listed(target)) {
        if (!entry.isDirectory() && isTaskName(entry.name)) await deleteFile(path.join(target, entry.name));
      }
    } catch (err) {
      result.kept.push({ path: target, reason: reasonOf(err) });
    }
  }
}

/** Deletes the tasks of a session from a store. A damaged one is passed over: the import stores no text of it. */
async function deleteTasks(store: StateStore, handle: string, workspace: string): Promise<{ isDeleted: boolean; refusal?: string }> {
  let isDeleted = false;
  let refusal: string | undefined;
  for (const { handle: task, read } of store.tasks.entries({ sessionHandle: handle })) {
    let record: unknown;
    try {
      record = read();
    } catch (err) {
      if (err instanceof DamagedRecordError) continue;
      throw err;
    }
    const claim = claimOf(record, handle, workspace);
    if (claim.refusal) refusal = `a task of the session stays in it: ${claim.refusal}`;
    else if (claim.isOfSession) {
      await store.tasks.remove(task);
      isDeleted = true;
    }
  }
  return { isDeleted, refusal };
}

/** Deletes the record and the history of a session from a store, unless they are not the caller's. */
async function deleteSession(
  store: StateStore,
  handle: string,
  workspace: string,
  recorded: string | undefined,
): Promise<{ isDeleted: boolean; refusal?: string }> {
  const isStored = store.sessions.has(handle);
  let record: unknown;
  try {
    record = isStored ? store.sessions.read(handle) : undefined;
  } catch (err) {
    if (store.isStoreFailure(err)) throw err;
    // A damaged record names nobody.
  }
  const owner = isObject(record) && isText(record.workspace) ? record.workspace : recorded;
  if (owner && canonicalPath(owner) !== canonicalPath(workspace)) return { isDeleted: false, refusal: NOT_YOURS };
  const removed = await store.history.remove(handle, workspace, owner);
  if (isStored && !owner && !removed.length) return { isDeleted: false, refusal: NOBODYS };
  if (isStored) await store.sessions.remove(handle);
  return { isDeleted: isStored || removed.length > 0 };
}

/** Deletes a session and its tasks from a retired database, with the deletions of its store. */
async function deleteFromDatabase(file: string, handle: string, workspace: string, recorded: string | undefined): Promise<boolean> {
  const options = { create: false, acceptRetired: true, name: path.basename(file) };
  const store = databaseStore(await openDatabase(path.dirname(file), options));
  try {
    const tasks = await deleteTasks(store, handle, workspace);
    const session = await deleteSession(store, handle, workspace, recorded);
    // Also after an earlier call that was interrupted before it.
    if (!(await store.eraseRemoved())) throw new Error('another process reads it, so the deleted content can still be on the disk');
    const refusal = session.refusal ?? tasks.refusal;
    if (refusal) throw new Error(refusal);
    return session.isDeleted || tasks.isDeleted;
  } finally {
    store.close();
  }
}

/**
 * Deletes the record, the history and the tasks of a session from the backups and the retired databases of a data
 * directory. A task goes as a whole, with its texts and its answer.
 * @remarks A damaged task file is named only when the handle of the session is in it. While another process holds the
 * locks, the backups of `delegations` are named without a look at whether they have a task of the session. Copies of which
 * nothing tells that they are of this data directory are named and stay.
 * @param recordedWorkspace - Workspace in the session's own record, when there is one.
 * @returns What was deleted, and each copy that was not with the reason; that is no error of the call.
 * A folder that cannot be searched is one of these.
 * @throws ToolError when `migration.json` is not valid, and the errors of the file system from listing the data directory.
 */
export async function deleteFromBackups(
  dataDir: string,
  sessionsDir: string,
  handle: string,
  workspace: string,
  recordedWorkspace?: string | null,
  { lockMs = LOCK_MS }: Pick<RemovalOptions, 'lockMs'> = {},
): Promise<BackupDeletion> {
  const result: BackupDeletion = { removed: [], kept: [] };
  // The handle becomes a part of paths.
  if (!sanitizeHandle(handle)) return result;
  const directory = path.resolve(dataDir);
  const recorded = recordedWorkspace ?? undefined;
  const find = async (intent: MigrationIntent | null) => {
    const fences = await fencesFor(directory, sessionsDir, intent);
    const { all: left, unsearched } = await leftOf(directory, fences, intent);
    const databases = left.filter(({ kind }) => kind === 'database').map(({ path: file }) => file);
    const copies: string[][] = [];
    for (const id of new Set(left.map(item => item.id))) {
      copies.push(
        await copiesIn(
          left.filter(item => item.id === id && !item.isOutside),
          handle,
          unsearched,
        ),
      );
    }
    const { path: backup, sharedWith } = await fences.sessions.source().catch((err: unknown) => {
      unsearched.push({ path: fences.sessions.folder, reason: (err as Error).message });
      return { path: '', sharedWith: undefined };
    });
    const outside = left.filter(item => item.isOutside);
    const shared = outside.filter(({ id }) => id === sharedWith);
    if (sharedWith && !left.some(item => item.path === backup)) {
      shared.push({ id: sharedWith, path: backup, kind: 'backup', folder: 'sessions' });
    }
    const unclear = outside.filter(item => !shared.includes(item));
    const kept = [
      ...(await copiesIn(unclear, handle, unsearched)).map(file => ({ path: file, reason: OUTSIDE })),
      ...(await copiesIn(shared, handle, unsearched)).map(file => ({ path: file, reason: 'the backup belongs to another data directory' })),
    ];
    kept.push(...unsearched);
    const tasks = left.filter(({ folder, kind, file }) => folder === 'delegations' && (kind !== 'older' || isTaskName(file!)));
    return { copies: copies.filter(files => files.length), tasks, databases, kept };
  };
  const all = ({ copies, tasks, databases, kept }: Awaited<ReturnType<typeof find>>) => [
    ...copies.flat(),
    ...tasks.map(({ path: target }) => target),
    ...databases,
    ...kept.map(({ path: file }) => file),
  ];

  const seen = all(await find(await currentIntent(directory)));
  if (!seen.length) return result;
  try {
    await underBothLocks(
      directory,
      { timeoutMs: lockMs },
      intent => foldersOf(directory, sessionsDir, intent),
      async intent => {
        const { copies, tasks, databases, kept } = await find(intent);
        for (const files of copies) await deleteCopies(files, workspace, recorded, result);
        await deleteTaskFiles(tasks, handle, workspace, result);
        for (const file of databases) {
          await deleteFromDatabase(file, handle, workspace, recorded).then(
            isDeleted => void (isDeleted && result.removed.push(file)),
            (err: Error) => void result.kept.push({ path: file, reason: err.message }),
          );
        }
        result.kept.push(...kept);
      },
    );
  } catch (err) {
    const named = new Set([...result.removed, ...result.kept.map(({ path: file }) => file)]);
    result.kept.push(...seen.filter(file => !named.has(file)).map(file => ({ path: file, reason: (err as Error).message })));
  }
  return result;
}
