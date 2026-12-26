/**
 * Moves one old folder to its backup and puts a file, the fence, in its place, so that no server of 0.8 can
 * write there; and the way back.
 *
 * @remarks
 * Nothing is noted about the progress. The path holds the folder, a fence or nothing, the backup exists or
 * not, and each combination has one next step, so both ways can begin at whatever an interrupted call left:
 *
 * | Path | Backup | Meaning | Next step forward |
 * | --- | --- | --- | --- |
 * | folder | no | not moved | rename it to the backup |
 * | nothing | yes | stopped between the rename and the fence, or on the way back | fence |
 * | folder | yes | an old server created it again | merge it into the backup |
 * | fence | any | moved; without a backup there was no folder | none |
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
import { isObject, isText } from './entry.js';
import { readText } from './legacy-files.js';

/** What a fence says; `dataDirectory` is the one whose database has the content. */
interface FenceContent {
  note: string;
  migration: string;
  backup: string;
  dataDirectory?: string;
}

type Place = 'nothing' | 'folder' | FenceContent;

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
  /** Throws when this process may no longer change anything; asked before each change. */
  guard: () => Promise<void>;
  /** How long a change that the system refuses is tried again. */
  refusedMs: number;
}

const NOTE =
  'CoAgent8 moved the folder that was here into its database. This file keeps older versions of CoAgent8 from writing here, so do not delete it. The files as they were are in the backup.';
const BACKUP = '.backup-0.8-';
const PREPARED = '.fence-';
const MAX_FENCE_BYTES = 64 * 1024;
const REFUSED = new Set(['EPERM', 'EBUSY', 'EACCES']);
/** The disk is not as it was looked at: somebody else was there in between. */
const CHANGED = new Set(['ENOENT', 'EEXIST', 'ENOTEMPTY', 'ENOTDIR', 'EISDIR']);
const REFUSED_PAUSE_MS = 50;
/** An old server creates a folder again for each call it gets, so this is not reached by one that is only running. */
const MAX_ROUNDS = 20;

const lookAt = (target: string) =>
  fs.stat(target).catch((err: NodeJS.ErrnoException) => {
    if (err.code === 'ENOENT') return null;
    throw err;
  });

const isFolder = async (target: string) => (await lookAt(target))?.isDirectory() ?? false;

/** The fence of one folder. */
export class Fence {
  readonly backup: string;
  /** The fence before it is published. A crash can leave it, also one of another migration. */
  readonly #prepared: string;

  /** @param isShared - Whether other data directories can use the folder as well. */
  constructor(
    readonly folder: string,
    private readonly context: FenceContext,
    private readonly isShared: boolean,
  ) {
    this.backup = `${folder}${BACKUP}${context.id}`;
    this.#prepared = `${folder}${PREPARED}${context.id}`;
  }

  async #look(): Promise<Place> {
    const stats = await lookAt(this.folder);
    if (!stats) return 'nothing';
    if (stats.isDirectory()) return 'folder';
    const text = await readText(this.folder, MAX_FENCE_BYTES);
    if (text === undefined) return 'nothing';
    let content: unknown;
    try {
      content = JSON.parse(text ?? '');
    } catch {
      content = undefined;
    }
    if (isObject(content) && isText(content.migration) && isText(content.backup)) return content as unknown as FenceContent;
    throw new ToolError(
      'PROTOCOL_ERROR',
      `There is a file at "${this.folder}", where CoAgent8 expects a folder or its own note about the migration. Move the file away and start again.`,
    );
  }

  /** Whether the folder or its backup of this migration exists, or a fence of it stands. */
  async isMoved(): Promise<boolean> {
    const place = await this.#look();
    return (typeof place === 'object' && place.migration === this.context.id) || (await isFolder(this.backup));
  }

  /** Whether some fence stands at the path. */
  async stands(): Promise<boolean> {
    return typeof (await this.#look()) === 'object';
  }

  /** Whether an old server could still write to the folder, and this migration has its backup. */
  async isBrokenMove(): Promise<boolean> {
    return !(await this.stands()) && (await isFolder(this.backup));
  }

  async source(): Promise<FencedSource> {
    const place = await this.#look();
    const isForeign = typeof place === 'object' && place.migration !== this.context.id;
    const source = isForeign ? place.backup : this.backup;
    return { path: source, isPresent: await isFolder(source), ...(isForeign ? { sharedWith: place.migration } : {}) };
  }

  /** The folders that hold records now. */
  async locations(): Promise<string[]> {
    const { path: source, isPresent } = await this.source();
    return [...((await this.#look()) === 'folder' ? [this.folder] : []), ...(isPresent ? [source] : [])];
  }

  /**
   * Moves the folder and lets the fence stand; what is already done is left as it is.
   * @param beforeMove - Asked each time before an existing folder is moved; prevents it by throwing.
   * @param isRecovering - Whether a backup of another migration without its folder is taken for the folder.
   * @throws ToolError that names the folder, when the system keeps refusing or the folder keeps coming back.
   */
  raise(beforeMove: () => Promise<void>, isRecovering = true): Promise<void> {
    return this.#inSteps(async () => {
      const place = await this.#look();
      if (typeof place === 'object') return place.migration === this.context.id ? this.#discardPrepared() : this.#meet(place);
      const hasBackup = await isFolder(this.backup);
      if (place === 'nothing' && !hasBackup && isRecovering) {
        const left = await this.#newestBackup();
        if (left) {
          await this.#change(() => fs.rename(left, this.folder));
          return false;
        }
      }
      // Prepared first: a full disk shows before the folder is moved, and the path is free only for a moment.
      await this.#prepare();
      if (place === 'folder') {
        await beforeMove();
        if (hasBackup) await this.#merge(this.folder);
        else await this.#change(() => fs.rename(this.folder, this.backup));
      }
      await this.#change(() => fs.link(this.#prepared, this.folder));
      return false;
    });
  }

  /** Takes the fence away and puts the folder back. It needs no space on the disk. */
  lower(): Promise<void> {
    return this.#inSteps(async () => {
      const place = await this.#look();
      if (typeof place === 'object') {
        if (place.migration !== this.context.id) return this.#discardPrepared();
        await this.#change(() => fs.unlink(this.folder));
        return false;
      }
      if (!(await isFolder(this.backup))) return this.#discardPrepared();
      if (place === 'folder') await this.#merge(this.folder);
      await this.#change(() => fs.rename(this.backup, this.folder));
      return false;
    });
  }

  /** Brings what was renamed and linked to the disk. */
  sync(): Promise<void> {
    return syncDirectory(path.dirname(this.folder));
  }

  /**
   * Decides about the fence of another migration. One whose database exists, or that has nothing left to give,
   * stands for this migration too. Otherwise that migration was interrupted and holds no lease now, and its backup
   * is the only copy: it becomes the folder again.
   */
  async #meet({ migration, backup, dataDirectory }: FenceContent): Promise<boolean> {
    const isOwnDirectory = dataDirectory !== undefined && canonicalPath(dataDirectory) === canonicalPath(this.context.dataDir);
    if (!this.isShared && !isOwnDirectory) {
      throw new ToolError(
        'PROTOCOL_ERROR',
        `The file "${this.folder}" belongs to the migration ${migration} of another data directory (${dataDirectory ?? 'unknown'}). If this directory is a copy, copy its coagent8.db and migration.json as well; otherwise move the file away and start again.`,
      );
    }
    const isBeside = path.dirname(backup) === path.dirname(this.folder);
    const canReturn = isBeside && (await isFolder(backup));
    if (this.isShared && (!canReturn || dataDirectory === undefined || (await hasDatabase(dataDirectory)))) return true;
    await this.#change(() => fs.unlink(this.folder));
    if (canReturn) await this.#change(() => fs.rename(backup, this.folder));
    return false;
  }

  /** The backup of any migration that was written last. */
  async #newestBackup(): Promise<string | undefined> {
    let newest: { file: string; mtimeMs: number } | undefined;
    for (const file of await this.#siblings(BACKUP)) {
      const stats = await lookAt(file);
      if (stats?.isDirectory() && stats.mtimeMs > (newest?.mtimeMs ?? -1)) newest = { file, mtimeMs: stats.mtimeMs };
    }
    return newest?.file;
  }

  /** What lies beside the folder with its name and this after it. */
  async #siblings(suffix: string): Promise<string[]> {
    const directory = path.dirname(this.folder);
    const prefix = path.basename(this.folder) + suffix;
    return (await fs.readdir(directory)).filter(name => name.startsWith(prefix)).map(name => path.join(directory, name));
  }

  async #prepare(): Promise<void> {
    const { id, dataDir } = this.context;
    const content: FenceContent = { note: NOTE, migration: id, backup: this.backup, dataDirectory: dataDir };
    // Not overwritten: after a crash it can be another name of the fence that stands.
    await this.#discardPrepared();
    await createDurably(this.#prepared, `${JSON.stringify(content, null, 2)}\n`);
  }

  /**
   * Removes every prepared fence of the folder. Only the holder of the lease may have one, so a process that
   * lost it cannot publish its own.
   */
  async #discardPrepared(): Promise<true> {
    for (const file of await this.#siblings(PREPARED)) await this.#change(() => fs.rm(file, { force: true }));
    return true;
  }

  /** Moves the content of a folder into the backup and removes the folder. Of two files the newer one is taken, the other kept. */
  async #merge(from: string): Promise<void> {
    for (const entry of await fs.readdir(from, { withFileTypes: true })) {
      const source = path.join(from, entry.name);
      const inside = path.relative(this.folder, source);
      const target = path.join(this.backup, inside);
      const there = await lookAt(target);
      if (there?.isDirectory() && entry.isDirectory()) {
        await this.#merge(source);
        continue;
      }
      if (there) {
        const isNewer = (await fs.stat(source)).mtimeMs > there.mtimeMs;
        const older = await this.#freeName(inside);
        await this.#change(() => fs.rename(isNewer ? target : source, older));
        if (!isNewer) continue;
      }
      await this.#change(() => fs.rename(source, target));
    }
    await this.#change(() => fs.rmdir(from));
  }

  /** A name beside the backup for a file that lost to a newer one: a folder for them would need space. */
  async #freeName(inside: string): Promise<string> {
    for (let n = 1; ; n++) {
      const name = `${this.folder}.older-0.8-${this.context.id}-${n}-${inside.replaceAll(path.sep, '-')}`;
      if (!(await lookAt(name))) return name;
    }
  }

  async #change(change: () => Promise<void>): Promise<void> {
    await this.context.guard();
    await change();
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
