/**
 * Work that servers of 0.8 do now, from their activity files, records and claims.
 *
 * @remarks
 * The activity files alone do not tell: 0.8.0 and 0.8.1 write none, and a server that shares the sessions
 * folder writes them in its own data directory. A record of this process never counts, since this process
 * does not work on the old files; its PID is then one used again. End notes are not read: a task whose record says
 * `running` in a live process counts as work.
 *
 * @packageDocumentation
 */
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { ToolError } from '../../contracts/error.js';
import { storageWait } from '../../storage/lock.js';
import { FILES_FORMAT, isRecordedProcessAlive, otherActiveServer } from '../activity.js';
import { RECORD_FILES } from '../file-store.js';
import { isObject } from './entry.js';
import { lastWrite, listFolder, readText } from './legacy-files.js';
import { handleIn, type LegacyFolders } from './legacy.js';
import type { FoundSessions } from './others.js';

/** Every folder that holds records of a kind now. */
export type RecordLocations = Record<keyof LegacyFolders, string[]>;

/** How long to wait for running work. */
export interface WorkBounds {
  /** Longest wait for the end of the work. */
  workMs: number;
  /** Age that the last write must have. */
  quietMs: number;
  /** Pause between two looks. */
  pollMs: number;
}

interface Holder {
  pid: unknown;
  identity: unknown;
}

type HolderIn = (record: Record<string, unknown>) => Holder | undefined;

const SESSION: HolderIn = ({ activePid, activePidIdentity }) => ({ pid: activePid, identity: activePidIdentity });
const TASK: HolderIn = ({ state, serverPid, serverIdentity }) =>
  state === 'running' ? { pid: serverPid, identity: serverIdentity } : undefined;
const CLAIM: HolderIn = ({ pid, identity }) => ({ pid, identity });

/** Servers still work with the data. */
export class RunningWorkError extends ToolError {
  constructor(work: string) {
    super(
      'SESSION_BUSY',
      `CoAgent8 cannot move its data yet, because ${work}. Nothing was changed. Wait until this work ends, or close the MCP client that runs it, and try again.`,
    );
    this.name = 'RunningWorkError';
  }
}

/** One look: the first work found, and the time of the last write. */
export interface WorkSeen {
  work?: string;
  newest: number;
}

/** Waits for the end of running work, whoever looks for it. */
export class RunningWork {
  constructor(
    private readonly look: () => Promise<WorkSeen>,
    private readonly bounds: WorkBounds,
    private readonly abortSignal?: AbortSignal,
  ) {}

  /** @throws RunningWorkError when there is some. */
  async assertNone(): Promise<void> {
    const { work } = await this.look();
    if (work) throw new RunningWorkError(work);
  }

  /**
   * Waits until no work runs and the last write is old enough. Without either, it returns at once.
   * @param deadline - When the wait for running work ends, as `performance.now()` counts.
   * @throws RunningWorkError at the deadline; ToolError `ABORTED` after a cancellation.
   */
  async waitForNone(deadline: number): Promise<void> {
    const { quietMs, pollMs } = this.bounds;
    let seen: { newest: number; since: number } | undefined;
    for (;;) {
      storageWait({ abortSignal: this.abortSignal }).throwIfCancelled();
      const { work, newest } = await this.look();
      const now = performance.now();
      if (seen?.newest !== newest) seen = { newest, since: now };
      // A time in the future says nothing about the age, but that it stays the same does.
      const quietLeft = quietMs - Math.max(Date.now() - newest, now - seen.since);
      if (!work && quietLeft <= 0) return;
      if (now >= deadline + (work ? 0 : quietMs)) throw new RunningWorkError(work ?? 'another program still writes');
      const pause = Math.max(1, Math.min(pollMs, work ? deadline - now : quietLeft));
      await delay(pause, undefined, { signal: this.abortSignal }).catch(err => {
        // The next look reports the cancellation with its reason.
        if (!this.abortSignal?.aborted) throw err;
      });
    }
  }
}

/** Looks for work in the old folders. A record is read again only when its path or the time of its last write changed. */
export class WorkOnFiles {
  /** By path: a folder and its backup can have files of the same name. */
  readonly #holders = new Map<string, { mtimeMs: number; holder?: Holder }>();

  /**
   * @param dataDir - Whose activity files are read as well, if any.
   * @param locations - Asked at each look, because the folders are moved meanwhile.
   */
  constructor(
    private readonly dataDir: string | undefined,
    private readonly locations: () => Promise<RecordLocations>,
  ) {}

  async look(): Promise<WorkSeen> {
    const { sessions, delegations, history } = await this.locations();
    const pid = this.dataDir === undefined ? undefined : otherActiveServer(this.dataDir, FILES_FORMAT);
    let work = pid === undefined ? undefined : `a server of an older version (process ${pid}) is working`;
    let newest = 0;
    const written = async (target: string) => {
      const stats = await lastWrite(target);
      newest = Math.max(newest, stats?.mtimeMs ?? 0);
      return stats;
    };
    const visit = async (directory: string, kinds: { what: string; files: (typeof RECORD_FILES)['tasks']; holderIn: HolderIn }[]) => {
      await written(directory);
      for (const { name } of await listFolder(directory)) {
        const file = path.join(directory, name);
        const stats = await written(file);
        const kind = kinds.find(({ files }) => handleIn(name, files) !== undefined);
        if (!kind || work || !stats?.isFile()) continue;
        const holder = await this.#holder(file, stats.mtimeMs, kind.files.limit, kind.holderIn);
        if (holder) work = `the ${kind.what} ${handleIn(name, kind.files)} is still running in process ${String(holder.pid)}`;
      }
    };
    for (const directory of sessions) await visit(directory, [{ what: 'session', files: RECORD_FILES.sessions, holderIn: SESSION }]);
    for (const directory of delegations) {
      await visit(directory, [
        { what: 'task', files: RECORD_FILES.tasks, holderIn: TASK },
        { what: 'start of the task', files: RECORD_FILES.claims, holderIn: CLAIM },
      ]);
      const roots = path.join(directory, 'roots');
      if (await lastWrite(roots)) await visit(roots, []);
    }
    for (const directory of history) await visit(directory, []);
    return { work, newest };
  }

  /** The live process of another server that a record names. */
  async #holder(file: string, mtimeMs: number, limit: number, holderIn: HolderIn): Promise<Holder | undefined> {
    let known = this.#holders.get(file);
    if (known?.mtimeMs !== mtimeMs) {
      let record: unknown;
      try {
        record = JSON.parse((await readText(file, limit)) ?? 'null');
      } catch (err) {
        // A damaged record names no process, as for the servers of 0.8.
        if (!(err instanceof SyntaxError)) throw err;
      }
      known = { mtimeMs, holder: isObject(record) ? holderIn(record) : undefined };
      this.#holders.set(file, known);
    }
    const { pid, identity } = known.holder ?? {};
    if (typeof pid !== 'number' || pid === process.pid) return undefined;
    return isRecordedProcessAlive(pid, typeof identity === 'string' ? identity : null) ? known.holder : undefined;
  }
}

/**
 * Makes sure that no turn runs in other sessions folders. There is no wait for it: servers of other data directories can
 * go on there for any time.
 * @throws RunningWorkError
 */
export async function assertNoTurns(others: FoundSessions[]): Promise<void> {
  const sessions = others.flatMap(({ path: folder }) => folder ?? []);
  const { work } = await new WorkOnFiles(undefined, () => Promise.resolve({ sessions, delegations: [], history: [] })).look();
  if (work) throw new RunningWorkError(work);
}
