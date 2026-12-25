import path from 'node:path';
import crypto from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import {
  SessionRecord,
  SessionResult,
  AcquireSessionResult,
  GetSessionOptions,
  type CompletedReview,
  type ReviewIdentity,
} from './types.js';
import { combineSignals, type FileLockOptions } from '../storage/lock.js';
import {
  PROVIDERS,
  ToolError,
  type BackendReadContext,
  type ExecutionBudget,
  type ExecutionProfile,
  type TaskRole,
} from '../contracts/index.js';
import { TASK_ROLES } from '../contracts/execution.js';
import { pruneHistoryDirectory, invalidateHistoryCache, setSessionActivityChecker } from './history/index.js';
import { canonicalPath } from '../workspace/identity.js';
import { sanitizeHandle } from './identity.js';
import { redactDiagnostic } from '../security/index.js';
import { getSessionsDir, isProcessAlive, isRecordedProcessAlive, ownProcessIdentity, getSessionFilePath } from './activity.js';
import { DamagedRecordError, type StoredEntry } from './record-store.js';
import { eachRecord, sweepRecords, type RecordFailure } from './record-sweep.js';
import { askNow, recordedProcessAlive, updateRecord, type ProcessAnswers, type RecordChange, type RecordWait } from './record-update.js';
import { openState, state } from './state.js';

export { getSessionsDir, isProcessAlive, isRecordedProcessAlive, getSessionFilePath };

export const DEFAULT_SESSION_TTL_MS = 2 * 3600 * 1000;
/** Upper bound on how far past the anchor timestamp a rate-limit `resumeAfter` extends retention (#330). */
export const MAX_RATE_LIMIT_RESUME_MS = 8 * 24 * 3600 * 1000;

/**
 * Expiration timestamp (epoch ms) for a rate-limited session or task record: bounded `resumeAfter`
 * (at most {@link MAX_RATE_LIMIT_RESUME_MS} after `anchorMs`) plus {@link DEFAULT_SESSION_TTL_MS},
 * or `null` when `resumeAfter` is absent or invalid (#330).
 */
export function rateLimitRetentionDeadlineMs(anchorMs: number, resumeAfter: string | undefined): number | null {
  if (!resumeAfter || !Number.isFinite(anchorMs)) return null;
  const resumeMs = Date.parse(resumeAfter);
  if (!Number.isFinite(resumeMs)) return null;
  const boundedResumeMs = Math.min(resumeMs, anchorMs + MAX_RATE_LIMIT_RESUME_MS);
  return Math.max(anchorMs, boundedResumeMs) + DEFAULT_SESSION_TTL_MS;
}
/** Longest stored review reason; the reference to it stays bounded. */
export const MAX_REVIEW_REASON_CHARS = 600;
const boundedString = (value: unknown, max: number): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= max;
/**
 * Normalizes review instructions (trimmed; absent and empty are identical) and returns their
 * SHA-256 hex digest (`#268`).
 */
export function hashReviewInstructions(instructions?: string | null): string {
  const normalized = typeof instructions === 'string' ? instructions.trim() : '';
  return crypto.createHash('sha256').update(normalized).digest('hex');
}
const EMPTY_INSTRUCTIONS_HASH = hashReviewInstructions('');
/** Normalizes a reasoning effort for review identity matching: trimmed lower case, or null when absent/blank (#307). */
function normalizeReviewEffort(effort?: string | null): string | null {
  if (typeof effort !== 'string') return null;
  const normalized = effort.trim().toLowerCase();
  return normalized || null;
}
/** A stored review outcome, or undefined when absent or malformed; a malformed one never invalidates the session. */
function parseCompletedReview(raw: unknown): CompletedReview | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const r = raw as CompletedReview;
  if (!boundedString(r.snapshot, 512) || !boundedString(r.scope, 512) || (r.model !== null && !boundedString(r.model, 256)))
    return undefined;
  if (r.instructionsHash !== undefined && (typeof r.instructionsHash !== 'string' || !/^[a-f0-9]{64}$/.test(r.instructionsHash)))
    return undefined;
  if (r.reviewerChecks !== undefined && r.reviewerChecks !== 'none' && r.reviewerChecks !== 'run') return undefined;
  if (
    r.reasoningEffort !== undefined &&
    r.reasoningEffort !== null &&
    (!boundedString(r.reasoningEffort, 64) || r.reasoningEffort.trim().length === 0)
  )
    return undefined;
  if (
    r.projectProfileCommit !== undefined &&
    (typeof r.projectProfileCommit !== 'string' || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(r.projectProfileCommit))
  )
    return undefined;
  if (r.projectProfileHash !== undefined && (typeof r.projectProfileHash !== 'string' || !/^[a-f0-9]{64}$/.test(r.projectProfileHash)))
    return undefined;
  if ((r.projectProfileCommit !== undefined) !== (r.projectProfileHash !== undefined)) return undefined;
  if ((r.verdict !== 'READY' && r.verdict !== 'BLOCKED') || !Number.isFinite(Date.parse(r.completedAt))) return undefined;
  if (r.reason !== undefined && !boundedString(r.reason, MAX_REVIEW_REASON_CHARS)) return undefined;
  if (r.coverage !== undefined && r.coverage !== 'COMPLETE' && r.coverage !== 'PARTIAL') return undefined;
  return {
    snapshot: r.snapshot,
    scope: r.scope,
    model: r.model,
    ...(r.instructionsHash ? { instructionsHash: r.instructionsHash } : {}),
    ...(r.reviewerChecks ? { reviewerChecks: r.reviewerChecks } : {}),
    ...(r.reasoningEffort !== undefined ? { reasoningEffort: normalizeReviewEffort(r.reasoningEffort) } : {}),
    ...(r.projectProfileCommit ? { projectProfileCommit: r.projectProfileCommit } : {}),
    ...(r.projectProfileHash ? { projectProfileHash: r.projectProfileHash } : {}),
    verdict: r.verdict,
    ...(r.coverage ? { coverage: r.coverage } : {}),
    ...(r.reason ? { reason: r.reason } : {}),
    completedAt: r.completedAt,
  };
}
const ownedTurns = new Map<string, string>();
function parseSession(raw: unknown, handle: string): SessionRecord | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const s = raw as SessionRecord;
  if (
    s.sessionHandle !== handle ||
    !sanitizeHandle(handle) ||
    !PROVIDERS.includes(s.backend as (typeof PROVIDERS)[number]) ||
    typeof s.workspace !== 'string' ||
    !path.isAbsolute(s.workspace)
  )
    return null;
  if (!Number.isFinite(Date.parse(s.createdAt)) || !Number.isFinite(Date.parse(s.lastUsedAt))) return null;
  if (s.threadId != null && (typeof s.threadId !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(s.threadId))) return null;
  if (s.backend === 'agy' && s.threadId != null && !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(s.threadId))
    return null;
  if (s.activePid != null && (!Number.isSafeInteger(s.activePid) || s.activePid <= 0)) return null;
  if (s.activeTurnAt != null && (!Number.isFinite(s.activeTurnAt) || s.activeTurnAt < 0)) return null;
  if (s.activePidIdentity != null && (typeof s.activePidIdentity !== 'string' || s.activePidIdentity.length > 256)) return null;
  if (s.state && !['idle', 'running', 'invalidated', 'closed'].includes(s.state)) return null;
  if (s.schemaVersion != null && s.schemaVersion !== 2) return null;
  if (s.turnToken != null && (typeof s.turnToken !== 'string' || !/^[a-f0-9-]{36}$/.test(s.turnToken))) return null;
  if (s.turnCount != null && (!Number.isSafeInteger(s.turnCount) || s.turnCount < 0)) return null;
  for (const value of [s.model, s.reasoningEffort, s.cliVersion, s.safetyProfile, s.lastErrorCode, s.callerSession])
    if (value != null && (typeof value !== 'string' || value.length > 256)) return null;
  if (s.snapshotName != null && (typeof s.snapshotName !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(s.snapshotName)))
    return null;
  if (
    s.projectInstructionsHash != null &&
    (typeof s.projectInstructionsHash !== 'string' || !/^[a-f0-9]{64}$/.test(s.projectInstructionsHash))
  )
    return null;
  if (s.profile != null && s.profile !== 'workspace-write') return null;
  // A coordinator session (#164, removed in #212) stays readable as a read-only session without a role.
  if ((s.role as string | undefined) === 'coordinate' && s.profile == null) delete s.role;
  if (s.role != null && (!TASK_ROLES.includes(s.role) || (s.role === 'delegate') !== (s.profile === 'workspace-write'))) return null;
  const { lastReview: rawReview, projectInstructionsHash: rawProjectInstructionsHash, resumeAfter: rawResumeAfter, ...rest } = s;
  const lastReview = parseCompletedReview(rawReview);
  // A malformed resumeAfter is dropped rather than making the session unreadable (#330).
  const resumeAfter =
    typeof rawResumeAfter === 'string' && rawResumeAfter.length <= 64 && Number.isFinite(Date.parse(rawResumeAfter))
      ? rawResumeAfter
      : undefined;
  return {
    ...rest,
    schemaVersion: 2,
    state: s.state || (s.activePid ? 'running' : 'idle'),
    activePid: s.activePid ?? null,
    activeTurnAt: s.activeTurnAt ?? null,
    threadId: s.threadId ?? null,
    turnToken: s.turnToken ?? null,
    turnCount: s.turnCount ?? 0,
    ...(resumeAfter ? { resumeAfter } : {}),
    ...(rawProjectInstructionsHash ? { projectInstructionsHash: rawProjectInstructionsHash } : {}),
    ...(lastReview ? { lastReview } : {}),
  };
}
/** The session `read` gives, or null when there is none or it is not valid. */
function toSession(handle: string, read: () => unknown): SessionRecord | null {
  try {
    return parseSession(read(), handle);
  } catch (err) {
    if (err instanceof DamagedRecordError) return null;
    throw err;
  }
}
function readRecord(handle: string): SessionRecord | null {
  return sanitizeHandle(handle) ? toSession(handle, () => state().sessions.read(handle)) : null;
}
function active(s: SessionRecord, answers: ProcessAnswers = askNow): boolean {
  return recordedProcessAlive(s.activePid, s.activePidIdentity, answers);
}
/**
 * Whether an idle session has passed its retention lifetime. A rate-limited session stays alive
 * until its `resumeAfter` (bounded to {@link MAX_RATE_LIMIT_RESUME_MS} after `lastUsedAt`) plus
 * the normal idle lifetime (#330).
 */
function isSessionIdleExpired(s: SessionRecord, answers: ProcessAnswers = askNow): boolean {
  const lastUsedMs = Date.parse(s.lastUsedAt);
  const expiresAt = rateLimitRetentionDeadlineMs(lastUsedMs, s.resumeAfter) ?? lastUsedMs + DEFAULT_SESSION_TTL_MS;
  // The time first: whether the process lives can take a program to find out.
  return Date.now() > expiresAt && !active(s, answers);
}
/** Whether a turn may continue this record. */
function isUsable(s: SessionRecord, answers: ProcessAnswers = askNow): boolean {
  return s.state !== 'closed' && s.state !== 'invalidated' && !isSessionIdleExpired(s, answers);
}
function usableSession(s: SessionRecord | null, options: GetSessionOptions): SessionRecord | null {
  if (!s || !isUsable(s)) return null;
  if (
    (options.backend && s.backend !== options.backend) ||
    (options.workspace && canonicalPath(s.workspace) !== canonicalPath(options.workspace))
  )
    return null;
  return s;
}
export function getSession(handle: string, options: GetSessionOptions = {}): SessionRecord | null {
  return usableSession(readRecord(handle), options);
}
/**
 * Why a stored session of this workspace cannot continue, so a refusal can name it.
 * @param handle - Requested session handle.
 * @param workspace - Workspace of the request.
 * @returns `closed`, `invalidated` or `expired`; undefined when the session is usable, unknown or
 * belongs to another workspace, which a refusal must not reveal.
 */
export function unavailableSessionState(handle: string, workspace: string): 'closed' | 'invalidated' | 'expired' | undefined {
  const s = readRecord(handle);
  if (!s || canonicalPath(s.workspace) !== canonicalPath(workspace)) return undefined;
  if (s.state === 'closed' || s.state === 'invalidated') return s.state;
  return isSessionIdleExpired(s) ? 'expired' : undefined;
}
function parseSessionOptions(options?: number | AbortSignal | FileLockOptions | BackendReadContext): {
  budget?: ExecutionBudget;
  effectiveSignal?: AbortSignal | null;
} {
  if (options === undefined || options === null || typeof options === 'number') {
    return {};
  }
  if (typeof options === 'object' && 'aborted' in options && typeof (options as AbortSignal).addEventListener === 'function') {
    const sig = options as AbortSignal;
    return { effectiveSignal: sig };
  }
  if (typeof options === 'object') {
    const raw = options as FileLockOptions & BackendReadContext;
    const context = raw.context ?? (raw.budget || raw.abortSignal ? raw : undefined);
    const budget = raw.budget ?? context?.budget;
    const callerSignal =
      raw.abortSignal !== context?.abortSignal
        ? (combineSignals(raw.abortSignal, context?.abortSignal) ?? undefined)
        : (raw.abortSignal ?? context?.abortSignal);
    const effectiveSignal = combineSignals(callerSignal, budget?.executionSignal);
    return { budget, effectiveSignal };
  }
  return {};
}

export function isBudgetExpired(budget?: ExecutionBudget): boolean {
  if (!budget) return false;
  return budget.isExecutionExpired() || budget.isTimedOut() || budget.remainingExecutionMs() <= 0;
}

export function isSessionExpired(effectiveSignal?: AbortSignal | null, budget?: ExecutionBudget): boolean {
  if (effectiveSignal?.aborted) return true;
  return isBudgetExpired(budget);
}

export function assertSessionNotExpired(
  effectiveSignal?: AbortSignal | null,
  budget?: ExecutionBudget,
  phase = 'Session acquisition',
): void {
  if (effectiveSignal?.aborted) {
    if (isBudgetExpired(budget)) {
      throw new ToolError('TIMEOUT', `Execution budget expired during ${phase.toLowerCase()}.`);
    }
    throw new ToolError('ABORTED', `${phase} was aborted.`);
  }
  if (isBudgetExpired(budget)) {
    throw new ToolError('TIMEOUT', `Execution budget expired during ${phase.toLowerCase()}.`);
  }
}

/**
 * Reports a failed write as the end of its wait, when the caller gave up or its budget expired.
 * @throws ToolError `TIMEOUT` when the budget expired; otherwise `err` when it is a ToolError, and
 * `ABORTED` when the caller gave up. It returns in other cases, and for `options` that are a number or missing.
 */
function throwIfWaitEnded(err: unknown, options?: RecordWait): void {
  if (options === undefined || typeof options === 'number') return;
  const { effectiveSignal, budget } = parseSessionOptions(options);
  if (err instanceof ToolError) {
    if (isBudgetExpired(budget)) {
      throw new ToolError('TIMEOUT', 'Execution budget expired while waiting for session lock.');
    }
    throw err;
  }
  if (isSessionExpired(effectiveSignal, budget)) assertSessionNotExpired(effectiveSignal, budget, 'Session lock');
}

/**
 * Changes a session's record; `change` gets null when there is none or it is not valid.
 * @returns What `change` found, or why nothing was changed, with the thrown error as `cause`.
 */
async function changeSession<T>(
  handle: string,
  change: (s: SessionRecord | null, answers: ProcessAnswers) => RecordChange<SessionRecord, T>,
  options?: number | AbortSignal | FileLockOptions | BackendReadContext,
): Promise<SessionResult<T> & { cause?: Error }> {
  if (!sanitizeHandle(handle)) return { ok: false, error: 'Invalid session handle format' };
  try {
    await openState();
    const data = await updateRecord({
      place: state().sessions.place(handle),
      read: () => readRecord(handle),
      processes: (s, answers) => void (s && active(s, answers)),
      change,
      options,
    });
    return { ok: true, data };
  } catch (err) {
    throwIfWaitEnded(err, options);
    return { ok: false, error: (err as Error).message, cause: err as Error };
  }
}
/** The execution profile a session was created with; records without one are read-only. */
export function sessionProfile(s: SessionRecord): ExecutionProfile {
  if (s.role) return roleProfile(s.role);
  return s.profile === 'workspace-write' ? 'workspace-write' : 'read-only';
}

/** The profile a role runs: only `delegate` writes. */
export function roleProfile(role: TaskRole): ExecutionProfile {
  return role === 'delegate' ? 'workspace-write' : 'read-only';
}

/** What a new session record starts with; the rest of a record is the same for each. */
interface NewSession {
  backend: string;
  workspace: string;
  threadId: string | null;
  profile: ExecutionProfile;
  role?: TaskRole;
}

/** A complete record under a new handle, not stored yet. */
function newSessionRecord({ backend, workspace, threadId, profile, role }: NewSession): SessionRecord {
  if (!PROVIDERS.includes(backend as (typeof PROVIDERS)[number])) throw new Error('Invalid session provider.');
  if (role && roleProfile(role) !== profile) throw new Error(`A ${role} session cannot run ${profile}.`);
  const now = new Date().toISOString();
  // The profile is written with the record, before any turn starts, and never updated.
  return {
    schemaVersion: 2,
    sessionHandle: `syn_sess_${crypto.randomBytes(12).toString('hex')}`,
    backend,
    workspace: canonicalPath(workspace),
    threadId,
    state: 'idle',
    turnToken: null,
    turnCount: 0,
    activePid: null,
    activeTurnAt: null,
    createdAt: now,
    lastUsedAt: now,
    ...(profile === 'workspace-write' ? { profile } : {}),
    ...(role ? { role } : {}),
    ...(process.env.CLAUDE_CODE_SESSION_ID ? { callerSession: process.env.CLAUDE_CODE_SESSION_ID } : {}),
  };
}

/**
 * Creates a session record.
 * @param options - Bounds and cancels the wait for the store.
 * @returns The record, once it is stored: a turn needs it to exist.
 * @throws ToolError `ABORTED` or `TIMEOUT` when the wait was cancelled or its budget expired; nothing is stored then.
 */
export async function createSession(
  backend: string,
  workspace = process.cwd(),
  threadId: string | null = null,
  profile: ExecutionProfile = 'read-only',
  role?: TaskRole,
  options?: RecordWait,
): Promise<SessionRecord> {
  const s = newSessionRecord({ backend, workspace, threadId, profile, role });
  await openState();
  try {
    await state().sessions.write(s.sessionHandle, s, options);
  } catch (err) {
    throwIfWaitEnded(err, options);
    throw err;
  }
  return s;
}

/** How long a look for a live session is repeated while a record cannot be read, and the pause between. */
const UNREAD_RETRY_MS = 1000;
const UNREAD_PAUSE_MS = 25;

/** The valid records for which `matches` is true, and those that could not be read, each of which can be one as well. */
function findSessions(matches: (s: SessionRecord) => boolean): { found: SessionRecord[]; unread: RecordFailure[] } {
  const found: SessionRecord[] = [];
  const failures = eachRecord(state().sessions.entries(), ({ handle, read }) => {
    const s = parseSession(read(), handle);
    if (s && matches(s)) found.push(s);
  });
  // Nobody can continue a record whose content is damaged.
  const unread = failures.filter(({ error }) => !(error instanceof DamagedRecordError) || error.refusedCode !== undefined);
  return { found, unread };
}

/** Refuses to take sessions that cannot be read for none: a second turn could then run in the same CLI session. */
function unreadSessions(unread: readonly RecordFailure[]): ToolError {
  return new ToolError(
    'PROTOCOL_ERROR',
    `${unread.map(({ error }) => error.message).join(' ')} ${unread.length > 1 ? 'One of these session records' : 'This session record'} could be the live one of the CLI session to continue, so nothing was started. Try again shortly, or check the permissions of the file.`,
    { cause: unread[0].error },
  );
}

/**
 * The record under which a `delegate` turn continues a CLI's own session: a live one of that session, or
 * a new one when there is none. The look and the creation are one change, so servers that call this at
 * once get the same record, and its turn lease keeps their turns apart. While none is found and a record
 * cannot be read, the look is repeated for a short time, without the lock in between.
 * @param nativeSessionId - The CLI's id of its session.
 * @param known - What a new record says of that session from its first write on.
 * @returns The record, one with a running turn first, and whether this call created it.
 * @throws What {@link updateRecord} throws, and `PROTOCOL_ERROR` when a record that could be the live one
 * stays unreadable; nothing is stored then.
 */
export async function continueNativeSession(
  backend: string,
  workspace: string,
  nativeSessionId: string,
  known: Pick<Partial<SessionRecord>, 'model' | 'projectInstructionsHash'> = {},
): Promise<{ session: SessionRecord; created: boolean }> {
  const fresh = newSessionRecord({ backend, workspace, threadId: nativeSessionId, profile: 'workspace-write', role: 'delegate' });
  const { sessionHandle } = fresh;
  const complete = parseSession({ ...fresh, ...known }, sessionHandle);
  if (!complete) throw new Error('Invalid native session.');
  await openState();
  const isOfNative = (s: SessionRecord) =>
    s.threadId === nativeSessionId && s.backend === backend && canonicalPath(s.workspace) === complete.workspace;
  type Look = { session: SessionRecord; created: boolean } | { unread: RecordFailure[] };
  const retryUntil = performance.now() + UNREAD_RETRY_MS;
  for (;;) {
    const look = await updateRecord<ReturnType<typeof findSessions>, SessionRecord, Look>({
      place: state().sessions.place(sessionHandle, JSON.stringify([backend, complete.workspace, nativeSessionId])),
      read: () => findSessions(isOfNative),
      // Asked whatever the time says: a record can pass its lifetime before `change` judges it.
      processes: ({ found }, answers) => found.forEach(s => active(s, answers)),
      change: ({ found, unread }, answers) => {
        const live = found.filter(s => isUsable(s, answers));
        const session = live.find(s => active(s, answers)) ?? live[0];
        if (session) return { result: { session, created: false } };
        if (unread.length) return { result: { unread } };
        return { write: complete, result: { session: complete, created: true } };
      },
    });
    if ('session' in look) return look;
    if (performance.now() >= retryUntil) throw unreadSessions(look.unread);
    await delay(UNREAD_PAUSE_MS);
  }
}

/** Removes the record of a session whose first turn did not start. */
async function discardNewSession(handle: string): Promise<void> {
  try {
    await state().sessions.remove(handle);
  } catch {
    // The refusal of the turn is what the caller has to learn; the record expires.
  }
}

/** Gives back a turn whose caller stopped waiting while it was acquired; a failure is only reported. */
async function rollBackTurn(handle: string, token: string): Promise<void> {
  const rollBack = () =>
    changeSession(handle, s => {
      if (s?.turnToken !== token) return { result: undefined };
      s.turnToken = null;
      s.activePid = null;
      s.activeTurnAt = null;
      s.state = 'idle';
      s.turnCount = Math.max(0, (s.turnCount || 1) - 1);
      s.lastUsedAt = new Date().toISOString();
      return { write: s, result: undefined };
    });
  let rolledBack = await rollBack();
  if (!rolledBack.ok) rolledBack = await rollBack();
  if (ownedTurns.get(handle) === token) ownedTurns.delete(handle);
  if (!rolledBack.ok) {
    process.stderr.write(`Warning: failed to rollback session turn for ${handle}: ${rolledBack.error}\n`);
  }
}

/**
 * Atomically acquires turn ownership on an idle session record, recording this
 * CoAgent8 server process (`process.pid`, not a backend CLI child PID) as `activePid`.
 *
 * Checks cancellation signals and execution budget before lock acquisition,
 * during the lock wait, before the write and after it. The write itself cannot be
 * interrupted; when the caller stopped waiting during it, a second update rolls the
 * record back to idle and turn ownership is revoked. If that fails, the record remains
 * until stale recovery reclaims it.
 *
 * @param handle - Valid session handle.
 * @param options - Optional timeout, cancellation signal, lock options, or read context (`EXEC-001-T09c`).
 * @returns Object with `ok: true` and `{ token }` on success, or `{ ok: false, error }` if busy/expired.
 * @throws ToolError if the acquisition wait is aborted or execution budget expired.
 */
export async function acquireSessionTurn(
  handle: string,
  options?: number | AbortSignal | FileLockOptions | BackendReadContext,
): Promise<SessionResult<{ token: string }>> {
  const { effectiveSignal, budget } = parseSessionOptions(options);
  assertSessionNotExpired(effectiveSignal, budget, 'Session turn acquisition');

  const locked = await changeSession<SessionResult<{ token: string }>>(
    handle,
    (s, answers) => {
      if (!s || !isUsable(s, answers)) return { result: { ok: false, error: 'Invalid or expired session handle.' } };
      if (active(s, answers)) return { result: { ok: false, error: 'Session is currently busy executing another turn.' } };

      assertSessionNotExpired(effectiveSignal, budget, 'Session turn acquisition');

      const token = crypto.randomUUID();
      s.turnToken = token;
      s.activePid = process.pid;
      s.activePidIdentity = ownProcessIdentity() ?? null;
      s.activeTurnAt = Date.now();
      s.state = 'running';
      s.turnCount = (s.turnCount || 0) + 1;
      s.lastUsedAt = new Date().toISOString();

      // `resumeAfter` stays on the record until the backend turn actually runs and finishes, so any
      // failure before launch preserves rate-limit retention (#330).
      return { write: s, result: { ok: true, data: { token } }, stored: () => ownedTurns.set(handle, token) };
    },
    options,
  );

  if (!locked.ok) {
    assertSessionNotExpired(effectiveSignal, budget, 'Session turn acquisition');
    return { ok: false, error: locked.error };
  }

  const token = locked.data?.data?.token;
  if (token && isSessionExpired(effectiveSignal, budget)) {
    await rollBackTurn(handle, token);
    assertSessionNotExpired(effectiveSignal, budget, 'Session turn acquisition');
  }
  return locked.data!;
}
export async function releaseSessionTurn(handle: string, token = ownedTurns.get(handle)): Promise<SessionResult> {
  const locked = await changeSession<SessionResult>(handle, s => {
    if (!s) {
      return {
        result: state().sessions.has(handle)
          ? { ok: false, error: 'Invalid session record prevents verifying turn release.' }
          : { ok: true },
      };
    }
    if (!token || s.turnToken !== token || s.activePid !== process.pid) return { result: { ok: false, error: 'Turn ownership mismatch.' } };
    s.activePid = null;
    s.activeTurnAt = null;
    s.turnToken = null;
    if (s.state === 'running') s.state = 'idle';
    s.lastUsedAt = new Date().toISOString();
    return { write: s, result: { ok: true }, stored: () => ownedTurns.delete(handle) };
  });
  return locked.data || { ok: false, error: locked.error };
}
export async function updateSession(
  handle: string,
  updates: Partial<SessionRecord> = {},
  token = ownedTurns.get(handle),
): Promise<SessionRecord | null> {
  const locked = await changeSession<SessionRecord | null>(handle, (s, answers) => {
    if (!s) return { result: null };
    if (active(s, answers) && (!token || token !== s.turnToken)) throw new Error('Turn ownership mismatch.');
    const allowed = [
      'threadId',
      'model',
      'reasoningEffort',
      'cliVersion',
      'safetyProfile',
      'lastErrorCode',
      'state',
      'lastReview',
      'snapshotName',
      'projectInstructionsHash',
      'resumeAfter',
    ] as const;
    for (const key of Object.keys(updates))
      if (!allowed.includes(key as (typeof allowed)[number])) throw new Error(`Immutable session field: ${key}`);
    const updated = parseSession({ ...s, ...updates, lastUsedAt: new Date().toISOString() }, handle);
    if (!updated) throw new Error('Invalid session update.');
    return { write: updated, result: updated };
  });
  if (!locked.ok) throw locked.cause ?? new Error(locked.error);
  return locked.data || null;
}
/**
 * Closes an idle session and sweeps the expired histories.
 * @param options - `keepHistory` spares the history of this session in that sweep, for a caller that
 * removes it next and reports what it removed. `onlyUnused` leaves a session in which a turn was started.
 * @returns False when the session is unknown or already closed, or was left.
 * @throws When the session is busy, belongs to another workspace, kept changing or its lock stays held.
 */
export async function closeSession(
  handle: string,
  workspace?: string,
  options: { keepHistory?: boolean; onlyUnused?: boolean } = {},
): Promise<boolean> {
  const locked = await changeSession<boolean>(handle, (s, answers) => {
    if (!s) return { result: false };
    if (workspace && canonicalPath(s.workspace) !== canonicalPath(workspace)) throw new Error('Session workspace mismatch.');
    if (s.state === 'closed' || (options.onlyUnused && (s.turnCount ?? 0) > 0)) return { result: false };
    if (active(s, answers)) throw new Error('Cannot close session: busy executing another turn.');
    s.state = 'closed';
    s.threadId = null;
    s.turnToken = null;
    return { write: s, result: true };
  });
  if (!locked.ok) throw locked.cause ?? new Error(locked.error);
  if (locked.data) {
    invalidateHistoryCache(handle);
    // Closing succeeded; reclaiming history space is maintenance and only reported.
    try {
      await pruneHistoryDirectory(0, undefined, options.keepHistory ? handle : '');
    } catch (err) {
      process.stderr.write(`Warning: history pruning after close failed: ${redactDiagnostic((err as Error).message)}\n`);
    }
  }
  return locked.data || false;
}
/**
 * Resolves or initializes a session and atomically acquires exclusive turn ownership.
 *
 * Checks cancellation signals and execution budget before creating or resolving session,
 * during lock acquisition waits, and after the write, which cannot be interrupted: when the
 * caller stopped waiting meanwhile, the turn is rolled back and a newly created session is removed.
 *
 * @param handle - Optional existing session handle to resume.
 * @param backend - Target CLI provider (default: 'codex').
 * @param workspace - Absolute canonical workspace path.
 * @param options - Optional cancellation signal, execution budget, read context, or lock options (`EXEC-001-T09c`).
 * @returns Resolved session record with active turn token, or error description.
 * @throws ToolError if acquisition is aborted or execution budget expired.
 */
export async function acquireAndResolveSession(
  handle?: string | null,
  backend = 'codex',
  workspace = process.cwd(),
  options?: number | AbortSignal | FileLockOptions | BackendReadContext,
  profile: ExecutionProfile = 'read-only',
  role?: TaskRole,
): Promise<AcquireSessionResult> {
  const { effectiveSignal, budget } = parseSessionOptions(options);
  assertSessionNotExpired(effectiveSignal, budget, 'Session acquisition');

  const isNewSession = !handle;
  const s = handle ? getSession(handle, { backend, workspace }) : await createSession(backend, workspace, null, profile, role, options);
  if (!s) return { error: 'Invalid or expired session handle (workspace/provider mismatch or invalidation).' };
  if (sessionProfile(s) !== profile) return { error: `The session was started ${sessionProfile(s)} and cannot run a ${profile} turn.` };

  let acquired: SessionResult<{ token: string }>;
  try {
    acquired = await acquireSessionTurn(s.sessionHandle, options);
  } catch (err) {
    if (isNewSession) await discardNewSession(s.sessionHandle);
    throw err;
  }

  if (!acquired.ok) {
    if (isNewSession) await discardNewSession(s.sessionHandle);
    return { error: acquired.error };
  }

  if (isSessionExpired(effectiveSignal, budget)) {
    if (acquired.data) await rollBackTurn(s.sessionHandle, acquired.data.token);
    if (isNewSession) await discardNewSession(s.sessionHandle);
    assertSessionNotExpired(effectiveSignal, budget, 'Session acquisition');
  }

  return { session: getSession(s.sessionHandle)! };
}
export async function resolveOrInitSession(
  handle?: string | null,
  backend = 'codex',
  workspace = process.cwd(),
): Promise<AcquireSessionResult> {
  const s = handle ? getSession(handle, { backend, workspace }) : await createSession(backend, workspace);
  return s ? { session: s } : { error: 'Invalid or expired session handle.' };
}

/** Result of cancelling a session's execution in this process: none running, settled, or still running at the deadline. */
export type CancelOutcome = 'none' | 'settled' | 'timed_out';
/** Owned cancellation callback installed by the execution lifecycle owner. */
export type ExecutionCanceller = (handle: string) => Promise<CancelOutcome> | CancelOutcome;
let executionCanceller: ExecutionCanceller | null = null;
export function setExecutionCanceller(fn: ExecutionCanceller): void {
  executionCanceller = fn;
}

/**
 * Workspace named by a session's stored record, whatever the state of the session.
 * @returns Null when the handle is invalid or has no readable record.
 */
export function sessionWorkspace(handle: string): string | null {
  return readRecord(handle)?.workspace ?? null;
}

/**
 * Refuses a session of another workspace, before anything acts on it.
 * @throws When the handle is invalid or the session belongs to another workspace; a missing session passes.
 */
export function assertSessionWorkspace(handle: string, workspace: string): void {
  const sanitized = sanitizeHandle(handle);
  if (!sanitized) throw new Error(`Invalid session handle: '${handle}'.`);
  const stored = sessionWorkspace(sanitized);
  if (stored && canonicalPath(stored) !== canonicalPath(workspace)) throw new Error('Session workspace mismatch.');
}

/**
 * Cancels the active turn of a session owned by this CoAgent8 server process, or
 * recovers a stale turn lease left by a dead owner process.
 *
 * @remarks
 * `activePid` on the session record identifies the CoAgent8 server process that
 * owns the turn lease, not the backend CLI child process. If `activePid` belongs
 * to another live CoAgent8 server process, cancellation is refused rather than
 * signalling a foreign process.
 */
export async function cancelSession(handle: string, workspace?: string): Promise<{ cancelled: boolean; message: string }> {
  const sanitized = sanitizeHandle(handle);
  if (!sanitized) throw new Error(`Invalid session handle: '${handle}'.`);

  await openState();
  const stored = readRecord(sanitized);
  if (!stored) {
    return { cancelled: false, message: `Session '${sanitized}' not found.` };
  }

  if (workspace && canonicalPath(stored.workspace) !== canonicalPath(workspace)) {
    throw new Error('Session workspace mismatch.');
  }
  // Closing releases the turn, so a closed session never has one to cancel.
  if (stored.state === 'closed') {
    return { cancelled: false, message: `Session '${sanitized}' is closed; nothing to cancel.` };
  }

  const targetToken = stored.turnToken;

  // 1. Cancel active execution in this process and wait for clean turn release
  const outcome = executionCanceller ? await executionCanceller(sanitized) : 'none';
  if (outcome === 'timed_out') {
    throw new Error(`Session '${sanitized}' execution cancellation timed out; active processes may still be running.`);
  }

  // 2. Validate external process and reset running state under session lock
  const locked = await changeSession<boolean>(sanitized, (s, answers) => {
    if (!s) return { result: false };

    if (s.activePid && s.activePid !== process.pid && active(s, answers)) {
      throw new Error(`Cannot cancel session '${sanitized}': actively running in another CoAgent8 server process (PID ${s.activePid}).`);
    }

    const release = targetToken ? s.turnToken === targetToken : !s.turnToken && Boolean(s.state === 'running' || s.activePid);
    if (release) {
      s.state = 'idle';
      s.activePid = null;
      s.turnToken = null;
      s.activeTurnAt = null;
      s.lastUsedAt = new Date().toISOString();
    }
    return {
      ...(release ? { write: s } : {}),
      result: release,
      stored: () => {
        if (targetToken ? ownedTurns.get(sanitized) === targetToken : !s.turnToken) ownedTurns.delete(sanitized);
      },
    };
  });
  if (!locked.ok) {
    const message = `Failed to lock session during cancellation: ${locked.error}`;
    throw locked.cause instanceof ToolError ? new ToolError(locked.cause.code, message, { cause: locked.cause }) : new Error(message);
  }

  return outcome === 'settled' || locked.data
    ? { cancelled: true, message: `Session '${sanitized}' execution cancelled and resources released.` }
    : { cancelled: false, message: `Session '${sanitized}' has no running turn; nothing to cancel.` };
}

/**
 * Lists the live sessions of one workspace.
 * @param workspace - Only sessions created in this workspace are returned.
 * @returns Live (not closed, invalidated or expired) sessions; none when no session was ever stored.
 */
export function listSessions(workspace: string): SessionRecord[] {
  const results: SessionRecord[] = [];
  for (const { handle, read } of state().sessions.entries()) {
    const s = usableSession(toSession(handle, read), { workspace });
    if (s) results.push(s);
  }
  return results;
}

/**
 * Finds the most recent completed review with this identity among the live sessions of one
 * workspace and backend (`AX-007c`).
 * @returns The session handle, stored outcome and whether the session can continue, or null when none matches.
 * @throws When the sessions cannot be listed; an unreadable record counts as absent.
 */
export function findCompletedReview(
  workspace: string,
  backend: string,
  identity: ReviewIdentity,
): { sessionHandle: string; review: CompletedReview; continuationAvailable: boolean } | null {
  let found: { sessionHandle: string; review: CompletedReview; continuationAvailable: boolean } | null = null;
  const requestedInstructionsHash = identity.instructionsHash || EMPTY_INSTRUCTIONS_HASH;
  const requestedReviewerChecks = identity.reviewerChecks ?? 'none';
  const requestedReasoningEffort = normalizeReviewEffort(identity.reasoningEffort);
  for (const s of listSessions(workspace)) {
    const r = s.lastReview;
    if (
      !r ||
      !r.instructionsHash ||
      !r.reviewerChecks ||
      r.reasoningEffort === undefined ||
      s.backend !== backend ||
      r.snapshot !== identity.snapshot ||
      r.scope !== identity.scope ||
      r.model !== identity.model ||
      r.instructionsHash !== requestedInstructionsHash ||
      r.reviewerChecks !== requestedReviewerChecks ||
      r.reasoningEffort !== requestedReasoningEffort ||
      (r.projectProfileCommit ?? '') !== (identity.projectProfileCommit ?? '') ||
      (r.projectProfileHash ?? '') !== (identity.projectProfileHash ?? '')
    )
      continue;
    // Only a completed review with complete coverage and a judged verdict suppresses an unchanged repeat (FEEDBACK-061j, #284).
    if ((r.verdict !== 'READY' && r.verdict !== 'BLOCKED') || r.coverage !== 'COMPLETE') continue;
    if (!found || Date.parse(r.completedAt) > Date.parse(found.review.completedAt)) {
      found = { sessionHandle: s.sessionHandle, review: r, continuationAvailable: !active(s) && s.state === 'idle' && Boolean(s.threadId) };
    }
  }
  return found;
}

/** @throws When the sessions cannot be listed, or with an error that concerns the whole store. */
async function sweepExpiredSessions(): Promise<void> {
  const { sessions, isStoreFailure } = state();
  const removeIfExpired = async ({ handle, read }: StoredEntry) => {
    const seen = toSession(handle, read);
    if (!seen || !isSessionIdleExpired(seen)) return;
    await updateRecord({
      place: sessions.place(handle),
      read: () => readRecord(handle),
      processes: (s, answers) => void (s && active(s, answers)),
      change: (s, answers) =>
        s && isSessionIdleExpired(s, answers)
          ? { remove: true, result: undefined, stored: () => invalidateHistoryCache(handle) }
          : { result: undefined },
    });
  };
  await sweepRecords(sessions.entries(), removeIfExpired, isStoreFailure);
}
/** History keeps the events of a session whose turn runs, or when the store fails; a record that cannot be read counts as idle. */
setSessionActivityChecker(handle => {
  try {
    const raw = state().sessions.read(handle) as Partial<SessionRecord> | null | undefined;
    return isRecordedProcessAlive(raw?.activePid, raw?.activePidIdentity);
  } catch (err) {
    return !(err instanceof DamagedRecordError);
  }
});
let lastPrunedDir = '',
  lastPrunedAt = 0,
  pruning: Promise<void> | undefined;
export async function pruneExpiredSessions(force = false): Promise<void> {
  await openState();
  const dir = getSessionsDir();
  if (pruning) {
    await pruning;
    if (dir === lastPrunedDir) return;
  }
  if (!force && dir === lastPrunedDir && Date.now() - lastPrunedAt < 60000) return;
  pruning = sweepExpiredSessions();
  try {
    await pruning;
    lastPrunedDir = dir;
    lastPrunedAt = Date.now();
  } finally {
    pruning = undefined;
  }
}
