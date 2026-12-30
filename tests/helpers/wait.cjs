'use strict';

const { setTimeout: delay } = require('node:timers/promises');

// Only ends a hang: a computer can stand still for half a minute (#492), and the runner ends a test after 300 s.
const HANG_LIMIT_MS = 60_000;

/**
 * Extracts a human-readable summary from a call settlement value or rejection error
 * so a test that expected a fixture or callback to run fails with the call's error text (#305).
 */
function describeSettlement(value) {
  if (value instanceof Error) return value.code ? `[${value.code}] ${value.message}` : value.message;
  if (value && typeof value === 'object') {
    const textBlock = Array.isArray(value.content) ? value.content.find(item => item && typeof item.text === 'string') : null;
    if (textBlock) return textBlock.text;
    if (value.result && typeof value.result === 'object') {
      const nested = describeSettlement(value.result);
      if (nested) return nested;
    }
    if (value.error && typeof value.error === 'object') {
      if (value.error instanceof Error) return describeSettlement(value.error);
      const code = value.error.code ? `[${value.error.code}] ` : '';
      const message = typeof value.error.message === 'string' ? value.error.message : JSON.stringify(value.error);
      return `${code}${message}`;
    }
    if (typeof value.text === 'string') return value.text;
    if (typeof value.message === 'string') return value.message;
  }
  return JSON.stringify(value);
}

/**
 * Awaits a promise resolved by a fixture or stubbed callback, failing at once if the
 * underlying call settles first (for example returning an error before the fixture runs, #305).
 * @param ready - Promise resolved when the fixture or callback is entered.
 * @param call - Promise of the in-flight call (or async task completion) that must not settle first.
 * @param label - Short description of the awaited event for the failure message.
 * @returns The resolved value of `ready`.
 */
async function awaitBeforeCallSettles(ready, call, label = 'fixture entry') {
  const readyTag = Symbol('ready');
  const settledTag = Symbol('settled');
  const outcome = await Promise.race([
    Promise.resolve(ready).then(value => ({ tag: readyTag, value })),
    Promise.resolve(call).then(
      value => ({ tag: settledTag, rejected: false, value }),
      error => ({ tag: settledTag, rejected: true, value: error }),
    ),
  ]);
  if (outcome.tag === readyTag) return outcome.value;
  const detail = describeSettlement(outcome.value);
  throw new Error(
    `Call ${outcome.rejected ? 'rejected' : 'returned'} before ${label}: ${detail}`,
    outcome.rejected && outcome.value instanceof Error ? { cause: outcome.value } : undefined,
  );
}

/**
 * Waits for a state that no event reports.
 * @param condition - Synchronous test of the state; a truthy value ends the wait.
 * @param timeoutMs - Limit of the wait.
 * @param what - Describes the awaited state for the failure message.
 * @returns The truthy value.
 */
async function until(condition, timeoutMs, what) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = condition();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`Not within ${timeoutMs} ms: ${what()}`);
    await delay(50);
  }
}

module.exports = { HANG_LIMIT_MS, awaitBeforeCallSettles, describeSettlement, until };
