'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const cp = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Writable } = require('node:stream');
const { findNodeRefusal, unsupportedNodeReason } = require('../../src/execution/runtime/node-requirement.ts');
const { probeRuntime } = require('../../src/integrations/runtime-manager.ts');
const { runSetupCli } = require('../../src/integrations/setup-cli.ts');
const { runDoctorCli } = require('../../src/diagnostics/doctor-cli.ts');
const { oldNodeOptions, REFUSAL } = require('../helpers/old-node.cjs');

const distBundle = path.resolve(__dirname, '../../dist/index.cjs');

test('the Node.js version and the bundled SQLite version both decide', () => {
  for (const [node, sqlite, supported] of [
    ['24.0.0', '3.49.1', false],
    ['24.14.1', '3.51.2', false],
    ['24.15.0', '3.51.3', true],
    ['24.24.0', '3.54.1', true],
    ['26.0.0', '3.51.3', true],
    ['22.22.0', '3.54.1', false],
    ['25.0.0', '3.50.4', false],
    ['26.0.0', '3.9.0', false],
    ['24.15.0', undefined, false],
    ['24.9.0', '3.51.3', false],
    ['24.100.0', '3.51.3', true],
    ['100.0.0', '3.51.3', true],
    ['26.0.0', '3.6.0', false],
    ['26.0.0', '3.100.0', true],
    ['24.15.0-nightly20261201abcdef', '3.51.3', true],
    ['24.14.1-nightly20261201abcdef', '3.51.3', false],
    ['v26.0.0', '3.51.3', false],
    ['26.0.0', '3.54', false],
  ]) {
    const reason = unsupportedNodeReason({ node, sqlite });
    assert.equal(reason === undefined, supported, `${node} with ${sqlite}: ${reason}`);
    if (reason) {
      assert.ok(reason.includes(`found ${node} with SQLite ${sqlite ?? 'none'}`), reason);
      assert.match(reason, /requires Node\.js 24\.15\.0 or newer with SQLite 3\.51\.3 or newer/);
      assert.equal(findNodeRefusal(`warning\n${reason}\r\nmore\n`), reason);
    }
  }
  assert.equal(findNodeRefusal('Fatal error in main(): something else\n'), undefined);
  assert.equal(unsupportedNodeReason(), undefined, 'the Node.js that runs the tests is supported');
});

/** A data directory holding one session past its lifetime, which the session sweep removes. */
function dataWithExpiredSession(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent8 node requirement '));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const data = path.join(root, 'data');
  const file = path.join(data, 'sessions', 'syn_sess_expired123.json');
  const long = new Date(Date.now() - 5 * 60 * 60 * 1000).toISOString();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(
    file,
    JSON.stringify({ sessionHandle: 'syn_sess_expired123', backend: 'codex', workspace: root, createdAt: long, lastUsedAt: long }),
  );
  const snapshot = () =>
    fs
      .readdirSync(data, { recursive: true, withFileTypes: true })
      .map(entry => {
        const full = path.join(entry.parentPath, entry.name);
        return [path.relative(data, full), entry.isFile() ? fs.readFileSync(full, 'utf8') : null];
      })
      .sort();
  return { root, data, snapshot };
}

test('a server on an unsupported Node.js ends at start, names both versions and changes no data', t => {
  const { data, snapshot } = dataWithExpiredSession(t);
  const before = snapshot();
  const ran = cp.spawnSync(process.execPath, [distBundle, 'mcp'], {
    env: { ...process.env, coagent8_DIR: data, NODE_OPTIONS: oldNodeOptions() },
    input: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }) + '\n',
    encoding: 'utf8',
    windowsHide: true,
    timeout: 60_000,
  });
  assert.equal(ran.status, 1, ran.stderr);
  assert.match(ran.stderr, REFUSAL);
  assert.equal(ran.stdout, '', 'nothing is served');
  assert.deepEqual(snapshot(), before);
});

test('a probe fails with the refusal of an unsupported Node.js, and changes no data on either', async t => {
  const { root, data, snapshot } = dataWithExpiredSession(t);
  const before = snapshot();
  const entry = { command: process.execPath, args: [distBundle, 'mcp'], env: { coagent8_DIR: data } };
  assert.ok((await probeRuntime(entry, process.env, root)).includes('doctor'));
  assert.deepEqual(snapshot(), before, 'listing the tools starts no maintenance');
  await assert.rejects(probeRuntime(entry, { ...process.env, NODE_OPTIONS: oldNodeOptions() }, root), REFUSAL);
  assert.deepEqual(snapshot(), before);
});

test('a server that only lists its tools changes no stored data', t => {
  const { data, snapshot } = dataWithExpiredSession(t);
  const before = snapshot();
  const send = message => JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n';
  // Stdin ends after the list: shutdown waits for any maintenance that started, so none is missed.
  const ran = cp.spawnSync(process.execPath, [distBundle, 'mcp'], {
    env: { ...process.env, coagent8_DIR: data },
    input:
      send({
        id: 1,
        method: 'initialize',
        params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'coagent8-setup', version: '1' } },
      }) +
      send({ method: 'notifications/initialized' }) +
      send({ id: 2, method: 'tools/list', params: {} }),
    encoding: 'utf8',
    windowsHide: true,
    timeout: 60_000,
  });
  assert.equal(ran.status, 0, ran.stderr);
  assert.match(ran.stdout, /"name":"doctor"/);
  assert.deepEqual(snapshot(), before);
});

test('setup, repair and doctor refuse an unsupported Node.js before they do anything', async t => {
  const original = Object.getOwnPropertyDescriptor(process.versions, 'sqlite');
  t.after(() => Object.defineProperty(process.versions, 'sqlite', original));
  Object.defineProperty(process.versions, 'sqlite', { ...original, value: '3.51.2' });
  const reason = /Unsupported Node\.js: found [\d.]+ with SQLite 3\.51\.2/;
  for (const command of ['setup', 'repair']) await assert.rejects(runSetupCli([command, '--clients=codex']), reason);
  const written = { out: '', err: '' };
  const sink = key =>
    new Writable({
      write(chunk, _encoding, done) {
        written[key] += chunk;
        done();
      },
    });
  assert.equal(await runDoctorCli([], sink('out'), sink('err')), 1);
  assert.match(written.err, reason);
  assert.equal(written.out, '');
});
