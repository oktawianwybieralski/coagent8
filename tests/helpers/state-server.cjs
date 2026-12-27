'use strict';

/** The stdio server of tests/fixtures/storage/state-server.cjs as a client sees it. */
const fs = require('node:fs');
const path = require('node:path');

const { connect } = require('./stdio.cjs');

const SERVER = path.join(__dirname, '..', 'fixtures', 'storage', 'state-server.cjs');

/**
 * Starts a server with its state in the database of a data directory.
 * @param root - The directory it runs in, which is also the workspace of its turns.
 * @param options - Environment variables, and `command` to put in front of its own command line.
 */
async function startStateServer(t, root, dataDir, { command = [], ...env } = {}) {
  const capture = path.join(fs.mkdtempSync(path.join(root, 'turn-')), 'capture.json');
  const [executable, ...args] = [...command, process.execPath, SERVER];
  const client = connect(executable, args, {
    cwd: root,
    timeoutMs: 60_000,
    env: {
      ...process.env,
      coagent8_DIR: dataDir,
      COAGENT8_TEST_STATE: 'sqlite',
      coagent8_FIXTURE_CAPTURE: capture,
      ...env,
    },
  });
  t.after(client.cleanup);
  const notify = (method, params) => client.proc.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`);
  await client.request('initialize', {
    protocolVersion: '2025-11-25',
    capabilities: {},
    clientInfo: { name: 'fixture-client', version: '1' },
  });
  notify('notifications/initialized');
  const call = async (name, args) => (await client.request('tools/call', { name, arguments: args })).result;
  return {
    request: client.request,
    call,
    list: () => call('session', { action: 'list', workspace_path: root }),
    consult: args => call('consult', { proposal: 'a question', backend: 'agy', workspace_path: root, ...args }),
    turnStarted: () => fs.existsSync(capture),
    /** Cancels the latest request, to which the server then sends no answer. */
    cancelLatest() {
      const [requestId, { timer }] = [...client.pending].at(-1);
      clearTimeout(timer);
      client.pending.delete(requestId);
      notify('notifications/cancelled', { requestId });
    },
    /** Closes stdin as a client does that ends its server. */
    disconnect: () => client.proc.stdin.end(),
    /** Ends the server as a client does, and returns what it wrote to stderr. */
    async end() {
      client.proc.stdin.end();
      await client.waitForExit(20_000);
      return client.getStderr();
    },
  };
}

module.exports = { startStateServer };
