'use strict';

/**
 * The stdio server with its state in the database. `COAGENT8_FIXTURE_HOST` simulates a computer on
 * which the database cannot be used: `old-node` or `network`. `COAGENT8_FIXTURE_BOUNDS` has the bounds of the
 * migration as JSON. With `COAGENT8_FIXTURE_GATE` the migration stops when the sessions are moved and the tasks are not:
 * it creates `<gate>.held` and goes on once `<gate>.open` exists. At its end the process reports on
 * stderr whether it loaded `node:sqlite`.
 */
require('tsx/cjs');
const fs = require('node:fs');
const { setTimeout: delay } = require('node:timers/promises');
const fsp = require('node:fs/promises');

const host = process.env.COAGENT8_FIXTURE_HOST;
// The number of NFS in include/uapi/linux/magic.h.
if (host === 'network') fsp.statfs = async () => ({ type: 0x6969 });

process.on('exit', () => {
  process.stderr.write(`sqlite loaded: ${process.moduleLoadList.includes('NativeModule sqlite')}\n`);
});
const gate = process.env.COAGENT8_FIXTURE_GATE;
if (gate) {
  require('../../helpers/disk-operations.cjs').interceptOperations({
    async before({ name, target }) {
      if (name !== 'rename' || !/delegations > .*delegations\.backup-/.test(target)) return;
      fs.writeFileSync(`${gate}.held`, '');
      while (!fs.existsSync(`${gate}.open`)) await delay(10);
    },
  });
}
const bounds = process.env.COAGENT8_FIXTURE_BOUNDS;
require('../../../src/mcp/stdio-server.ts').serveStdio(bounds ? { moveBounds: JSON.parse(bounds) } : {});
// Only after the start, which refuses such a Node.js itself: the check before the database is opened is a second one.
if (host === 'old-node') Object.defineProperty(process, 'versions', { value: { ...process.versions, sqlite: '3.50.4' } });
