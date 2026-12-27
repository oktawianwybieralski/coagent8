require('../helpers/open-state.cjs');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// #235: the time of a root across clock changes, with the wall clock and the host's monotonic clock injected.

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent8 root clock-'));
process.env.coagent8_DIR = path.join(tempDir, 'data');
const {
  createRoot,
  endRootTask,
  readRoot,
  reserveRootCall,
  reserveRootTask,
  rootNow,
  rootRunningMs,
  touchRootTask,
} = require('../../src/sessions/roots.ts');
const { editRecord, storedRecord } = require('../helpers/records.cjs');

test.after(() => fs.rmSync(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }));

const A = `task_${'a'.repeat(32)}`;
const B = `task_${'b'.repeat(32)}`;
const HOUR = 3600_000;

/** Both clocks, standing still between the calls that move them. */
function clocks(t) {
  const real = { now: Date.now, hrtime: process.hrtime.bigint };
  let wall = real.now();
  let monotonic = 500_000_000;
  Date.now = () => wall;
  process.hrtime.bigint = () => BigInt(monotonic) * 1_000_000n;
  t.after(() => {
    Date.now = real.now;
    process.hrtime.bigint = real.hrtime;
  });
  return {
    run(ms) {
      wall += ms;
      monotonic += ms;
    },
    stepWall: ms => (wall += ms),
    bootAt: ms => (monotonic = ms),
  };
}

const newRoot = (maxMinutes = 10) => createRoot({ maxMinutes, graceMinutes: 0, maxConcurrent: 4, maxCalls: 100 });
const used = root => rootRunningMs(readRoot(root.rootHandle));
/** Changes the stored record as another server, or an older version, left it. */
const rewrite = (root, change) => editRecord(root.rootHandle, change);

for (const [size, step] of [
  ['small', -30_000],
  ['large', -HOUR],
]) {
  test(`a ${size} backward step gives a concurrent reservation exactly the time the running task left`, async t => {
    const clock = clocks(t);
    const root = await newRoot(1);
    await reserveRootTask(root.rootHandle, { taskHandle: A });
    clock.run(50_000);
    clock.stepWall(step);
    assert.equal(used(root), 50_000, 'a report between two writes shows it too');
    const second = await reserveRootTask(root.rootHandle, { taskHandle: B });
    assert.equal(second.remainingMs, 10_000);
    clock.run(5000);
    await endRootTask(root.rootHandle, A, 55_000);
    await endRootTask(root.rootHandle, B, 5000);
    assert.equal(used(root), 55_000, 'the step adds nothing');
  });
}

test('backward steps of a few milliseconds add no time, however many there are', async t => {
  const clock = clocks(t);
  const root = await newRoot();
  await reserveRootTask(root.rootHandle, { taskHandle: A });
  for (let step = 0; step < 20; step++) {
    clock.stepWall(-5);
    await reserveRootCall(root.rootHandle);
    clock.run(1000);
    await touchRootTask(root.rootHandle);
  }
  assert.equal(used(root), 20_000);
});

test('a forward step counts as running time, and taking it back hides no later time', async t => {
  const clock = clocks(t);
  const root = await newRoot(120);
  await reserveRootTask(root.rootHandle, { taskHandle: A });
  clock.run(1000);
  clock.stepWall(HOUR);
  await touchRootTask(root.rootHandle);
  assert.equal(used(root), HOUR + 1000);
  clock.run(1000);
  clock.stepWall(-HOUR);
  await touchRootTask(root.rootHandle);
  assert.equal(used(root), HOUR + 2000);
});

for (const [reason, reboot] of [
  ['a lower monotonic value', (clock, _root) => clock.bootAt(10_000)],
  ['another boot id', (_clock, root) => rewrite(root, record => (record.hostClock.bootId = 'another-boot'))],
  ['a record from before the reading', (_clock, root) => rewrite(root, record => delete record.hostClock)],
]) {
  test(`${reason} falls back to the wall clock, which charges a clock set back a full note interval`, async t => {
    const clock = clocks(t);
    const root = await newRoot();
    await reserveRootTask(root.rootHandle, { taskHandle: A });
    clock.run(1000);
    await touchRootTask(root.rootHandle);
    clock.stepWall(-5);
    reboot(clock, root);
    await reserveRootCall(root.rootHandle);
    assert.equal(used(root), 61_000);
    // The write stored a reading of this boot, so the next step is seen through.
    clock.run(1000);
    clock.stepWall(-5);
    await reserveRootCall(root.rootHandle);
    assert.equal(used(root), 62_000);
  });

  test(`${reason} without a step counts what the wall clock shows`, async t => {
    const clock = clocks(t);
    const root = await newRoot();
    await reserveRootTask(root.rootHandle, { taskHandle: A });
    clock.stepWall(120_000);
    reboot(clock, root);
    await reserveRootCall(root.rootHandle);
    assert.equal(used(root), 120_000);
  });
}

test('a reading that an older server left behind its own later write is not used', async t => {
  const clock = clocks(t);
  const root = await newRoot();
  await reserveRootTask(root.rootHandle, { taskHandle: A });
  // The older server charged a note interval and raised the offset, but kept the reading.
  rewrite(root, record => {
    record.clockOffsetMs = 60_000;
    record.tasks[0].seenAt = new Date(Date.parse(record.tasks[0].startedAt) + 60_000).toISOString();
  });
  clock.run(10_000);
  assert.equal(rootNow(readRoot(root.rootHandle)) - Date.parse(readRoot(root.rootHandle).tasks[0].startedAt), 70_000);
  await reserveRootCall(root.rootHandle);
  assert.equal(used(root), 70_000, 'the ten seconds after that write count');
});

/** A reservation as a server from before #235 writes it: it keeps the reading it does not know. */
function oldServerReserves(root, taskHandle) {
  rewrite(root, record => {
    const clock = Date.now() + (record.clockOffsetMs ?? 0);
    const times = record.tasks.flatMap(task => [task.startedAt, task.seenAt, task.endedAt]).filter(Boolean);
    const now = Math.max(clock, ...times.map(time => Date.parse(time)));
    if (now > clock) record.clockOffsetMs = (record.clockOffsetMs ?? 0) + (now - clock);
    record.calls++;
    record.tasks.push({ taskHandle, pid: process.pid, depth: 1, startedAt: new Date(now).toISOString() });
  });
}

for (const [effect, lastWrite, step] of [
  ['raises the offset but leaves no later time', async () => {}, -HOUR],
  // The last write records no time, so the older server has room below the reading without raising the offset.
  ['changes neither the offset nor the latest time', root => reserveRootCall(root.rootHandle), -HOUR / 6],
]) {
  test(`a reading is not used after an older server's write that ${effect}`, async t => {
    const clock = clocks(t);
    const root = await newRoot(120);
    await reserveRootTask(root.rootHandle, { taskHandle: A });
    clock.run(1000);
    await endRootTask(root.rootHandle, A, 1000);
    clock.run(HOUR / 2);
    await lastWrite(root);
    clock.stepWall(step);
    oldServerReserves(root, B);
    clock.run(10_000);
    assert.equal(used(root), 11_000, 'the idle time before the task started does not count');
    await reserveRootCall(root.rootHandle);
    assert.equal(used(root), 11_000);
  });
}

for (const [refusal, limits, call] of [
  ['a reservation past maxConcurrent', { maxConcurrent: 1 }, root => reserveRootTask(root.rootHandle, { taskHandle: B })],
  ['a call past maxCalls', { maxCalls: 1 }, root => reserveRootCall(root.rootHandle, A)],
]) {
  test(`${refusal} keeps the time counted until then, also when the server dies right after`, async t => {
    const clock = clocks(t);
    const root = await createRoot({ maxMinutes: 10, graceMinutes: 0, ...limits });
    await reserveRootTask(root.rootHandle, { taskHandle: A });
    clock.run(50_000);
    await assert.rejects(call(root), { code: 'ROOT_LIMIT' });
    const { calls, tasks } = storedRecord(root.rootHandle);
    assert.deepEqual([calls, tasks.map(task => task.taskHandle)], [1, [A]], 'nothing of the refused change is stored');
    // The task's server is taken for dead, as the test relies on no process having this PID.
    rewrite(root, record => (record.tasks[0].pid = 2 ** 22 + 1));
    clock.run(50_000);
    assert.equal(used(root), 50_000);
  });
}

test('two readings are compared only within one boot', () => {
  const { hostClockElapsedMs } = require('../../src/sessions/host-clock.ts');
  assert.equal(hostClockElapsedMs({ monotonicMs: 5 }, { monotonicMs: 7 }), 2, 'no system named the boot');
  assert.equal(hostClockElapsedMs({ monotonicMs: 5, bootId: 'x' }, { monotonicMs: 7, bootId: 'x' }), 2);
  assert.equal(hostClockElapsedMs({ monotonicMs: 5, bootId: 'x' }, { monotonicMs: 7, bootId: 'y' }), undefined);
  assert.equal(hostClockElapsedMs({ monotonicMs: 5 }, { monotonicMs: 7, bootId: 'y' }), undefined);
  assert.equal(hostClockElapsedMs({ monotonicMs: 8 }, { monotonicMs: 7 }), undefined);
  assert.equal(hostClockElapsedMs({ monotonicMs: 'damaged' }, { monotonicMs: 7 }), undefined);
});

for (const damaged of [null, '0', 'NaN', false, []]) {
  test(`a stored monotonic value of ${JSON.stringify(damaged)} is not used`, async t => {
    const clock = clocks(t);
    const root = await newRoot();
    await reserveRootTask(root.rootHandle, { taskHandle: A });
    rewrite(root, record => (record.hostClock.monotonicMs = damaged));
    clock.run(1000);
    assert.equal(used(root), 1000);
    await reserveRootCall(root.rootHandle);
    assert.equal(used(root), 1000);
  });
}

test('two real processes read the same monotonic clock and boot', () => {
  const { readHostClock } = require('../../src/sessions/host-clock.ts');
  const source = path.resolve(__dirname, '../../src/sessions/host-clock.ts');
  const script = `require('tsx/cjs'); console.log(JSON.stringify(require(${JSON.stringify(source)}).readHostClock()));`;
  const before = readHostClock();
  const child = spawnSync(process.execPath, ['-e', script], {
    cwd: path.resolve(__dirname, '../..'),
    encoding: 'utf8',
    windowsHide: true,
  });
  const after = readHostClock();
  assert.equal(child.status, 0, child.stderr);
  const other = JSON.parse(child.stdout);
  assert.ok(
    before.monotonicMs <= other.monotonicMs && other.monotonicMs <= after.monotonicMs,
    `${before.monotonicMs} <= ${other.monotonicMs} <= ${after.monotonicMs}`,
  );
  assert.equal(other.bootId, before.bootId);
});
