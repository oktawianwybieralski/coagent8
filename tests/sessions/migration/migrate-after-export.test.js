/** A migration after an export that stops anywhere: the data is not taken back unasked, and nothing is lost (#473). */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { previewMigration } = require('../../../src/sessions/migration/preview.ts');
const { NEEDS_SPACE, interceptOperations, refusalOf } = require('../../helpers/disk-operations.cjs');
const { diskState, foldersOf } = require('../../helpers/legacy-folders.cjs');
const { startWorker } = require('../../helpers/worker.cjs');
const {
  contentsOf,
  createCase,
  exportState,
  forEachOperation,
  hasDatabase,
  isFolder,
  migrate,
  readIntent,
  rowsOf,
} = require('../../helpers/migration-case.cjs');

const WORKER = path.join(__dirname, '../../helpers/after-export-worker.cjs');
// The real path, which the migration records: on macOS the temporary folder is behind a link.
const tempDir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'coagent8-after-export-')));
test.after(() => fs.rmSync(tempDir, { recursive: true, force: true, maxRetries: 5 }));

async function createExported(name) {
  const data = createCase(path.join(tempDir, name));
  await migrate(data);
  const rows = rowsOf(data.dataDir);
  await exportState(data);
  return { data, rows, contents: contentsOf(data.folders) };
}

/** Asserts what a call finds after an interruption. Returns whether the directory still counts as exported. */
async function assertGoesOn({ data, rows, contents }, message) {
  const { dataDir, folders } = data;
  const isUntouched = !hasDatabase(dataDir) && Object.values(folders).every(isFolder);
  if (isUntouched) {
    await assert.rejects(migrate(data), /does not take it back by itself.*run 'coagent8 data migrate --apply --data-dir="[^"]+"'/, message);
    await assert.rejects(exportState(data), /was already exported/, message);
    assert.equal((await previewMigration(dataDir, folders.sessions)).next, 'exported', message);
    assert.deepEqual(contentsOf(folders), contents, message);
    await migrate(data, { isAfterExport: true });
  } else await migrate(data);
  assert.equal(readIntent(dataDir).state, 'done', message);
  const stored = rowsOf(dataDir);
  assert.deepEqual(stored.sessions, rows.sessions, message);
  for (const [table, { length }] of Object.entries(rows)) assert.equal(stored[table].length, length, `${message}: ${table}`);
  return isUntouched;
}

/** Asserts that a begun migration is refused, and changes nothing, while its data directory is at another place. */
async function assertRefusedElsewhere({ dataDir }, message) {
  const moved = `${dataDir}-moved`;
  fs.renameSync(dataDir, moved);
  const before = diskState(moved);
  const data = { dataDir: moved, folders: foldersOf(moved) };
  for (const isAfterExport of [true, false]) {
    await assert.rejects(migrate(data, { isAfterExport }), /was interrupted while .* Move the directory back there/, message);
  }
  const { next, error } = await previewMigration(moved, data.folders.sessions);
  assert.equal(next, 'refused', message);
  assert.match(error.message, /Move the directory back there/, message);
  assert.deepEqual(diskState(moved), before, message);
  fs.renameSync(moved, dataDir);
}

test('a process that is killed after any operation, also when the data directory is moved then', async t => {
  const { data: whole } = await createExported('whole');
  const { operations, error } = await (await startWorker(t, WORKER)).call('migrate', whole);
  assert.equal(error, undefined);
  let untouched = 0;
  let refused = 0;
  await forEachOperation(operations.length, async n => {
    const exported = await createExported(`kill-${n}`);
    await assert.rejects((await startWorker(t, WORKER)).call('migrate', { ...exported.data, killAfter: n }), /the worker ended/);
    if (readIntent(exported.data.dataDir).state === 'intent') {
      await assertRefusedElsewhere(exported.data, `killed after ${n}`);
      refused++;
    }
    if (await assertGoesOn(exported, `killed after ${n}`)) untouched++;
  });
  t.diagnostic(`${operations.length} operations, ${untouched} times still exported, ${refused} times refused elsewhere`);
  assert.ok(refused > 10);
  assert.ok(untouched > 1 && untouched < operations.length);
});

test('a foreign file in place of a folder does not hide that the data was exported', async () => {
  const { data } = await createExported('foreign');
  const file = path.join(data.dataDir, 'migration.json');
  const previous = readIntent(data.dataDir);
  // What an undo leaves when the disk is too full to write the state back.
  fs.writeFileSync(file, JSON.stringify({ ...previous, id: 'begun', state: 'intent', exportedAt: undefined, previous }));
  fs.rmSync(data.folders.history, { recursive: true });
  fs.writeFileSync(data.folders.history, 'mine');
  await assert.rejects(migrate(data), /does not take it back by itself/);
});

test('a disk that is full from any operation on, also when the state is to be written back', async t => {
  let count = 0;
  let kept = 0;
  for (let n = 0; n <= count; n++) {
    const exported = await createExported(`full-${n}`);
    let first;
    const restore = interceptOperations({
      before(operation) {
        if (n === 0) count = operation.n;
        if (!n || operation.n < n || !NEEDS_SPACE.has(operation.name)) return;
        first ??= operation;
        throw refusalOf(operation, 'ENOSPC');
      },
    });
    const error = await migrate(exported.data, { isAfterExport: true }).catch(err => err);
    restore();
    const message = `${n} ${first?.name} ${first?.target}: ${error?.stack}`;
    const isLeft = readIntent(exported.data.dataDir).state === 'intent';
    const isUntouched = await assertGoesOn(exported, message);
    if (!isLeft || !isUntouched) continue;
    kept++;
    assert.match(error.message, /migration\.json could not be restored: .*the files are in the old folders\./, message);
    assert.doesNotMatch(error.message, /backup/, message);
  }
  t.diagnostic(`${count} operations, ${kept} times migration.json could not be written back`);
  assert.ok(kept > 10);
});
