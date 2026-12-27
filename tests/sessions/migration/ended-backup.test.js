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
  exportState,
  isFolder,
  migrate,
  readFence,
  readIntent,
  rowsOf,
  writeOld,
} = require('../../helpers/migration-case.cjs');

// The real path: on macOS the temporary folder is behind a link.
const tempDir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'coagent8-ended-backup-')));
test.after(() => fs.rmSync(tempDir, { recursive: true, force: true, maxRetries: 5 }));

let cases = 0;
const newRoot = () => path.join(tempDir, `case-${++cases}`);
const NEW = `syn_sess_${'e'.repeat(24)}`;
const LONG_AGO = '2020-01-01T00:00:00.000Z';

/** A migrated case from which the backups are gone, as from the eighth day on. */
async function createEnded() {
  const data = createCase(newRoot());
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
  assert.deepEqual([isNew, entry.counts], [true, data.entry.counts]);
  assert.deepEqual(
    rowsOf(data.dataDir).sessions.map(({ handle }) => handle),
    sessions.map(({ handle }) => handle),
  );
});

for (const name of ['sessions', 'delegations']) {
  test(`a folder ${name} that 0.8 made again gets a fence and a backup with a period of its own`, async () => {
    const data = await createEnded();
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

  test(`a deleted fence of ${name} comes back, and an export goes to the same place without it`, async () => {
    const data = await createEnded();
    const folder = data.folders[name];
    fs.rmSync(folder);
    assert.deepEqual(await preview(data), { next: 'continue', id: data.entry.id, merged: [], others: [] });
    await migrate(data);
    assert.equal(readFence(folder).migration, data.entry.id);
    fs.rmSync(folder);
    await exportState(data);
    assert.equal(isFolder(folder), true);
  });
}

test('a folder that 0.8 makes again while the export waits for running work is refused too', async t => {
  const data = await createEnded();
  const { dataDir, folders } = data;
  fs.rmSync(folders.sessions);
  const activity = path.join(dataDir, 'activity');
  const { readdirSync } = fs;
  let isCreated = false;
  t.mock.method(fs, 'readdirSync', (folder, ...rest) => {
    if (String(folder) === activity && !isCreated) {
      isCreated = true;
      writeOld(path.join(folders.sessions, `${NEW}.json`), JSON.stringify(sessionRecord({ sessionHandle: NEW })));
    }
    return readdirSync(folder, ...rest);
  });
  await assert.rejects(exportState(data), /has created these folders again/);
  assert.equal(isCreated, true);
  assert.equal(readIntent(dataDir).state, 'done');
  assert.equal((await preview(data)).next, 'continue', 'the database is in use');
});
