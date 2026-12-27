/**
 * Moves one old folder to its backup and puts a file, the fence, in its place, so that no server of 0.8 can
 * write there; and the way back.
 *
 * @remarks
 * Nothing is noted about the progress. What is at the path and whether the backup exists tell the next step, so
 * both ways can begin at whatever an interrupted call left. The table has no row for what is neither a folder nor a fence:
 *
 * | Path | Backup | Meaning | Next step forward |
 * | --- | --- | --- | --- |
 * | folder | no | not moved | rename it to the backup |
 * | nothing | no | there was no folder, or only the backup of another migration is left | fence; first rename such a backup to the path, if `usesLeft` |
 * | nothing | yes | the fence is missing | fence |
 * | folder | yes | an old server created it again | merge it into the backup |
 * | own fence | any | moved; without a backup there was no folder, or the backup has ended | none |
 * | fence of another migration | any | that one moved the folder | remove it, and put its backup back; refuse it with neither that nor a database |
 *
 * @packageDocumentation
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { ToolError } from '../../contracts/error.js';
import { hasDatabase } from '../../storage/database.js';
import { createDurably, syncDirectory } from '../../storage/lock.js';
import { isMigrationId, isObject } from './entry.js';
import { readText } from './legacy-files.js';
import { ownFolders, type LegacyFolders } from './legacy.js';

/** What a fence says. */
interface FenceContent {
  note: string;
  migration: string;
  /** The name of the backup, for a person: {@link backupOf} tells where it is, also after the data directory was moved. */
  backup: string;
}

/** What is at the path of a folder; `other` is a file that is no fence, or a link without a target. */
type Place = 'nothing' | 'folder' | 'other' | { migration: string };

/** Where the content of the folder is to be read from. */
export interface FencedSource {
  path: string;
  isPresent: boolean;
}

/** How many days the backups are kept after a migration. */
export const BACKUP_DAYS = 7;

const NOTE = `CoAgent8 moved the folder that was here into its database. This file keeps older versions of CoAgent8 from writing here, so do not delete it. The files as they were are in the backup, which CoAgent8 removes ${BACKUP_DAYS} days after the move.`;
/** What the name of a folder is followed by in its backup, before the id of the migration. */
export const BACKUP = '.backup-0.8-';
/** The same for a file that lost to a newer one. */
export const OLDER = '.older-0.8-';
/** The same for what an export wrote. */
export const EXPORTED = '.export-0.8-';
const PREPARED = '.fence-';
const MAX_FENCE_BYTES = 64 * 1024;
const REFUSED = new Set(['EPERM', 'EBUSY', 'EACCES']);
/** The disk is not as it was looked at: somebody else was there in between. */
const CHANGED = new Set(['ENOENT', 'EEXIST', 'ENOTEMPTY', 'ENOTDIR', 'EISDIR']);
const REFUSED_PAUSE_MS = 50;
/** Steps after which the folder counts as one that another program keeps changing. */
const MAX_ROUNDS = 20;

const lookAt = (target: string) =>
  fs.stat(target).catch((err: NodeJS.ErrnoException) => {
    if (err.code === 'ENOENT') return null;
    throw err;
  });

export const isFolder = async (target: string) => (await lookAt(target))?.isDirectory() ?? false;
export const isThere = async (target: string) => (await lookAt(target)) !== null;

/** Where the backup of a folder is, by the migration that made it. */
export const backupOf = (folder: string, migration: string): string => `${folder}${BACKUP}${migration}`;

async function lookAtPlace(folder: string): Promise<Place> {
  if (await isFolder(folder)) return 'folder';
  const text = await readText(folder, MAX_FENCE_BYTES);
  if (text === undefined) return 'nothing';
  let content: unknown;
  try {
    content = JSON.parse(text ?? '');
  } catch {
    content = undefined;
  }
  return isObject(content) && isMigrationId(content.migration) ? { migration: content.migration } : 'other';
}

/**
 * What is at the path of a folder of 0.8.
 * @throws ToolError when a file is there that is no fence.
 */
export async function placeAt(folder: string): Promise<Exclude<Place, 'other'>> {
  const place = await lookAtPlace(folder);
  if (place !== 'other') return place;
  throw new ToolError(
    'PROTOCOL_ERROR',
    `There is a file at "${folder}", or a link without a target, where CoAgent8 expects a folder or its own note about the migration. Move it away and start again.`,
  );
}

/** The fence of one folder. */
export class Fence {
  readonly backup: string;
  /** What an export wrote, before {@link Fence.replace} puts it in the place of the fence. */
  readonly exported: string;
  /** The fence before it is published. A crash can leave it, also one of another migration. */
  readonly #prepared: string;

  /**
   * @param migration - The migration this fence is of.
   * @param refusedMs - How long a change that the system refuses is tried again.
   */
  constructor(
    readonly folder: string,
    readonly migration: string,
    private readonly refusedMs: number,
  ) {
    this.backup = backupOf(folder, migration);
    this.exported = `${folder}${EXPORTED}${migration}`;
    this.#prepared = `${folder}${PREPARED}${migration}`;
  }

  /** Whether a backup of this migration exists, or a fence of it stands. */
  async isMoved(): Promise<boolean> {
    return (await this.isOwn()) || (await isFolder(this.backup));
  }

  /** Whether the fence of this migration stands at the path. */
  async isOwn(): Promise<boolean> {
    const place = await lookAtPlace(this.folder);
    return typeof place === 'object' && place.migration === this.migration;
  }

  /** Whether some fence stands at the path. */
  async stands(): Promise<boolean> {
    return typeof (await placeAt(this.folder)) === 'object';
  }

  /** The migration whose fence stands at the path, if any. */
  async owner(): Promise<string | undefined> {
    const place = await placeAt(this.folder);
    return typeof place === 'object' ? place.migration : undefined;
  }

  /** Where the export of the folder is: `written` beside its place, `placed` there, or `missing`. */
  async exportState(): Promise<'written' | 'placed' | 'missing'> {
    if (await isFolder(this.exported)) return 'written';
    return (await isFolder(this.folder)) ? 'placed' : 'missing';
  }

  /** What this migration reads. */
  async source(): Promise<FencedSource> {
    return { path: this.backup, isPresent: await isFolder(this.backup) };
  }

  /**
   * Where a migration that begins now would read the content of the folder. Nothing is changed.
   * @param usesLeft - As for {@link Fence.raise}.
   * @throws ToolError when {@link Fence.raise} would refuse what is at the path.
   */
  async origin(usesLeft = true): Promise<FencedSource> {
    const place = await placeAt(this.folder);
    if (place === 'folder') return { path: this.folder, isPresent: true };
    if (place !== 'nothing' && (await this.#canReturn(place.migration))) {
      return { path: backupOf(this.folder, place.migration), isPresent: true };
    }
    const left = usesLeft ? await this.#newestBackup() : undefined;
    return { path: left ?? this.backup, isPresent: left !== undefined };
  }

  /** The folders that hold records now. */
  async locations(): Promise<string[]> {
    const folders = [];
    for (const folder of [this.folder, this.backup]) if (await isFolder(folder)) folders.push(folder);
    return folders;
  }

  /**
   * Moves the folder and lets the fence stand; what is already done is left as it is.
   * @param beforeMove - Asked each time before an existing folder is moved; prevents it by throwing.
   * @param usesLeft - Whether a missing folder is replaced by the newest backup of another migration. After an export that
   * would be out of date: the folder was deleted since then.
   * @throws ToolError that names the folder, when the system keeps refusing or the folder keeps coming back.
   */
  raise(beforeMove: () => Promise<void>, usesLeft = true): Promise<void> {
    return this.#inSteps(async () => {
      const place = await placeAt(this.folder);
      if (typeof place === 'object') return place.migration === this.migration ? this.#discardPrepared() : this.#meet(place.migration);
      const hasBackup = await isFolder(this.backup);
      if (usesLeft && place === 'nothing' && !hasBackup) {
        const left = await this.#newestBackup();
        if (left) {
          await fs.rename(left, this.folder);
          return false;
        }
      }
      // Prepared first: a full disk shows before the folder is moved, and the path is free only for a moment.
      await this.#prepare();
      if (place === 'folder') {
        await beforeMove();
        if (hasBackup) await this.#merge(this.folder, this.backup);
        else await fs.rename(this.folder, this.backup);
      }
      await fs.link(this.#prepared, this.folder);
      return false;
    });
  }

  /** Takes the fence away and puts the folder back. It needs no space on the disk. A file of somebody else stays when there is no backup. */
  async lower(): Promise<void> {
    if ((await lookAtPlace(this.folder)) === 'other' && !(await isFolder(this.backup))) return void (await this.#discardPrepared());
    return this.#bring(this.backup, () => this.#discardPrepared());
  }

  /** Takes the fence away and puts the exported folder in its place. Files that an old server created there in that moment are kept. */
  replace(): Promise<void> {
    return this.#bring(this.exported, migration => {
      throw new ToolError(
        'PROTOCOL_ERROR',
        `The file "${this.folder}" belongs to the migration ${migration}, so nothing was put in its place.`,
      );
    });
  }

  /** Renames a folder beside the path to it. The own fence goes first; `onForeign` handles another one. */
  #bring(from: string, onForeign: (migration: string) => Promise<true>): Promise<void> {
    return this.#inSteps(async () => {
      const place = await placeAt(this.folder);
      if (typeof place === 'object') {
        if (place.migration !== this.migration) return onForeign(place.migration);
        await fs.unlink(this.folder);
        return false;
      }
      if (!(await isFolder(from))) return this.#discardPrepared();
      if (place === 'folder') await this.#merge(this.folder, from);
      await fs.rename(from, this.folder);
      return false;
    });
  }

  /** Brings the names of the folder, its fence and its backup to the disk. */
  sync(): Promise<void> {
    return syncDirectory(path.dirname(this.folder));
  }

  /**
   * Whether the folder of another migration of this data directory can be put back from its backup.
   * @throws ToolError when neither that nor a database is there: the data can be in the place this directory was copied from.
   */
  async #canReturn(migration: string): Promise<boolean> {
    if (await isFolder(backupOf(this.folder, migration))) return true;
    if (await hasDatabase(path.dirname(this.folder))) return false;
    throw new ToolError(
      'PROTOCOL_ERROR',
      `The file "${this.folder}" belongs to the migration ${migration}, whose database and backup are not here. If this directory is a copy, copy its coagent8.db and migration.json as well; otherwise move the file away and start again.`,
    );
  }

  /** Removes the fence of another migration, and puts back a folder that can return. */
  async #meet(migration: string): Promise<boolean> {
    const canReturn = await this.#canReturn(migration);
    await fs.unlink(this.folder);
    if (canReturn) await fs.rename(backupOf(this.folder, migration), this.folder);
    return false;
  }

  /** The backup of any migration that was written last. */
  async #newestBackup(): Promise<string | undefined> {
    let newest: { file: string; mtimeMs: number } | undefined;
    for (const file of await this.#siblings(BACKUP)) {
      const stats = await lookAt(file);
      if (stats?.isDirectory() && stats.mtimeMs > (newest?.mtimeMs ?? -Infinity)) newest = { file, mtimeMs: stats.mtimeMs };
    }
    return newest?.file;
  }

  /** What lies beside the folder with its name and this after it. */
  async #siblings(suffix: string): Promise<string[]> {
    const directory = path.dirname(this.folder);
    const prefix = path.basename(this.folder) + suffix;
    const names = await fs.readdir(directory).catch((err: NodeJS.ErrnoException) => {
      if (err.code === 'ENOENT') return [];
      throw err;
    });
    return names.filter(name => name.startsWith(prefix)).map(name => path.join(directory, name));
  }

  async #prepare(): Promise<void> {
    const content: FenceContent = { note: NOTE, migration: this.migration, backup: path.basename(this.backup) };
    // Not overwritten: after a crash it can be another name of the fence that stands.
    await this.#discardPrepared();
    await createDurably(this.#prepared, `${JSON.stringify(content, null, 2)}\n`);
  }

  /**
   * Removes every prepared fence of the folder: whoever is here holds the lock, so a process that ended left them.
   */
  async #discardPrepared(): Promise<true> {
    for (const file of await this.#siblings(PREPARED)) await fs.rm(file, { force: true });
    return true;
  }

  /** Moves the content of the folder, or of one in it, to the same place in `into`, and removes it. Of two files the newer one is taken, the other kept. */
  async #merge(from: string, into: string): Promise<void> {
    for (const entry of await fs.readdir(from, { withFileTypes: true })) {
      const source = path.join(from, entry.name);
      const inside = path.relative(this.folder, source);
      const target = path.join(into, inside);
      const there = await lookAt(target);
      if (there?.isDirectory() && entry.isDirectory()) {
        await this.#merge(source, into);
        continue;
      }
      if (there) {
        const isNewer = (await fs.stat(source)).mtimeMs > there.mtimeMs;
        const older = await this.#freeName(inside);
        await fs.rename(isNewer ? target : source, older);
        if (!isNewer) continue;
      }
      await fs.rename(source, target);
    }
    // After a power loss a file must not be missing from both places.
    await syncDirectory(path.join(into, path.relative(this.folder, from)));
    await this.sync();
    await fs.rmdir(from);
  }

  /** A name beside the folder for a file that lost to a newer one: a folder for them would need space. */
  async #freeName(inside: string): Promise<string> {
    for (let n = 1; ; n++) {
      const name = `${this.folder}${OLDER}${this.migration}-${n}-${inside.replaceAll(path.sep, '-')}`;
      if (!(await lookAt(name))) return name;
    }
  }

  /** Repeats a step, which looks at the disk each time, until it returns true. */
  async #inSteps(step: () => Promise<boolean>): Promise<void> {
    const until = performance.now() + this.refusedMs;
    for (let round = 0; ;) {
      try {
        if (await step()) return;
        round++;
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code ?? '';
        if (CHANGED.has(code)) round++;
        else if (!REFUSED.has(code)) throw err;
        else if (performance.now() >= until) {
          throw new ToolError(
            'PROCESS_ERROR',
            `The system does not let CoAgent8 move the folder "${this.folder}" (${code}): another program uses it or a file in it. Close the other MCP clients, terminals and programs that use this folder, and start again.`,
            { cause: err },
          );
        } else await delay(REFUSED_PAUSE_MS);
      }
      if (round > MAX_ROUNDS) {
        throw new ToolError(
          'PROCESS_ERROR',
          `Another program keeps changing the folder "${this.folder}" while CoAgent8 moves it. Close the other MCP clients that run CoAgent8 and start again.`,
        );
      }
    }
  }
}

/** `sessions` is first, because every turn of an old server writes there before its backend starts. */
export const FOLDERS = ['sessions', 'delegations', 'history'] as const;

export type Fences = Record<keyof LegacyFolders, Fence>;

/** The fences of the own folders of a data directory in one migration. */
export function fencesOf(dataDir: string, id: string, refusedMs = 0): Fences {
  const { sessions, delegations, history } = ownFolders(dataDir);
  return {
    sessions: new Fence(sessions, id, refusedMs),
    delegations: new Fence(delegations, id, refusedMs),
    history: new Fence(history, id, refusedMs),
  };
}

/** Whether this migration has moved or fenced a folder. */
export async function isAnyMoved(fences: Fences): Promise<boolean> {
  for (const name of FOLDERS) if (await fences[name].isMoved()) return true;
  return false;
}

/** Every folder that holds records now. */
export async function locationsOf(fences: Fences): Promise<Record<keyof LegacyFolders, string[]>> {
  return {
    sessions: await fences.sessions.locations(),
    delegations: await fences.delegations.locations(),
    history: await fences.history.locations(),
  };
}
