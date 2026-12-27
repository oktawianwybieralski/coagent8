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
 * | nothing | no | there was no folder, or only the backup of another migration is left | fence; first rename such a backup to the path, if it was written after `since` |
 * | nothing | yes | the fence is missing | fence |
 * | folder | yes | an old server created it again | merge it into the backup |
 * | own fence | any | moved; without a backup there was no folder, or the backup has ended | none |
 * | fence of another migration | any | that one moved the folder | keep, refuse or remove it |
 *
 * @packageDocumentation
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { ToolError } from '../../contracts/error.js';
import { hasDatabase } from '../../storage/database.js';
import { createDurably, syncDirectory } from '../../storage/lock.js';
import { canonicalPath } from '../../workspace/identity.js';
import { isObject, isText, type MigrationEntry } from './entry.js';
import { readText } from './legacy-files.js';
import type { LegacyFolders } from './legacy.js';

/** What a fence says; `dataDirectory` is the one whose database has the content. */
interface FenceContent {
  note: string;
  migration: string;
  backup: string;
  dataDirectory?: string;
}

/** What is at the path of a folder; `other` is a file that is no fence, or a link without a target. */
type Place = 'nothing' | 'folder' | 'other' | FenceContent;

/** Where the content of the folder is to be read from. */
export interface FencedSource {
  path: string;
  isPresent: boolean;
  /** The migration of another data directory that moved the folder. */
  sharedWith?: string;
}

/** What all fences of one migration have in common. */
export interface FenceContext {
  id: string;
  dataDir: string;
  /** How long a change that the system refuses is tried again. */
  refusedMs: number;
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

/** The fence of one folder. */
export class Fence {
  readonly backup: string;
  /** What an export wrote, before {@link Fence.replace} puts it in the place of the fence. */
  readonly exported: string;
  /** The fence before it is published. A crash can leave it, also one of another migration. */
  readonly #prepared: string;

  /** @param isShared - Whether other data directories can use the folder as well. */
  constructor(
    readonly folder: string,
    private readonly context: FenceContext,
    private readonly isShared: boolean,
  ) {
    this.backup = `${folder}${BACKUP}${context.id}`;
    this.exported = `${folder}${EXPORTED}${context.id}`;
    this.#prepared = `${folder}${PREPARED}${context.id}`;
  }

  /** The fence of the same migration at another path. */
  at(folder: string): Fence {
    return new Fence(folder, this.context, this.isShared);
  }

  async #place(): Promise<Place> {
    if (await isFolder(this.folder)) return 'folder';
    const text = await readText(this.folder, MAX_FENCE_BYTES);
    if (text === undefined) return 'nothing';
    let content: unknown;
    try {
      content = JSON.parse(text ?? '');
    } catch {
      content = undefined;
    }
    return isObject(content) && isText(content.migration) && isText(content.backup) ? (content as unknown as FenceContent) : 'other';
  }

  /** @throws ToolError when a file is there that is no fence. */
  async #look(): Promise<Exclude<Place, 'other'>> {
    const place = await this.#place();
    if (place !== 'other') return place;
    throw new ToolError(
      'PROTOCOL_ERROR',
      `There is a file at "${this.folder}", or a link without a target, where CoAgent8 expects a folder or its own note about the migration. Move it away and start again.`,
    );
  }

  /** Whether a backup of this migration exists, or a fence of it stands. */
  async isMoved(): Promise<boolean> {
    return (await this.isOwn()) || (await isFolder(this.backup));
  }

  /** Whether the fence of this migration stands at the path. */
  async isOwn(): Promise<boolean> {
    const place = await this.#place();
    return typeof place === 'object' && place.migration === this.context.id;
  }

  /** Whether some fence stands at the path. */
  async stands(): Promise<boolean> {
    return typeof (await this.#look()) === 'object';
  }

  /** Whether a fence of the migration `id` (default: any) stands at the path that names the data directory of this one. */
  async isOfThisDirectory(id?: string): Promise<boolean> {
    const place = await this.#place();
    return typeof place === 'object' && this.#namesThisDirectory(place) && (id ?? place.migration) === place.migration;
  }

  #namesThisDirectory({ dataDirectory }: FenceContent): boolean {
    return dataDirectory !== undefined && canonicalPath(dataDirectory) === canonicalPath(this.context.dataDir);
  }

  /** The migration this fence is of. */
  get migration(): string {
    return this.context.id;
  }

  /** The migration whose fence stands at the path, if any. */
  async owner(): Promise<string | undefined> {
    const place = await this.#look();
    return typeof place === 'object' ? place.migration : undefined;
  }

  /** Where the export of the folder is: `written` beside its place, `placed` there, or `missing`. */
  async exportState(): Promise<'written' | 'placed' | 'missing'> {
    if (await isFolder(this.exported)) return 'written';
    return (await isFolder(this.folder)) ? 'placed' : 'missing';
  }

  async source(): Promise<FencedSource> {
    const place = await this.#look();
    const isForeign = typeof place === 'object' && place.migration !== this.context.id;
    const source = isForeign ? place.backup : this.backup;
    return { path: source, isPresent: await isFolder(source), ...(isForeign ? { sharedWith: place.migration } : {}) };
  }

  /**
   * Where a migration that begins now would read the content of the folder. Nothing is changed.
   * @param since - As for {@link Fence.raise}.
   * @throws ToolError when {@link Fence.raise} would refuse what is at the path.
   */
  async origin(since = -Infinity): Promise<FencedSource> {
    const place = await this.#look();
    if (place === 'folder') return { path: this.folder, isPresent: true };
    if (place !== 'nothing') {
      const { stands, canReturn } = await this.#judge(place);
      const isPresent = await isFolder(place.backup);
      if (stands) return { path: place.backup, isPresent, sharedWith: place.migration };
      if (canReturn) return { path: place.backup, isPresent };
    }
    const left = await this.#newestBackup(since);
    return { path: left ?? this.backup, isPresent: left !== undefined };
  }

  /** The folders that hold records now. */
  async locations(): Promise<string[]> {
    const { path: source, isPresent } = await this.source();
    return [...((await this.#look()) === 'folder' ? [this.folder] : []), ...(isPresent ? [source] : [])];
  }

  /**
   * Moves the folder and lets the fence stand; what is already done is left as it is.
   * @param beforeMove - Asked each time before an existing folder is moved; prevents it by throwing.
   * @param since - A missing folder is replaced by the newest backup of another migration that was last written after this
   * time, in epoch milliseconds (default: any).
   * @throws ToolError that names the folder, when the system keeps refusing or the folder keeps coming back.
   */
  raise(beforeMove: () => Promise<void>, since = -Infinity): Promise<void> {
    return this.#inSteps(async () => {
      const place = await this.#look();
      if (typeof place === 'object') return place.migration === this.context.id ? this.#discardPrepared() : this.#meet(place);
      const hasBackup = await isFolder(this.backup);
      if (place === 'nothing' && !hasBackup) {
        const left = await this.#newestBackup(since);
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
    if ((await this.#place()) === 'other' && !(await isFolder(this.backup))) return void (await this.#discardPrepared());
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
      const place = await this.#look();
      if (typeof place === 'object') {
        if (place.migration !== this.context.id) return onForeign(place.migration);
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
   * Decides about the fence of another migration. At a folder that is not shared, one of another data directory is
   * refused. At a shared one it `stands` for this migration too when its database exists, its data directory is not
   * named or gone (one that was moved has its database with it), or its backup is not beside it. Otherwise that
   * migration counts as interrupted. `canReturn` says whether the backup is beside the fence.
   */
  async #judge(fence: FenceContent): Promise<{ stands: boolean; canReturn: boolean }> {
    const { migration, backup, dataDirectory } = fence;
    if (!this.isShared && !this.#namesThisDirectory(fence)) {
      throw new ToolError(
        'PROTOCOL_ERROR',
        `The file "${this.folder}" belongs to the migration ${migration} of another data directory (${dataDirectory ?? 'unknown'}). If this directory is a copy, copy its coagent8.db and migration.json as well; otherwise move the file away and start again.`,
      );
    }
    const isBeside = path.dirname(backup) === path.dirname(this.folder);
    const canReturn = isBeside && (await isFolder(backup));
    const isFinished = async (directory: string) => !(await isFolder(directory)) || (await hasDatabase(directory));
    return { stands: this.isShared && (!canReturn || dataDirectory === undefined || (await isFinished(dataDirectory))), canReturn };
  }

  /** Leaves the fence of another migration, or removes it and puts back a folder that can return, as {@link Fence.#judge} says. */
  async #meet(fence: FenceContent): Promise<boolean> {
    const { stands, canReturn } = await this.#judge(fence);
    if (stands) return true;
    await fs.unlink(this.folder);
    if (canReturn) await fs.rename(fence.backup, this.folder);
    return false;
  }

  /** The backup of any migration that was written last, if that was after `since`. */
  async #newestBackup(since: number): Promise<string | undefined> {
    let newest: { file: string; mtimeMs: number } | undefined;
    for (const file of await this.#siblings(BACKUP)) {
      const stats = await lookAt(file);
      if (stats?.isDirectory() && stats.mtimeMs > (newest?.mtimeMs ?? since)) newest = { file, mtimeMs: stats.mtimeMs };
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
    const { id, dataDir } = this.context;
    const content: FenceContent = { note: NOTE, migration: id, backup: this.backup, dataDirectory: dataDir };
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
      const name = `${this.folder}${OLDER}${this.context.id}-${n}-${inside.replaceAll(path.sep, '-')}`;
      if (!(await lookAt(name))) return name;
    }
  }

  /** Repeats a step, which looks at the disk each time, until it returns true. */
  async #inSteps(step: () => Promise<boolean>): Promise<void> {
    const until = performance.now() + this.context.refusedMs;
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

/** The fences of the three folders in one migration. */
export const fencesOf = ({ sessions, delegations, history }: LegacyFolders, context: FenceContext): Fences => ({
  sessions: new Fence(sessions, context, true),
  delegations: new Fence(delegations, context, false),
  history: new Fence(history, context, false),
});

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

/** What a report says about the sessions when another data directory has moved their folder. */
export const sharedSessionsOf = ({ sharedWith, isPresent }: FencedSource): Pick<MigrationEntry, 'sharedSessions'> =>
  sharedWith ? { sharedSessions: { migration: sharedWith, isBackupMissing: !isPresent } } : {};
