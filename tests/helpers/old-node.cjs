const path = require('node:path');

const PRELOAD = path.resolve(__dirname, '../fixtures/old-node-versions.cjs').replace(/\\/g, '/');

/** The `NODE_OPTIONS` under which a child process reports an unsupported Node.js. */
function oldNodeOptions(base = process.env.NODE_OPTIONS) {
  return `${base ?? ''} --require="${PRELOAD}"`.trim();
}

/** The refusal such a process writes. */
const REFUSAL = /Unsupported Node\.js: found 24\.14\.1 with SQLite 3\.51\.2; CoAgent8 requires Node\.js 24\.15\.0 or newer/;

module.exports = { oldNodeOptions, REFUSAL };
