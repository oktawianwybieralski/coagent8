/**
 * What a migration leaves for a way back, the backups of the old folders and the databases an export retired: how long
 * they are kept, their removal, and the removal of one session from them.
 *
 * @remarks
 * This deletes data, so the time ends only names in the data directory, and of them only what the id of
 * `migration.json` or of a retired database accounts for: any other backup can be the only copy of its data.
 *
 * Before an ended backup is deleted, it gets another name, so that no migration takes what a stopped process left of it
 * for old data.
 *
 * @packageDocumentation
 */
import type { Dirent } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { ToolError } from '../../contracts/error.js';
import { DATABASE_FILE, hasDatabase, openDatabase } from '../../storage/database.js';
import { storageWait, syncDirectory } from '../../storage/lock.js';
import { canonicalPath } from '../../workspace/identity.js';
import { readBoundedFile } from '../../storage/read.js';
import { databaseStore } from '../database-store.js';
import { sanitizeHandle } from '../identity.js';
import { DamagedRecordError, type StateStore } from '../record-store.js';
import { isObject, isText } from './entry.js';
import { BACKUP, BACKUP_DAYS, EXPORTED, FOLDERS, OLDER, fencesOf, isFolder, placeAt } from './fence.js';
import { storedWorkspace } from './history-files.js';
import { currentIntent, readIntent, type MigrationIntent } from './intent.js';
import { RECORD_FILES } from './legacy-files.js';
import { TEMPORARY, UUID, handleIn, type LegacyFolders } from './legacy.js';
import { underDataLock } from './locks.js';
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
}

const listed = (directory: string): Promise<Dirent[]> => fs.readdir(directory, { withFileTypes: true });

/**
 * What is beside an old folder, of any migration. A link is no backup.
 * @param entries - The content of `directory`, in which the folder is.
 * @param name - The name of the folder there, when it is another one.
 */
function leftBeside(entries: Dirent[], directory: string, folder: keyof LegacyFolders, name: string = folder): Left[] {
  const left: Left[] = [];
  for (const entry of entries) {
    if (!entry.name.startsWith(name)) continue;
    const rest = entry.name.slice(name.length);
    const item = { path: path.join(directory, entry.name), folder };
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

/** The retired databases of a data directory, with their side files. */
const retiredIn = (entries: Dirent[], dataDir: string): Left[] =>
  entries.flatMap((entry): Left[] => {
    const [, id, side] = (entry.isFile() && RETIRED.exec(entry.name)) || [];
    return id ? [{ id, path: path.join(dataDir, entry.name), kind: side ? 'side' : 'database' }] : [];
  });

/** What is left of the migrations of a data directory. */
async function leftOf(dataDir: string): Promise<Left[]> {
  const entries = await listed(dataDir);
  return [...FOLDERS.flatMap(name => leftBeside(entries, dataDir, name)), ...retiredIn(entries, dataDir)];
}

export const hasRetiredDatabase = async (dataDir: string): Promise<boolean> =>
  (await leftOf(dataDir)).some(({ kind }) => kind === 'database');

/** Whether there is a database, and the folders are those of this migration. They are not when the files of an earlier one were put back. */
async function isInUse(dataDir: string, { id }: MigrationIntent): Promise<boolean> {
  const { delegations, history } = fencesOf(dataDir, id);
  return (await hasDatabase(dataDir)) && (await delegations.isOwn()) && (await history.isOwn());
}

/** Of what is left, what ends with this migration: its own, and that of an earlier one while its retired database is there. */
function endingWith(left: Left[], { id }: MigrationIntent): Left[] {
  const accounted = new Set([id, ...left.filter(({ kind }) => kind === 'database').map(item => item.id)]);
  return left.filter(item => accounted.has(item.id));
}

/** The backups and retired databases of a data directory, by their paths. */
export interface KeptData {
  backups: string[];
  databases: string[];
  /** Backups that stay until somebody deletes them, while the others end. */
  unending: string[];
  /** Whether `backups` and `databases` go by themselves at {@link backupsEndAt}. */
  isEnding: boolean;
}

export async function keptData(dataDir: string, intent: MigrationIntent): Promise<KeptData> {
  const left = await leftOf(dataDir);
  const isEnding = intent.state === 'done' && (await isInUse(dataDir, intent));
  const ending = isEnding ? endingWith(left, intent) : left;
  const pathsOf = (items: Left[], wanted: Left['kind']) => items.filter(({ kind }) => kind === wanted).map(item => item.path);
  return {
    backups: pathsOf(ending, 'backup'),
    databases: pathsOf(ending, 'database'),
    unending: pathsOf(
      left.filter(item => !ending.includes(item)),
      'backup',
    ),
    isEnding,
  };
}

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
  /** Longest wait for the lock (default: 5000 ms). */
  lockMs?: number;
}

/**
 * Removes the backups and retired databases of a data directory, when the last migration finished {@link BACKUP_DAYS}
 * days ago, its database has its entry and its own fences stand. Of an earlier migration they go while its retired
 * database is there. The fences stay.
 * @throws Error that names what could not be removed; what comes after it of the same migration is left. ToolError
 * `SESSION_BUSY` when another process moves the data, and what reading `migration.json` throws. A later call goes on.
 */
export async function removeEndedBackups(dataDir: string, { abortSignal, lockMs = LOCK_MS }: RemovalOptions = {}): Promise<void> {
  const directory = path.resolve(dataDir);
  const wait = storageWait({ abortSignal });
  /** What the time ends now. */
  const findEnded = async (): Promise<Left[]> => {
    const intent = await readIntent(directory);
    if (intent?.state !== 'done' || !(Date.now() >= backupsEndAt(intent)) || !(await isInUse(directory, intent))) return [];
    return endingWith(await leftOf(directory), intent);
  };

  if (!(await findEnded()).length) return;
  const failures = await underDataLock(directory, { timeoutMs: lockMs, abortSignal }, async () => {
    const failed = new Map<string, string>();
    if (!(await settledEntry(directory, { abortSignal, inspect: true }))) return failed;
    for (const item of (await findEnded()).sort((a, b) => ORDER[a.kind] - ORDER[b.kind])) {
      wait.throwIfCancelled();
      // What is left of a migration keeps the evidence whose it is.
      if (failed.has(item.id)) continue;
      await removeLeft(item).catch((err: Error) => failed.set(item.id, `"${item.path}" (${err.message})`));
    }
    return failed;
  });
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
const reasonOf = (err: unknown) => (err as NodeJS.ErrnoException).code ?? (err as Error).message;
/** The name a file was to get, when a killed write left it with a temporary one. */
const finalName = (name: string) => name.replace(TEMPORARY, '');

/** The files in a folder that have one of these names, or had it until a killed write. */
const filesIn = async (folder: string, names: string[]): Promise<string[]> =>
  (await listed(folder)).filter(({ name }) => names.includes(finalName(name))).map(({ name }) => path.join(folder, name));

/** The files of a session in what a migration left: its record, its log and its snapshot. A folder that cannot be searched is named in `result`. */
async function copiesIn(left: Left[], handle: string, result: BackupDeletion): Promise<string[]> {
  const copies: string[] = [];
  for (const { path: target, folder, kind, file } of left) {
    if (folder !== 'sessions' && folder !== 'history') continue;
    const names = [`${handle}.json`, ...(folder === 'history' ? [`${handle}.jsonl`] : [])];
    if (kind === 'older') {
      if (names.includes(finalName(file!))) copies.push(target);
      continue;
    }
    try {
      copies.push(...(await filesIn(target, names)));
    } catch (err) {
      result.kept.push({ path: target, reason: `it could not be searched: ${reasonOf(err)}` });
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
 */
async function deleteTaskFile(file: string, handle: string, workspace: string, result: BackupDeletion): Promise<void> {
  let text: string;
  try {
    // One try for each file: a folder that cannot be read would hold the lock for long.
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

const isTaskName = (name: string) => handleIn(finalName(name), RECORD_FILES.tasks) !== undefined;

/** Names the record of a session in the folders that a migration only read, and in the backups beside them. Nothing is deleted there. */
async function nameInOthers(others: string[], handle: string, result: BackupDeletion): Promise<void> {
  for (const folder of others) {
    try {
      const directory = path.dirname(folder);
      // The user may delete the folder. Without its parent a drive can be disconnected.
      if (!(await isFolder(directory))) throw new Error('the folder cannot be reached');
      const live = (await placeAt(folder)) === 'folder' ? await filesIn(folder, [`${handle}.json`]) : [];
      const left = leftBeside(await listed(directory), directory, 'sessions', path.basename(folder));
      for (const file of [...live, ...(await copiesIn(left, handle, result))]) {
        result.kept.push({ path: file, reason: 'it stays, because other data directories can use this folder' });
      }
    } catch (err) {
      result.kept.push({ path: folder, reason: err instanceof ToolError ? err.message : reasonOf(err) });
    }
  }
}

/** Deletes the tasks of a session from the backups of `delegations`, with a read of every task file in them. */
async function deleteTaskFiles(left: Left[], handle: string, workspace: string, result: BackupDeletion): Promise<void> {
  for (const { path: target, kind } of left) {
    const deleteFile = (file: string) => deleteTaskFile(file, handle, workspace, result);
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
 * directory. A task goes as a whole, with its texts and its answer. Its record in the other sessions folders that were read
 * stays and is named.
 * @remarks A damaged task file is named only when the handle of the session is in it. While another process holds the
 * lock, the backups of `delegations` are named without a look at whether they have a task of the session.
 * @param recordedWorkspace - Workspace in the session's own record, when there is one.
 * @returns What was deleted, and each copy that was not with the reason; that is no error of the call.
 * A folder that cannot be searched is one of these.
 * @throws ToolError when `migration.json` is not valid, and the errors of the file system from listing the data directory.
 */
export async function deleteFromBackups(
  dataDir: string,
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
  const find = async (found: BackupDeletion) => {
    const left = await leftOf(directory);
    const copies: string[][] = [];
    for (const id of new Set(left.map(item => item.id))) {
      const files = await copiesIn(
        left.filter(item => item.id === id),
        handle,
        found,
      );
      if (files.length) copies.push(files);
    }
    const tasks = left.filter(({ folder, kind, file }) => folder === 'delegations' && (kind !== 'older' || isTaskName(file!)));
    return { copies, tasks, databases: left.filter(({ kind }) => kind === 'database').map(({ path: file }) => file) };
  };

  const intent = await currentIntent(directory);
  const unsearched: BackupDeletion = { removed: [], kept: [] };
  const { copies, tasks, databases } = await find(unsearched);
  const seen = [...copies.flat(), ...tasks.map(item => item.path), ...databases, ...unsearched.kept.map(item => item.path)];
  if (seen.length) {
    try {
      await underDataLock(directory, { timeoutMs: lockMs }, async () => {
        const now = await find(result);
        for (const files of now.copies) await deleteCopies(files, workspace, recorded, result);
        await deleteTaskFiles(now.tasks, handle, workspace, result);
        for (const file of now.databases) {
          await deleteFromDatabase(file, handle, workspace, recorded).then(
            isDeleted => void (isDeleted && result.removed.push(file)),
            (err: Error) => void result.kept.push({ path: file, reason: err.message }),
          );
        }
      });
    } catch (err) {
      const named = new Set([...result.removed, ...result.kept.map(({ path: file }) => file)]);
      result.kept.push(...seen.filter(file => !named.has(file)).map(file => ({ path: file, reason: (err as Error).message })));
    }
  }
  await nameInOthers(intent?.others ?? [], handle, result);
  return result;
}
