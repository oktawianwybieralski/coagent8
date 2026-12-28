/**
 * What a further round of a review is given of the request and of the rounds before it (#477, #494).
 *
 * @packageDocumentation
 */
import { truncateToByteLength } from '../../execution/runtime/stream.js';
import { MAX_PASSED_ON_BYTES, reportsBlocker } from '../../review/index.js';

/**
 * Builds what a reviewer is told was asked for, combining the original task and every follow-up
 * message sent since (#330). Without a stored original task, the messages alone describe it.
 */
export function formatLoopReviewTask(originalTask: string | undefined, messages: readonly string[]): string {
  if (!messages.length) return originalTask ?? '';
  if (!originalTask && messages.length === 1) return messages[0];
  const heading = originalTask ? `${originalTask}\n\nFollow-up messages sent since:` : 'Messages sent, oldest first:';
  return [heading, ...messages.map((msg, i) => `${i + 1}. ${msg}`)].join('\n');
}

/** One finished round, as a later one may get it. */
export interface FinishedRound {
  /** Names the round in the request and in a warning. */
  name: string;
  /** Its result as the caller reads it. */
  text: string;
  /** It judged the whole change, so the rounds before it add nothing. */
  judgedWhole: boolean;
  /** Where the whole result is, when it is cut here. */
  whole: string;
}

/**
 * The results a new round checks again: those with a P1 or P2 finding, from the last round that judged the
 * whole change on. They go on as they are, within {@link MAX_PASSED_ON_BYTES} together.
 * @param rounds - The finished rounds, the newest first; read only as far as needed.
 * @param warnings - Gets a warning when a result is cut.
 */
export function passOnResults(rounds: Iterable<FinishedRound>, warnings: string[]): string {
  const results: string[] = [];
  let left = MAX_PASSED_ON_BYTES;
  for (const { name, text, judgedWhole, whole } of rounds) {
    if (reportsBlocker(text)) {
      const kept = truncateToByteLength(text, left, '');
      left -= Buffer.byteLength(kept);
      results.push(`Review round ${name}:`, kept);
      if (kept !== text) {
        results.push(`[The result is cut here; the whole is in ${whole}.]`);
        warnings.push(`The result of the earlier review ${name} was cut in the request of this one: it is too long.`);
      }
    }
    if (judgedWhole) break;
  }
  return results.join('\n');
}
