/** What a migrated data directory does once the backups of its old folders have ended (#475). */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { previewMigration } = require('../../../src/sessions/migration/preview.ts');
const { sessionRecord } = require('../../helpers/records.cjs');
const {
  SESSIONS,
  ageFolders,
  createCase,
  createLinkedCase,
  exportState,
  isFolder,
  migrate,
  readFence,
  readIntent,
  rowsOf,
  writeOld,
} = require('../../helpers/migration-case.cjs');

// The real path, which the migration records: on macOS the temporary folder is behind a link.
const tempDir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'coagent8-ended-backup-')));
test.after(() => fs.rmSync(tempDir, { recursive: true, force: true, maxRetries: 5 }));

let cases = 0;
const newRoot = () => path.join(tempDir, `case-${++cases}`);
const NEW = `syn_sess_${'e'.repeat(24)}`;
const LONG_AGO = '2020-01-01T00:00:00.000Z';

/** A migrated case from which the backups are gone, as from the eighth day on. */
async function createEnded(create = createCase, options) {
  const data = create(newRoot(), options);
  const { entry } = await migrate(data);
  fs.writeFileSync(path.join(data.dataDir, 'migration.json'), JSON.stringify({ ...readIntent(data.dataDir), finishedAt: LONG_AGO }));
  for (const folder of Object.values(data.folders)) fs.rmSync(`${folder}.backup-0.8-${entry.id}`, { recursive: true });
  return { ...data, entry };
}

const preview = ({ dataDir, folders }) => previewMigration(dataDir, folders.sessions);

/** Deletes the fence of a folder, in whose place 0.8 then creates the folder with a new session. */
function recreate(folder) {
  fs.rmSync(folder);
  writeOld(path.join(folder, `${NEW}.json`), JSON.stringify(sessionRecord({ sessionHandle: NEW })));
  ageFolders({ folder });
}

test('a call finds nothing to do and nothing to report', async () => {
  const data = await createEnded();
  assert.deepEqual(await preview(data), { next: 'nothing', entry: data.entry });
  const before = readIntent(data.dataDir);
  assert.deepEqual(await migrate(data), { entry: data.entry, isNew: false });
  assert.deepEqual(readIntent(data.dataDir), before);
});

test('an export gives everything, and a second migration takes it back', async () => {
  const data = await createEnded();
  const { sessions } = rowsOf(data.dataDir);
  await exportState(data);
  assert.deepEqual(
    fs.readdirSync(data.folders.sessions).sort(),
    SESSIONS.map(handle => `${handle}.json`),
  );
  const { entry, isNew } = await migrate(data, { isAfterExport: true, bounds: { quietMs: 0 } });
  assert.deepEqual([isNew, entry.sharedSessions, entry.counts], [true, undefined, data.entry.counts]);
  assert.deepEqual(
    rowsOf(data.dataDir).sessions.map(({ handle }) => handle),
    sessions.map(({ handle }) => handle),
  );
});

for (const [where, name, create, options] of [
  ['in the data directory', 'sessions', createCase],
  ['behind a link', 'delegations', createLinkedCase],
  ['outside the data directory', 'sessions', createCase, () => ({ sessionsDir: path.join(tempDir, `outside-${cases}`, 'sessions') })],
]) {
  test(`a folder ${where} that 0.8 made again gets a fence and a backup with a period of its own`, async () => {
    const data = await createEnded(create, options?.());
    const folder = data.folders[name];
    recreate(folder);
    const { next, merged } = await preview(data);
    assert.deepEqual([next, merged], ['continue', [name]]);
    await assert.rejects(exportState(data), /has created these folders again/);

    assert.equal((await migrate(data)).isNew, false);
    const { id, finishedAt, report } = readIntent(data.dataDir);
    assert.deepEqual([id, readFence(folder).migration], [data.entry.id, id]);
    assert.deepEqual(fs.readdirSync(`${folder}.backup-0.8-${id}`), [`${NEW}.json`]);
    assert.ok(Date.now() - Date.parse(finishedAt) < 300_000);
    assert.equal(report.findings.byReason['merged-folder'], 1);
    assert.equal((await preview(data)).next, 'nothing');
  });

  test(`a deleted fence ${where} comes back, and an export goes to the same place without it`, async () => {
    const data = await createEnded(create, options?.());
    const folder = data.folders[name];
    fs.rmSync(folder);
    assert.deepEqual(await preview(data), { next: 'continue', id: data.entry.id, merged: [] });
    await migrate(data);
    assert.equal(readFence(folder).migration, data.entry.id);
    fs.rmSync(folder);
    const report = await exportState(data);
    assert.deepEqual([report.folders[name], report.sharedSessionsDir], [folder, undefined]);
    assert.equal(isFolder(folder), true);
  });
}

test('another data directory with the same sessions folder says that they are gone, and leaves the first one alone', async () => {
  const sessionsDir = path.join(newRoot(), 'shared');
  const first = await createEnded(createCase, { sessionsDir });
  const second = createCase(newRoot());
  second.folders.sessions = sessionsDir;
  const shared = { migration: first.entry.id, isBackupMissing: true };
  const seen = await preview(second);
  assert.deepEqual([seen.next, seen.sharedSessions, seen.counts.session], ['migrate', shared, 0]);
  const { entry } = await migrate(second);
  assert.deepEqual([entry.sharedSessions, entry.counts.session, entry.counts.task], [shared, 0, 1]);
  for (const data of [first, second]) assert.equal((await preview(data)).next, 'nothing');
  assert.equal(readFence(sessionsDir).migration, first.entry.id);
});
