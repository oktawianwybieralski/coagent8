const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');

const PRELOAD = path.resolve(__dirname, '../fixtures/old-node-versions.cjs').replace(/\\/g, '/');

/** The `NODE_OPTIONS` under which a child process reports an unsupported Node.js. */
function oldNodeOptions(base = process.env.NODE_OPTIONS) {
  return `${base ?? ''} --require="${PRELOAD}"`.trim();
}

/** The refusal such a process writes. */
const REFUSAL = /Unsupported Node\.js: found 24\.14\.1 with SQLite 3\.51\.2; CoAgent8 requires Node\.js 24\.15\.0 or newer/;

/**
 * Records, as setup does, an owned registration that starts `runtime` with another Node.js than
 * the one running the test: one that reports an unsupported version.
 * @returns The file that holds the entry, and the entry.
 */
function registerOnOldNode(home, client, runtime) {
  const entry = { command: process.execPath, args: ['--require', PRELOAD, runtime, 'mcp'] };
  return register(home, client, entry);
}

/** Records `entry` as a registration of `client` (claude or agy) that setup owns. */
function register(home, client, entry) {
  const file = path.join(home, client === 'claude' ? '.claude.json' : '.gemini/config/mcp_config.json');
  const state = path.join(home, '.coagent8', 'setup.json');
  const saved = fs.existsSync(state) ? JSON.parse(fs.readFileSync(state, 'utf8')) : { clients: [], owned: {} };
  saved.clients = [...new Set([...saved.clients, client])];
  saved.owned[client] = createHash('sha256').update(JSON.stringify(entry)).digest('hex');
  for (const [target, value] of [
    [file, { mcpServers: { coagent8: entry } }],
    [state, saved],
  ]) {
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, JSON.stringify(value, null, 2));
  }
  return { file, entry };
}

module.exports = { oldNodeOptions, register, registerOnOldNode, REFUSAL };
