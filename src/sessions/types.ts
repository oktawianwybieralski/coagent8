import type { TaskRole } from '../contracts/execution.js';

/**
 * Represents a persistent multi-turn agent conversation session.
 */
export interface SessionRecord {
  /** The calling agent's session in a client that exposes one. A label: it filters, never authorizes. */
  callerSession?: string;
  /** Identity of `activePid`, so a reused PID is not taken for the running server. */
  activePidIdentity?: string | null;
  schemaVersion?: 2;
  state?: 'idle' | 'running' | 'invalidated' | 'closed';
  turnToken?: string | null;
  turnCount?: number;
  model?: string;
  /** Reasoning effort of the last turn; a continuation reuses it with the session's model. */
  reasoningEffort?: string;
  /**
   * What the turn that last started runs, for display only. It counts while `turnToken` matches, so a turn
   * that stored none is not shown with that of an earlier one.
   */
  turnRun?: { turnToken: string; model?: string; effort?: string };
  cliVersion?: string;
  safetyProfile?: string;
  /**
   * Set once, when the session is created by a `workspace-write` call (`DELEGATE-001w`);
   * absent means read-only. A call with the other profile cannot continue the session.
   */
  profile?: 'workspace-write';
  /**
   * The role of the call that created the session (#210); absent in records written before it.
   * It agrees with `profile`: only `delegate` writes.
   */
  role?: TaskRole;
  lastErrorCode?: string;
  /** Public session handle identifier. */
  sessionHandle: string;
  /** Concrete CLI provider used for this session: codex, claude or agy. */
  backend: string;
  /** CLI-native thread ID or conversation token for resuming turns. */
  threadId: string | null;
  /** Canonical workspace path bound to this session. */
  workspace: string;
  /** CoAgent8 server process PID owning the active turn, not the backend CLI child PID. */
  activePid: number | null;
  /** Timestamp when the currently active turn started execution. */
  activeTurnAt: number | null;
  /** ISO timestamp when the session was created. */
  createdAt: string;
  /** ISO timestamp when the session was last accessed or updated. */
  lastUsedAt: string;
  /**
   * For a session whose last turn stopped at a provider rate limit: when the limit resets
   * (ISO 8601). Keeps the session alive until `resumeAfter` (bounded to 8 days) plus the normal
   * idle lifetime (#330).
   */
  resumeAfter?: string;
  /** Identity and server verdict of this session's last completed review turn (`AX-007c`). */
  lastReview?: CompletedReview;
  /** Snapshot allocation directory name (`<key>-<id>`) of the last snapshot review turn; snapshot directories are never reused, so a differing or workspace directory forces a fresh native session (#290). */
  snapshotName?: string;
  /**
   * SHA-256 hex digest of the project instructions the session's native thread holds; absent = none (#335),
   * and a digest that no text has = not known (#396).
   */
  projectInstructionsHash?: string;
}

/**
 * Identity of a review request: an equal identity in the same workspace reviews the same
 * collected input with the same reviewer (`AX-007c`).
 */
export interface ReviewIdentity {
  /** Server-collected snapshot identity and digest of the review input. */
  snapshot: string;
  /** Collected scope label. */
  scope: string;
  /** Resolved model; null when the provider default runs. */
  model: string | null;
  /**
   * SHA-256 hex digest of the normalized (trimmed) `task`; absent in records written before #268,
   * which never match so a new review runs once after the upgrade.
   */
  instructionsHash?: string;
  /**
   * Resolved `reviewerChecks` setting (`'none' | 'run'`); absent in records written before #296,
   * which never match so a new review runs once after the upgrade.
   */
  reviewerChecks?: 'none' | 'run';
  /**
   * Effective reasoning effort in lower case, or `null` when none is resolved; absent in records
   * written before #307, which never match so a new review runs once after the upgrade.
   */
  reasoningEffort?: string | null;
  /** Commit SHA of the active project profile when this review ran (`#335`). */
  projectProfileCommit?: string;
  /** Content hash of the active project profile when this review ran (`#335`). */
  projectProfileHash?: string;
}

/** A completed review turn: its identity and the server verdict it received. */
export interface CompletedReview extends ReviewIdentity {
  verdict: 'READY' | 'BLOCKED';
  /** Review coverage evaluated from the state envelope (`FEEDBACK-061j`). */
  coverage?: 'COMPLETE' | 'PARTIAL';
  /** Bounded server reason of a BLOCKED verdict. */
  reason?: string;
  /** ISO timestamp of completion. */
  completedAt: string;
}

/**
 * Generic result wrapper for session operations.
 */
export interface SessionResult<T = void> {
  /** Whether the session operation succeeded. */
  ok: boolean;
  /** Error message if operation failed. */
  error?: string;
  /** Payload returned on success. */
  data?: T;
}

/**
 * Result of attempting to acquire exclusive turn ownership on a session.
 */
export interface AcquireSessionResult {
  /** Session record if successfully acquired. */
  session?: SessionRecord;
  /** Error message describing contention or validation failure. */
  error?: string;
}

/**
 * Query criteria for retrieving a session.
 */
export interface GetSessionOptions {
  /** Target backend filter. */
  backend?: string;
  /** Workspace directory filter. */
  workspace?: string;
}
