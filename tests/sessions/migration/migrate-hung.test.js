/** A migration whose process loses its leases in the middle (#383). */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { interceptOperations, refusalOf } = require('../../helpers/disk-operations.cjs');
const { startWorker } = require('../../helpers/worker.cjs');
const {
  assertMigrated,
  assertOneAuthority,
  contentsOf,
  createCase,
  expireLeases,
  forEachOperation,
  hasDatabase,
  migrate,
  readIntent,
  removeLeases,
  rowsOf,
} = require('../../helpers/migration-case.cjs');

const WORKER = path.join(__dirname, '../../fixtures/migration/migrate-worker.cjs');
const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent8-migrate-hung-'));
test.after(() => fs.rmSync(tempDir, { recursive: true, force: true, maxRetries: 5 }));

/**
 * Lets a process hang at operation `hangBefore`, completes the migration here, and lets the process go on: a file
 * operation it was about to do is then done, whatever the other one changed.
 */
async function assertHarmless(t, name, run, expected, sessionsDir) {
  const data = createCase(path.join(tempDir, name), { sessionsDir });
  const worker = await startWorker(t, WORKER);
  const answer = worker.call('migrate', { ...data, ...run });
  await worker.output(text => text.includes('hanging'));
  expireLeases(data);
  await migrate(data);
  worker.send('resume');
  const { error, isNew } = await answer;
  const message = `${name}: ${error ?? isNew}`;
  assertOneAuthority(data, message);
  await migrate(data);
  assertMigrated(data, expected, message);
}

test('a process that goes on after another one took over leaves one authority and loses nothing', async t => {
  const whole = createCase(path.join(tempDir, 'whole'));
  const contents = contentsOf(whole.folders);
  const { operations } = await (await startWorker(t, WORKER)).call('migrate', whole);
  const expected = { contents, rows: rowsOf(whole.dataDir) };
  // The first four take the first lease, and the commits all fill the same unpublished file.
  const steps = operations.filter(({ n, name }, index) => n > 4 && !(name === 'commit' && operations[index - 1].name === 'commit'));
  await forEachOperation(steps.length, i => assertHarmless(t, `hang-${steps[i - 1].n}`, { hangBefore: steps[i - 1].n }, expected));

  const failAt = operations.find(({ name, target }) => name === 'link' && target.endsWith('coagent8.db')).n;
  const undo = (await (await startWorker(t, WORKER)).call('migrate', { ...createCase(path.join(tempDir, 'undone')), failAt })).operations;
  assert.ok(undo.length > failAt + 10, 'the undo is seen');
  t.diagnostic(`${steps.length} operations of a migration, ${undo.length - failAt} of an undo`);
  await forEachOperation(undo.length - failAt, n => assertHarmless(t, `hang-undo-${n}`, { failAt, hangBefore: failAt + n }, expected));
});

test('that holds for a sessions folder outside the data directory, which only the migration that moved it may fence', async t => {
  const outside = name => path.join(tempDir, name, 'elsewhere', 'sessions');
  const create = name => createCase(path.join(tempDir, name), { sessionsDir: outside(name) });
  const whole = create('whole-outside');
  const contents = contentsOf(whole.folders);
  const { operations } = await (await startWorker(t, WORKER)).call('migrate', whole);
  const expected = { contents, rows: rowsOf(whole.dataDir) };
  const failAt = operations.find(({ name, target }) => name === 'link' && target.endsWith('coagent8.db')).n;
  const undo = (await (await startWorker(t, WORKER)).call('migrate', { ...create('undone-outside'), failAt })).operations;
  const isOfSessions = ({ target }) => target.includes('elsewhere') && !target.includes('.lease');
  const runs = [
    ...operations.filter(isOfSessions).map(({ n }) => ({ hangBefore: n })),
    ...undo.filter(operation => operation.n > failAt && isOfSessions(operation)).map(({ n }) => ({ failAt, hangBefore: n })),
  ];
  t.diagnostic(`${runs.length} operations`);
  assert.ok(runs.length >= 8);
  await forEachOperation(runs.length, i => assertHarmless(t, `outside-${i}`, runs[i - 1], expected, outside(`outside-${i}`)));
});

/** Migrates while both leases are lost right before an operation to nobody; `failAt` makes it an undo, as in the worker. */
async function migrateLosing(data, loseBefore, failAt) {
  let count = 0;
  let publishedAt;
  const restore = interceptOperations({
    before(operation) {
      count = operation.n;
      if (operation.name === 'link' && operation.target.endsWith('coagent8.db')) publishedAt ??= operation.n;
      if (operation.n === loseBefore) removeLeases(data);
      if (operation.n === failAt) throw refusalOf(operation, 'ENOSPC');
    },
  });
  try {
    const error = await migrate(data).then(
      () => undefined,
      err => err,
    );
    return { count, publishedAt, error };
  } finally {
    restore();
  }
}

test('a process that lost both leases to nobody leaves its migration to the next call, or finishes a published one', async t => {
  const whole = createCase(path.join(tempDir, 'whole-lost'));
  const contents = contentsOf(whole.folders);
  const { count, publishedAt } = await migrateLosing(whole, Infinity);
  const expected = { contents, rows: rowsOf(whole.dataDir) };
  const undo = await migrateLosing(createCase(path.join(tempDir, 'undone-lost')), Infinity, publishedAt);
  const runs = [
    ...Array.from({ length: count }, (_, i) => [i + 1]),
    ...Array.from({ length: undo.count - publishedAt }, (_, i) => [publishedAt + i + 1, publishedAt]),
  ];
  let unfinished = 0;
  for (const [loseBefore, failAt] of runs) {
    const data = createCase(path.join(tempDir, `lost-${loseBefore}-${failAt ?? 'whole'}`));
    const { error } = await migrateLosing(data, loseBefore, failAt);
    const message = `lost before ${loseBefore}, refused ${failAt}: ${error?.stack}`;
    assertOneAuthority(data, message);
    assert.equal(hasDatabase(data.dataDir), !error, message);
    if (error && !failAt) {
      assert.equal(error.name, 'LeaseLostError', message);
      if (fs.existsSync(path.join(data.dataDir, 'migration.json'))) {
        unfinished++;
        assert.equal(readIntent(data.dataDir).state, 'intent', message);
      }
    }
    await migrate(data);
    assertMigrated(data, expected, message);
  }
  t.diagnostic(`${runs.length} operations, ${unfinished} times the next call went on`);
  assert.ok(unfinished > 10);
});
