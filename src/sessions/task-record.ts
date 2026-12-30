/**
 * The record of a task, and what tells a valid one from a damaged one, whatever store it comes from.
 *
 * @packageDocumentation
 */
import type { EstimatedCost, TaskExecutionResult, TaskRole, TimeoutBound, TokenUsage } from '../contracts/index.js';

/** What the end of a turn gives a task record: the result it stores, and the numbers beside it. */
export interface FormattedTaskOutcome {
  text: string;
  isError: boolean;
  usage?: TokenUsage;
  cost?: EstimatedCost;
}

/**
 * State of a task. `rate_limited` is final like `failed`: the turn stopped at the provider's limit
 * (`RATE_LIMITED`), its work stays in the workspace, and the caller continues the session (#262).
 */
export type TaskState = 'running' | 'completed' | 'failed' | 'cancelled' | 'timed_out' | 'interrupted' | 'rate_limited';

export interface DelegationTask {
  schemaVersion: 1;
  taskHandle: string;
  state: TaskState;
  /** Tool role that started the task; omitted in records written before `review` and `consult` added async mode. */
  role?: TaskRole;
  workspace: string;
  sessionHandle: string;
  backend: string;
  model: string | null;
  /** The server process that owns the worker. */
  serverPid: number;
  /** Identity of `serverPid`, so a reused PID is not taken for the running server. */
  serverIdentity?: string;
  startedAt: string;
  finishedAt?: string;
  /** The calling agent's own session, when its client exposes one; a label, never an authority. */
  callerSession?: string;
  /** Hash of the request behind a caller's request id. */
  requestFingerprint?: string;
  /** The root whose budget and cancellation this task shares; absent on a synchronous-era record. */
  rootHandle?: string;
  /** The parent of this task in its root. */
  parentTask?: string;
  /** Place in the root's tree, the first level being 1. */
  depth?: number;
  /** Workspace-relative paths the worker may change; empty or absent means the whole workspace. */
  scope?: readonly string[];
  /** The checks the caller gave a `delegate` or `review` task, used again when it is continued. */
  checks?: readonly string[];
  /** Whether a `delegate` task runs the server-owned loop; absent on records written before #330. */
  loop?: boolean;
  /**
   * What the caller first asked, kept by follow-ups: the `task` of that call, for a `consult` with its files
   * and questions, and empty for a `review` without one (#330, #477).
   */
  originalTask?: string;
  /** What a `review` reviews and whether its reviewer may run checks, to collect and ask the same again (#477). */
  reviewRequest?: { target: string; reviewerChecks: 'none' | 'run' };
  /** Follow-up texts of this task chain, without those in `queuedMessages` (#330). */
  messages?: readonly string[];
  /** Follow-up messages accepted for a running task and not yet delivered (#330). */
  queuedMessages?: readonly string[];
  /** The hashed key of each message that came with a `request_id` while this task ran (#330). */
  messageRequests?: readonly string[];
  /** Task handle of the ended task this task continues (#330). */
  continues?: string;
  /** Task handle of the single successor task that continued this task (#330). */
  continuedBy?: string;
  /** Server process PID that claimed `continuedBy` before the successor record existed (#330). */
  continuedByPid?: number;
  /** Process identity of `continuedByPid`, so a reused PID is not taken for the claiming server. */
  continuedByIdentity?: string;
  /** Explicit reasoning effort passed to the task, kept for continuations and seeds (#330). */
  reasoningEffort?: string;
  /** Effort the first turn ran with, a configured default included; read for display, never to continue. */
  turnEffort?: string;
  /** Token counts of the turn whose result the task holds, when the CLI reported them. */
  usage?: TokenUsage;
  /** List-price estimate of `usage`, stored at the end when the price is known. */
  cost?: EstimatedCost;
  /** The CLI's own session id when a `delegate` or `consult` task ended, so it can continue after the session record expired (#330). */
  nativeSessionId?: string;
  /**
   * What the CLI's session held when the task ended, stored with `nativeSessionId` (#363):
   * the hash of the project instructions, or null for none. Absent, or a hash that no text has, means
   * not known.
   */
  projectInstructionsHash?: string | null;
  /** Explicit `timeout_ms` passed to the task, kept for continuations (#330). */
  requestedTimeoutMs?: number;
  /** Explicit `output_price_below` passed to the task, kept for continuations and seeds (#330). */
  outputPriceBelow?: number;
  /** For `rate_limited`: when the provider's limit resets (ISO 8601), if its error said so. */
  resumeAfter?: string;
  /** Effective turn budget in milliseconds when the task started. */
  timeoutMs?: number;
  /** Which limit bounded `timeoutMs`. */
  timeoutBound?: TimeoutBound;
  /** Server-derived review verdict for `review` tasks. */
  review?: TaskExecutionResult['review'];
  /** The complete result as the tool formats it, written before the state turns terminal. */
  result?: { text: string; isError: boolean };
}

/** Whether a stored value has what tells the state of a task and whose it is. */
export function isTaskShaped(value: unknown): value is DelegationTask {
  const task = value as Partial<DelegationTask> | null;
  return typeof task?.state === 'string' && typeof task.workspace === 'string';
}
