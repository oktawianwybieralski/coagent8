/** A fence that was deleted after the migration, and the folder that an old server then created again (#473). */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

const { interceptOperations, refusalOf } = require('../../helpers/disk-operations.cjs');
const { sessionRecord, taskRecord } = require('../../helpers/records.cjs');
const { startWorker } = require('../../helpers/worker.cjs');
const {
  TASK,
  ageFolders,
  contentsOf,
  createCase,
  createLinkedCase,
  exportState,
  forEachOperation,
  migrate,
  namesIn,
  readFence,
  readIntent,
  rowsOf,
  writeOld,
} = require('../../helpers/migration-case.cjs');

const WORKER = path.join(__dirname, '../../fixtures/migration/migrate-worker.cjs');
// The real path, which the migration records: on macOS the temporary folder is behind a link.
const tempDir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'coagent8-deleted-fence-')));
test.after(() => fs.rmSync(tempDir, { recursive: true, force: true, maxRetries: 5 }));

const NEW = `syn_sess_${'e'.repeat(24)}`;
const at = new Date(0).toISOString();
const session = more => JSON.stringify(sessionRecord({ sessionHandle: NEW, createdAt: at, lastUsedAt: at, ...more }));

/** A migrated case in which 0.8 has created the sessions and the delegations again. */
async function createRecreated(name, create = createCase) {
  const data = create(path.join(tempDir, name));
  await migrate(data);
  // An old time, so that the test sees when it is set again.
  const file = path.join(data.dataDir, 'migration.json');
  fs.writeFileSync(file, JSON.stringify({ ...readIntent(data.dataDir), finishedAt: '2020-01-01T00:00:00.000Z' }));
  const { sessions, delegations } = data.folders;
  for (const folder of [sessions, delegations]) fs.rmSync(folder);
  writeOld(path.join(sessions, `${NEW}.json`), session());
  writeOld(path.join(delegations, `${TASK}.json`), '{"newer":true}', 1_700_000_100);
  ageFolders({ sessions, delegations });
  return data;
}

function assertMerged({ dataDir, folders }, rows, message) {
  const { id, state, finishedAt, report } = readIntent(dataDir);
  assert.equal(state, 'done', message);
  assert.ok(Date.now() - Date.parse(finishedAt) < 300_000, message);
  assert.deepEqual(
    report.findings.named.map(({ folder, file, reason }) => [folder, file, reason]).sort(),
    [
      ['delegations', path.basename(folders.delegations), 'merged-folder'],
      ['sessions', path.basename(folders.sessions), 'merged-folder'],
    ],
    message,
  );
  assert.equal(report.findings.byReason['merged-folder'], 2, message);
  for (const folder of Object.values(folders)) assert.equal(readFence(folder).migration, id, message);
  const backup = name => `${folders[name]}.backup-0.8-${id}`;
  assert.equal(fs.readFileSync(path.join(backup('sessions'), `${NEW}.json`), 'utf8'), session(), message);
  assert.equal(fs.readFileSync(path.join(backup('delegations'), `${TASK}.json`), 'utf8'), '{"newer":true}', message);
  const older = fs.readdirSync(path.dirname(folders.delegations)).filter(name => name.includes('.older-0.8-'));
  assert.equal(older.length, 1, message);
  assert.deepEqual(rowsOf(dataDir), rows, `${message}: nothing is imported again`);
}

for (const [name, create] of [
  ['in the data directory', createCase],
  ['behind a link', createLinkedCase],
]) {
  test(`a folder ${name} that was created again is merged into the backup, reported by name, and the days of the backup begin again`, async () => {
    const data = await createRecreated(`merged ${name}`, create);
    const rows = rowsOf(data.dataDir);
    assert.equal((await migrate(data)).isNew, false);
    assertMerged(data, rows);
    const intent = readIntent(data.dataDir);
    await migrate(data);
    assert.deepEqual(readIntent(data.dataDir), intent, 'a further call has nothing to do');

    // Once more, one of them: it is still there once.
    fs.rmSync(data.folders.sessions);
    writeOld(path.join(data.folders.sessions, `${NEW}.json`), session());
    await migrate(data, { bounds: { quietMs: 0 } });
    assert.equal(readIntent(data.dataDir).report.findings.byReason['merged-folder'], 2);
  });
}

test('while work of 0.8 runs in it, the folder stays, and the error names the work', async () => {
  const data = await createRecreated('busy');
  writeOld(path.join(data.folders.sessions, `${NEW}.json`), session({ activePid: process.ppid }));
  const before = [contentsOf(data.folders), readIntent(data.dataDir)];
  await assert.rejects(migrate(data, { bounds: { workMs: 100 } }), err => {
    assert.equal(err.code, 'SESSION_BUSY');
    for (const part of [NEW, `process ${process.ppid}`, 'cannot move its data yet']) assert.ok(err.message.includes(part), err.message);
    return true;
  });
  assert.deepEqual([contentsOf(data.folders), readIntent(data.dataDir)], before);
});

/** Takes the folders that 0.8 made away; the result puts them back. */
function takeAway(folders, names) {
  for (const name of names) fs.renameSync(folders[name], `${folders[name]}-later`);
  return () => names.forEach(name => fs.renameSync(`${folders[name]}-later`, folders[name]));
}

/** Runs `act` right before the first fence is published at the sessions folder. */
function beforeFence({ sessions }, act) {
  let isDone = false;
  return interceptOperations({
    before({ name, target }) {
      if (isDone || name !== 'link' || !target.endsWith(` > ${sessions}`)) return;
      isDone = true;
      act();
    },
  });
}

test('a folder that 0.8 creates during the wait for running work is reported too', async t => {
  const data = await createRecreated('during the wait');
  const rows = rowsOf(data.dataDir);
  const putBack = takeAway(data.folders, ['delegations']);
  const { readdir } = fsp;
  let isWaiting = false;
  // The first look for running work is the first to list the folder.
  t.mock.method(fsp, 'readdir', (folder, ...rest) => {
    if (folder === data.folders.sessions && !isWaiting) {
      isWaiting = true;
      putBack();
    }
    return readdir(folder, ...rest);
  });
  await migrate(data);
  assert.equal(isWaiting, true);
  assertMerged(data, rows);
});

test('folders that 0.8 creates after the first look are reported too', async () => {
  const data = await createRecreated('after the look');
  const rows = rowsOf(data.dataDir);
  const restore = beforeFence(data.folders, takeAway(data.folders, ['sessions', 'delegations']));
  await migrate(data).finally(restore);
  assertMerged(data, rows);
});

test('a folder that 0.8 creates after the first look stays while work runs in it', async () => {
  const data = await createRecreated('busy after the look');
  writeOld(path.join(data.folders.sessions, `${NEW}.json`), session({ activePid: process.ppid }));
  const before = [contentsOf(data.folders), readIntent(data.dataDir)];
  const restore = beforeFence(data.folders, takeAway(data.folders, ['sessions', 'delegations']));
  await assert.rejects(migrate(data).finally(restore), { code: 'SESSION_BUSY' });
  assert.deepEqual([contentsOf(data.folders), readIntent(data.dataDir)], before);
});

test('a merged folder is the first of the 50 findings that are named', async () => {
  const data = createCase(path.join(tempDir, 'many'));
  const { sessions } = data.folders;
  for (let n = 0; n < 60; n++) writeOld(path.join(sessions, `${n}.txt`), '');
  ageFolders(data.folders);
  await migrate(data);
  fs.rmSync(sessions);
  writeOld(path.join(sessions, `${NEW}.json`), session());
  ageFolders({ sessions });
  await migrate(data);
  const { byReason, named } = readIntent(data.dataDir).report.findings;
  assert.deepEqual(byReason, { 'unknown-name': 60, 'merged-folder': 1 });
  assert.deepEqual([named.length, named[0].reason], [50, 'merged-folder']);
});

test('a sessions folder elsewhere gets its fence back while its backup is there, and is left alone after that', async () => {
  const root = path.join(tempDir, 'elsewhere');
  const data = createCase(root, { sessionsDir: path.join(root, 'shared', 'sessions') });
  const { sessions, history } = data.folders;
  await migrate(data);
  const { backup } = readFence(sessions);
  fs.rmSync(sessions);
  await migrate(data);
  assert.equal(readFence(sessions).backup, backup);

  // Another data directory can use the folder now. The missing fence of the histories gives the call something to do.
  fs.rmSync(backup, { recursive: true });
  for (const folder of [sessions, history]) fs.rmSync(folder);
  writeOld(path.join(sessions, `${NEW}.json`), session());
  ageFolders({ sessions });
  const before = contentsOf({ sessions });
  await migrate(data);
  assert.equal(readFence(history).migration, readIntent(data.dataDir).id);
  assert.deepEqual(contentsOf({ sessions }), before);
  assert.equal(readIntent(data.dataDir).report.findings.byReason['merged-folder'], undefined);
});

test('without migration.json the folder is reported too', async () => {
  const data = await createRecreated('no intent');
  const rows = rowsOf(data.dataDir);
  fs.rmSync(path.join(data.dataDir, 'migration.json'));
  await migrate(data);
  assertMerged(data, rows);
});

for (const isLost of [false, true]) {
  const what = isLost ? ' and migration.json was lost' : '';
  const prepare = async name => {
    const data = await createRecreated(name);
    if (isLost) fs.rmSync(path.join(data.dataDir, 'migration.json'));
    return data;
  };

  test(`a process that is killed during the merge${what} loses no file and no report`, async t => {
    const whole = await prepare(`whole ${isLost}`);
    const { operations, error } = await (await startWorker(t, WORKER)).call('migrate', whole);
    assert.equal(error, undefined);
    t.diagnostic(`${operations.length} operations`);
    assert.ok(operations.length > 15, 'the operations are seen');
    await forEachOperation(operations.length, async n => {
      const data = await prepare(`kill ${isLost} ${n}`);
      const rows = rowsOf(data.dataDir);
      await assert.rejects((await startWorker(t, WORKER)).call('migrate', { ...data, killAfter: n }), /the worker ended/);
      await migrate(data);
      assertMerged(data, rows, `killed after ${n}`);
    });
  });

  test(`a merge${what} in which the system refuses an operation is completed by the next call`, async t => {
    let count = 0;
    let failures = 0;
    for (let n = 0; n <= count; n++) {
      const data = await prepare(`refused ${isLost} ${n}`);
      const rows = rowsOf(data.dataDir);
      let first;
      const restore = interceptOperations({
        before(operation) {
          if (n === 0) count = operation.n;
          if (operation.n === n) first = operation;
          if (first?.name === operation.name && first.target === operation.target) throw refusalOf(operation, 'EPERM');
        },
      });
      const error = await migrate(data, { bounds: { refusedMs: 60 } }).catch(err => err);
      restore();
      if (error instanceof Error) failures++;
      await migrate(data);
      assertMerged(data, rows, `${n} ${first?.name} ${first?.target}`);
    }
    t.diagnostic(`${count} operations, ${failures} failures`);
    assert.ok(failures > 5);
  });
}

/** What 0.8 writes for a new record into each folder. */
const NEW_FILES = {
  sessions: [`${NEW}.json`, session()],
  delegations: [`task_${'e'.repeat(32)}.json`, JSON.stringify(taskRecord({ taskHandle: `task_${'e'.repeat(32)}`, startedAt: at }))],
  history: [
    `${NEW}.jsonl`,
    `${JSON.stringify({ _type: 'header', schemaVersion: 1, sessionHandle: NEW, workspace: '/', nextSequence: 1 })}\n`,
  ],
};

/** Deletes the fence of a folder and creates the folder as 0.8 does. */
function recreate(folder, [file, text]) {
  fs.rmSync(folder);
  writeOld(path.join(folder, file), text);
  ageFolders({ folder });
}

for (const [name, written] of Object.entries(NEW_FILES)) {
  test(`an export is refused while ${name} is a folder of 0.8 again, and succeeds after the next migration`, async () => {
    const data = createCase(path.join(tempDir, `export ${name}`));
    const { dataDir, folders } = data;
    await migrate(data);
    const rows = rowsOf(dataDir);
    const { id } = readIntent(dataDir);
    recreate(folders[name], written);
    const backups = Object.fromEntries(Object.entries(folders).map(([key, folder]) => [key, `${folder}.backup-0.8-${id}`]));
    const state = () => [namesIn(dataDir), readIntent(dataDir), contentsOf(folders), contentsOf(backups), rowsOf(dataDir)];
    const before = state();
    await assert.rejects(exportState(data), err => {
      assert.equal(err.code, 'PROTOCOL_ERROR');
      for (const [key, folder] of Object.entries(folders)) assert.equal(err.message.includes(`"${folder}"`), key === name, err.message);
      assert.match(err.message, /Nothing was changed\. Start the new version of CoAgent8.*Then repeat the export/);
      return true;
    });
    assert.deepEqual(state(), before);

    assert.equal((await migrate(data)).isNew, false, 'the database is in use');
    assert.deepEqual(
      readIntent(dataDir).report.findings.named.map(({ folder, file, reason }) => [folder, file, reason]),
      [[name, name, 'merged-folder']],
    );
    const { counts } = await exportState(data);
    const stored = { session: rows.sessions, task: rows.tasks, root: rows.roots, history: rows.history_sessions };
    assert.deepEqual(counts, Object.fromEntries(Object.entries(stored).map(([kind, { length }]) => [kind, length])));
    assert.equal(fs.existsSync(path.join(folders[name], written[0])), false, 'only what the database has is exported');
    assert.equal(fs.readdirSync(folders.sessions).length, rows.sessions.length);
    assert.equal(fs.readFileSync(path.join(backups[name], written[0]), 'utf8'), written[1]);
  });
}

test('an interrupted export goes on although 0.8 has created a folder again, and keeps its files', async t => {
  const data = createCase(path.join(tempDir, 'interrupted export'));
  await migrate(data);
  await assert.rejects((await startWorker(t, WORKER)).call('migrate', { ...data, isExport: true, killAfter: 5 }), /the worker ended/);
  await assert.rejects(migrate(data), /did not finish\. Repeat the export/);
  recreate(data.folders.sessions, NEW_FILES.sessions);
  await exportState(data);
  assert.equal(readIntent(data.dataDir).state, 'exported');
  assert.equal(fs.readFileSync(path.join(data.folders.sessions, `${NEW}.json`), 'utf8'), session());
});
