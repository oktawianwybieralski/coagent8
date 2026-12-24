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
 * The sum of the usage of a turn's parts.
 * @param parts - One entry per part; undefined for a part that reported nothing.
 * @returns A sum of complete parts has only the counts all of them report, and none when a
 * part reported nothing: a partial count would pass for the whole (AX-001c). When a part is
 * marked incomplete the sum is marked too and keeps every reported count, since it then
 * claims no more than a lower bound (#397). Undefined when no count is left.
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
  if (Object.keys(sum).length === 1) return undefined;
  return incomplete ? { ...sum, incomplete } : sum;
}

/**
 * Whether a result's usage lacks or undercounts the input or output that parts of its turn
 * already reported, as the zeroed usage of an error result does (#397).
 */
export function reportsLess(result: TokenUsage | undefined, parts: TokenUsage): boolean {
  return (['inputTokens', 'outputTokens'] as const).some(field => (result?.[field] ?? 0) < (parts[field] ?? 0));
}
