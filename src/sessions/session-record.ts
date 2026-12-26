/**
 * What tells a valid session record from a damaged one, whatever store it comes from.
 *
 * @packageDocumentation
 */
import path from 'node:path';
import { PROVIDERS } from '../contracts/index.js';
import { TASK_ROLES } from '../contracts/execution.js';
import { sanitizeHandle } from './identity.js';
import type { CompletedReview, SessionRecord } from './types.js';

/** Longest stored review reason; the reference to it stays bounded. */
export const MAX_REVIEW_REASON_CHARS = 600;
const boundedString = (value: unknown, max: number): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= max;
/** Normalizes a reasoning effort for review identity matching: trimmed lower case, or null when absent/blank (#307). */
export function normalizeReviewEffort(effort?: string | null): string | null {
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
/**
 * The session a stored value holds, with what older versions left out filled in.
 * @param raw - The parsed value; it is not changed.
 * @returns Null when the value is no valid session of this handle.
 */
export function parseSession(raw: unknown, handle: string): SessionRecord | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const s = { ...(raw as SessionRecord) };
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
