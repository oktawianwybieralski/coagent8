/**
 * How numbers that several views show are written.
 *
 * @packageDocumentation
 */

/** A duration as hours, minutes and seconds. */
export function formatDuration(ms: number): string {
  const seconds = Math.floor(ms / 1000);
  const h = Math.floor(seconds / 3600),
    m = Math.floor((seconds % 3600) / 60),
    s = seconds % 60;
  return h ? `${h}h ${m}m` : m ? `${m}m ${s}s` : `${s}s`;
}

/** Cents from 1 USD up; two significant digits below, down to a millionth of a dollar. */
export function formatUsd(amount: number): string {
  if (amount >= 1) return amount.toFixed(2);
  if (amount < 0.000001) return amount === 0 ? '0' : '<0.000001';
  return String(Number(amount.toFixed(Math.min(6, 1 - Math.floor(Math.log10(amount))))));
}
