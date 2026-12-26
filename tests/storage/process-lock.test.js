/** The lock that the operating system holds for a process (#383). */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { ToolError } = require('../../src/contracts/error.ts');
const { LockTimeoutError } = require('../../src/storage/lock.ts');
const { withProcessLock } = require('../../src/storage/process-lock.ts');
const { startWorker, startWorkers } = require('../helpers/worker.cjs');

const WORKER = path.join(__dirname, '../helpers/lock-worker.cjs');
const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent8 process-lock #1%41-'));
test.after(() => fs.rmSync(tempDir, { recursive: true, force: true, maxRetries: 5 }));

let cases = 0;
const newFile = () => path.join(tempDir, `case-${++cases}`, 'some.lock');
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));

/** The lock file is alone in its folder, and empty. It is not opened: that would end the locks of this process. */
function assertEmpty(file) {
  assert.deepEqual(fs.readdirSync(path.dirname(file)), [path.basename(file)]);
  assert.equal(fs.statSync(file).size, 0);
}

test('calls in one process run one after another, and give the result or the error of the section', async () => {
  const file = newFile();
  let running = 0;
  const seen = [];
  const section = async n => {
    assert.equal(++running, 1);
    await pause(5);
    assertEmpty(file);
    running--;
    seen.push(n);
    if (n === 3) throw new Error('of the section');
    return n;
  };
  const results = await Promise.allSettled([1, 2, 3, 4, 5].map(n => withProcessLock(file, () => section(n), { timeoutMs: 20_000 })));
  assert.deepEqual(
    results.map(({ value, reason }) => value ?? reason.message),
    [1, 2, 'of the section', 4, 5],
  );
  assert.deepEqual(seen.sort(), [1, 2, 3, 4, 5]);
  assertEmpty(file);
});

test('processes exclude each other', async t => {
  const file = newFile();
  const counter = path.join(tempDir, 'counter');
  fs.writeFileSync(counter, '0');
  const workers = await startWorkers(t, WORKER, 4);
  await Promise.all(workers.map(worker => worker.call('count', { file, counter, times: 10 })));
  assert.equal(fs.readFileSync(counter, 'utf8'), '40');
  assertEmpty(file);
});

test('a wait ends with the timeout or the cancellation, leaves the event loop running, and the section does not run', async t => {
  const file = newFile();
  const worker = await startWorker(t, WORKER);
  await worker.call('hold', { file });
  const section = () => assert.fail('the section ran');
  let turns = 0;
  const timer = setInterval(() => turns++, 1);
  await assert.rejects(withProcessLock(file, section, { timeoutMs: 600 }), LockTimeoutError);
  clearInterval(timer);
  assert.ok(turns >= 5, `${turns} turns`);

  const controller = new AbortController();
  setTimeout(() => controller.abort(), 50);
  const isAborted = err => err instanceof ToolError && err.code === 'ABORTED';
  await assert.rejects(withProcessLock(file, section, { timeoutMs: 20_000, abortSignal: controller.signal }), isAborted);
  await assert.rejects(withProcessLock(newFile(), section, { abortSignal: controller.signal }), isAborted);

  const waiting = withProcessLock(file, async () => 'free', { timeoutMs: 20_000 });
  worker.send('release');
  assert.equal(await waiting, 'free');
  assertEmpty(file);
});

test('a process that is stopped keeps its lock, and one that is killed frees it', async t => {
  const file = newFile();
  const worker = await startWorker(t, WORKER);
  await worker.call('hold', { file });
  await worker.call('block', { ms: 60_000 });
  // What a lease goes by: the time of its file.
  fs.utimesSync(file, new Date(0), new Date(0));
  const section = async () => 'free';
  await assert.rejects(withProcessLock(file, section, { timeoutMs: 1000 }), LockTimeoutError);
  await worker.kill();
  assertEmpty(file);
  assert.equal(await withProcessLock(file, section, { timeoutMs: 1000 }), 'free');
  assertEmpty(file);
});

test('a file that the system refuses is an error that names it, before the section runs', async t => {
  const section = () => assert.fail('the section ran');
  const refuses = file =>
    assert.rejects(withProcessLock(file, section), err => {
      assert.equal(err.code, 'PROCESS_ERROR');
      assert.ok(err.message.includes(`"${file}"`), err.message);
      return true;
    });
  const folder = newFile();
  fs.mkdirSync(folder, { recursive: true });
  await refuses(folder);
  await refuses(path.join(WORKER, 'some.lock'));

  await t.test('also one that can only be read, where SQLite would exclude nobody', { skip: process.getuid?.() === 0 }, async () => {
    const file = newFile();
    fs.mkdirSync(path.dirname(file));
    fs.writeFileSync(file, '', { mode: 0o444 });
    await refuses(file);
    fs.chmodSync(file, 0o600);
  });
});
