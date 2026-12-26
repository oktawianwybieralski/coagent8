/** Servers of the new version and other moves that run while a database is exported (#383). */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const { retireDatabase } = require('../../../src/sessions/migration/retire.ts');
const { DATABASE_FILE, Database, openDatabase } = require('../../../src/storage/database.ts');
const { deadPid } = require('../../helpers/dead-pid.cjs');
const { interceptOperations } = require('../../helpers/disk-operations.cjs');
const { isInUse } = require('../../helpers/export-case.cjs');
const { sessionRecord, taskRecord } = require('../../helpers/records.cjs');
const { startWorker, startWorkers } = require('../../helpers/worker.cjs');
const {
  SESSIONS,
  TASK,
  createCase,
  expireLeases,
  exportState,
  hasDatabase,
  isFolder,
  migrate,
  readFence,
  readIntent,
  rowsOf,
} = require('../../helpers/migration-case.cjs');

const WORKER = path.join(__dirname, '../../fixtures/migration/migrate-worker.cjs');
const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent8-export-work-'));
test.after(() => fs.rmSync(tempDir, { recursive: true, force: true, maxRetries: 5 }));

let cases = 0;
async function newMigrated() {
  const data = createCase(path.join(tempDir, `case-${++cases}`));
  await migrate(data);
  return data;
}
/** A process that lives as long as the test and is not this one. */
const OTHER = process.ppid;
const PAST = new Date(Date.now() - 60_000).toISOString();

function run(dataDir, sql, ...values) {
  const database = new DatabaseSync(path.join(dataDir, DATABASE_FILE));
  try {
    database.prepare(sql).run(...values);
  } finally {
    database.close();
  }
}

/** What a server writes while it works, for the process that does the work. */
const WORK = [
  {
    kind: 'a turn',
    named: SESSIONS[0],
    write: (dataDir, activePid) =>
      run(
        dataDir,
        'UPDATE sessions SET record = ? WHERE handle = ?',
        JSON.stringify(sessionRecord({ sessionHandle: SESSIONS[0], activePid, lastUsedAt: PAST })),
        SESSIONS[0],
      ),
  },
  {
    kind: 'a task',
    named: TASK,
    write: (dataDir, serverPid) =>
      run(
        dataDir,
        'UPDATE tasks SET record = ? WHERE handle = ?',
        JSON.stringify(taskRecord({ taskHandle: TASK, state: 'running', serverPid, finishedAt: undefined })),
        TASK,
      ),
  },
  {
    kind: 'a claim',
    named: TASK,
    write: (dataDir, pid) =>
      run(
        dataDir,
        'INSERT OR REPLACE INTO request_claims (handle, pid, identity, token, created_at) VALUES (?, ?, NULL, ?, 1)',
        TASK,
        pid,
        'x',
      ),
  },
  {
    kind: 'a call',
    named: 'a server',
    write(dataDir, pid) {
      fs.mkdirSync(path.join(dataDir, 'activity'), { recursive: true });
      fs.writeFileSync(path.join(dataDir, 'activity', 'server.json'), JSON.stringify({ pid, active: 1, storage: 'sqlite' }));
    },
  },
];

/** Asserts that an export is refused because of this work, and that nothing was changed. */
async function refusesFor(data, named, bounds) {
  await assert.rejects(exportState(data, { bounds }), err => {
    assert.equal(err.code, 'SESSION_BUSY');
    for (const part of [named, `process ${OTHER}`]) assert.ok(err.message.includes(part), err.message);
    return true;
  });
  assert.equal(isInUse(data.dataDir), true);
  assert.equal(readIntent(data.dataDir).state, 'done');
  for (const folder of Object.values(data.folders)) assert.equal(readFence(folder).migration, readIntent(data.dataDir).id);
}

for (const { kind, named, write } of WORK) {
  test(`${kind} of a server that lives ends the wait with an error that names it; one of a dead server is no obstacle`, async () => {
    const data = await newMigrated();
    write(data.dataDir, OTHER);
    const rows = rowsOf(data.dataDir);
    const started = performance.now();
    await refusesFor(data, named, { workMs: 200 });
    assert.ok(performance.now() - started >= 190, 'it waited');
    assert.deepEqual(rowsOf(data.dataDir), rows);
    write(data.dataDir, deadPid());
    await exportState(data);
    assert.equal(isFolder(data.folders.sessions), true);
  });

  test(`${kind} that ends within the wait delays the export`, async () => {
    const data = await newMigrated();
    write(data.dataDir, OTHER);
    const dead = deadPid();
    setTimeout(() => write(data.dataDir, dead), 150);
    const started = performance.now();
    await exportState(data);
    assert.ok(performance.now() - started >= 140);
  });
}

/** Does something once, right before the first transaction: after the look for work. */
function beforeTransaction(t, act) {
  const { transact } = Database.prototype;
  const { mock } = t.mock.method(Database.prototype, 'transact', function (...args) {
    mock.restore();
    act();
    return transact.apply(this, args);
  });
}

for (const { kind, named, write } of WORK.filter(work => work.kind !== 'a call')) {
  test(`${kind} that begins between the look and the transaction is noticed in it`, async t => {
    const refused = await newMigrated();
    beforeTransaction(t, () => write(refused.dataDir, OTHER));
    await refusesFor(refused, named, { workMs: 100 });

    const waiting = await newMigrated();
    const dead = deadPid();
    let endedAt;
    beforeTransaction(t, () => {
      write(waiting.dataDir, OTHER);
      setTimeout(() => {
        write(waiting.dataDir, dead);
        endedAt = performance.now();
      }, 150);
    });
    await exportState(waiting);
    assert.ok(endedAt < performance.now(), 'the export waited for its end');
  });
}

test('of two exports at once one does it, and the other says that it is done', async t => {
  const data = await newMigrated();
  const workers = await startWorkers(t, WORKER, 2);
  const results = await Promise.all(workers.map(worker => worker.call('migrate', { ...data, isExport: true })));
  const errors = results.map(({ error }) => error).filter(Boolean);
  assert.equal(errors.length, 1, JSON.stringify(errors));
  assert.match(errors[0], /was already exported/);
  assert.equal(readIntent(data.dataDir).state, 'exported');
  for (const folder of Object.values(data.folders)) assert.equal(isFolder(folder), true);
});

/** Starts a command that hangs in the middle; both leases are held then. */
async function startHanging(t, data) {
  const worker = await startWorker(t, WORKER);
  const answer = worker.call('migrate', { ...data, hangBefore: 20 });
  await worker.output(text => text.includes('hanging'));
  return { answer, resume: () => worker.send('resume') };
}
const waits = answer => Promise.race([answer.then(() => false), new Promise(resolve => setTimeout(resolve, 300, true))]);

test('an export that is taken back does not reach a database that another call exported meanwhile', async t => {
  const data = await newMigrated();
  const other = await startWorker(t, WORKER);
  const controller = new AbortController();
  const restore = interceptOperations({
    before: ({ name, target }) => name === 'mkdir' && target.includes('.export-') && controller.abort(),
  });
  t.after(restore);
  const { transact } = Database.prototype;
  let calls = 0;
  t.mock.method(Database.prototype, 'transact', async function (...args) {
    // The second one puts the database in use again; the leases were checked right before it.
    if (++calls === 2) {
      expireLeases(data);
      assert.equal((await other.call('migrate', { ...data, isExport: true })).error, undefined);
    }
    return transact.apply(this, args);
  });
  await assert.rejects(exportState(data, { abortSignal: controller.signal }), err => err.code !== 'ABORTED');
  assert.ok(calls >= 2, 'the moment came');
  assert.equal(isInUse(data.dataDir), false);
  assert.equal(readIntent(data.dataDir).state, 'exported');
  for (const folder of Object.values(data.folders)) assert.equal(isFolder(folder), true);
});

test('an export goes on with a database that a stopped process retires at the last moment', async t => {
  const data = await newMigrated();
  const rows = rowsOf(data.dataDir);
  const { transact } = Database.prototype;
  const { mock } = t.mock.method(Database.prototype, 'transact', async function (...args) {
    mock.restore();
    const late = await openDatabase(data.dataDir, { acceptRetired: true });
    const { id } = readIntent(data.dataDir);
    const entry = { schemaVersion: 1, id, attempt: 'late', exportedAt: PAST, version: '0', sessionsDir: data.folders.sessions };
    const { entry: stored } = await retireDatabase(late, entry, {}).finally(() => late.close());
    assert.equal(stored.userVersion, 1000);
    return transact.apply(this, args);
  });
  const { exportedAt } = await exportState(data);
  assert.equal(exportedAt, PAST);
  assert.equal(readIntent(data.dataDir).state, 'exported');
  assert.deepEqual(rowsOf(data.dataDir, `${DATABASE_FILE}.retired-${readIntent(data.dataDir).id}`), rows);
});

test('an export waits for a running migration', async t => {
  const data = createCase(path.join(tempDir, 'migrating'));
  const migrating = await startHanging(t, data);
  assert.equal(hasDatabase(data.dataDir), false);
  const exported = exportState(data);
  assert.equal(await waits(exported), true);
  migrating.resume();
  assert.equal((await migrating.answer).isNew, true);
  assert.equal((await exported).id, readIntent(data.dataDir).id);
});

test('a migration during an export does not begin a new one', async t => {
  const data = await newMigrated();
  const exporting = await startHanging(t, { ...data, isExport: true });
  assert.equal(isInUse(data.dataDir), false);
  await assert.rejects(migrate(data), /did not finish. Repeat the export/);
  exporting.resume();
  assert.equal((await exporting.answer).error, undefined);
  assert.equal(readIntent(data.dataDir).state, 'exported');
});
