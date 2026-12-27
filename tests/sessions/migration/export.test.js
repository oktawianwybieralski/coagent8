/** The export back to the files of 0.8 as a whole: what an old server finds, and the migration after it (#383). */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent8-export-'));
process.env.coagent8_END_NOTES_DIR = path.join(tempDir, 'notes');
delete process.env.coagent8_SESSIONS_DIR;

const { closeState, state } = require('../../../src/sessions/state.ts');
const tasks = require('../../../src/sessions/tasks.ts');
const { createHistoryWriter } = require('../../../src/sessions/history/index.ts');
const { canonicalPath } = require('../../../src/workspace/identity.ts');
const { DATABASE_FILE, openDatabase } = require('../../../src/storage/database.ts');
const { withProcessLock } = require('../../../src/storage/process-lock.ts');
const { everything, useState } = require('../../helpers/current-state.cjs');
const { interceptOperations, refusalOf } = require('../../helpers/disk-operations.cjs');
const { isInUse, temporaryIn } = require('../../helpers/export-case.cjs');
const { diskState, foldersOf, readAll } = require('../../helpers/legacy-folders.cjs');
const { unpackDataSet } = require('../../helpers/migration-data.cjs');
const { sessionRecord } = require('../../helpers/records.cjs');
const { startWorker } = require('../../helpers/worker.cjs');
const {
  ROOT,
  SESSIONS,
  TASK,
  WRITTEN_AT,
  contentsOf,
  createCase,
  createLinkedCase,
  exportState,
  hasDatabase,
  isFolder,
  migrate,
  namesIn,
  readFence,
  readIntent,
  rowsOf,
  writeOld,
} = require('../../helpers/migration-case.cjs');

const WORKER = path.join(__dirname, '../../fixtures/migration/migrate-worker.cjs');
test.after(() => {
  closeState();
  fs.rmSync(tempDir, { recursive: true, force: true, maxRetries: 5 });
});

let roots = 0;
function newRoot() {
  const root = path.join(tempDir, `case-${++roots}`);
  fs.mkdirSync(root);
  return fs.realpathSync.native(root);
}
const retiredName = dataDir => `${DATABASE_FILE}.retired-${readIntent(dataDir).id}`;

/** Changes the database without the code under test. */
function change(dataDir, sql, ...values) {
  const database = new DatabaseSync(path.join(dataDir, DATABASE_FILE));
  try {
    database.prepare(sql).run(...values);
  } finally {
    database.close();
  }
}

/** One turn that a server writes to the history of a session. */
async function writeTurn(handle, turnId, text) {
  const { workspace } = await state().history.read(handle);
  const writer = createHistoryWriter(handle, workspace, 'codex', turnId);
  writer.accept({ type: 'user_message', text });
  await writer.flush();
}
const textsOf = history => history.events.filter(({ type }) => type === 'user_message').map(({ text }) => text);

const withoutIncomplete = event => {
  if (!event.usage) return event;
  const { incomplete: _none, ...usage } = event.usage;
  return { ...event, usage };
};

for (const version of ['0.8.3', '0.8.4']) {
  test(`the file store gives everything of ${version} as before the import, and an old session goes on`, async () => {
    const root = newRoot();
    const dataDir = path.join(root, 'data');
    unpackDataSet(version, dataDir, canonicalPath(root));
    const folders = foldersOf(dataDir);
    const read = await readAll(folders);
    const handles = read.histories.map(({ handle }) => handle);
    await useState(dataDir, 'files');
    const before = await everything(handles);
    closeState();

    await migrate({ dataDir, folders });
    const report = await exportState({ dataDir });
    assert.deepEqual(report.findings, []);
    assert.deepEqual(report.folders, folders);
    assert.equal(report.isDatabaseMoved, true);
    assert.deepEqual(temporaryIn(root), []);

    await useState(dataDir, 'files');
    before.histories = before.histories.map(([handle, history], i) => [
      handle,
      { ...history, updatedAt: new Date(read.histories[i].writtenAt).toISOString(), events: history.events.map(withoutIncomplete) },
    ]);
    assert.deepEqual(await everything(handles), before);
    const after = await readAll(folders);
    const timesOf = ({ records, histories }) =>
      [...records.filter(({ kind }) => kind !== 'session'), ...histories].map(({ handle, writtenAt }) => [handle, writtenAt]);
    assert.deepEqual(timesOf(after), timesOf(read));

    const [handle, { events }] = before.histories.find(([, history]) => history.events.length);
    await writeTurn(handle, 'turn-after', 'after the export');
    await useState(dataDir, 'files');
    const history = await state().history.read(handle);
    assert.deepEqual(history.events.slice(0, events.length), events);
    assert.equal(textsOf(history).at(-1), 'after the export');
  });
}

test('work after an export is in the next migration, nothing is twice, and both backups exist', async () => {
  const root = newRoot();
  const data = createCase(root);
  const { dataDir, folders } = data;
  const first = await migrate(data);
  await useState(dataDir, 'database');
  await writeTurn(SESSIONS[0], 'turn-2', 'in the database');
  closeState();
  await exportState(data);

  await useState(dataDir, 'files');
  await writeTurn(SESSIONS[0], 'turn-3', 'in the files');
  closeState();
  const added = `syn_sess_${'e'.repeat(24)}`;
  writeOld(path.join(folders.sessions, `${added}.json`), JSON.stringify(sessionRecord({ sessionHandle: added })), Date.now() / 1000 - 10);
  const contents = contentsOf(folders);

  const second = await migrate(data, { isAfterExport: true });
  assert.equal(second.isNew, true);
  assert.notEqual(second.entry.id, first.entry.id);
  assert.deepEqual(second.entry.counts, { session: 3, task: 1, root: 1, history: 1 });
  for (const [name, folder] of Object.entries(folders)) {
    assert.equal(readFence(folder).migration, second.entry.id);
    for (const { entry } of [first, second]) assert.equal(isFolder(`${folder}.backup-0.8-${entry.id}`), true, `${name} ${entry.id}`);
  }
  assert.deepEqual(
    Object.keys(contents).map(name => fs.readdirSync(`${folders[name]}.backup-0.8-${second.entry.id}`).length),
    Object.keys(contents).map(name => contents[name].filter(([inside]) => !inside.includes(path.sep)).length),
  );
  await useState(dataDir, 'database');
  const history = await state().history.read(SESSIONS[0]);
  assert.deepEqual(textsOf(history), ['question', 'in the database', 'in the files']);
  closeState();
  assert.equal((await migrate(data)).isNew, false, 'it is a migration like any other then');
});

test('after an export a migration needs to be asked for, and a second export is refused', async () => {
  const root = newRoot();
  const data = createCase(root);
  await migrate(data);
  const { exportedAt } = await exportState(data);
  const before = contentsOf(data.folders);
  await assert.rejects(migrate(data), err => {
    assert.equal(err.code, 'PROTOCOL_ERROR');
    for (const part of [exportedAt, 'in the old folders now', 'does not take it back by itself'])
      assert.ok(err.message.includes(part), err.message);
    return true;
  });
  await assert.rejects(exportState(data), /was already exported/);
  assert.deepEqual(contentsOf(data.folders), before);
  assert.equal(hasDatabase(data.dataDir), false);
});

test('a failed migration after an export leaves the directory exported', async () => {
  const data = createCase(newRoot());
  await migrate(data);
  await exportState(data);
  const before = [readIntent(data.dataDir), contentsOf(data.folders)];
  const controller = new AbortController();
  const restore = interceptOperations({ after: ({ name }) => name === 'link' && controller.abort() });
  try {
    await assert.rejects(migrate(data, { isAfterExport: true, abortSignal: controller.signal }), { code: 'ABORTED' });
  } finally {
    restore();
  }
  assert.deepEqual([readIntent(data.dataDir), contentsOf(data.folders)], before);
  await assert.rejects(migrate(data), /does not take it back by itself/);
});

test('a server that is still connected can write nothing from the retirement on', async () => {
  const data = createCase(newRoot());
  const { dataDir } = data;
  await migrate(data);
  const { sessions } = rowsOf(dataDir);
  const server = await openDatabase(dataDir);
  const write = () => server.transact(prepare => prepare('DELETE FROM sessions').run());
  const refusals = [];
  const restore = interceptOperations({
    async before({ name, target }) {
      if (name === 'mkdir' && target.includes('.export-')) refusals.push(await write().then(String, err => err.failure));
    },
  });
  try {
    const { isDatabaseMoved } = await exportState(data).finally(restore);
    assert.deepEqual(new Set(refusals), new Set(['retired']));
    assert.equal((await readAll(data.folders)).records.length, 4);
    // Windows does not let an open database be moved.
    assert.equal(isDatabaseMoved, process.platform !== 'win32');
    if (process.platform === 'win32') {
      const before = contentsOf(data.folders);
      await assert.rejects(migrate(data, { isAfterExport: true }), { code: 'SESSION_BUSY', message: /MCP client.*or a database tool/ });
      assert.deepEqual(contentsOf(data.folders), before);
    }
  } finally {
    server.close();
  }
  assert.equal((await migrate(data, { isAfterExport: true })).isNew, true);
  assert.deepEqual(rowsOf(dataDir).sessions, sessions);
});

test('what 0.8 cannot read is exported as far as it can, and reported', async () => {
  const data = createCase(newRoot());
  const { dataDir, folders } = data;
  const damaged = { session: SESSIONS[1], task: `task_${'a'.repeat(32)}`, root: ROOT };
  const files = { session: folders.sessions, task: folders.delegations, root: path.join(folders.delegations, 'roots') };
  for (const [kind, handle] of Object.entries(damaged)) writeOld(path.join(files[kind], `${handle}.json`), 'null');
  await migrate(data);
  // The record and the result each fit into the database, and are too long for one file.
  const long = 'x'.repeat(5 * 1024 * 1024);
  change(
    dataDir,
    `UPDATE tasks SET record = json_set(record, '$.originalTask', ?), result = ? WHERE handle = ?`,
    long,
    JSON.stringify({ text: long, isError: true }),
    TASK,
  );
  const usage = { source: 'provider', inputTokens: 1, incomplete: true };
  await useState(dataDir, 'database');
  const { workspace } = await state().history.read(SESSIONS[0]);
  const writer = createHistoryWriter(SESSIONS[0], workspace, 'codex', 'turn-2');
  writer.accept({ type: 'turn_finished', status: 'completed', usage });
  await writer.flush();
  closeState();
  const rows = rowsOf(dataDir);

  const { findings, counts } = await exportState(data);
  assert.deepEqual(counts, { session: 2, task: 2, root: 1, history: 1 });
  const order = ({ handle }) => handle;
  assert.deepEqual(
    findings.toSorted((a, b) => order(a).localeCompare(order(b))),
    [
      ...Object.entries(damaged).map(([kind, handle]) => ({ kind, handle, reason: 'damaged' })),
      { kind: 'task', handle: TASK, reason: 'result-left-out' },
    ].toSorted((a, b) => order(a).localeCompare(order(b))),
  );
  assert.deepEqual(rowsOf(dataDir, retiredName(dataDir)), rows, 'the database keeps all of it');

  await useState(dataDir, 'files');
  assert.equal(state().sessions.has(damaged.session), true);
  assert.equal(tasks.readTaskState(damaged.task), 'unreadable');
  for (const [table, handle] of [
    ['sessions', damaged.session],
    ['tasks', damaged.task],
    ['roots', damaged.root],
  ]) {
    assert.throws(() => state()[table].read(handle), { name: 'DamagedRecordError' });
  }
  assert.equal(Math.round(state().tasks.writtenAt(damaged.task)), WRITTEN_AT * 1000);
  const task = tasks.readTask(TASK);
  assert.equal(task.originalTask, long);
  assert.equal(task.result.isError, true);
  assert.match(task.result.text, /too long.*left it out/);
  const { events } = await state().history.read(SESSIONS[0]);
  assert.deepEqual(events.at(-1).usage, { source: 'provider', inputTokens: 1 });
});

test('a history that is longer than 0.8 reads loses its first events, and the report says how many', async () => {
  const data = createCase(newRoot());
  await migrate(data);
  const insert = `INSERT INTO history_events SELECT history_id, seq + ?, turn_id, type, at, item_id, json_set(body, '$.text', ?) FROM history_events WHERE seq = 1`;
  for (let n = 1; n <= 11; n++) change(data.dataDir, insert, n + 1, 'y'.repeat(1024 * 1024));
  change(data.dataDir, 'UPDATE history_sessions SET next_sequence = 14');
  const { findings } = await exportState(data);
  assert.deepEqual(findings, [{ kind: 'history', handle: SESSIONS[0], reason: 'events-left-out', events: 4 }]);
  await useState(data.dataDir, 'files');
  const { events, nextSequence } = await state().history.read(SESSIONS[0]);
  assert.deepEqual([events[0].sequence, events.at(-1).sequence, nextSequence], [5, 13, 14]);
});

test('a message that a history has twice is no obstacle: 0.8 combines it, and the report says so', async () => {
  const data = createCase(newRoot());
  await migrate(data);
  const insert = `INSERT INTO history_events SELECT history_id, ?, turn_id, 'assistant_message', at, 'm', json_set(body, '$.text', ?) FROM history_events WHERE seq = 1`;
  change(data.dataDir, insert, 3, 'first');
  change(data.dataDir, insert, 4, 'second');
  change(data.dataDir, 'UPDATE history_sessions SET next_sequence = 5');
  const { findings } = await exportState(data);
  assert.deepEqual(findings, [{ kind: 'history', handle: SESSIONS[0], reason: 'events-combined', events: 1 }]);
  await useState(data.dataDir, 'files');
  assert.equal((await state().history.read(SESSIONS[0])).events.length, 4, 'until the next turn');
  await writeTurn(SESSIONS[0], 'turn-2', 'next');
  await useState(data.dataDir, 'files');
  const { events } = await state().history.read(SESSIONS[0]);
  assert.deepEqual(
    events.slice(2).map(({ text }) => text),
    ['second', 'next'],
  );
});

test('histories get no second file where 0.8 would remove some to make room, and are whole without it', async () => {
  const data = createCase(newRoot());
  await migrate(data);
  change(data.dataDir, 'UPDATE history_sessions SET bytes = ?', 60 * 1024 * 1024);
  await exportState(data);
  assert.deepEqual(fs.readdirSync(data.folders.history), [`${SESSIONS[0]}.jsonl`]);
  await useState(data.dataDir, 'files');
  assert.deepEqual(textsOf(await state().history.read(SESSIONS[0])), ['question']);
});

/** Two data directories that use one sessions folder; the first one moved it. */
async function createSharing(root, nested) {
  const sessionsDir = nested ? path.join(root, 'two', 'data', 'sessions') : path.join(root, 'shared');
  const sharing = ['one', 'two'].map(name => createCase(path.join(root, name), { sessionsDir }));
  for (const data of sharing) await migrate(data);
  return sharing;
}

test('sessions whose folder another data directory moved go to the own data directory', async () => {
  const [one, two] = await createSharing(newRoot(), false);
  const { sessions: shared } = one.folders;
  const fence = readFence(shared);
  const rows = rowsOf(one.dataDir);
  const report = await exportState(two);
  assert.equal(report.sharedSessionsDir, shared);
  assert.equal(report.folders.sessions, path.join(two.dataDir, 'sessions'));
  assert.deepEqual(fs.readdirSync(report.folders.sessions).sort(), SESSIONS.map(handle => `${handle}.json`).sort());
  assert.deepEqual(readFence(shared), fence);
  assert.equal((await migrate(one)).isNew, false);
  assert.deepEqual(rowsOf(one.dataDir), rows);
  // The one that moved the folder gets it back.
  assert.equal((await exportState(one)).sharedSessionsDir, undefined);
  assert.equal(isFolder(shared), true);
});

/** The second of two sharing directories after its export, with a session that 0.8 wrote then. */
async function createExportedSharing(root) {
  const [one, two] = await createSharing(root, false);
  const { folders } = await exportState(two);
  const added = `syn_sess_${'e'.repeat(24)}`;
  writeOld(path.join(folders.sessions, `${added}.json`), JSON.stringify(sessionRecord({ sessionHandle: added })));
  return { one, two, own: { ...two, folders }, added };
}
const handlesIn = dataDir => rowsOf(dataDir).sessions.map(({ handle }) => handle);

test('the migration after an export reads the sessions from where they were exported to', async () => {
  const { one, two, own, added } = await createExportedSharing(newRoot());
  const shared = one.folders.sessions;
  const intent = readIntent(two.dataDir);
  assert.deepEqual(intent.folders, own.folders);

  const lookAt = () => [readIntent(two.dataDir), contentsOf(own.folders), readFence(shared), namesIn(two.dataDir)];
  const before = lookAt();
  await assert.rejects(migrate(two, { isAfterExport: true }), err => {
    assert.equal(err.code, 'PROTOCOL_ERROR');
    for (const part of [`"${shared}"`, `"${own.folders.sessions}"`, 'coagent8_SESSIONS_DIR', 'Nothing was changed'])
      assert.ok(err.message.includes(part), err.message);
    return true;
  });
  assert.deepEqual(lookAt(), before);

  const controller = new AbortController();
  const restore = interceptOperations({ after: ({ name }) => name === 'commit' && controller.abort() });
  await assert.rejects(migrate(own, { isAfterExport: true, abortSignal: controller.signal }), { code: 'ABORTED' }).finally(restore);
  assert.deepEqual(lookAt(), before, 'the undo returns to the recorded state');

  assert.equal((await migrate(own, { isAfterExport: true })).entry.sharedSessions, undefined);
  assert.deepEqual(handlesIn(two.dataDir), [...SESSIONS, added]);
  assert.equal(readFence(own.folders.sessions).migration, readIntent(two.dataDir).id);
  assert.equal((await exportState(two)).sharedSessionsDir, undefined);
  assert.equal((await migrate(one)).isNew, false);
});

test('a folder that was deleted after an export is empty for the next migration', async () => {
  const data = createCase(newRoot());
  const { dataDir, folders } = data;
  const { id } = (await migrate(data)).entry;
  await exportState(data);
  const backup = `${folders.history}.backup-0.8-${id}`;
  const before = diskState(backup);
  fs.rmSync(folders.history, { recursive: true });
  const { entry } = await migrate(data, { isAfterExport: true });
  assert.deepEqual(entry.counts, { session: 2, task: 1, root: 1, history: 0 });
  assert.deepEqual(rowsOf(dataDir).history_events, []);
  assert.deepEqual(diskState(backup), before);
});

test('a migration after an export finds the shared sessions that another directory had moved when it stopped', async () => {
  const root = newRoot();
  const sessionsDir = path.join(root, 'shared', 'sessions');
  // Both before the export, because the folder then gets an old time.
  const [one, two] = ['one', 'two'].map(name => createCase(path.join(root, name), { sessionsDir }));
  const { id } = (await migrate(two)).entry;
  const { exportedAt } = await exportState(two);
  let isStopped = false;
  const restore = interceptOperations({
    before(operation) {
      isStopped ||= operation.name === 'link' && operation.target.endsWith(` > ${sessionsDir}`);
      if (isStopped) throw refusalOf(operation, 'ENOSPC');
    },
  });
  await assert.rejects(migrate(one), /not every old folder could be put back/).finally(restore);
  assert.equal(fs.existsSync(sessionsDir), false);
  const writtenAt = name => fs.statSync(`${sessionsDir}.backup-0.8-${name}`).mtimeMs;
  assert.ok(writtenAt(id) < Date.parse(exportedAt), 'the backup of the first migration is older than the export');
  assert.ok(writtenAt(readIntent(one.dataDir).id) > Date.parse(exportedAt), 'the exported folder is newer, also after its rename');

  assert.equal((await migrate(two, { isAfterExport: true })).entry.counts.session, 2);
  const { counts, sharedSessions } = (await migrate(one)).entry;
  assert.equal(counts.session, 2);
  assert.equal(sharedSessions.isBackupMissing, false);
});

test('a migration after an export that stops between a rename and its fence goes on with its own backup', async () => {
  const data = createCase(newRoot());
  const { dataDir, folders } = data;
  await migrate(data);
  await exportState(data);
  let isStopped = false;
  const restore = interceptOperations({
    before(operation) {
      isStopped ||= operation.name === 'link' && operation.target.endsWith(` > ${folders.history}`);
      if (isStopped) throw refusalOf(operation, 'ENOSPC');
    },
  });
  await assert.rejects(migrate(data, { isAfterExport: true }), /not every old folder could be put back/).finally(restore);
  const { id, state: step, previous } = readIntent(dataDir);
  assert.deepEqual([step, previous.state], ['intent', 'exported']);
  assert.equal(fs.existsSync(folders.history), false);
  assert.equal(isFolder(`${folders.history}.backup-0.8-${id}`), true);

  const { entry } = await migrate(data);
  assert.equal(entry.id, id);
  assert.deepEqual(entry.counts, { session: 2, task: 1, root: 1, history: 1 });
});

test('exported sessions that the user moved are read from the given folder', async () => {
  const { two, own, added } = await createExportedSharing(newRoot());
  const sessions = path.join(path.dirname(two.dataDir), 'mine');
  fs.renameSync(own.folders.sessions, sessions);
  await migrate({ ...two, folders: { ...two.folders, sessions } }, { isAfterExport: true });
  assert.deepEqual(handlesIn(two.dataDir), [...SESSIONS, added]);
  assert.equal(readFence(sessions).migration, readIntent(two.dataDir).id);
});

test('a data directory that was moved after its export is migrated where it is', async () => {
  const { two, own, added } = await createExportedSharing(newRoot());
  const dataDir = path.join(path.dirname(two.dataDir), 'moved');
  fs.renameSync(two.dataDir, dataDir);
  await assert.rejects(exportState({ dataDir }), /was already exported/);
  const folders = foldersOf(dataDir);
  await assert.rejects(migrate({ dataDir, folders: { ...folders, sessions: two.folders.sessions } }, { isAfterExport: true }), err =>
    err.message.includes(`"${folders.sessions}"`),
  );
  await migrate({ dataDir, folders }, { isAfterExport: true });
  assert.deepEqual(handlesIn(dataDir), [...SESSIONS, added]);
  assert.equal(readFence(folders.sessions).migration, readIntent(dataDir).id);
  assert.equal(fs.existsSync(own.folders.sessions), false);
});

test('without a place for the sessions nothing is retired', async () => {
  const [, two] = await createSharing(newRoot(), true);
  const rows = rowsOf(two.dataDir);
  await assert.rejects(exportState(two), /Export that data directory first/);
  assert.equal(isInUse(two.dataDir), true);
  assert.deepEqual(rowsOf(two.dataDir), rows);
});

test('only the finished migration of this directory with its database can be exported', async t => {
  const empty = path.join(newRoot(), 'data');
  fs.mkdirSync(empty);
  await assert.rejects(exportState({ dataDir: empty }), /no finished migration/);

  const open = createCase(newRoot());
  await assert.rejects((await startWorker(t, WORKER)).call('migrate', { ...open, killAfter: 20 }), /the worker ended/);
  const before = diskState(open.dataDir).filter(([name]) => !name.endsWith('.lock'));
  await assert.rejects(exportState(open), /Complete the migration first/);
  assert.deepEqual(
    diskState(open.dataDir)
      .filter(([name]) => !name.endsWith('.lock'))
      .map(([name]) => name),
    before.map(([name]) => name),
  );

  const [mine, other] = [createCase(newRoot()), createCase(newRoot())];
  for (const data of [mine, other]) await migrate(data);
  const file = path.join(mine.dataDir, DATABASE_FILE);
  fs.rmSync(file);
  await assert.rejects(exportState(mine), /is gone, so there is nothing to export/);
  fs.copyFileSync(path.join(other.dataDir, DATABASE_FILE), file);
  await assert.rejects(exportState(mine), new RegExp(`belongs to the migration ${readIntent(other.dataDir).id}`));
  assert.equal(isInUse(mine.dataDir), true);
  assert.equal(fs.statSync(mine.folders.sessions).isFile(), true);
});

test('a cancellation takes the export back, and is too late once a folder is in its place', async () => {
  const root = newRoot();
  const data = createCase(root);
  await migrate(data);
  const rows = rowsOf(data.dataDir);
  const cancelAfter = async (isMoment, run) => {
    const controller = new AbortController();
    const restore = interceptOperations({ after: operation => isMoment(operation) && controller.abort() });
    await run(controller.signal).finally(restore);
    assert.equal(controller.signal.aborted, true, 'the moment came');
  };
  for (const isMoment of [({ name }) => name === 'commit', ({ name, target }) => name === 'sync' && target.includes('history.export-')]) {
    await cancelAfter(isMoment, abortSignal => assert.rejects(exportState(data, { abortSignal }), { code: 'ABORTED' }));
    assert.equal(isInUse(data.dataDir), true);
    assert.deepEqual(rowsOf(data.dataDir), rows);
    assert.deepEqual(temporaryIn(root), []);
    assert.equal((await migrate(data)).isNew, false);
  }
  await cancelAfter(
    ({ name, target }) => name === 'unlink' && target === data.folders.delegations,
    abortSignal => exportState(data, { abortSignal }),
  );
  assert.equal(readIntent(data.dataDir).state, 'exported');
});

test('an export that was interrupted has to be repeated, whatever a migration is asked for', async t => {
  const data = createCase(newRoot());
  await migrate(data);
  await assert.rejects((await startWorker(t, WORKER)).call('migrate', { ...data, isExport: true, killAfter: 20 }), /the worker ended/);
  assert.equal(isInUse(data.dataDir), false);
  for (const isAfterExport of [false, true]) await assert.rejects(migrate(data, { isAfterExport }), /did not finish. Repeat the export/);
  const file = path.join(data.dataDir, 'migration.json');
  const text = fs.readFileSync(file, 'utf8');
  // An unfinished migration cannot be exported, so there the advice to repeat it would be wrong.
  fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(text), state: 'intent' }));
  await assert.rejects(migrate(data), /did not finish\. Neither version can use this data now, .*keep that file/);
  fs.writeFileSync(file, text);
  await exportState(data);
  assert.equal((await migrate(data, { isAfterExport: true })).isNew, true);
});

test('an interrupted export goes on without migration.json, from what the database says', async t => {
  const [, sharing] = await createSharing(newRoot(), false);
  const single = createCase(newRoot());
  await migrate(single);
  for (const data of [single, sharing]) {
    const { dataDir } = data;
    const { id, report: told } = readIntent(dataDir);
    const rows = rowsOf(dataDir);
    for (const killAfter of [5, 20]) {
      const worker = await startWorker(t, WORKER);
      await assert.rejects(worker.call('migrate', { ...data, isExport: true, killAfter }), /the worker ended/);
      fs.rmSync(path.join(dataDir, 'migration.json'), { force: true });
      assert.equal(isInUse(dataDir), false);
      await assert.rejects(migrate(data), /did not finish\. Repeat the export/);
    }
    const report = await exportState(data);
    assert.deepEqual(report.counts, { session: 2, task: 1, root: 1, history: 1 });
    assert.equal(report.folders.sessions, path.join(dataDir, 'sessions'));
    assert.deepEqual([readIntent(dataDir).id, readIntent(dataDir).state], [id, 'exported']);
    assert.deepEqual(readIntent(dataDir).report, told, 'the report of the migration stays');
    assert.deepEqual(rowsOf(dataDir, retiredName(dataDir)), rows);
    assert.equal((await migrate({ ...data, folders: report.folders }, { isAfterExport: true })).entry.counts.session, 2);
  }
});

test('without migration.json, a database that another migration has exported is refused', async t => {
  const data = createCase(newRoot());
  await migrate(data);
  await assert.rejects((await startWorker(t, WORKER)).call('migrate', { ...data, isExport: true, killAfter: 5 }), /the worker ended/);
  fs.rmSync(path.join(data.dataDir, 'migration.json'));
  change(data.dataDir, `UPDATE meta SET value = json_set(value, '$.id', 'other') WHERE key = 'export'`);
  await assert.rejects(exportState(data), /There is no finished migration/);
});

test('an interrupted export whose data directory was moved creates nothing at the old place', async t => {
  const { dataDir, folders } = createCase(newRoot());
  await migrate({ dataDir, folders });
  await assert.rejects(
    (await startWorker(t, WORKER)).call('migrate', { dataDir, folders, isExport: true, killAfter: 5 }),
    /the worker ended/,
  );
  const moved = `${dataDir}-moved`;
  fs.renameSync(dataDir, moved);
  await assert.rejects(exportState({ dataDir: moved }), { code: 'PROTOCOL_ERROR', message: /Move the directory back there/ });
  assert.equal(fs.existsSync(dataDir), false);
  fs.renameSync(moved, dataDir);
  assert.equal((await exportState({ dataDir })).counts.session, 2);
});

test('an export in a data directory that was moved is taken back in a copy of it, which has the sessions with it', async () => {
  const { dataDir, folders } = createCase(newRoot());
  await migrate({ dataDir, folders });
  const [moved, copy] = ['moved', 'copy'].map(name => `${dataDir}-${name}`);
  fs.renameSync(dataDir, moved);
  await exportState({ dataDir: moved });
  fs.cpSync(moved, copy, { recursive: true, preserveTimestamps: true });
  const { entry } = await migrate({ dataDir: copy, folders: foldersOf(copy) }, { isAfterExport: true, bounds: { quietMs: 0 } });
  assert.equal(entry.counts.session, 2);
});

test('an exported file that comes back different is not blamed on the disk when its time does not tell so', async t => {
  const { open } = fsp;
  const altered = {
    'another time': file => {
      const utimes = file.utimes.bind(file);
      file.utimes = (...times) => utimes(...times.map(time => time + 1.5));
    },
    'another content at the same whole second': file => {
      const writeFile = file.writeFile.bind(file);
      file.writeFile = (text, ...rest) => writeFile(String(text).replace('"backend":"', '"backend":"x'), ...rest);
    },
  };
  for (const [what, alter] of Object.entries(altered)) {
    const data = createCase(newRoot());
    await migrate(data);
    t.mock.method(fsp, 'open', async (target, ...args) => {
      const file = await open(target, ...args);
      if (String(target).includes(TASK)) alter(file);
      return file;
    });
    await assert.rejects(exportState(data), err => {
      assert.ok(err.message.includes(`The task ${TASK} came back`), `${what}: ${err.message}`);
      assert.doesNotMatch(err.message, /likely cause/, what);
      return true;
    });
    t.mock.restoreAll();
    assert.equal(isInUse(data.dataDir), true);
  }
});

test('a database in use without migration.json is not exported', async () => {
  const data = createCase(newRoot());
  await migrate(data);
  fs.rmSync(path.join(data.dataDir, 'migration.json'));
  await assert.rejects(exportState(data), /no finished migration/);
  assert.equal(isInUse(data.dataDir), true);
});

test('an own sessions folder is not mixed with exported sessions whose shared folder another directory moved', async () => {
  const [, two] = await createSharing(newRoot(), false);
  const own = path.join(two.dataDir, 'sessions');
  writeOld(path.join(own, 'old.json'), '{}');
  const before = [diskState(own), rowsOf(two.dataDir), readIntent(two.dataDir)];
  await assert.rejects(exportState(two), err => {
    assert.equal(err.code, 'PROTOCOL_ERROR');
    for (const part of [`"${own}"`, 'Nothing was changed', 'Move this folder away']) assert.ok(err.message.includes(part), err.message);
    return true;
  });
  assert.equal(isInUse(two.dataDir), true);
  assert.deepEqual([diskState(own), rowsOf(two.dataDir), readIntent(two.dataDir)], before);
  fs.renameSync(own, path.join(two.dataDir, 'mine'));
  assert.equal((await exportState(two)).folders.sessions, own);
});

test('an export into the own sessions folder waits for a directory that moves that folder', async () => {
  const [, two] = await createSharing(newRoot(), false);
  const own = path.join(two.dataDir, 'sessions');
  let isRefused;
  const refused = withProcessLock(`${own}.migration.lock`, async () => {
    isRefused = await exportState(two, { bounds: { lockMs: 100 } }).catch(err => err);
  });
  await refused;
  assert.deepEqual([isRefused.code, isRefused.message.includes(own)], ['SESSION_BUSY', true]);
  assert.equal(isInUse(two.dataDir), true);
  assert.equal((await exportState(two)).folders.sessions, own);
});

test('with a link in place of the tasks, sessions of a shared folder still go to the own data directory', async () => {
  const root = newRoot();
  const sessionsDir = path.join(root, 'shared');
  const [one, two] = ['one', 'two'].map(name => createLinkedCase(path.join(root, name), { sessionsDir }));
  await migrate(one);
  await migrate(two);
  const { folders } = await exportState(two);
  assert.equal(folders.sessions, path.join(two.dataDir, 'sessions'));
  assert.equal(folders.delegations, two.folders.delegations);
  assert.equal(readFence(sessionsDir).migration, readIntent(one.dataDir).id);
});

test('an export on a disk that keeps whole seconds names the file times as the likely cause', async t => {
  for (const [table, handle] of [
    ['tasks', TASK],
    ['history_sessions', SESSIONS[0]],
  ]) {
    const data = createCase(newRoot());
    await migrate(data);
    change(data.dataDir, `UPDATE ${table} SET updated_at = updated_at + 123 WHERE handle = ?`, handle);
    const { open } = fsp;
    t.mock.method(fsp, 'open', async (...args) => {
      const file = await open(...args);
      const utimes = file.utimes.bind(file);
      file.utimes = (...times) => utimes(...times.map(Math.floor));
      return file;
    });
    await assert.rejects(exportState(data), err => {
      assert.ok(err.message.includes(handle), err.message);
      assert.match(err.message, /likely cause .*file times only in whole seconds/);
      return true;
    });
    t.mock.restoreAll();
    assert.equal(isInUse(data.dataDir), true);
    await exportState(data);
  }
});
