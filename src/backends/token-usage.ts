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

/**
 * Whether a result's usage lacks or undercounts the input or output that parts of its turn
 * already reported, as the zeroed usage of an error result does (#397).
 */
export function reportsLess(result: TokenUsage | undefined, parts: TokenUsage): boolean {
  return (['inputTokens', 'outputTokens'] as const).some(field => (result?.[field] ?? 0) < (parts[field] ?? 0));
}
