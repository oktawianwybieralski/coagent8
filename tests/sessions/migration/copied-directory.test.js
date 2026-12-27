/** A data directory that was renamed or copied has all of its migration with it (#475). */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { removeEndedBackups } = require('../../../src/sessions/migration/backups.ts');
const { BACKUP_DAYS } = require('../../../src/sessions/migration/fence.ts');
const { previewMigration } = require('../../../src/sessions/migration/preview.ts');
const { DATABASE_FILE } = require('../../../src/storage/database.ts');
const { diskState, foldersOf } = require('../../helpers/legacy-folders.cjs');
const { sessionRecord } = require('../../helpers/records.cjs');
const { startWorker } = require('../../helpers/worker.cjs');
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
  readFence,
  readIntent,
  rowsOf,
  writeOld,
} = require('../../helpers/migration-case.cjs');

const WORKER = path.join(__dirname, '../../fixtures/migration/migrate-worker.cjs');
// The real path, which the migration records: on macOS the temporary folder is behind a link.
const tempDir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'coagent8-copied-')));
test.after(() => fs.rmSync(tempDir, { recursive: true, force: true, maxRetries: 5 }));

let cases = 0;
const newRoot = () => path.join(tempDir, `case-${++cases}`);
const NEW = `syn_sess_${'e'.repeat(24)}`;
const AGAIN = { isAfterExport: true, bounds: { quietMs: 0 } };
const handlesIn = dataDir => rowsOf(dataDir).sessions.map(({ handle }) => handle);
const writeSession = (folder, sessionHandle) =>
  writeOld(path.join(folder, `${sessionHandle}.json`), JSON.stringify(sessionRecord({ sessionHandle })));

/** The same data directory under another name. */
function transfer({ dataDir }, isRenamed) {
  const other = path.join(path.dirname(dataDir), 'other');
  if (isRenamed) fs.renameSync(dataDir, other);
  else fs.cpSync(dataDir, other, { recursive: true, preserveTimestamps: true });
  return { dataDir: other, folders: foldersOf(other) };
}

async function removeEnded({ dataDir }) {
  const finishedAt = new Date(Date.now() - (BACKUP_DAYS + 1) * 24 * 3600 * 1000).toISOString();
  fs.writeFileSync(path.join(dataDir, 'migration.json'), JSON.stringify({ ...readIntent(dataDir), finishedAt }));
  await removeEndedBackups(dataDir);
}

for (const isRenamed of [true, false]) {
  const what = isRenamed ? 'renamed' : 'copied';

  test(`a data directory that was ${what} after a migration goes on, exports into itself and ends its backups`, async () => {
    const data = createCase(newRoot());
    const contents = contentsOf(data.folders);
    await migrate(data);
    const rows = rowsOf(data.dataDir);
    const other = transfer(data, isRenamed);
    const original = isRenamed ? undefined : diskState(data.dataDir);

    assert.equal((await migrate(other)).isNew, false);
    fs.rmSync(other.folders.sessions);
    await migrate(other);
    if (isRenamed) assertMigrated(other, { rows, contents }, what);
    assert.equal(readFence(other.folders.sessions).migration, readIntent(other.dataDir).id);
    assert.equal((await previewMigration(other.dataDir, other.folders.sessions)).next, 'nothing');

    await exportState(other);
    assert.deepEqual(
      fs.readdirSync(other.folders.sessions).sort(),
      SESSIONS.map(handle => `${handle}.json`),
    );
    await migrate(other, AGAIN);
    assert.deepEqual(rowsOf(other.dataDir).sessions, rows.sessions);
    await removeEnded(other);
    assert.deepEqual(namesIn(other.dataDir), [DATABASE_FILE, 'delegations', 'history', 'migration.json', 'sessions'].sort());

    if (isRenamed) assert.equal(fs.existsSync(data.dataDir), false, 'nothing is made at the old place');
    else assert.deepEqual(diskState(data.dataDir), original, 'the original is not touched');
  });

  test(`a data directory that was ${what} after an export takes back what is in it`, async () => {
    const data = createCase(newRoot());
    await migrate(data);
    await exportState(data);
    const other = transfer(data, isRenamed);
    writeSession(other.folders.sessions, NEW);
    const original = isRenamed ? undefined : diskState(data.dataDir);
    await assert.rejects(exportState(other), /was already exported/);
    await migrate(other, AGAIN);
    assert.deepEqual(handlesIn(other.dataDir), [...SESSIONS, NEW]);
    await removeEnded(other);
    if (isRenamed) assert.equal(fs.existsSync(data.dataDir), false);
    else {
      assert.deepEqual(diskState(data.dataDir), original);
      await migrate(data, AGAIN);
      assert.deepEqual(handlesIn(data.dataDir), SESSIONS);
    }
  });
}

/** An interrupted migration whose sessions are neither moved nor in their place, as a copy can show that was made meanwhile. */
async function createTorn(t, isAfterExport) {
  const data = createCase(newRoot());
  if (isAfterExport) {
    await migrate(data);
    await exportState(data);
  }
  const worker = path.join(__dirname, '../../helpers/after-export-worker.cjs');
  const start = async () => startWorker(t, isAfterExport ? worker : WORKER);
  const plain = createCase(newRoot());
  if (isAfterExport) {
    await migrate(plain);
    await exportState(plain);
  }
  const { operations } = await (await start()).call('migrate', plain);
  const killAfter = operations.find(({ name, target }) => name === 'rename' && target.endsWith('migration.json')).n;
  await assert.rejects((await start()).call('migrate', { ...data, killAfter }), /the worker ended/);
  assert.equal(readIntent(data.dataDir).state, 'intent');
  assert.equal(isFolder(data.folders.sessions), true);
  const copy = transfer(data, false);
  fs.rmSync(copy.folders.sessions, { recursive: true });
  return { data, copy };
}

for (const isAfterExport of [false, true]) {
  test(`a copy that was made while a migration${isAfterExport ? ' after an export' : ''} ran and lacks the sessions is refused`, async t => {
    const { data, copy } = await createTorn(t, isAfterExport);
    const before = diskState(copy.dataDir);
    const refusal = err =>
      err.code === 'PROTOCOL_ERROR' &&
      err.message.includes(`"${copy.folders.sessions}" was there when the migration`) &&
      /If this data directory is a copy, it was made while the migration ran: make it again/.test(err.message);
    // A second call finds the same.
    for (let call = 0; call < 2; call++) await assert.rejects(migrate(copy), refusal);
    const { next, error } = await previewMigration(copy.dataDir, copy.folders.sessions);
    assert.equal(next, 'refused');
    assert.ok(refusal(error), error.message);
    assert.equal(hasDatabase(copy.dataDir), false);
    assert.deepEqual(diskState(copy.dataDir), before);
    await migrate(data, isAfterExport ? AGAIN : {});
    assert.deepEqual(handlesIn(data.dataDir), SESSIONS);
  });
}

test('a copy of a migrated data directory without its database and backups is refused', async () => {
  const data = createCase(newRoot());
  await migrate(data);
  const { id } = readIntent(data.dataDir);
  const copy = transfer(data, false);
  for (const name of [DATABASE_FILE, 'migration.json']) fs.rmSync(path.join(copy.dataDir, name));
  for (const folder of Object.values(copy.folders)) fs.rmSync(`${folder}.backup-0.8-${id}`, { recursive: true });
  const before = diskState(copy.dataDir);
  await assert.rejects(migrate(copy), { code: 'PROTOCOL_ERROR', message: /whose database and backup are not here/ });
  assert.equal((await previewMigration(copy.dataDir, copy.folders.sessions)).next, 'refused');
  assert.deepEqual(diskState(copy.dataDir), before);
});

test('a fence finds its backup beside it, whatever path it names', async () => {
  const data = createCase(newRoot());
  await migrate(data);
  for (const name of [DATABASE_FILE, 'migration.json']) fs.rmSync(path.join(data.dataDir, name));
  const elsewhere = path.join(newRoot(), 'sessions');
  writeSession(elsewhere, NEW);
  const { sessions } = data.folders;
  fs.writeFileSync(sessions, JSON.stringify({ ...readFence(sessions), backup: elsewhere }));
  await migrate(data);
  assert.deepEqual(handlesIn(data.dataDir), SESSIONS);
  assert.equal(isFolder(elsewhere), true);
});

test('a renamed data directory with a sessions folder elsewhere repeats an interrupted export, and its backups end', async t => {
  const root = newRoot();
  const sessionsDir = path.join(root, 'shared');
  const data = createCase(root, { sessionsDir });
  const before = diskState(sessionsDir);
  await migrate(data);
  await exportState(data);
  const renamed = { ...transfer(data, true), sessionsDir };
  await migrate(renamed, AGAIN);
  await assert.rejects((await startWorker(t, WORKER)).call('migrate', { ...renamed, isExport: true, killAfter: 20 }), /the worker ended/);
  const { counts } = await exportState(renamed);
  assert.equal(counts.session, 2);
  assert.equal(fs.readdirSync(renamed.folders.sessions).length, 2);
  await migrate(renamed, AGAIN);
  await removeEnded(renamed);
  assert.deepEqual(
    fs.readdirSync(renamed.dataDir).filter(name => /backup|retired|expired/.test(name)),
    [],
  );
  assert.deepEqual(fs.readdirSync(root), ['other', 'shared']);
  assert.deepEqual(diskState(sessionsDir), before);
  assert.deepEqual(handlesIn(renamed.dataDir), SESSIONS);
});
