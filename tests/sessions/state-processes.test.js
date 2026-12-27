/** State changed by several server processes at once. */
require('../helpers/open-state.cjs');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent8-state-processes-'));
process.env.coagent8_DIR = dataDir;
test.after(() => fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 5 }));

const { createRoot, readRoot } = require('../../src/sessions/roots.ts');
const { createSession, getSession } = require('../../src/sessions/session.ts');
const { writeFinalTask, writeTask } = require('../../src/sessions/tasks.ts');
const { taskRecord } = require('../helpers/records.cjs');
const { startWorker, startWorkers } = require('../helpers/worker.cjs');

const WORKER = path.join(__dirname, '..', 'fixtures', 'storage', 'state-worker.cjs');
const SERVERS = 8;

test('eight processes do not pass the limit of a root together, and lose no write to it', async t => {
  const workers = await startWorkers(t, WORKER, SERVERS);
  for (let round = 0; round < 3; round++) {
    const limit = 60;
    const { rootHandle } = await createRoot({ maxCalls: limit, maxConcurrent: limit, maxChildren: limit });
    const reserved = await Promise.all(workers.map(worker => worker.call('reserveAll', { rootHandle })));
    t.diagnostic(`round ${round + 1}: reserved by each process ${reserved.map(tasks => tasks.length).join(', ')}`);

    const full = readRoot(rootHandle);
    assert.equal(full.calls, limit);
    assert.deepEqual(full.tasks.map(task => task.taskHandle).sort(), reserved.flat().sort(), 'the root names each granted task once');
    assert.equal(full.tasks.length, limit);

    await Promise.all(workers.map((worker, i) => worker.call('endAll', { rootHandle, tasks: reserved[i] })));
    assert.deepEqual(
      readRoot(rootHandle).tasks.filter(task => !task.endedAt),
      [],
      'no end is lost to the write of another process',
    );
  }
});

test('eight processes do not take one session twice', async t => {
  const workers = await startWorkers(t, WORKER, SERVERS);
  const { sessionHandle } = await createSession('agy', dataDir);
  for (let round = 0; round < 20; round++) {
    const taken = await Promise.all(workers.map(worker => worker.call('takeTurn', { sessionHandle })));
    assert.equal(taken.filter(Boolean).length, 1, 'exactly one process has the turn');
    assert.equal(getSession(sessionHandle).state, 'running');
    assert.equal(await workers[taken.indexOf(true)].call('endTurn', { sessionHandle }), true);
    assert.equal(getSession(sessionHandle).state, 'idle');
  }
});

test('wait in another process gets the final result that this process stores', async t => {
  const worker = await startWorker(t, WORKER);
  const task = taskRecord({ state: 'running', finishedAt: undefined });
  await writeTask(task);
  assert.equal(await worker.call('startWait', { taskHandle: task.taskHandle }), 'waiting');
  const ended = { ...task, state: 'completed', finishedAt: new Date().toISOString(), result: { text: 'the final answer', isError: false } };
  assert.equal(await writeFinalTask(ended), true);
  const { code, out } = await worker.call('endOfWait');
  assert.equal(code, 0, out);
  assert.match(out, /state: completed/);
  assert.match(out, /the final answer/);
});
