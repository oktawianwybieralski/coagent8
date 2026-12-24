/** Adds up the token counts a backend reported in parts. @packageDocumentation */
import type { TokenUsage } from '../contracts/index.js';

const COUNTS = [
  'inputTokens',
  'cachedInputTokens',
  'cacheWriteInputTokens',
  'cacheWriteLongInputTokens',
  'outputTokens',
  'reasoningTokens',
  'totalTokens',
] as const;

/**
 * The usage of a part that ended early and reported no counts. It tells {@link sumUsage} to
 * keep the other parts' counts, unlike a part that succeeded without counts.
 */
export const ENDED_EARLY: Readonly<TokenUsage> = Object.freeze({ source: 'provider', incomplete: true });

/** The usage as a result states it: none when it holds no count. */
export function reportedUsage(usage: TokenUsage | undefined): TokenUsage | undefined {
  return usage && COUNTS.some(field => usage[field] !== undefined) ? usage : undefined;
}

/**
 * The sum of the usage of a turn's parts.
 * @param parts - One entry per part: {@link ENDED_EARLY} for one that ended early without
 * counts, undefined for one that succeeded without them.
 * @returns A sum of complete parts has only the counts all of them report, and none when a
 * part reported nothing: a partial count would pass for the whole (AX-001c). When a part is
 * marked incomplete the sum is marked too and keeps every reported count, since it then
 * claims no more than a lower bound (#397). An incomplete sum without counts is returned as
 * {@link ENDED_EARLY} is, so a later sum still knows; {@link reportedUsage} drops it.
 */
export function sumUsage(parts: readonly (TokenUsage | undefined)[]): TokenUsage | undefined {
  const reported = parts.filter((part): part is TokenUsage => part !== undefined);
  const incomplete = reported.some(part => part.incomplete);
  if (!incomplete && reported.length < parts.length) return undefined;
  const sum: TokenUsage = { source: 'provider' };
  for (const field of COUNTS) {
    const values = reported.flatMap(part => part[field] ?? []);
    if (values.length === 0 || (!incomplete && values.length < reported.length)) continue;
    sum[field] = values.reduce((total, value) => total + value, 0);
  }
  return incomplete ? { ...sum, incomplete } : reportedUsage(sum);
}

/** Whether a result's usage lacks or undercounts the input or output its turn's parts reported. */
function reportsLess(result: TokenUsage | undefined, parts: TokenUsage): boolean {
  return (['inputTokens', 'outputTokens'] as const).some(field => (result?.[field] ?? 0) < (parts[field] ?? 0));
}

/**
 * What a failed result counts (#397). Its usage can be all zeros (Agent SDK documentation
 * "Track cost and usage", read 2026-12-24), so zeros do not show that nothing was used.
 * @param result - The usage the failed result states.
 * @param parts - The sum of what the parts of its turn reported before it.
 * @returns The parts when the result reports less, {@link ENDED_EARLY} when the result has no
 * count above zero and the parts do not replace it, otherwise the result's usage.
 */
export function failedResultUsage(result: TokenUsage | undefined, parts: TokenUsage | undefined): TokenUsage | undefined {
  if (parts && reportsLess(result, parts)) return parts;
  return result && COUNTS.some(field => (result[field] ?? 0) > 0) ? result : ENDED_EARLY;
}
