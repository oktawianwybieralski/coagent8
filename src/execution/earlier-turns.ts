/**
 * What the result of a later turn keeps of the turns it replaces.
 *
 * @packageDocumentation
 */
import type { EarlierReviewRound, TaskExecutionResult } from '../contracts/execution.js';
import { MAX_ADAPTER_WARNINGS, UNCONFIRMED_TREE_WARNING } from './controller.js';
import { truncateToByteLength } from './runtime/stream.js';

/** Longest text of earlier answers in one result, so a task of many turns stays within its record's read limit. */
const MAX_EARLIER_OUTPUT_BYTES = 1024 * 1024;

/** Marks a warning that may no longer hold after a later turn. */
const EARLIER_TURN = 'Earlier turn: ';

/**
 * The later result with the warnings of the one it replaces (#407).
 *
 * @remarks
 * The later turn's own warnings come first, unchanged. The earlier ones follow, marked once, without
 * repeats, and cut silently at the cap as adapter warnings are; a newer turn's come before an older's,
 * so the cut takes the oldest. {@link UNCONFIRMED_TREE_WARNING} is the exception: a later turn does not
 * end a process that may still run, so it follows the own warnings unmarked, once, outside the cap.
 * @param earlier - Warnings of the replaced result, which may already hold marked ones.
 * @param next - The result that replaces it.
 */
export function withEarlierWarnings(earlier: readonly string[], next: TaskExecutionResult): TaskExecutionResult {
  const own = new Set(next.warnings.map(warning => EARLIER_TURN + warning));
  const marked = earlier.map(warning => (warning.startsWith(EARLIER_TURN) ? warning : EARLIER_TURN + warning));
  const current =
    earlier.includes(UNCONFIRMED_TREE_WARNING) && !next.warnings.includes(UNCONFIRMED_TREE_WARNING) ? [UNCONFIRMED_TREE_WARNING] : [];
  const kept = [...new Set(marked)]
    .filter(warning => !own.has(warning) && warning !== EARLIER_TURN + UNCONFIRMED_TREE_WARNING)
    .slice(0, MAX_ADAPTER_WARNINGS);
  return { ...next, warnings: [...next.warnings, ...current, ...kept] };
}

/**
 * A later turn's result with the earlier warnings and denials. Denials are kept because what was
 * refused stays refused access of this task, whatever a later turn did; equal ones stand once.
 */
export function afterReplacedTurn(earlier: TaskExecutionResult, next: TaskExecutionResult): TaskExecutionResult {
  const all = [...(earlier.result.denials ?? []), ...(next.result.denials ?? [])];
  const denials = [...new Map(all.map(denial => [JSON.stringify([denial.operation, denial.path, denial.reason]), denial])).values()];
  return withEarlierWarnings(earlier.warnings, { ...next, result: { ...next.result, ...(denials.length ? { denials } : {}) } });
}

/** The result after one more turn: its own, with the earlier answers, warnings and denials kept. */
export function afterFurtherTurn(earlier: TaskExecutionResult, next: TaskExecutionResult): TaskExecutionResult {
  const earlierOutput = [earlier.earlierOutput, earlier.result.output].filter(text => text?.trim()).join('\n\n');
  return {
    ...afterReplacedTurn(earlier, next),
    ...(earlierOutput ? { earlierOutput: truncateToByteLength(earlierOutput, MAX_EARLIER_OUTPUT_BYTES) } : {}),
  };
}

/**
 * The result after one more round of a review: its own verdict and answer, with each earlier round kept apart, the
 * newest first, so that the envelope of none is taken for another's. Beyond the bound the oldest are cut.
 */
export function afterReviewRound(earlier: TaskExecutionResult, next: TaskExecutionResult): TaskExecutionResult {
  let left = MAX_EARLIER_OUTPUT_BYTES;
  const rounds: EarlierReviewRound[] = [
    { output: earlier.result.output, turn: earlier.meta.turn, ...(earlier.review ? { review: earlier.review } : {}) },
    ...(earlier.earlierRounds ?? []),
  ];
  const earlierRounds = rounds.map(round => {
    const output = truncateToByteLength(round.output, left);
    left -= Buffer.byteLength(output);
    return { ...round, output };
  });
  return { ...afterReplacedTurn(earlier, next), earlierRounds };
}
