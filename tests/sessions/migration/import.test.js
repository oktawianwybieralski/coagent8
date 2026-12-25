/** What the database holds after the import of the 0.8 folders, read as the file store reads them (#383). */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent8-import-'));
process.env.coagent8_END_NOTES_DIR = path.join(tempDir, 'notes');
delete process.env.coagent8_SESSIONS_DIR;

const { BRAND } = require('../../../src/brand.ts');
const { importLegacyState } = require('../../../src/sessions/migration/import.ts');
const { closeState, openState, state } = require('../../../src/sessions/state.ts');
const roots = require('../../../src/sessions/roots.ts');
const sessions = require('../../../src/sessions/session.ts');
const tasks = require('../../../src/sessions/tasks.ts');
const { canonicalPath } = require('../../../src/workspace/identity.ts');
const { clearHistoryCache, createHistoryWriter } = require('../../../src/sessions/history/index.ts');
const { DATABASE_FILE } = require('../../../src/storage/database.ts');
const { recordFile, storeRecord } = require('../../helpers/file-records.cjs');
const { diskState, foldersOf, readAll } = require('../../helpers/legacy-folders.cjs');
const { unpackDataSet } = require('../../helpers/migration-data.cjs');
const { rootRecord, sessionRecord, taskRecord } = require('../../helpers/records.cjs');

test.after(() => {
  closeState();
  fs.rmSync(tempDir, { recursive: true, force: true, maxRetries: 5 });
});

let directories = 0;
/** Begins with an empty data directory of 0.8, whose state the code under test then uses. */
function useFiles() {
  const root = path.join(tempDir, `case-${++directories}`);
  const data = path.join(root, 'data');
  for (const folder of ['sessions', 'delegations/roots', 'history']) fs.mkdirSync(path.join(data, folder), { recursive: true });
  closeState();
  clearHistoryCache();
  delete process.env.COAGENT8_TEST_STATE;
  process.env.coagent8_DIR = data;
  return { root: fs.realpathSync.native(root), data };
}

/** Imports the files of the data directory and goes on with the database. */
async function useImport(data) {
  const before = diskState(data);
  const { entry, isNew } = await importLegacyState(data, foldersOf(data), 'migration-1');
  assert.equal(isNew, true);
  assert.deepEqual(
    diskState(data).filter(([name]) => name !== DATABASE_FILE),
    before,
    'the old folders are unchanged',
  );
  closeState();
  process.env.COAGENT8_TEST_STATE = 'sqlite';
  await openState();
  return entry;
}

const taskOf = digit => `task_${digit.repeat(32)}`;
const rootOf = digit => `root_${digit.repeat(32)}`;
const sessionOf = digit => `syn_sess_${digit.repeat(24)}`;
const LONG_AGO = new Date(Date.now() - 30 * 24 * 3600_000);
const age = handle => fs.utimesSync(recordFile(handle), LONG_AGO, LONG_AGO);

/** Everything the current store gives, in a form that does not depend on the store. */
async function everything(historyHandles) {
  const store = state();
  const valuesOf = table => table.entries().map(({ handle }) => [handle, table.read(handle)]);
  const histories = [];
  for (const handle of historyHandles) histories.push([handle, await store.history.read(handle)]);
  return {
    sessions: valuesOf(store.sessions),
    tasks: valuesOf(store.tasks),
    roots: valuesOf(store.roots),
    writtenAt: store.tasks.entries().map(({ handle }) => [handle, Math.round(store.tasks.writtenAt(handle))]),
    histories,
  };
}

function rows(data, sql) {
  const connection = new DatabaseSync(path.join(data, DATABASE_FILE), { readOnly: true });
  try {
    return connection.prepare(sql).all();
  } finally {
    connection.close();
  }
}

for (const version of ['0.8.3', '0.8.4']) {
  test(`the database gives everything ${version} stored as the file store does`, async () => {
    const { root, data } = useFiles();
    unpackDataSet(version, data, root);
    const { histories } = await readAll(foldersOf(data));
    const handles = histories.map(({ handle }) => handle);
    const files = await everything(handles);
    const rootTimes = files.roots.map(([handle]) => [handle, Math.round(fs.statSync(recordFile(handle)).mtimeMs)]);

    const entry = await useImport(data);
    // A history of the database has one time: the one its retention counts from.
    files.histories = files.histories.map(([handle, history], i) => [
      handle,
      { ...history, updatedAt: new Date(histories[i].writtenAt).toISOString() },
    ]);
    assert.deepEqual(await everything(handles), files);
    assert.deepEqual(
      rows(data, 'SELECT handle, updated_at FROM roots ORDER BY handle').map(({ handle, updated_at }) => [handle, updated_at]),
      rootTimes,
    );
    const lineBytes = events => events.reduce((sum, event) => sum + Buffer.byteLength(`${JSON.stringify(event)}\n`), 0);
    assert.deepEqual(
      rows(data, 'SELECT handle, bytes FROM history_sessions ORDER BY handle').map(({ handle, bytes }) => [handle, bytes]),
      files.histories.map(([handle, { events }]) => [handle, lineBytes(events)]),
    );
    const { attempt, importedAt, ...report } = entry;
    assert.ok(attempt && Math.abs(Date.parse(importedAt) - Date.now()) < 60_000);
    assert.deepEqual(report, {
      schemaVersion: 1,
      id: 'migration-1',
      version: BRAND.SERVER_VERSION,
      folders: foldersOf(data),
      counts: { session: files.sessions.length, task: files.tasks.length, root: files.roots.length, history: handles.length },
      findings: { routine: { 'size-cache': 1 }, others: [] },
    });
  });
}

/** Records that are damaged in each way, by the text of the file; null stands for a folder in its place. */
const DAMAGED = ['{"schemaVersion":1,"ta', 'null', '[]', '{}', null];

function storeDamaged(handle, text) {
  if (text === null) fs.mkdirSync(recordFile(handle));
  else storeRecord(handle, text);
}

for (const store of ['files', 'the database']) {
  const goOn = data => (store === 'files' ? undefined : useImport(data));

  test(`with ${store}, a damaged record keeps its handle, its place and its limits`, async t => {
    for (const text of DAMAGED) {
      const { data } = useFiles();
      const healthy = taskRecord({ taskHandle: taskOf('b'), sessionHandle: sessionOf('b') });
      storeRecord(healthy.taskHandle, healthy);
      for (const handle of [sessionOf('a'), taskOf('a'), rootOf('a')]) {
        storeDamaged(handle, text);
        age(handle);
      }
      const entry = await goOn(data);
      if (entry) {
        assert.deepEqual(entry.counts, { session: 1, task: 2, root: 1, history: 0 });
        assert.deepEqual(
          entry.findings.others.map(({ handle, writtenAt }) => [handle, writtenAt]),
          [sessionOf('a'), taskOf('a'), rootOf('a')].map(handle => [handle, LONG_AGO.getTime()]),
        );
      }

      const refusal = handle => ({ name: 'DamagedRecordError', code: 'PROTOCOL_ERROR', message: new RegExp(handle) });
      assert.equal(state().sessions.has(sessionOf('a')), true);
      assert.equal(sessions.getSession(sessionOf('a')), null);
      assert.deepEqual(sessions.listSessions(process.cwd()), []);

      assert.equal(state().tasks.has(taskOf('a')), true);
      assert.throws(() => tasks.readTask(taskOf('a')), refusal(taskOf('a')));
      assert.equal(tasks.readTaskState(taskOf('a')), 'unreadable');
      assert.equal(Math.round(state().tasks.writtenAt(taskOf('a'))), LONG_AGO.getTime());
      const { notStripped } = await tasks.stripSessionTaskTexts(sessionOf('b'));
      assert.deepEqual(
        notStripped.map(({ taskHandle }) => taskHandle),
        [taskOf('a')],
        'a list by session has it',
      );

      assert.throws(() => roots.readRoot(rootOf('a')), refusal(rootOf('a')));
      assert.throws(() => roots.findRootOfSession(sessionOf('b')), { code: 'PROTOCOL_ERROR', message: new RegExp(rootOf('a')) });
      await assert.rejects(roots.reserveRootTask(rootOf('a'), { taskHandle: taskOf('c') }), refusal(rootOf('a')));

      let warnings = '';
      const { mock } = t.mock.method(process.stderr, 'write', chunk => ((warnings += chunk), true));
      try {
        await tasks.pruneTasks();
        await roots.pruneRoots();
        await sessions.pruneExpiredSessions(true);
      } finally {
        mock.restore();
      }
      for (const handle of [taskOf('a'), rootOf('a')]) assert.match(warnings, new RegExp(handle));
      for (const [table, handle] of [
        ['sessions', sessionOf('a')],
        ['tasks', taskOf('a')],
        ['roots', rootOf('a')],
      ])
        assert.equal(state()[table].has(handle), true, `${handle} stays`);
    }
  });

  test(`with ${store}, an end note answers for a running and for a damaged record`, async () => {
    const { data } = useFiles();
    const running = taskRecord({ taskHandle: taskOf('a'), state: 'running', originalTask: 'the task' });
    const damaged = taskRecord({ taskHandle: taskOf('b') });
    for (const task of [running, damaged]) {
      const { finishedAt: _none, ...record } = task;
      const refuse = () => Promise.reject(new Error('simulated ENOSPC'));
      await tasks.writeFinalTask({ ...record, state: 'completed', result: { text: 'lost', isError: false } }, refuse);
    }
    storeRecord(running.taskHandle, running);
    storeRecord(damaged.taskHandle, '{"state":');
    await goOn(data);
    for (const { taskHandle } of [running, damaged]) {
      const task = tasks.readTask(taskHandle);
      assert.equal(task.state, 'failed');
      assert.match(task.result.text, /could not be stored/);
    }
    assert.equal(tasks.readTask(running.taskHandle).originalTask, 'the task');
  });

  test(`with ${store}, a result of any form is given as it was stored`, async () => {
    const { data } = useFiles();
    const results = [undefined, null, false, 0, '', 'text', ['a'], {}, { text: 'the answer \0 \ud800', isError: false, later: null }];
    const expected = results.map((result, i) => taskRecord({ taskHandle: taskOf(String(i)), ...(result === undefined ? {} : { result }) }));
    for (const task of expected) storeRecord(task.taskHandle, task);
    await goOn(data);
    for (const task of expected) assert.deepEqual(tasks.readTask(task.taskHandle), task);
  });

  test(`with ${store}, the retention of a record goes on from its last write`, async () => {
    const { data } = useFiles();
    const at = LONG_AGO.toISOString();
    const old = [
      sessionRecord({ sessionHandle: sessionOf('a'), lastUsedAt: at, createdAt: at }),
      taskRecord({ taskHandle: taskOf('a'), startedAt: at, finishedAt: at }),
      rootRecord({ rootHandle: rootOf('a'), createdAt: at }),
    ];
    const recent = [
      sessionRecord({ sessionHandle: sessionOf('b') }),
      taskRecord({ taskHandle: taskOf('b') }),
      rootRecord({ rootHandle: rootOf('b') }),
    ];
    const handleOf = record => record.rootHandle ?? record.taskHandle ?? record.sessionHandle;
    for (const record of [...old, ...recent]) storeRecord(handleOf(record), record);
    for (const record of old) age(handleOf(record));
    await goOn(data);
    await sessions.pruneExpiredSessions(true);
    await tasks.pruneTasks();
    await roots.pruneRoots();
    const left = ['sessions', 'tasks', 'roots'].flatMap(table =>
      state()
        [table].entries()
        .map(({ handle }) => handle),
    );
    assert.deepEqual(left, recent.map(handleOf));
  });
}

const HANDLE = sessionOf('a');
const event = (sequence, fields) => ({
  schemaVersion: 1,
  eventId: `event-${sequence}`,
  sequence,
  timestamp: new Date(1_700_000_000_000 + sequence).toISOString(),
  sessionHandle: HANDLE,
  turnId: 'turn-1',
  provider: 'codex',
  ...fields,
});

/** Stores a snapshot, which can hold what no server writes to a log. */
function storeSnapshot(data, events, more = {}) {
  const history = { schemaVersion: 1, sessionHandle: HANDLE, workspace: tempDir, updatedAt: events[0].timestamp, revision: 'r1', ...more };
  const text = JSON.stringify({ ...history, nextSequence: events.at(-1).sequence + 1, events });
  fs.writeFileSync(path.join(data, 'history', `${HANDLE}.json`), text);
}

test('an imported history goes on with the next turn', async () => {
  const { data } = useFiles();
  const workspace = canonicalPath(tempDir);
  const events = [
    event(1, { type: 'user_message', text: 'question' }),
    event(2, { type: 'assistant_message', messageId: 'm', text: 'an ' }),
  ];
  storeSnapshot(data, events, { workspace });
  await useImport(data);
  // The turn that was cut goes on with its message, then another one begins.
  for (const [turnId, message] of [
    ['turn-1', { type: 'assistant_delta', messageId: 'm', text: 'answer' }],
    ['turn-2', { type: 'user_message', text: 'next' }],
  ]) {
    const writer = createHistoryWriter(HANDLE, workspace, 'codex', turnId);
    writer.accept(message);
    await writer.flush();
  }
  const after = await state().history.read(HANDLE);
  assert.deepEqual(after.events.slice(0, 2), [events[0], { ...events[1], text: 'an answer' }]);
  assert.deepEqual([after.events[2].text, after.events[2].sequence, after.nextSequence], ['next', 4, 5]);
  assert.notEqual(after.revision, 'r1');
});

test('events keep every field, also one that their type does not have', async () => {
  const { data } = useFiles();
  const events = [
    event(1, { type: 'user_message', text: 'NUL \0 and half a pair \ud83d', messageId: 'of a user message', later: { version: [1] } }),
    event(4, { type: 'assistant_delta', messageId: 'm', text: 'a part on its own' }),
    event(5, { type: 'assistant_message', messageId: 'm', text: '', toolId: 't' }),
    event(6, { type: 'assistant_message', messageId: 'm', text: 'the same message again' }),
    event(7, { type: 'tool_started', toolId: 't', name: 'read', text: 'no message' }),
    event(8, { type: 'status', message: 'working', messageId: 'm', toolId: 't', text: 'no message' }),
    event(9, { type: 'turn_finished', status: 'completed', usage: { source: 'provider', inputTokens: 1 } }),
  ];
  storeSnapshot(data, events, { ofLaterVersion: true });
  await useImport(data);
  const { events: stored, revision, nextSequence } = await state().history.read(HANDLE);
  assert.deepEqual([stored, revision, nextSequence], [events, 'r1', 10]);
});

test('a damaged history is imported as far as it is read, and what is lost is in the report', async () => {
  const { data } = useFiles();
  const lines = [{ _type: 'header', workspace: tempDir, nextSequence: 1 }, event(1, { type: 'user_message', text: 'kept' })];
  const log = [...lines.map(line => JSON.stringify(line)), 'x', JSON.stringify(event(2, { type: 'turn_started' }))].join('\n');
  fs.writeFileSync(path.join(data, 'history', `${HANDLE}.jsonl`), log);
  fs.writeFileSync(path.join(data, 'history', `${sessionOf('b')}.jsonl`), 'x\ny');
  const entry = await useImport(data);
  assert.deepEqual((await state().history.read(HANDLE)).events, [lines[1]]);
  assert.equal(await state().history.read(sessionOf('b')), null);
  assert.equal(entry.counts.history, 1);
  assert.deepEqual(
    entry.findings.others.map(({ handle, reason, line, lostLines }) => [handle, reason, line, lostLines]),
    [
      [HANDLE, 'damaged-line', 3, 2],
      [sessionOf('b'), 'damaged', undefined, undefined],
    ],
  );
});

test('claims, locks and temporary files are counted, not imported; other files are named', async () => {
  const { data } = useFiles();
  const uuid = '01234567-89ab-4cde-8f01-23456789abcd';
  for (const name of [
    `${taskOf('a')}.json.starting`,
    `${taskOf('a')}.json.lease`,
    `${taskOf('b')}.json.lease`,
    `x.tmp.${uuid}`,
    'notes.txt',
  ])
    fs.writeFileSync(path.join(data, 'delegations', name), '{}');
  const entry = await useImport(data);
  assert.deepEqual(entry.findings, {
    routine: { claim: 1, lock: 2, temporary: 1 },
    others: [{ type: 'finding', folder: 'delegations', file: 'notes.txt', reason: 'unknown-name' }],
  });
  assert.deepEqual(rows(data, 'SELECT handle FROM request_claims'), []);
});

test('a long history is stored in several transactions', async t => {
  const { data } = useFiles();
  const events = Array.from({ length: 20_000 }, (_, i) => event(i + 1, { type: 'status', message: `step ${i}` }));
  storeSnapshot(data, events);
  const { exec } = DatabaseSync.prototype;
  let commits = 0;
  t.mock.method(DatabaseSync.prototype, 'exec', function (sql) {
    if (sql === 'COMMIT') commits++;
    return exec.call(this, sql);
  });
  let turns = 0;
  let timer = setImmediate(function count() {
    turns++;
    timer = setImmediate(count);
  });
  t.after(() => clearImmediate(timer));
  await useImport(data);
  t.diagnostic(`${commits} commits, ${turns} turns of the event loop`);
  assert.ok(commits > 10 && turns > 10, `${commits} commits, ${turns} turns`);
  assert.deepEqual((await state().history.read(HANDLE)).events, events);
});
