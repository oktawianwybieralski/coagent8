/**
 * Shared execution controller orchestrating CLI adapter lifecycles, sessions, and events.
 *
 * @remarks
 * ## Lifecycle & Architecture Contract
 * - **Provider Resolution & Policy Governance**: Dynamically resolves the active CLI backend
 *   via `resolveBackend` (Codex, agy / Gemini CLI, or Claude Code). The user's own rule for a model
 *   decides first, whatever it costs: allowed, ask or denied. Without a rule, a model whose price is
 *   high, unknown or approximate, requested or the backend's default, runs only after the user
 *   approves it through {@link ConsentPrompt}; without approval the turn fails with `POLICY_DENIED`.
 * - **Price Limit** (`AX-002`): `output_price_below` is checked for the concrete model, separately
 *   from consent, before the user is asked and again right before the session is acquired;
 *   a model without a verified price below the limit fails with `PRICE_LIMIT`, never
 *   replaced by another. Without a named model, routing and selection choose one that meets it.
 * - **Turn Mutual Exclusion & Lease Tokens**: Sessions are acquired with unique turn tokens
 *   (`acquireAndResolveSession`). A single session handle cannot execute concurrent turns; attempts
 *   receive `SESSION_BUSY`.
 * - **Streaming Events & Best-Effort Archive**: Emits normalized `AdapterEvent` updates to an append-only
 *   `HistoryWriter` flushed periodically every 250ms and finalized on `turn_finished`.
 * - **Progress Heartbeats**: Reports granular activity updates (`onProgress`).
 *   If no events arrive within 10 seconds, background heartbeats notify the orchestrator with
 *   elapsed seconds and active phase.
 * - **Defensive Protocol Validation**: Validates adapter terminal results (`TerminalExecutionResult`).
 *   Contradictory or missing results fail and their output is discarded, with the adapter's own error
 *   or, without one, `PROTOCOL_ERROR`.
 * - **State Envelope Gate Enforcement**: Evaluates review-only reported verdicts
 *   via evaluateStateEnvelopeGate, returning structured review evaluation in TaskExecutionResult.
 *   The review handler supplies completeness, snapshot identity and check requirements;
 *   this does not independently prove a model's PASS claim or release artifact hashes.
 * - **Timing Scope**: Single monotonic execution budget wraps the complete task lifecycle
 *   (Git collection, preparation, consent, session acquisition, CLI execution, and teardown).
 *   The adapter receives the monotonic remaining time, not a static process timeout.
 *
 * @packageDocumentation
 */

import { randomUUID } from 'node:crypto';
import { DEFAULT_ANSWER_LANGUAGE, loadConfigSnapshot, resolveEventLineLimitBytes } from '../config.js';
import {
  acquireAndResolveSession,
  releaseSessionTurn,
  updateSession,
  pruneExpiredSessions,
  setExecutionCanceller,
  assertSessionNotExpired,
  findCompletedReview,
  hashReviewInstructions,
  getSession,
  isRecordedProcessAlive,
  roleProfile,
  type CancelOutcome,
} from '../sessions/session.js';
import { MAX_REVIEW_REASON_CHARS } from '../sessions/session-record.js';
import { createHistoryWriter } from '../sessions/history/index.js';
import { sweepAsHousekeeping } from '../sessions/record-sweep.js';
import { openState } from '../sessions/state.js';
import { redactDiagnostic, redactCredentialFormats } from '../security/redaction.js';
import { truncateToByteLength, BufferLimitError } from './runtime/stream.js';
import { combineSignals } from '../storage/lock.js';
import { isValidModelIdentifier } from '../models/identifier.js';
import type { ExecutionOptions, ExecutionResult, TerminalExecutionResult } from '../backends/types.js';
import {
  ToolError,
  errorCodeOf,
  terminalStatusOf,
  type AdapterEvent,
  type ProviderId,
  type ResolvedProjectProfile,
  type TaskRole,
} from '../contracts/index.js';
import { toProjectProfileSummary } from '../workspace/project-profile.js';
import { planProjectInstructions, sessionInstructionHashUpdate } from './project-instructions.js';
import { recordQuotaCooldown, resetQuotaCooldown } from '../backends/availability.js';
import { recordTurnSuccess } from '../backends/probe-cache.js';
import { jobHelperDisappeared, jobHelperProblem } from './job-helper.js';
import { createExecutionBudget } from './runtime/budget.js';
import { parseResetTimestamp, resumeAfterLimit } from '../backends/rate-limit.js';
import { stripAnsi } from './cli-output.js';
import { evaluateStateEnvelopeGate, notRunReason, type ReviewGateContext, type StateEnvelopeEvaluation } from '../review/index.js';
import type {
  TaskExecutionResult,
  ExecutionMeta,
  TimingObserver,
  MonotonicClock,
  ExecutionTrace,
  ExecutionBudget,
  BackendReadContext,
} from '../contracts/execution.js';
import { createPhaseTracker } from './runtime/timing.js';
import { withTurnEnvironmentOptions } from './nested-turn.js';
import {
  prepareTask,
  type ExecutionRequest,
  type ConsentPrompt,
  type PreparedTask,
  type PrepareTaskOptions,
  type ConfirmConsentOptions,
  type ConfirmConsentResult,
} from './preparation.js';

export type {
  TaskExecutionResult,
  ExecutionMeta,
  TimingObserver,
  MonotonicClock,
  ExecutionTrace,
  ExecutionRequest,
  ConsentPrompt,
  PreparedTask,
  PrepareTaskOptions,
  ConfirmConsentOptions,
  ConfirmConsentResult,
};

/** Per-call options of {@link executeTask} set by the server and tool handlers, never by tool arguments. */
/** What is known when a backend turn is about to start. */
export interface TurnStart {
  sessionHandle: string;
  backend: string;
  model: string | null;
  /** Explicit reasoning effort passed by the caller or kept by the session (#330). */
  reasoningEffort?: string;
  /** The effort the turn runs with, an explicit or a default one, when it is known. */
  effort?: string;
}

export interface TaskOptions {
  /** Called once when consent and session acquisition passed and the backend turn starts. */
  onTurnStart?: (start: TurnStart) => Promise<void> | void;
  /** Runs before a further turn the adapter itself starts within this one. */
  beforeExtraTurn?: () => Promise<void>;
  /** Told how to add a message to the running turn, when its CLI can take one (#330). */
  onSteerable?: ExecutionOptions['onSteerable'];
  /** Gate review results on the State Envelope. */
  requireEnvelope?: boolean;
  /** Notices added to the result, such as a deprecated tool name. */
  warnings?: string[];
  /** Absent when the client cannot ask the user; a model that needs approval is then refused. */
  askConsent?: ConsentPrompt;
  /** Input binding supplied by the review handler. */
  reviewContext?: ReviewGateContext;
  /** Rechecks the workspace after the turn; a change or failed read blocks readiness. */
  verifyReviewSnapshot?: () => Promise<string | undefined>;
  /**
   * Collected review snapshot, label of its target and hash of the normalized `task`. With the resolved backend,
   * model and effective reasoning effort they identify the request: an equal completed review in
   * this workspace answers without a model turn (`AX-007c`, `#268`, `#307`).
   */
  reviewIdentity?: {
    snapshot: string;
    scope: string;
    instructionsHash?: string;
    reviewerChecks?: 'none' | 'run';
    projectProfileCommit?: string;
    projectProfileHash?: string;
  };
  /** Runs the turn also when an equal completed review exists: a message asked for another round (#494). */
  reviewAgain?: boolean;
  /** The model and effort are the ones a task ran with; see {@link PrepareTaskOptions.recordedSelection} (#330). */
  recordedSelection?: boolean;
  /**
   * Pre-resolved project profile from the original workspace (`null` when already checked and
   * none matched), passed by callers such as `review` before creating a snapshot copy (#335).
   */
  resolvedProjectProfile?: ResolvedProjectProfile | null;
  /** Optional observer callback receiving the timing trace, including on early errors. */
  onTiming?: TimingObserver;
  /** Optional custom monotonic clock for timing. */
  clock?: MonotonicClock;
  /** Optional existing phase tracker to compose spans into a single trace. */
  tracker?: import('./runtime/timing.js').PhaseTracker;
  /** Optional execution budget contract tracking call deadlines. */
  budget?: ExecutionBudget;
  /** Optional context for observation and read operations. */
  context?: BackendReadContext;
  /** Optional factory override to inject history writer errors or custom writers during tests. */
  createHistoryWriter?: (handle: string, workspace: string, provider: ProviderId, turnId: string) => ReturnType<typeof createHistoryWriter>;
  /** Optional hook to simulate failure immediately during turn registration. */
  simulateRegistrationFault?: () => void;
  /** Optional hook to simulate metadata update failure during finalization. */
  updateSession?: typeof updateSession;
  /** Optional hook to simulate lease release failure during finalization. */
  releaseSessionTurn?: typeof releaseSessionTurn;
  /** Paths a delegate turn may change, which its prompt and recovery name. */
  writeScope?: readonly string[];
  /**
   * The role of the turn, set by the runner. A new session records it, and a session continues
   * only in a role of the same access group (#210, #211); without a role the turn counts as a consult.
   */
  role?: TaskRole;
  /**
   * Directory the backend runs in when it is not the workspace, such as a snapshot of it. The
   * workspace still owns the session, its history and its locks (#210).
   */
  executionCwd?: string;
  /**
   * Set by the runner: whether the job helper could not confirm that the turn's process tree ended.
   * Such a turn warns, cannot judge a review READY and is not remembered as a completed review (#211).
   */
  treeUnconfirmed?: () => boolean;
  /** The job helper lookup that names why such a turn failed; replaceable by tests. */
  locateJobHelper?: () => string | undefined;
  /**
   * Strips repository-routing Git variables (`GIT_DIR`, `GIT_INDEX_FILE`, etc.) and sets
   * `GIT_NO_REPLACE_OBJECTS=1` in the backend turn's environment when running inside a snapshot copy.
   */
  isolateGitCopy?: boolean;
  /**
   * Starts a fresh native backend thread instead of resuming `session.threadId` (used when a
   * review continuation runs in a new snapshot directory whose path differs from the earlier turn's).
   * On a failed fresh turn, nothing changes in the session record.
   */
  freshNativeSession?: boolean;
  /**
   * Snapshot allocation directory name (`<key>-<id>`) for this turn, persisted alongside `threadId`
   * in the controller's post-turn session update under its turn lease.
   */
  snapshotName?: string;
}

const activeExecutionTasks = new Set<Promise<unknown>>();
const activeSessionAborts = new Map<string, { abort: () => void; wait: () => Promise<boolean> }>();
let taskCanceller: ((handle: string) => Promise<CancelOutcome> | CancelOutcome) | null = null;

/**
 * Registers the background-task canceller so cancelling one session of a multi-turn task
 * (such as a multi-part async review) stops the entire task controller cleanly.
 */
export function setTaskCanceller(canceller: ((handle: string) => Promise<CancelOutcome> | CancelOutcome) | null): void {
  taskCanceller = canceller;
}

/** What a result says when the job helper did not confirm that the turn's process tree ended (#211). */
export const UNCONFIRMED_TREE_WARNING =
  'The Windows job helper did not confirm that every process of this turn ended; one may still be running and change the workspace.';
/** Distinct adapter warnings carried into one result, such as denials; `priority` ones come first. */
export const MAX_ADAPTER_WARNINGS = 5;

/**
 * Cancels active CLI execution for a specific session handle, aborting the process tree
 * and any owning background task controller.
 *
 * @param handle - Session handle to abort.
 * @returns `none` when no turn of this handle runs here, `settled` when it ended within the timeout, `timed_out` otherwise.
 */
async function cancelSessionExecution(handle: string): Promise<CancelOutcome> {
  const entry = activeSessionAborts.get(handle);
  const taskPromise = taskCanceller ? Promise.resolve(taskCanceller(handle)) : Promise.resolve<CancelOutcome>('none');
  if (!entry) return taskPromise;
  entry.abort();
  const [settled, taskOutcome] = await Promise.all([entry.wait(), taskPromise]);
  if (!settled || taskOutcome === 'timed_out') return 'timed_out';
  return 'settled';
}
/** Composes session cancellation explicitly at the server/application lifecycle owner. */
export function composeExecutionCancellation(): void {
  setExecutionCanceller(cancelSessionExecution);
}

/**
 * Awaits settlement of all currently active background execution tasks.
 * Primarily used during graceful server shutdown.
 */
export async function waitForActiveExecutionTasks(): Promise<void> {
  await Promise.allSettled([...activeExecutionTasks]);
}

/**
 * Puts the answer language before a backend prompt. Without it a backend follows whatever the
 * workspace says, such as a rule to answer its owner in another language, which varies between
 * turns and can cost more tokens; its reader is the calling agent, not the user.
 * @param prompt - The backend prompt.
 * @param language - The configured language; `null` adds nothing, unset means the default.
 * @returns The prompt to send.
 */
export function withAnswerLanguage(prompt: string, language: string | null | undefined): string {
  if (language === null) return prompt;
  return [
    `[ANSWER LANGUAGE] You are answering another agent, which relays your answer to its user. Write your answer in ${language ?? DEFAULT_ANSWER_LANGUAGE}, whatever the workspace says about the user's language, unless the request below names a language. Files you edit keep the language of their project.`,
    prompt,
  ].join('\n');
}

/**
 * Executes a task through the unified controller pipeline.
 *
 * @param prompt - Internal prompt payload passed to the CLI adapter (e.g. system instructions + task).
 * @param publicInput - Clean, user-facing prompt recorded in public history.
 * @param args - Request parameters (backend, model, session handle, etc.).
 * @param cwd - Absolute canonical working directory for workspace isolation.
 * @param abortSignal - Optional caller abort signal.
 * @param onProgress - Optional MCP progress callback.
 * @param options - Execution formatting options (e.g. `requireEnvelope` for reviews).
 * @returns Neutral execution result containing all evidence and metadata.
 */
export async function executeTask(
  prompt: string,
  publicInput: string,
  args: ExecutionRequest,
  cwd: string,
  abortSignal?: AbortSignal | null,
  onProgress?: ((info: { message?: string }) => void) | null,
  options: TaskOptions = {},
): Promise<TaskExecutionResult> {
  const task = executeTaskInternal(prompt, publicInput, args, cwd, abortSignal, onProgress, options);
  activeExecutionTasks.add(task);
  try {
    return await task;
  } finally {
    activeExecutionTasks.delete(task);
  }
}

async function executeTaskInternal(
  prompt: string,
  publicInput: string,
  args: ExecutionRequest,
  cwd: string,
  abortSignal?: AbortSignal | null,
  onProgress?: ((info: { message?: string }) => void) | null,
  options: TaskOptions = {},
): Promise<TaskExecutionResult> {
  const isOwnedBudget = !options.budget && !options.context?.budget;
  const budget =
    options.budget ??
    options.context?.budget ??
    createExecutionBudget({
      totalBudgetMs: typeof args.timeout_ms === 'number' && Number.isFinite(args.timeout_ms) ? args.timeout_ms : undefined,
      parentSignal: abortSignal ?? undefined,
      clock: options.clock,
    });

  const executionContext: BackendReadContext = {
    ...options.context,
    abortSignal: combineSignals(options.context?.abortSignal, abortSignal, budget.executionSignal) ?? undefined,
    budget,
    timeoutMs: budget.remainingExecutionMs(),
  };

  const isOwnedTracker = !options.tracker;
  const tracker = options.tracker ?? createPhaseTracker({ clock: options.clock });
  const controllerSpans: Array<{ end: () => void }> = [];
  const startControllerPhase = (name: string) => {
    const handle = tracker.startPhase(name);
    controllerSpans.push(handle);
    return handle;
  };
  const closeControllerSpans = () => {
    for (const span of controllerSpans) {
      span.end();
    }
  };

  let traceEmitted = false;
  const observerWarnings: string[] = [];
  const recordObserverError = (err: unknown) => {
    let msg = 'Unknown observer error.';
    try {
      if (err instanceof Error) msg = err.message;
      else if (typeof err === 'string') msg = err;
      else msg = String(err);
    } catch {
      msg = 'Unstringifiable error thrown.';
    }
    const warningMsg = `Timing observer failed: ${redactDiagnostic(msg, 256)}`;
    if (!observerWarnings.includes(warningMsg)) {
      observerWarnings.push(warningMsg);
    }
  };

  let observerPromise: Promise<unknown> | undefined;
  const emitTrace = (): ExecutionTrace => {
    if (traceEmitted) return tracker.getTrace();
    traceEmitted = true;
    closeControllerSpans();
    const trace = isOwnedTracker ? tracker.complete() : tracker.getTrace();
    if (options.onTiming) {
      try {
        const ret: unknown = options.onTiming(trace);
        if (ret && typeof (ret as Promise<unknown>).catch === 'function') {
          observerPromise = (ret as Promise<unknown>).catch(recordObserverError);
        }
      } catch (err: unknown) {
        recordObserverError(err);
      }
    }
    return trace;
  };

  try {
    if (budget.isTimedOut() || budget.isExecutionExpired() || budget.remainingExecutionMs() <= 0) {
      throw new ToolError('TIMEOUT', `Execution deadline exceeded (${budget.totalBudgetMs} ms).`);
    }
    if (budget.isCallerAborted()) {
      throw new ToolError('ABORTED', 'Request cancelled before task preparation.');
    }

    const prepHandle = startControllerPhase('preparation');
    const configSnapshot = loadConfigSnapshot();
    const prepared = await prepareTask(args, cwd, {
      config: configSnapshot,
      abortSignal,
      budget,
      context: executionContext,
      // A review prompt is self-contained: a failed review with no native thread is retried in its session.
      allowFreshNativeThread: Boolean(options.reviewIdentity),
      profile: roleProfile(options.role ?? 'consult'),
      recordedSelection: options.recordedSelection,
      resolvedProjectProfile: options.resolvedProjectProfile,
    });
    prepHandle.end();

    // An unchanged repeat review costs no turn: the earlier server verdict for the same input
    // and reviewer stands (AX-007c). A failed lookup is reported and the review runs.
    const repeatWarnings: string[] = [];
    const reviewIdentity = options.reviewIdentity
      ? {
          ...options.reviewIdentity,
          instructionsHash: options.reviewIdentity.instructionsHash || hashReviewInstructions(''),
          reviewerChecks: options.reviewIdentity.reviewerChecks ?? 'none',
          model: prepared.model || null,
          reasoningEffort: prepared.effectiveReasoningEffort,
          ...(prepared.projectProfile
            ? {
                projectProfileCommit: prepared.projectProfile.commit,
                projectProfileHash: prepared.projectProfile.contentHash,
              }
            : {}),
        }
      : undefined;
    if (reviewIdentity && !options.reviewAgain) {
      let previous: ReturnType<typeof findCompletedReview> = null;
      try {
        previous = findCompletedReview(cwd, prepared.backend.id, reviewIdentity);
      } catch (error) {
        repeatWarnings.push(
          `Repeat-review check unavailable, so this review ran: ${redactDiagnostic(error instanceof Error ? error.message : 'Unknown error.', 256)}`,
        );
      }
      if (previous) {
        const trace = emitTrace();
        const totalMs =
          typeof budget.elapsedMs === 'function' ? Math.max(trace.totalDurationMs, budget.elapsedMs()) : trace.totalDurationMs;
        let explicitSession: ReturnType<typeof getSession> = null;
        if (prepared.previousSession) {
          try {
            const current = getSession(prepared.previousSession.sessionHandle, { workspace: cwd });
            if (current && current.backend === prepared.backend.id) {
              explicitSession = current;
            }
          } catch {
            explicitSession = null;
          }
        }
        const retainedHandle = explicitSession?.sessionHandle ?? previous.sessionHandle;
        const continuationAvailable = explicitSession
          ? !isRecordedProcessAlive(explicitSession.activePid, explicitSession.activePidIdentity) &&
            explicitSession.state === 'idle' &&
            Boolean(explicitSession.threadId)
          : previous.continuationAvailable;
        return {
          isError: false,
          provider: prepared.backend.id,
          result: {
            status: 'completed',
            isError: false,
            output: `No model turn: this request matches a completed review with complete coverage and input (same snapshot, target, task, reviewer checks, backend, model and reasoning effort) in session ${previous.sessionHandle}, completed ${previous.review.completedAt}. Its server verdict below still applies. Change the code, the target, the task or the reasoning effort, or choose another backend or model, to review again (incomplete or failed reviews can be retried).`,
            ...(prepared.model ? { model: prepared.model } : {}),
            truncated: false,
            continuationAvailable,
          },
          sessionHandle: retainedHandle,
          repeatOf: previous.sessionHandle,
          meta: { turn: 0, toolCount: 0, durationMs: totalMs, totalMs, historyAvailable: false, phases: trace.phases },
          warnings: [...(options.warnings || []), ...(prepared.backend.warnings || [])],
          review: { verdict: previous.review.verdict, ...(previous.review.reason ? { reason: previous.review.reason } : {}) },
          ...(prepared.projectProfile ? { projectProfile: toProjectProfileSummary(prepared.projectProfile) } : {}),
        };
      }
    }

    const consentHandle = startControllerPhase('consent');
    const {
      priceNote,
      listPrice,
      warnings: consentWarnings,
    } = await prepared.confirmConsent({
      askConsent: options.askConsent,
      abortSignal,
      budget,
      context: executionContext,
    });
    consentHandle.end();

    const backend = prepared.backend;
    const model = prepared.model;
    const reasoningEffort = prepared.reasoningEffort;

    if (!isValidModelIdentifier(model)) {
      throw new ToolError('INPUT_LIMIT', 'Invalid model identifier.');
    }

    // The configured default effort (#294) was resolved in preparation, before the rules and
    // consent; the session keeps only an explicit effort, so a later change applies to its next turn.
    const defaultReasoningEffort = prepared.defaultReasoningEffort;

    const sessionContext: BackendReadContext = {
      ...executionContext,
      abortSignal: combineSignals(executionContext.abortSignal, abortSignal, budget.executionSignal) ?? undefined,
      budget,
      timeoutMs: budget.remainingExecutionMs(),
    };

    const assertSessionContextNotExpired = (timing: 'before' | 'immediately after') => {
      const effectiveSignal = combineSignals(sessionContext.abortSignal, sessionContext.budget?.executionSignal);
      assertSessionNotExpired(effectiveSignal, sessionContext.budget, `session acquisition (${timing})`);
    };

    const acqHandle = startControllerPhase('acquisition');
    let acquired: Awaited<ReturnType<typeof acquireAndResolveSession>>;
    try {
      assertSessionContextNotExpired('before');
      // Opened apart from the sweep: state that cannot be used refuses the turn, a failed sweep does not.
      await openState({ abortSignal: sessionContext.abortSignal });
      await sweepAsHousekeeping('sessions', () => pruneExpiredSessions());
      assertSessionContextNotExpired('before');

      acquired = await acquireAndResolveSession(
        args.session_handle,
        backend.id,
        cwd,
        sessionContext,
        roleProfile(options.role ?? 'consult'),
        options.role,
      );
      if (!acquired.session) throw new ToolError('SESSION_BUSY', acquired.error ?? 'Session is busy executing another turn.');
    } catch (err) {
      acqHandle.end();
      throw err;
    }
    const session = acquired.session,
      handle = session.sessionHandle,
      token = session.turnToken!;

    let notifySettled!: () => void;
    const settled = new Promise<void>(resolve => {
      notifySettled = resolve;
    });
    const cancelController = new AbortController();
    let callerAbortListenerAdded = false;
    const onCallerAbort = () => cancelController.abort();
    let abortEntry: { abort: () => void; wait: () => Promise<boolean> } | undefined;
    let abortEntryRegistered = false;
    let turnReleased = false;
    let heartbeat: NodeJS.Timeout | undefined;
    let flushTimer: NodeJS.Timeout | undefined;
    let onBudgetAbort: (() => void) | undefined;
    let budgetAbortListenerAdded = false;

    try {
      assertSessionContextNotExpired('immediately after');

      if (abortSignal) {
        if (abortSignal.aborted) cancelController.abort();
        else {
          abortSignal.addEventListener('abort', onCallerAbort, { once: true });
          callerAbortListenerAdded = true;
        }
      }
      abortEntry = {
        abort: () => cancelController.abort(),
        wait: async () => {
          let timer: NodeJS.Timeout | undefined;
          try {
            return await Promise.race([
              settled.then(() => true),
              new Promise<boolean>(resolve => {
                timer = setTimeout(() => resolve(false), 5000);
              }),
            ]);
          } finally {
            clearTimeout(timer);
          }
        },
      };
      activeSessionAborts.set(handle, abortEntry);
      abortEntryRegistered = true;
      if (options.simulateRegistrationFault) {
        options.simulateRegistrationFault();
      }

      const writerFactory = options.createHistoryWriter ?? createHistoryWriter;
      const writer = writerFactory(handle, cwd, backend.id, randomUUID(), { context: sessionContext });
      acqHandle.end();

      const started = Date.now();
      let toolCount = 0,
        historyError: Error | undefined,
        sawPublicMessage = false;
      let lastEvent = Date.now();
      let lastPhase = 'Initialization';
      const adapterWarnings = new Set<string>();
      const priorityWarnings = new Set<string>();
      // The progress reporter redacts each message once, where it leaves for the client.
      const report = (message: string) => onProgress?.({ message });
      const receive = (event: AdapterEvent) => {
        if (event.type === 'user_message' || event.type === 'turn_started' || event.type === 'turn_finished') return;
        lastEvent = Date.now();
        if (event.type !== 'status') {
          try {
            writer.accept(event);
          } catch (err) {
            if (!historyError) historyError = err as Error;
          }
        }
        if (event.type === 'assistant_delta' || event.type === 'assistant_message') sawPublicMessage = true;
        if (event.type === 'tool_finished') {
          toolCount++;
          const name = event.name === 'command_execution' ? 'shell command' : event.name;
          report(`Completed: ${name} (${event.success ? 'success' : 'error'})`);
        } else if (event.type === 'tool_started') {
          const name = event.name === 'command_execution' ? 'shell command' : event.name;
          lastPhase = `Tool (${name})`;
          report(`Running: ${name}...`);
        } else if (event.type === 'status') {
          lastPhase = event.message;
          report(event.message);
        } else if (event.type === 'warning') {
          report(`Warning: ${event.message}`);
          const kept = event.priority ? priorityWarnings : adapterWarnings;
          if (kept.size < MAX_ADAPTER_WARNINGS) kept.add(event.message);
        } else if (event.type === 'error') {
          report(`Error: ${event.error.message}`);
        } else if (event.type === 'assistant_message') {
          lastPhase = 'Formulating response';
          report('Formulating response...');
        }
      };

      let result: TerminalExecutionResult;
      let backendRan = false;
      const doUpdateSession = options.updateSession ?? updateSession;
      const effectiveThreadId = options.freshNativeSession ? null : session.threadId;
      const isFreshNativeTurn = !effectiveThreadId;
      const instructionPlan = planProjectInstructions({
        isFreshNativeThread: isFreshNativeTurn,
        storedInstructionsHash: session.projectInstructionsHash,
        instructionsText: prepared.projectProfile?.instructionsText,
        delivery: backend.adapter.projectInstructionsDelivery ?? 'prompt',
      });
      const execHandle = startControllerPhase('execution');
      try {
        try {
          writer.accept({ type: 'turn_started' });
          writer.accept({ type: 'user_message', text: publicInput });
          await writer.flush();
        } catch (err) {
          historyError = err as Error;
        }
        heartbeat = setInterval(() => {
          const elapsedMs = Date.now() - lastEvent;
          if (elapsedMs >= 10000) {
            const totalElapsedSec = Math.floor((Date.now() - started) / 1000);
            report(`Operation in progress (${lastPhase}, ${totalElapsedSec}s elapsed)...`);
          }
        }, 5000);
        flushTimer = setInterval(() => {
          void writer.flush().catch(err => {
            if (!historyError) historyError = err;
          });
        }, 250);

        const remainingExecutionMs = budget.remainingExecutionMs();
        if (remainingExecutionMs <= 0 || budget.isExecutionExpired() || budget.isTimedOut()) {
          throw new ToolError('TIMEOUT', `Execution deadline exceeded (${budget.totalBudgetMs} ms).`);
        }
        if (budget.isCallerAborted()) {
          throw new ToolError('ABORTED', 'Request cancelled before CLI execution.');
        }

        onBudgetAbort = () => {
          cancelController.abort(
            budget.abortReason() ?? new ToolError('TIMEOUT', `Execution deadline exceeded (${budget.totalBudgetMs} ms).`),
          );
        };
        budgetAbortListenerAdded = false;
        if (budget.executionSignal.aborted) {
          cancelController.abort(
            budget.abortReason() ?? new ToolError('TIMEOUT', `Execution deadline exceeded (${budget.totalBudgetMs} ms).`),
          );
        } else {
          budget.executionSignal.addEventListener('abort', onBudgetAbort, { once: true });
          budgetAbortListenerAdded = true;
        }

        const effectivePrompt = instructionPlan.promptPrefix ? `${instructionPlan.promptPrefix}\n${prompt}` : prompt;
        const executionOptions: ExecutionOptions = {
          cwd: options.executionCwd ?? cwd,
          model,
          reasoningEffort,
          ...(defaultReasoningEffort ? { defaultReasoningEffort } : {}),
          maxEventLineBytes: resolveEventLineLimitBytes(configSnapshot.config),
          ...(backend.probe.version ? { cliVersion: backend.probe.version } : {}),
          nativeSessionId: effectiveThreadId,
          threadId: effectiveThreadId,
          timeoutMs: remainingExecutionMs,
          abortSignal: cancelController.signal,
          onEvent: receive,
          ...(options.writeScope ? { writeScope: options.writeScope } : {}),
          ...(options.beforeExtraTurn ? { beforeExtraTurn: options.beforeExtraTurn } : {}),
          ...(options.onSteerable
            ? {
                onSteerable: steer =>
                  options.onSteerable?.((text, onDelivered) =>
                    steer(text, () => {
                      try {
                        writer.accept({ type: 'user_message', text });
                      } catch (err) {
                        if (!historyError) historyError = err as Error;
                      }
                      onDelivered();
                    }),
                  ),
              }
            : {}),
          ...(options.requireEnvelope ? { requireCompleteTurn: true } : {}),
          ...(prepared.projectProfile ? { projectProfile: prepared.projectProfile } : {}),
        };
        // Model and effort are known before the answer, and a turn of a sync call has no other record.
        // Written before the start hook: the adapter is launched right after that returns.
        try {
          const effort = prepared.effectiveReasoningEffort;
          await doUpdateSession(
            handle,
            { turnRun: { turnToken: token, ...(model ? { model } : {}), ...(effort ? { effort } : {}) } },
            token,
          );
        } catch (err) {
          // A record for display only: the turn runs without it.
          process.stderr.write(
            `Warning: the model of the running turn was not recorded: ${redactDiagnostic((err as Error).message, 512)}\n`,
          );
        }
        await options.onTurnStart?.({
          sessionHandle: session.sessionHandle,
          backend: backend.id,
          model: model ?? null,
          ...(reasoningEffort ? { reasoningEffort } : {}),
          ...(prepared.effectiveReasoningEffort ? { effort: prepared.effectiveReasoningEffort } : {}),
        });
        backendRan = true;
        const runAdapter = () =>
          backend.adapter.execute(withAnswerLanguage(effectivePrompt, configSnapshot.config.answerLanguage), executionOptions);
        const raw: ExecutionResult = options.isolateGitCopy
          ? await withTurnEnvironmentOptions({ isolateGitCopy: true }, runAdapter)
          : await runAdapter();
        // Validate terminal results defensively, including adapters supplied at runtime.
        const validStatus = ['completed', 'failed', 'cancelled', 'timed_out'].includes(raw.status || '');
        const contradictory = raw.status === 'completed' && (raw.isError || !!raw.error);
        const protocolTrusted = validStatus && !contradictory;
        const error =
          raw.error ||
          (!validStatus || contradictory || (raw.status !== 'completed' && !raw.error)
            ? { code: 'PROTOCOL_ERROR' as const, message: 'Adapter returned a missing or inconsistent terminal result.', retryable: false }
            : undefined);
        if (Buffer.byteLength(raw.output || '') > 1024 * 1024) throw new BufferLimitError('Public response exceeds 1 MiB.');
        result = {
          ...raw,
          status: error && raw.status !== 'cancelled' && raw.status !== 'timed_out' ? 'failed' : raw.status || 'failed',
          isError: !!error || raw.status !== 'completed',
          error,
          truncated: !!raw.truncated,
          // Only a boolean is evidence of the stop reason; anything else means it was not reported.
          lengthLimited: typeof raw.lengthLimited === 'boolean' ? raw.lengthLimited : undefined,
          continuationAvailable:
            protocolTrusted &&
            !!raw.continuationAvailable &&
            !!(raw.nativeSessionId || raw.threadId || effectiveThreadId) &&
            error?.code !== 'SESSION_INVALID' &&
            error?.code !== 'SANDBOX_UNAVAILABLE',
          output: protocolTrusted ? redactCredentialFormats(raw.output || '') : '',
        };
      } catch (err) {
        const code = errorCodeOf(err);
        result = {
          isError: true,
          status: terminalStatusOf(code),
          output: '',
          error: { code, message: redactDiagnostic((err as Error).message), retryable: false },
          truncated: code === 'BUFFER_LIMIT',
          continuationAvailable: false,
        };
      } finally {
        execHandle.end();
        if (budgetAbortListenerAdded && onBudgetAbort) {
          budget.executionSignal.removeEventListener('abort', onBudgetAbort);
          budgetAbortListenerAdded = false;
        }
        if (heartbeat) {
          clearInterval(heartbeat);
          heartbeat = undefined;
        }
        if (flushTimer) {
          clearInterval(flushTimer);
          flushTimer = undefined;
        }
        if (callerAbortListenerAdded && abortSignal) {
          abortSignal.removeEventListener('abort', onCallerAbort);
          callerAbortListenerAdded = false;
        }
      }

      // A helper ended and removed under a turn leaves only the CLI's exit: name the cause first.
      // A cancelled or timed-out turn has its own.
      if (
        backendRan &&
        result.status === 'failed' &&
        result.error &&
        options.treeUnconfirmed?.() &&
        (await jobHelperDisappeared(budget.remainingTeardownMs(), { locate: options.locateJobHelper, clock: options.clock }))
      ) {
        const problem = jobHelperProblem('disappeared or was changed while this turn ran');
        result = { ...result, error: { ...result.error, message: `${problem} The CLI reported: ${result.error.message}` } };
      }

      const finHandle = startControllerPhase('finalization');
      const warnings: string[] = [
        ...(options.warnings || []),
        ...(backend.warnings || []),
        ...repeatWarnings,
        ...consentWarnings,
        ...prepared.effortWarnings,
        ...[...new Set([...priorityWarnings, ...adapterWarnings])].slice(0, MAX_ADAPTER_WARNINGS),
      ];
      const rawExecutionError = result.error;

      // Post-execution bookkeeping: session metadata (AUD-P1-3)
      try {
        const raw = result as ExecutionResult;
        const protocolTrusted = !result.error || result.error.code !== 'PROTOCOL_ERROR';
        const turnSucceeded = !result.isError && result.status === 'completed';
        const rateLimitResumeAfter =
          backendRan && protocolTrusted && result.error?.code === 'RATE_LIMITED'
            ? resumeAfterLimit(result.error, session.resumeAfter)
            : undefined;
        // Without the CLI's start nothing was sent, so what the session holds is unchanged.
        const cliMayHaveRun = backendRan && !result.notLaunched;
        const instructionUpdate = cliMayHaveRun ? sessionInstructionHashUpdate(instructionPlan, isFreshNativeTurn, turnSucceeded) : {};
        if (protocolTrusted && (raw.nativeSessionId || raw.threadId) && (!options.freshNativeSession || turnSucceeded)) {
          await doUpdateSession(
            handle,
            {
              threadId: raw.nativeSessionId || raw.threadId || null,
              // Belongs to the stored thread, also one of a stopped turn: it says where that thread can go on.
              ...(options.snapshotName || options.freshNativeSession ? { snapshotName: options.snapshotName } : {}),
              ...instructionUpdate,
              ...(backendRan ? { resumeAfter: rateLimitResumeAfter } : {}),
              model: raw.model || model,
              reasoningEffort,
              cliVersion: backend.probe.version,
              safetyProfile: backend.id === 'agy' ? `agy-${backend.probe.version}-host` : undefined,
            },
            token,
          );
        } else if (backendRan && !options.freshNativeSession) {
          // A result with no trusted thread id can still follow a sent prompt (#396).
          const patch = {
            ...(rateLimitResumeAfter !== undefined || session.resumeAfter !== undefined ? { resumeAfter: rateLimitResumeAfter } : {}),
            ...(!turnSucceeded && !isFreshNativeTurn ? instructionUpdate : {}),
          };
          if (Object.keys(patch).length) await doUpdateSession(handle, patch, token);
        }
        if (result.error?.code === 'SESSION_INVALID' && !options.freshNativeSession) {
          await doUpdateSession(handle, { state: 'invalidated', threadId: null, lastErrorCode: result.error.code }, token);
        }
      } catch (sessionErr) {
        warnings.push(`Session update failed: ${redactDiagnostic((sessionErr as Error).message, 512)}`);
        result = { ...result, continuationAvailable: false };
        try {
          await doUpdateSession(handle, { state: 'invalidated' }, token);
        } catch (invalidateErr) {
          warnings.push(`Session could not be invalidated: ${redactDiagnostic((invalidateErr as Error).message, 512)}`);
        }
      }

      // History archival finalization (Primary Task Supremacy: archive failure preserves valid answer)
      try {
        if (result.output && !sawPublicMessage) writer.accept({ type: 'assistant_message', messageId: 'final', text: result.output });
        if (result.error) writer.accept({ type: 'error', error: result.error });
        writer.accept({ type: 'turn_finished', status: result.status, ...(result.usage ? { usage: result.usage } : {}) });
        await writer.flush();
      } catch (err) {
        if (!historyError) historyError = err as Error;
      }

      // Release session turn lease (fail-closed)
      const doReleaseSessionTurn = options.releaseSessionTurn ?? releaseSessionTurn;
      let releaseError: string | undefined;
      try {
        turnReleased = true;
        const released = await doReleaseSessionTurn(handle, token);
        if (!released.ok) {
          releaseError = released.error || 'Failed to release session turn lease';
        }
      } catch (err) {
        releaseError = (err as Error).message || 'Failed to release session turn lease';
      }

      if (releaseError && !cancelController.signal.aborted) {
        result = {
          ...result,
          isError: true,
          status: 'failed',
          error: { code: 'SESSION_INVALID', message: redactDiagnostic(releaseError), retryable: false },
          continuationAvailable: false,
        };
      }

      if (historyError) {
        warnings.push(`History not saved: ${redactDiagnostic(historyError.message, 512)}`);
      }

      // Quota cooldown update: exactly one write per rate-limited or completed turn
      try {
        const rateErr =
          (result.error?.code === 'RATE_LIMITED' ? result.error : undefined) ??
          (rawExecutionError?.code === 'RATE_LIMITED' ? rawExecutionError : undefined);
        if (rateErr) {
          const reset = parseResetTimestamp(rateErr.message);
          await recordQuotaCooldown(backend.id, reset?.cooldownMs, rateErr.message.slice(0, 200) || undefined);
        } else if (!result.isError && result.status === 'completed') {
          await resetQuotaCooldown(backend.id, started);
        }
      } catch (error) {
        warnings.push(`Cooldown cache update failed: ${redactDiagnostic(error instanceof Error ? error.message : 'Unknown error.', 512)}`);
      }

      // Readiness evidence (AX-005b): this installation completed a turn with this model.
      if (!result.isError && result.status === 'completed') {
        try {
          await recordTurnSuccess(backend.id, result.model || model || '', backend.probe);
        } catch (error) {
          warnings.push(
            `Readiness evidence not recorded: ${redactDiagnostic(error instanceof Error ? error.message : 'Unknown error.', 512)}`,
          );
        }
      }

      // Review snapshot verification & gate evaluation: failed snapshot recheck cannot yield READY
      let snapshotError: string | undefined;
      if (options.verifyReviewSnapshot) {
        try {
          snapshotError = await options.verifyReviewSnapshot();
        } catch (error) {
          snapshotError = `Cannot verify review snapshot: ${redactDiagnostic(error instanceof Error ? error.message : 'Unknown error.', 256)}`;
        }
      }
      if (options.treeUnconfirmed?.()) {
        warnings.push(UNCONFIRMED_TREE_WARNING);
        if (options.requireEnvelope && !snapshotError) snapshotError = 'Process tree of the turn not confirmed ended';
      }

      let reviewContext = options.reviewContext;
      if (snapshotError) {
        if (!reviewContext) {
          reviewContext = {
            expectedSnapshot: '',
            requiredChecks: [],
            inputComplete: true,
            invalidatedReason: snapshotError,
          };
        } else {
          reviewContext.invalidatedReason = snapshotError;
        }
      }
      if (result.denials?.length) {
        reviewContext = {
          ...reviewContext,
          observedDenials: result.denials,
        };
      }

      let review: StateEnvelopeEvaluation | undefined;
      if (options.requireEnvelope) {
        if (result.isError || result.error) {
          review = {
            verdict: 'NOT_RUN',
            reason: notRunReason(result.status, result.error),
          };
        } else {
          review = evaluateStateEnvelopeGate(stripAnsi(result.output || '').trim(), result.truncated, true, reviewContext, {
            completed: result.status === 'completed',
            lengthLimited: result.lengthLimited,
          });
          if (reviewContext?.expectedSnapshot && review.verdict !== 'NOT_APPLICABLE') {
            review = { ...review, snapshot: reviewContext.expectedSnapshot };
          }
        }
      }
      // Only a completed turn whose input stayed unchanged identifies a review to refuse repeating.
      // Only a judged review with COMPLETE coverage and complete collected input suppresses an unchanged repeat (FEEDBACK-061j).
      // When reviewContext is present, inputComplete must be explicitly true; a denial-only context without inputComplete
      // defaults to incomplete input, recording effectiveCoverage: PARTIAL so retries are permitted.
      const isInputComplete = Boolean(!reviewContext || reviewContext.inputComplete === true);
      const effectiveCoverage = isInputComplete ? review?.coverage : 'PARTIAL';
      if (
        review?.judged &&
        (review.verdict === 'READY' || review.verdict === 'BLOCKED') &&
        !snapshotError &&
        !result.isError &&
        !result.error &&
        result.status === 'completed'
      ) {
        if (reviewIdentity) {
          try {
            await doUpdateSession(
              handle,
              {
                lastReview: {
                  ...reviewIdentity,
                  verdict: review.verdict,
                  ...(effectiveCoverage ? { coverage: effectiveCoverage } : {}),
                  ...(review.reason ? { reason: review.reason.slice(0, MAX_REVIEW_REASON_CHARS) } : {}),
                  completedAt: new Date().toISOString(),
                },
              },
              token,
            );
          } catch (error) {
            warnings.push(
              `Review outcome not recorded, so an unchanged repeat will run again: ${redactDiagnostic(error instanceof Error ? error.message : 'Unknown error.', 256)}`,
            );
          }
        }
        if (effectiveCoverage === 'COMPLETE') review = { ...review, judgedWhole: true };
      }
      finHandle.end();
      const trace = emitTrace();
      const totalMs = typeof budget.elapsedMs === 'function' ? Math.max(trace.totalDurationMs, budget.elapsedMs()) : trace.totalDurationMs;
      const durationMs = totalMs;

      if (observerPromise) {
        let timer: NodeJS.Timeout | undefined;
        let timedOut = false;
        await Promise.race([
          observerPromise,
          new Promise<void>(resolve => {
            timer = setTimeout(() => {
              timedOut = true;
              resolve();
            }, 500);
          }),
        ]);
        if (timer) clearTimeout(timer);
        if (timedOut) {
          observerWarnings.push('Timing observer timed out after 500ms.');
        }
      }
      for (const w of observerWarnings) {
        if (!warnings.includes(w)) warnings.push(w);
      }

      return {
        isError: result.isError,
        provider: backend.id,
        result,
        sessionHandle: handle,
        meta: {
          turn: session.turnCount || 1,
          toolCount,
          durationMs,
          totalMs,
          historyAvailable: !writer.disabled && !historyError,
          phases: trace.phases,
        },
        warnings,
        price: priceNote,
        // A backend may run a resolved model other than the requested one: its price is unknown.
        ...(listPrice && (!result.model || result.model === listPrice.model) ? { listPrice } : {}),
        ...(prepared.projectProfile ? { projectProfile: toProjectProfileSummary(prepared.projectProfile) } : {}),
        review,
      };
    } finally {
      if (heartbeat) clearInterval(heartbeat);
      if (flushTimer) clearInterval(flushTimer);
      if (callerAbortListenerAdded && abortSignal) {
        abortSignal.removeEventListener('abort', onCallerAbort);
        callerAbortListenerAdded = false;
      }
      if (!turnReleased) {
        turnReleased = true;
        try {
          const doRelease = options.releaseSessionTurn ?? releaseSessionTurn;
          await doRelease(handle, token);
        } catch {
          // ignore error in emergency fallback release
        }
      }
      if (abortEntryRegistered) {
        if (activeSessionAborts.get(handle) === abortEntry) {
          activeSessionAborts.delete(handle);
        }
        abortEntryRegistered = false;
      }
      notifySettled();
    }
  } finally {
    closeControllerSpans();
    emitTrace();
    if (isOwnedBudget) {
      budget.dispose();
    }
  }
}
