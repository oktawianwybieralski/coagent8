/** The import of the 0.8 folders when it is repeated, refused, interrupted or run twice at once (#383). */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync, StatementSync } = require('node:sqlite');

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent8-import-failure-'));

const { importLegacyState } = require('../../../src/sessions/migration/import.ts');
const { readMigrationEntry } = require('../../../src/sessions/migration/entry.ts');
const { DATABASE_FILE, openDatabase } = require('../../../src/storage/database.ts');
const { diskState, foldersOf } = require('../../helpers/legacy-folders.cjs');
const { unpackDataSet } = require('../../helpers/migration-data.cjs');
const { sessionRecord, taskRecord } = require('../../helpers/records.cjs');
const { startWorker, startWorkers } = require('../../helpers/worker.cjs');

const WORKER = path.join(__dirname, '../../fixtures/migration/import-worker.cjs');
test.after(() => fs.rmSync(tempDir, { recursive: true, force: true, maxRetries: 5 }));

let directories = 0;
function dataDirectory() {
  const root = path.join(tempDir, `case-${++directories}`);
  const data = path.join(root, 'data');
  fs.mkdirSync(root);
  unpackDataSet('0.8.4', data, fs.realpathSync.native(root));
  return data;
}

const runImport = (data, id = 'one', options) => importLegacyState(data, foldersOf(data), id, options);
const isOfDatabase = name => name.startsWith(DATABASE_FILE);
const databaseFiles = data => fs.readdirSync(data).filter(isOfDatabase);
const oldFiles = data => diskState(data).filter(([name]) => !isOfDatabase(name));
const isRefusal = message => ({ name: 'ToolError', code: 'PROTOCOL_ERROR', message });

test('a repeated import reports the database that is there and changes nothing', async () => {
  const data = dataDirectory();
  const first = await runImport(data);
  assert.equal(first.isNew, true);
  const before = diskState(data);
  // The folders are gone by then, or hold something else.
  assert.deepEqual(await importLegacyState(data, foldersOf(path.join(data, 'elsewhere')), 'one'), { ...first, isNew: false });
  assert.deepEqual(diskState(data), before);
});

test('a database of another migration, of none or with a damaged entry is refused and stays as it is', async () => {
  const data = dataDirectory();
  const { entry } = await runImport(data);
  const refuses = async (id, message) => {
    const before = diskState(data);
    await assert.rejects(runImport(data, id), isRefusal(message));
    assert.deepEqual(diskState(data), before);
  };
  await refuses('two', new RegExp(`filled by the migration one on ${entry.importedAt}.*migration two did not change it`));

  const { id: _id, ...withoutId } = entry;
  const others = [{ file: 'x' }];
  const invalid = [null, [], withoutId, { ...entry, counts: {} }, { ...entry, folders: { ...entry.folders, history: 'relative' } }];
  for (const value of [...invalid, { ...entry, findings: { routine: {}, others } }].map(item => JSON.stringify(item)).concat('{')) {
    const database = await openDatabase(data);
    await database.transact(prepare => prepare('UPDATE meta SET value = ?').run(value));
    assert.throws(() => readMigrationEntry(database), isRefusal(/The migration entry in .* is not valid/));
    database.close();
    await refuses('one', /is not valid/);
  }

  const database = await openDatabase(data);
  await database.transact(prepare => prepare('DELETE FROM meta').run());
  assert.equal(readMigrationEntry(database), null);
  database.close();
  await refuses('one', /was not filled by a migration/);
});

/** Calls `act` when the import has just stored the first row of a table, with the connection it uses. */
function afterFirstRow(t, table, act) {
  const { exec } = DatabaseSync.prototype;
  const { run } = StatementSync.prototype;
  let connection;
  let isDone = false;
  t.mock.method(DatabaseSync.prototype, 'exec', function (sql) {
    connection = this;
    return exec.call(this, sql);
  });
  t.mock.method(StatementSync.prototype, 'run', function (...values) {
    const result = run.apply(this, values);
    if (!isDone && this.sourceSQL.startsWith(`INSERT INTO ${table} `)) {
      isDone = true;
      act(connection);
    }
    return result;
  });
}

const write = (data, name, text) => fs.writeFileSync(path.join(data, name), text);
const LAST_TASK = `task_${'f'.repeat(32)}`;
const SESSION = `syn_sess_${'f'.repeat(24)}`;
/** A number that no JSON text can hold once it was read. */
const withLostNumber = record => JSON.stringify(record).replace(/}$/, ',"later":1e999}');
const eventLine = (sequence, sessionHandle) =>
  JSON.stringify({
    schemaVersion: 1,
    eventId: `event-${sequence}`,
    sequence,
    timestamp: new Date(0).toISOString(),
    sessionHandle,
    turnId: 'turn',
    provider: 'codex',
    type: 'turn_started',
  });

for (const { name, prepare = () => {}, options = () => {}, refusal, isSourceKept = true, repair = () => {} } of [
  {
    name: 'the check before the publication',
    options: () => ({
      beforePublish: () => {
        throw new Error('not published');
      },
    }),
    refusal: { message: 'not published' },
  },
  { name: 'a cancellation before it begins', options: () => ({ abortSignal: AbortSignal.abort() }), refusal: { code: 'ABORTED' } },
  ...['sessions', 'tasks', 'roots', 'history_events'].map(table => ({
    name: `a cancellation at the first row of ${table}`,
    options(t) {
      const controller = new AbortController();
      afterFirstRow(t, table, () => controller.abort());
      return { abortSignal: controller.signal };
    },
    refusal: { code: 'ABORTED' },
  })),
  {
    name: 'a full disk',
    prepare: data =>
      write(data, `delegations/${LAST_TASK}.json`, JSON.stringify(taskRecord({ result: { text: 'x'.repeat(1024 * 1024) } }))),
    options: t =>
      afterFirstRow(t, 'tasks', connection => {
        const { page_count } = connection.prepare('PRAGMA page_count').get();
        connection.prepare(`PRAGMA max_page_count = ${page_count + 50}`).get();
      }),
    refusal: { name: 'DatabaseError', failure: 'full' },
  },
  {
    name: 'a file that disappears',
    prepare: data => write(data, `delegations/${LAST_TASK}.json`, '{}'),
    options: (t, data) => afterFirstRow(t, 'tasks', () => fs.rmSync(path.join(data, 'delegations', `${LAST_TASK}.json`))),
    refusal: isRefusal(new RegExp(`${LAST_TASK}.*disappeared from the old folder delegations`)),
    isSourceKept: false,
  },
  {
    name: 'a record that comes back different',
    prepare: data => write(data, `sessions/${SESSION}.json`, withLostNumber(sessionRecord({ sessionHandle: SESSION }))),
    refusal: isRefusal(new RegExp(`session record ${SESSION} came back .* different`)),
    repair: data => fs.rmSync(path.join(data, 'sessions', `${SESSION}.json`)),
  },
  {
    name: 'an event that comes back different',
    options: t =>
      afterFirstRow(t, 'history_events', connection => connection.exec(`UPDATE history_events SET at = '2000-01-01T00:00:00.000Z'`)),
    refusal: isRefusal(/history of session syn_sess_\w+ came back .* different/),
  },
  {
    name: 'a row that nothing was given for',
    options: t =>
      afterFirstRow(t, 'sessions', connection =>
        connection.exec(`INSERT INTO roots (handle, record, updated_at) VALUES ('stray', '{}', 1)`),
      ),
    refusal: isRefusal(/table roots has \d+ rows instead of \d+/),
  },
]) {
  test(`after ${name} there is no database, and the next import succeeds`, async t => {
    const data = dataDirectory();
    prepare(data);
    const before = oldFiles(data);
    await assert.rejects(runImport(data, 'one', options(t, data)), refusal);
    t.mock.restoreAll();
    assert.deepEqual(databaseFiles(data), []);
    if (isSourceKept) assert.deepEqual(oldFiles(data), before, 'the old folders are unchanged');
    repair(data);
    assert.equal((await runImport(data)).isNew, true);
    assert.deepEqual(databaseFiles(data), [DATABASE_FILE]);
  });
}

test('a history with two events of the same number is imported whole, and the entry says that they were renumbered', async () => {
  const data = dataDirectory();
  write(data, `history/${SESSION}.jsonl`, [eventLine(1, SESSION), eventLine(1, SESSION)].join('\n'));
  const { entry } = await runImport(data);
  assert.ok(JSON.stringify(entry.findings).includes('renumbered'));
  const database = new DatabaseSync(path.join(data, DATABASE_FILE), { readOnly: true });
  const { count } = database
    .prepare('SELECT count(*) AS count FROM history_events WHERE history_id = (SELECT id FROM history_sessions WHERE handle = ?)')
    .get(SESSION);
  database.close();
  assert.equal(count, 2);
});

test('two processes that import for one migration publish one database, and both report it', async t => {
  const data = dataDirectory();
  const meeting = path.join(tempDir, 'meeting-one');
  fs.mkdirSync(meeting);
  const workers = await startWorkers(t, WORKER, 2);
  const results = await Promise.all(workers.map(worker => worker.call('import', { dataDir: data, id: 'one', meeting, together: 2 })));
  assert.deepEqual(results.map(({ isNew }) => isNew).sort(), [false, true]);
  assert.deepEqual(results[0].entry, results[1].entry);
  // Two connections that close at once can both leave -wal and -shm; the next one that closes alone removes them.
  assert.equal((await runImport(data)).isNew, false);
  assert.deepEqual(databaseFiles(data), [DATABASE_FILE]);
});

test('of two processes that import for two migrations, one fails and names the other', async t => {
  const data = dataDirectory();
  const meeting = path.join(tempDir, 'meeting-two');
  fs.mkdirSync(meeting);
  const workers = await startWorkers(t, WORKER, 2);
  const ids = ['one', 'two'];
  const results = await Promise.allSettled(
    workers.map((worker, i) => worker.call('import', { dataDir: data, id: ids[i], meeting, together: 2 })),
  );
  const winner = results.findIndex(({ status }) => status === 'fulfilled');
  assert.equal(results[winner].value.entry.id, ids[winner]);
  assert.match(results[1 - winner].reason.message, new RegExp(`filled by the migration ${ids[winner]} on`));
  assert.equal((await runImport(data, ids[winner])).isNew, false);
  assert.deepEqual(databaseFiles(data), [DATABASE_FILE]);
});

for (const isComplete of [false, true]) {
  test(`a process killed ${isComplete ? 'before the publication' : 'inside a transaction'} leaves no database`, async t => {
    const data = dataDirectory();
    const before = oldFiles(data);
    const worker = await startWorker(t, WORKER);
    await worker.runUntil('importAndHang', { dataDir: data, id: 'one', isComplete }, output => output.includes('hanging'));
    await worker.kill();
    assert.equal(fs.existsSync(path.join(data, DATABASE_FILE)), false);
    assert.deepEqual(oldFiles(data), before);
    assert.equal((await runImport(data)).isNew, true);
  });
}
