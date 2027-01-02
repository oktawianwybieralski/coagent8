/** An export in which the system keeps refusing any one of the operations (#383). */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { assertCompletes, assertExportRefusalsHarmless, createMigrated, expectExport, isInUse } = require('../../helpers/export-case.cjs');
const { exportState, namesIn, readFence, readIntent, rowsOf } = require('../../helpers/migration-case.cjs');

// The real path, which the error names: macOS links the temporary folder, Windows gives short names.
const tempDir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'coagent8-export-refused-')));
test.after(() => fs.rmSync(tempDir, { recursive: true, force: true, maxRetries: 5 }));

const isSame = (operation, first) => first?.name === operation.name && first.target === operation.target;

test('an operation that stays refused leaves the database in use, or a repeated export completes', async t => {
  const usable = await assertExportRefusalsHarmless(
    t,
    tempDir,
    'EPERM',
    n => (operation, first) => operation.n === n || isSame(operation, first),
    { refusedMs: 60 },
  );
  assert.ok(usable > 10);
});

test('an activity folder that cannot be read ends the export with nothing changed, until it can be read (#464)', async () => {
  const root = path.join(tempDir, 'activity');
  const expected = await expectExport(path.join(root, 'whole'));
  const { data } = await createMigrated(path.join(root, 'case'));
  const { dataDir, folders } = data;
  const activity = path.join(dataDir, 'activity');
  const stateOf = () => ({
    names: namesIn(dataDir),
    intent: readIntent(dataDir),
    fences: Object.values(folders).map(readFence),
    rows: rowsOf(dataDir),
  });
  // A file in its place: every system refuses to list it, also for root.
  fs.writeFileSync(activity, '');
  const before = stateOf();
  await assert.rejects(exportState(data), error => {
    assert.ok(error.message.includes(activity), error.message);
    assert.equal(error.cause.syscall, 'scandir');
    return true;
  });
  assert.equal(isInUse(dataDir), true);
  assert.deepEqual(stateOf(), before);

  fs.rmSync(activity);
  const { isExported } = await assertCompletes(data, expected, 'once the folder can be read');
  assert.equal(isExported, false, 'the refused call exported nothing');
});
