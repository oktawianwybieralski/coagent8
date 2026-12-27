/** An export that is killed in the middle, or fails and cannot be taken back (#383). */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { interceptOperations, refusalOf } = require('../../helpers/disk-operations.cjs');
const { foldersOf } = require('../../helpers/legacy-folders.cjs');
const { startWorker } = require('../../helpers/worker.cjs');
const { assertCompletes, createMigrated, expectExport, isInUse } = require('../../helpers/export-case.cjs');
const { exportState, forEachOperation, isFolder } = require('../../helpers/migration-case.cjs');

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

test('a process that is killed after any operation loses nothing, and a repeated export completes, also in a copy and after a rename', async t => {
  const expected = await expectExport(path.join(tempDir, 'whole'));
  const { length } = await operationsOf(t, 'count');
  t.diagnostic(`${length} operations`);
  assert.ok(length > 40, 'the operations are seen');
  await forEach('kill', length, async (data, n) => {
    const worker = await startWorker(t, WORKER);
    await assert.rejects(worker.call('migrate', { ...data, isExport: true, killAfter: n }), /the worker ended/);
    // Also in a copy and after a rename; the next number needs the directory at its place.
    const [copy, renamed] = ['copy', 'renamed'].map(ending => {
      const dataDir = `${data.dataDir}-${ending}`;
      return { dataDir, folders: foldersOf(dataDir) };
    });
    fs.cpSync(data.dataDir, copy.dataDir, { recursive: true, preserveTimestamps: true });
    await assertCompletes(copy, expected, `killed after ${n}, copied`);
    fs.renameSync(data.dataDir, renamed.dataDir);
    await assertCompletes(renamed, expected, `killed after ${n}, renamed`);
  });
});

test('an export that cannot be taken back after a failure says so', async () => {
  const expected = await expectExport(path.join(tempDir, 'whole-refused'));
  const { data } = await createMigrated(path.join(tempDir, 'refused'));
  let isFailing = false;
  const restore = interceptOperations({
    before(operation) {
      const { name, target } = operation;
      isFailing ||= name === 'mkdir' && target.includes('.export-');
      if (isFailing && ['mkdir', 'commit'].includes(name)) throw refusalOf(operation, 'ENOSPC');
    },
  });
  const error = await exportState(data).then(
    () => undefined,
    err => err,
  );
  restore();
  assert.match(error.message, /could not be put in use again: .*Repeat the export/);
  assert.equal(isInUse(data.dataDir), false);
  assert.equal(isFolder(data.folders.delegations), false);
  await assertCompletes(data, expected, error.message);
});
