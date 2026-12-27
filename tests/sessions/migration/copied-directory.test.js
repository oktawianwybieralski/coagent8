/** A data directory that was copied or moved, and the sessions folder outside it that it had in use (#475). */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { BACKUP_DAYS } = require('../../../src/sessions/migration/fence.ts');
const { removeEndedBackups } = require('../../../src/sessions/migration/backups.ts');
const { backupLines } = require('../../../src/sessions/migration/data-summary.ts');
const { previewMigration } = require('../../../src/sessions/migration/preview.ts');
const { sessionRecord } = require('../../helpers/records.cjs');
const { startWorker } = require('../../helpers/worker.cjs');
const {
  SESSIONS,
  contentOf,
  createCase,
  exportState,
  hasDatabase,
  isFolder,
  migrate,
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
const NEW = `syn_sess_${'e'.repeat(24)}`;
const AGAIN = { isAfterExport: true, bounds: { quietMs: 0 } };
const fileOf = handle => `${handle}.json`;
const preview = async ({ dataDir, folders }) => (await previewMigration(dataDir, folders.sessions)).next;

/** A migrated data directory with its sessions elsewhere. */
async function createShared() {
  const root = path.join(tempDir, `case-${++cases}`);
  const data = createCase(root, { sessionsDir: path.join(root, 'shared') });
  await migrate(data);
  const { sessions } = data.folders;
  return { data, sessions, backup: `${sessions}.backup-0.8-${readIntent(data.dataDir).id}` };
}

/** The same case in a copy of the data directory; without `sessions` the variable is not set there. */
function copyOf({ dataDir }, sessions, transfer = fs.cpSync) {
  const copy = path.join(path.dirname(dataDir), 'other');
  transfer(dataDir, copy, { recursive: true, preserveTimestamps: true });
  return { dataDir: copy, folders: { sessions: sessions ?? path.join(copy, 'sessions') } };
}

/** Exports, and lets 0.8 write a session then. */
async function workInFiles(data) {
  await exportState(data);
  writeOld(path.join(data.folders.sessions, fileOf(NEW)), JSON.stringify(sessionRecord({ sessionHandle: NEW })));
}

/** Removes the backups as if their days were over. */
async function removeEnded({ dataDir, folders }) {
  const finishedAt = new Date(Date.now() - (BACKUP_DAYS + 1) * 24 * 3600 * 1000).toISOString();
  fs.writeFileSync(path.join(dataDir, 'migration.json'), JSON.stringify({ ...readIntent(dataDir), finishedAt }));
  await removeEndedBackups(dataDir, folders.sessions);
}

for (const [what, isSet, isLost] of [
  ['', true, false],
  [' in which the variable is not set', false, false],
  [' that lost migration.json', true, true],
]) {
  test(`a copy${what} leaves the sessions alone in which the original goes on with 0.8`, async () => {
    const { data, sessions, backup } = await createShared();
    const copy = copyOf(data, isSet ? sessions : undefined);
    if (isLost) fs.rmSync(path.join(copy.dataDir, 'migration.json'));
    await workInFiles(data);
    const lookAt = () => [contentOf(sessions), contentOf(backup)];
    const before = lookAt();
    // The second call goes by what the first one wrote.
    for (let call = 0; call < 2; call++) {
      await migrate(copy);
      assert.deepEqual(lookAt(), before);
    }
    assert.equal(await preview(copy), 'nothing');
    // Something to do in the copy does not lead to the folder either.
    fs.rmSync(path.join(copy.dataDir, 'history'));
    writeOld(path.join(copy.dataDir, 'history', 'file.txt'), '');
    await migrate(copy);
    if (isSet)
      assert.match(
        (await backupLines(copy.dataDir, readIntent(copy.dataDir))).join('\n'),
        /Backups of the old folders, kept: .*shared\.backup/,
      );
    await removeEnded(copy);
    await migrate(copy);
    assert.deepEqual(lookAt(), before);

    await migrate(data, AGAIN);
    assert.ok(rowsOf(data.dataDir).sessions.some(({ handle }) => handle === NEW));
  });
}

for (const isMoved of [true, false]) {
  test(`a ${isMoved ? 'moved' : 'copied'} data directory goes on, and exports its sessions into itself`, async () => {
    const { data, sessions, backup } = await createShared();
    const rows = rowsOf(data.dataDir);
    const other = copyOf(data, sessions, isMoved ? fs.renameSync : fs.cpSync);
    const lookAt = () => [readFence(sessions), contentOf(backup)];
    const before = lookAt();
    assert.equal((await migrate(other)).isNew, false);
    assert.equal(await preview(other), 'nothing');
    fs.rmSync(path.join(other.dataDir, 'history'));
    await migrate(other);
    assert.equal(readFence(path.join(other.dataDir, 'history')).migration, readIntent(other.dataDir).id);

    const { folders, sharedSessionsDir } = await exportState(other);
    assert.deepEqual([folders.sessions, sharedSessionsDir], [path.join(other.dataDir, 'sessions'), sessions]);
    assert.deepEqual(fs.readdirSync(folders.sessions).sort(), SESSIONS.map(fileOf));
    assert.deepEqual(lookAt(), before);
    await migrate({ ...other, folders }, AGAIN);
    assert.deepEqual(rowsOf(other.dataDir).sessions, rows.sessions);
    await removeEnded({ ...other, folders });
    assert.deepEqual(lookAt(), before);
    if (!isMoved) assert.equal(await preview(data), 'nothing');
  });
}

test('an export that was stopped is not completed in a copy, whose sessions folder is the one of the original', async t => {
  const { data, sessions } = await createShared();
  await assert.rejects((await startWorker(t, WORKER)).call('migrate', { ...data, isExport: true, killAfter: 5 }), /the worker ended/);
  const copy = copyOf(data, sessions);
  await workInFiles(data);
  const before = contentOf(sessions);
  await assert.rejects(exportState(copy), { code: 'PROTOCOL_ERROR', message: /if this one is a copy/ });
  assert.deepEqual(contentOf(sessions), before);
  assert.equal(hasDatabase(copy.dataDir), true);
});

test('a further export in a copy does not clear up beside the sessions of the original', async () => {
  const { data, sessions } = await createShared();
  await exportState(data);
  const copy = copyOf(data, sessions);
  const left = `${sessions}.export-0.8-${readIntent(data.dataDir).id}`;
  fs.mkdirSync(left);
  for (const [{ dataDir }, isLeft] of [
    [copy, true],
    [data, false],
  ]) {
    await assert.rejects(exportState({ dataDir }), /was already exported/);
    assert.equal(isFolder(left), isLeft);
  }
});

test('a copy that takes the shared sessions back after an export leaves the earlier backup of the original', async () => {
  const { data, sessions, backup } = await createShared();
  await exportState(data);
  const copy = copyOf(data, sessions);
  await migrate(copy, AGAIN);
  const own = `${sessions}.backup-0.8-${readIntent(copy.dataDir).id}`;
  assert.deepEqual([backup, own].map(isFolder), [true, true]);
  await removeEnded(copy);
  assert.deepEqual([backup, own].map(isFolder), [true, false]);
});

test('without migration.json the fence of an own sessions folder elsewhere comes back', async () => {
  const { data, sessions, backup } = await createShared();
  for (const file of [sessions, path.join(data.dataDir, 'migration.json')]) fs.rmSync(file);
  await migrate(data);
  assert.equal(readFence(sessions).backup, backup);
});
