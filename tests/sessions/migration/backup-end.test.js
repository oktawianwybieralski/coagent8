/** The removal of backups and retired databases 7 days after the migration, and what it must never remove (#475). */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

const { removeEndedBackups } = require('../../../src/sessions/migration/backups.ts');
const { BACKUP_DAYS } = require('../../../src/sessions/migration/fence.ts');
const { underBothLocks } = require('../../../src/sessions/migration/locks.ts');
const { previewMigration } = require('../../../src/sessions/migration/preview.ts');
const { DATABASE_FILE } = require('../../../src/storage/database.ts');
const { useState } = require('../../helpers/current-state.cjs');
const { interceptOperations, refusalOf } = require('../../helpers/disk-operations.cjs');
const { until } = require('../../helpers/wait.cjs');
const {
  contentOf,
  createCase,
  createLinkedCase,
  exportState,
  isFolder,
  linkFolder,
  loseSharedSessions,
  migrate,
  moveSessions,
  namesIn,
  readFence,
  readIntent,
  restoreFirst,
  rowsOf,
  writeOld,
} = require('../../helpers/migration-case.cjs');

// The real path, which the migration records: on macOS the temporary folder is behind a link.
const tempDir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'coagent8-backup-end-')));
const environment = { ...process.env };
test.after(() => {
  require('../../../src/sessions/state.ts').closeState();
  for (const name of ['coagent8_DIR', 'COAGENT8_TEST_STATE']) {
    if (environment[name] === undefined) delete process.env[name];
    else process.env[name] = environment[name];
  }
  fs.rmSync(tempDir, { recursive: true, force: true, maxRetries: 5 });
});

let cases = 0;
const newRoot = () => path.join(tempDir, `case-${++cases}`);
const OTHER_ID = '11111111-2222-4333-8444-555555555555';
const PERIOD_MS = BACKUP_DAYS * 24 * 3600 * 1000;
const FOLDERS = ['sessions', 'delegations', 'history'];
const MINUTE_MS = 60_000;

const changeIntent = (dataDir, change) =>
  fs.writeFileSync(path.join(dataDir, 'migration.json'), JSON.stringify({ ...readIntent(dataDir), ...change }));
/** Lets the period have ended this long ago. */
const endPeriod = ({ dataDir }, agoMs = MINUTE_MS) =>
  changeIntent(dataDir, { finishedAt: new Date(Date.now() - PERIOD_MS - agoMs).toISOString() });
const remove = ({ dataDir, folders }, options) => removeEndedBackups(dataDir, folders.sessions, options);
/** What is left of any backup beside the folders of a case. */
const leftOf = ({ dataDir, folders }) =>
  [...new Set([dataDir, ...Object.values(folders).map(folder => path.dirname(folder))])]
    .flatMap(directory => fs.readdirSync(directory).map(name => path.join(directory, name)))
    .filter(file => /\.(backup|older|expired)-0\.8-|\.retired-/.test(path.basename(file)))
    .sort();

async function createMigrated(create = createCase, options) {
  const data = create(newRoot(), options);
  await migrate(data);
  return data;
}

/** A case that was exported and migrated again, with a file that lost a merge. */
async function createTwice() {
  const data = await createMigrated();
  const first = readIntent(data.dataDir).id;
  await exportState(data);
  await migrate(data, { isAfterExport: true, bounds: { quietMs: 0 } });
  const { id } = readIntent(data.dataDir);
  writeOld(`${data.folders.sessions}.older-0.8-${id}-1-x.json`, 'older');
  return { data, first, id };
}

test('the backups go when 7 days are over and not before; the fences and the database stay', async () => {
  assert.equal(BACKUP_DAYS, 7);
  const data = await createMigrated();
  const rows = rowsOf(data.dataDir);
  endPeriod(data, -MINUTE_MS);
  const before = namesIn(data.dataDir);
  await remove(data);
  assert.deepEqual(namesIn(data.dataDir), before);
  endPeriod(data);
  await remove(data);
  assert.deepEqual(namesIn(data.dataDir), [...FOLDERS, DATABASE_FILE, 'migration.json'].sort());
  for (const folder of Object.values(data.folders)) assert.equal(readFence(folder).migration, readIntent(data.dataDir).id);
  assert.deepEqual(rowsOf(data.dataDir), rows);
  assert.equal((await previewMigration(data.dataDir, data.folders.sessions)).next, 'nothing');
});

test('those of an earlier migration and its retired database go by the same clock', async () => {
  const { data, first, id } = await createTwice();
  const names = leftOf(data).map(file => path.basename(file));
  assert.equal(names.filter(name => name.includes(first)).length, 4, names.join());
  assert.equal(names.filter(name => name.includes(id)).length, 4, names.join());
  await remove(data);
  assert.equal(leftOf(data).length, 8);
  endPeriod(data);
  await remove(data);
  assert.deepEqual(leftOf(data), []);
});

test('what this data directory did not make stays, and a link is not followed', async () => {
  const data = await createMigrated();
  const { id } = readIntent(data.dataDir);
  const mine = path.join(newRoot(), 'mine');
  writeOld(path.join(mine, 'file.txt'), 'mine');
  linkFolder(path.join(`${data.folders.delegations}.backup-0.8-${id}`, 'linked'), mine);
  fs.rmSync(`${data.folders.history}.backup-0.8-${id}`, { recursive: true });
  linkFolder(`${data.folders.history}.backup-0.8-${id}`, mine);
  const kept = [
    `${data.folders.history}.backup-0.8-${id}`,
    `${data.folders.sessions}.backup-0.8-${OTHER_ID}`,
    `${data.folders.sessions}.backup-0.8-${id}-copy`,
    `${data.folders.delegations}.backup-0.8-by-hand`,
    path.join(data.dataDir, `${DATABASE_FILE}.retired-by-hand`),
  ];
  for (const folder of kept.slice(1, 4)) writeOld(path.join(folder, 'file.txt'), 'mine');
  fs.writeFileSync(kept[4], 'mine');
  endPeriod(data);
  await remove(data);
  assert.deepEqual(leftOf(data), kept.sort());
  assert.equal(fs.readFileSync(path.join(mine, 'file.txt'), 'utf8'), 'mine');
});

test('a folder outside the data directory loses its backup only when its fence names this data directory', async () => {
  const linked = await createMigrated(createLinkedCase, { sessionsDir: path.join(newRoot(), 'shared') });
  endPeriod(linked);
  await remove(linked);
  assert.deepEqual(leftOf(linked), []);

  const sessionsDir = path.join(newRoot(), 'shared');
  const data = await createMigrated(createCase, { sessionsDir });
  const backup = `${sessionsDir}.backup-0.8-${readIntent(data.dataDir).id}`;
  const fence = readFence(sessionsDir);
  fs.writeFileSync(sessionsDir, JSON.stringify({ ...fence, dataDirectory: path.join(tempDir, 'another') }));
  endPeriod(data);
  await remove(data);
  assert.deepEqual(leftOf(data), [backup]);
});

test('the backup of a sessions folder that another data directory moved stays', async () => {
  const sessionsDir = path.join(newRoot(), 'shared');
  const [first, second] = [createCase(newRoot(), { sessionsDir }), createCase(newRoot(), { sessionsDir })];
  await migrate(first);
  await migrate(second);
  assert.equal(readIntent(second.dataDir).report.sharedSessions.migration, readIntent(first.dataDir).id);
  endPeriod(second);
  await remove(second);
  assert.deepEqual(leftOf(second), [`${sessionsDir}.backup-0.8-${readIntent(first.dataDir).id}`]);
});

for (const [name, spoil] of [
  ['the migration is not done', ({ dataDir }) => changeIntent(dataDir, { state: 'intent' })],
  ['the data was exported', ({ dataDir }) => changeIntent(dataDir, { state: 'exported', exportedAt: new Date(0).toISOString() })],
  ['migration.json is of another migration', ({ dataDir }) => changeIntent(dataDir, { id: OTHER_ID })],
  ['the time of its end is not known', ({ dataDir }) => changeIntent(dataDir, { finishedAt: 'x' })],
  ['the database is gone', ({ dataDir }) => fs.rmSync(path.join(dataDir, DATABASE_FILE))],
  ['the database is empty', ({ dataDir }) => fs.truncateSync(path.join(dataDir, DATABASE_FILE))],
]) {
  test(`nothing is removed when ${name}`, async () => {
    const { data } = await createTwice();
    endPeriod(data);
    spoil(data);
    const before = leftOf(data).map(file => [file, contentOf(file)]);
    await remove(data);
    assert.deepEqual(
      leftOf(data).map(file => [file, contentOf(file)]),
      before,
    );
  });
}

test('the backups of a migration whose database is gone stay, since they can be the only copy', async () => {
  const data = await createMigrated();
  const { id } = readIntent(data.dataDir);
  const before = leftOf(data).map(file => [file, contentOf(file)]);
  assert.equal(before.length, 3);
  // Somebody goes back by hand, and 0.8 begins with new folders.
  for (const name of [DATABASE_FILE, 'migration.json', ...FOLDERS]) fs.rmSync(path.join(data.dataDir, name));
  for (const folder of Object.values(data.folders)) writeOld(path.join(folder, 'new.txt'), 'new');
  await migrate(data, { bounds: { quietMs: 0 } });
  assert.notEqual(readIntent(data.dataDir).id, id);
  assert.equal(leftOf(data).length, 6);
  endPeriod(data);
  await remove(data);
  assert.deepEqual(
    leftOf(data).map(file => [file, contentOf(file)]),
    before,
  );
});

for (const isCopied of [false, true]) {
  const what = isCopied ? 'stays after the data directory was copied' : 'goes too';
  test(`the backup beside a sessions folder that is no longer in use ${what}`, async () => {
    const root = newRoot();
    const data = createCase(root, { sessionsDir: path.join(root, 'first') });
    const moved = await moveSessions(data, path.join(root, 'second'), { isCopied });
    assert.equal(isFolder(moved.backup), true);
    endPeriod(moved);
    await remove(moved);
    assert.equal(isFolder(moved.backup), isCopied);
    assert.deepEqual(leftOf(moved), isCopied ? [moved.backup] : []);
  });
}

test('migration.json notes each sessions folder once, whoever writes it', async () => {
  const root = newRoot();
  const [first, second] = ['first', 'second'].map(name => path.join(root, name));
  const moved = await moveSessions(createCase(root, { sessionsDir: first }), second);
  const noted = [first, second].map(folder => ({ folder, dataDirectory: moved.dataDir }));
  assert.deepEqual(readIntent(moved.dataDir).sessionsFolders, noted);
  await exportState(moved);
  assert.deepEqual(readIntent(moved.dataDir).sessionsFolders, noted);
  await migrate(moved, { isAfterExport: true, bounds: { quietMs: 0 } });
  assert.deepEqual(readIntent(moved.dataDir).sessionsFolders, noted);
  changeIntent(moved.dataDir, { sessionsFolders: [{ folder: 'relative', dataDirectory: root }] });
  await assert.rejects(remove(moved), /is not valid/);
});

test('the backup beside a shared folder goes after an export had to go elsewhere, and the one of the other directory stays', async () => {
  const data = await loseSharedSessions(newRoot());
  endPeriod(data);
  await remove(data);
  assert.deepEqual([data.backup, data.foreign].map(isFolder), [false, true]);
  assert.deepEqual(leftOf(data), []);
});

for (const isMoved of [false, true]) {
  test(`the backup elsewhere ${isMoved ? 'stays after a move' : 'goes'} when the variable is not set any more`, async () => {
    const root = newRoot();
    const data = createCase(root, { sessionsDir: path.join(root, 'shared') });
    await migrate(data);
    const backup = `${data.folders.sessions}.backup-0.8-${readIntent(data.dataDir).id}`;
    const dataDir = isMoved ? path.join(root, 'moved') : data.dataDir;
    if (isMoved) fs.renameSync(data.dataDir, dataDir);
    const now = { dataDir, folders: { sessions: path.join(dataDir, 'sessions') } };
    await migrate(now);
    endPeriod(now);
    await remove(now);
    assert.equal(isFolder(backup), isMoved);
    assert.deepEqual(leftOf(now), []);
  });
}

test('a copy that lost its migration.json does not take the backup of the original for its own', async () => {
  const root = newRoot();
  const data = createCase(root, { sessionsDir: path.join(root, 'shared') });
  await migrate(data);
  const backup = `${data.folders.sessions}.backup-0.8-${readIntent(data.dataDir).id}`;
  const copy = { ...data, dataDir: `${data.dataDir}-copy` };
  fs.cpSync(data.dataDir, copy.dataDir, { recursive: true });
  fs.rmSync(path.join(copy.dataDir, 'migration.json'));
  await migrate(copy);
  assert.equal(readIntent(copy.dataDir).dataDirectory, copy.dataDir);
  endPeriod(copy);
  await remove(copy);
  assert.equal(isFolder(backup), true);
});

test('while a noted folder cannot be searched, the other backups go and the retired database that accounts for it stays', async t => {
  const root = newRoot();
  const moved = await moveSessions(createCase(root, { sessionsDir: path.join(root, 'old', 'first') }), path.join(root, 'second'));
  endPeriod(moved);
  const { readdir } = fsp;
  const refused = path.dirname(moved.backup);
  const mock = t.mock.method(fsp, 'readdir', (folder, ...rest) =>
    folder === refused
      ? Promise.reject(Object.assign(new Error('simulated'), { code: 'EACCES', syscall: 'scandir' }))
      : readdir(folder, ...rest),
  );
  await assert.rejects(remove(moved), err => err.message.includes(refused) && err.message.includes('EACCES'));
  assert.deepEqual(leftOf(moved), [path.join(moved.dataDir, `${DATABASE_FILE}.retired-${moved.first}`)]);
  mock.mock.restore();
  await remove(moved);
  assert.deepEqual([leftOf(moved), isFolder(moved.backup)], [[], false]);
});

test('nothing is removed when the database and migration.json of an earlier migration were put back', async () => {
  const data = createCase(newRoot());
  await restoreFirst(data);
  endPeriod(data);
  const before = leftOf(data).map(file => [file, contentOf(file)]);
  assert.equal(before.length, 7);
  await remove(data);
  assert.deepEqual(
    leftOf(data).map(file => [file, contentOf(file)]),
    before,
  );
});

test('a retired database stays as long as its log does', async () => {
  const { data, first } = await createTwice();
  const retired = path.join(data.dataDir, `${DATABASE_FILE}.retired-${first}`);
  fs.writeFileSync(`${retired}-wal`, 'log');
  endPeriod(data);
  const restore = interceptOperations({
    before(operation) {
      if (operation.target === `${retired}-wal`) throw refusalOf(operation, 'EPERM');
    },
  });
  await assert.rejects(remove(data).finally(restore), /-wal/);
  assert.deepEqual(leftOf(data), [retired, `${retired}-wal`]);
  await remove(data);
  assert.deepEqual(leftOf(data), []);
});

test('the folders of an export that was taken back and stopped before their removal go as well', async () => {
  const data = await createMigrated();
  const exported = `${data.folders.history}.export-0.8-${readIntent(data.dataDir).id}`;
  const foreign = `${data.folders.history}.export-0.8-${OTHER_ID}`;
  for (const folder of [exported, foreign]) writeOld(path.join(folder, 'x.jsonl'), 'text');
  endPeriod(data);
  await remove(data);
  assert.deepEqual([exported, foreign].map(isFolder), [false, true]);
});

test('while another process moves the data, nothing is removed', async () => {
  const data = await createMigrated();
  endPeriod(data);
  const before = leftOf(data);
  await underBothLocks(
    data.dataDir,
    { timeoutMs: 5000 },
    async () => data.folders,
    () => assert.rejects(remove(data, { lockMs: 50 }), { code: 'SESSION_BUSY' }),
  );
  assert.deepEqual(leftOf(data), before);
});

test('a cancelled removal removes nothing more', async () => {
  const data = await createMigrated();
  endPeriod(data);
  const controller = new AbortController();
  const restore = interceptOperations({ after: ({ name }) => void (name === 'rm' && controller.abort()) });
  await assert.rejects(remove(data, { abortSignal: controller.signal }).finally(restore), { code: 'ABORTED' });
  assert.equal(leftOf(data).length, 2);
  await remove(data);
  assert.deepEqual(leftOf(data), []);
});

test('an end at any moment leaves each backup whole or no backup at all, and the next call removes the rest', async t => {
  const whole = await createTwice();
  endPeriod(whole.data);
  let count = 0;
  const stop = interceptOperations({ before: ({ n }) => void (count = n) });
  await remove(whole.data).finally(stop);
  assert.deepEqual(leftOf(whole.data), []);
  t.diagnostic(`${count} operations`);
  assert.ok(count >= 14, 'the operations are seen');
  for (let n = 1; n <= count; n++) {
    const { data } = await createTwice();
    endPeriod(data);
    const before = new Map(leftOf(data).map(file => [file, contentOf(file)]));
    const restore = interceptOperations({
      before(operation) {
        if (operation.n >= n) throw refusalOf(operation, 'EPERM');
      },
    });
    await assert.rejects(remove(data).finally(restore), /simulated/, `${n}`);
    for (const file of leftOf(data).filter(name => name.includes('.backup-0.8-')))
      assert.deepEqual(contentOf(file), before.get(file), `${n}: ${file}`);
    assert.equal((await previewMigration(data.dataDir, data.folders.sessions)).next, 'nothing', `${n}`);
    await remove(data);
    assert.deepEqual(leftOf(data), [], `${n}`);
  }
});

test('a backup that cannot be removed is named, and the others go', async () => {
  const { data, first, id } = await createTwice();
  endPeriod(data);
  const restore = interceptOperations({
    before(operation) {
      if (operation.target.includes(`history.backup-0.8-${first}`)) throw refusalOf(operation, 'EPERM');
    },
  });
  await assert.rejects(remove(data).finally(restore), err => err.message.includes(`history.backup-0.8-${first}`));
  const names = leftOf(data).map(file => path.basename(file));
  assert.ok(names.includes(`${DATABASE_FILE}.retired-${first}`), 'the database that tells whose backups these are is last');
  assert.ok(!names.some(name => name.includes(id)), names.join());
  await remove(data);
  assert.deepEqual(leftOf(data), []);
});

test('opening the state removes them once in a process, and a failure is a warning', async t => {
  const data = await createMigrated();
  endPeriod(data);
  const warnings = [];
  t.mock.method(process.stderr, 'write', text => (warnings.push(String(text)), true));
  const restore = interceptOperations({
    before(operation) {
      if (operation.name === 'rename' && operation.target.includes('.backup-0.8-')) throw refusalOf(operation, 'EPERM');
    },
  });
  await useState(data.dataDir, 'database');
  await until(
    () => warnings.length > 0,
    10_000,
    () => 'the warning',
  ).finally(restore);
  assert.match(warnings.join(''), /could not be removed/);
  assert.equal(leftOf(data).length, 3);
  await useState(data.dataDir, 'database');
  assert.equal(leftOf(data).length, 3, 'the next process tries again');

  const other = await createMigrated();
  endPeriod(other);
  await useState(other.dataDir, 'database');
  await until(
    () => leftOf(other).length === 0,
    10_000,
    () => 'the removal',
  );
});
