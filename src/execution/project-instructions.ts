/**
 * Pure delivery and session-hash transition logic for project profile instructions (#335).
 *
 * @packageDocumentation
 */

import { createHash } from 'node:crypto';

const PROJECT_INSTRUCTIONS_CLEARED_LINE = '[PROJECT INSTRUCTIONS] The earlier project instructions of this session no longer apply.';

/**
 * Stands for instructions the native thread may hold but nothing tells which (#363). No text has
 * this hash, so {@link planProjectInstructions} gives a resumed thread the current instructions or
 * says that earlier ones no longer apply.
 */
export const UNKNOWN_INSTRUCTIONS_HASH = '0'.repeat(64);

/**
 * The `projectInstructionsHash` for a session record that takes over a native thread.
 *
 * @param recorded - What each finished turn record of the thread says it held, oldest first: a
 * hash, null for none, undefined for not known.
 * @returns The latest known state. When the latest is not known: {@link UNKNOWN_INSTRUCTIONS_HASH}
 * if any record names a hash, else none.
 */
export function carriedInstructionsHash(recorded: readonly (string | null | undefined)[]): string | undefined {
  const latest = recorded.at(-1);
  if (latest !== undefined) return latest ?? undefined;
  return recorded.some(Boolean) ? UNKNOWN_INSTRUCTIONS_HASH : undefined;
}

/** Inputs to {@link planProjectInstructions}. */
export interface ProjectInstructionPlanInput {
  /** Whether the launch starts a fresh native thread (`!session.threadId` or `freshNativeSession`). */
  isFreshNativeThread: boolean;
  /** `projectInstructionsHash` of the session: a SHA-256 hex digest or {@link UNKNOWN_INSTRUCTIONS_HASH}; `undefined` = none. */
  storedInstructionsHash: string | undefined;
  /** Current commit's project instructions text (`undefined` or empty when empty or no project applies). */
  instructionsText: string | undefined;
  /** How the backend receives non-empty instructions on a fresh native thread. */
  delivery: 'native' | 'prompt';
}

/** Delivery plan and resulting session hash state for one turn. */
export interface ProjectInstructionPlan {
  /** SHA-256 of the wanted non-empty instructions text, or `undefined` when empty or absent. */
  wantedHash: string | undefined;
  /** Text block to place before the task text, or `undefined` when nothing should be added. */
  promptPrefix: string | undefined;
}

function hashProjectInstructions(instructionsText: string | undefined): string | undefined {
  return instructionsText ? createHash('sha256').update(instructionsText, 'utf8').digest('hex') : undefined;
}

/**
 * Decides how project instructions are delivered for one turn, taking the stored
 * `projectInstructionsHash` as what the session's native thread holds (`undefined` = none,
 * {@link UNKNOWN_INSTRUCTIONS_HASH} = not known).
 *
 * @param input - Thread freshness, stored session hash, current instructions, and backend delivery mode.
 * @returns The wanted hash and optional prompt prefix.
 */
export function planProjectInstructions(input: ProjectInstructionPlanInput): ProjectInstructionPlan {
  const wantedHash = hashProjectInstructions(input.instructionsText);
  const heldHash = input.isFreshNativeThread ? undefined : input.storedInstructionsHash;
  if (wantedHash === heldHash) {
    return { wantedHash, promptPrefix: undefined };
  }
  if (input.isFreshNativeThread && input.delivery === 'native') {
    return { wantedHash, promptPrefix: undefined };
  }
  if (wantedHash !== undefined && input.instructionsText) {
    const promptPrefix = [
      '[PROJECT INSTRUCTIONS]',
      'These instructions replace any earlier project instructions of the session.',
      input.instructionsText,
      '[END PROJECT INSTRUCTIONS]',
    ].join('\n');
    return { wantedHash, promptPrefix };
  }
  return { wantedHash, promptPrefix: PROJECT_INSTRUCTIONS_CLEARED_LINE };
}

/**
 * Computes the `projectInstructionsHash` patch for the session record of a turn whose CLI may have run:
 * - On success: stores `plan.wantedHash` (or clears the field when `undefined`).
 * - On a failed fresh native turn: clears any previously stored hash because the new thread's state is unconfirmed.
 * - On a failed resumed turn with a prompt prefix: stores {@link UNKNOWN_INSTRUCTIONS_HASH}, since
 *   the thread may or may not have heard it (#396).
 * - On a failed resumed turn without one: returns `{}` so the stored hash stays untouched.
 *
 * @param plan - The pre-turn plan from {@link planProjectInstructions}.
 * @param isFreshNativeThread - Whether this launch started a fresh native thread.
 * @param turnSucceeded - Whether the backend turn completed without error.
 * @returns Partial session record update for `projectInstructionsHash`.
 */
export function sessionInstructionHashUpdate(
  plan: ProjectInstructionPlan,
  isFreshNativeThread: boolean,
  turnSucceeded: boolean,
): { projectInstructionsHash?: string } {
  if (turnSucceeded) return { projectInstructionsHash: plan.wantedHash };
  if (isFreshNativeThread) return { projectInstructionsHash: undefined };
  return plan.promptPrefix === undefined ? {} : { projectInstructionsHash: UNKNOWN_INSTRUCTIONS_HASH };
}
