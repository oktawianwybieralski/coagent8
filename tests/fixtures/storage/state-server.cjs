'use strict';

/**
 * The stdio server with its state in the database. `COAGENT8_FIXTURE_HOST` simulates a computer on
 * which the database cannot be used: `old-node` or `network`. At its end the process reports on
 * stderr whether it loaded `node:sqlite`.
 */
require('tsx/cjs');
const fsp = require('node:fs/promises');

const host = process.env.COAGENT8_FIXTURE_HOST;
// The number of NFS in include/uapi/linux/magic.h.
if (host === 'network') fsp.statfs = async () => ({ type: 0x6969 });

process.on('exit', () => {
  process.stderr.write(`sqlite loaded: ${process.moduleLoadList.includes('NativeModule sqlite')}\n`);
});
require('../../../src/mcp/stdio-server.ts').serveStdio();
// Only after the start, which refuses such a Node.js itself: the check before the database is opened is a second one.
if (host === 'old-node') Object.defineProperty(process, 'versions', { value: { ...process.versions, sqlite: '3.50.4' } });
