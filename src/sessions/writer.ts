/**
 * Writers of a Git work tree (`DELEGATE-001w`, #160): the whole tree, or disjoint paths of it.
 *
 * @remarks
 * Every client runs its own server process, and clients may use different CoAgent8 data
 * directories, so the writer record lives in the work tree's own Git directory, which every process
 * working there shares; each linked worktree has its own. A writer of the whole tree has
 * `coagent8-writer.json`; each writer of a path claim has its own file in `coagent8-writers/`, so its
 * synchronous updates need no lock. The storage lock guards only the short acquire and release
 * transactions; an overlapping writer is refused at once rather than queued. A claim is a scheduling
 * agreement and not a sandbox: a worker can still reach another worker's paths. An ended writer of a
 * claim stays as a tombstone until no writer of a claim is left, so that one still running can name the
 * paths others held during its run. A record whose server process is gone is taken over, unless a
 * worker start was not finished or a POSIX process group of its worker still lives: that group normally
 * ends some seconds after its server (#186), and until then it could still write. A random token names
 * the owning call, so a release never takes another call's record for its own.
 *
 * @packageDocumentation
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { readBoundedFileSync } from '../storage/read.js';
import { ToolError } from '../contracts/index.js';
import { claimsOverlap } from '../workspace/changes.js';
import { isProcessGroupAlive, ownProcessIdentity } from './activity.js';
import { recordedProcessAlive, updateRecord, type ProcessAnswers } from './record-update.js';

/** File name of the writer record inside a Git directory. */
export const WRITER_RECORD_FILE = 'coagent8-writer.json';
/** Directory of the writers of path claims, inside a Git directory. */
export const WRITERS_DIRECTORY = 'coagent8-writers';

interface WriterRecord {
  pid: number;
  /** Identity of `pid`; absent when the system does not tell it. */
  pidIdentity?: string;
  token: string;
  startedAt: string;
  /** POSIX process groups of the processes this call started; absent until the first one. */
  workerGroups?: number[];
  /** A process is being started and its group is not recorded yet. */
  starting?: boolean;
  /** Repository-relative paths this writer holds; absent for the whole work tree. */
  claim?: string[];
  /** Set by the release of a writer of a claim. */
  endedAt?: string;
}

/** Ownership of a work tree's writer slot; `release` is idempotent. */
export interface WriterLease {
  readonly token: string;
  /** The record of this lease. */
  readonly file: string;
  /**
   * Call synchronously before a worker starts, so a crash from here on leaves the slot taken.
   * @throws When that cannot be recorded: the worker must then not start.
   */
  workerStarting(): void;
  /** Call synchronously after that start, with the worker's process group if it started. */
  workerStarted(groupId?: number): void;
  /**
   * Paths other writers of this tree held during this lease's run. Call before the release.
   * @returns Repository-relative claims, for an annotation: a claim says who could have changed a path, not who did.
   * @throws `SESSION_BUSY` when a record cannot be read.
   */
  peerClaims(): string[];
  release(): Promise<void>;
}

/**
 * Reads a writer record.
 * @returns The record, or null when no record exists.
 * @throws `SESSION_BUSY` when a record exists but cannot be read or validated: it may belong
 * to a running writer, so it is never overwritten.
 */
function readWriter(file: string): WriterRecord | null {
  let raw: unknown;
  try {
    raw = JSON.parse(readBoundedFileSync(file, 4096));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw unreadable(file);
  }
  const r = raw as Partial<WriterRecord> | null;
  if (
    !r ||
    typeof r !== 'object' ||
    typeof r.token !== 'string' ||
    typeof r.startedAt !== 'string' ||
    !Number.isSafeInteger(r.pid) ||
    (r.pid as number) <= 0 ||
    (r.pidIdentity !== undefined && typeof r.pidIdentity !== 'string') ||
    (r.starting !== undefined && typeof r.starting !== 'boolean') ||
    (r.endedAt !== undefined && typeof r.endedAt !== 'string') ||
    (r.claim !== undefined && !(Array.isArray(r.claim) && r.claim.every(entry => typeof entry === 'string'))) ||
    (r.workerGroups !== undefined &&
      !(Array.isArray(r.workerGroups) && r.workerGroups.every(group => Number.isSafeInteger(group) && group > 0)))
  )
    throw unreadable(file);
  return r as WriterRecord;
}

function unreadable(file: string): ToolError {
  return new ToolError(
    'SESSION_BUSY',
    `The delegate writer record ${file} cannot be read. If no delegate call is changing files in this work tree, delete the file.`,
  );
}

/**
 * Whether a writer record shows a worker that has not ended yet after its server did (#186).
 * @param file - The record, as a lease names it.
 * @param token - The lease's token: a later writer's record says nothing about this one.
 * @param groupAlive - Tests a recorded process group; replaceable by tests.
 * @returns True also for an unreadable record, which may belong to a running writer.
 */
export function writerMayStillRun(file: string, token: string, groupAlive: (groupId: number) => boolean = isProcessGroupAlive): boolean {
  let record: WriterRecord | null;
  try {
    record = readWriter(file);
  } catch {
    return true;
  }
  if (!record || record.token !== token || record.endedAt) return false;
  return Boolean(record.starting) || Boolean(record.workerGroups?.some(groupAlive));
}

/** The records of the writers of claims. */
function readClaimWriters(dir: string): { file: string; record: WriterRecord }[] {
  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw err;
  }
  return names
    .filter(name => name.endsWith('.json'))
    .flatMap(name => {
      const file = path.join(dir, name);
      const record = readWriter(file);
      return record ? [{ file, record }] : [];
    });
}

/** What is known of the processes that writer records name. */
interface WriterLiveness {
  server(record: WriterRecord): boolean;
  /** The process groups of its workers that still live. Ask once the server is gone: until then it can add more. */
  groups(record: WriterRecord): number[];
}

function writerLiveness(answers: ProcessAnswers, groupAlive: (groupId: number) => boolean): WriterLiveness {
  return {
    server: record => recordedProcessAlive(record.pid, record.pidIdentity, answers),
    groups: record => record.workerGroups?.filter(group => answers(`group ${group}`, () => groupAlive(group))) ?? [],
  };
}

/** Whether a record's writer can no longer change anything, as far as this machine can tell. */
function writerGone(record: WriterRecord, alive: WriterLiveness): boolean {
  if (record.endedAt) return true;
  return !alive.server(record) && !alive.groups(record).length && !record.starting;
}

/** @throws `SESSION_BUSY` when a record's writer may still be changing files. */
function refuseBusy(record: WriterRecord, file: string, alive: WriterLiveness): void {
  if (alive.server(record)) {
    const where = record.claim ? `${record.claim.join(', ')} in this work tree` : 'files in this work tree';
    throw new ToolError(
      'SESSION_BUSY',
      `Another delegate call has been changing ${where} since ${record.startedAt}; wait for it to finish, cancel it, or use a scope that does not overlap.`,
    );
  }
  const living = alive.groups(record);
  if (living.length) {
    throw new ToolError(
      'SESSION_BUSY',
      `A worker of an ended CoAgent8 server may still be changing files in this work tree (process group ${living.join(', ')}). Wait for it to finish, normally within a minute. If it stays, stop it with: kill -KILL -- -${living[0]}`,
    );
  }
  if (record.starting) {
    throw new ToolError(
      'SESSION_BUSY',
      `A CoAgent8 server ended while it started a worker in this work tree, so a worker may still be changing files. If none runs, delete ${file}.`,
    );
  }
}

/** Removes the tombstones once no writer of a claim is left; a live one still needs them. */
function collectIfAllGone(writers: { file: string; record: WriterRecord }[], alive: WriterLiveness): void {
  if (!writers.every(writer => writerGone(writer.record, alive))) return;
  for (const writer of writers) fs.rmSync(writer.file, { force: true });
}

/**
 * Takes the whole work tree, or a path claim in it, for this call.
 * @param gitDir - Absolute Git directory of the work tree (`git rev-parse --absolute-git-dir`).
 * @param groupAlive - Tests a recorded process group; replaceable by tests.
 * @param claim - Repository-relative paths; empty takes the whole work tree.
 * @returns The lease, to release when the call has collected its evidence.
 * @throws `SESSION_BUSY` when a live server process holds an overlapping claim, or a worker of an
 * ended one still lives.
 */
export async function acquireWriterLease(
  gitDir: string,
  groupAlive: (groupId: number) => boolean = isProcessGroupAlive,
  claim: readonly string[] = [],
): Promise<WriterLease> {
  const wholeTreeFile = path.join(gitDir, WRITER_RECORD_FILE);
  const dir = path.join(gitDir, WRITERS_DIRECTORY);
  const token = crypto.randomUUID();
  const file = claim.length ? path.join(dir, `${token}.json`) : wholeTreeFile;
  /** Writers that had ended before this one started: they were never its peers. */
  const earlier = await updateRecord<WriterRecord | null, WriterRecord, Set<string>>({
    file,
    lock: wholeTreeFile,
    read: () => readWriter(wholeTreeFile),
    processes: (whole, answers) => {
      const alive = writerLiveness(answers, groupAlive);
      // A writer of the whole tree that may live refuses this call before any other record is read.
      if (whole && (alive.server(whole) || alive.groups(whole).length || whole.starting)) return;
      for (const { record } of readClaimWriters(dir)) writerGone(record, alive);
    },
    change: (whole, answers) => {
      const alive = writerLiveness(answers, groupAlive);
      if (whole) refuseBusy(whole, wholeTreeFile, alive);
      const writers = readClaimWriters(dir);
      const ended = new Set<string>();
      for (const writer of writers) {
        if (writerGone(writer.record, alive)) ended.add(writer.record.token);
        else if (!claim.length || claimsOverlap(claim, writer.record.claim ?? [])) refuseBusy(writer.record, writer.file, alive);
      }
      collectIfAllGone(writers, alive);
      // A writer of a claim takes over a dead whole-tree record by removing it; one of the tree overwrites it.
      if (whole && claim.length) fs.rmSync(wholeTreeFile, { force: true });
      const record: WriterRecord = {
        pid: process.pid,
        pidIdentity: ownProcessIdentity(),
        token,
        startedAt: new Date().toISOString(),
        ...(claim.length ? { claim: [...claim] } : {}),
      };
      return { write: record, result: ended };
    },
  });
  let released = false;
  let starting = 0;
  let workerGroups: number[] = [];
  // Written whole from this state, so a later write also carries what a failed one lost.
  // Synchronous and without the lock: only this holder writes a record whose process lives, and a
  // reader under the lock sees the old or the new file.
  const writeState = () => {
    const current = readWriter(file);
    if (current?.token !== token) throw new Error('This call no longer holds the writer record.');
    const record: WriterRecord = {
      pid: current.pid,
      pidIdentity: ownProcessIdentity(),
      token,
      startedAt: current.startedAt,
      workerGroups,
      ...(starting > 0 ? { starting: true } : {}),
      ...(claim.length ? { claim: [...claim] } : {}),
    };
    const temporary = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(temporary, JSON.stringify(record), { mode: 0o600 });
    fs.renameSync(temporary, file);
  };
  return {
    token,
    file,
    workerStarting() {
      if (released) throw new Error('This call released the writer record.');
      starting++;
      try {
        writeState();
      } catch (err) {
        starting--;
        throw err;
      }
    },
    workerStarted(groupId) {
      starting--;
      // Ended groups are dropped, so a call with many short commands keeps a small record.
      workerGroups = [...workerGroups.filter(groupAlive), ...(groupId ? [groupId] : [])];
      if (released) return;
      try {
        writeState();
      } catch (err) {
        // The worker runs, so the run goes on; the mark written before its start stays, and refuses takeover.
        process.stderr.write(`Warning: the writer record was not updated: ${(err as Error).message}\n`);
      }
    },
    peerClaims() {
      if (!claim.length) return [];
      return readClaimWriters(dir)
        .filter(({ record }) => record.token !== token && !earlier.has(record.token))
        .flatMap(({ record }) => record.claim ?? []);
    },
    async release() {
      if (released) return;
      released = true;
      await updateRecord<WriterRecord | null, WriterRecord, void>({
        file,
        lock: wholeTreeFile,
        // An unreadable record is left for the user: it may not be this call's.
        read: () => readWriter(file),
        processes: (_own, answers) => {
          if (!claim.length) return;
          let writers: ReturnType<typeof readClaimWriters>;
          try {
            writers = readClaimWriters(dir);
          } catch {
            // Reported once this writer's own end is stored, which another's damaged record must not prevent.
            return;
          }
          const alive = writerLiveness(answers, groupAlive);
          for (const { record } of writers) writerGone(record, alive);
        },
        change: (own, answers) => {
          const isOwn = own?.token === token;
          if (!claim.length) return { remove: isOwn, result: undefined };
          const stored = () => collectIfAllGone(readClaimWriters(dir), writerLiveness(answers, groupAlive));
          if (!isOwn) return { stored, result: undefined };
          const { starting: _starting, ...record } = own;
          return { write: { ...record, endedAt: new Date().toISOString() }, stored, result: undefined };
        },
      });
    },
  };
}
