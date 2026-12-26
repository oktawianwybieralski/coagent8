'use strict';

/** A process that holds a lock of `src/storage/process-lock.ts`; tests/helpers/worker.cjs drives it. */
require('tsx/cjs');
const { withProcessLock } = require('../../src/storage/process-lock.ts');

let release;
const commands = {
  /** Answers once it holds the lock, and keeps it until `release` or the end of the process. */
  hold: ({ file }) =>
    new Promise((resolve, reject) => {
      withProcessLock(file, () => {
        resolve('held');
        return new Promise(done => (release = done));
      }).catch(reject);
    }),
  /** Counts in a file that nobody else may touch meanwhile. */
  async count({ file, counter, times }) {
    const fs = require('node:fs');
    for (let i = 0; i < times; i++) {
      await withProcessLock(
        file,
        async () => {
          const before = Number(fs.readFileSync(counter, 'utf8'));
          await new Promise(resolve => setTimeout(resolve, 2));
          fs.writeFileSync(counter, String(before + 1));
        },
        { timeoutMs: 60_000 },
      );
    }
  },
  /** Stops the whole process, as a debugger or a suspended computer does. */
  block({ ms }) {
    process.send({ result: 'blocked' });
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  },
};

process.on('message', async ({ command, ...rest }) => {
  if (command === 'release') return release();
  try {
    const result = await commands[command](rest);
    if (command !== 'block') process.send({ result });
  } catch (err) {
    process.send({ error: err.stack });
  }
});
process.on('disconnect', () => process.exit());
process.send({ result: 'ready' });
