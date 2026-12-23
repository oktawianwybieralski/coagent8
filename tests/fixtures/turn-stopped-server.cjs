// Starts the stdio server with a clock that jumps past every time limit once a turn's prompt is
// written to its history: after the session lock and before the CLI start.
// Usage: node turn-stopped-server.cjs
require('tsx/cjs');
const fs = require('node:fs/promises');
const path = require('node:path');
const { StdioServerTransport } = require('@modelcontextprotocol/sdk/server/stdio.js');
const { createServer } = require(path.resolve(__dirname, '../../src/mcp/server.ts'));

let jumpMs = 0;
const appendFile = fs.appendFile;
fs.appendFile = async (file, data, ...rest) => {
  await appendFile(file, data, ...rest);
  if (String(data).includes('"type":"user_message"')) jumpMs = 24 * 60 * 60 * 1000;
};

createServer({ clock: () => performance.now() + jumpMs })
  .connect(new StdioServerTransport())
  .then(() => process.stdin.once('end', () => process.exit(0)))
  .catch(error => {
    process.stderr.write(`Fatal error: ${error.message}\n`);
    process.exit(1);
  });
