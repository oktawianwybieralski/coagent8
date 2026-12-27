/** A migration that is killed after any of its operations, or of its undo, goes on with the next call (#383). */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { foldersOf } = require('../../helpers/legacy-folders.cjs');
const { startWorker } = require('../../helpers/worker.cjs');
const {
  assertMigrated,
  assertOneAuthority,
  contentsOf,
  createCase,
  forEachOperation,
  migrate,
  readIntent,
  rowsOf,
} = require('../../helpers/migration-case.cjs');

const WORKER = path.join(__dirname, '../../fixtures/migration/migrate-worker.cjs');
// The real path: on macOS the temporary folder is behind a link.
const tempDir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'coagent8-migrate-kill-')));
test.after(() => fs.rmSync(tempDir, { recursive: true, force: true, maxRetries: 5 }));

async function assertRecovers(t, name, run, expected) {
  const data = createCase(path.join(tempDir, name));
  const worker = await startWorker(t, WORKER);
  await assert.rejects(worker.call('migrate', { ...data, ...run }), /the worker ended/, name);
  assertOneAuthority(data, name);
  // A copy and the renamed directory each have everything they need with them.
  const [copy, renamed] = ['copy', 'renamed'].map(ending => {
    const dataDir = `${data.dataDir}-${ending}`;
    return { dataDir, folders: foldersOf(dataDir) };
  });
  fs.cpSync(data.dataDir, copy.dataDir, { recursive: true, preserveTimestamps: true });
  await migrate(copy, { bounds: { quietMs: 0 } });
  assert.deepEqual([readIntent(copy.dataDir).state, rowsOf(copy.dataDir)], ['done', expected.rows], `${name} copied`);
  assertOneAuthority(copy, `${name} copied`);
  fs.renameSync(data.dataDir, renamed.dataDir);
  await migrate(renamed);
  assertMigrated(renamed, expected, `${name} renamed`);
}

test('a process that is killed after any operation loses nothing, and the next call completes, also in a copy and after a rename', async t => {
  const whole = createCase(path.join(tempDir, 'whole'));
  const contents = contentsOf(whole.folders);
  const { operations } = await (await startWorker(t, WORKER)).call('migrate', whole);
  const expected = { contents, rows: rowsOf(whole.dataDir) };
  t.diagnostic(`${operations.length} operations`);
  assert.ok(operations.length > 40, 'the operations are seen');
  await forEachOperation(operations.length, n => assertRecovers(t, `kill-${n}`, { killAfter: n }, expected));
});

test('a process that is killed after any operation of its undo loses nothing either', async t => {
  const whole = createCase(path.join(tempDir, 'whole-undo'));
  const contents = contentsOf(whole.folders);
  await migrate(whole);
  const expected = { contents, rows: rowsOf(whole.dataDir) };
  // Without a failure the numbers are always the same: the publication is the link of the database.
  const plain = await (await startWorker(t, WORKER)).call('migrate', createCase(path.join(tempDir, 'plain')));
  const failAt = plain.operations.find(({ name, target }) => name === 'link' && target.endsWith('coagent8.db')).n;
  const undone = createCase(path.join(tempDir, 'undone'));
  const { operations, error } = await (await startWorker(t, WORKER)).call('migrate', { ...undone, failAt });
  assert.match(error, /no space left/);
  assert.deepEqual(contentsOf(undone.folders), contents);
  t.diagnostic(`${operations.length - failAt} operations`);
  await forEachOperation(operations.length - failAt, n => assertRecovers(t, `kill-undo-${n}`, { failAt, killAfter: failAt + n }, expected));
});
