/** The server with its state in the SQLite database: when it opens it, and what a client is told when it cannot. */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { DatabaseSync } = require('node:sqlite');

const { DATABASE_FILE, openDatabase } = require('../../src/storage/database.ts');
const { connect } = require('../helpers/stdio.cjs');
const { readResult } = require('../helpers/result.cjs');

const SERVER = path.join(__dirname, '..', 'fixtures', 'storage', 'state-server.cjs');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent8-database-state-'));
test.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }));

/** A server on a data directory, with `command` in front of its own command line if given. */
async function serve(t, dataDir, { command = [], ...env } = {}) {
  const capture = path.join(fs.mkdtempSync(path.join(root, 'turn-')), 'capture.json');
  const [executable, ...args] = [...command, process.execPath, SERVER];
  const client = connect(executable, args, {
    env: {
      ...process.env,
      coagent8_DIR: dataDir,
      COAGENT8_TEST_STATE: 'sqlite',
      coagent8_FIXTURE_CAPTURE: capture,
      ...env,
    },
  });
  t.after(client.cleanup);
  await client.request('initialize', {
    protocolVersion: '2025-11-25',
    capabilities: {},
    clientInfo: { name: 'fixture-client', version: '1' },
  });
  client.proc.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
  const call = async (name, args) => (await client.request('tools/call', { name, arguments: args })).result;
  return {
    request: client.request,
    call,
    consult: () => call('consult', { proposal: 'a question', backend: 'agy', workspace_path: root }),
    turnStarted: () => fs.existsSync(capture),
    /** Ends the server as a client does, and returns what it wrote to stderr. */
    async end() {
      client.proc.stdin.end();
      await client.waitForExit(20_000);
      return client.getStderr();
    },
  };
}

const newDirectory = () => fs.mkdtempSync(path.join(root, 'data-'));
const fileOf = dataDir => path.join(dataDir, DATABASE_FILE);
async function directoryWithDatabase() {
  const dataDir = newDirectory();
  (await openDatabase(dataDir)).close();
  return dataDir;
}

/** Asserts that a turn, a list and a resource are refused with this text, that no turn starts, and that `doctor` works. */
async function assertRefusal(server, code, text) {
  const turn = await server.consult();
  for (const answer of [await server.call('session', { action: 'list', workspace_path: root }), turn]) {
    assert.equal(answer.isError, true, JSON.stringify(answer));
    assert.match(answer.content[0].text, text);
  }
  assert.equal(readResult(turn).error.code, code);
  const resource = await server.request('resources/read', { uri: 'coagent8://sessions' });
  assert.match(resource.error.message, text);
  assert.equal(server.turnStarted(), false, 'no turn started');
  assert.equal((await server.call('doctor', {})).isError ?? false, false, 'the tool that explains the setup still works');
}

test('the server loads and creates the database at the first call that needs state', async t => {
  const dataDir = newDirectory();
  const idle = await serve(t, dataDir);
  await idle.request('tools/list', {});
  await idle.call('doctor', {});
  assert.match(await idle.end(), /sqlite loaded: false/);
  assert.equal(fs.existsSync(fileOf(dataDir)), false);

  const first = await serve(t, dataDir);
  const answer = await first.consult();
  assert.equal(answer.isError, false, JSON.stringify(answer));
  assert.equal(first.turnStarted(), true);
  assert.match(await first.end(), /sqlite loaded: true/);
  assert.equal(fs.existsSync(path.join(dataDir, 'sessions')), false);

  const second = await serve(t, dataDir);
  const { sessionHandle } = readResult(answer);
  const next = await second.call('consult', { proposal: 'and then', session_handle: sessionHandle, workspace_path: root });
  assert.equal(readResult(next).turn, 2, 'another server continues the session');
  await second.end();
});

test('a damaged database is reported at the first state call and not changed', async t => {
  const dataDir = newDirectory();
  fs.writeFileSync(fileOf(dataDir), 'not a database');
  const server = await serve(t, dataDir);
  await assertRefusal(server, 'PROTOCOL_ERROR', /is damaged\. CoAgent8 did not repair or replace it\./);
  await server.end();
  assert.equal(fs.readFileSync(fileOf(dataDir), 'utf8'), 'not a database');
  assert.equal(fs.existsSync(path.join(dataDir, 'sessions')), false, 'no session went to files instead');
});

test('a newer database is reported, and used once its version fits again', async t => {
  const dataDir = await directoryWithDatabase();
  const setVersion = version => {
    const connection = new DatabaseSync(fileOf(dataDir));
    connection.exec(`PRAGMA user_version = ${version}`);
    connection.close();
  };
  setVersion(2000);
  const server = await serve(t, dataDir);
  await assertRefusal(server, 'PROTOCOL_ERROR', /newer version of CoAgent8 \(schema 2000\).*Update CoAgent8/);
  setVersion(1000);
  assert.equal((await server.consult()).isError, false, 'the same server goes on without a restart');
});

test('a database without write permission is reported', async t => {
  if (process.getuid?.() === 0) return t.skip('root may write everything');
  const dataDir = await directoryWithDatabase();
  fs.chmodSync(fileOf(dataDir), 0o400);
  t.after(() => fs.chmodSync(fileOf(dataDir), 0o600));
  const server = await serve(t, dataDir);
  await assertRefusal(server, 'PROCESS_ERROR', /cannot be written.*write permission/);
});

test('a full disk is reported', async t => {
  // Without rights of root: a namespace of its own lets a user mount a small tmpfs, where Linux allows it.
  const command = ['unshare', '-Urm', 'sh', '-c', 'mount -t tmpfs -o size=16k tmpfs "$0" && exec "$@"', newDirectory()];
  const allowed = process.platform === 'linux' && spawnSync(command[0], [...command.slice(1), 'true']).status === 0;
  if (!allowed) return t.skip('this system lets no ordinary user mount a small disk');
  const server = await serve(t, command.at(-1), { command });
  await assertRefusal(server, 'PROCESS_ERROR', /no space left/);
});

test('a data directory on a network file system is reported', { skip: process.platform !== 'linux' }, async t => {
  const dataDir = newDirectory();
  const server = await serve(t, dataDir, { COAGENT8_FIXTURE_HOST: 'network' });
  await assertRefusal(server, 'PROCESS_ERROR', /network directory \(NFS\).*local disk/);
  assert.equal(fs.existsSync(fileOf(dataDir)), false);
});

test('a Node.js with an unsafe SQLite is reported before SQLite is loaded', async t => {
  const dataDir = newDirectory();
  const server = await serve(t, dataDir, { COAGENT8_FIXTURE_HOST: 'old-node' });
  await assertRefusal(server, 'PROCESS_ERROR', /needs SQLite 3\.51\.3.*has 3\.50\.4.*Install Node\.js 24\.15\.0/);
  assert.match(await server.end(), /sqlite loaded: false/);
  assert.equal(fs.existsSync(fileOf(dataDir)), false);
});
