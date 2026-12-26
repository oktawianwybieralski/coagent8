/**
 * What a migration leaves for a way back, the backups of the old folders and the databases an export retired: how long
 * they are kept, their removal, and the removal of one session from them.
 *
 * @remarks
 * This deletes data, so a name is touched when its id is one of this data directory: that of `migration.json`, of a
 * retired database, or of a backup of `delegations` or `history`. The sessions folder can be shared, and other ids beside
 * it can belong to somebody else. So an earlier migration that left a sessions backup or `.older-0.8-` files and none of
 * these is not recognised once its retired database is gone.
 *
 * Before an ended backup is deleted, it gets another name, so that no migration takes what a stopped process left of it
 * for old data.
 *
 * @packageDocumentation
 */
import type { Dirent, Stats } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { DATABASE_FILE, openDatabase } from '../../storage/database.js';
import { storageWait, syncDirectory } from '../../storage/lock.js';
import { canonicalPath } from '../../workspace/identity.js';
import { readBoundedFile } from '../../storage/read.js';
import { databaseStore } from '../database-store.js';
import { RECORD_FILES } from '../file-store.js';
import { storedWorkspace } from '../history/file-removal.js';
import { sanitizeHandle } from '../identity.js';
import { DamagedRecordError, type StateStore } from '../record-store.js';
import { isObject, isText } from './entry.js';
import { BACKUP, BACKUP_DAYS, FOLDERS, OLDER, fencesOf, type Fences } from './fence.js';
import { currentIntent, foldersOf, isWithin, readIntent, type MigrationIntent } from './intent.js';
import { UUID, handleIn, type LegacyFolders } from './legacy.js';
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
  kind: 'backup' | 'expired' | 'older' | 'database';
  /** The old folder it is of. */
  folder?: keyof LegacyFolders;
  /** With `older`, the path the file had in the folder, with `-` for each separator. */
  file?: string;
}

const listed = (directory: string): Promise<Dirent[]> =>
  fs.readdir(directory, { withFileTypes: true }).catch((err: NodeJS.ErrnoException) => {
    if (err.code === 'ENOENT') return [];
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
    ] as const) {
      const id = rest.startsWith(prefix) ? rest.slice(prefix.length) : '';
      if (entry.isDirectory() && IS_UUID.test(id)) left.push({ ...item, kind, id });
    }
    const older = OLDER_NAME.exec(rest);
    if (older) left.push({ ...item, kind: 'older', id: older[1], file: older[2] });
  }
  return left;
}

/** What is left of the migrations with an id of this data directory. A folder outside it counts while its fence names this directory. */
async function leftOf(dataDir: string, fences: Fences, current: string | undefined): Promise<Left[]> {
  const databases = (await listed(dataDir)).flatMap((entry): Left[] => {
    const id = entry.isFile() ? RETIRED.exec(entry.name)?.[1] : undefined;
    return id ? [{ id, path: path.join(dataDir, entry.name), kind: 'database' }] : [];
  });
  const beside: Left[] = [];
  for (const name of FOLDERS) {
    const { folder } = fences[name];
    if (isWithin(dataDir, folder) || (await fences[name].isOfThisDirectory())) beside.push(...(await leftBeside(folder, name)));
  }
  const ids = new Set([current, ...databases.map(({ id }) => id)]);
  for (const { id, folder, kind } of beside) if (folder !== 'sessions' && kind !== 'older') ids.add(id);
  return [...beside.filter(({ id }) => ids.has(id)), ...databases];
}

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

/** The databases come last: they tell whose the backups are. The rest of a backup has the name the next one gets. */
const ORDER: Record<Left['kind'], number> = { expired: 0, older: 1, backup: 2, database: 3 };

export interface RemovalOptions {
  abortSignal?: AbortSignal;
  /** Longest wait for each of the two locks (default: 5000 ms). */
  lockMs?: number;
}

/**
 * Removes the backups and retired databases of a data directory, those of earlier migrations too, when the last
 * migration finished {@link BACKUP_DAYS} days ago, its database has its entry and its fences stand. The fences stay.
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
  const findLeft = async (intent: MigrationIntent | null) => leftOf(directory, await fencesFor(directory, sessionsDir, intent), intent?.id);

  const seen = await readIntent(directory);
  if (!isDue(seen) || !(await findLeft(seen)).length) return;
  const failures = await underBothLocks(
    directory,
    { timeoutMs: lockMs, abortSignal },
    intent => foldersOf(directory, sessionsDir, intent),
    async intent => {
      const failed = new Map<string, string>();
      if (!isDue(intent) || !(await settledEntry(directory, sessionsDir, { abortSignal, inspect: true }))) return failed;
      const left = await findLeft(intent);
      for (const item of left.sort((a, b) => ORDER[a.kind] - ORDER[b.kind])) {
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

/** The copies of a session that were deleted, and those that were not. */
export interface BackupDeletion {
  removed: string[];
  kept: { path: string; reason: string }[];
}

const NOT_YOURS = 'it belongs to another workspace';
const NOBODYS = 'nothing readable says which workspace it belongs to';
const reasonOf = (err: unknown) => (err as NodeJS.ErrnoException).code ?? (err as Error).message;
const existing = (file: string): Promise<Stats | null> =>
  fs.lstat(file).catch((err: NodeJS.ErrnoException) => {
    if (err.code === 'ENOENT') return null;
    throw err;
  });

/** The files of a session in what one migration left: its record, its log and its snapshot. */
async function copiesIn(left: Left[], handle: string): Promise<string[]> {
  const copies: string[] = [];
  for (const { path: target, folder, kind, file } of left) {
    if (folder !== 'sessions' && folder !== 'history') continue;
    const names = [`${handle}.json`, ...(folder === 'history' ? [`${handle}.jsonl`] : [])];
    if (kind === 'older') {
      if (names.includes(file!)) copies.push(target);
      continue;
    }
    for (const name of names) if (await existing(path.join(target, name))) copies.push(path.join(target, name));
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

/** Deletes a task file of the session and the workspace. A damaged one stays, and is named when the handle of the session is in it. */
async function deleteTaskFile(file: string, handle: string, workspace: string, result: BackupDeletion): Promise<void> {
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
  const { isOfSession, refusal } = claimOf(record, handle, workspace);
  if (refusal) result.kept.push({ path: file, reason: refusal });
  else if (isOfSession) await deleteCopy(file, result);
}

const isTaskName = (name: string) => handleIn(name, RECORD_FILES.tasks) !== undefined;

/** Deletes the tasks of a session from the backups of `delegations`, with a read of every task file in them. */
async function deleteTaskFiles(left: Left[], handle: string, workspace: string, result: BackupDeletion): Promise<void> {
  for (const { path: target, kind } of left) {
    if (kind === 'older') {
      await deleteTaskFile(target, handle, workspace, result);
      continue;
    }
    try {
      for (const entry of await listed(target)) {
        if (!entry.isDirectory() && isTaskName(entry.name)) await deleteTaskFile(path.join(target, entry.name), handle, workspace, result);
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
 * locks, the backups of `delegations` are named without a look at whether they have a task of the session.
 * @param recordedWorkspace - Workspace in the session's own record, when there is one.
 * @returns What was deleted, and each copy that was not with the reason; that is no error of the call.
 * @throws ToolError when `migration.json` is not valid, and the errors of the file system from listing the backups.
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
    const left = await leftOf(directory, fences, intent?.id);
    const databases = left
      .filter(({ kind, path: file }) => kind === 'database' && !/-(?:wal|shm)$/.test(file))
      .map(({ path: file }) => file);
    const copies: string[][] = [];
    for (const id of new Set(left.map(item => item.id))) {
      copies.push(
        await copiesIn(
          left.filter(item => item.id === id),
          handle,
        ),
      );
    }
    const { path: backup, sharedWith } = await fences.sessions.source();
    const shared = sharedWith ? await copiesIn([{ id: sharedWith, path: backup, kind: 'backup', folder: 'sessions' }], handle) : [];
    const tasks = left.filter(({ folder, kind, file }) => folder === 'delegations' && (kind !== 'older' || isTaskName(file!)));
    return { copies: copies.filter(files => files.length), tasks, databases, shared };
  };
  const all = ({ copies, tasks, databases, shared }: Awaited<ReturnType<typeof find>>) => [
    ...copies.flat(),
    ...tasks.map(({ path: target }) => target),
    ...databases,
    ...shared,
  ];

  const seen = all(await find(await currentIntent(directory)));
  if (!seen.length) return result;
  try {
    await underBothLocks(
      directory,
      { timeoutMs: lockMs },
      intent => foldersOf(directory, sessionsDir, intent),
      async intent => {
        const { copies, tasks, databases, shared } = await find(intent);
        for (const files of copies) await deleteCopies(files, workspace, recorded, result);
        await deleteTaskFiles(tasks, handle, workspace, result);
        for (const file of databases) {
          await deleteFromDatabase(file, handle, workspace, recorded).then(
            isDeleted => void (isDeleted && result.removed.push(file)),
            (err: Error) => void result.kept.push({ path: file, reason: err.message }),
          );
        }
        for (const file of shared) result.kept.push({ path: file, reason: 'the backup belongs to another data directory' });
      },
    );
  } catch (err) {
    const named = new Set([...result.removed, ...result.kept.map(({ path: file }) => file)]);
    result.kept.push(...seen.filter(file => !named.has(file)).map(file => ({ path: file, reason: (err as Error).message })));
  }
  return result;
}
