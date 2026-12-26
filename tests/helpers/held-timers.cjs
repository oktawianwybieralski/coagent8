'use strict';

/** The longest delay Node accepts: a held timer does not fire during a test. */
const HELD_MS = 2 ** 31 - 1;

/**
 * Holds the timers of the given lengths that are set through the global `setTimeout`, so that a slow
 * computer cannot reach them; every other timer stays real. Unlike `mock.timers`, which holds all.
 * @param mock - The `mock` of `node:test`.
 * @param lengths - Delays in ms.
 * @returns `fire(ms)` runs the held timers of one length in the order they were set. As between the
 * timers of Node, the pending microtasks run after each, and a timer cleared meanwhile does not run;
 * the promise resolves after the last one. `lengths()` are the given lengths that a timer was set
 * with; `restore()` ends it.
 */
function holdTimers(mock, lengths) {
  const { setTimeout: set, clearTimeout: clear } = globalThis;
  const held = new Map();
  const seen = new Set();
  const mocks = [
    mock.method(globalThis, 'setTimeout', (callback, ms, ...args) => {
      if (!lengths.includes(ms)) return set(callback, ms, ...args);
      const timer = set(callback, HELD_MS, ...args);
      seen.add(ms);
      held.set(timer, { ms, run: () => callback(...args) });
      return timer;
    }),
    mock.method(globalThis, 'clearTimeout', timer => {
      held.delete(timer);
      clear(timer);
    }),
  ];
  return {
    async fire(ms) {
      // A timer that a callback sets is not due yet, so only those held now are run.
      for (const [timer, entry] of [...held]) {
        if (entry.ms !== ms || !held.delete(timer)) continue;
        clear(timer);
        entry.run();
        await new Promise(resolve => setImmediate(resolve));
      }
    },
    lengths: () => seen,
    restore() {
      for (const mocked of mocks) mocked.mock.restore();
      for (const timer of held.keys()) clear(timer);
      held.clear();
    },
  };
}

module.exports = { holdTimers };
