'use strict';

require('../../helpers/open-state.cjs');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// #243: a request of another process, in the root record, to cancel one task.

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent8-cancel-request-'));
process.env.coagent8_DIR = path.join(tempDir, 'data');
process.env.coagent8_END_NOTES_DIR = path.join(tempDir, 'notes');

const { startBackgroundTask, stopActiveDelegations } = require('../../../src/execution/delegation.ts');
const { handleSession } = require('../../../src/mcp/tools/session.tool.ts');
const { cancelInDataDir, cancelStoredRoot, cancelTaskOfOtherServer } = require('../../../src/sessions/cancellation.ts');
const {
  createRoot,
  findStartingTask,
  isTaskCancelRequested,
  readRoot,
  requestTaskCancel,
  reserveRootCall,
} = require('../../../src/sessions/roots.ts');
const { createSession } = require('../../../src/sessions/session.ts');
const { readTask } = require('../../../src/sessions/tasks.ts');
const { editRecord, removeRecord, rootRecord, storeRecord, storedRecord, taskRecord } = require('../../helpers/records.cjs');
const { HANG_LIMIT_MS, until } = require('../../helpers/wait.cjs');
const { finishedTask } = require('../../helpers/task-case.cjs');

let other;
test.before(async () => {
  // A live process that answers no request, as a server of an older version.
  other = spawn(process.execPath, ['-e', 'process.stdin.resume()'], { stdio: ['pipe', 'ignore', 'ignore'], windowsHide: true });
  await new Promise((resolve, reject) => other.once('spawn', resolve).once('error', reject));
});
test.after(async () => {
  await stopActiveDelegations();
  const gone = new Promise(resolve => other.once('exit', resolve));
  other.stdin.end();
  await gone;
  fs.rmSync(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

const SOON = { waitMs: 0 };

/** A stored task that the other process seems to run, and its root. */
function foreignTask({ entry = {}, root = {}, task = {} } = {}) {
  const record = taskRecord({ state: 'running', finishedAt: undefined, serverPid: other.pid, ...task });
  const { taskHandle, sessionHandle, startedAt } = record;
  const held = rootRecord({
    calls: 1,
    tasks: [{ taskHandle, sessionHandle, pid: record.serverPid, depth: 1, startedAt, ...entry }],
    ...root,
  });
  const stored = { ...record, rootHandle: held.rootHandle };
  storeRecord(taskHandle, stored);
  storeRecord(held.rootHandle, held);
  return stored;
}

/** Starts a task in this server whose `run` gets the environment, once its record is stored. */
async function ownTask(run, root) {
  const workspace = fs.mkdtempSync(path.join(tempDir, 'work-'));
  const { sessionHandle } = await createSession('agy', workspace);
  const result = status => ({
    isError: false,
    provider: 'agy',
    meta: {},
    warnings: [],
    sessionHandle,
    result: { status, output: 'the answer' },
  });
  const { task } = await startBackgroundTask({
    role: 'consult',
    publicInput: 'Answer',
    args: {},
    cwd: workspace,
    scope: [],
    ...(root ? { root: { handle: root } } : {}),
    format: ({ isError }) => ({ text: 'the answer', isError }),
    options: {},
    run: async env => {
      await env.onTurnStart({ sessionHandle, backend: 'agy', model: null });
      return result(await run(env));
    },
  });
  return task;
}

const aborted = signal => new Promise(resolve => (signal.aborted ? resolve() : signal.addEventListener('abort', resolve, { once: true })));
const untilAborted = async env => {
  await aborted(env.signal);
  return 'cancelled';
};

test('a request reaches a task before its first turn ran, stops only it, and is harmless afterwards', async () => {
  const { rootHandle } = await createRoot();
  const task = await ownTask(untilAborted, rootHandle);
  const sibling = await ownTask(untilAborted, rootHandle);
  assert.equal(await requestTaskCancel(rootHandle, task), 'requested');
  assert.equal((await finishedTask(task.taskHandle)).state, 'cancelled');
  assert.equal(readTask(sibling.taskHandle).state, 'running');
  assert.equal(readRoot(rootHandle).state, 'open');
  assert.equal(await requestTaskCancel(rootHandle, task), 'ended');

  // A continued task is a run of its own, in the same root: the old request does not reach it.
  const next = await ownTask(async env => {
    await env.beforeRound();
    return 'completed';
  }, rootHandle);
  assert.equal((await finishedTask(next.taskHandle)).state, 'completed');
  await requestTaskCancel(rootHandle, sibling);
  assert.equal((await finishedTask(sibling.taskHandle)).state, 'cancelled');
});

test('between two rounds a stored request prevents the next turn, also before the server looked at its root', async () => {
  let refused;
  const task = await ownTask(async env => {
    const { rootHandle, tasks } = await until(
      () => readRootOf(env),
      HANG_LIMIT_MS,
      () => 'the root of the task',
    );
    const [entry] = tasks;
    await requestTaskCancel(rootHandle, { taskHandle: entry.taskHandle, serverPid: process.pid });
    // The same tick as the request: no look of the server lies between.
    refused = await env.beforeRound().then(
      () => 'started',
      err => err.code,
    );
    await aborted(env.signal);
    return 'cancelled';
  });
  assert.equal((await finishedTask(task.taskHandle)).state, 'cancelled');
  assert.equal(refused, 'ABORTED');
  assert.equal(readRoot(task.rootHandle).calls, 1, 'the refused round is not charged');
});

/** The root of the only task that runs now. */
function readRootOf() {
  const { state } = require('../../../src/sessions/state.ts');
  return state()
    .roots.entries()
    .map(entry => entry.read())
    .find(root => root.tasks.some(task => task.pid === process.pid && !task.endedAt && task.sessionHandle));
}

test('a server that does not answer leaves the cancel requested and not confirmed, and says why', async () => {
  const task = foreignTask();
  const answer = await cancelTaskOfOtherServer(readTask(task.taskHandle), SOON);
  assert.equal(answer.cancelled, true);
  assert.match(answer.message, /requested, not confirmed.*PID \d+.*older version that ignores the request.*root_/);
  assert.equal(readTask(task.taskHandle).state, 'running');
  assert.ok(storedRecord(task.rootHandle).tasks[0].cancelRequestedAt);
});

test('two requests at once store one mark, and repeated ones do not let the record grow', async () => {
  const task = foreignTask();
  const ask = () => cancelTaskOfOtherServer(readTask(task.taskHandle), SOON);
  const answers = await Promise.all([ask(), ask()]);
  assert.deepEqual(
    answers.map(({ cancelled }) => cancelled),
    [true, true],
  );
  const { cancelRequestedAt } = storedRecord(task.rootHandle).tasks[0];
  const sizeNow = () => JSON.stringify(storedRecord(task.rootHandle).tasks).length;
  const size = sizeNow();
  for (let i = 0; i < 5; i++) await ask();
  assert.equal(storedRecord(task.rootHandle).tasks[0].cancelRequestedAt, cancelRequestedAt);
  assert.equal(sizeNow(), size);
});

test('a task that ends at the moment of the cancel is told by the state it ended with', async t => {
  // Ended in its root, its final state stored during the wait: nothing is requested.
  const leaving = foreignTask({ entry: { endedAt: new Date().toISOString() } });
  const early = await cancelTaskOfOtherServer(readTask(leaving.taskHandle), SOON);
  assert.deepEqual([early.cancelled, /not stored yet/.test(early.message)], [false, true]);
  const store = require('../../../src/sessions/state.ts').state();
  const { read } = store.tasks;
  let looks = 0;
  t.mock.method(store.tasks, 'read', handle => {
    // Final at the third read: that of this test, one look, and then the end.
    if (++looks === 3) editRecord(handle, record => Object.assign(record, { state: 'completed', finishedAt: record.startedAt }));
    return read(handle);
  });
  const ended = await cancelTaskOfOtherServer(readTask(leaving.taskHandle));
  assert.equal(ended.cancelled, false);
  assert.match(ended.message, /already ended \(completed\)/);
  assert.equal(storedRecord(leaving.rootHandle).tasks[0].cancelRequestedAt, undefined);

  // Requested, and completed first.
  looks = 0;
  const racing = foreignTask();
  const raced = await cancelTaskOfOtherServer(readTask(racing.taskHandle));
  assert.equal(raced.cancelled, false);
  assert.match(raced.message, /was not cancelled: task_\w+ ended as completed/);
});

/** A reservation that the other process seems to hold, of a task without a record. */
function foreignStart() {
  const { taskHandle, startedAt } = taskRecord();
  const root = rootRecord({ calls: 1, tasks: [{ taskHandle, pid: other.pid, depth: 1, startedAt }] });
  storeRecord(root.rootHandle, root);
  return { taskHandle, rootHandle: root.rootHandle };
}

test('a cancel asks the server that starts a task, which has no record yet, through the root (#507)', async t => {
  const dataDir = process.env.coagent8_DIR;
  const silent = foreignStart();
  const cancel = args => handleSession({ action: 'cancel', task_handle: silent.taskHandle, ...args });
  await assert.rejects(cancel({ workspace_path: tempDir }), { code: 'SESSION_INVALID', message: /without workspace_path/ });
  assert.equal(storedRecord(silent.rootHandle).tasks[0].cancelRequestedAt, undefined, 'nobody was asked');
  const open = await cancelInDataDir(dataDir, silent.taskHandle, SOON);
  assert.deepEqual([open.cancelled, open.state], [true, 'starting']);
  assert.match(open.message, /requested, not confirmed.*PID \d+.*root_/);
  assert.ok(storedRecord(silent.rootHandle).tasks[0].cancelRequestedAt);

  // Its server gives the reservation back during the wait, as it does for every start that ends without a turn.
  endsAfterTheWait(t, () => editRecord(silent.rootHandle, record => (record.tasks = [])));
  const { structuredContent } = await cancel();
  assert.deepEqual([structuredContent.cancelled, structuredContent.state], [true, 'not_started'], structuredContent.message);
});

for (const [when, look, options] of [
  ['in a look of the wait', 1, undefined],
  ['in the last look after the wait', 2, SOON],
]) {
  for (const [state, cancelled, message] of [
    ['cancelled', true, /execution cancelled and final state stored/],
    ['completed', false, /was not cancelled: task_\w+ ended as completed/],
  ]) {
    test(`a start that gets its record and ends as ${state} between the reads ${when} is told by that state (#507)`, async t => {
      const { taskHandle, rootHandle } = foreignStart();
      const store = require('../../../src/sessions/state.ts').state();
      const { read } = store.tasks;
      let looks = 0;
      t.mock.method(store.tasks, 'read', handle => {
        const found = read(handle);
        if (++looks === look) {
          // After this read of the state and before that of the root, in the order of a server.
          const record = taskRecord({ taskHandle, rootHandle, serverPid: other.pid, state });
          storeRecord(taskHandle, record);
          editRecord(rootHandle, root => (root.tasks[0].endedAt = record.finishedAt));
        }
        return found;
      });
      const answer = await cancelTaskOfOtherServer(findStartingTask(taskHandle), options);
      assert.deepEqual([answer.cancelled, answer.state], [cancelled, undefined], answer.message);
      assert.match(answer.message, message);
    });
  }
}

for (const [name, state, expected] of [
  ['without a record is not started', undefined, [true, 'not_started', /did not start: its start ended before the first turn/]],
  ['with a record that ended is told by its state', 'completed', [false, undefined, /already ended \(completed\); nothing to cancel/]],
]) {
  test(`a start whose root is removed between the look for it and the request ${name} (#507)`, async t => {
    const { roots } = require('../../../src/sessions/state.ts').state();
    const { place } = roots;
    const { taskHandle, rootHandle } = foreignStart();
    const starting = findStartingTask(taskHandle);
    // The place is asked for just before the change of the root, after every earlier look at it.
    t.mock.method(roots, 'place', handle => {
      if (handle === rootHandle && storedRecord(rootHandle)) {
        if (state) storeRecord(taskHandle, taskRecord({ taskHandle, rootHandle, serverPid: other.pid, state }));
        removeRecord(rootHandle);
      }
      return place(handle);
    });
    const answer = await cancelTaskOfOtherServer(starting, SOON);
    assert.equal(storedRecord(rootHandle), null, 'the root was removed during the cancel');
    assert.deepEqual([answer.cancelled, answer.state], expected.slice(0, 2), answer.message);
    assert.match(answer.message, expected[2]);
  });
}

test('a task that got its record and ended while its start was looked for is told by its state (#507)', async t => {
  const { roots } = require('../../../src/sessions/state.ts').state();
  const { entries } = roots;
  const { taskHandle, rootHandle } = foreignStart();
  t.mock.method(roots, 'entries', () => {
    if (!storedRecord(taskHandle)) {
      storeRecord(taskHandle, taskRecord({ taskHandle, rootHandle, serverPid: other.pid, state: 'completed' }));
      editRecord(rootHandle, record => (record.tasks[0].endedAt = new Date().toISOString()));
    }
    return entries();
  });
  const { structuredContent } = await handleSession({ action: 'cancel', task_handle: taskHandle });
  assert.deepEqual([structuredContent.cancelled, structuredContent.state], [false, 'completed']);
  assert.match(structuredContent.message, /already ended \(completed\); nothing to cancel/);
});

test('a stored request prevents the first turn before the server looked at its root (#507)', async () => {
  const { rootHandle } = await createRoot();
  const workspace = fs.mkdtempSync(path.join(tempDir, 'work-'));
  const { sessionHandle } = await createSession('agy', workspace);
  let handle;
  const start = startBackgroundTask({
    role: 'consult',
    publicInput: 'Answer',
    args: {},
    cwd: workspace,
    scope: [],
    root: { handle: rootHandle },
    format: ({ isError }) => ({ text: '', isError }),
    options: {},
    run: async env => {
      const [{ taskHandle, pid }] = readRoot(rootHandle).tasks;
      handle = taskHandle;
      await requestTaskCancel(rootHandle, { taskHandle, serverPid: pid });
      await env.onTurnStart({ sessionHandle, backend: 'agy', model: null });
      throw new Error('the turn started');
    },
  });
  await assert.rejects(start, { code: 'ABORTED' });
  assert.equal(readTask(handle), null);
  assert.deepEqual([readRoot(rootHandle).tasks, readRoot(rootHandle).calls], [[], 0]);
});

test('a task that no root holds is refused, and a wrong workspace or an ended task stores no request', async () => {
  const cancel = (task, args = {}) => handleSession({ action: 'cancel', task_handle: task.taskHandle, ...args });
  const refused = { code: 'SESSION_BUSY', message: /actively running in another CoAgent8 server process.*no root record holds it/ };

  const rootless = taskRecord({ state: 'running', finishedAt: undefined, serverPid: other.pid });
  storeRecord(rootless.taskHandle, rootless);
  await assert.rejects(cancel(rootless), refused);

  const removed = foreignTask({ task: {} });
  editRecord(removed.taskHandle, record => (record.rootHandle = `root_${'0'.repeat(32)}`));
  await assert.rejects(cancel(removed), refused);

  // Its record names a root that holds other tasks only.
  const stranger = foreignTask();
  const misplaced = foreignTask();
  editRecord(misplaced.taskHandle, record => (record.rootHandle = stranger.rootHandle));
  await assert.rejects(cancel(misplaced), refused);

  await assert.rejects(cancel(stranger, { workspace_path: tempDir }), { code: 'SESSION_INVALID' });
  editRecord(stranger.taskHandle, record => Object.assign(record, { state: 'failed', finishedAt: record.startedAt }));
  const ended = await cancel(stranger);
  assert.deepEqual([ended.structuredContent.cancelled, ended.structuredContent.state], [false, 'failed']);
  assert.equal(storedRecord(stranger.rootHandle).tasks[0].cancelRequestedAt, undefined, 'nobody was asked');
});

test('a task of a cancelled root takes a request too, and a damaged root refuses it', async () => {
  const cancelled = foreignTask({ root: { state: 'cancelled' } });
  assert.equal((await cancelTaskOfOtherServer(readTask(cancelled.taskHandle), SOON)).cancelled, true);
  const damaged = foreignTask();
  storeRecord(damaged.rootHandle, 'not a record');
  await assert.rejects(cancelTaskOfOtherServer(readTask(damaged.taskHandle), SOON), { code: 'PROTOCOL_ERROR' });
  // Nor can it be told whether that root holds the start of a task without a record.
  const unknown = { action: 'cancel', task_handle: `task_${'b'.repeat(32)}` };
  await assert.rejects(handleSession(unknown), { code: 'PROTOCOL_ERROR', message: /whether it is starting cannot be told/ });
});

test('an old request does not reach a later run: a new entry, or another process with the PID', async () => {
  const taskHandle = `task_${'a'.repeat(32)}`;
  const startedAt = new Date().toISOString();
  const run = { taskHandle, pid: process.pid, depth: 1, startedAt };
  const marked = { ...run, pidIdentity: 'an earlier process', cancelRequestedAt: startedAt };
  const root = rootRecord({ calls: 1, tasks: [marked, run] });
  storeRecord(root.rootHandle, root);
  assert.equal(isTaskCancelRequested(readRoot(root.rootHandle), taskHandle), false);
  await reserveRootCall(root.rootHandle, taskHandle);
  // The run that a request means is that of the server the task record names.
  const earlier = { taskHandle, serverPid: process.pid, serverIdentity: 'one more process' };
  editRecord(root.rootHandle, record => (record.tasks[1].pidIdentity = 'this process'));
  assert.equal(await requestTaskCancel(root.rootHandle, earlier), 'missing');
  assert.equal(storedRecord(root.rootHandle).tasks[1].cancelRequestedAt, undefined);
});

test('a wait that is ended early keeps the request, for a task and for a root', async () => {
  const task = foreignTask();
  const signal = AbortSignal.abort();
  assert.match((await cancelTaskOfOtherServer(readTask(task.taskHandle), { signal })).message, /not confirmed/);
  assert.ok(storedRecord(task.rootHandle).tasks[0].cancelRequestedAt);
  assert.deepEqual((await cancelStoredRoot(task.rootHandle, { signal })).running, [task.taskHandle]);
  assert.equal(storedRecord(task.rootHandle).state, 'cancelled');
});

/** Ends a task between the last look of the wait of a cancel and what is read after it. */
function endsAfterTheWait(t, end) {
  const now = performance.now.bind(performance);
  let calls = 0;
  t.mock.method(performance, 'now', () => {
    // Of the wait: the first call sets its deadline, the second one follows the first look.
    const caller = new Error().stack.split('\n').find(frame => /[\\/]src[\\/]/.test(frame));
    if (!caller?.includes('at lookUntil ') || ++calls !== 2) return now();
    end();
    return Infinity;
  });
}

/** Stores the end of a task in the order a server does: it leaves its root, then its final state. */
function endStored({ taskHandle, rootHandle, startedAt }, state) {
  editRecord(rootHandle, record => (record.tasks[0].endedAt = startedAt));
  editRecord(taskHandle, record => Object.assign(record, { state, finishedAt: startedAt }));
}

test('a task that ends after the wait and before the last read is answered by the state given', async t => {
  const task = foreignTask();
  endsAfterTheWait(t, () => endStored(task, 'cancelled'));
  const { structuredContent } = await handleSession({ action: 'cancel', task_handle: task.taskHandle });
  assert.deepEqual(
    [structuredContent.cancelled, structuredContent.state, structuredContent.message],
    [true, 'cancelled', `Task '${task.taskHandle}' execution cancelled and final state stored.`],
  );
});

test('a cancel in a named data directory is answered by the state it gives, read after the wait', async t => {
  const task = foreignTask();
  endsAfterTheWait(t, () => endStored(task, 'cancelled'));
  const requested = await cancelInDataDir(process.env.coagent8_DIR, task.taskHandle);
  assert.deepEqual(
    [requested.cancelled, requested.state, requested.message],
    [true, 'cancelled', `Task '${task.taskHandle}' execution cancelled and final state stored.`],
  );
  t.mock.restoreAll();

  // It had left its root before the cancel, and its final state was not stored during the wait.
  const leaving = foreignTask({ entry: { endedAt: new Date().toISOString() } });
  endsAfterTheWait(t, () =>
    editRecord(leaving.taskHandle, record => Object.assign(record, { state: 'completed', finishedAt: record.startedAt })),
  );
  const ended = await cancelInDataDir(process.env.coagent8_DIR, leaving.taskHandle);
  assert.deepEqual([ended.cancelled, ended.state], [false, 'completed']);
  assert.match(ended.message, /already ended \(completed\); nothing to cancel/);
});

test('a root cancel lists a task as still stopping with the state it had then, not a later one', async t => {
  const task = foreignTask();
  endsAfterTheWait(t, () => endStored(task, 'cancelled'));
  const { structuredContent } = await handleSession({ action: 'cancel', root_handle: task.rootHandle });
  assert.deepEqual(structuredContent.running, [task.taskHandle]);
  assert.deepEqual(structuredContent.tasks, [{ taskHandle: task.taskHandle, state: 'running' }]);
});
