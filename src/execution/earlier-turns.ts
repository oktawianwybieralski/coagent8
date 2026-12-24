/**
 * What the result of a later turn keeps of the turns it replaces.
 *
 * @packageDocumentation
 */
import type { TaskExecutionResult } from '../contracts/execution.js';
import { MAX_ADAPTER_WARNINGS, UNCONFIRMED_TREE_WARNING } from './controller.js';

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
