/** The migration of the 0.8 files as a whole: what it leaves, what it refuses, and who may do it (#383). */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { importLegacyState } = require('../../../src/sessions/migration/import.ts');
const { DATABASE_FILE, openDatabase } = require('../../../src/storage/database.ts');
const { interceptOperations } = require('../../helpers/disk-operations.cjs');
const { diskState, foldersOf } = require('../../helpers/legacy-folders.cjs');
const { unpackDataSet } = require('../../helpers/migration-data.cjs');
const { startWorker, startWorkers } = require('../../helpers/worker.cjs');
const {
  SESSIONS,
  ageFolders,
  assertMigrated,
  assertOneAuthority,
  contentsOf,
  createCase,
  hasDatabase,
  isFolder,
  migrate,
  namesIn,
  readFence,
  readIntent,
  rowsOf,
} = require('../../helpers/migration-case.cjs');

const WORKER = path.join(__dirname, '../../fixtures/migration/migrate-worker.cjs');
const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent8-migrate-'));
test.after(() => fs.rmSync(tempDir, { recursive: true, force: true, maxRetries: 5 }));

let roots = 0;
function newRoot() {
  const root = path.join(tempDir, `case-${++roots}`);
  fs.mkdirSync(root);
  return fs.realpathSync.native(root);
}
const databaseOf = dataDir => path.join(dataDir, DATABASE_FILE);
const sessionsIn = dataDir => rowsOf(dataDir).sessions.map(({ handle }) => handle);

/** Everything below a folder but the lock files; the time of a folder itself changes when one is created in it. */
const filesIn = root =>
  diskState(root)
    .filter(([name]) => !name.endsWith('.lock'))
    .map(([name, size, ...rest]) => (rest.at(-1) === null ? name : [name, size, ...rest]));

/** Asserts that a migration is refused and leaves the whole folder as it is. */
async function refuses(data, root, refusal) {
  const before = filesIn(root);
  await assert.rejects(migrate(data), refusal);
  assert.deepEqual(filesIn(root), before);
}

for (const version of ['0.8.3', '0.8.4']) {
  test(`the state of ${version} is moved into the database, and a second call changes nothing`, async () => {
    const root = newRoot();
    const dataDir = path.join(root, 'data');
    unpackDataSet(version, dataDir, root);
    const data = { dataDir, folders: foldersOf(dataDir) };
    await importLegacyState(dataDir, data.folders, 'direct');
    const expected = { rows: rowsOf(dataDir), contents: contentsOf(data.folders) };
    fs.rmSync(databaseOf(dataDir));

    const { entry, isNew } = await migrate(data);
    assert.equal(isNew, true);
    assert.equal(entry.id, readIntent(dataDir).id);
    assertMigrated(data, expected);

    const after = filesIn(root);
    assert.deepEqual(await migrate(data), { entry, isNew: false });
    assert.deepEqual(filesIn(root), after);
  });
}

test('a new installation gets the fences and an empty database', async () => {
  const dataDir = path.join(newRoot(), 'new', 'data');
  const data = { dataDir, folders: foldersOf(dataDir) };
  const { entry, isNew } = await migrate(data);
  assert.deepEqual([isNew, entry.counts], [true, { session: 0, task: 0, root: 0, history: 0 }]);
  assertMigrated(data, { rows: rowsOf(dataDir), contents: { sessions: null, delegations: null, history: null } });
});

test('a sessions folder outside the data directory is fenced where it is', async () => {
  const root = newRoot();
  const data = createCase(root, { sessionsDir: path.join(root, 'elsewhere', 'my sessions') });
  const contents = contentsOf(data.folders);
  await migrate(data);
  assertMigrated(data, { rows: rowsOf(data.dataDir), contents });
  assert.deepEqual(sessionsIn(data.dataDir), SESSIONS);
  assert.equal(fs.existsSync(path.join(data.dataDir, 'sessions')), false);
});

test('a sessions folder that holds other data is refused before anything is changed', async () => {
  const root = newRoot();
  const data = createCase(root);
  for (const sessions of [data.dataDir, root, data.folders.delegations, path.join(data.folders.history, 'sessions')]) {
    await assert.rejects(migrate({ ...data, folders: { ...data.folders, sessions } }), {
      code: 'INPUT_LIMIT',
      message: /Nothing was changed/,
    });
    assert.deepEqual(namesIn(data.dataDir), ['delegations', 'history', 'sessions'], sessions);
  }
});

test('an interrupted migration keeps its folders, and one of another place is refused', async t => {
  const root = newRoot();
  const data = createCase(root, { sessionsDir: path.join(root, 'first') });
  const contents = contentsOf(data.folders);
  const worker = await startWorker(t, WORKER);
  await assert.rejects(worker.call('migrate', { ...data, killAfter: 20 }), /the worker ended/);

  // The folders in its intent are those of the original, which may be in use.
  const copy = path.join(root, 'copy');
  fs.cpSync(data.dataDir, copy, { recursive: true });
  await assert.rejects(migrate({ dataDir: copy, folders: data.folders }), { code: 'PROTOCOL_ERROR', message: /copy/ });
  assert.equal(hasDatabase(copy), false);

  await migrate({ ...data, folders: { ...data.folders, sessions: path.join(root, 'second') } });
  assertMigrated(data, { rows: rowsOf(data.dataDir), contents });
});

test('a cancellation puts everything back, and is too late once the database is published', async () => {
  for (const { name, isPublished } of [
    { name: 'commit', isPublished: false },
    { name: 'link', isPublished: true },
  ]) {
    const data = createCase(newRoot());
    const contents = contentsOf(data.folders);
    const controller = new AbortController();
    const restore = interceptOperations({
      after: operation => {
        if (operation.name === name && (name === 'commit' || operation.target.endsWith(DATABASE_FILE))) controller.abort();
      },
    });
    const outcome = await migrate(data, { abortSignal: controller.signal }).catch(err => err);
    restore();
    assert.equal(hasDatabase(data.dataDir), isPublished);
    if (!isPublished) {
      assert.equal(outcome.code, 'ABORTED');
      assert.deepEqual(contentsOf(data.folders), contents);
      assert.equal(fs.existsSync(path.join(data.dataDir, 'migration.json')), false);
    }
    assertOneAuthority(data);
    await migrate(data);
    assertMigrated(data, { rows: rowsOf(data.dataDir), contents });
  }
});

test('a migration that is done never begins again without its database', async () => {
  const root = newRoot();
  const data = createCase(root);
  const { entry } = await migrate(data);
  const kept = path.join(root, 'kept.db');
  fs.renameSync(databaseOf(data.dataDir), kept);
  await refuses(data, root, err => {
    assert.equal(err.code, 'PROTOCOL_ERROR');
    for (const text of [entry.id, 'migration.json', 'coagent8.db is gone']) assert.ok(err.message.includes(text), err.message);
    return true;
  });

  // The database of another migration is no replacement.
  const other = createCase(newRoot());
  await migrate(other);
  fs.copyFileSync(databaseOf(other.dataDir), databaseOf(data.dataDir));
  await refuses(data, root, { code: 'PROTOCOL_ERROR', message: new RegExp(`belong to ${entry.id}`) });
  fs.renameSync(kept, databaseOf(data.dataDir));
  assert.deepEqual(await migrate(data), { entry, isNew: false });
});

test('a migration.json that is not valid is an error, not a new migration', async () => {
  const root = newRoot();
  const data = createCase(root);
  const contents = contentsOf(data.folders);
  await migrate(data);
  const file = path.join(data.dataDir, 'migration.json');
  const intent = readIntent(data.dataDir);
  const values = [
    null,
    {},
    { ...intent, id: '../x' },
    { ...intent, state: 'begun' },
    { ...intent, folders: {} },
    { ...intent, schemaVersion: 2 },
  ];
  for (const text of ['', '{', ...values.map(value => JSON.stringify(value))]) {
    fs.writeFileSync(file, text);
    await refuses(data, root, { code: 'PROTOCOL_ERROR', message: /migration\.json" is not valid/ });
  }
  // What the message advises works.
  fs.rmSync(file);
  await migrate(data);
  assertMigrated(data, { rows: rowsOf(data.dataDir), contents });
});

test('a lost migration.json before the import is found again by the names of the backups', async t => {
  const data = createCase(newRoot());
  const contents = contentsOf(data.folders);
  // Right after the fence of the sessions, and in the next call before the one of the delegations.
  for (const killAfter of [19, 35]) {
    await assert.rejects((await startWorker(t, WORKER)).call('migrate', { ...data, killAfter }), /the worker ended/);
    fs.rmSync(path.join(data.dataDir, 'migration.json'));
  }
  await migrate(data);
  assertMigrated(data, { rows: rowsOf(data.dataDir), contents });
});

test('a database without migration.json is accepted only with a migration entry', async () => {
  const data = createCase(newRoot());
  const { entry } = await migrate(data);
  fs.rmSync(path.join(data.dataDir, 'migration.json'));
  assert.deepEqual(await migrate(data), { entry, isNew: false });
  assert.deepEqual([readIntent(data.dataDir).id, readIntent(data.dataDir).state], [entry.id, 'done']);

  const root = newRoot();
  const other = createCase(root);
  (await openDatabase(other.dataDir)).close();
  await refuses(other, root, { code: 'PROTOCOL_ERROR', message: /does not say which migration filled it/ });
});

test('two processes at once give one database and one set of fences', async t => {
  const data = createCase(newRoot());
  const contents = contentsOf(data.folders);
  const workers = await startWorkers(t, WORKER, 2);
  const results = await Promise.all(workers.map(worker => worker.call('migrate', data)));
  assert.deepEqual(results.map(({ isNew }) => isNew).sort(), [false, true], JSON.stringify(results.map(({ error }) => error)));
  assertMigrated(data, { rows: rowsOf(data.dataDir), contents });
});

/** Two data directories that use one sessions folder. */
function createSharing() {
  const root = newRoot();
  const sessionsDir = path.join(root, 'shared');
  return ['one', 'two'].map(name => createCase(path.join(root, name), { sessionsDir }));
}

test('of two data directories with one sessions folder, the second reads the backup of the first', async () => {
  const [one, two] = createSharing();
  const contents = contentsOf(one.folders);
  const first = await migrate(one);
  assert.equal(first.entry.sharedSessions, undefined);

  // A failure of the second one gives back only what is its own.
  const before = diskState(path.dirname(one.folders.sessions)).filter(([name]) => !name.startsWith('two'));
  const controller = new AbortController();
  const restore = interceptOperations({ after: ({ name }) => name === 'commit' && controller.abort() });
  await assert.rejects(migrate(two, { abortSignal: controller.signal }), { code: 'ABORTED' });
  restore();
  assert.deepEqual(
    diskState(path.dirname(one.folders.sessions)).filter(([name]) => !name.startsWith('two')),
    before,
  );
  assert.equal(isFolder(two.folders.delegations), true);

  const { entry } = await migrate(two);
  assert.deepEqual(entry.sharedSessions, { migration: first.entry.id, isBackupMissing: false });
  assert.deepEqual(rowsOf(two.dataDir), rowsOf(one.dataDir));
  assertMigrated(one, { rows: rowsOf(one.dataDir), contents });
  for (const data of [one, two]) assert.equal((await migrate(data)).isNew, false);
});

test('two data directories with one sessions folder at once both get the sessions', async t => {
  const sharing = createSharing();
  const workers = await startWorkers(t, WORKER, 2);
  const results = await Promise.all(sharing.map((data, i) => workers[i].call('migrate', data)));
  assert.deepEqual(
    results.map(({ isNew }) => isNew),
    [true, true],
    JSON.stringify(results.map(({ error }) => error)),
  );
  for (const data of sharing) {
    assert.deepEqual(sessionsIn(data.dataDir), SESSIONS);
    assertOneAuthority(data);
  }
});

test('a shared sessions folder of an interrupted migration is taken over, and that one still completes', async t => {
  const [one, two] = createSharing();
  const contents = contentsOf(one.folders);
  await assert.rejects((await startWorker(t, WORKER)).call('migrate', { ...one, killAfter: 20 }), /the worker ended/);
  await migrate(two);
  assertMigrated(two, { rows: rowsOf(two.dataDir), contents });
  const { entry } = await migrate(one);
  assert.deepEqual(entry.sharedSessions, { migration: readIntent(two.dataDir).id, isBackupMissing: false });
  assert.deepEqual(rowsOf(one.dataDir), rowsOf(two.dataDir));
});

test('without the backup of a shared sessions folder the rest is imported, and the entry says so', async () => {
  const [one, two] = createSharing();
  const first = await migrate(one);
  fs.rmSync(readFence(one.folders.sessions).backup, { recursive: true });
  const { entry } = await migrate(two);
  assert.deepEqual(entry.sharedSessions, { migration: first.entry.id, isBackupMissing: true });
  assert.deepEqual([entry.counts.session, entry.counts.task], [0, 1]);
});

test('the fence of a data directory that is gone counts as finished: its backup is only read', async t => {
  const [one, two] = createSharing();
  await assert.rejects((await startWorker(t, WORKER)).call('migrate', { ...one, killAfter: 20 }), /the worker ended/);
  assert.equal(hasDatabase(one.dataDir), false);
  const fence = readFence(one.folders.sessions);
  const before = diskState(fence.backup);
  fs.rmSync(one.dataDir, { recursive: true });
  const { entry } = await migrate(two);
  assert.deepEqual(entry.sharedSessions, { migration: fence.migration, isBackupMissing: false });
  assert.deepEqual(sessionsIn(two.dataDir), SESSIONS);
  assert.deepEqual(readFence(one.folders.sessions), fence);
  assert.deepEqual(diskState(fence.backup), before);
});

test('a foreign file in place of a folder is refused and stays', async () => {
  const root = newRoot();
  const data = createCase(root);
  fs.rmSync(data.folders.history, { recursive: true });
  fs.writeFileSync(data.folders.history, 'mine');
  const contents = () => [namesIn(data.dataDir), fs.readFileSync(data.folders.history, 'utf8')];
  const before = contents();
  await assert.rejects(migrate(data), err => err.code === 'PROTOCOL_ERROR' && err.message.includes(data.folders.history));
  assert.deepEqual(contents(), before);
  fs.rmSync(data.folders.history);
  ageFolders(data.folders);
  assert.equal((await migrate(data)).isNew, true);
});

test('a fence that was deleted is put back', async () => {
  const data = createCase(newRoot());
  const contents = contentsOf(data.folders);
  await migrate(data);
  fs.rmSync(data.folders.delegations);
  assert.equal((await migrate(data)).isNew, false);
  assertMigrated(data, { rows: rowsOf(data.dataDir), contents });
});
