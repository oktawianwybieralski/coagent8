require('../../helpers/open-state.cjs');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { pathToFileURL } = require('node:url');
const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { InMemoryTransport } = require('@modelcontextprotocol/sdk/inMemory.js');
const { ListRootsRequestSchema } = require('@modelcontextprotocol/sdk/types.js');

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent8-session-cancel-'));
process.env.coagent8_DIR = tempDir;

const { createServer } = require('../../../src/mcp/server.ts');
const { handleSession } = require('../../../src/mcp/tools/session.tool.ts');
const { composeExecutionCancellation } = require('../../../src/execution/controller.ts');
const {
  acquireSessionTurn,
  createSession,
  closeSession,
  releaseSessionTurn,
  setExecutionCanceller,
} = require('../../../src/sessions/session.ts');
const { createTaskHandle, readTask, writeTask } = require('../../../src/sessions/tasks.ts');
const { ownProcessIdentity } = require('../../../src/sessions/activity.ts');
const { captureDelegation, startBackgroundTask } = require('../../../src/execution/delegation.ts');
const { state } = require('../../../src/sessions/state.ts');
const { createRoot, readRoot } = require('../../../src/sessions/roots.ts');
const { ToolError } = require('../../../src/contracts/error.ts');
const { editRecord, interceptWrites, rootRecord, storeRecord, storedRecord, taskRecord } = require('../../helpers/records.cjs');
const { deadPid } = require('../../helpers/dead-pid.cjs');

test.after(() => fs.rmSync(tempDir, { recursive: true, force: true }));

const workspaceDir = name => fs.mkdtempSync(path.join(tempDir, `${name}-`));

async function writeTaskRecord(workspace, sessionHandle, overrides = {}) {
  const taskHandle = createTaskHandle();
  await writeTask({
    schemaVersion: 1,
    taskHandle,
    state: 'running',
    role: 'consult',
    workspace,
    sessionHandle,
    backend: 'agy',
    model: null,
    serverPid: process.pid,
    serverIdentity: ownProcessIdentity(),
    startedAt: new Date().toISOString(),
    ...overrides,
  });
  return taskHandle;
}

/** Starts a task that ends with `status` once the test ends it or, unless its cleanup hangs, a cancel aborts it. */
async function startTask(workspace, status, { root, hangs = false } = {}) {
  const { sessionHandle } = await createSession('agy', workspace);
  let end;
  const ended = new Promise(resolve => (end = resolve));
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
      if (!hangs) env.signal.addEventListener('abort', () => end(), { once: true });
      await ended;
      return { isError: false, provider: 'agy', meta: {}, warnings: [], sessionHandle, result: { status, output: 'the answer' } };
    },
  });
  const settled = captureDelegation(sessionHandle);
  return {
    sessionHandle,
    taskHandle: task.taskHandle,
    rootHandle: task.rootHandle,
    end: () => {
      end();
      return settled();
    },
  };
}

/** A client of a server whose connection has these roots. */
async function connect(roots) {
  const server = createServer();
  const client = new Client({ name: 'cancel-client', version: '1' }, { capabilities: { roots: {} } });
  client.setRequestHandler(ListRootsRequestSchema, async () => ({ roots: roots.map(root => ({ uri: pathToFileURL(root).href })) }));
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  return {
    call: (name, args) => client.callTool({ name, arguments: args }),
    close: async () => {
      await client.close();
      await server.close();
    },
  };
}

test('session action cancel needs no workspace_path with several client roots, and the cancel tool answers the same (#495)', async () => {
  const roots = [workspaceDir('first'), workspaceDir('second')];
  const { sessionHandle } = await createSession('agy', roots[0]);
  const connection = await connect(roots);
  try {
    // Every other action needs one workspace.
    const listed = await connection.call('session', { action: 'list' });
    assert.equal(listed.isError, true);
    assert.match(listed.content[0].text, /^Error \[INPUT_LIMIT\]: /);

    const viaSession = await connection.call('session', { action: 'cancel', session_handle: sessionHandle });
    assert.notEqual(viaSession.isError, true, viaSession.content[0].text);
    assert.equal(viaSession.structuredContent.cancelled, false);
    assert.equal(viaSession.structuredContent.state, 'idle');
    assert.deepEqual(viaSession.structuredContent.tasks, []);
    assert.match(viaSession.content[0].text, /nothing to cancel\.\nSession state: idle/);
    assert.deepEqual(await connection.call('cancel', { session_handle: sessionHandle }), viaSession);
  } finally {
    await connection.close();
  }
});

test('a session cancel takes an empty handle as one that was not passed (#495)', async () => {
  const { sessionHandle } = await createSession('agy', workspaceDir('empty'));
  const result = await handleSession({ action: 'cancel', session_handle: sessionHandle, task_handle: '' });
  assert.equal(result.structuredContent.sessionHandle, sessionHandle);
  assert.equal(result.structuredContent.cancelled, false);
});

test('session errors have a typed code (#495)', async () => {
  const workspace = workspaceDir('typed');
  const other = workspaceDir('typed-other');
  const { sessionHandle } = await createSession('agy', workspace);
  const taskHandle = await writeTaskRecord(workspace, sessionHandle);
  const connection = await connect([workspace]);
  const unknownTask = `task_${'0'.repeat(32)}`;
  const foreign = await createSession('agy', workspace);
  editRecord(foreign.sessionHandle, record => {
    record.activePid = process.ppid;
    record.state = 'running';
  });
  const foreignTask = await writeTaskRecord(workspace, sessionHandle, { serverPid: process.ppid, serverIdentity: undefined });
  try {
    for (const [code, args] of [
      ['INPUT_LIMIT', { action: 'cancel' }],
      ['INPUT_LIMIT', { action: 'cancel', task_handle: taskHandle, session_handle: sessionHandle }],
      ['INPUT_LIMIT', { action: 'cancel', task_handle: 'task_x' }],
      ['INPUT_LIMIT', { action: 'cancel', session_handle: 'x' }],
      ['INPUT_LIMIT', { action: 'cancel', root_handle: 'root_x' }],
      ['SESSION_INVALID', { action: 'cancel', root_handle: `root_${'0'.repeat(32)}` }],
      ['SESSION_INVALID', { action: 'cancel', session_handle: sessionHandle, workspace_path: other }],
      ['SESSION_INVALID', { action: 'cancel', task_handle: taskHandle, workspace_path: other }],
      ['SESSION_BUSY', { action: 'cancel', session_handle: foreign.sessionHandle }],
      ['SESSION_BUSY', { action: 'cancel', task_handle: foreignTask }],
      ['SESSION_BUSY', { action: 'close', session_handle: foreign.sessionHandle }],
      ['SESSION_INVALID', { action: 'close', session_handle: sessionHandle, workspace_path: other }],
      ['SESSION_INVALID', { action: 'history', session_handle: sessionHandle }],
      ['SESSION_INVALID', { action: 'task', task_handle: unknownTask }],
      ['INPUT_LIMIT', { action: 'task' }],
      ['INPUT_LIMIT', { action: 'unknown' }],
    ]) {
      const result = await connection.call('session', args);
      assert.equal(result.isError, true, JSON.stringify(args));
      assert.ok(result.content[0].text.startsWith(`Error [${code}]: `), `${JSON.stringify(args)}: ${result.content[0].text}`);
    }
  } finally {
    await connection.close();
  }
});

test('session action cancel reports the state a task record has and claims no cancel of an ended one (#495)', async () => {
  const workspace = workspaceDir('ended');
  const { sessionHandle } = await createSession('agy', workspace);
  const ended = await writeTaskRecord(workspace, sessionHandle, { state: 'completed', finishedAt: new Date().toISOString() });
  const result = await handleSession({ action: 'cancel', task_handle: ended });
  assert.equal(result.structuredContent.cancelled, false);
  assert.equal(result.structuredContent.state, 'completed');
  assert.match(result.content[0].text, /already ended \(completed\).*\nState: completed/);

  const unknown = await handleSession({ action: 'cancel', task_handle: `task_${'1'.repeat(32)}` });
  assert.equal(unknown.structuredContent.cancelled, false);
  assert.equal('state' in unknown.structuredContent, false, 'no state for a task that was never seen');
});

test('a session cancel whose task completed first says so instead of claiming the cancel (#495)', async () => {
  const workspace = workspaceDir('raced');
  const { sessionHandle } = await createSession('agy', workspace);
  const taskHandle = await writeTaskRecord(workspace, sessionHandle);
  setExecutionCanceller(async () => {
    await writeTask({ ...readTask(taskHandle), state: 'completed', finishedAt: new Date().toISOString() });
    return 'settled';
  });
  try {
    const result = await handleSession({ action: 'cancel', session_handle: sessionHandle });
    assert.equal(result.structuredContent.cancelled, false);
    assert.deepEqual(result.structuredContent.tasks, [{ taskHandle, state: 'completed' }]);
    assert.match(result.content[0].text, new RegExp(`was not cancelled: ${taskHandle} ended as completed`));
  } finally {
    composeExecutionCancellation();
  }
});

test('a session cancel reports a task that is still running as running (#495)', async () => {
  const workspace = workspaceDir('running');
  const { sessionHandle } = await createSession('agy', workspace);
  const taskHandle = await writeTaskRecord(workspace, sessionHandle);
  const result = await handleSession({ action: 'cancel', session_handle: sessionHandle });
  assert.deepEqual(result.structuredContent.tasks, [{ taskHandle, state: 'running' }]);
  assert.match(result.content[0].text, new RegExp(`- ${taskHandle}: running`));

  await closeSession(sessionHandle, workspace);
  const closed = await handleSession({ action: 'cancel', session_handle: sessionHandle });
  assert.equal(closed.structuredContent.state, 'closed');
});

test('a session cancel names its task also when that completes before the records are read (#495)', async t => {
  composeExecutionCancellation();
  const { sessionHandle, taskHandle } = await startTask(workspaceDir('window'), 'completed');
  const { tasks } = state();
  const { entries } = tasks;
  const listed = t.mock.method(tasks, 'entries', filter => {
    editRecord(taskHandle, record => Object.assign(record, { state: 'completed', finishedAt: new Date().toISOString() }));
    return entries(filter);
  });
  const result = await handleSession({ action: 'cancel', session_handle: sessionHandle });
  assert.equal(listed.mock.callCount(), 1, 'the task turned final just before the records were read');
  assert.deepEqual(result.structuredContent.tasks, [{ taskHandle, state: 'completed' }]);
  assert.equal(result.structuredContent.cancelled, false);
  assert.match(result.content[0].text, new RegExp(`was not cancelled: ${taskHandle} ended as completed`));
});

test('a root cancel speaks only of the tasks that had not ended before it (#495)', async () => {
  const workspace = workspaceDir('root');
  const first = await startTask(workspace, 'completed');
  assert.equal(await first.end(), 'stored');
  const second = await startTask(workspace, 'cancelled', { root: first.rootHandle });

  const { structuredContent: cancelled } = await handleSession({ action: 'cancel', root_handle: first.rootHandle });
  assert.match(cancelled.message, /is cancelled: 1 task\(s\) ended\.$/);
  assert.deepEqual(cancelled.ended, [second.taskHandle]);
  assert.deepEqual(cancelled.tasks, [{ taskHandle: second.taskHandle, state: 'cancelled' }]);
  assert.equal(cancelled.omittedTasks, 0);

  const { structuredContent: again } = await handleSession({ action: 'cancel', root_handle: first.rootHandle });
  assert.match(again.message, /is cancelled: 0 task\(s\) ended\.$/);
  assert.deepEqual(again.ended, []);
  assert.deepEqual(again.tasks, []);
});

test('a root cancel lists the first 30 tasks it reached, counts the rest and names all of them by outcome (#495)', async t => {
  const dead = deadPid();
  const stored = (serverPid, state) => {
    const task = taskRecord({ state, serverPid, ...(state === 'running' ? { finishedAt: undefined } : {}) });
    storeRecord(task.taskHandle, task);
    const { taskHandle, sessionHandle, startedAt } = task;
    return { taskHandle, sessionHandle, pid: serverPid, depth: 1, startedAt, ...(state === 'running' ? {} : { endedAt: startedAt }) };
  };
  const earlier = stored(process.pid, 'completed');
  // Alternating, so that each outcome has more than 30 tasks, some listed and some omitted.
  const reached = Array.from({ length: 62 }, (_, index) => stored(index % 2 ? dead : process.pid, 'running'));
  const stopping = reached.filter(entry => entry.pid === process.pid).map(entry => entry.taskHandle);
  const orphaned = reached.filter(entry => entry.pid === dead).map(entry => entry.taskHandle);
  const root = rootRecord({
    limits: { ...rootRecord().limits, maxConcurrent: 64 },
    calls: 63,
    tasks: [earlier, ...reached],
  });
  storeRecord(root.rootHandle, root);
  const { roots } = state();
  const { read } = roots;
  let readsAfterMark = 0;
  t.mock.method(roots, 'read', handle => {
    const record = read(handle);
    // The live tasks end at the second look, so the cancel has to wait for them.
    if (record.state !== 'cancelled' || ++readsAfterMark !== 2) return record;
    for (const taskHandle of stopping) editRecord(taskHandle, task => (task.state = 'cancelled'));
    editRecord(handle, ended => {
      for (const entry of ended.tasks) if (stopping.includes(entry.taskHandle)) entry.endedAt = entry.startedAt;
    });
    return read(handle);
  });

  const { structuredContent: cancelled, content } = await handleSession({ action: 'cancel', root_handle: root.rootHandle });
  const { tasks, ended, running, interrupted, omittedTasks } = cancelled;
  assert.deepEqual(
    tasks,
    reached.slice(0, 30).map(({ taskHandle, pid }) => ({ taskHandle, state: pid === dead ? 'interrupted' : 'cancelled' })),
  );
  assert.equal(omittedTasks, 32);
  assert.ok(content[0].text.endsWith('\n- and 32 more; read them with action root.'), content[0].text);
  assert.deepEqual({ ended, running, interrupted }, { ended: stopping, running: [], interrupted: orphaned });
});

test('a root cancel waits for the final state of a task that had left the root, and does not report it (#495)', async t => {
  const task = taskRecord({ state: 'running', finishedAt: undefined });
  const { taskHandle, sessionHandle, startedAt } = task;
  const root = rootRecord({
    calls: 1,
    tasks: [{ taskHandle, sessionHandle, pid: process.pid, depth: 1, startedAt, endedAt: startedAt }],
  });
  storeRecord(taskHandle, task);
  storeRecord(root.rootHandle, root);
  const { roots } = state();
  const { read } = roots;
  let readsAfterMark = 0;
  t.mock.method(roots, 'read', handle => {
    const record = read(handle);
    // Final only at the second look, so a cancel that does not wait leaves the record running.
    if (record.state === 'cancelled' && ++readsAfterMark === 2) editRecord(taskHandle, stored => (stored.state = 'completed'));
    return record;
  });

  const { structuredContent: cancelled } = await handleSession({ action: 'cancel', root_handle: root.rootHandle });
  assert.equal(readTask(taskHandle).state, 'completed', 'the cancel waited for the final state');
  const { tasks, ended, running, interrupted, omittedTasks } = cancelled;
  assert.deepEqual(
    { tasks, ended, running, interrupted, omittedTasks },
    { tasks: [], ended: [], running: [], interrupted: [], omittedTasks: 0 },
  );
  assert.match(cancelled.message, /is cancelled: 0 task\(s\) ended\.$/);
});

test('a root cancel reports a reservation that it stopped before its turn as not started (#495)', async () => {
  const { rootHandle } = await createRoot();
  let enter;
  const entered = new Promise(resolve => (enter = resolve));
  const start = startBackgroundTask({
    role: 'consult',
    publicInput: 'Answer',
    args: {},
    cwd: workspaceDir('reserved'),
    scope: [],
    root: { handle: rootHandle },
    format: ({ isError }) => ({ text: '', isError }),
    options: {},
    run: async env => {
      const aborted = new Promise(resolve => env.signal.addEventListener('abort', resolve, { once: true }));
      enter();
      await aborted;
      throw new ToolError('ABORTED', 'Stopped before the turn.');
    },
  });
  const refused = assert.rejects(start, { code: 'ABORTED' });
  await entered;
  const [{ taskHandle }] = readRoot(rootHandle).tasks;

  const { structuredContent: cancelled, content } = await handleSession({ action: 'cancel', root_handle: rootHandle });
  await refused;
  assert.deepEqual(readRoot(rootHandle).tasks, [], 'the reservation was refunded');
  const { tasks, ended, running, interrupted, omittedTasks } = cancelled;
  assert.deepEqual(
    { tasks, ended, running, interrupted, omittedTasks },
    { tasks: [{ taskHandle, state: 'not_started' }], ended: [], running: [], interrupted: [], omittedTasks: 0 },
  );
  assert.match(content[0].text, new RegExp(`- ${taskHandle}: not_started`));
});

/** A start in this server that waits in `run` until the test goes on; `cancel` cancels it by its handle. */
async function holdStart(run, extra = {}) {
  const workspace = workspaceDir('starting');
  const { rootHandle } = await createRoot();
  const { sessionHandle } = await createSession('agy', workspace);
  let enter;
  const entered = new Promise(resolve => (enter = resolve));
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
      enter();
      return run(env, () => env.onTurnStart({ sessionHandle, backend: 'agy', model: null }));
    },
    ...extra,
  });
  const ended = start.then(
    () => 'started',
    err => err.code,
  );
  const cancel = async taskHandle => (await handleSession({ action: 'cancel', task_handle: taskHandle })).structuredContent;
  return { workspace, rootHandle, entered, ended, cancel, taskHandle: () => readRoot(rootHandle).tasks[0].taskHandle };
}

const untilAborted = signal =>
  new Promise(resolve => (signal.aborted ? resolve() : signal.addEventListener('abort', resolve, { once: true })));

test('no turn starts after a cancel by task_handle, also when the start does not look at its signal (#507)', async () => {
  const { rootHandle, entered, ended, cancel, taskHandle } = await holdStart(async (env, startTurn) => {
    await untilAborted(env.signal);
    await startTurn();
    throw new Error('the turn started');
  });
  await entered;
  const handle = taskHandle();
  const other = workspaceDir('starting-other');
  await assert.rejects(handleSession({ action: 'cancel', task_handle: handle, workspace_path: other }), { code: 'SESSION_INVALID' });
  const cancelled = await cancel(handle);
  assert.deepEqual([cancelled.cancelled, cancelled.state], [true, 'not_started'], cancelled.message);
  assert.match(cancelled.message, /did not start: its start ended before the first turn/);
  assert.equal(await ended, 'ABORTED');
  assert.equal(readTask(handle), null);
  assert.deepEqual([readRoot(rootHandle).tasks, readRoot(rootHandle).calls], [[], 0]);
  // Its start is over: nothing knows the handle any more.
  assert.match((await cancel(handle)).message, /not found/);
});

test('a cancel reaches a continuation before its root holds it, and answers once its claim is given back (#507)', async () => {
  let claimed;
  const claim = new Promise(resolve => (claimed = resolve));
  let go;
  const gate = new Promise(resolve => (go = resolve));
  let isHeld = false;
  const { rootHandle, ended, cancel } = await holdStart(
    async env => {
      await untilAborted(env.signal);
      throw new ToolError('ABORTED', 'Stopped before the turn.');
    },
    {
      // The handle can be seen from here on, as the continuation of the earlier task.
      beforeLaunch: async handle => {
        isHeld = true;
        claimed(handle);
        await gate;
      },
      rollbackLaunch: async () => {
        await new Promise(resolve => setImmediate(resolve));
        isHeld = false;
      },
    },
  );
  const answer = cancel(await claim);
  go();
  assert.equal((await answer).state, 'not_started');
  assert.equal(isHeld, false, 'the claim on the earlier task was given back before the answer');
  assert.equal(await ended, 'ABORTED');
  assert.deepEqual(readRoot(rootHandle).tasks, []);
});

test('a cancel whose start does not end within the wait says so, and the root agrees (#507)', async t => {
  let release;
  const released = new Promise(resolve => (release = resolve));
  const { workspace, rootHandle, entered, ended, cancel, taskHandle } = await holdStart(async (_env, startTurn) => {
    await released;
    await startTurn();
  });
  await entered;
  const handle = taskHandle();
  skipDelegationWait(t);
  try {
    const cancelled = await cancel(handle);
    assert.deepEqual([cancelled.cancelled, cancelled.state], [true, 'starting']);
    assert.match(cancelled.message, /its start has not ended yet, and no turn will start/);
    const root = await handleSession({ action: 'root', root_handle: rootHandle }, workspace);
    assert.equal(root.structuredContent.tasks[0].state, 'starting');
  } finally {
    release();
  }
  assert.equal(await ended, 'ABORTED');
  assert.equal(readTask(handle), null);
});

for (const { status, cancelled, message, listed, late } of [
  { status: 'cancelled', cancelled: true, message: () => 'execution in this server cancelled\\.' },
  { status: 'completed', cancelled: false, message: task => `was not cancelled: ${task} ended as completed\\.` },
  { status: 'failed', cancelled: false, message: task => `was not cancelled: ${task} ended as failed\\.` },
  // The task gave its session back, but its end was not seen within the wait.
  { status: 'running', cancelled: true, message: () => 'no end was observed within the wait, .* read its task again shortly\\.' },
  // The wait ran out, and the task ended before its state was read for the answer.
  { status: 'completed', cancelled: false, message: task => `was not cancelled: ${task} ended as completed\\.`, late: true },
  // The task whose turn goes on is known already: it was between two turns when the cancel listed the tasks.
  { status: 'completed', cancelled: false, message: task => `was not cancelled: ${task} ended as completed\\.`, listed: true },
]) {
  test(`a session cancel names a turn that another server took while the task of this one is ${status}${listed ? ', with its task listed' : late ? ', after the wait' : ''} (#507)`, async t => {
    const workspace = workspaceDir('taken');
    const timesOut = status === 'running';
    const { sessionHandle, taskHandle, end } = await startTask(workspace, timesOut ? 'cancelled' : status, { hangs: true });
    const other = spawn(process.execPath, ['-e', 'process.stdin.resume()'], { stdio: ['pipe', 'ignore', 'ignore'], windowsHide: true });
    const gone = new Promise(resolve => other.once('exit', resolve));
    t.after(() => {
      other.stdin.end();
      return gone;
    });
    await new Promise((resolve, reject) => other.once('spawn', resolve).once('error', reject));
    const foreign = listed && (await writeTaskRecord(workspace, sessionHandle, { serverPid: other.pid, serverIdentity: undefined }));
    setExecutionCanceller(async () => {
      if (!timesOut) await end();
      editRecord(sessionHandle, record => Object.assign(record, { state: 'running', activePid: other.pid, turnToken: randomUUID() }));
      return timesOut || late ? 'timed_out' : 'settled';
    });
    try {
      const { structuredContent, content } = await handleSession({ action: 'cancel', session_handle: sessionHandle });
      assert.match(structuredContent.message, new RegExp(`${message(taskHandle)} Another .*\\(PID ${other.pid}\\) .* goes on\\.$`));
      assert.ok(content[0].text.startsWith(`> CoAgent8: ${structuredContent.message}\n`), content[0].text);
      assert.equal(structuredContent.cancelled, cancelled);
      assert.equal(structuredContent.state, 'running');
      assert.deepEqual(structuredContent.tasks, [
        { taskHandle, state: status },
        ...(foreign ? [{ taskHandle: foreign, state: 'running' }] : []),
      ]);
      assert.equal(storedRecord(sessionHandle).activePid, other.pid, 'its turn is not released');
    } finally {
      if (timesOut) await end();
      composeExecutionCancellation();
    }
  });
}

test('a session cancel whose wait ran out reports its running task after one wait and keeps the turn (#495)', async t => {
  composeExecutionCancellation();
  const { sessionHandle, taskHandle, end } = await startTask(workspaceDir('slow'), 'cancelled', { hangs: true });
  assert.ok((await acquireSessionTurn(sessionHandle)).ok);
  const held = storedRecord(sessionHandle);
  const { setTimeout: realTimeout } = globalThis;
  let fullWaits = 0;
  t.mock.method(globalThis, 'setTimeout', (fn, ms, ...args) => {
    if (ms !== 15_000) return realTimeout(fn, ms, ...args);
    fullWaits++;
    return realTimeout(fn, 0, ...args);
  });
  try {
    const { structuredContent: cancelled, content } = await handleSession({ action: 'cancel', session_handle: sessionHandle });
    assert.equal(cancelled.cancelled, true);
    assert.equal(cancelled.state, 'running');
    assert.deepEqual(cancelled.tasks, [{ taskHandle, state: 'running' }]);
    assert.match(cancelled.message, /cancellation requested; no end was observed within the wait.*may still be running/);
    assert.match(content[0].text, new RegExp(`Session state: running\\n- ${taskHandle}: running`));
    assert.equal(fullWaits, 1, 'the delegation is waited for once');
    assert.deepEqual(storedRecord(sessionHandle), held, 'the turn stays held');
  } finally {
    await end();
  }
});

test('a session cancel whose wait ran out on a synchronous turn answers and keeps the turn (#495)', async () => {
  const { sessionHandle } = await createSession('agy', workspaceDir('slow-turn'));
  assert.ok((await acquireSessionTurn(sessionHandle)).ok);
  const held = storedRecord(sessionHandle);
  setExecutionCanceller(() => 'timed_out');
  try {
    const { structuredContent: cancelled } = await handleSession({ action: 'cancel', session_handle: sessionHandle });
    assert.equal(cancelled.cancelled, true);
    assert.equal(cancelled.state, 'running');
    assert.deepEqual(cancelled.tasks, []);
    assert.match(cancelled.message, /cancellation requested; no end was observed within the wait.*may still be running/);
    assert.ok(held.turnToken);
    assert.deepEqual(storedRecord(sessionHandle), held, 'the turn stays held');
  } finally {
    composeExecutionCancellation();
  }
});

test('a session cancel claims no missed end when its task ended after the wait for the turn (#495)', async () => {
  const { sessionHandle, taskHandle, end } = await startTask(workspaceDir('late'), 'cancelled', { hangs: true });
  setExecutionCanceller(async () => {
    await end();
    return 'timed_out';
  });
  try {
    const { structuredContent: cancelled } = await handleSession({ action: 'cancel', session_handle: sessionHandle });
    assert.equal(cancelled.cancelled, true);
    assert.deepEqual(cancelled.tasks, [{ taskHandle, state: 'cancelled' }]);
    assert.equal(cancelled.message, `Session '${sessionHandle}' execution cancelled.`);
  } finally {
    composeExecutionCancellation();
  }
});

/** Cancels a session whose turn is held and whose wait ran out; `during` runs before the canceller answers. */
async function cancelTimedOut(sessionHandle, during = async () => {}) {
  assert.ok((await acquireSessionTurn(sessionHandle)).ok);
  setExecutionCanceller(async () => {
    await during();
    return 'timed_out';
  });
  try {
    return (await handleSession({ action: 'cancel', session_handle: sessionHandle })).structuredContent;
  } finally {
    composeExecutionCancellation();
  }
}

test('a session cancel reads the session after its last wait, in which the turn was released (#495)', async t => {
  const { sessionHandle, taskHandle, end } = await startTask(workspaceDir('last-wait'), 'cancelled', { hangs: true });
  const { setTimeout: realTimeout } = globalThis;
  let isReleased = false;
  t.mock.method(globalThis, 'setTimeout', (fn, ms, ...args) => {
    // The last look at the delegation: its turn and its task end before that look does.
    if (ms !== 0 || isReleased) return realTimeout(fn, ms, ...args);
    isReleased = true;
    void releaseSessionTurn(sessionHandle)
      .then(end)
      .then(() => realTimeout(fn, 0, ...args));
    return undefined;
  });
  const cancelled = await cancelTimedOut(sessionHandle);
  assert.ok(isReleased, 'the turn was released during the last wait');
  assert.equal(cancelled.cancelled, true);
  assert.equal(cancelled.state, 'idle');
  assert.deepEqual(cancelled.tasks, [{ taskHandle, state: 'cancelled' }]);
  assert.equal(cancelled.message, `Session '${sessionHandle}' execution cancelled.`);
});

test('a session cancel whose synchronous turn ended after its wait claims no running process (#495)', async () => {
  const { sessionHandle } = await createSession('agy', workspaceDir('late-turn'));
  const cancelled = await cancelTimedOut(sessionHandle, () => releaseSessionTurn(sessionHandle));
  assert.equal(cancelled.cancelled, true);
  assert.equal(cancelled.state, 'idle');
  assert.equal(cancelled.message, `Session '${sessionHandle}' execution cancelled.`);
});

test('a session cancel whose turn ended but whose task did not claims neither end nor running turn (#495)', async () => {
  const { sessionHandle, taskHandle, end } = await startTask(workspaceDir('storing'), 'cancelled', { hangs: true });
  try {
    const cancelled = await cancelTimedOut(sessionHandle, () => releaseSessionTurn(sessionHandle));
    assert.equal(cancelled.cancelled, true);
    assert.equal(cancelled.state, 'idle');
    assert.deepEqual(cancelled.tasks, [{ taskHandle, state: 'running' }]);
    assert.match(cancelled.message, /cancellation requested\. The delegation has not stored its final state yet/);
  } finally {
    await end();
  }
});

test('a session cancel whose turn is still held is no missed cancel when its task completed (#495)', async () => {
  const { sessionHandle, taskHandle, end } = await startTask(workspaceDir('held'), 'completed', { hangs: true });
  const cancelled = await cancelTimedOut(sessionHandle, end);
  assert.equal(cancelled.cancelled, true);
  assert.equal(cancelled.state, 'running');
  assert.deepEqual(cancelled.tasks, [{ taskHandle, state: 'completed' }]);
  assert.match(cancelled.message, /cancellation requested; no end was observed within the wait.*may still be running\.$/);
});

test('a session cancel whose wait ran out reports a final state that could not be stored (#495)', async t => {
  const { sessionHandle, taskHandle, end } = await startTask(workspaceDir('unstored'), 'cancelled', { hangs: true });
  const notADirectory = path.join(tempDir, 'notes-file');
  fs.writeFileSync(notADirectory, '');
  const notes = process.env.coagent8_END_NOTES_DIR;
  process.env.coagent8_END_NOTES_DIR = notADirectory;
  t.after(() => {
    if (notes === undefined) delete process.env.coagent8_END_NOTES_DIR;
    else process.env.coagent8_END_NOTES_DIR = notes;
  });
  const cancelled = await cancelTimedOut(sessionHandle, async () => {
    await releaseSessionTurn(sessionHandle);
    const restore = interceptWrites(handle => {
      if (handle === taskHandle) throw new Error('fixture EIO');
    });
    try {
      assert.equal(await end(), 'unstored');
    } finally {
      restore();
    }
  });
  assert.equal(cancelled.cancelled, true);
  assert.equal(cancelled.state, 'idle');
  assert.deepEqual(cancelled.tasks, [{ taskHandle, state: 'running' }]);
  assert.match(cancelled.message, /execution cancelled\. The delegation ended, but its final state could not be stored/);
});

test('a session cancel whose wait ran out gives no state for a session record it cannot read (#495)', async () => {
  const { sessionHandle } = await createSession('agy', workspaceDir('unreadable'));
  const cancelled = await cancelTimedOut(sessionHandle, async () => storeRecord(sessionHandle, 'damaged'));
  assert.equal(cancelled.cancelled, true);
  assert.equal('state' in cancelled, false);
  assert.match(cancelled.message, /no end was observed within the wait.*may still be running/);
});

/** Makes the 15 second wait for a delegation run out at once. */
function skipDelegationWait(t) {
  const { setTimeout: realTimeout } = globalThis;
  t.mock.method(globalThis, 'setTimeout', (fn, ms, ...args) => realTimeout(fn, ms === 15_000 ? 0 : ms, ...args));
}

/** Makes every write of a task record fail, and leaves no place for the note on its end. */
function failFinalState(t, taskHandle) {
  const notADirectory = path.join(tempDir, 'notes-blocked');
  fs.writeFileSync(notADirectory, '');
  const notes = process.env.coagent8_END_NOTES_DIR;
  process.env.coagent8_END_NOTES_DIR = notADirectory;
  const restore = interceptWrites(handle => {
    if (handle === taskHandle) throw new Error('fixture EIO');
  });
  t.after(() => {
    restore();
    if (notes === undefined) delete process.env.coagent8_END_NOTES_DIR;
    else process.env.coagent8_END_NOTES_DIR = notes;
  });
}

for (const { name, status = 'cancelled', hangs, arrange, cancelled, taskState, message } of [
  {
    name: 'ends as cancelled',
    cancelled: true,
    taskState: 'cancelled',
    message: task => `Task '${task}' execution cancelled and final state stored.`,
  },
  {
    name: 'completes all the same',
    status: 'completed',
    cancelled: false,
    taskState: 'completed',
    message: task => `Task '${task}' was not cancelled: ${task} ended as completed.`,
  },
  {
    name: 'is still running after the wait',
    hangs: true,
    arrange: skipDelegationWait,
    cancelled: true,
    taskState: 'running',
    message: task => `Task '${task}' cancellation requested; final state is not stored yet.`,
  },
  {
    name: 'cannot store its final state',
    arrange: failFinalState,
    cancelled: true,
    taskState: 'running',
    message: task => `Task '${task}' ended, but its final state could not be stored: check the work tree with git status.`,
  },
]) {
  test(`a cancel by task_handle answers what its running task did: it ${name} (#495)`, async t => {
    composeExecutionCancellation();
    const { taskHandle, end } = await startTask(workspaceDir('by-task'), status, { hangs });
    arrange?.(t, taskHandle);
    try {
      const { structuredContent, content } = await handleSession({ action: 'cancel', task_handle: taskHandle });
      assert.deepEqual(structuredContent, { schemaVersion: 1, taskHandle, cancelled, state: taskState, message: message(taskHandle) });
      assert.equal(content[0].text, `> CoAgent8: ${message(taskHandle)}\nState: ${taskState}`);
    } finally {
      await end();
    }
  });
}

test('a cancel by task_handle with another workspace leaves the running task alone (#495)', async () => {
  const { taskHandle, end } = await startTask(workspaceDir('keep'), 'completed');
  try {
    await assert.rejects(handleSession({ action: 'cancel', task_handle: taskHandle, workspace_path: workspaceDir('keep-other') }), {
      code: 'SESSION_INVALID',
    });
  } finally {
    // An aborted task would have ended before this.
    assert.equal(readTask(taskHandle).state, 'running');
    await end();
  }
});

for (const { name, withSession = true, overrides = {}, taskState, message } of [
  {
    name: 'this server, on a session without a turn',
    taskState: 'running',
    message: (task, session) => `Session '${session}' has no running turn; nothing to cancel.`,
  },
  {
    name: 'this server, without a session',
    withSession: false,
    taskState: 'running',
    message: task => `Task '${task}' has no active local controller; nothing to cancel.`,
  },
  {
    name: 'a dead server',
    overrides: { serverPid: deadPid(), serverIdentity: undefined },
    taskState: 'interrupted',
    message: task => `Task '${task}' already ended (interrupted); nothing to cancel.`,
  },
]) {
  test(`a cancel by task_handle claims nothing for a task without a controller, recorded by ${name} (#495)`, async () => {
    const workspace = workspaceDir('no-controller');
    const session = withSession ? (await createSession('agy', workspace)).sessionHandle : undefined;
    const taskHandle = await writeTaskRecord(workspace, session, overrides);
    const { structuredContent, content } = await handleSession({ action: 'cancel', task_handle: taskHandle });
    const expected = message(taskHandle, session);
    assert.deepEqual(structuredContent, { schemaVersion: 1, taskHandle, cancelled: false, state: taskState, message: expected });
    assert.equal(content[0].text, `> CoAgent8: ${expected}\nState: ${taskState}`);
  });
}

/** A session whose turn a server that died still holds. */
async function deadOwnerSession(workspace, turnToken = randomUUID()) {
  const { sessionHandle } = await createSession('agy', workspace);
  editRecord(sessionHandle, record => Object.assign(record, { state: 'running', activePid: deadPid(), turnToken }));
  return sessionHandle;
}

for (const [name, turnToken] of [
  ['with a turn token', randomUUID()],
  ['without a turn token', null],
]) {
  test(`a session cancel reclaims the turn of a dead server ${name} (#495)`, async () => {
    composeExecutionCancellation();
    const workspace = workspaceDir('dead-owner');
    const sessionHandle = await deadOwnerSession(workspace, turnToken);
    await writeTaskRecord(workspace, sessionHandle, { serverPid: deadPid(), serverIdentity: undefined });
    const { structuredContent, content } = await handleSession({ action: 'cancel', session_handle: sessionHandle });
    assert.equal(structuredContent.cancelled, true);
    assert.equal(structuredContent.state, 'idle');
    assert.deepEqual(structuredContent.tasks, [], 'an interrupted task is not one that the cancel reached');
    assert.equal(structuredContent.message, `Session '${sessionHandle}' execution cancelled and resources released.`);
    assert.equal(content[0].text, `> CoAgent8: ${structuredContent.message}\nSession state: idle`);
    assert.equal(storedRecord(sessionHandle).activePid, null);
  });
}

test('a session cancel that cannot store the release of a turn is an error (#495)', async t => {
  composeExecutionCancellation();
  const sessionHandle = await deadOwnerSession(workspaceDir('no-release'));
  t.after(
    interceptWrites(handle => {
      if (handle === sessionHandle) throw new Error('fixture EIO');
    }),
  );
  await assert.rejects(handleSession({ action: 'cancel', session_handle: sessionHandle }), {
    message: 'Failed to lock session during cancellation: fixture EIO',
  });
});

test('a session cancel claims the cancel while one of its tasks has not ended otherwise (#495)', async () => {
  const workspace = workspaceDir('mixed');
  const { sessionHandle } = await createSession('agy', workspace);
  const completed = await writeTaskRecord(workspace, sessionHandle);
  const running = await writeTaskRecord(workspace, sessionHandle);
  setExecutionCanceller(async () => {
    await writeTask({ ...readTask(completed), state: 'completed', finishedAt: new Date().toISOString() });
    return 'settled';
  });
  try {
    const { structuredContent } = await handleSession({ action: 'cancel', session_handle: sessionHandle });
    assert.equal(structuredContent.cancelled, true);
    assert.deepEqual(Object.fromEntries(structuredContent.tasks.map(task => [task.taskHandle, task.state])), {
      [completed]: 'completed',
      [running]: 'running',
    });
  } finally {
    composeExecutionCancellation();
  }
});

test('a session cancel counts a task record it cannot read as neither ended nor stored (#495)', async () => {
  const { sessionHandle, taskHandle, end } = await startTask(workspaceDir('damaged-task'), 'cancelled', { hangs: true });
  try {
    const cancelled = await cancelTimedOut(sessionHandle, async () => {
      await releaseSessionTurn(sessionHandle);
      storeRecord(taskHandle, 'damaged');
    });
    assert.equal(cancelled.cancelled, true);
    assert.deepEqual(cancelled.tasks, [{ taskHandle, state: 'unreadable' }]);
    assert.match(cancelled.message, /cancellation requested\. The delegation has not stored its final state yet/);
  } finally {
    await end();
  }
});

test('a session cancel takes the end of its own task for that of a turn whose record it cannot read (#495)', async () => {
  const { sessionHandle, end } = await startTask(workspaceDir('damaged-session'), 'cancelled', { hangs: true });
  const cancelled = await cancelTimedOut(sessionHandle, async () => {
    await end();
    storeRecord(sessionHandle, 'damaged');
  });
  assert.equal('state' in cancelled, false);
  assert.equal(cancelled.message, `Session '${sessionHandle}' execution cancelled.`);
});

/**
 * A root with one task of each outcome that a cancel can leave open: of a live server with a turn and
 * before it, and of a dead server with a turn and before it.
 */
function openRoot() {
  const at = new Date().toISOString();
  const member = (pid, turn) => {
    const { taskHandle, sessionHandle } = taskRecord();
    if (turn) storeRecord(taskHandle, taskRecord({ taskHandle, state: 'running', finishedAt: undefined, serverPid: pid }));
    return { taskHandle, ...(turn ? { sessionHandle } : {}), pid, depth: 1, startedAt: at };
  };
  const live = member(process.pid, true);
  const starting = member(process.pid, false);
  const orphaned = member(deadPid(), true);
  const unstarted = member(deadPid(), false);
  // An earlier entry of a handle that the root holds again.
  const earlier = { ...orphaned, startedAt: new Date(0).toISOString(), endedAt: at };
  const tasks = [earlier, live, starting, orphaned, unstarted];
  const root = rootRecord({ calls: tasks.length, tasks });
  storeRecord(root.rootHandle, root);
  return { rootHandle: root.rootHandle, live, starting, orphaned, unstarted };
}

test('a root cancel names the tasks still stopping and those whose server ended (#495)', async t => {
  const { rootHandle, live, starting, orphaned, unstarted } = openRoot();
  const { now } = Date;
  const { setTimeout: realTimeout } = globalThis;
  let skipped = 0;
  t.mock.method(Date, 'now', () => now() + skipped);
  // The first poll of the root moves the clock past the end of the wait.
  t.mock.method(globalThis, 'setTimeout', (fn, ms, ...args) => {
    if (ms !== 100) return realTimeout(fn, ms, ...args);
    skipped = 15_000;
    return realTimeout(fn, 0, ...args);
  });

  const { structuredContent: cancelled, content } = await handleSession({ action: 'cancel', root_handle: rootHandle });
  const { ended, running, interrupted, tasks } = cancelled;
  assert.deepEqual(
    { ended, running, interrupted },
    { ended: [], running: [live.taskHandle, starting.taskHandle], interrupted: [orphaned.taskHandle] },
  );
  assert.deepEqual(
    tasks.map(task => task.state),
    ['running', 'starting', 'interrupted', 'not_started'],
  );
  assert.deepEqual(
    tasks.map(task => task.taskHandle),
    [live, starting, orphaned, unstarted].map(task => task.taskHandle),
  );
  assert.equal(
    cancelled.message,
    `Root ${rootHandle} is cancelled: 0 task(s) ended. Still stopping: ${live.taskHandle}, ${starting.taskHandle}; read the root again shortly. ` +
      `Their server ended: on Linux and macOS their processes normally end within a minute, but one that started its own session may still run: ${orphaned.taskHandle}.`,
  );
  assert.ok(content[0].text.startsWith(`> CoAgent8: ${cancelled.message}\n- ${live.taskHandle}: running\n`), content[0].text);
});

test('the cancel tool answers for a running task and for a root as session action cancel does (#495)', async () => {
  const workspace = workspaceDir('alias');
  const connection = await connect([workspace]);
  const tasks = [await startTask(workspace, 'cancelled'), await startTask(workspace, 'cancelled')];
  try {
    const [viaSession, viaCancel] = [
      await connection.call('session', { action: 'cancel', task_handle: tasks[0].taskHandle }),
      await connection.call('cancel', { task_handle: tasks[1].taskHandle }),
    ];
    assert.equal(viaSession.structuredContent.state, 'cancelled');
    assert.equal(
      JSON.stringify(viaCancel).replaceAll(tasks[1].taskHandle, 'TASK'),
      JSON.stringify(viaSession).replaceAll(tasks[0].taskHandle, 'TASK'),
    );

    // Tasks of a dead server stay open, so a second cancel of the root finds what the first one did.
    const { taskHandle, sessionHandle, startedAt } = taskRecord();
    const root = rootRecord({ calls: 1, tasks: [{ taskHandle, sessionHandle, pid: deadPid(), depth: 1, startedAt }] });
    storeRecord(root.rootHandle, root);
    const rootViaSession = await connection.call('session', { action: 'cancel', root_handle: root.rootHandle });
    assert.deepEqual(rootViaSession.structuredContent.interrupted, [taskHandle]);
    assert.deepEqual(await connection.call('cancel', { root_handle: root.rootHandle }), rootViaSession);
  } finally {
    await Promise.all(tasks.map(task => task.end()));
    await connection.close();
  }
});
