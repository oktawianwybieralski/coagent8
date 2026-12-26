/** A migration that is killed after any of its operations, or of its undo, goes on with the next call (#383). */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { startWorker } = require('../../helpers/worker.cjs');
const {
  assertMigrated,
  assertOneAuthority,
  contentsOf,
  createCase,
  createLinkedCase,
  forEachOperation,
  migrate,
  rowsOf,
} = require('../../helpers/migration-case.cjs');

const WORKER = path.join(__dirname, '../../fixtures/migration/migrate-worker.cjs');
// The real path, which the migration records: on macOS the temporary folder is behind a link.
const tempDir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'coagent8-migrate-kill-')));
test.after(() => fs.rmSync(tempDir, { recursive: true, force: true, maxRetries: 5 }));

async function assertRecovers(t, name, run, expected, create = createCase) {
  const data = create(path.join(tempDir, name));
  const worker = await startWorker(t, WORKER);
  await assert.rejects(worker.call('migrate', { ...data, ...run }), /the worker ended/, name);
  assertOneAuthority(data, name);
  await migrate(data);
  assertMigrated(data, expected, name);
}

test('a process that is killed after any operation loses nothing, and the next call completes', async t => {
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

test('a process that is killed while the folder of the tasks is a link loses nothing, and the next call completes', async t => {
  const whole = createLinkedCase(path.join(tempDir, 'whole-linked'));
  const contents = contentsOf(whole.folders);
  const { operations, error } = await (await startWorker(t, WORKER)).call('migrate', whole);
  assert.equal(error, undefined);
  const expected = { contents, rows: rowsOf(whole.dataDir) };
  await forEachOperation(operations.length, n => assertRecovers(t, `kill-linked-${n}`, { killAfter: n }, expected, createLinkedCase));
});
