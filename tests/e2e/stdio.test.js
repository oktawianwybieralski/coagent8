const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { connect } = require('../helpers/stdio.cjs');
const fixture = path.join(__dirname, '../fixtures/rpc-cli/rpc.cjs');
test('MCP harness bounds pending requests and awaits cleanup on malformed output, exit, spawn error and deadline', async () => {
  // Each mode names its own failure, so that the deadline cannot stand in for another one. Only the
  // server that never answers gets a short limit: a slow start must not end the others by it.
  for (const [mode, message, options] of [
    ['malformed', 'Malformed or oversized MCP output.'],
    ['exit', 'MCP process terminated unexpectedly.'],
    ['hang', 'MCP request timed out.', { timeoutMs: 1500 }],
    ['missing', 'MCP process failed to start.'],
  ]) {
    const connection =
      mode === 'missing' ? connect('coagent8-synthetic-missing-executable', []) : connect(process.execPath, [fixture, mode], options);
    try {
      await assert.rejects(connection.request('probe', {}), { message });
      assert.equal(connection.pending.size, 0);
    } finally {
      await connection.cleanup();
    }
    const { pid, exitCode, signalCode } = connection.proc;
    assert.ok(!pid || exitCode !== null || signalCode !== null, `${mode}: the server process ended`);
  }
});
