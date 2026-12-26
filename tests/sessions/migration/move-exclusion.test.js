/** A migration or an export while another process is in the middle of one (#383). */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { assertCompletes, createMigrated, expectExport, isInUse } = require('../../helpers/export-case.cjs');
const { startWorker } = require('../../helpers/worker.cjs');
const {
  assertMigrated,
  contentsOf,
  createCase,
  exportState,
  forEachOperation,
  migrate,
  rowsOf,
} = require('../../helpers/migration-case.cjs');

const WORKER = path.join(__dirname, '../../fixtures/migration/migrate-worker.cjs');
// The real path, which the migration records: on macOS the temporary folder is behind a link.
const tempDir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'coagent8-move-exclusion-')));
test.after(() => fs.rmSync(tempDir, { recursive: true, force: true, maxRetries: 5 }));

/** Names and contents. The lock files are not opened: this process must not close them. SQLite notes readers in `-shm`. */
const stateOf = ({ dataDir }) =>
  Object.fromEntries(
    fs
      .readdirSync(dataDir, { recursive: true, withFileTypes: true })
      .filter(entry => entry.isFile() && !/\.lock$|-shm$/.test(entry.name))
      .map(entry => path.join(entry.parentPath, entry.name))
      .sort()
      .map(file => [file, fs.readFileSync(file, 'base64')]),
  );

/** Some operations of the file system from the first to the last after both locks are held; a name `.tmp.` that is removed at the end changes no state. */
function pointsOf(operations, from = 0) {
  const isStep = ({ n, name, target }) =>
    n > Math.max(from, 2) && !['commit', 'checkpoint'].includes(name) && !(name === 'rm' && target.includes('.tmp.'));
  const steps = operations.filter(isStep);
  return [0, 0.25, 0.5, 0.75, 1].map(part => steps[Math.round(part * (steps.length - 1))]);
}

/** Lets a process hang before an operation, and asserts that nobody else gets in; then it goes on or is killed. */
async function assertExcludes(t, data, run, isKilled) {
  const worker = await startWorker(t, WORKER);
  const answer = worker.call('migrate', { ...data, ...run });
  answer.catch(() => {}); // The end of a killed one.
  await worker.output(text => text.includes('hanging'));
  const before = stateOf(data);
  const isBusy = { code: 'SESSION_BUSY', message: /still moves the data/ };
  const others = { bounds: { lockMs: 150 } };
  await assert.rejects(exportState(data, others), isBusy);
  // The end of an undone export: the database is in use again, and a migration has nothing to do.
  if (run.failAt && run.isExport && isInUse(data.dataDir)) assert.equal((await migrate(data, others)).isNew, false);
  else await assert.rejects(migrate(data, others), isBusy);
  assert.deepEqual(stateOf(data), before);
  if (isKilled) return worker.kill();
  worker.send('resume');
  return answer;
}

/** For a call that finds the locks free: it fails when somebody still holds one. */
const AT_ONCE = { bounds: { lockMs: 1000 } };

async function operationsOf(t, data, run) {
  return (await (await startWorker(t, WORKER)).call('migrate', { ...data, ...run })).operations;
}

test('nobody gets into a running migration or its undo, and after a kill the next call completes', async t => {
  const whole = createCase(path.join(tempDir, 'whole'));
  const contents = contentsOf(whole.folders);
  const operations = await operationsOf(t, whole, {});
  const expected = { contents, rows: rowsOf(whole.dataDir) };
  const failAt = operations.find(({ name, target }) => name === 'link' && target.endsWith('coagent8.db')).n;
  const undo = await operationsOf(t, createCase(path.join(tempDir, 'undone')), { failAt });
  const runs = [
    ...pointsOf(operations).map(({ n }) => ({ hangBefore: n })),
    ...pointsOf(undo, failAt).map(({ n }) => ({ failAt, hangBefore: n })),
  ];
  await forEachOperation(runs.length * 2, async i => {
    const run = runs[(i - 1) >> 1];
    const isKilled = i % 2 === 0;
    const data = createCase(path.join(tempDir, `migrate-${i}`));
    const message = `${JSON.stringify(run)} ${isKilled}`;
    const answer = await assertExcludes(t, data, run, isKilled);
    if (!isKilled && run.failAt) {
      assert.match(answer.error, /no space left/, message);
      assert.deepEqual(contentsOf(data.folders), contents, message);
    } else if (!isKilled) {
      assert.equal(answer.isNew, true, message);
    }
    await migrate(data, AT_ONCE);
    assertMigrated(data, expected, message);
  });
});

test('nobody gets into a running export or its undo, and after a kill the next call completes', async t => {
  const expected = await expectExport(path.join(tempDir, 'whole-export'));
  const { data: counted, reset } = await createMigrated(path.join(tempDir, 'counted'));
  const operations = await operationsOf(t, counted, { isExport: true });
  const failAt = operations.find(({ name }) => name === 'unlink').n;
  reset();
  const undo = await operationsOf(t, counted, { isExport: true, failAt });
  const runs = [
    ...pointsOf(operations).map(({ n }) => ({ isExport: true, hangBefore: n })),
    ...pointsOf(undo, failAt).map(({ n }) => ({ isExport: true, failAt, hangBefore: n })),
  ];
  await forEachOperation(runs.length * 2, async i => {
    const run = runs[(i - 1) >> 1];
    const isKilled = i % 2 === 0;
    const { data } = await createMigrated(path.join(tempDir, `export-${i}`));
    const message = `${JSON.stringify(run)} ${isKilled}`;
    const answer = await assertExcludes(t, data, run, isKilled);
    if (!isKilled) assert.equal(answer.error !== undefined, run.failAt !== undefined, `${message} ${answer.error}`);
    const { isUsable } = await assertCompletes(data, expected, message);
    if (!isKilled) assert.equal(isUsable, run.failAt !== undefined, message);
  });
});
