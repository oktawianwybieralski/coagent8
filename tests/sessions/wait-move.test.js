/** `coagent8 wait` while the data of 0.8 is moved into the database (#474). */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

process.env.COAGENT8_TEST_STATE = 'sqlite';
const { DATABASE_FILE } = require('../../src/storage/database.ts');
const { closeState } = require('../../src/sessions/state.ts');
const { runWaitCli } = require('../../src/sessions/wait-cli.ts');
const { diskState } = require('../helpers/legacy-folders.cjs');
const { TASK, createCase, exportState, hasDatabase, migrate, writeOld } = require('../helpers/migration-case.cjs');
const { taskRecord } = require('../helpers/records.cjs');
const { startWorker } = require('../helpers/worker.cjs');

const WORKER = path.join(__dirname, '../fixtures/migration/migrate-worker.cjs');
const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'coagent8-wait-move-')));
const dataBefore = process.env.coagent8_DIR;
test.afterEach(() => {
  closeState();
  process.env.coagent8_DIR = dataBefore;
});
test.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }));

let cases = 0;
const newCase = () => createCase(path.join(root, `case-${++cases}`));
const UNKNOWN = `task_${'f'.repeat(32)}`;

/** Starts the command; `paused()` resolves when it next pauses between two looks. */
function startWait({ dataDir }, handle, timeoutMs = 60_000) {
  const { signal } = new AbortController();
  let onPause = () => {};
  let pauses = 0;
  const listen = signal.addEventListener.bind(signal);
  // The command listens to its signal only while it pauses.
  signal.addEventListener = (...args) => {
    listen(...args);
    pauses++;
    onPause();
  };
  let text = '';
  const sink = { write: chunk => ((text += chunk), true) };
  const ended = runWaitCli([handle, '--data-dir', dataDir, '--timeout-ms', String(timeoutMs)], sink, sink, signal).then(code => ({
    code,
    text,
  }));
  return {
    ended,
    pauses: () => pauses,
    paused: () =>
      Promise.race([
        new Promise(resolve => (onPause = resolve)),
        ended.then(({ text }) => Promise.reject(new Error(`the wait ended: ${text}`))),
      ]),
  };
}

const record = more => taskRecord({ taskHandle: TASK, serverPid: process.pid, ...more });
const finished = record({ result: { text: 'the final answer', isError: false } });
const fileOf = data => path.join(data.folders.delegations, `${TASK}.json`);

/** Gives a function that migrates in another process, which stops right after it has moved the tasks. */
async function prepareMove(t, data) {
  const worker = await startWorker(t, WORKER);
  const { operations } = await worker.call('migrate', createCase(path.join(root, `plain-${++cases}`)));
  const { n } = operations.find(({ name, target }) => name === 'rename' && target.includes('delegations.backup-'));
  return async () => {
    const moved = worker.call('migrate', { ...data, hangBefore: n + 1 });
    await worker.output(text => text.includes('hanging'));
    return () => {
      worker.send('resume');
      return moved;
    };
  };
}

test('a wait that began before the move goes on during it and prints the result after it', async t => {
  const data = newCase();
  const move = await prepareMove(t, data);
  // The command looks again when the test says so, and not after its pause.
  let lookAgain;
  const { setTimeout: schedule } = globalThis;
  t.mock.method(globalThis, 'setTimeout', (callback, ms, ...rest) => {
    if (ms !== 500) return schedule(callback, ms, ...rest);
    lookAgain = callback;
    return undefined;
  });
  writeOld(fileOf(data), JSON.stringify(record({ state: 'running', finishedAt: undefined })));
  const wait = startWait(data, TASK);
  await wait.paused();
  writeOld(fileOf(data), JSON.stringify(finished));
  const finish = await move();
  const paused = wait.paused();
  lookAgain();
  await paused;
  assert.equal(hasDatabase(data.dataDir), false, 'it looked while the task was in neither place');
  await finish();
  lookAgain();
  const { code, text } = await wait.ended;
  assert.equal(code, 0, text);
  assert.match(text, /state: completed[^]*the final answer/);
});

/** The intent of a migration that has moved the tasks. */
const intentOf = ({ dataDir, folders }) => ({
  schemaVersion: 1,
  id: 'fixture',
  state: 'intent',
  startedAt: new Date().toISOString(),
  dataDirectory: dataDir,
  folders,
});

test('a wait that begins during the move finds the task in the database; an unknown task then has none', async t => {
  const data = newCase();
  writeOld(fileOf(data), JSON.stringify(finished));
  const finish = await (await prepareMove(t, data))();
  const [known, unknown] = [startWait(data, TASK), startWait(data, UNKNOWN)];
  await Promise.all([known.paused(), unknown.paused()]);
  assert.equal(hasDatabase(data.dataDir), false);
  assert.equal((await finish()).isNew, true);
  const found = await known.ended;
  assert.equal(found.code, 0, found.text);
  assert.match(found.text, /the final answer/);
  assert.deepEqual(await unknown.ended, { code: 1, text: `No task ${UNKNOWN} in this data directory.\n` });
});

test('a wait that ends during the move says why it knows nothing', async () => {
  const data = newCase();
  fs.renameSync(data.folders.delegations, `${data.folders.delegations}.backup-0.8-fixture`);
  fs.writeFileSync(path.join(data.dataDir, 'migration.json'), JSON.stringify(intentOf(data)));
  const { code, text } = await startWait(data, TASK, 100).ended;
  assert.equal(code, 1);
  assert.match(text, /still moving its data into the new database, so task .* cannot be read yet\. Wait again/);
});

test('a wait moves nothing, and reads the files before a migration and after an export', async () => {
  const data = newCase();
  const before = diskState(data.dataDir);
  const read = async () => (await startWait(data, TASK).ended).text;
  const text = await read();
  assert.match(text, /state: completed/);
  const unknown = startWait(data, UNKNOWN);
  assert.match((await unknown.ended).text, /^No task /);
  assert.equal(unknown.pauses(), 0, 'at once');
  assert.deepEqual(diskState(data.dataDir), before);
  closeState();
  await migrate(data);
  assert.equal(await read(), text);
  // The database stays open here, as in a wait that goes on, so on Windows the export leaves it in its place.
  await exportState(data);
  closeState();
  assert.equal(await read(), text);
});

test('a wait tries a refused database again, and reports one that stays refused soon', async () => {
  const data = newCase();
  await migrate(data);
  const setVersion = version => {
    const connection = new DatabaseSync(path.join(data.dataDir, DATABASE_FILE));
    connection.exec(`PRAGMA user_version = ${version}`);
    connection.close();
  };
  setVersion(2000);
  const wait = startWait(data, TASK);
  await wait.paused();
  setVersion(1000);
  assert.equal((await wait.ended).code, 0);
  closeState();

  setVersion(2000);
  const started = performance.now();
  const refused = await startWait(data, TASK).ended;
  assert.equal(refused.code, 1);
  assert.match(refused.text, /newer version of CoAgent8/);
  assert.ok(performance.now() - started < 30_000);
});

test('a wait prints an error of the database to its end', async () => {
  const data = createCase(path.join(root, `long-${'x'.repeat(80)}`));
  fs.writeFileSync(path.join(data.dataDir, 'migration.json'), JSON.stringify({ ...intentOf(data), state: 'done' }));
  fs.writeFileSync(path.join(data.dataDir, `${DATABASE_FILE}-wal`), '');
  const { code, text } = await startWait(data, TASK, 0).ended;
  assert.equal(code, 1);
  assert.match(text, /its log .* copy a backup to its place or start with empty data\.\n$/);
});

test('a wait reports a database that is gone after the migration, once a restored one had its time', async t => {
  const data = newCase();
  await migrate(data);
  const file = path.join(data.dataDir, DATABASE_FILE);
  fs.renameSync(file, `${file}.away`);
  let ahead = 0;
  const now = performance.now.bind(performance);
  t.mock.method(performance, 'now', () => now() + ahead);
  const restored = startWait(data, TASK);
  await restored.paused();
  fs.renameSync(`${file}.away`, file);
  assert.equal((await restored.ended).code, 0);
  closeState();

  for (const suffix of ['', '-wal', '-shm']) fs.rmSync(file + suffix, { force: true });
  const lost = startWait(data, TASK);
  await lost.paused();
  ahead = 10_000;
  const { code, text } = await lost.ended;
  assert.equal(code, 1);
  assert.match(text, /coagent8\.db" does not exist\. Check .* restore it/);
  assert.equal(fs.existsSync(file), false);
});
