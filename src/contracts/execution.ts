/**
 * Shared execution options and execution result contracts.
 *
 * @packageDocumentation
 */

import type { ProviderId } from './provider.js';
import type { AdapterEvent, TerminalStatus, TokenUsage } from './conversation.js';
import type { ExecutionError } from './error.js';
import type { ProjectProfileSummary, ResolvedProjectProfile } from './project-profile.js';

/**
 * Monotonic clock returning time in milliseconds.
 */
export type MonotonicClock = () => number;

/**
 * A discrete span recorded during execution.
 */
export interface PhaseSpan {
  readonly name: string;
  readonly startMs: number;
  readonly endMs?: number;
  readonly durationMs?: number;
}

/**
 * Trace record summarizing wall-clock execution time and phase breakdowns.
 */
export interface ExecutionTrace {
  readonly totalDurationMs: number;
  readonly phases: Record<string, number>;
  readonly spans?: readonly PhaseSpan[];
}

/**
 * Minimal timing tracer interface for recording phase spans.
 */
export interface TimingTracer {
  startPhase(name: string): { end(): void };
}

/**
 * Observer callback for execution timing events, including early failures.
 */
export type TimingObserver = (trace: ExecutionTrace) => void;

/**
 * Execution metadata collected across the turn lifecycle.
 *
 * @remarks
 * Under the honest timing lifecycle (`EXEC-001-T11c`), {@link durationMs} represents total
 * wall-clock duration from root call entry (including preparation, consent, acquisition, execution,
 * and finalization/teardown overruns) to completion or failure, maintaining backward compatibility.
 * {@link totalMs} is an explicit alias for total wall-clock duration. Discrete phase durations are
 * detailed in {@link phases}.
 */
export interface ExecutionMeta {
  turn: number;
  toolCount: number;
  /** Total elapsed wall-clock call duration in milliseconds from entry to return or error. */
  durationMs: number;
  historyAvailable: boolean;
  /** Breakdown of wall-clock duration in milliseconds by execution phase. */
  phases?: Record<string, number>;
  /** Explicit total elapsed wall-clock call duration in milliseconds. */
  totalMs?: number;
}

/**
 * Neutral execution outcome returned by the execution controller.
 * Contains all evidence required by transport adapters without MCP formatting.
 */
/** What a turn's tokens would cost at list price, and which list says so. It is not a bill. */
export interface EstimatedCost {
  usd: number;
  /** Where the list came from and when it was read. */
  source: string;
}

/**
 * The list price of the model a turn ran, from an exact price-list match (`AX-001g`).
 * @remarks USD per million tokens; `null` when the list states none. A list price is not
 * what a subscription CLI bills; it only states what the tokens would cost at that price.
 */
export interface ListPrice {
  /** The model the price belongs to; a result of another model gets no list price. */
  model: string;
  inputUsdPerMTok: number | null;
  cachedInputUsdPerMTok: number | null;
  /** Cache writes kept for minutes. */
  cacheWriteUsdPerMTok: number | null;
  /** Cache writes kept for an hour. */
  cacheWriteLongUsdPerMTok: number | null;
  /** The prompt size in tokens from which other prices apply; null for one price, 0 when unknown. */
  tieredFromInputTokens: number | null;
  outputUsdPerMTok: number | null;
  /** Where the list came from and when it was read (`openrouter 2026-10-19`). */
  source: string;
}

/** Server-derived review verdict of a turn or task (`#284`). */
export type ReviewVerdict = 'READY' | 'BLOCKED' | 'NOT_RUN' | 'NOT_APPLICABLE';

/** A finished round of a review task that a message gave a further one (#494). */
export interface EarlierReviewRound {
  output: string;
  /** The session's turn that answered. */
  turn: number;
  /** The server's verdict of that round. */
  review?: TaskExecutionResult['review'];
}

export interface TaskExecutionResult {
  isError: boolean;
  provider: ProviderId | null;
  /** Raw adapter result; downstream presentation layers (e.g. MCP) are responsible for credential redaction before display. */
  result: TerminalExecutionResult;
  /** Answers of the same task's earlier turns, when a message gave it a further one (#330). */
  earlierOutput?: string;
  /** The earlier rounds of the same review task, the newest first; `review` and `result` are the last round's. */
  earlierRounds?: readonly EarlierReviewRound[];
  /** The session of the completed review that answered this request without a turn. */
  repeatOf?: string;
  sessionHandle: string | null;
  meta: ExecutionMeta;
  warnings: string[];
  price?: string;
  /** List price of the model, when the price list matched it exactly. */
  listPrice?: ListPrice;
  review?: {
    verdict: ReviewVerdict;
    reason?: string;
    /** Server-collected snapshot bound to this review, written into the formatted envelope (`#285`). */
    snapshot?: string;
    /** The answer is a complete judgement of the whole change, which stayed the same meanwhile (#477). */
    judgedWhole?: true;
  };
  /** What the server observed in the workspace around a `workspace-write` turn (`DELEGATE-001w`). */
  changes?: WorkspaceChanges;
  /** What the server-owned loop observed (`DELEGATE-001f2`). */
  loop?: LoopReport;
  /** Fixed trailing `RESULT` section extracted from a delegated worker's answer (`#288`). */
  resultSection?: string;
  /** Effective turn budget and which bound selected it for an asynchronous task. */
  budgetBound?: TaskBudgetBound;
  /** Active project profile resolved from the user's configuration (`#335`). */
  projectProfile?: ProjectProfileSummary;
}

/** Which limit bounded an asynchronous task's effective turn budget (`#246`). */
export type TimeoutBound = 'async_default' | 'timeout_ms' | 'root_remaining' | 'root_grace';

/** Effective turn budget in milliseconds and the bound that applied. */
export interface TaskBudgetBound {
  readonly ms: number;
  readonly bound: TimeoutBound;
}

/** Configurable turn timeout and event-stream line limits (`#246`, `#341`). */
export interface ExecutionLimits {
  /** Default total call budget for synchronous calls (`consult`, `review`, `delegate` with `mode: "sync"`). */
  syncDefaultMs: number;
  /** Maximum accepted `timeout_ms` for synchronous calls. */
  syncMaxMs: number;
  /** Default total call budget for asynchronous tasks (`mode: "async"`). */
  asyncDefaultMs: number;
  /** Maximum accepted `timeout_ms` for asynchronous tasks. */
  asyncMaxMs: number;
  /**
   * Maximum UTF-8 size in MiB for a single line of a backend turn's event stream (`#341`).
   * `null` turns the configured bound off (Node.js string length limits still apply).
   */
  maxEventLineMiB: number | null;
}

/** What the server observed of one check. */
export interface CheckResult {
  command: string;
  status: 'passed' | 'failed' | 'not_started' | 'timed_out' | 'cancelled';
  exitCode: number | null;
  durationMs: number;
  /** The redacted end of its output. */
  tail: string;
}

/** What the delegated tasks of one root may use together (#161). */
export interface RootLimits {
  /** Backend turns: first turns, fix rounds and review attempts of a loop. */
  maxCalls: number;
  /** Tasks running at once. */
  maxConcurrent: number;
  /** Tasks that may name one task as their parent. */
  maxChildren: number;
  /** Tasks in a chain of parents, the first level included. */
  maxDepth: number;
  /** Minutes of running time: the union of the tasks' intervals, idle time between calls not counted (#228). */
  maxMinutes: number;
  /** Minutes a continued session may run beyond `maxMinutes` to finish its task; 0 allows none. */
  graceMinutes: number;
}

/** Limits of a root when the user's configuration sets none. */
export const DEFAULT_ROOT_LIMITS: Readonly<RootLimits> = Object.freeze({
  maxCalls: 64,
  maxConcurrent: 8,
  maxChildren: 16,
  maxDepth: 3,
  maxMinutes: 240,
  graceMinutes: 60,
});

/** Highest value the configuration accepts for each limit. */
export const ROOT_LIMIT_BOUNDS: Readonly<RootLimits> = Object.freeze({
  maxCalls: 1000,
  maxConcurrent: 64,
  maxChildren: 256,
  maxDepth: 16,
  maxMinutes: 1440,
  graceMinutes: 240,
});

/** The last round of the server-owned loop of a delegated change. */
export interface LoopReport {
  outcome: 'passed' | 'checks_failed' | 'review_blocked' | 'review_failed' | 'worker_failed' | 'needs_input' | 'cancelled' | 'timed_out';
  /** Fix turns whose CLI may have run, however they ended. */
  fixRounds: number;
  /** The checks of the last round, up to the first that did not pass. */
  checks: CheckResult[];
  review?: { verdict: string; reason?: string; backend: ProviderId | null; model: string | null; sessionHandle: string | null };
  detail?: string;
}

/**
 * The access group of a session: `workspace-write` for delegate sessions, `read-only` for the
 * other roles. It decides which roles may continue a session (#210); every turn runs on the host
 * with the same tools (#211); earlier versions also ran the backend in this profile. Only the
 * server chooses it, never a call argument.
 */
export type ExecutionProfile = 'read-only' | 'workspace-write';

/** The kinds of turn the server runs (#209). */
export type TaskRole = 'consult' | 'review' | 'delegate';

/** Every {@link TaskRole}. */
export const TASK_ROLES: readonly TaskRole[] = Object.freeze(['consult', 'review', 'delegate']);

/** One changed path, relative to the workspace, as the server observed it. */
export interface ObservedChange {
  path: string;
  /** `added` and `deleted` compare presence; `modified` covers content, index or mode changes. */
  kind: 'added' | 'modified' | 'deleted';
}

/**
 * Workspace state the server compared before and after a `workspace-write` turn, separate
 * from what the backend reported. `unavailable` replaces the lists when a snapshot failed.
 */
export interface WorkspaceChanges {
  changed: ObservedChange[];
  /** Changed paths outside the call's scope. */
  outsideScope: string[];
  /**
   * The paths of `outsideScope` that another writer held during this turn. An annotation, not an
   * attribution: this worker may have changed them too, so they stay in the lists above.
   */
  possiblyOtherWriter?: string[];
  /** Changed paths that already had uncommitted changes before the turn. */
  dirtyBefore: string[];
  /** Commits between the HEAD before and after the turn, or a branch switch. */
  headMoved?: { before: string | null; after: string | null; commits: number; branchBefore: string | null; branchAfter: string | null };
  /** `git diff --stat` of each changed tracked path against HEAD after the turn, bounded. */
  diffStat?: string;
  /** More changed paths than were listed. */
  truncated: boolean;
  unavailable?: string;
}

/**
 * Output resulting from executing a prompt against a CLI adapter.
 */
export interface ExecutionResult {
  /** Whether execution failed or exited with an error. */
  isError: boolean;
  /** Bounded public answer or partial text; inspect truncated/status for completeness. */
  output: string;
  /** Optional error trace or failure message. */
  errorDetail?: string;
  /** Persistent conversation/thread identifier for multi-turn sessions. */
  threadId?: string | null;
  /** Process exit status code. */
  exitCode?: number | null;
  /** Legacy helpers may omit this; registered adapters require a terminal result. */
  status?: TerminalStatus;
  error?: ExecutionError;
  nativeSessionId?: string | null;
  signal?: NodeJS.Signals | null;
  /** The CLI of the turn was certainly never started; absent, it may have run. */
  notLaunched?: true;
  model?: string;
  truncated?: boolean;
  /**
   * The backend reported that the model stopped at its output length limit; `undefined`
   * when the backend reports no stop reason. A review cut off this way is never judged.
   */
  lengthLimited?: boolean;
  continuationAvailable?: boolean;
  usage?: TokenUsage;
  /** Observed tool/filesystem permission denials or policy rejections during execution. */
  denials?: Array<{ path?: string; operation?: string; reason?: string }>;
}

export interface TerminalExecutionResult extends ExecutionResult {
  status: TerminalStatus;
  truncated: boolean;
  continuationAvailable: boolean;
}

/**
 * Adds a message to the turn that is running (#330).
 * @param onDelivered - Called once the running turn took the message; being accepted is no delivery.
 * @returns Whether the CLI accepted the message; false when it refused it or the turn is over.
 */
export type SteerTurn = (text: string, onDelivered: () => void) => Promise<boolean>;

/**
 * Options configuring adapter execution.
 */
export interface ExecutionOptions {
  /** Runs before a further turn the adapter itself starts; a refusal means that turn does not run. */
  beforeExtraTurn?: () => Promise<void>;
  /** Told how to add a message to the turn, once it runs, by an adapter whose CLI can (#330). */
  onSteerable?: (steer: SteerTurn) => void;
  /** Current working directory for CLI execution. */
  cwd?: string;
  /** Model override name. */
  model?: string;
  /** Reasoning effort level override. */
  reasoningEffort?: string;
  /** Cancellation signal for interrupting execution. */
  abortSignal?: AbortSignal;
  /** Real-time progress callback. */
  onProgress?: (info: { message?: string; percent?: number }) => void;
  /** Existing thread or session ID for resuming multi-turn conversation. */
  threadId?: string | null;
  /**
   * Backend process-phase budget in milliseconds.
   * @remarks
   * Under the complete-call budget contract (`EXEC-001-T07`, `EXEC-001-T11a`), this receives the remaining
   * monotonic execution time (`budget.remainingExecutionMs()`) from the complete-call budget after Git collection,
   * preparation, and consent phases. Defaults to remaining execution time under {@link DEFAULT_EXECUTION_TIMEOUT_MS} (900,000 ms minus teardown allowance and early phases) when no caller budget is specified.
   */
  timeoutMs?: number;
  nativeSessionId?: string | null;
  onEvent?: (event: AdapterEvent) => void;
  /** A result counts only from a turn that ended by itself, as a review needs. */
  requireCompleteTurn?: boolean;
  /** Paths a `workspace-write` turn may change, relative to the workspace; empty means all. */
  writeScope?: readonly string[];
  /** Immutable resolved project profile from the user's configuration (`#335`). */
  projectProfile?: ResolvedProjectProfile;
}

/**
 * Default total execution timeout in milliseconds (15 minutes).
 */
export const DEFAULT_EXECUTION_TIMEOUT_MS = 900_000;

/**
 * Default total diagnostic timeout in milliseconds (60 seconds).
 * Bounds one doctor call (health or models), 3 s of it reserved for teardown.
 */
export const DEFAULT_DIAGNOSTIC_TIMEOUT_MS = 60_000;

/**
 * Default process termination grace period in milliseconds before SIGKILL (3 seconds).
 */
export const DEFAULT_TEARDOWN_GRACE_MS = 3_000;

/**
 * Longest time the check of a review's snapshot after a turn may take from the execution time (#460).
 * A hanging Git must not use up a call of hours, and a check that needs more than a minute is unusual.
 */
export const MAX_SNAPSHOT_CHECK_MS = 60_000;

/**
 * Minimum allowable execution timeout in milliseconds (100 ms).
 */
export const MIN_EXECUTION_TIMEOUT_MS = 100;

/**
 * Maximum allowable execution timeout in milliseconds for synchronous calls (30 minutes).
 */
export const MAX_EXECUTION_TIMEOUT_MS = 1_800_000;

/**
 * Default execution timeout in milliseconds for asynchronous tasks (60 minutes).
 */
export const DEFAULT_ASYNC_TIMEOUT_MS = 3_600_000;

/**
 * Maximum allowable execution timeout in milliseconds for asynchronous tasks (4 hours).
 */
export const MAX_ASYNC_TIMEOUT_MS = 14_400_000;

/**
 * Default upper bound in MiB for a single line of a backend turn's event stream (`#331`, `#341`).
 */
export const DEFAULT_MAX_EVENT_LINE_MIB = 16;

/**
 * Maximum configurable value in MiB for `limits.maxEventLineMiB` (`#341`).
 * 511 MiB of UTF-8 always fits one JavaScript string (`buffer.constants.MAX_STRING_LENGTH`
 * is `2^29 - 24` characters on 64-bit Node 24 and later).
 */
export const MAX_EVENT_LINE_MIB = 511;

/** Default turn timeout and event-stream line limits when the user's configuration sets none. */
export const DEFAULT_EXECUTION_LIMITS: Readonly<ExecutionLimits> = Object.freeze({
  syncDefaultMs: DEFAULT_EXECUTION_TIMEOUT_MS,
  syncMaxMs: MAX_EXECUTION_TIMEOUT_MS,
  asyncDefaultMs: DEFAULT_ASYNC_TIMEOUT_MS,
  asyncMaxMs: MAX_ASYNC_TIMEOUT_MS,
  maxEventLineMiB: DEFAULT_MAX_EVENT_LINE_MIB,
});

/** Minimum and maximum values accepted in `config.limits` (`maxEventLineMiB` also accepts `null`). */
export const EXECUTION_LIMIT_BOUNDS: Readonly<Record<keyof ExecutionLimits, { readonly min: number; readonly max: number }>> =
  Object.freeze({
    syncDefaultMs: Object.freeze({ min: MIN_EXECUTION_TIMEOUT_MS, max: 3_600_000 }),
    syncMaxMs: Object.freeze({ min: MIN_EXECUTION_TIMEOUT_MS, max: 3_600_000 }),
    asyncDefaultMs: Object.freeze({ min: MIN_EXECUTION_TIMEOUT_MS, max: 86_400_000 }),
    asyncMaxMs: Object.freeze({ min: MIN_EXECUTION_TIMEOUT_MS, max: 86_400_000 }),
    maxEventLineMiB: Object.freeze({ min: 1, max: MAX_EVENT_LINE_MIB }),
  });

/**
 * Status indicating whether an execution budget is actively running or stopped.
 */
export type BudgetStatus = 'active' | 'caller_aborted' | 'timed_out';

/**
 * Options configuring execution budget initialization.
 */
export interface ExecutionBudgetOptions {
  /** Total call budget in milliseconds. Must be a finite positive number. */
  totalBudgetMs?: number;
  /** Reserved finite teardown allowance in milliseconds. Defaults to {@link DEFAULT_TEARDOWN_GRACE_MS}. */
  teardownAllowanceMs?: number;
  /** Optional monotonic clock returning milliseconds; defaults to performance.now. */
  clock?: MonotonicClock;
  /** Optional parent abort signal from the caller or host. */
  parentSignal?: AbortSignal;
}

/**
 * Monotonic budget contract tracking execution deadlines and distinguishing timeouts from caller aborts.
 */
export interface ExecutionBudget {
  /** Start time in monotonic milliseconds. */
  readonly startedAtMs: number;
  /** Total budget duration in milliseconds. */
  readonly totalBudgetMs: number;
  /** Finite cleanup allowance duration in milliseconds. */
  readonly teardownAllowanceMs: number;
  /** Absolute monotonic deadline for the complete call including cleanup. */
  readonly deadlineMs: number;
  /** Monotonic deadline for primary execution before entering teardown. */
  readonly executionDeadlineMs: number;
  /** Remaining wall-clock time for the complete call in milliseconds, clamped to zero. */
  remainingTotalMs(): number;
  /** Remaining wall-clock time for the primary execution phase in milliseconds, clamped to zero. */
  remainingExecutionMs(): number;
  /** Remaining wall-clock time allocated for teardown in milliseconds, strictly bounded. */
  remainingTeardownMs(): number;
  /** Whether the primary execution deadline has been reached or exceeded. */
  isExecutionExpired(): boolean;
  /** Whether the total call deadline has been reached or exceeded. */
  isTotalExpired(): boolean;
  /** Whether the budget was cancelled by the caller host signal. */
  isCallerAborted(): boolean;
  /** Whether the budget has timed out due to deadline expiration. */
  isTimedOut(): boolean;
  /** Current lifecycle status of the budget. */
  status(): BudgetStatus;
  /** Reason why the budget stopped being active, or undefined if still active. */
  abortReason(): unknown;
  /** Abort signal that fires when primary execution deadline expires or parent signal aborts. */
  readonly executionSignal: AbortSignal;
  /** Abort signal that fires when absolute call deadline expires or parent signal aborts. */
  readonly teardownSignal: AbortSignal;
  /** Releases all scheduled timers and event listeners associated with this budget. */
  dispose(): void;
  /** Elapsed wall-clock time in milliseconds since budget instantiation. */
  elapsedMs?(): number;
}

/**
 * Cancellation and deadline context for backend observation reads (`EXEC-001-T08`).
 *
 * @remarks
 * Encapsulates per-waiter cancellation and deadline semantics for non-turn backend
 * reads (probes, model catalogs, observed models, quota inspection, and inherited tools).
 * Distinct from turn-level {@link ExecutionOptions}.
 */
export interface BackendReadContext {
  /** Optional cancellation signal for interrupting the observation read. */
  abortSignal?: AbortSignal;
  /** Optional operation-level timeout in milliseconds. */
  timeoutMs?: number;
  /** Optional complete-call execution budget handle if available. */
  budget?: ExecutionBudget;
  /** Optional execution budget phase indicating whether execution or teardown allowance applies. */
  phase?: 'execution' | 'teardown';
}
