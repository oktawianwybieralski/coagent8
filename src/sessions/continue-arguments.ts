/**
 * What the next call of a role needs when it continues a session by calling its tool again (#505).
 *
 * @packageDocumentation
 */
import type { TaskRole } from '../contracts/index.js';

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
