/** What the preview says in each state of a data directory, and that it changes nothing (#473). */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

const { previewMigration } = require('../../../src/sessions/migration/preview.ts');
const { interceptOperations } = require('../../helpers/disk-operations.cjs');
const { diskState, foldersOf } = require('../../helpers/legacy-folders.cjs');
const { unpackDataSet } = require('../../helpers/migration-data.cjs');
const { sessionRecord } = require('../../helpers/records.cjs');
const { startWorker } = require('../../helpers/worker.cjs');
const { DATABASE_FILE, openDatabase } = require('../../../src/storage/database.ts');
const {
  SESSIONS,
  createCase,
  exportState,
  isFolder,
  linkFolder,
  migrate,
  readFence,
  readIntent,
  writeOld,
} = require('../../helpers/migration-case.cjs');

const WORKER = path.join(__dirname, '../../fixtures/migration/migrate-worker.cjs');
const tempDir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'coagent8-preview-')));
test.after(() => fs.rmSync(tempDir, { recursive: true, force: true, maxRetries: 5 }));

let roots = 0;
const newRoot = () => fs.mkdtempSync(path.join(tempDir, `case-${++roots}-`));

/** The preview; it must change nothing below the root. */
async function preview(root, { dataDir, folders }) {
  const before = diskState(root);
  const operations = [];
  const restore = interceptOperations({ before: ({ name, target }) => void operations.push(`${name} ${target}`) });
  try {
    return await previewMigration(dataDir, folders.sessions);
  } finally {
    restore();
    assert.deepEqual(operations, []);
    assert.deepEqual(diskState(root), before);
  }
}

test('a directory without old data would get an empty database, and is not created', async () => {
  const root = newRoot();
  const dataDir = path.join(root, 'new', 'data');
  assert.deepEqual(await preview(root, { dataDir, folders: foldersOf(dataDir) }), { next: 'create' });
  assert.equal(fs.existsSync(dataDir), false);
});

for (const version of ['0.8.3', '0.8.4']) {
  test(`the preview of ${version} counts what the migration then takes over`, async () => {
    const root = newRoot();
    const dataDir = path.join(root, 'data');
    unpackDataSet(version, dataDir, root);
    const data = { dataDir, folders: foldersOf(dataDir) };
    writeOld(path.join(data.folders.sessions, `syn_sess_${'e'.repeat(24)}.json`), 'damaged');
    writeOld(path.join(data.folders.history, 'notes.txt'), 'mine');
    const { next, counts, findings, bytes, folders, work, sharedSessions } = await preview(root, data);
    assert.deepEqual([next, work, sharedSessions, folders], ['migrate', undefined, undefined, data.folders]);
    assert.deepEqual(
      findings.others.map(({ file, reason }) => [file, reason]).filter(([, reason]) => ['damaged', 'unknown-name'].includes(reason)),
      [
        [`syn_sess_${'e'.repeat(24)}.json`, 'damaged'],
        ['notes.txt', 'unknown-name'],
      ],
    );
    assert.ok(bytes > 1000);
    const { entry } = await migrate(data, { bounds: { quietMs: 0 } });
    assert.deepEqual({ counts, findings }, { counts: entry.counts, findings: entry.findings });
  });
}

test('running work is named, and is no reason to refuse', async () => {
  const root = newRoot();
  const data = createCase(root);
  const text = JSON.stringify(sessionRecord({ sessionHandle: SESSIONS[0], activePid: process.ppid }));
  writeOld(path.join(data.folders.sessions, `${SESSIONS[0]}.json`), text);
  const { next, work } = await preview(root, data);
  assert.equal(next, 'migrate');
  assert.ok(work.includes(SESSIONS[0]) && work.includes(`process ${process.ppid}`), work);
});

test('a finished migration has nothing to do; one that lost a fence gets it back', async () => {
  const root = newRoot();
  const data = createCase(root);
  const { entry } = await migrate(data);
  assert.deepEqual(await preview(root, data), { next: 'nothing', entry });
  fs.rmSync(data.folders.history);
  assert.deepEqual(await preview(root, data), { next: 'continue', id: entry.id, merged: [] });
  writeOld(path.join(data.folders.history, 'x.jsonl'), '');
  assert.deepEqual(await preview(root, data), { next: 'continue', id: entry.id, merged: ['history'] });
});

test('an interrupted migration would go on, wherever it stopped', async t => {
  const worker = await startWorker(t, WORKER);
  const { operations } = await worker.call('migrate', createCase(newRoot()));
  for (const { n } of operations.filter(({ name }) => name === 'link')) {
    const root = newRoot();
    const data = createCase(root);
    await assert.rejects((await startWorker(t, WORKER)).call('migrate', { ...data, killAfter: n }), /the worker ended/);
    assert.deepEqual(await preview(root, data), { next: 'continue', id: readIntent(data.dataDir).id, merged: [] });
  }
});

test('running work is named too when an interrupted migration would go on or a folder would be merged', async t => {
  const { operations } = await (await startWorker(t, WORKER)).call('migrate', createCase(newRoot()));
  const killAfter = operations.find(({ name }) => name === 'link').n;
  const text = JSON.stringify(sessionRecord({ sessionHandle: SESSIONS[0], activePid: process.ppid }));
  const previewWith = async (root, data, folder) => {
    writeOld(path.join(folder, `${SESSIONS[0]}.json`), text);
    const { next, merged, work } = await preview(root, data);
    assert.equal(next, 'continue');
    assert.ok(work?.includes(SESSIONS[0]) && work.includes(`process ${process.ppid}`), work);
    return merged;
  };

  const interruptedIn = newRoot();
  const interrupted = createCase(interruptedIn);
  await assert.rejects((await startWorker(t, WORKER)).call('migrate', { ...interrupted, killAfter }), /the worker ended/);
  assert.deepEqual(await previewWith(interruptedIn, interrupted, readFence(interrupted.folders.sessions).backup), []);

  const finishedIn = newRoot();
  const finished = createCase(finishedIn);
  await migrate(finished);
  fs.rmSync(finished.folders.sessions);
  assert.deepEqual(await previewWith(finishedIn, finished, finished.folders.sessions), ['sessions']);
});

test('exported data stays exported, and an unfinished export is a refusal', async t => {
  const root = newRoot();
  const data = createCase(root);
  await migrate(data);
  await assert.rejects((await startWorker(t, WORKER)).call('migrate', { ...data, isExport: true, killAfter: 20 }), /the worker ended/);
  const { next, error } = await previewMigration(data.dataDir, data.folders.sessions);
  assert.deepEqual([next, error.code], ['refused', 'PROTOCOL_ERROR']);
  assert.match(error.message, /did not finish\. Repeat the export/);
  const { exportedAt } = await exportState(data);
  assert.deepEqual(await preview(root, data), { next: 'exported', exportedAt });
});

test('after an export the preview gives the refusal of the migration that takes the data back', async () => {
  const refusedAsApplied = async (root, data, message) => {
    const { next, error } = await preview(root, data);
    assert.equal(next, 'refused');
    assert.match(error.message, message);
    await assert.rejects(migrate(data, { isAfterExport: true }), { code: error.code, message: error.message });
  };
  const root = newRoot();
  const data = createCase(root);
  await migrate(data);
  await exportState(data);
  const sessions = path.join(root, 'another');
  await refusedAsApplied(root, { ...data, folders: { ...data.folders, sessions } }, /sessions would be left out/);
  fs.rmSync(data.folders.history, { recursive: true });
  fs.writeFileSync(data.folders.history, 'mine');
  await refusedAsApplied(root, data, /There is a file at/);
});

test('what the migration refuses is given as its error', async () => {
  const root = newRoot();
  const refusedWith = async (data, message) => {
    const { next, error } = await preview(root, data);
    assert.equal(next, 'refused');
    assert.match(error.message, message);
    await assert.rejects(migrate(data), { message: error.message });
  };
  const data = createCase(path.join(root, 'one'));
  await refusedWith({ ...data, folders: { ...data.folders, sessions: data.dataDir } }, /holds only sessions/);
  const foreign = createCase(path.join(root, 'two'));
  fs.rmSync(foreign.folders.history, { recursive: true });
  fs.writeFileSync(foreign.folders.history, 'mine');
  await refusedWith(foreign, /There is a file at/);
  await migrate(data);
  fs.rmSync(path.join(data.dataDir, DATABASE_FILE));
  await refusedWith(data, /coagent8\.db is gone/);
  const other = createCase(path.join(root, 'three'));
  (await openDatabase(other.dataDir)).close();
  await refusedWith(other, /does not say which migration filled it/);
});

test('a file that is gone when it is to be read is left out, and a cancellation while files are read ends the preview', async t => {
  const { dataDir, folders } = createCase(newRoot());
  const { readdir } = fsp;
  const whenListed = act =>
    t.mock.method(fsp, 'readdir', async (folder, options) => {
      const entries = await readdir(folder, options);
      if (folder === folders.sessions && !options?.recursive) act();
      return entries;
    });
  whenListed(() => fs.rmSync(path.join(folders.sessions, `${SESSIONS[0]}.json`), { force: true }));
  const { counts, findings } = await previewMigration(dataDir, folders.sessions);
  assert.deepEqual([counts.session, findings.others], [1, []]);
  t.mock.restoreAll();

  const controller = new AbortController();
  whenListed(() => controller.abort());
  await assert.rejects(previewMigration(dataDir, folders.sessions, { abortSignal: controller.signal }), { code: 'ABORTED' });
});

test('an error of the system is a refusal that says what to do', async t => {
  const root = newRoot();
  const data = createCase(root);
  const { stat } = fsp;
  t.mock.method(fsp, 'stat', async (file, ...rest) => {
    if (file === data.folders.history) throw Object.assign(new Error('EIO: i/o error'), { code: 'EIO', syscall: 'stat' });
    return stat(file, ...rest);
  });
  const { next, error } = await preview(root, data);
  assert.deepEqual([next, error.code], ['refused', 'PROCESS_ERROR']);
  assert.match(error.message, /did not finish \(EIO: i\/o error\)\. Check that/);
});

test('a foreign file in the place of a fence is a refusal, also without migration.json and in an interrupted migration', async t => {
  const refused = async (root, data) => {
    const { next, error } = await preview(root, data);
    assert.equal(next, 'refused');
    assert.match(error.message, /There is a file at/);
    await assert.rejects(migrate(data), /There is a file at/);
  };
  const root = newRoot();
  const data = createCase(root);
  await migrate(data);
  fs.rmSync(path.join(data.dataDir, 'migration.json'));
  fs.writeFileSync(data.folders.history, 'mine');
  await refused(root, data);

  const { operations } = await (await startWorker(t, WORKER)).call('migrate', createCase(newRoot()));
  const interruptedRoot = newRoot();
  const interrupted = createCase(interruptedRoot);
  // The first fence stands, and the history is not moved yet.
  const killAfter = operations.find(({ name }) => name === 'link').n;
  await assert.rejects((await startWorker(t, WORKER)).call('migrate', { ...interrupted, killAfter }), /the worker ended/);
  assert.equal(readIntent(interrupted.dataDir).state, 'intent');
  fs.rmSync(interrupted.folders.history, { recursive: true });
  fs.writeFileSync(interrupted.folders.history, 'mine');
  await refused(interruptedRoot, interrupted);
});

test('a folder that is a link without a target is a refusal, and nothing is moved', async () => {
  const root = newRoot();
  const data = createCase(root);
  const target = path.join(root, 'elsewhere', 'tasks');
  linkFolder(data.folders.delegations, target);
  fs.rmSync(target, { recursive: true });
  const { next, error } = await previewMigration(data.dataDir, data.folders.sessions);
  assert.equal(next, 'refused');
  assert.match(error.message, /link without a target/);
  await assert.rejects(migrate(data), { message: error.message });
  assert.ok(isFolder(data.folders.sessions));
});

test('without other old data, the missing backup of the shared sessions is named too', async () => {
  const root = newRoot();
  const sessionsDir = path.join(root, 'shared');
  const { entry } = await migrate(createCase(path.join(root, 'one'), { sessionsDir }));
  fs.rmSync(`${sessionsDir}.backup-0.8-${entry.id}`, { recursive: true });
  const dataDir = path.join(root, 'two');
  const data = { dataDir, folders: { ...foldersOf(dataDir), sessions: sessionsDir } };
  const sharedSessions = { migration: entry.id, isBackupMissing: true };
  assert.deepEqual(await preview(root, data), { next: 'create', sharedSessions });
  assert.deepEqual((await migrate(data)).entry.sharedSessions, sharedSessions);
});

test('a cancelled preview is no refusal', async () => {
  const { dataDir, folders } = createCase(newRoot());
  await assert.rejects(previewMigration(dataDir, folders.sessions, { abortSignal: AbortSignal.abort() }), { code: 'ABORTED' });
});

test('the sessions of a shared folder that another directory moved are counted from its backup', async () => {
  const root = newRoot();
  const [one, two] = ['one', 'two'].map(name => createCase(path.join(root, name), { sessionsDir: path.join(root, 'shared') }));
  const { entry } = await migrate(one);
  const { counts, sharedSessions } = await preview(root, two);
  assert.deepEqual([counts.session, sharedSessions], [2, { migration: entry.id, isBackupMissing: false }]);
});

test('the preview beside a server that has the database open reads it with its log', async () => {
  const root = newRoot();
  const data = createCase(root);
  const { entry } = await migrate(data);
  const server = await openDatabase(data.dataDir);
  try {
    await server.transact(prepare =>
      prepare(`UPDATE meta SET value = replace(value, '"version":"', '"version":"x') WHERE key = 'migration'`).run(),
    );
    const { next, entry: seen } = await previewMigration(data.dataDir, data.folders.sessions);
    assert.deepEqual([next, seen.version], ['nothing', `x${entry.version}`]);
  } finally {
    server.close();
  }
});
