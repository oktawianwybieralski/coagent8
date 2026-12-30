/**
 * `coagent8 wait`: blocks until a task finishes and prints its result (`DELEGATE-001c`).
 *
 * @remarks
 * A client that wakes its agent when a background command exits runs this command. The waiter
 * only reads: when it times out or is stopped, the worker goes on. The data can be moved into the database meanwhile, so
 * each look asks anew where the task is.
 *
 * @packageDocumentation
 */
import { errorCodeOf } from '../contracts/error.js';
import { getDataDir, readDataDirArgument } from '../paths.js';
import { redactDiagnostic } from '../security/redaction.js';
import { areTasksOnTheWay } from './migration/intent.js';
import { isInOldFolders, readLegacyTask } from './migration/legacy-task.js';
import { openState } from './state.js';
import type { DelegationTask } from './task-record.js';
import { finishedTaskText, isTaskFinished, readTask } from './tasks.js';

const USAGE = 'Usage: coagent8 wait <task_handle> [--data-dir <dir>] [--notes-dir <dir>] [--timeout-ms <ms>]';
const POLL_MS = 500;
/** A client's background task should end by itself: a day is the longest time a turn can be given. */
const DEFAULT_TIMEOUT_MS = 24 * 3600 * 1000;
/** How long reading can keep failing: enough for most short holds by another process, though not for a long export, and short for a person who waits. */
const REFUSED_MS = 10_000;

/** Reads the task where it is now. What keeps it from being read is thrown, unless an end note answers for the task. */
async function look(handle: string): Promise<DelegationTask | null> {
  const dataDir = getDataDir();
  let read: (() => unknown) | undefined;
  try {
    if (await isInOldFolders(dataDir)) read = () => readLegacyTask(dataDir, handle);
    else await openState({ readOnly: true });
  } catch (err) {
    read = () => {
      throw err;
    };
  }
  return readTask(handle, read);
}

/** The task; null when there is none; undefined while the move of the data hides whether there is one. */
async function find(handle: string): Promise<DelegationTask | null | undefined> {
  const task = await look(handle);
  if (task) return task;
  if (await areTasksOnTheWay(getDataDir())) return undefined;
  // The move can have ended, either way, since the first look.
  return look(handle);
}

/**
 * Runs the command.
 * @param args - Arguments after `wait`.
 * @param out - Receives the result or the usage.
 * @param err - Receives the usage after a wrong argument, and failures.
 * @param signal - Stops waiting; the worker is not affected.
 * @returns 0 when the worker completed or the usage was asked for; 1 when it failed, stopped at a provider's limit
 * (`rate_limited`, final like `failed`), was cancelled or the wait timed out; and 2 for a usage error.
 */
export async function runWaitCli(
  args: string[],
  out: NodeJS.WritableStream = process.stdout,
  err: NodeJS.WritableStream = process.stderr,
  signal?: AbortSignal,
): Promise<number> {
  // Answered before any argument is read: a value or a wrong argument next to it has no effect.
  if (args.some(arg => arg === '--help' || arg === '-h')) {
    out.write(`${USAGE}\n`);
    return 0;
  }
  let handle: string | undefined;
  let timeoutMs = DEFAULT_TIMEOUT_MS;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    const dataDir = readDataDirArgument(args, i);
    const isValueMissing = dataDir ? !dataDir.value : (arg === '--notes-dir' || arg === '--timeout-ms') && args[i + 1] === undefined;
    if (isValueMissing) {
      err.write(`${USAGE}\n`);
      return 2;
    }
    if (dataDir) {
      // The waiter reads the server's data directory, whatever environment the client's shell passes.
      process.env.coagent8_DIR = dataDir.value;
      i = dataDir.end;
    } else if (arg === '--notes-dir') {
      process.env.coagent8_END_NOTES_DIR = args[++i];
    } else if (arg === '--timeout-ms') {
      timeoutMs = Number(args[++i]);
      if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 0) {
        err.write(`${USAGE}\n`);
        return 2;
      }
    } else if (!handle && !arg.startsWith('-')) {
      handle = arg;
    } else {
      err.write(`${USAGE}\n`);
      return 2;
    }
  }
  if (!handle) {
    err.write(`${USAGE}\n`);
    return 2;
  }
  const deadline = Date.now() + timeoutMs;
  const isOver = () => signal?.aborted || Date.now() >= deadline;
  let refusedSince: number | undefined;
  try {
    for (;;) {
      let task: DelegationTask | null | undefined;
      try {
        task = await find(handle);
        refusedSince = undefined;
      } catch (error) {
        refusedSince ??= performance.now();
        const isLasting = errorCodeOf(error) === 'INPUT_LIMIT' || performance.now() - refusedSince >= REFUSED_MS;
        if (isLasting || isOver()) throw error;
      }
      if (task === null) {
        err.write(`No task ${handle} in this data directory.\n`);
        return 1;
      }
      if (task && isTaskFinished(task.state)) {
        const resume = task.state === 'rate_limited' ? `resume_after: ${task.resumeAfter ?? 'unknown'}\n` : '';
        out.write(`task_handle: ${task.taskHandle}\nsession_handle: ${task.sessionHandle}\nstate: ${task.state}\n${resume}\n`);
        out.write(`${finishedTaskText(task)}\n`);
        return task.state === 'completed' && !task.result?.isError ? 0 : 1;
      }
      if (isOver()) {
        const reason = task
          ? `Task ${handle} is still running; the worker goes on.`
          : `CoAgent8 is still moving its data into the new database, so task ${handle} cannot be read yet.`;
        err.write(`${reason} Wait again or read it with the session tool.\n`);
        return 1;
      }
      await new Promise<void>(resolve => {
        const done = () => {
          clearTimeout(timer);
          signal?.removeEventListener('abort', done);
          resolve();
        };
        const timer = setTimeout(done, POLL_MS);
        signal?.addEventListener('abort', done, { once: true });
      });
    }
  } catch (error) {
    err.write(`${redactDiagnostic((error as Error).message)}\n`);
    return error instanceof Error && /Invalid task handle/.test(error.message) ? 2 : 1;
  }
}
