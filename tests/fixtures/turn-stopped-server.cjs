// Starts the stdio server with a clock that jumps past every time limit once a turn's prompt is
// written to its history: after the session lock and before the CLI start.
// Usage: node turn-stopped-server.cjs
require('tsx/cjs');
const path = require('node:path');
const { StatementSync } = require('node:sqlite');
const { StdioServerTransport } = require('@modelcontextprotocol/sdk/server/stdio.js');
const { createServer } = require(path.resolve(__dirname, '../../src/mcp/server.ts'));

let jumpMs = 0;
const { run } = StatementSync.prototype;
StatementSync.prototype.run = function (...values) {
  const result = run.apply(this, values);
  if (/INSERT INTO history_events /.test(this.sourceSQL) && values.includes('user_message')) jumpMs = 24 * 60 * 60 * 1000;
  return result;
};

createServer({ clock: () => performance.now() + jumpMs })
  .connect(new StdioServerTransport())
  .then(() => process.stdin.once('end', () => process.exit(0)))
  .catch(error => {
    process.stderr.write(`Fatal error: ${error.message}\n`);
    process.exit(1);
  });
