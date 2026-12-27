/** The first call that needs state moves the data of 0.8 into the database (#474). */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { diskState } = require('../helpers/legacy-folders.cjs');
const {
  SESSIONS,
  assertMigrated,
  contentsOf,
  createCase,
  exportState,
  hasDatabase,
  isFolder,
  migrate,
  namesIn,
  readIntent,
  rowsOf,
} = require('../helpers/migration-case.cjs');
const { historyAppender, writeRecord } = require('../helpers/old-files.cjs');
const { sessionRecord } = require('../helpers/records.cjs');
const { readResult } = require('../helpers/result.cjs');
const { startStateServer } = require('../helpers/state-server.cjs');
const { until } = require('../helpers/wait.cjs');

// The real path: on macOS the temporary folder is behind a link.
const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'coagent8-state-opening-')));
test.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }));

let cases = 0;
const newCase = () => createCase(path.join(root, `case-${++cases}`));
const serve = (t, { dataDir }, options) => startStateServer(t, root, dataDir, options);
const textOf = answer => answer.content[0].text;
const assertWorks = answer => assert.equal(answer.isError ?? false, false, JSON.stringify(answer));
const uris = async server => (await server.request('resources/list', {})).result.resources.map(({ uri }) => uri);
const INDEX = 'coagent8://sessions';
const backupsIn = dataDir => fs.readdirSync(dataDir).filter(name => name.includes('.backup-0.8-'));
const activityIn = dataDir => {
  const folder = path.join(dataDir, 'activity');
  return fs.existsSync(folder) ? fs.readdirSync(folder).filter(name => name.endsWith('.json')) : [];
};
/** What a completed migration of the case has to give. */
async function expectedOf() {
  const whole = newCase();
  const contents = contentsOf(whole.folders);
  await migrate(whole);
  return { contents, rows: rowsOf(whole.dataDir) };
}
/** A gate at which the migration of a server stops with the sessions moved and the tasks in place. */
function newGate() {
  const gate = path.join(root, `gate-${cases}`);
  return {
    COAGENT8_FIXTURE_GATE: gate,
    held: () =>
      until(
        () => fs.existsSync(`${gate}.held`),
        30_000,
        () => 'the migration at the gate',
      ),
    open: () => fs.writeFileSync(`${gate}.open`, ''),
  };
}

test('lists, doctor and issue leave the data of 0.8 as it is; the sessions are listed once the data is moved', async t => {
  const data = newCase();
  const before = diskState(data.dataDir);
  const server = await serve(t, data);
  await server.request('tools/list', {});
  assert.deepEqual(await uris(server), [INDEX]);
  assert.equal((await server.request('resources/templates/list', {})).result.resourceTemplates.length, 1);
  assertWorks(await server.call('doctor', {}));
  assertWorks(await server.call('issue', { title: 'a title' }));
  assertWorks(await server.call('run', { action: 'issue', title: 'a title', workspace_path: root }));
  const after = diskState(data.dataDir);
  const names = new Set(before.map(([name]) => name));
  assert.deepEqual(
    after.filter(([name]) => names.has(name)),
    before,
  );
  // The folder of the activity files, and what doctor keeps of the configuration, the models and the quota.
  const added = after.map(([name]) => name).filter(name => !names.has(name));
  assert.deepEqual(
    added.filter(name => !['activity', 'config.json', 'models.json', 'quota-cache.json'].includes(name)),
    [],
  );

  const answer = await server.consult();
  assertWorks(answer);
  const { sessionHandle } = readResult(answer);
  const listed = [INDEX, `coagent8://sessions/${sessionHandle}/history`];
  assert.deepEqual(await uris(server), listed);
  assert.deepEqual(await uris(await serve(t, data)), listed, 'a server that did not open the state yet');
});

test('two servers that start together migrate once, and neither takes the other for one of 0.8', async t => {
  const expected = await expectedOf();
  const data = newCase();
  // With a wait of 0 any work of 0.8 that is seen is an error at once.
  const bounds = { COAGENT8_FIXTURE_BOUNDS: JSON.stringify({ workMs: 0 }) };
  const gate = newGate();
  const first = await serve(t, data, { ...bounds, COAGENT8_FIXTURE_GATE: gate.COAGENT8_FIXTURE_GATE });
  const second = await serve(t, data, bounds);
  const answers = [first.list()];
  await gate.held();
  answers.push(second.list());
  await until(
    () => activityIn(data.dataDir).length === 2,
    30_000,
    () => 'both servers at work',
  );
  gate.open();
  for (const answer of await Promise.all(answers)) assertWorks(answer);
  assert.equal(backupsIn(data.dataDir).length, 3, 'one backup of each folder');
  await Promise.all([first.end(), second.end()]);
  assertMigrated(data, expected);
});

test('a cancelled call ends alone: the migration goes on, and the next call joins it', async t => {
  const expected = await expectedOf();
  const data = newCase();
  const gate = newGate();
  const server = await serve(t, data, { COAGENT8_FIXTURE_GATE: gate.COAGENT8_FIXTURE_GATE });
  void server.list();
  await gate.held();
  const { id } = readIntent(data.dataDir);
  assert.equal(JSON.parse(fs.readFileSync(path.join(data.dataDir, 'activity', activityIn(data.dataDir)[0]), 'utf8')).storage, 'sqlite');
  server.cancelLatest();
  await until(
    () => activityIn(data.dataDir).length === 0,
    30_000,
    () => 'the end of the cancelled call',
  );
  const next = server.list();
  await until(
    () => activityIn(data.dataDir).length === 1,
    30_000,
    () => 'the next call',
  );
  gate.open();
  assertWorks(await next);
  await server.end();
  assert.equal(readIntent(data.dataDir).id, id, 'the migration that the cancelled call began');
  assertMigrated(data, expected);
});

test('a server that ends during a migration puts the folders back first, and the next one migrates', async t => {
  const expected = await expectedOf();
  const data = newCase();
  const gate = newGate();
  const server = await serve(t, data, { COAGENT8_FIXTURE_GATE: gate.COAGENT8_FIXTURE_GATE });
  void server.list().catch(() => {});
  await gate.held();
  assert.equal(isFolder(data.folders.sessions), false);
  server.disconnect();
  gate.open();
  await server.end();
  assert.deepEqual(contentsOf(data.folders), expected.contents);
  assert.deepEqual(
    namesIn(data.dataDir).filter(name => name !== 'activity'),
    ['delegations', 'history', 'sessions'],
  );
  const next = await serve(t, data);
  assertWorks(await next.list());
  await next.end();
  assertMigrated(data, expected);
});

test('a server that is open during an export refuses, and uses the new database once the data is taken back', async t => {
  const data = newCase();
  const server = await serve(t, data);
  assertWorks(await server.list());
  await exportState(data);
  const contents = contentsOf(data.folders);
  // On POSIX the export has moved the file away; Windows keeps it, retired, while the server has it open.
  assert.match(textOf(await server.list()), /has taken the database .* out of use|was moved, deleted or replaced/);
  for (const answer of [await server.list(), await server.consult()]) {
    assert.equal(answer.isError, true);
    assert.match(textOf(answer), /was exported to the files of 0\.8 on/);
  }
  assert.deepEqual(await uris(server), [INDEX]);
  assert.equal(server.turnStarted(), false);
  assert.deepEqual(contentsOf(data.folders), contents);

  await migrate(data, { isAfterExport: true });
  assertWorks(await server.list());
  const rows = rowsOf(data.dataDir);
  assert.deepEqual(
    rows.sessions.map(({ handle }) => handle),
    SESSIONS,
  );
  assertWorks(await server.consult());
  await server.end();
});

test('a list of the resources of a retired database has the index alone', async t => {
  const data = newCase();
  const server = await serve(t, data);
  assertWorks(await server.list());
  await exportState(data);
  assert.deepEqual(await uris(server), [INDEX]);
});

test('a call during the turn of a server of 0.8 is refused, and the next one after it finds the turn', async t => {
  const data = newCase();
  const handle = `syn_sess_${'e'.repeat(24)}`;
  const activity = path.join(data.dataDir, 'activity', 'old-server.json');
  const turn = { handle, workspace: root, provider: 'codex', turnId: 'turn-1' };
  const append = historyAppender(data.dataDir, turn);
  const store = more => writeRecord(data.dataDir, handle, sessionRecord({ sessionHandle: handle, workspace: root, ...more }));
  // The server of 0.8 is this process.
  store({ state: 'running', activePid: process.pid });
  append([{ type: 'user_message', text: 'a question' }], false);
  fs.mkdirSync(path.dirname(activity), { recursive: true });
  fs.writeFileSync(activity, JSON.stringify({ pid: process.pid, identity: null, active: 1, updatedAt: Date.now(), storage: 'files-0.8' }));

  const server = await serve(t, data, { COAGENT8_FIXTURE_BOUNDS: JSON.stringify({ workMs: 400, quietMs: 50, pollMs: 20 }) });
  const started = performance.now();
  const refused = await server.consult();
  assert.ok(performance.now() - started >= 390, 'it waited');
  assert.equal(readResult(refused).error.code, 'SESSION_BUSY');
  assert.match(textOf(refused), /Nothing was changed\. Wait until this work ends, or close the MCP client that runs it, and try again\./);
  assert.equal(server.turnStarted(), false);
  assert.equal(hasDatabase(data.dataDir), false);

  append([{ type: 'turn_finished', status: 'completed' }], false);
  store({ turnCount: 1 });
  fs.rmSync(activity);
  assertWorks(await server.list());
  await server.end();
  const rows = rowsOf(data.dataDir);
  assert.equal(JSON.parse(rows.sessions.find(row => row.handle === handle).record).turnCount, 1);
  const { id } = rows.history_sessions.find(row => row.handle === handle);
  assert.deepEqual(
    rows.history_events.filter(row => row.history_id === id).map(({ type }) => type),
    ['user_message', 'turn_finished'],
  );
});
