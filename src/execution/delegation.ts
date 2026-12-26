/**
 * Synchronous write delegation (`DELEGATE-001w`): `workspace-write` turns with the
 * workspace's writer slot held and its Git state compared before and after.
 *
 * @remarks
 * The order is: Git work tree check, writer slot, snapshot, turns, snapshot, release. The slot
 * is taken before consent and session acquisition, so a second writer is refused before it
 * asks the user anything. The second snapshot runs after failed, cancelled and timed-out turns
 * too, with its own Git deadlines instead of the call's spent budget; a failed snapshot is
 * reported in the result instead of replacing it, and so is a failed release.
 *
 * Asynchronous delegation (`DELEGATE-001e`) runs the same operation under its own cancellation
 * and deadline. The call returns once the first backend turn starts, so consent still uses the open
 * request and a refusal is still the call's error. The result is persisted before the slot is
 * released, and a waiter sees it only then.
 *
 * @packageDocumentation
 */
import crypto from 'node:crypto';
import {
  errorCodeOf,
  terminalStatusOf,
  ToolError,
  type ExecutionError,
  type TaskExecutionResult,
  type WorkspaceChanges,
} from '../contracts/index.js';
import {
  MAX_ASYNC_TIMEOUT_MS,
  type BackendReadContext,
  type ExecutionBudget,
  type ExecutionLimits,
  type RootLimits,
  type TaskRole,
  type TimeoutBound,
} from '../contracts/execution.js';
import { loadConfig, resolveExecutionLimits, resolveTurnTimeout } from '../config.js';
import { redactDiagnostic } from '../security/index.js';
import { parseResumeAfter, resumeAfterLimit } from '../backends/rate-limit.js';
import { beginServerActivity, isRecordedProcessAlive, ownProcessIdentity } from '../sessions/activity.js';
import { cancelSession, getSession } from '../sessions/session.js';
import { sweepAsHousekeeping } from '../sessions/record-sweep.js';
import { acquireWriterLease } from '../sessions/writer.js';
import { createExecutionBudget } from './runtime/budget.js';
import { truncateToByteLength } from './runtime/stream.js';
import { jobHelperPath } from './job-helper.js';
import { withRequiredJobHelper, withWorkerGroups } from './process.js';
import {
  claimTaskRequest,
  createTaskHandle,
  isRepeatedMessage,
  pruneTasks,
  readTask,
  readTaskState,
  taskMessageRefusal,
  undeliveredNotice,
  writeFinalTask,
  writeTask,
} from '../sessions/tasks.js';
import type { DelegationTask } from '../sessions/task-record.js';
import {
  bindRootTask,
  cancelRoot,
  createRoot,
  endRootTask,
  findRootOfSession,
  findRootOfTask,
  isRootTaskServerAlive,
  pruneRoots,
  readRoot,
  refundRootTask,
  removeUnusedRoot,
  reserveRootCall,
  rootGraceMinutes,
  rootTimeLimitError,
  touchRootTask,
  reserveRootTask,
  ROOT_SEEN_TICKS,
  ROOT_WATCH_MS,
} from '../sessions/roots.js';
import {
  captureWorkspace,
  compareWorkspace,
  readWorkspaceRepository,
  resolveWriteClaim,
  type WorkspaceRepository,
  type WorkspaceSnapshot,
} from '../workspace/changes.js';
import { runGit } from '../workspace/git.js';
import { canonicalPath } from '../workspace/identity.js';
import { setTaskCanceller, type ExecutionRequest, type TaskOptions } from './controller.js';
import { createTaskMessages, type TaskMessages } from './message-queue.js';
import { withEarlierWarnings } from './earlier-turns.js';
import { runTask } from './task.js';

/** Longest text of earlier answers in one result, so a task of many turns stays within its record's read limit. */
const MAX_EARLIER_OUTPUT_BYTES = 1024 * 1024;

/**
 * A later turn's result with the earlier warnings and denials. Denials are kept because what was
 * refused stays refused access of this task, whatever a later turn did; equal ones stand once.
 */
function afterReplacedTurn(earlier: TaskExecutionResult, next: TaskExecutionResult): TaskExecutionResult {
  const all = [...(earlier.result.denials ?? []), ...(next.result.denials ?? [])];
  const denials = [...new Map(all.map(denial => [JSON.stringify([denial.operation, denial.path, denial.reason]), denial])).values()];
  return withEarlierWarnings(earlier.warnings, { ...next, result: { ...next.result, ...(denials.length ? { denials } : {}) } });
}

/** The result after one more turn: its own, with the earlier answers, warnings and denials kept. */
function afterFurtherTurn(earlier: TaskExecutionResult, next: TaskExecutionResult): TaskExecutionResult {
  const earlierOutput = [earlier.earlierOutput, earlier.result.output].filter(text => text?.trim()).join('\n\n');
  return {
    ...afterReplacedTurn(earlier, next),
    ...(earlierOutput ? { earlierOutput: truncateToByteLength(earlierOutput, MAX_EARLIER_OUTPUT_BYTES) } : {}),
  };
}

/** One warning per accepted message the worker never got. */
function undeliveredWarnings(messages: TaskMessages | undefined, state: DelegationTask['state']): string[] {
  const reason = messages?.refusal ?? (state === 'completed' ? 'the task ended first' : `the turn before it ended ${state}`);
  return (messages?.waiting() ?? []).map(message => undeliveredNotice(message.text, reason));
}

/** Why a loop stops or cannot pass when a worker's process tree was not confirmed ended. */
export const UNCONFIRMED_WORKER_TREE =
  'The end of a worker process tree could not be confirmed, so a process may still change the work tree; the loop does not pass.';

/**
 * Runs one delegated write turn.
 * @param scope - Normalized workspace-relative scope entries; empty means the whole workspace.
 * @returns The turn's result with the observed changes.
 * @throws `INPUT_LIMIT` outside a Git work tree, `SESSION_BUSY` while another writer holds the
 * workspace, and every refusal `executeTask` raises before a turn starts.
 */
export async function executeDelegation(
  prompt: string,
  publicInput: string,
  args: ExecutionRequest,
  cwd: string,
  scope: readonly string[],
  abortSignal?: AbortSignal | null,
  onProgress?: ((info: { message?: string }) => void) | null,
  options: TaskOptions & {
    beforeRelease?: (outcome: TaskExecutionResult) => Promise<void>;
    supervise?: Supervise;
    /** Longest turn of a later round; replaceable by tests. */
    loopTurnMs?: number;
    /** Hold the whole work tree whatever the scope: the loop's checks and review read all of it. */
    exclusive?: boolean;
    /** Runs just before every backend turn after the first; a refusal fails that turn before it starts. */
    beforeRound?: () => Promise<void>;
    /** Asks what the user must settle, with the writer held so that an overlapping start asks nothing. */
    approveStart?: (signal: AbortSignal | null) => Promise<void>;
    /** Told the writer record once it is held. */
    onWriter?: (writer: { file: string; token: string }) => void;
    /** Told when a worker's process tree may have outlived its run, so what it held stays held. */
    onTreeUnconfirmed?: () => void;
    /** Told the Git state before the first turn, so a progress read can compare against it. */
    onBaseline?: (baseline: TaskBaseline) => void;
    /** Messages the caller sends while the task runs (#330). */
    messages?: TaskMessages;
    /** Builds the prompt of a turn from the waiting messages. */
    messagePrompt?: (messages: readonly string[]) => string;
    /** Told when messages are marked delivered or the mark is taken back. */
    onMessagesDelivered?: () => Promise<void>;
  } = {},
): Promise<TaskExecutionResult> {
  const {
    beforeRelease,
    supervise,
    loopTurnMs = LOOP_TURN_MS,
    exclusive = false,
    beforeRound,
    approveStart,
    onWriter,
    onTreeUnconfirmed,
    onBaseline,
    messages,
    messagePrompt,
    onMessagesDelivered,
    ...taskOptions
  } = options;
  // A writer's descendants must end with its run; without the helper they could keep writing.
  if (process.platform === 'win32' && !jobHelperPath()) {
    throw new ToolError(
      'SANDBOX_UNAVAILABLE',
      'delegate needs the Windows job helper, which is missing or failed its digest check. Reinstall CoAgent8; in a source checkout run cargo build --release in native/coagent8-job.',
    );
  }
  const repo = await readWorkspaceRepository(cwd, options.context).catch(err => {
    if (err instanceof ToolError && ['ABORTED', 'TIMEOUT'].includes(err.code)) throw err;
    throw new ToolError('INPUT_LIMIT', 'delegate needs a Git work tree, so the server can report what changed; run it in a repository.');
  });
  // Resolved also when the loop holds the whole tree: this is what refuses an escaping scope.
  const claim = resolveWriteClaim(repo, scope);
  const lease = await acquireWriterLease(repo.gitDir, undefined, exclusive ? [] : claim);
  onWriter?.({ file: lease.file, token: lease.token });
  let outcome: TaskExecutionResult | undefined;
  let treeUnconfirmed = false;
  try {
    // The task's own signal: its cancellation and deadline close the form, and the writer is not held by it.
    const approvalSignal = options.budget?.executionSignal ?? abortSignal ?? null;
    try {
      await approveStart?.(approvalSignal);
    } catch (err) {
      if (approvalSignal?.aborted) {
        throw approvalSignal.reason instanceof ToolError
          ? approvalSignal.reason
          : new ToolError('ABORTED', 'The delegation was cancelled while waiting for the user.');
      }
      throw err;
    }
    const before: WorkspaceSnapshot = await captureWorkspace(cwd, repo, options.context);
    onBaseline?.({ cwd, repo, before });
    const turn = (text: string, turnArgs: ExecutionRequest, turnOptions: typeof taskOptions, turnInput = publicInput) =>
      runTask('delegate', {
        prompt: text,
        publicInput: turnInput,
        args: turnArgs,
        cwd,
        abortSignal,
        onProgress,
        options: {
          ...turnOptions,
          // An adapter's own recovery turn is a backend turn too, in the first turn as in a later one.
          ...(beforeRound ? { beforeExtraTurn: beforeRound } : {}),
          ...(messages ? { onSteerable: messages.setTurn } : {}),
          writeScope: scope,
        },
      }).finally(() => messages?.setTurn(undefined));
    const runSupervised = async () => {
      const first = await turn(prompt, args, taskOptions);
      // Each later turn has its own bound within what is left of the task's budget.
      const inBudget = async <T>(maxMs: number, run: (round: LaterTurn) => Promise<T>): Promise<T> => {
        const remainingMs = Math.min(maxMs, options.budget?.remainingExecutionMs() ?? Number.POSITIVE_INFINITY);
        if (remainingMs <= 0) throw new ToolError('TIMEOUT', 'The task budget ended before the next turn.');
        const budget = createExecutionBudget({
          totalBudgetMs: remainingMs,
          parentSignal: abortSignal ?? undefined,
          clock: options.clock,
        });
        try {
          return await run({
            budget,
            context: { abortSignal: budget.executionSignal, budget, timeoutMs: budget.remainingExecutionMs() },
            onTurnStart: beforeRound,
            beforeExtraTurn: beforeRound,
          });
        } finally {
          budget.dispose();
        }
      };
      // The call that could show a form has ended: a model that needs approval is refused.
      const laterArgs = { ...args, session_handle: first.sessionHandle ?? undefined };
      /** Whether messages wait and may run after `last`. Closing the list in the same tick loses no message. */
      const hasTurnForMessages = (last: TaskExecutionResult) =>
        Boolean(messages?.waiting().length && !messages.refusal && messagePrompt && first.sessionHandle) &&
        !treeUnconfirmed &&
        !abortSignal?.aborted &&
        !last.isError &&
        last.result.status === 'completed';
      /** Runs the waiting messages, together, as further turns of the worker's session while its turns complete (#330). */
      const runMessages = async (from: TaskExecutionResult): Promise<TaskExecutionResult> => {
        let last = from;
        while (messages && messagePrompt && hasTurnForMessages(last)) {
          const batch = messages.waiting();
          const texts = batch.map(message => message.text);
          let started = false;
          let ran = false;
          let refused: Pick<ExecutionError, 'code' | 'message'> | undefined;
          try {
            const next = await inBudget(Number.POSITIVE_INFINITY, round =>
              turn(
                messagePrompt(texts),
                laterArgs,
                {
                  ...taskOptions,
                  ...round,
                  askConsent: undefined,
                  onTurnStart: async () => {
                    await round.onTurnStart?.();
                    started = true;
                    for (const message of batch) message.delivered = true;
                    await onMessagesDelivered?.();
                  },
                },
                texts.join('\n\n'),
              ),
            );
            ran = started && !next.result.notLaunched;
            if (ran) last = afterFurtherTurn(last, next);
            else refused = next.result.error;
          } catch (err) {
            if (started) throw err;
            refused = { code: errorCodeOf(err), message: (err as Error).message };
          }
          if (ran) continue;
          // Marked before the adapter, so a server that dies in the turn leaves them as possibly heard (#330).
          if (started) {
            for (const message of batch) message.delivered = false;
            await onMessagesDelivered?.();
          }
          // Refused before the CLI started: the earlier result stands, and the messages are named as not delivered (#439).
          messages.refusal = refused?.message ?? 'its turn could not start';
          const status = refused ? terminalStatusOf(refused.code) : 'failed';
          if (status !== 'failed') {
            last = {
              ...last,
              isError: true,
              result: { ...last.result, status, isError: true },
              ...(last.loop ? { loop: { ...last.loop, outcome: status } } : {}),
            };
          }
        }
        return last;
      };
      if (!supervise) {
        let last = first;
        while (hasTurnForMessages(last)) last = await runMessages(last);
        messages?.close();
        return last;
      }
      // A worker process that may still run could change the tree after the checks and the review,
      // so no loop starts on it and none passes after it (#211 review).
      const unconfirmed = (result: TaskExecutionResult): TaskExecutionResult => ({
        ...result,
        loop: { ...(result.loop ?? { fixRounds, checks: [] }), outcome: 'worker_failed', detail: UNCONFIRMED_WORKER_TREE },
      });
      const inRound: Supervision['inRound'] = run => inBudget(loopTurnMs, run);
      let current = first;
      let fixRounds = 0;
      for (;;) {
        if (treeUnconfirmed) return unconfirmed(current);
        const report = await supervise(current, {
          signal: abortSignal ?? null,
          budget: options.budget,
          context: options.context,
          inRound,
          runMessages,
          messages: () => (messages?.all() ?? []).map(message => message.text),
          fix: async (text, last, onStart) => {
            const next = await inRound(round =>
              turn(text, laterArgs, {
                ...taskOptions,
                ...round,
                askConsent: undefined,
                onTurnStart: async () => {
                  await round.onTurnStart?.();
                  onStart();
                },
              }),
            );
            // A fix round's report replaces the one before it, but never the answer to a message.
            return messages?.all().some(message => message.delivered) ? afterFurtherTurn(last, next) : afterReplacedTurn(last, next);
          },
        });
        fixRounds += report.loop?.fixRounds ?? 0;
        const supervised = report.loop ? { ...report, loop: { ...report.loop, fixRounds } } : report;
        // Whatever the checks and the review said, a waiting message gets its turn unless the worker itself failed.
        if (!supervised.loop || supervised.loop.outcome === 'worker_failed' || !hasTurnForMessages(supervised)) {
          messages?.close();
          return treeUnconfirmed && supervised.loop?.outcome === 'passed' ? unconfirmed(supervised) : supervised;
        }
        const waiting = messages!.waiting();
        const after = await runMessages(supervised);
        // Refused before its CLI started: the work and its evidence are what they were.
        if (!waiting[0]!.delivered) {
          messages!.close();
          return after;
        }
        // A message changed the work after its checks and review: they no longer count, so the loop runs again.
        const { loop: _outdated, ...changed } = after;
        current = changed;
      }
    };
    const runGrouped = () => withWorkerGroups(runSupervised, lease).finally(() => messages?.close());
    outcome = await (process.platform === 'win32'
      ? withRequiredJobHelper(runGrouped, () => {
          treeUnconfirmed = true;
          onTreeUnconfirmed?.();
        })
      : runGrouped());
    let changes: WorkspaceChanges;
    try {
      changes = await compareWorkspace(cwd, repo, before, await captureWorkspace(cwd, repo), scope, undefined, lease.peerClaims());
    } catch (err) {
      changes = {
        changed: [],
        outsideScope: [],
        dirtyBefore: [],
        truncated: false,
        unavailable: redactDiagnostic((err as Error).message, 256),
      };
    }
    outcome = { ...outcome, changes };
    // A worker that was denied and changed nothing may still report a normal end (#127).
    const ownChanges = changes.changed.filter(change => !changes.possiblyOtherWriter?.includes(change.path));
    if (outcome.result.denials?.length && !ownChanges.length && !changes.unavailable) {
      const seen = changes.changed.length
        ? 'The worker was denied access, and the only changes seen are in paths another worker held, so either may have changed them.'
        : 'The worker was denied access and changed no file.';
      outcome = {
        ...outcome,
        warnings: [...(outcome.warnings ?? []), seen],
      };
    }
    if (treeUnconfirmed) {
      outcome = {
        ...outcome,
        warnings: [
          ...(outcome.warnings ?? []),
          'The end of the worker process tree could not be confirmed, so this work tree stays reserved until this CoAgent8 server restarts.',
        ],
      };
    }
    await beforeRelease?.(outcome);
    return outcome;
  } finally {
    try {
      // A process that may still run could still write: the slot then ends with this server.
      if (!treeUnconfirmed) await lease.release();
    } catch (err) {
      const warning = `The workspace writer slot was not released: ${redactDiagnostic((err as Error).message, 256)}`;
      // Without a result the call's own error is reported; the failed release goes to the log.
      if (outcome) outcome.warnings.push(warning);
      else process.stderr.write(`Warning: ${warning}\n`);
    }
  }
}

/** Operations of asynchronous delegations in this server, awaited at shutdown. */
const activeDelegations = new Map<Promise<unknown>, { controller: AbortController; rootHandle: string }>();

type ActiveDelegationEntry = {
  controller: AbortController;
  settled: Promise<boolean>;
  workspace: string;
  /** Git state before the first turn of a write task, kept while it runs. */
  baseline?: TaskBaseline;
  /** Accepts a message for a running `delegate` task; nothing once it takes none any more (#330). */
  accept?: (text: string, requestKey?: string) => Promise<'steered' | 'queued' | undefined>;
};

/** Git state of a write task's workspace before its first turn. */
export interface TaskBaseline {
  cwd: string;
  repo: WorkspaceRepository;
  before: WorkspaceSnapshot;
}

/** One path a task's workspace shows as changed while the task runs. */
export interface ProgressChange {
  path: string;
  /**
   * `cleaned`: uncommitted at the task's start and no longer now (committed, reverted or deleted);
   * the file system is not consulted to tell which.
   */
  kind: 'added' | 'modified' | 'deleted' | 'cleaned';
  /**
   * The path already had uncommitted changes before the task started. With its status unchanged
   * the task may also have changed it: status entries cannot tell, and no file content is read.
   */
  dirtyBefore?: boolean;
}

/** Files changed so far in a task's workspace, from Git status entries and commits only; no file is read. */
export interface TaskChangesSoFar {
  /** `task_start`: compared with the status at the task's start; `uncommitted`: the status now, as no start state is held here. */
  since: 'task_start' | 'uncommitted';
  /** Every changed path, sorted. */
  changed: ProgressChange[];
  /** HEAD moved since the task started; only known for `task_start`. */
  headMoved: boolean;
}

/** Deadline of the Git reads of one progress view: it answers a reader and must not wait long. */
const PROGRESS_GIT_MS = 5000;

/** Whether a failed repository read means the workspace is outside a Git work tree, not that Git failed. */
function isNotRepository(err: unknown): boolean {
  return !(err instanceof ToolError) && /not a git repository|not inside a Git work tree/i.test((err as Error)?.message ?? '');
}

/** Change kind of a porcelain v1 status code. */
function statusKind(code: string): ProgressChange['kind'] {
  return code.includes('D') ? 'deleted' : code === '??' || code[0] === 'A' ? 'added' : 'modified';
}

/**
 * Lock-free Git reads of a progress view under one deadline. Each command runs with
 * `--no-optional-locks`, so it never takes the index lock the worker may need; nothing reads or
 * hashes file contents, so a read never blocks the server on large files.
 */
function progressGit(cwd: string, deadlineMs: number) {
  const context: BackendReadContext = { timeoutMs: deadlineMs, abortSignal: AbortSignal.timeout(deadlineMs) };
  return {
    context,
    run: async (args: string[]): Promise<string> => {
      let cut = false;
      const output = await runGit(['--no-optional-locks', '-c', 'diff.relative=false', ...args], cwd, context, deadlineMs, () => {
        cut = true;
      });
      if (cut) throw new Error('Git output exceeded its size limit.');
      return output;
    },
  };
}

/**
 * Status codes of the workspace's uncommitted paths, keyed like a {@link WorkspaceSnapshot}: workspace
 * paths, and the source of a rename as deleted.
 */
async function statusEntries(git: (args: string[]) => Promise<string>, repo: WorkspaceRepository): Promise<Map<string, string>> {
  const relative = (file: string): string | null =>
    !repo.prefix ? file : file.startsWith(repo.prefix) ? file.slice(repo.prefix.length) : null;
  const records = (await git(['status', '--porcelain=v1', '-z', '--untracked-files=all', '--', '.'])).split('\0').filter(Boolean);
  const entries = new Map<string, string>();
  for (let i = 0; i < records.length; i++) {
    const record = records[i]!;
    const code = record.slice(0, 2);
    if (code[0] === 'R' || code[0] === 'C') {
      const source = records[++i];
      const from = source === undefined ? null : relative(source);
      if (code[0] === 'R' && from !== null && !entries.has(from)) entries.set(from, 'D ');
    }
    const file = relative(record.slice(3));
    if (file !== null) entries.set(file, code);
  }
  return entries;
}

/** The empty tree of each Git object format, to diff a first commit against. */
const EMPTY_TREE: Readonly<Record<string, string>> = {
  sha1: '4b825dc642cb6eb9a060e54bf8d69288fbee4904',
  sha256: '6ef19b41225c5369f1c104d45d8d85efa9b057b53b14b4b9b939dd74decc5321',
};

/**
 * Compares the workspace's Git status with the status at a task's start. Every path dirty now is
 * listed; one dirty already at the start is flagged, as its status alone cannot show whether the
 * task changed it. Paths of commits made since the start follow, then paths dirty at the start
 * and clean now (`cleaned`). Only Git is read: no file and no existence check.
 * @param deadlineMs - Deadline of all Git reads together.
 * @throws When a Git read fails or passes the deadline.
 */
export async function changesSinceBaseline(baseline: TaskBaseline, deadlineMs = PROGRESS_GIT_MS): Promise<TaskChangesSoFar> {
  const { cwd, repo, before } = baseline;
  const git = progressGit(cwd, deadlineMs).run;
  const now = await statusEntries(git, repo);
  const changed = new Map<string, ProgressChange>();
  for (const [file, code] of now) {
    changed.set(file, { path: file, kind: statusKind(code), ...(before.paths.has(file) ? { dirtyBefore: true } : {}) });
  }
  let head: string | null = null;
  try {
    head = (await git(['rev-parse', '--verify', '--quiet', 'HEAD^{commit}'])).trim() || null;
  } catch (err) {
    // No HEAD before the first commit; every other failure is reported.
    if (err instanceof ToolError || (err as Error).message !== 'Git exited with code 1') throw err;
  }
  const headMoved = head !== before.head;
  if (headMoved && head) {
    // Files committed during the task are changes even when the tree is clean again. Without a
    // commit at the start, every commit since is compared, from the empty tree.
    let from = before.head;
    if (!from) {
      const format = (await git(['rev-parse', '--show-object-format'])).trim() || 'sha1';
      from = EMPTY_TREE[format] ?? null;
      if (!from) throw new Error(`Unknown Git object format ${format.slice(0, 32)}.`);
    }
    const committed = (await git(['diff', '--name-status', '--no-renames', '-z', from, head, '--', '.'])).split('\0').filter(Boolean);
    for (let i = 0; i + 1 < committed.length; i += 2) {
      const repoPath = committed[i + 1]!;
      const file = !repo.prefix ? repoPath : repoPath.startsWith(repo.prefix) ? repoPath.slice(repo.prefix.length) : null;
      if (file !== null && !changed.has(file))
        changed.set(file, {
          path: file,
          kind: committed[i] === 'A' ? 'added' : committed[i] === 'D' ? 'deleted' : 'modified',
          ...(before.paths.has(file) ? { dirtyBefore: true } : {}),
        });
    }
  }
  for (const file of before.paths.keys()) {
    if (!changed.has(file)) changed.set(file, { path: file, kind: 'cleaned', dirtyBefore: true });
  }
  return { since: 'task_start', changed: [...changed.values()].sort((a, b) => a.path.localeCompare(b.path)), headMoved };
}

/**
 * Files changed so far in a task's workspace, read without disturbing its worker or blocking the
 * server: lock-free Git status reads under one deadline, no file content read. A task running in
 * this server is compared with the status before its first turn; otherwise the workspace's
 * uncommitted paths are listed.
 * @param taskHandle - The task.
 * @param workspace - The task's workspace.
 * @param deadlineMs - Deadline of all Git reads together.
 * @returns The changes, or null when the workspace is not in a Git work tree.
 * @throws When a Git read fails or passes the deadline; the caller reports the changes as unavailable.
 */
export async function observeTaskChanges(
  taskHandle: string,
  workspace: string,
  deadlineMs = PROGRESS_GIT_MS,
): Promise<TaskChangesSoFar | null> {
  const baseline = delegationByTask.get(taskHandle)?.baseline;
  if (baseline) return changesSinceBaseline(baseline, deadlineMs);
  const git = progressGit(workspace, deadlineMs);
  let repo: WorkspaceRepository;
  try {
    repo = await readWorkspaceRepository(workspace, git.context);
  } catch (err) {
    if (isNotRepository(err)) return null;
    throw err;
  }
  const now = await statusEntries(git.run, repo);
  const changed = [...now].map(([file, code]): ProgressChange => ({ path: file, kind: statusKind(code) }));
  return { since: 'uncommitted', changed: changed.sort((a, b) => a.path.localeCompare(b.path)), headMoved: false };
}

/**
 * The running task of each worker session, so a cancel can abort the task and wait for its final state (#136).
 * Settles with whether that state was stored.
 */
const delegationBySession = new Map<string, ActiveDelegationEntry>();
const delegationByTask = new Map<string, ActiveDelegationEntry>();

/** How long a cancel waits for the delegation to store its final state. */
const CANCEL_SETTLE_MS = 15 * 1000;

/** How a cancelled delegation ended, as `awaitDelegation` reports it. */
export type DelegationSettlement = 'stored' | 'unstored' | 'pending' | 'none';

async function waitDelegationEntry(settled: Promise<boolean>, waitMs = CANCEL_SETTLE_MS): Promise<DelegationSettlement> {
  let timer: NodeJS.Timeout | undefined;
  const timedOut = new Promise<'pending'>(resolve => {
    timer = setTimeout(() => resolve('pending'), waitMs);
  });
  try {
    return await Promise.race([settled.then(stored => (stored ? ('stored' as const) : ('unstored' as const))), timedOut]);
  } finally {
    clearTimeout(timer);
  }
}

setTaskCanceller(async (sessionHandle: string) => {
  const entry = delegationBySession.get(sessionHandle);
  if (!entry) return 'none';
  entry.controller.abort();
  const outcome = await waitDelegationEntry(entry.settled);
  return outcome === 'pending' ? 'timed_out' : 'settled';
});

/**
 * Finds the delegation of a session, to wait for after a cancel. Call it before cancelling: one
 * that ends during the cancel still reports its outcome.
 * @returns A wait that starts its bound when called, so a slow cancel does not shorten it.
 */
export function captureDelegation(sessionHandle: string): (waitMs?: number) => Promise<DelegationSettlement> {
  const entry = delegationBySession.get(sessionHandle);
  return async (waitMs = CANCEL_SETTLE_MS) => {
    if (!entry) return 'none';
    return waitDelegationEntry(entry.settled, waitMs);
  };
}

/**
 * Cancels an active background task (`delegate`, `review`, or `consult`) by its `taskHandle`,
 * aborting its entire controller and waiting for its final state to be stored.
 * @param taskHandle - Task handle to cancel.
 * @param workspace - Optional workspace path; rejects mismatches against the recorded task workspace.
 * @returns Cancellation status and human-readable summary.
 * @throws `INPUT_LIMIT` for a malformed handle, or an error when the workspace mismatches or another live server owns the task.
 */
export async function cancelTaskHandle(taskHandle: string, workspace?: string): Promise<{ cancelled: boolean; message: string }> {
  if (!/^task_[a-f0-9]{32}$/.test(taskHandle)) {
    throw new ToolError('INPUT_LIMIT', `Invalid task handle: '${redactDiagnostic(taskHandle, 80)}'.`);
  }
  const active = delegationByTask.get(taskHandle);
  // A task of this server is stopped also when its record cannot be read.
  const recorded = active ? null : readTask(taskHandle);
  const taskWorkspace = active?.workspace ?? recorded?.workspace;
  if (workspace && taskWorkspace && canonicalPath(taskWorkspace) !== canonicalPath(workspace)) {
    throw new Error('Task workspace mismatch.');
  }
  if (active) {
    active.controller.abort();
    const settled = await waitDelegationEntry(active.settled);
    if (settled === 'pending') {
      return { cancelled: true, message: `Task '${taskHandle}' cancellation requested; final state is not stored yet.` };
    }
    if (settled === 'unstored') {
      return {
        cancelled: true,
        message: `Task '${taskHandle}' ended, but its final state could not be stored: check the work tree with git status.`,
      };
    }
    return { cancelled: true, message: `Task '${taskHandle}' execution cancelled and final state stored.` };
  }
  if (!recorded) return { cancelled: false, message: `Task '${taskHandle}' not found.` };
  if (recorded.state !== 'running') {
    return { cancelled: false, message: `Task '${taskHandle}' already ended (${recorded.state}); nothing to cancel.` };
  }
  if (recorded.serverPid !== process.pid && isRecordedProcessAlive(recorded.serverPid, recorded.serverIdentity)) {
    throw new Error(`Cannot cancel task '${taskHandle}': actively running in another CoAgent8 server process (PID ${recorded.serverPid}).`);
  }
  if (recorded.sessionHandle) return cancelSession(recorded.sessionHandle, workspace);
  return { cancelled: false, message: `Task '${taskHandle}' has no active local controller; nothing to cancel.` };
}

export function stopActiveDelegations(): Promise<unknown> {
  for (const { controller } of activeDelegations.values()) controller.abort();
  return Promise.allSettled([...activeDelegations.keys()]);
}

/**
 * Hands a message to a `delegate` task this server runs (#330).
 * @returns `steered` when it joined the running turn, `queued` when it waits for the next one,
 * `ended` once the task takes no more messages and its end is stored, or
 * `unknown` when this server runs no such task.
 * @throws `INPUT_LIMIT` when the task's texts would exceed their bounds.
 */
export async function sendToRunningTask(
  taskHandle: string,
  text: string,
  requestKey?: string,
): Promise<'steered' | 'queued' | 'ended' | 'unknown'> {
  const entry = delegationByTask.get(taskHandle);
  if (!entry?.accept) return 'unknown';
  const accepted = await entry.accept(text, requestKey);
  if (accepted) return accepted;
  await waitDelegationEntry(entry.settled);
  return 'ended';
}

/** Reads of a root that may fail in a row before its worker is stopped: a root nobody can read cannot cancel it. */
const ROOT_WATCH_FAILURES = 5;
// ROOT_WATCH_MS and ROOT_SEEN_TICKS come from the roots: without a usable host-clock reading they charge
// a clock set back by that note interval.
const ROOT_SETTLE_POLL_MS = 100;
/** Attempts to mark a task ended in its root, so a passing failure does not keep its place. */
const ROOT_END_ATTEMPTS = 3;
const ROOT_END_RETRY_MS = 200;

/** What a root's cancellation reached. */
export interface RootCancellation {
  /** Ended tasks of the root. */
  ended: string[];
  /** Tasks still running when the wait ended. */
  running: string[];
  /** Tasks whose server process died while their turn may have run: on POSIX a guard normally ends them some seconds after it. */
  interrupted: string[];
}

/**
 * Cancels a root: no task starts from here on, this server's tasks stop at once and every other
 * server process's within its next look at the root. Nothing here signals a process by a recorded PID.
 * @returns What the tasks did within the wait.
 * @throws `SESSION_INVALID` when this data directory has no such root.
 */
export async function cancelRootTasks(rootHandle: string, waitMs = CANCEL_SETTLE_MS): Promise<RootCancellation> {
  await cancelRoot(rootHandle);
  for (const active of activeDelegations.values()) {
    if (active.rootHandle === rootHandle) active.controller.abort();
  }
  const deadline = Date.now() + waitMs;
  for (;;) {
    const root = readRoot(rootHandle);
    const tasks = root?.tasks ?? [];
    // A task leaves the root just before its final state is stored: a read after this cancel must find that state.
    const running = tasks.filter(task => isRootTaskServerAlive(task) && (!task.endedAt || readTaskState(task.taskHandle) === 'running'));
    if (!running.length || Date.now() >= deadline) {
      return {
        ended: tasks.filter(task => task.endedAt && !running.includes(task)).map(task => task.taskHandle),
        running: running.map(task => task.taskHandle),
        // Without a session the turn had not started, as the session is bound just before it.
        interrupted: tasks.filter(task => !task.endedAt && !isRootTaskServerAlive(task) && task.sessionHandle).map(task => task.taskHandle),
      };
    }
    await new Promise(resolve => setTimeout(resolve, ROOT_SETTLE_POLL_MS));
  }
}

/**
 * Finds the root of a request: the named one, or that of its parent or of the session it continues.
 * @returns The root, or null when the request starts a new one.
 * @throws `SESSION_INVALID` for a root or parent this data directory does not have, `INPUT_LIMIT`
 * when they name different roots, `PROTOCOL_ERROR` when a damaged root leaves open which one it is.
 */
function requestedRoot(start: Pick<BackgroundTaskStart, 'root' | 'args'>): string | null {
  const named = start.root?.handle;
  const namedRoot = named ? readRoot(named) : null;
  if (named && !namedRoot) throw new ToolError('SESSION_INVALID', `No root ${named.slice(0, 80)} in this data directory.`);
  const parent = start.root?.parentTask;
  const ofParent = parent ? findRootOfTask(parent)?.rootHandle : undefined;
  if (parent && !ofParent) throw new ToolError('SESSION_INVALID', `No task ${parent.slice(0, 80)} in a root of this data directory.`);
  const session = start.args.session_handle;
  let ofSession: string | undefined;
  if (typeof session === 'string' && !start.root?.freshSession) {
    try {
      ofSession = findRootOfSession(session)?.rootHandle;
    } catch (err) {
      // The continued task settles the root. Without it a damaged root could be the session's own, and
      // joining the named one would leave the limits of the damaged one behind.
      const settled = namedRoot?.tasks.some(task => task.taskHandle === start.root?.continuesTask);
      if (!settled || errorCodeOf(err) !== 'PROTOCOL_ERROR') throw err;
    }
  }
  const roots = new Set([named, ofParent, ofSession].filter((root): root is string => Boolean(root)));
  if (roots.size > 1) throw new ToolError('INPUT_LIMIT', 'root_handle, parent_task and session_handle name different roots.');
  return [...roots][0] ?? null;
}

/** Longest turn of a later round of the loop, fix or review. */
const LOOP_TURN_MS = MAX_ASYNC_TIMEOUT_MS;

/** What a turn after the first one runs with. */
export interface LaterTurn {
  budget: NonNullable<TaskOptions['budget']>;
  context: NonNullable<TaskOptions['context']>;
  /** Pass to the turn, so it runs just before each backend turn of the round. */
  onTurnStart: (() => Promise<void>) | undefined;
  /** Pass to the turn too, for a recovery turn its adapter starts. */
  beforeExtraTurn: (() => Promise<void>) | undefined;
}

/** What a supervisor gets to work with. */
export interface Supervision {
  signal: AbortSignal | null;
  budget?: TaskOptions['budget'];
  context?: TaskOptions['context'];
  /** Runs one turn under its own bound. */
  inRound: <T>(run: (round: LaterTurn) => Promise<T>) => Promise<T>;
  /** Runs the messages the caller sent meanwhile in the worker's session; returns `last` when there are none (#330). */
  runMessages: (last: TaskExecutionResult) => Promise<TaskExecutionResult>;
  /** Every message accepted so far, for the reviewer. */
  messages: () => readonly string[];
  /** One more turn of the worker's session after `last`; calls `onStart` just before its adapter runs. */
  fix: (prompt: string, last: TaskExecutionResult, onStart: () => void) => Promise<TaskExecutionResult>;
}

/** Supervises a change after the worker's first turn, with the writer held; returns the last result. */
export type Supervise = (first: TaskExecutionResult, turn: Supervision) => Promise<TaskExecutionResult>;

/** A started task, or how a call ended before a turn started. */
export type TaskCompletion = { task: DelegationTask } | { outcome: TaskExecutionResult };

/** Runtime environment passed by {@link startBackgroundTask} to the underlying role runner. */
export interface BackgroundTaskRunEnv {
  signal: AbortSignal;
  budget: ExecutionBudget;
  context: BackendReadContext;
  onTurnStart: NonNullable<TaskOptions['onTurnStart']>;
  beforeRound: () => Promise<void>;
  /** Messages the caller sends to a `delegate` task while it runs (#330). */
  messages: TaskMessages | undefined;
  onMessagesDelivered: () => Promise<void>;
  onWriter: (writer: { file: string; token: string }) => void;
  onTreeUnconfirmed: () => void;
  beforeRelease: (outcome: TaskExecutionResult) => Promise<void>;
  /** Keeps a write task's Git state before its first turn for progress reads. */
  onBaseline: (baseline: TaskBaseline) => void;
}

/** A request for one asynchronous task (`delegate`, `review`, or `consult`). */
export interface BackgroundTaskStart {
  role: TaskRole;
  publicInput: string;
  args: ExecutionRequest;
  cwd: string;
  scope: readonly string[];
  /** The caller's checks, kept in the record to be restated when the task has to be continued. */
  checks?: readonly string[];
  /** Request-specific payload (e.g. prompt) hashed with `request_id` to detect mismatched reuse. */
  fingerprintInput?: unknown;
  /** Precomputed `request_id` fingerprint overriding the default request hash (used by `session` `send`, #330). */
  customFingerprint?: string;
  /** The caller's id for this start; a repeat returns the existing task. */
  requestId?: string;
  /** Aborts the start until the turn runs; afterwards the request no longer owns the task. */
  requestSignal?: AbortSignal | null;
  /** Caller's pre-launch budget from server setup, so elapsed setup time is deducted cleanly. */
  callerBudget?: ExecutionBudget;
  /**
   * The root to join and the parent to name; a new root, for a request that belongs to none, starts with `limits`.
   * `freshSession` says that the session was created for this start, so no root can hold it yet.
   */
  root?: { handle?: string; parentTask?: string; continuesTask?: string; freshSession?: boolean; limits?: Partial<RootLimits> };
  /** Configured turn timeout limits; defaults to `resolveExecutionLimits(loadConfig())`. */
  limits?: Partial<ExecutionLimits>;
  /** Request and continuation fields persisted on the task record (#330). */
  taskMetadata?: Pick<DelegationTask, 'loop' | 'originalTask' | 'reviewRequest' | 'messages' | 'continues' | 'outputPriceBelow'>;
  /** Runs before the task reserves a root or starts a turn; e.g. claims `continuedBy` under lock (#330). */
  beforeLaunch?: (taskHandle: string) => Promise<void>;
  /** Runs when the start fails before a turn begins, undoing `beforeLaunch` (#330). */
  rollbackLaunch?: (taskHandle: string) => Promise<void>;
  /** Formats the outcome the way the tool returns it. */
  format: (outcome: TaskExecutionResult) => { text: string; isError: boolean };
  options: Pick<TaskOptions, 'askConsent' | 'requireEnvelope' | 'warnings' | 'clock' | 'recordedSelection'>;
  /** Executes the role's operation under the task's budget, signal, and hooks. */
  run: (env: BackgroundTaskRunEnv) => Promise<TaskExecutionResult>;
}

/** What a task that continues an ended one adds to its start (#330). */
export interface TaskContinuation extends Pick<
  BackgroundTaskStart,
  'customFingerprint' | 'taskMetadata' | 'beforeLaunch' | 'rollbackLaunch'
> {
  root?: Omit<NonNullable<BackgroundTaskStart['root']>, 'limits'>;
  /** The model and effort are the ones the earlier task ran with. */
  recordedSelection?: boolean;
  startWarnings?: readonly string[];
}

/** A request for one asynchronous delegation. */
export interface DelegationStart {
  prompt: string;
  publicInput: string;
  args: ExecutionRequest;
  cwd: string;
  scope: readonly string[];
  /** The caller's checks, kept in the record to be restated when the task has to be continued. */
  checks?: readonly string[];
  /** Precomputed `request_id` fingerprint overriding the default request hash (#330). */
  customFingerprint?: string;
  /** The caller's id for this start; a repeat returns the existing task. */
  requestId?: string;
  /** Aborts the start until the turn runs; afterwards the request no longer owns the worker. */
  requestSignal?: AbortSignal | null;
  /** Caller's pre-launch budget from server setup, so elapsed setup time is deducted cleanly. */
  callerBudget?: ExecutionBudget;
  /** Asks what must be settled before a new task starts, after a repeated request id was ruled out. */
  approve?: (signal: AbortSignal | null) => Promise<void>;
  supervise?: Supervise;
  /** Holds the whole work tree whatever the scope. */
  exclusive?: boolean;
  /**
   * The root to join and the parent to name; a new root, for a request that belongs to none, starts with `limits`.
   * `freshSession` says that the session was created for this start, so no root can hold it yet.
   */
  root?: { handle?: string; parentTask?: string; continuesTask?: string; freshSession?: boolean; limits?: Partial<RootLimits> };
  /** Configured turn timeout limits; defaults to `resolveExecutionLimits(loadConfig())`. */
  limits?: Partial<ExecutionLimits>;
  /** Extra delegation continuation fields persisted on the task record (#330). */
  taskMetadata?: Pick<DelegationTask, 'loop' | 'originalTask' | 'messages' | 'continues' | 'outputPriceBelow'>;
  /** Runs before the task reserves a root or starts a turn; e.g. claims `continuedBy` under lock (#330). */
  beforeLaunch?: (taskHandle: string) => Promise<void>;
  /** Runs when the start fails before a turn begins, undoing `beforeLaunch` (#330). */
  rollbackLaunch?: (taskHandle: string) => Promise<void>;
  /** Builds the prompt of a turn from messages sent while the task runs (#330). */
  messagePrompt?: (messages: readonly string[]) => string;
  /** Formats the outcome the way the tool returns it. */
  format: (outcome: TaskExecutionResult) => { text: string; isError: boolean };
  options: Pick<TaskOptions, 'askConsent' | 'requireEnvelope' | 'warnings' | 'clock' | 'recordedSelection'>;
}

/** Identifies what a request id stands for, so a reused id cannot silently return another task. */
function requestFingerprint(start: Pick<BackgroundTaskStart, 'role' | 'fingerprintInput' | 'scope' | 'args' | 'root'>): string {
  const { role, fingerprintInput, args, scope, root } = start;
  return crypto
    .createHash('sha256')
    .update(JSON.stringify({ role, prompt: fingerprintInput, scope, args, root: root?.handle, parent: root?.parentTask }))
    .digest('hex');
}

/** Terminal task state of an outcome. */
function finalState(outcome: TaskExecutionResult): DelegationTask['state'] {
  const status = outcome.result.status;
  if (status === 'completed' || status === 'cancelled' || status === 'timed_out') return status;
  const code = outcome.result.error?.code;
  // Stopped at the provider's limit: the caller continues the session after the reset (#262).
  if (code === 'RATE_LIMITED') return 'rate_limited';
  return code ? terminalStatusOf(code) : 'failed';
}

/** The terminal state of a task whose operation threw, and when a provider limit resets. */
function thrownState(err: unknown, recordedAt: number): Pick<DelegationTask, 'state' | 'resumeAfter'> {
  const code = errorCodeOf(err);
  if (code !== 'RATE_LIMITED') return { state: terminalStatusOf(code) };
  const resumeAfter = parseResumeAfter({ message: (err as Error).message }, recordedAt);
  return { state: 'rate_limited', ...(resumeAfter ? { resumeAfter } : {}) };
}

/**
 * Starts an asynchronous background task (`delegate`, `review`, or `consult`) that outlives the call.
 * @param start - Task specification and runner callback.
 * @returns The running/finished task record, or the outcome when the call ended before a turn started.
 * @throws Refusals before the turn starts, such as `INPUT_LIMIT`, `ROOT_LIMIT`, `SESSION_BUSY`, or `POLICY_DENIED`.
 */
export async function startBackgroundTask(start: BackgroundTaskStart): Promise<TaskCompletion> {
  const key = start.requestId ? `${start.cwd}\n${start.requestId}` : undefined;
  const taskHandle = createTaskHandle(key);
  const fingerprint = key ? (start.customFingerprint ?? requestFingerprint(start)) : undefined;
  const existingTask = () => {
    const existing = key ? readTask(taskHandle) : null;
    if (existing && existing.requestFingerprint !== fingerprint) {
      throw new ToolError('INPUT_LIMIT', `request_id '${start.requestId?.slice(0, 80)}' was already used for a different request.`);
    }
    return existing;
  };
  const existing = existingTask();
  if (existing) return { task: existing };
  const releaseRequest = key ? await claimTaskRequest(taskHandle) : async () => undefined;
  try {
    // The first start may have recorded its task between the look above and this claim.
    const recorded = existingTask();
    if (recorded) return { task: recorded };
    return await launchTask(start, taskHandle, fingerprint);
  } finally {
    await releaseRequest();
  }
}

/**
 * Starts a delegation that outlives the call.
 * @param start - The request.
 * @returns The task, or the outcome when the call ended before a turn started.
 * @throws Refusals before the turn starts, such as a busy writer or a denied model.
 */
export async function startDelegation(start: DelegationStart): Promise<TaskCompletion> {
  return startBackgroundTask({
    role: 'delegate',
    publicInput: start.publicInput,
    args: start.args,
    cwd: start.cwd,
    scope: start.scope,
    ...(start.checks?.length ? { checks: start.checks } : {}),
    fingerprintInput: start.prompt,
    ...(start.customFingerprint ? { customFingerprint: start.customFingerprint } : {}),
    requestId: start.requestId,
    requestSignal: start.requestSignal,
    callerBudget: start.callerBudget,
    root: start.root,
    limits: start.limits,
    ...(start.taskMetadata ? { taskMetadata: start.taskMetadata } : {}),
    ...(start.beforeLaunch ? { beforeLaunch: start.beforeLaunch } : {}),
    ...(start.rollbackLaunch ? { rollbackLaunch: start.rollbackLaunch } : {}),
    format: start.format,
    options: start.options,
    run: env =>
      executeDelegation(start.prompt, start.publicInput, start.args, start.cwd, start.scope, env.signal, null, {
        ...start.options,
        supervise: start.supervise,
        exclusive: start.exclusive,
        ...(start.approve ? { approveStart: start.approve } : {}),
        onWriter: env.onWriter,
        onTreeUnconfirmed: env.onTreeUnconfirmed,
        onBaseline: env.onBaseline,
        beforeRound: env.beforeRound,
        messages: env.messages,
        messagePrompt: start.messagePrompt,
        onMessagesDelivered: env.onMessagesDelivered,
        budget: env.budget,
        context: env.context,
        onTurnStart: env.onTurnStart,
        beforeRelease: env.beforeRelease,
      }),
  });
}

/** Reserves the task in its root and runs it; see {@link startBackgroundTask}. */
async function launchTask(start: BackgroundTaskStart, taskHandle: string, fingerprint: string | undefined): Promise<TaskCompletion> {
  const limits = start.limits ?? resolveExecutionLimits(loadConfig());
  const requestedTimeoutMs = resolveTurnTimeout('async', start.args.timeout_ms, limits);
  const hasExplicitTimeout = typeof start.args.timeout_ms === 'number' && Number.isFinite(start.args.timeout_ms);
  const callerBudget = start.callerBudget;
  if (callerBudget?.isCallerAborted()) {
    const reason = callerBudget.abortReason();
    throw reason instanceof Error ? reason : new ToolError('ABORTED', 'Request cancelled before the task started.');
  }
  if (
    callerBudget &&
    (callerBudget.isTimedOut() ||
      callerBudget.isExecutionExpired() ||
      callerBudget.remainingExecutionMs() <= 0 ||
      callerBudget.remainingTotalMs() <= 0)
  ) {
    throw new ToolError('TIMEOUT', `Execution deadline exceeded (${requestedTimeoutMs} ms).`);
  }

  let launchClaimed = false;
  let task: DelegationTask | undefined;
  const rollback = async () => {
    if (!launchClaimed || !start.rollbackLaunch) return;
    launchClaimed = false;
    try {
      await start.rollbackLaunch(taskHandle);
    } catch (err) {
      process.stderr.write(
        `CoAgent8: continuation claim for ${taskHandle} was not removed: ${redactDiagnostic((err as Error).message, 512)}\n`,
      );
    }
  };
  if (start.beforeLaunch) {
    await start.beforeLaunch(taskHandle);
    launchClaimed = true;
  }

  try {
    const joined = requestedRoot(start);
    await sweepAsHousekeeping('tasks', () => pruneTasks());
    await sweepAsHousekeeping('roots', () => pruneRoots(undefined, joined ?? undefined));
    const clock = start.options.clock ?? (() => performance.now());
    const rootHandle = joined ?? (await createRoot(start.root?.limits)).rootHandle;
    const giveUpNewRoot = async () => {
      if (!joined) await removeUnusedRoot(rootHandle);
    };
    let reservation: Awaited<ReturnType<typeof reserveRootTask>>;
    try {
      reservation = await reserveRootTask(rootHandle, {
        taskHandle,
        ...(start.root?.parentTask ? { parentTask: start.root.parentTask } : {}),
        ...(typeof start.args.session_handle === 'string' ? { continues: start.args.session_handle } : {}),
        ...(start.root?.continuesTask ? { continuesTask: start.root.continuesTask } : {}),
        ...(start.options.clock ? { clock: start.options.clock } : {}),
      });
    } catch (err) {
      await giveUpNewRoot();
      throw err;
    }
    // Measured from the accounting point inside the locked reservation (excludes lock wait, includes persistence).
    const reservedAt = reservation.accountedAtMs;
    const elapsedMs = () => Math.max(0, clock() - reservedAt);
    /** Returns the charge of a start that never reached a turn; a failure here must not hide its reason. */
    const refund = async () => {
      try {
        await refundRootTask(rootHandle, taskHandle, elapsedMs());
        await giveUpNewRoot();
      } catch (err) {
        process.stderr.write(`CoAgent8: root ${rootHandle} was not updated: ${redactDiagnostic((err as Error).message, 512)}\n`);
      }
    };

    const controller = new AbortController();
    const abortStart = () => controller.abort();
    const onCallerBudgetAbort = () => {
      if (callerBudget?.isCallerAborted()) controller.abort();
    };
    const detachCallerAbort = () => {
      start.requestSignal?.removeEventListener('abort', abortStart);
      callerBudget?.executionSignal.removeEventListener('abort', onCallerBudgetAbort);
    };
    start.requestSignal?.addEventListener('abort', abortStart, { once: true });
    callerBudget?.executionSignal.addEventListener('abort', onCallerBudgetAbort, { once: true });
    if (start.requestSignal?.aborted || callerBudget?.isCallerAborted()) controller.abort();

    if (callerBudget?.isCallerAborted()) {
      await refund();
      detachCallerAbort();
      const reason = callerBudget.abortReason();
      throw reason instanceof Error ? reason : new ToolError('ABORTED', 'Request cancelled before the task started.');
    }
    const callerRemainingMs = callerBudget ? Math.min(requestedTimeoutMs, callerBudget.remainingTotalMs()) : requestedTimeoutMs;
    if (
      callerBudget &&
      (callerBudget.isTimedOut() || callerBudget.isExecutionExpired() || callerBudget.remainingExecutionMs() <= 0 || callerRemainingMs <= 0)
    ) {
      await refund();
      detachCallerAbort();
      throw new ToolError('TIMEOUT', `Execution deadline exceeded (${requestedTimeoutMs} ms).`);
    }

    // The root's running time is shared: deduct time elapsed since reservation before creating the budget.
    const sinceReservedMs = Math.floor(elapsedMs());
    const rootRemainingMs = Math.floor(reservation.remainingMs) - sinceReservedMs;
    const rootBaseRemainingMs = Math.floor(reservation.baseRemainingMs) - sinceReservedMs;
    if (rootRemainingMs <= 0) {
      const root = readRoot(rootHandle);
      await refund();
      detachCallerAbort();
      throw root
        ? rootTimeLimitError(
            root,
            root.limits.maxMinutes * 60_000 + (reservation.continuation ? rootGraceMinutes(root) * 60_000 : 0),
            reservation.continuation,
          )
        : new ToolError('ROOT_LIMIT', `Root ${rootHandle} has no remaining running time.`);
    }
    const effectiveBudgetMs = Math.min(callerRemainingMs, rootRemainingMs);
    let timeoutBound: TimeoutBound;
    if (rootRemainingMs < callerRemainingMs) {
      timeoutBound = reservation.continuation && rootBaseRemainingMs < callerRemainingMs ? 'root_grace' : 'root_remaining';
    } else {
      timeoutBound = hasExplicitTimeout ? 'timeout_ms' : 'async_default';
    }
    const budgetBound = { ms: effectiveBudgetMs, bound: timeoutBound } as const;

    // Owned by the task from the first Git read on, so cancellation and timeout_ms bound all of it.
    const budget = createExecutionBudget({
      totalBudgetMs: effectiveBudgetMs,
      parentSignal: controller.signal,
      clock,
    });
    const context = { abortSignal: budget.executionSignal, budget, timeoutMs: budget.remainingExecutionMs() };

    let writer: { file: string; token: string } | undefined;
    /** The worker's tree may still run: like the writer slot, its place in the root stays until this server ends. */
    let workerMayRun = false;
    let announce!: () => void;
    const running = new Promise<void>(resolve => {
      announce = resolve;
    });
    const logUnstored = () => process.stderr.write(`CoAgent8: task ${taskHandle} could not be recorded.\n`);
    const messages = start.role === 'delegate' ? createTaskMessages() : undefined;
    /** Writes of the record, one after another, so an earlier state never replaces a later one. */
    let writes: Promise<unknown> = Promise.resolve();
    const inOrder = <T>(write: () => Promise<T>): Promise<T> => {
      const next = writes.then(write);
      writes = next.catch(() => undefined);
      return next;
    };
    /** Changes the record and stores it with the messages as they are now; a failed write only delays them to the next. */
    const store = (update: Partial<DelegationTask> = {}, write: (record: DelegationTask) => Promise<unknown> = writeTask) => {
      if (!task) return Promise.resolve(undefined);
      const texts = (delivered: boolean) => (messages?.all() ?? []).filter(m => m.delivered === delivered).map(m => m.text);
      // Both lists are rebuilt, so one that became empty does not keep its stored entries.
      const { messages: _delivered, queuedMessages: _queued, ...rest } = task;
      const delivered = [...(start.taskMetadata?.messages ?? []), ...texts(true)];
      const queued = texts(false);
      const requests = (messages?.all() ?? []).flatMap(m => m.requestKey ?? []);
      const record: DelegationTask = {
        ...rest,
        ...update,
        ...(delivered.length ? { messages: delivered } : {}),
        ...(queued.length ? { queuedMessages: queued } : {}),
        ...(requests.length ? { messageRequests: requests } : {}),
      };
      task = record;
      return inOrder(() => write(record));
    };
    /** The result, kept for a crash before the release; a failure only delays it to the final record. */
    const storeResult = async (result: DelegationTask['result']) => {
      await store({ result }).catch(logUnstored);
    };
    /** The session as the task leaves it, or null: a failed read costs only what the session would have told. */
    const sessionAtEnd = (sessionHandle: string) => {
      try {
        return getSession(sessionHandle);
      } catch (err) {
        process.stderr.write(
          `CoAgent8: the session of task ${taskHandle} could not be read at its end: ${redactDiagnostic((err as Error).message, 512)}\n`,
        );
        return null;
      }
    };
    /** Whether the final state was stored; a reader cannot learn the end when it was not. */
    let finalStored = false;
    /** Never rejects: a waiter must learn the end, and nobody awaits this but the shutdown. */
    const finish = async (update: Pick<DelegationTask, 'state' | 'result' | 'sessionHandle' | 'review' | 'resumeAfter'>) => {
      if (!task) return;
      // A review's CLI session can belong to its copy of the change, which is gone.
      const session = start.role !== 'review' ? sessionAtEnd(update.sessionHandle) : null;
      const native = session?.threadId
        ? { nativeSessionId: session.threadId, projectInstructionsHash: session.projectInstructionsHash ?? null }
        : {};
      await store({ ...update, ...native, finishedAt: new Date().toISOString() }, async record => {
        finalStored = await writeFinalTask(record);
      });
      if (!finalStored) logUnstored();
    };
    /** Never rejects either: the root's books must not hide how the task ended. */
    const closeInRoot = async () => {
      if (!task) return refund();
      if (workerMayRun) return;
      // A lock held by another reservation can time out once; a root that stays unwritable refuses every reservation anyway.
      for (let attempt = 1; ; attempt++) {
        try {
          await endRootTask(rootHandle, taskHandle, elapsedMs());
          return;
        } catch (err) {
          if (attempt >= ROOT_END_ATTEMPTS) {
            process.stderr.write(`CoAgent8: root ${rootHandle} was not updated: ${redactDiagnostic((err as Error).message, 512)}\n`);
            return;
          }
          await new Promise(resolve => setTimeout(resolve, ROOT_END_RETRY_MS));
        }
      }
    };
    let watchFailures = 0;
    let watchTicks = 0;
    let touching = false;
    const watch = setInterval(() => {
      // Notes the task as running once a minute, so a crash of this server stops its time near the crash.
      if (++watchTicks % ROOT_SEEN_TICKS === 0 && !touching) {
        touching = true;
        touchRootTask(rootHandle, { taskHandle, elapsedMs: elapsedMs() })
          .catch(err =>
            process.stderr.write(`CoAgent8: root ${rootHandle} was not updated: ${redactDiagnostic((err as Error).message, 512)}\n`),
          )
          .finally(() => {
            touching = false;
          });
      }
      try {
        const root = readRoot(rootHandle);
        watchFailures = root ? 0 : watchFailures + 1;
        if (root?.state === 'cancelled') controller.abort();
      } catch {
        // A rename by another process can fail one read on Windows; only repeated failures count.
        watchFailures++;
      }
      if (watchFailures >= ROOT_WATCH_FAILURES) controller.abort();
    }, ROOT_WATCH_MS);
    watch.unref();

    const registeredSessions = new Set<string>();
    let resolveOutcomeStored!: (stored: boolean) => void;
    const outcomeStored = new Promise<boolean>(resolve => {
      resolveOutcomeStored = resolve;
    });
    const taskEntry: ActiveDelegationEntry = {
      controller,
      settled: outcomeStored,
      workspace: start.cwd,
      ...(messages
        ? {
            accept: async (text: string, requestKey?: string) => {
              const requests = messages.all().flatMap(message => message.requestKey ?? []);
              if (requestKey && isRepeatedMessage(requests, requestKey)) {
                return messages.all().find(message => message.requestKey === requestKey)?.steered ? 'steered' : 'queued';
              }
              const refusal = taskMessageRefusal(
                start.taskMetadata?.originalTask,
                [...(start.taskMetadata?.messages ?? []), ...messages.all().map(message => message.text)],
                text,
              );
              if (refusal) throw new ToolError('INPUT_LIMIT', refusal);
              const message = messages.push(text, requestKey);
              if (!message) return undefined;
              await store().catch(logUnstored);
              const steered = await messages.steer(message, () => void store().catch(logUnstored));
              return steered ? 'steered' : 'queued';
            },
          }
        : {}),
    };

    const onTurnStart: NonNullable<TaskOptions['onTurnStart']> = async turn => {
      if (task) {
        // A later backend turn, such as a fix round or a loop review, charges its call in the root and tracks its session.
        await reserveRootCall(rootHandle, taskHandle, turn.sessionHandle);
        if (!registeredSessions.has(turn.sessionHandle)) {
          registeredSessions.add(turn.sessionHandle);
          delegationBySession.set(turn.sessionHandle, taskEntry);
        }
        return;
      }
      const callerSession = process.env.CLAUDE_CODE_SESSION_ID;
      const metadata = start.taskMetadata;
      const initial: DelegationTask = {
        schemaVersion: 1,
        taskHandle,
        state: 'running',
        role: start.role,
        workspace: start.cwd,
        sessionHandle: turn.sessionHandle,
        backend: turn.backend,
        model: turn.model,
        serverPid: process.pid,
        serverIdentity: ownProcessIdentity(),
        startedAt: new Date().toISOString(),
        ...(callerSession ? { callerSession } : {}),
        ...(fingerprint ? { requestFingerprint: fingerprint } : {}),
        rootHandle,
        ...(reservation.parentTask ? { parentTask: reservation.parentTask } : {}),
        depth: reservation.depth,
        ...(start.scope.length ? { scope: start.scope } : {}),
        ...(start.checks?.length ? { checks: [...start.checks] } : {}),
        ...(metadata?.loop !== undefined ? { loop: metadata.loop } : {}),
        ...(metadata?.originalTask !== undefined ? { originalTask: metadata.originalTask } : {}),
        ...(metadata?.reviewRequest ? { reviewRequest: metadata.reviewRequest } : {}),
        ...(metadata?.messages?.length ? { messages: [...metadata.messages] } : {}),
        ...(metadata?.continues ? { continues: metadata.continues } : {}),
        ...(turn.reasoningEffort ? { reasoningEffort: turn.reasoningEffort } : {}),
        ...(metadata?.outputPriceBelow !== undefined ? { outputPriceBelow: metadata.outputPriceBelow } : {}),
        ...(hasExplicitTimeout ? { requestedTimeoutMs: start.args.timeout_ms as number } : {}),
        timeoutMs: effectiveBudgetMs,
        timeoutBound,
      };
      // The last check before the turn: a root cancelled until now prevents it.
      await bindRootTask(rootHandle, taskHandle, turn.sessionHandle, writer);
      // A record that cannot be written fails the turn before it starts: nothing could be waited for.
      await writeTask(initial);
      task = initial;
      if (!registeredSessions.has(turn.sessionHandle)) {
        registeredSessions.add(turn.sessionHandle);
        delegationBySession.set(turn.sessionHandle, taskEntry);
      }
      delegationByTask.set(taskHandle, taskEntry);
      detachCallerAbort();
      announce();
    };
    const beforeRound = () => reserveRootCall(rootHandle, taskHandle);
    const endBackgroundActivity = beginServerActivity();
    const withUndelivered = (outcome: TaskExecutionResult): TaskExecutionResult => ({
      ...outcome,
      warnings: [...outcome.warnings, ...undeliveredWarnings(messages, finalState(outcome))],
    });
    let operation: ReturnType<BackgroundTaskStart['run']>;
    try {
      operation = start.run({
        signal: controller.signal,
        budget,
        context,
        onTurnStart,
        beforeRound,
        messages,
        onMessagesDelivered: async () => {
          await store().catch(logUnstored);
        },
        onWriter: held => {
          writer = held;
        },
        onTreeUnconfirmed: () => {
          workerMayRun = true;
        },
        onBaseline: baseline => {
          taskEntry.baseline = baseline;
        },
        // The evidence is stored while the writer is held; the state turns final after the release, so
        // a woken caller can start the next delegation at once.
        beforeRelease: outcome => storeResult(start.format(withUndelivered({ ...outcome, budgetBound }))),
      });
    } catch (err) {
      endBackgroundActivity();
      throw err;
    }
    const settled: Promise<{ outcome: TaskExecutionResult } | { error: unknown }> = operation.then(
      async outcome => {
        const boundedOutcome = withUndelivered({ ...outcome, budgetBound });
        // Formatted again: a failed release adds its warning after the first copy was stored.
        // Its place in the root goes first, like the writer: a woken caller can start the next task at once.
        await closeInRoot();
        const state = finalState(boundedOutcome);
        // The session may know the reset time from an earlier limit when this error names none.
        const resumeAfter =
          state === 'rate_limited'
            ? resumeAfterLimit(
                boundedOutcome.result.error,
                boundedOutcome.sessionHandle ? sessionAtEnd(boundedOutcome.sessionHandle)?.resumeAfter : undefined,
              )
            : undefined;
        await finish({
          state,
          ...(resumeAfter ? { resumeAfter } : {}),
          result: start.format(boundedOutcome),
          sessionHandle: boundedOutcome.sessionHandle ?? task?.sessionHandle ?? '',
          ...(boundedOutcome.review ? { review: boundedOutcome.review } : {}),
        });
        return { outcome: boundedOutcome };
      },
      async (err: unknown) => {
        const message = redactDiagnostic((err as Error).message, 1024);
        const roleLabel = start.role === 'review' ? 'review' : start.role === 'consult' ? 'consult' : 'delegation';
        const ended = thrownState(err, Date.now());
        const undelivered = undeliveredWarnings(messages, ended.state).map(warning => `\nWarning: ${warning}`);
        await closeInRoot();
        await finish({
          ...ended,
          result: { text: `The ${roleLabel} failed: ${message}${undelivered.join('')}`, isError: true },
          sessionHandle: task?.sessionHandle ?? '',
        });
        return { error: err };
      },
    );
    activeDelegations.set(settled, { controller, rootHandle });
    void settled.then(
      () => {
        endBackgroundActivity();
        resolveOutcomeStored(finalStored);
      },
      () => {
        endBackgroundActivity();
        resolveOutcomeStored(finalStored);
      },
    );
    void settled.then(() => {
      activeDelegations.delete(settled);
      if (delegationByTask.get(taskHandle) === taskEntry) delegationByTask.delete(taskHandle);
      clearInterval(watch);
      // Only its own entry: a newer task in the same session may have registered meanwhile.
      for (const sessionHandle of registeredSessions) {
        if (delegationBySession.get(sessionHandle) === taskEntry) delegationBySession.delete(sessionHandle);
      }
      budget.dispose();
    });

    await Promise.race([running, settled]);
    detachCallerAbort();
    if (task) return { task };
    const ended = await settled;
    await rollback();
    if ('error' in ended) throw ended.error;
    return { outcome: ended.outcome };
  } catch (err) {
    if (!task) await rollback();
    throw err;
  }
}
