/**
 * Whether a session can go on, by a call of a role's tool or by a message to one of its tasks, and what that
 * call needs (#505).
 *
 * @packageDocumentation
 */
import type { TaskRole } from '../contracts/index.js';
import { getSession, unavailableSessionState } from './session.js';
import type { DelegationTask } from './task-record.js';
import type { SessionRecord } from './types.js';

/** A session takes over none of these arguments. */
const WITH_HANDLE: Readonly<Record<TaskRole, (handle: string) => string>> = Object.freeze({
  consult: handle => `${handle} and a task that says how to go on`,
  review: handle => `${handle} and whichever of target, task, checks and reviewer_checks you passed`,
  delegate: handle => `${handle}, a task that says how to go on, and whichever of scope, checks and loop you passed`,
});

/**
 * @param handle - How the text names the session handle.
 * @returns What follows "call <role> again with".
 */
export function continueArguments(role: TaskRole, handle: string): string {
  return WITH_HANDLE[role](handle);
}

/**
 * What a call of a role's tool can do with a session: `resume` it, go on in it only `with_request`, or
 * `none`. Without the CLI's own session only a review goes on, and it has to be told the request again.
 * @param session - The record when a turn may still use it, else null.
 */
export function sessionContinuation(role: TaskRole, session: SessionRecord | null): 'resume' | 'with_request' | 'none' {
  if (session?.threadId) return 'resume';
  return session && role === 'review' ? 'with_request' : 'none';
}

/** What follows "call <role> again with" for a task whose record cannot give its request to a new call. */
export function againArguments(role: TaskRole, session: SessionRecord | null, sessionHandle: string): string {
  const handle = `session_handle=${sessionHandle}`;
  const continuation = sessionContinuation(role, session);
  if (continuation === 'resume') return continueArguments(role, handle);
  return `the full request${continuation === 'with_request' ? ` and ${handle}` : ''}`;
}

/**
 * Where a message to an ended task would run: in the live record of its session, in the CLI's own session
 * that an expired record leaves (`resumedId`), or in a new one seeded with the stored task text (`seeds`).
 * @param task - A record that holds its request.
 * @returns With `refused` when a new session is needed and the record has no task text to seed it with.
 */
export function messageSession(task: DelegationTask, workspace: string) {
  const recordState = task.sessionHandle ? unavailableSessionState(task.sessionHandle, workspace) : undefined;
  const nativeSessionId = recordState === 'closed' || recordState === 'invalidated' ? undefined : task.nativeSessionId;
  const session = task.sessionHandle ? getSession(task.sessionHandle, { backend: task.backend, workspace }) : null;
  const resumedId = session ? undefined : nativeSessionId;
  const seeds = !session?.threadId && !resumedId;
  return { session, resumedId, seeds, refused: seeds && task.originalTask === undefined };
}
