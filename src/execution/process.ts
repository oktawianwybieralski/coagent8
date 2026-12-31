/**
 * Cross-platform subprocess supervisor with layered, identity-safe termination.
 *
 * @remarks
 * ## Termination layers
 * 1. **Protocol interrupt**: a run with a {@link StdinSession} keeps stdin open as the
 *    CLI's protocol channel. Cancellation, deadlines and server shutdown ask the CLI to
 *    end its turn over that protocol; the session closes stdin on the terminal event and
 *    the CLI exits by itself, cleaning up its own children.
 * 2. **Forced stop of the owned root**: when the CLI has not exited within the grace
 *    period, {@link terminateProcessTree} stops it. Windows uses `proc.kill()`, which
 *    calls `TerminateProcess` on the handle Node holds since spawn. POSIX signals the
 *    detached process group with `SIGTERM`, then `SIGKILL`. A guard inside that group does
 *    the same when this server dies without a teardown (`runtime/server-death-guard.ts`).
 * 3. **No tree guessing**: no process is ever selected by PID or parent PID. There is no
 *    snapshot, polling or name list. On Windows, a run started through the job helper
 *    owns its whole tree: closing the stop pipe ends the helper's job and the helper reports
 *    when the job is empty; `proc.kill()` remains the fallback, and a result then says
 *    that the end of the tree is unconfirmed (`treeEnded`). Without the helper,
 *    libuv places every non-detached child in a `KILL_ON_JOB_CLOSE` job, so a chain of
 *    Node processes dies with its root, while descendants created by native backends can
 *    outlive a cancelled turn.
 *
 * ## Bounds
 * UTF-8 decoding is split-safe (`StringDecoder`), stdout/stderr are capped
 * (`maxBufferBytes`, 512 KiB), single event-stream lines are capped (`maxLineBytes`,
 * 512 KiB default, {@link MAX_EVENT_LINE_BYTES} 16 MiB default for backend turns, or `null`
 * to disable the configured byte bound while keeping Node.js's maximum string length guard),
 * and the prompt is capped (`maxInputBytes`, 4 MiB).
 * After the root exits, a descendant that still holds stdout/stderr cannot delay the
 * result beyond {@link PIPE_DRAIN_MS}.
 *
 * @packageDocumentation
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import { spawn, ChildProcess, type SpawnOptions } from 'node:child_process';
import { performance } from 'node:perf_hooks';
import type { Duplex } from 'node:stream';
import { StringDecoder } from 'node:string_decoder';
import { setTimeout as delay } from 'node:timers/promises';
import { resolveCliCommand } from './cli-resolver.js';
import { jobHelperPath, jobHelperProblem, jobTreeEnded, parseJobStatus } from './job-helper.js';
import { createLineDecoder, truncateToByteLength } from './runtime/stream.js';
import { GUARD_DESCRIPTOR, PROGRAM_STDERR_DESCRIPTOR, guardedCommand, guardedStartFailure } from './runtime/server-death-guard.js';
import {
  DEFAULT_EXECUTION_TIMEOUT_MS,
  DEFAULT_MAX_EVENT_LINE_MIB,
  DEFAULT_TEARDOWN_GRACE_MS,
  type ExecutionError,
  type TerminalStatus,
} from '../contracts/index.js';
import { ToolError, errorCodeOf, terminalStatusOf } from '../contracts/index.js';
import { redactDiagnostic } from '../security/redaction.js';

/** Default buffer ceiling per output channel (stdout/stderr) in bytes (512 KiB). */
const MAX_BUFFER_BYTES = 512 * 1024;
/**
 * Default upper bound for a single line of a backend turn's event stream (16 MiB).
 * Accommodates large tool-result records (#331) and the longest accepted character prompt
 * (1,048,576 characters) when JSON-escaped (#57), while capping one record's memory.
 * Configurable via `limits.maxEventLineMiB` (#341).
 */
export const MAX_EVENT_LINE_BYTES = DEFAULT_MAX_EVENT_LINE_MIB * 1024 * 1024;
/**
 * Remediation hint appended to `BUFFER_LIMIT` errors when a backend turn's event-stream
 * line exceeds the configured `limits.maxEventLineMiB` bound (`#341`).
 */
export const EVENT_LINE_LIMIT_HINT = 'Raise or turn off limits.maxEventLineMiB in the CoAgent8 configuration.';
/** Default execution deadline in milliseconds (15 minutes / 900,000 ms). */
export const DEFAULT_TIMEOUT_MS = DEFAULT_EXECUTION_TIMEOUT_MS;
/** Maximum allowable standard input payload size in bytes (4 MiB). */
const MAX_PROMPT_BYTES = 4 * 1024 * 1024;
/**
 * Codes of a write to stdin that say only that the program closed its input; its exit code decides then. On macOS such
 * a write can report ECONNRESET, to which libuv translates EPROTOTYPE (#386), or ENOTCONN (#558).
 */
const STDIN_CLOSED_CODES: ReadonlySet<string> = new Set(['EPIPE', 'ERR_STREAM_DESTROYED', 'ECONNRESET', 'ENOTCONN']);
/** Default time a protocol CLI has to exit after an interrupt before it is stopped (layer 2). */
export const INTERRUPT_GRACE_MS = DEFAULT_TEARDOWN_GRACE_MS;
/** Default POSIX time between `SIGTERM` and `SIGKILL` for an owned process group. */
export const SIGNAL_GRACE_MS = 250;
/** Upper bound for a released guard to leave its process group; after it the signals of the teardown reach the guard too. */
const GUARD_RELEASE_MS = 250;
/** Interval of the checks whether an owned process group has ended. */
const GROUP_CHECK_MS = 10;
/** Time stdout/stderr may stay open after the root exits before the runner stops reading. */
export const PIPE_DRAIN_MS = 2000;
/** Upper bound for observing the owned root's exit after a forced stop on Windows. */
const WINDOWS_EXIT_WAIT_MS = 2000;
/**
 * Time the job helper has to report after a stop request before it is terminated; longer
 * than the helper's own bound for an ended job to empty (`JOB_EMPTY_WAIT_MS`, 3 s).
 */
const JOB_STOP_WAIT_MS = 4000;
/** Upper bound for observing the helper's exit after a stop request. */
const JOB_EXIT_WAIT_MS = 5000;
/** Descriptor of the job helper's status pipe. */
const JOB_STATUS_DESCRIPTOR = 3;
/** Descriptor of the job helper's stop pipe. */
const JOB_STOP_DESCRIPTOR = 4;
/** Upper bound of the helper's status line; anything longer is not a status. */
const MAX_JOB_STATUS_BYTES = 256;
/** Set of currently live ChildProcess instances managed by the supervisor. */
export const activeProcesses = new Set<ChildProcess>();
const activeRuns = new Map<ChildProcess, { cancel: () => void; done: Promise<RunCommandResult> }>();
const teardowns = new WeakMap<ChildProcess, Promise<void>>();

let shuttingDown = false;
function callbackErrorCode(err: unknown): ExecutionError['code'] {
  return errorCodeOf(err, 'PROTOCOL_ERROR');
}

/** Set while a writer runs: every launch inside it must get a helper from this lookup. */
const requiredJobHelper = new AsyncLocalStorage<{
  locate: () => string | undefined;
  onTreeUnconfirmed: () => void;
  launchRefused?: boolean;
}>();

/**
 * Runs a task whose every process must be contained by the job helper. A launch that finds no
 * helper fails with `SANDBOX_UNAVAILABLE` instead of starting the process uncontained.
 * @param run - The task.
 * @param onTreeUnconfirmed - Called when a run of the task ended without the helper confirming
 * the end of its process tree; a writer must then keep its slot.
 * @param locate - The helper lookup, which every launch repeats.
 * @returns The task's result.
 */
export function withRequiredJobHelper<T>(
  run: () => Promise<T>,
  onTreeUnconfirmed: () => void = () => {},
  locate: () => string | undefined = jobHelperPath,
): Promise<T> {
  return requiredJobHelper.run({ locate, onTreeUnconfirmed }, run);
}

/**
 * Fails a caller that needs the helper when a launch of its was refused, also if the helper is back,
 * or when it can no longer locate it: a helper ended and removed under a running program refuses no
 * launch. Such processes answer like a CLI that says nothing; this tells the two apart.
 * @throws `SANDBOX_UNAVAILABLE`.
 */
export function assertRequiredJobHelper(): void {
  const required = requiredJobHelper.getStore();
  if (required && (required.launchRefused || !required.locate())) {
    // Its programs may all have started, and the helper may be back.
    const problem = jobHelperProblem('was missing or changed during this read');
    throw new ToolError('SANDBOX_UNAVAILABLE', `The backend read was discarded. ${problem}`);
  }
}

/**
 * Runs a backend read and fails it as {@link assertRequiredJobHelper} does. The read has its own
 * record of refused launches, so a refusal in it does not fail a later read of the same turn.
 * @param read - The read.
 * @returns What the read returned.
 * @throws `SANDBOX_UNAVAILABLE`.
 */
export function readWithRequiredJobHelper<T>(read: () => Promise<T>): Promise<T> {
  const required = requiredJobHelper.getStore();
  if (!required) return read();
  return requiredJobHelper.run({ ...required, launchRefused: false }, async () => {
    const value = await read();
    assertRequiredJobHelper();
    return value;
  });
}

/** Whether the caller already runs inside a required job helper, whose observer must stay in place. */
export function insideRequiredJobHelper(): boolean {
  return requiredJobHelper.getStore() !== undefined;
}

/** The observer that hears about a process tree the helper could not confirm ended, if any. */
export function requiredJobHelperObserver(): (() => void) | undefined {
  return requiredJobHelper.getStore()?.onTreeUnconfirmed;
}

/** Told synchronously around the start of each process. */
export interface WorkerStartObserver {
  workerStarting(): void;
  workerStarted(groupId?: number): void;
}

const workerStartObserver = new AsyncLocalStorage<WorkerStartObserver>();

/**
 * Runs `run` and reports the POSIX process group of each process it starts.
 * @remarks Windows has no such groups: the job helper ends a tree with its server.
 */
export function withWorkerGroups<T>(run: () => Promise<T>, observer: WorkerStartObserver): Promise<T> {
  return workerStartObserver.run(observer, run);
}

/**
 * Starts a program this server owns; {@link terminateProcessTree} ends it.
 * @param command - Absolute path of the program.
 * @param args - Its arguments.
 * @param cwd - Its directory.
 * @param env - Its environment.
 * @param helper - The Windows job helper to start it through.
 * @returns The process, whose three standard streams are pipes.
 * @throws When no descriptors are left for its streams.
 */
export function launch(command: string, args: string[], cwd: string, env: NodeJS.ProcessEnv, helper?: string): ChildProcess {
  return process.platform !== 'win32' ? launchPosix(command, args, cwd, env) : launchWindows(command, args, cwd, env, helper);
}

/**
 * Spawns a process that has its streams.
 * @param program - The program to name in the error; `command` can be a wrapper that starts it.
 * @remarks
 * Without free descriptors (EMFILE, ENFILE) Node returns a child without `stdio` and `pid` and
 * emits its `error` later, which ends this server when nobody listens
 * (Node 24.19.0, `lib/internal/child_process.js`).
 */
function spawnWithStreams(program: string, command: string, args: string[], options: SpawnOptions): ChildProcess {
  const proc = spawn(command, args, options);
  if (!proc.stdio) {
    // The throw below reports it.
    proc.on('error', () => {});
    throw new Error(`The CLI could not be started: too many open files (EMFILE or ENFILE) to start ${program}.`);
  }
  return proc;
}

function launchPosix(command: string, args: string[], cwd: string, env: NodeJS.ProcessEnv): ChildProcess {
  const guarded = guardedCommand(command, args, env);
  if (!guarded) return spawnWithStreams(command, command, args, { cwd, env, stdio: 'pipe', shell: false, detached: true });
  const proc = spawnWithStreams(command, guarded.command, guarded.args, {
    cwd,
    env,
    stdio: ['pipe', 'pipe', 'ignore', 'pipe', 'pipe'],
    shell: false,
    detached: true,
  });
  proc.stderr = proc.stdio[PROGRAM_STDERR_DESCRIPTOR] as Duplex;
  // A guard that ended with its group makes the release fail, which is then no error.
  proc.stdio[GUARD_DESCRIPTOR]?.on('error', () => {});
  return proc;
}

/** Ends the guard's duty after a normal end and waits, bounded, until it has let go of its pipe. */
function releaseGuard(proc: ChildProcess): Promise<void> {
  const pipe = proc.stdio?.[GUARD_DESCRIPTOR] as Duplex | null | undefined;
  if (!pipe || pipe.destroyed) return Promise.resolve();
  return new Promise(resolve => {
    const timer = setTimeout(() => pipe.destroy(), GUARD_RELEASE_MS);
    pipe.once('close', () => {
      clearTimeout(timer);
      resolve();
    });
    pipe.resume();
    pipe.end('\n');
  });
}

function launchWindows(command: string, args: string[], cwd: string, env: NodeJS.ProcessEnv, helper: string | undefined) {
  return helper
    ? spawnWithStreams(command, helper, [command, ...args], {
        cwd,
        env,
        stdio: ['pipe', 'pipe', 'pipe', 'pipe', 'pipe'],
        shell: false,
        windowsHide: true,
      })
    : spawnWithStreams(command, command, args, { cwd, env, stdio: 'pipe', shell: false, windowsHide: true });
}

/** A pipe of a run started through the job helper; `undefined` for any other run. */
function jobPipe(proc: ChildProcess, descriptor: number): Duplex | undefined {
  return proc.stdio[descriptor] as Duplex | undefined;
}

function hasExited(proc: ChildProcess): boolean {
  return proc.exitCode !== null || proc.signalCode !== null;
}

/**
 * Signals the owned POSIX process group, whose ID is the detached root's PID; signal 0 only asks.
 * @returns Whether the group may still have members. `ESRCH` means every member has
 * exited, the usual outcome after a normal exit; any other failure is reported unless `quiet`.
 * @remarks No fallback to the root alone: a group without members has no root either.
 */
function signalOwnedGroup(groupId: number, signal: NodeJS.Signals | 0, quiet = signal === 0): boolean {
  try {
    process.kill(-groupId, signal);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ESRCH') return false;
    if (quiet) return true;
    process.stderr.write(`Warning: could not send ${signal} to owned process group ${groupId}: ${code ?? (err as Error).message}\n`);
    return true;
  }
}

/**
 * Stops a process this supervisor spawned (layer 2) without selecting anything by PID.
 *
 * - On Windows: closing the stop pipe ends the job of the helper; without the helper `proc.kill()`
 *   terminates the owned root through its handle. Then waits (bounded) for its exit. Node
 *   descendants in the root's libuv job exit with it.
 * - On POSIX: Signals the detached process group (`-proc.pid`) with `SIGTERM`, waits
 *   for the grace period, and escalates to `SIGKILL`. A group that has ended ends the
 *   teardown, without the rest of the grace period.
 *
 * Repeated calls for the same process share one teardown.
 *
 * @param proc - ChildProcess spawned by this process (detached on POSIX).
 * @param graceMs - Grace period in milliseconds between SIGTERM and SIGKILL on POSIX (default: 250ms).
 * @returns Promise that resolves once termination completes.
 */
export function terminateProcessTree(proc: ChildProcess, graceMs = SIGNAL_GRACE_MS): Promise<void> {
  const prior = teardowns.get(proc);
  if (prior) return prior;
  const task = (async () => {
    if (!proc.pid) return;
    if (process.platform === 'win32') {
      if (hasExited(proc)) return;
      const exited = new Promise<void>(resolve => {
        let timer: NodeJS.Timeout | undefined;
        const onExit = () => {
          if (timer) clearTimeout(timer);
          resolve();
        };
        timer = setTimeout(
          () => {
            proc.removeListener('exit', onExit);
            resolve();
          },
          jobPipe(proc, JOB_STOP_DESCRIPTOR) ? JOB_EXIT_WAIT_MS : WINDOWS_EXIT_WAIT_MS,
        );
        proc.once('exit', onExit);
      });
      const stopPipe = jobPipe(proc, JOB_STOP_DESCRIPTOR);
      if (stopPipe) {
        const fallback = setTimeout(() => proc.kill(), JOB_STOP_WAIT_MS);
        proc.once('exit', () => clearTimeout(fallback));
        stopPipe.destroy();
      } else {
        proc.kill();
      }
      await exited;
    } else {
      const exited = hasExited(proc);
      if (exited) await releaseGuard(proc);
      // The ended guard stays a member until the system reaps it. macOS answers EPERM for a group of
      // only such members (XNU `killpg1`), so a refusal counts only if it lasts until SIGKILL.
      if (!signalOwnedGroup(proc.pid, 'SIGTERM', exited)) return;
      const deadline = performance.now() + graceMs;
      for (let left = graceMs; left > 0; left = deadline - performance.now()) {
        await delay(Math.min(left, GROUP_CHECK_MS));
        if (!hasExited(proc)) continue;
        await releaseGuard(proc);
        if (!signalOwnedGroup(proc.pid, 0)) return;
      }
      signalOwnedGroup(proc.pid, 'SIGKILL');
    }
  })();
  teardowns.set(proc, task);
  return task;
}

/**
 * Cancels all running commands (interrupting protocol sessions first) and stops every
 * remaining owned process.
 */
export async function terminateAllProcesses(): Promise<void> {
  const runs = [...activeRuns.values()],
    processes = [...activeProcesses];
  for (const run of runs) run.cancel();
  await Promise.allSettled(runs.map(run => run.done));
  await Promise.allSettled(processes.map(proc => terminateProcessTree(proc)));
}

/**
 * Server lifecycle shutdown: permanently stops subprocess admission and terminates all active processes.
 */
export async function shutdownProcessRunner(): Promise<void> {
  shuttingDown = true;
  await terminateAllProcesses();
}

/** Write side of a CLI's stdin protocol channel. */
export interface StdinChannel {
  /** Sends one JSON record followed by a newline; returns false, sending nothing, once stdin is closed. */
  send(record: unknown): boolean;
  /** Closes stdin. Protocol CLIs exit after their terminal event once stdin is closed. */
  close(): void;
}

/**
 * Stdin protocol of a CLI that supports a graceful interrupt (termination layer 1).
 *
 * @remarks
 * The session parses the CLI's output itself (through `onStdoutLine`) and must close the
 * channel when the CLI reports its terminal event, including after an interrupt.
 */
export interface StdinSession {
  /** Starts the protocol once the process is spawned; `input` is the size-checked prompt. */
  start(channel: StdinChannel, input: string): void;
  /** Asks the CLI to end its current turn. Called at most once per run. */
  interrupt(channel: StdinChannel): void;
  /** Whether the CLI may start or go on with a turn although stdin is closed; a stop then waits for nothing. */
  hasPendingTurn?(): boolean;
}

/**
 * Options configuring subprocess execution in runCommand.
 */
export interface RunCommandOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  /** Prompt payload. Written to stdin and closed, or handed to `session.start`. */
  stdinInput?: string | null;
  /** Keeps stdin open as a protocol channel that supports graceful interrupts. */
  session?: StdinSession | null;
  /** Milliseconds a session CLI has to exit after an interrupt (default {@link INTERRUPT_GRACE_MS}). */
  interruptGraceMs?: number;
  /** POSIX milliseconds between `SIGTERM` and `SIGKILL` for the process group (default {@link SIGNAL_GRACE_MS}). */
  signalGraceMs?: number;
  abortSignal?: AbortSignal | null;
  timeoutMs?: number | null;
  maxBufferBytes?: number;
  /** Maximum UTF-8 bytes per line for `onStdoutLine`/`onStderrLine`; `null` disables the configured byte bound (Node.js string ceiling still applies). */
  maxLineBytes?: number | null;
  /** Optional remediation hint appended when a line exceeds a configured `maxLineBytes` bound. */
  lineLimitHint?: string;
  /** Injectable maximum JavaScript string length for line decoding; defaults to `buffer.constants.MAX_STRING_LENGTH`. */
  maxLineStringLength?: number;
  maxInputBytes?: number;
  onStdoutLine?: ((line: string) => void) | null;
  /** Optional raw binary chunk callback for stdout; skips UTF-8 accumulation while enforcing `maxBufferBytes`. */
  onStdoutChunk?: ((chunk: Buffer) => void) | null;
  onStderrLine?: ((line: string) => void) | null;
  onProgress?: ((info: { message?: string; percent?: number }) => void) | null;
}

/**
 * Terminal execution result returned by runCommand.
 */
export interface RunCommandResult {
  stdout: string;
  stderr: string;
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  status: TerminalStatus;
  error?: ExecutionError;
  isTruncated: boolean;
  /**
   * Set for a run through the Windows job helper: whether the helper confirmed that every
   * process of the run has ended. A writer must not be released on `false`.
   */
  treeEnded?: boolean;
  /** The command was certainly never started. */
  notLaunched?: true;
}

function failure(code: ExecutionError['code'], message: string): RunCommandResult {
  return {
    stdout: '',
    stderr: '',
    exitCode: null,
    signal: null,
    status: terminalStatusOf(code),
    error: { code, message: redactDiagnostic(message), retryable: code === 'TIMEOUT' },
    isTruncated: false,
  };
}

/** A run ended before its command was started. */
function refusal(code: ExecutionError['code'], message: string): RunCommandResult {
  return { ...failure(code, message), notLaunched: true };
}

/**
 * Code and message of a stop requested through the abort signal: an execution budget aborts
 * with its `TIMEOUT` error as the reason, which stays a timeout; any other reason is a
 * cancellation.
 */
export function abortOutcome(signal: AbortSignal | null | undefined, cancelled: string): [ExecutionError['code'], string] {
  const reason: unknown = signal?.aborted ? signal.reason : undefined;
  return errorCodeOf(reason, 'ABORTED') === 'TIMEOUT' ? ['TIMEOUT', (reason as Error).message] : ['ABORTED', cancelled];
}

/**
 * Executes a CLI executable or shim with robust streaming line decoders, buffer bounding,
 * deadline enforcement, and layered termination.
 *
 * @param command - Command binary or shim name to resolve and execute.
 * @param args - CLI arguments array.
 * @param options - Execution constraints, standard input or protocol session, signal, and line callbacks.
 * @returns Resolves with terminal stdout, stderr, exit code, and error envelopes.
 * @remarks
 * Without a session, stdin receives `stdinInput` and is closed, and a stop forces
 * termination immediately. With a session, a stop first calls `session.interrupt` and
 * keeps delivering output so the session can observe the terminal event; the root is
 * stopped only when it has not exited within `interruptGraceMs`, or at once when stdin is
 * closed and the session reports a pending turn.
 */
export function runCommand(command: string, args: string[], options: RunCommandOptions = {}): Promise<RunCommandResult> {
  if (shuttingDown) return Promise.resolve(refusal('ABORTED', 'Server shutdown has stopped subprocess admission.'));
  if (options.abortSignal?.aborted)
    return Promise.resolve(refusal(...abortOutcome(options.abortSignal, 'Operation cancelled before launch.')));
  const timeout = options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    limit = options.maxBufferBytes ?? MAX_BUFFER_BYTES;
  const grace = options.interruptGraceMs ?? INTERRUPT_GRACE_MS;
  const signalGrace = options.signalGraceMs ?? SIGNAL_GRACE_MS;
  if (!Number.isFinite(timeout) || timeout <= 0 || !Number.isSafeInteger(limit) || limit < 1)
    return Promise.resolve(refusal('INPUT_LIMIT', 'Invalid deadline or buffer budget.'));
  if (!Number.isSafeInteger(grace) || grace < 0 || !Number.isSafeInteger(signalGrace) || signalGrace < 0)
    return Promise.resolve(refusal('INPUT_LIMIT', 'Invalid grace period.'));
  if (
    options.maxLineBytes !== undefined &&
    options.maxLineBytes !== null &&
    (!Number.isSafeInteger(options.maxLineBytes) || options.maxLineBytes < 1)
  )
    return Promise.resolve(refusal('INPUT_LIMIT', 'Invalid line buffer budget.'));
  if (options.maxLineStringLength !== undefined && (!Number.isSafeInteger(options.maxLineStringLength) || options.maxLineStringLength < 1))
    return Promise.resolve(refusal('INPUT_LIMIT', 'Invalid line string length budget.'));
  if (Buffer.byteLength(options.stdinInput || '') > (options.maxInputBytes ?? MAX_PROMPT_BYTES))
    return Promise.resolve(refusal('INPUT_LIMIT', 'Prompt exceeds the UTF-8 byte limit.'));
  const requiredHelper = requiredJobHelper.getStore();
  const helper = requiredHelper ? requiredHelper.locate() : jobHelperPath();
  if (requiredHelper && !helper) {
    requiredHelper.launchRefused = true;
    return Promise.resolve(refusal('SANDBOX_UNAVAILABLE', `The program was not started. ${jobHelperProblem()}`));
  }
  const startObserver = process.platform === 'win32' ? undefined : workerStartObserver.getStore();
  try {
    startObserver?.workerStarting();
  } catch (err) {
    return Promise.resolve(refusal('PROCESS_ERROR', `The worker was not started: ${(err as Error).message}`));
  }
  let child: ChildProcess;
  let program: string;
  try {
    const resolved = resolveCliCommand(command, { env: options.env, cwd: options.cwd });
    program = resolved.command;
    child = launch(resolved.command, [...resolved.argsPrefix, ...args], options.cwd || process.cwd(), options.env || process.env, helper);
    startObserver?.workerStarted(child.pid);
  } catch (err) {
    startObserver?.workerStarted();
    const error = err as Error & { code?: string };
    return Promise.resolve(
      refusal(
        error.code === 'CLI_NOT_FOUND' ? 'CLI_NOT_FOUND' : error.code === 'CLI_UNSUPPORTED' ? 'CLI_UNSUPPORTED' : 'PROCESS_ERROR',
        error.message,
      ),
    );
  }
  activeProcesses.add(child);
  const session = options.session ?? null;
  let cancel = () => {};
  const done = new Promise<RunCommandResult>(resolve => {
    let stopped: RunCommandResult | undefined;
    let forced = false,
      started = false,
      stdinClosed = false;
    let stdout = '',
      stderr = '',
      stdoutBytes = 0,
      truncated = false,
      outTruncated = false,
      errTruncated = false;
    const outDecoder = new StringDecoder('utf8'),
      errDecoder = new StringDecoder('utf8');
    const lineDecoderOptions =
      options.lineLimitHint !== undefined || options.maxLineStringLength !== undefined
        ? {
            ...(options.lineLimitHint !== undefined ? { limitHint: options.lineLimitHint } : {}),
            ...(options.maxLineStringLength !== undefined ? { maxStringLength: options.maxLineStringLength } : {}),
          }
        : undefined;
    let outLines = options.onStdoutLine ? createLineDecoder(options.onStdoutLine, options.maxLineBytes, lineDecoderOptions) : null;
    let errLines = options.onStderrLine ? createLineDecoder(options.onStderrLine, options.maxLineBytes, lineDecoderOptions) : null;
    let timer: NodeJS.Timeout;
    let graceTimer: NodeJS.Timeout | undefined, drainTimer: NodeJS.Timeout | undefined;
    const channel: StdinChannel = {
      send(record) {
        if (stdinClosed || !child.stdin?.writable) return false;
        child.stdin.write(JSON.stringify(record) + '\n', 'utf8');
        return true;
      },
      close() {
        if (stdinClosed) return;
        stdinClosed = true;
        child.stdin?.end();
      },
    };
    const forceStop = () => {
      if (forced) return;
      forced = true;
      if (graceTimer) clearTimeout(graceTimer);
      void terminateProcessTree(child, signalGrace).finally(() => {
        child.stdin?.destroy();
        child.stdout?.destroy();
        child.stderr?.destroy();
      });
    };
    const stop = (code: ExecutionError['code'], message: string, notLaunched = false) => {
      if (stopped) return;
      stopped = notLaunched ? refusal(code, message) : failure(code, message);
      if (!session || !started || hasExited(child)) {
        forceStop();
        return;
      }
      graceTimer = setTimeout(forceStop, grace);
      // A session that already closed stdin is ending its CLI, which only needs the grace period, unless
      // it still has a turn to run: no interrupt reaches that one.
      if (stdinClosed) {
        if (session.hasPendingTurn?.()) forceStop();
        return;
      }
      try {
        session.interrupt(channel);
      } catch {
        forceStop();
      }
    };
    cancel = () => stop(...abortOutcome(options.abortSignal, 'Operation cancelled.'));
    // The error names the file Node started, which can be the shell of the guard. Without a PID the
    // spawn itself failed, so nothing started.
    child.on('error', (err: NodeJS.ErrnoException) =>
      stop(
        err.code === 'ENOENT' ? 'CLI_NOT_FOUND' : 'PROCESS_ERROR',
        err.message.replace(child.spawnfile, program),
        child.pid === undefined,
      ),
    );
    child.stdin?.on('error', (err: NodeJS.ErrnoException) => {
      if (!STDIN_CLOSED_CODES.has(err.code ?? '')) {
        stop('PROCESS_ERROR', err.code ? `CLI stdin failed (${err.code}).` : 'CLI stdin failed.');
      }
    });
    function collect(chunk: Buffer, channelName: 'stdout' | 'stderr') {
      // A session keeps reading after a stop so it can observe the interrupted turn end.
      if (forced || (stopped && !session)) return;
      if (channelName === 'stdout' && options.onStdoutChunk) {
        stdoutBytes += chunk.byteLength;
        if (stdoutBytes > limit) {
          truncated = true;
          stop('BUFFER_LIMIT', `Process stdout exceeded ${limit} bytes.`);
          return;
        }
        try {
          options.onStdoutChunk(chunk);
        } catch (err) {
          stop(callbackErrorCode(err), (err as Error).message);
        }
        return;
      }
      const isStdout = channelName === 'stdout';
      const channelTruncated = isStdout ? outTruncated : errTruncated;
      if (!channelTruncated) {
        const decoder = isStdout ? outDecoder : errDecoder;
        const current = isStdout ? stdout : stderr;
        const text = decoder.write(chunk);
        if (Buffer.byteLength(current) + Buffer.byteLength(text) > limit) {
          if (isStdout) {
            stdout = truncateToByteLength(current + text, limit);
            outTruncated = true;
          } else {
            stderr = truncateToByteLength(current + text, limit);
            errTruncated = true;
          }
          truncated = true;
        } else {
          if (isStdout) stdout = current + text;
          else stderr = current + text;
        }
      }
      try {
        if (isStdout) outLines?.push(chunk);
        else errLines?.push(chunk);
      } catch (err) {
        if (isStdout) outLines = null;
        else errLines = null;
        stop(callbackErrorCode(err), (err as Error).message);
      }
    }
    const status = process.platform === 'win32' ? jobPipe(child, JOB_STATUS_DESCRIPTOR) : undefined;
    let statusText = '';
    if (status) {
      jobPipe(child, JOB_STOP_DESCRIPTOR)?.on('error', () => {});
      status.on('error', () => {});
      status.on('data', (chunk: Buffer) => {
        if (statusText.length >= MAX_JOB_STATUS_BYTES) return;
        statusText += chunk.toString('latin1');
        const failed = parseJobStatus(statusText);
        // A failed start: the CLI never ran.
        if (failed) stop(failed.code, failed.message, true);
      });
    }
    child.stdout?.on('data', (chunk: Buffer) => collect(chunk, 'stdout'));
    child.stderr?.on('data', (chunk: Buffer) => collect(chunk, 'stderr'));
    // A descendant may keep inherited pipes open after the root exits. Signal the owned
    // POSIX group and stop waiting for the pipes after a bounded drain period.
    child.once('exit', () => {
      if (graceTimer) clearTimeout(graceTimer);
      void terminateProcessTree(child, signalGrace);
      drainTimer = setTimeout(() => {
        child.stdout?.destroy();
        child.stderr?.destroy();
      }, PIPE_DRAIN_MS);
    });
    child.on('close', async (exitCode, signal) => {
      clearTimeout(timer);
      if (graceTimer) clearTimeout(graceTimer);
      if (drainTimer) clearTimeout(drainTimer);
      options.abortSignal?.removeEventListener('abort', cancel);
      try {
        if (!stopped) {
          outLines?.finish();
          errLines?.finish();
        }
      } catch (err) {
        stopped = failure(callbackErrorCode(err), (err as Error).message);
      }
      if (!outTruncated) stdout = truncateToByteLength(stdout + outDecoder.end(), limit);
      else outDecoder.end();
      if (!errTruncated) stderr = truncateToByteLength(stderr + errDecoder.end(), limit);
      else errDecoder.end();
      if (!stopped && process.platform !== 'win32') {
        const failed = guardedStartFailure(program, exitCode, stderr);
        if (failed) stopped = refusal(failed.code, failed.message);
      }
      try {
        await terminateProcessTree(child, signalGrace);
      } catch {
        // teardown safety
      }
      activeProcesses.delete(child);
      activeRuns.delete(child);
      if (status && !jobTreeEnded(statusText)) requiredHelper?.onTreeUnconfirmed();
      resolve({
        ...(stopped || { status: exitCode === 0 && !signal ? 'completed' : 'failed' }),
        stdout,
        stderr,
        exitCode,
        signal,
        isTruncated: truncated,
        ...(status ? { treeEnded: jobTreeEnded(statusText) } : {}),
      });
    });
    timer = setTimeout(() => stop('TIMEOUT', `CLI deadline exceeded (${timeout} ms).`), timeout);
    options.abortSignal?.addEventListener('abort', cancel, { once: true });
    if (options.abortSignal?.aborted) cancel();
    if (stopped) return;
    if (!session) {
      try {
        child.stdin?.end(options.stdinInput || '', 'utf8');
      } catch (err) {
        stop(callbackErrorCode(err), (err as Error).message);
      }
      return;
    }
    try {
      session.start(channel, options.stdinInput || '');
      started = true;
    } catch (err) {
      stop(callbackErrorCode(err), (err as Error).message);
    }
  });
  activeRuns.set(child, { cancel, done });
  return done;
}
