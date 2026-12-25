/**
 * Changes of stored records, in one shape for a locked file and for a synchronous database
 * transaction (#380).
 *
 * @remarks
 * Whether a recorded process lives is asked before the lock: on Windows and macOS the answer can start a
 * program, and a transaction can neither wait for one nor hold others up meanwhile. An answer belongs to
 * the PID and identity it was asked for, so under the lock the record as it is now is compared with the
 * questions asked: when it names a process nobody asked about, nothing is written and the update starts over.
 *
 * @packageDocumentation
 */
import fs from 'node:fs';
import path from 'node:path';
import { ToolError } from '../contracts/error.js';
import { ROOT_LIMIT_BOUNDS, type BackendReadContext } from '../contracts/execution.js';
import { atomicWrite, withFileLock, type FileLockOptions } from '../storage/lock.js';
import { isRecordedProcessAlive, ownProcessIdentity } from './activity.js';

/**
 * Answers a yes-or-no question about a process.
 * @param question - Names the question with everything its answer depends on, such as PID and identity.
 * @param ask - Finds the answer out.
 */
export type ProcessAnswers = (question: string, ask: () => boolean) => boolean;

/** Finds every answer out at once, for code that holds no lock. */
export const askNow: ProcessAnswers = (_question, ask) => ask();

/** Whether the process a record names still runs, see {@link isRecordedProcessAlive}. */
export function recordedProcessAlive(
  pid: number | null | undefined,
  identity: string | null | undefined,
  answers: ProcessAnswers = askNow,
): boolean {
  if (!pid) return false;
  return answers(`process ${pid} ${identity ?? ''}`, () => isRecordedProcessAlive(pid, identity));
}

/** What a change does to the record, and what its caller learns. */
export type RecordChange<W, T> = {
  /** The record to store. */
  write?: W;
  /** Removes the record instead. */
  remove?: boolean;
  /** Runs once the effect is stored and before the lock is released, for what must follow it under that lock. */
  stored?: () => void;
} & (
  | { result: T }
  /** Thrown at the caller after the effect is stored; a change that throws stores nothing. */
  | { refusal: Error }
);

/** What bounds and cancels the wait for a record. */
export type RecordWait = number | AbortSignal | FileLockOptions | BackendReadContext;

/** Where one record is kept, for a change that nobody else's change can come between. */
export interface RecordPlace {
  /** Names the record in an error. */
  readonly name: string;
  /**
   * Keeps every other change of the record out, asks `decide` what to do and carries it out.
   * @param decide - Synchronous; when it throws or returns undefined, nothing is stored.
   * @returns What `decide` returned, once its effect is stored.
   */
  apply<C extends RecordChange<object, unknown>>(decide: () => C | undefined, options?: RecordWait): Promise<C | undefined>;
}

/**
 * The place of a record that is a JSON file of its own.
 * @param lock - The resource to lock, where several records share one.
 */
export function filePlace(file: string, lock = file): RecordPlace {
  return {
    name: path.basename(file),
    apply: (decide, options) =>
      withFileLock(
        lock,
        async () => {
          const decided = decide();
          if (decided?.write !== undefined) await atomicWrite(file, JSON.stringify(decided.write));
          else if (decided?.remove) fs.rmSync(file, { force: true });
          decided?.stored?.();
          return decided;
        },
        options,
      ),
  };
}

/** One change of one record: of a JSON file with its lock (see {@link filePlace}), or at another place. */
export type RecordUpdate<R, W extends object, T> = ({ file: string; lock?: string } | { place: RecordPlace }) & {
  /** Reads the record; runs before the lock for the questions, and again under it. */
  read: () => R;
  /** Asks everything about processes that `change` needs to know of this record. */
  processes?: (record: R, answers: ProcessAnswers) => void;
  /** Decides, synchronously and with these answers only; it runs once, on the record read under the lock. */
  change: (record: R, answers: ProcessAnswers) => RecordChange<W, T>;
  /** Bounds and cancels the wait for the lock. */
  options?: RecordWait;
};

/**
 * How often one update may try. A lost round means that someone else's change came in between, and the
 * most processes that can join one record at once are those of a root with all its places taken.
 */
const MAX_ROUNDS = ROOT_LIMIT_BOUNDS.maxConcurrent;

/** The record names a process that was not asked about before the lock. */
class UnansweredQuestion extends Error {
  constructor(question: string) {
    super(`Not asked before the lock: ${question}`);
    this.name = 'UnansweredQuestion';
  }
}

/** Asks what the record as it is now raises, and returns the memory of those answers. */
function askBeforeLock<R, W extends object, T>(update: RecordUpdate<R, W, T>): ProcessAnswers {
  const known = new Map<string, boolean>();
  const ask: ProcessAnswers = (question, find) => {
    const answer = known.get(question) ?? find();
    known.set(question, answer);
    return answer;
  };
  // Also reads this process's identity, which a change may store: only its first read starts a program.
  recordedProcessAlive(process.pid, ownProcessIdentity(), ask);
  try {
    update.processes?.(update.read(), ask);
  } catch {
    // Without the lock a read can meet another process's write; the read under the lock decides.
  }
  return question => {
    const answer = known.get(question);
    if (answer === undefined) throw new UnansweredQuestion(question);
    return answer;
  };
}

/**
 * Changes one record: asks about its processes, locks it, compares, and writes or starts over.
 * @returns The change's result, once its effect is stored.
 * @throws What `change` or `read` throws, with nothing written; the change's `refusal`, after its effect
 * is stored; the lock's errors; and `SESSION_BUSY`, with nothing changed, when the record named new processes
 * in every round: asking under the lock would hold up the others, and a guess could be wrong about a live one.
 */
export async function updateRecord<R, W extends object, T>(update: RecordUpdate<R, W, T>): Promise<T> {
  const { read, processes, change, options } = update;
  const place = 'place' in update ? update.place : filePlace(update.file, update.lock);
  for (let round = 0; round < MAX_ROUNDS; round++) {
    const answers = askBeforeLock(update);
    const done = await place.apply(() => {
      const record = read();
      try {
        processes?.(record, answers);
      } catch (err) {
        if (err instanceof UnansweredQuestion) return undefined;
        throw err;
      }
      return change(record, answers);
    }, options);
    if (!done) continue;
    if ('refusal' in done) throw done.refusal;
    return done.result;
  }
  throw new ToolError('SESSION_BUSY', `The record ${place.name} kept changing while it was updated, so nothing was changed; try again.`);
}
