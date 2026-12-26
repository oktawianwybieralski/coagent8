/** A process that hung until another one took over its leases, before any of its operations (#383). */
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
  expireLeases,
  forEachOperation,
  migrate,
  rowsOf,
} = require('../../helpers/migration-case.cjs');

const WORKER = path.join(__dirname, '../../fixtures/migration/migrate-worker.cjs');
const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent8-migrate-hung-'));
test.after(() => fs.rmSync(tempDir, { recursive: true, force: true, maxRetries: 5 }));

/**
 * Lets a process hang before operation `hangBefore`, completes the migration here, and lets the process go
 * on: the operation it was about to do is then done, whatever the other one changed.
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
  // The first four are done before there is a lease to lose, and the commits all fill the same unpublished file.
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
