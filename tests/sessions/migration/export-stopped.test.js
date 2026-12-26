/** An export whose process is killed, or hangs until another one took over, at any operation (#383). */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { startWorker } = require('../../helpers/worker.cjs');
const { assertCompletes, createMigrated, expectExport, temporaryIn } = require('../../helpers/export-case.cjs');
const { expireLeases, exportState, forEachOperation, readIntent } = require('../../helpers/migration-case.cjs');

const WORKER = path.join(__dirname, '../../fixtures/migration/migrate-worker.cjs');

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent8-export-stopped-'));
test.after(() => fs.rmSync(tempDir, { recursive: true, force: true, maxRetries: 5 }));

const LANES = 3;

/** Runs `check` for each number with a data directory that is free, since several run at once. */
async function forEach(name, count, check) {
  const free = [];
  for (let lane = 1; lane <= LANES; lane++) free.push(await createMigrated(path.join(tempDir, `${name}-${lane}`)));
  await forEachOperation(count, async n => {
    const lane = free.pop();
    lane.reset();
    await check(lane.data, n);
    free.push(lane);
  });
}

async function operationsOf(t, name, run) {
  const { data } = await createMigrated(path.join(tempDir, name));
  return (await (await startWorker(t, WORKER)).call('migrate', { ...data, isExport: true, ...run })).operations;
}

test('a process that is killed after any operation loses nothing, and a repeated export completes', async t => {
  const expected = await expectExport(path.join(tempDir, 'whole'));
  const { length } = await operationsOf(t, 'count');
  t.diagnostic(`${length} operations`);
  assert.ok(length > 40, 'the operations are seen');
  await forEach('kill', length, async (data, n) => {
    const worker = await startWorker(t, WORKER);
    await assert.rejects(worker.call('migrate', { ...data, isExport: true, killAfter: n }), /the worker ended/);
    await assertCompletes(data, expected, `killed after ${n}`);
  });
});

test('a process that goes on after another one took over changes nothing more', async t => {
  const expected = await expectExport(path.join(tempDir, 'whole-hung'));
  const operations = await operationsOf(t, 'count-hung');
  // Before the fifth there is no lease to lose, and the files are all written in the same way.
  const steps = operations.filter(
    ({ n, target }, index) => n > 4 && !(index && /export-.*json/.test(target) && /export-.*json/.test(operations[index - 1].target)),
  );
  // The undo that a refusal of the first fence's removal causes.
  const failAt = operations.find(({ name }) => name === 'unlink').n;
  const undo = (await operationsOf(t, 'count-undo', { failAt })).filter(({ n, name }) => n > failAt && name !== 'unlink');
  const runs = [...steps.map(({ n }) => ({ hangBefore: n })), ...undo.map(({ n }) => ({ failAt, hangBefore: n }))];
  t.diagnostic(`${steps.length} operations of an export, ${undo.length} of an undo`);
  assert.ok(undo.length > 3);
  await forEach('hung', runs.length, async (data, i) => {
    const run = runs[i - 1];
    const worker = await startWorker(t, WORKER);
    const answer = worker.call('migrate', { ...data, isExport: true, ...run });
    await worker.output(text => text.includes('hanging'));
    expireLeases(data);
    await exportState(data).catch(err => assert.match(err.message, /already exported/));
    worker.send('resume');
    const { error } = await answer;
    if (readIntent(data.dataDir).state === 'exported')
      assert.deepEqual(temporaryIn(data.dataDir), [], `${JSON.stringify(run)}: nothing is left`);
    await assertCompletes(data, expected, `${JSON.stringify(run)}: ${error}`);
  });
});
