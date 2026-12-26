'use strict';

/** A process that migrates a data directory and ends or stops at a chosen operation; tests/helpers/worker.cjs drives it. */
require('tsx/cjs');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const { interceptOperations, refusalOf } = require('../../helpers/disk-operations.cjs');
const { migrate } = require('../../helpers/migration-case.cjs');

let resume = () => {};

/**
 * Migrates. All numbers count the operations that change the disk.
 * @param killAfter - Ends the process as a crash does, right after this operation.
 * @param failAt - Refuses this operation, and each later one with the same name and target, as a full disk.
 * @param hangBefore - Stops here without renewing a lease, says `hanging` on stdout, and goes on after `resume`.
 */
async function run({ dataDir, folders, killAfter, failAt, hangBefore }) {
  let refused;
  const operations = [];
  const keyOf = ({ name, target }) => `${name} ${target}`;
  const restore = interceptOperations({
    before(operation) {
      operations.push(operation);
      if (operation.n === failAt) refused = keyOf(operation);
      if (refused === keyOf(operation)) throw refusalOf(operation, 'ENOSPC');
      if (operation.n !== hangBefore) return undefined;
      const { utimes } = fsp;
      fsp.utimes = () => Promise.resolve();
      fs.writeSync(1, 'hanging\n');
      return new Promise(resolve => {
        resume = () => {
          fsp.utimes = utimes;
          resolve();
        };
      });
    },
    after({ n }) {
      if (n === killAfter) process.kill(process.pid, 'SIGKILL');
    },
  });
  try {
    const { isNew } = await migrate({ dataDir, folders });
    return { isNew, operations };
  } catch (err) {
    return { error: err.message, code: err.code, operations };
  } finally {
    restore();
  }
}

process.on('message', async ({ command, ...rest }) => {
  if (command === 'resume') return resume();
  try {
    process.send({ result: await run(rest) });
  } catch (err) {
    process.send({ error: err.stack });
  }
});
process.on('disconnect', () => process.exit());
process.send({ result: 'ready' });
