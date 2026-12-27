/** Where the state is kept, when it is opened, and what a caller gets when the database cannot be used. */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { spawnSync } = require('node:child_process');
const { DatabaseSync } = require('node:sqlite');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent8-state-'));
const { DATABASE_FILE } = require('../../src/storage/database.ts');
const { withProcessLock } = require('../../src/storage/process-lock.ts');
const { createHistoryWriter } = require('../../src/sessions/history/index.ts');
const { closeState, isStateOpen, openSettledState, openState, state, stopOpening, usesDatabase } = require('../../src/sessions/state.ts');
const { createExecutionBudget } = require('../../src/execution/runtime/budget.ts');
const { cancelTaskHandle, captureDelegation, startBackgroundTask } = require('../../src/execution/delegation.ts');
const { runTask } = require('../../src/execution/task.ts');
const { adapterRegistry } = require('../../src/backends/registry.ts');
const {
  acquireAndResolveSession,
  createSession,
  getSession,
  listSessions,
  pruneExpiredSessions,
} = require('../../src/sessions/session.ts');
const { findRootOfSession, pruneRoots } = require('../../src/sessions/roots.ts');
const { createTaskHandle, pruneTasks, readTask, writeFinalTask, writeTask } = require('../../src/sessions/tasks.ts');
const { runWaitCli } = require('../../src/sessions/wait-cli.ts');
const { handleSession } = require('../../src/mcp/tools/session.tool.ts');
const { ageRecord, rootRecord, sessionRecord, storeRecord, storedHandles, taskRecord } = require('../helpers/records.cjs');

const environment = { ...process.env };
test.beforeEach(() => {
  process.env.coagent8_DIR = fs.mkdtempSync(path.join(root, 'case-'));
  process.env.COAGENT8_TEST_STATE = 'sqlite';
});
test.afterEach(() => {
  closeState();
  for (const name of ['coagent8_DIR', 'COAGENT8_TEST_STATE', 'COAGENT8_TEST_ENVIRONMENT']) {
    if (environment[name] === undefined) delete process.env[name];
    else process.env[name] = environment[name];
  }
});
test.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }));

const databaseFile = () => path.join(process.env.coagent8_DIR, DATABASE_FILE);
/** Everything the database left on the disk. On POSIX, reading the file here would drop the locks of this process. */
const stored = () =>
  run(`
    const file = ${JSON.stringify(databaseFile())};
    const texts = [file, file + '-wal'].filter(fs.existsSync).map(name => fs.readFileSync(name, 'latin1').match(/PRIVATE_[A-Z]+/g) ?? []);
    console.log([...new Set(texts.flat())].sort().join());`);
function output() {
  let text = '';
  return { write: chunk => ((text += chunk), true), text: () => text };
}
/** Runs a script with the repository's modules in a process of its own. */
function run(script) {
  const child = spawnSync(process.execPath, ['--require', 'tsx/cjs', '-e', script], {
    cwd: path.resolve(__dirname, '../..'),
    encoding: 'utf8',
    timeout: 30_000,
    windowsHide: true,
  });
  assert.equal(child.status, 0, child.stderr || String(child.error ?? child.signal));
  return child.stdout.trim();
}

test('the variable alone leaves a user on files', async () => {
  delete process.env.COAGENT8_TEST_ENVIRONMENT;
  assert.equal(usesDatabase(), false);
  await openState();
  const { sessionHandle } = await createSession('agy', process.env.coagent8_DIR);
  assert.ok(fs.existsSync(path.join(process.env.coagent8_DIR, 'sessions', `${sessionHandle}.json`)));
  assert.equal(fs.existsSync(databaseFile()), false);
});

test('with the variable in the test environment all state is in the database', async () => {
  await openState();
  const { sessionHandle } = await createSession('agy', process.env.coagent8_DIR);
  const task = taskRecord({ taskHandle: createTaskHandle(), sessionHandle });
  await writeTask(task);
  assert.equal(readTask(task.taskHandle).sessionHandle, sessionHandle);
  const folders = fs.readdirSync(process.env.coagent8_DIR, { withFileTypes: true }).filter(entry => entry.isDirectory());
  assert.deepEqual(folders, [], 'only fences are at the places of the old folders');
  closeState();
  assert.throws(() => state(), /before it was opened/);
  await openState();
  assert.equal(getSession(sessionHandle).sessionHandle, sessionHandle, 'it is there after the next opening');
});

test('a database that cannot be used stays a failure until the cause is gone', async () => {
  await openState();
  const { sessionHandle } = await createSession('agy', process.env.coagent8_DIR);
  closeState();
  const connection = new DatabaseSync(databaseFile());
  try {
    connection.exec('PRAGMA user_version = 2000');
    const newer = { name: 'DatabaseError', failure: 'newer' };
    await assert.rejects(openState(), newer);
    assert.throws(() => getSession(sessionHandle), newer);
    assert.throws(() => listSessions(process.env.coagent8_DIR), newer);
    await assert.rejects(createSession('agy', process.env.coagent8_DIR), newer);
    connection.exec('PRAGMA user_version = 1000');
  } finally {
    connection.close();
  }
  await openState();
  assert.equal(getSession(sessionHandle).sessionHandle, sessionHandle);
});

/** Keeps every migration of the data directory waiting until the returned function is called. */
async function holdMigration() {
  let release;
  let section;
  const held = new Promise(resolve => {
    section = withProcessLock(path.join(process.env.coagent8_DIR, 'migration.lock'), () => {
      resolve();
      return new Promise(end => (release = end));
    });
  });
  await held;
  return () => {
    release();
    return section;
  };
}

test('a cancelled call ends with its own reason while the opening goes on, and the end of the process ends the opening', async () => {
  const release = await holdMigration();
  await assert.rejects(openState({ abortSignal: AbortSignal.abort() }), { name: 'ToolError', code: 'ABORTED' });
  const controller = new AbortController();
  const cancelled = openState({ abortSignal: controller.signal });
  const patient = openState();
  controller.abort(new Error('cancelled by the client'));
  await assert.rejects(cancelled, { name: 'ToolError', code: 'ABORTED', message: 'cancelled by the client' });
  assert.equal(isStateOpen(), false);
  await release();
  await patient;
  assert.equal(isStateOpen(), true);
  closeState();

  fs.rmSync(path.join(process.env.coagent8_DIR, 'migration.json'));
  const releaseAgain = await holdMigration();
  const stopped = assert.rejects(openState(), { code: 'ABORTED', message: /shutting down/ });
  await stopOpening();
  await stopped;
  await releaseAgain();
  await openState();
});

test('the state is opened for a list only when no data has to be moved', async () => {
  assert.equal(await openSettledState(), false);
  assert.deepEqual(fs.readdirSync(process.env.coagent8_DIR), []);
  await openState();
  closeState();
  assert.equal(await openSettledState(), true);
  closeState();
  fs.rmSync(path.join(process.env.coagent8_DIR, 'history'));
  assert.equal(await openSettledState(), false, 'a fence is missing');
});

test('state that cannot be used refuses a turn with its own error, not with a warning about the sweep', async t => {
  let turns = 0;
  t.mock.property(adapterRegistry, 'agy', {
    id: 'agy',
    name: 'fixture',
    probe: async () => ({ installed: true, version: 'fixture', config: { defaultModel: 'fixture-model' } }),
    execute: async () => {
      turns++;
      return { status: 'completed', isError: false, output: 'the answer', truncated: false };
    },
  });
  fs.writeFileSync(databaseFile(), 'damaged');
  const warnings = output();
  const { mock } = t.mock.method(process.stderr, 'write', warnings.write);
  try {
    const request = { prompt: 'p', publicInput: 'p', args: { backend: 'agy' }, cwd: process.env.coagent8_DIR };
    // Without the server, which opens the state before it: here the turn itself does.
    await assert.rejects(runTask('consult', request), { name: 'DatabaseError', failure: 'corrupt' });
  } finally {
    mock.restore();
  }
  assert.doesNotMatch(warnings.text(), /did not finish/);
  assert.equal(turns, 0);
  assert.equal(fs.readFileSync(databaseFile(), 'utf8'), 'damaged');
});

test('open state keeps no process alive', () => {
  const started = performance.now();
  run(`
    const { openState } = require('./src/sessions/state.ts');
    const { createRoot } = require('./src/sessions/roots.ts');
    openState().then(() => createRoot()).then(() => console.log('done'));`);
  assert.ok(performance.now() - started < 20_000);
});

test('what the VS Code extension asks loads no database', () => {
  const loaded = run(`
    const activity = require('./src/sessions/activity.ts');
    const modules = Object.keys(require.cache).filter(file => /src[\\\\/]storage[\\\\/]database/.test(file));
    activity.hasActiveServerCalls();
    console.log(JSON.stringify([modules.length, process.moduleLoadList.includes('NativeModule sqlite')]));`);
  assert.deepEqual(JSON.parse(loaded), [0, false], 'activity.ts imports no database module, and the question opens none');
});

test('closing a session with delete_history leaves its history and task texts nowhere in the database files', async () => {
  await openState();
  const workspace = process.env.coagent8_DIR;
  const reader = new DatabaseSync(databaseFile(), { readOnly: true });
  const finished = async () => {
    const { sessionHandle } = await createSession('agy', workspace);
    const taskHandle = createTaskHandle();
    await writeTask(
      taskRecord({
        taskHandle,
        sessionHandle,
        workspace,
        originalTask: 'PRIVATE_TASK '.repeat(500),
        messages: ['PRIVATE_MESSAGE'],
        result: { text: 'the answer', isError: false },
      }),
    );
    const writer = createHistoryWriter(sessionHandle, workspace, 'agy', randomUUID());
    writer.accept({ type: 'user_message', text: 'PRIVATE_QUESTION' });
    writer.accept({ type: 'assistant_message', messageId: 'm', text: 'PRIVATE_ANSWER '.repeat(500) });
    await writer.flush();
    return { sessionHandle, taskHandle };
  };
  const close = async sessionHandle => {
    const answer = await handleSession({ action: 'close', session_handle: sessionHandle, delete_history: true }, workspace);
    return answer.content[0].text;
  };
  try {
    const first = await finished();
    assert.equal(stored(), 'PRIVATE_ANSWER,PRIVATE_MESSAGE,PRIVATE_QUESTION,PRIVATE_TASK');
    assert.doesNotMatch(await close(first.sessionHandle), /can still be in the database files/);
    assert.equal(readTask(first.taskHandle).originalTask, undefined);
    assert.equal(stored(), '');

    const second = await finished();
    reader.exec('BEGIN');
    reader.prepare('SELECT count(*) FROM tasks').get();
    assert.match(await close(second.sessionHandle), /can still be in the database files on the disk.*Close with delete_history again/);
    assert.equal(readTask(second.taskHandle).originalTask, undefined);
    reader.exec('COMMIT');
    assert.doesNotMatch(await close(second.sessionHandle), /can still be in the database files/);
    assert.equal(stored(), '');
  } finally {
    reader.close();
  }
});

test('a result too long for the database leaves the end of its task with a note', async () => {
  await openState();
  const task = taskRecord({ state: 'running', finishedAt: undefined });
  await writeTask(task);
  const text = 'x'.repeat(8 * 1024 * 1024);
  assert.equal(await writeFinalTask({ ...task, state: 'completed', result: { text, isError: false } }), true);
  const ended = readTask(task.taskHandle);
  assert.equal(ended.state, 'failed');
  assert.match(ended.result.text, /could not be stored/);
});

test('wait opens the database only to read, and an end note answers when it cannot be opened', async () => {
  const wait = async handle => {
    const out = output();
    const err = output();
    const code = await runWaitCli([handle, '--timeout-ms', '200'], out, err);
    closeState();
    return { code, out: out.text(), err: err.text() };
  };
  const task = taskRecord({ result: { text: 'the answer', isError: false } });
  const none = await wait(task.taskHandle);
  assert.equal(none.code, 1);
  assert.match(none.err, /^No task /);
  assert.deepEqual(fs.readdirSync(process.env.coagent8_DIR), [], 'a wait creates nothing');

  await openState();
  await writeTask(task);
  closeState();
  const read = await wait(task.taskHandle);
  assert.equal(read.code, 0, read.err);
  assert.match(read.out, /the answer/);

  await openState();
  const noted = taskRecord({ result: { text: 'the noted answer', isError: false } });
  await writeFinalTask(noted, async () => {
    throw new Error('simulated ENOSPC');
  });
  closeState();
  fs.writeFileSync(databaseFile(), 'damaged');
  const refused = await wait(task.taskHandle);
  assert.equal(refused.code, 1);
  assert.match(refused.err, /is damaged\. CoAgent8 did not repair or replace it\./);
  const answered = await wait(noted.taskHandle);
  assert.match(answered.out, /could not be stored/);
  assert.equal(fs.readFileSync(databaseFile(), 'utf8'), 'damaged');
});

/** Changes the open database as another process does. */
function change(sql) {
  const connection = new DatabaseSync(databaseFile());
  try {
    connection.exec(sql);
  } finally {
    connection.close();
  }
}

const LONG_AGO = new Date(Date.now() - 30 * 24 * 3600_000);
for (const [kind, sweep, storeOld] of [
  [
    'tasks',
    pruneTasks,
    digit => {
      const task = taskRecord({ taskHandle: `task_${digit.repeat(32)}` });
      storeRecord(task.taskHandle, task);
      ageRecord(task.taskHandle, LONG_AGO);
      return task.taskHandle;
    },
  ],
  [
    'roots',
    pruneRoots,
    digit => {
      const root = rootRecord({ rootHandle: `root_${digit.repeat(32)}`, createdAt: LONG_AGO.toISOString() });
      storeRecord(root.rootHandle, root);
      return root.rootHandle;
    },
  ],
  [
    'sessions',
    () => pruneExpiredSessions(true),
    digit => {
      const session = sessionRecord({ sessionHandle: `syn_sess_${digit.repeat(24)}`, lastUsedAt: LONG_AGO.toISOString() });
      storeRecord(session.sessionHandle, session);
      return session.sessionHandle;
    },
  ],
]) {
  test(`the sweep of old ${kind} goes on after a removal that the database refuses`, async t => {
    await openState();
    const [, kept] = ['a', 'b', 'c'].map(storeOld);
    change(`CREATE TRIGGER fixture BEFORE DELETE ON ${kind} WHEN OLD.handle = '${kept}' BEGIN SELECT RAISE(ABORT, 'refused here'); END`);
    const warnings = output();
    const { mock } = t.mock.method(process.stderr, 'write', warnings.write);
    try {
      await sweep();
    } finally {
      mock.restore();
    }
    assert.deepEqual(storedHandles(kind), [kept]);
    assert.match(warnings.text(), new RegExp(`^[^\\n]*${kept}[^\\n]*refused here[^\\n]*\\n$`), 'one warning');
  });

  test(`the sweep of old ${kind} ends when the whole database fails`, async t => {
    await openState();
    const handles = ['a', 'b', 'c'].map(storeOld);
    const table = state()[kind];
    const { place } = table;
    const tried = [];
    t.mock.method(table, 'place', handle => {
      const placed = place(handle);
      const apply = (...args) => {
        tried.push(handle);
        change('PRAGMA user_version = 2000');
        return placed.apply(...args);
      };
      return { ...placed, apply };
    });
    await assert.rejects(sweep(), { name: 'DatabaseError', failure: 'newer' });
    assert.deepEqual(tried, handles.slice(0, 1));
    assert.deepEqual(storedHandles(kind), handles);
  });
}

test('beside a damaged root the refusal advises no deletion of a file, which the database has not', async () => {
  await openState();
  const { rootHandle } = rootRecord();
  storeRecord(rootHandle, 'damaged');
  assert.throws(
    () => findRootOfSession('syn_sess_0123456789abcdef01234567'),
    err => {
      assert.equal(err.code, 'PROTOCOL_ERROR');
      assert.ok(err.message.includes(rootHandle), err.message);
      assert.match(err.message, /Start a new task without session_handle/);
      assert.doesNotMatch(err.message, /delet|file|\.json/);
      return true;
    },
  );
});

/** Starts a `delegate` task whose turn ends with `outcome` once the test lets it, or when it is cancelled. */
async function startWorker(outcome) {
  const { sessionHandle } = await createSession('claude', process.env.coagent8_DIR, 'native-1', 'workspace-write', 'delegate');
  let end;
  const ended = new Promise(resolve => (end = resolve));
  const { task } = await startBackgroundTask({
    role: 'delegate',
    publicInput: 'Add a file',
    args: {},
    cwd: process.env.coagent8_DIR,
    scope: [],
    format: ({ isError }) => ({ text: 'the answer', isError }),
    options: {},
    run: async env => {
      await env.onTurnStart({ sessionHandle, backend: 'claude', model: null });
      env.signal.addEventListener('abort', () => end(), { once: true });
      await ended;
      return { isError: false, provider: 'claude', meta: {}, warnings: [], sessionHandle, ...outcome };
    },
  });
  return { taskHandle: task.taskHandle, settled: captureDelegation(sessionHandle), end };
}
const COMPLETED = { result: { status: 'completed', output: 'the answer' } };
const LIMITED = {
  isError: true,
  result: {
    status: 'failed',
    isError: true,
    output: '',
    error: { code: 'RATE_LIMITED', retryable: true, message: 'Usage limit reached.' },
  },
};

for (const [state, outcome] of [
  ['completed', COMPLETED],
  ['rate_limited', LIMITED],
]) {
  test(`a session that cannot be read costs the end of a ${state} task only what it would have told`, async () => {
    await openState();
    const worker = await startWorker(outcome);
    change('ALTER TABLE sessions RENAME TO sessions_kept');
    worker.end();
    assert.equal(await worker.settled(), 'stored');
    const task = readTask(worker.taskHandle);
    assert.equal(task.state, state);
    assert.equal(task.result.text, 'the answer');
    assert.equal(task.nativeSessionId, undefined);
    assert.equal(task.resumeAfter, undefined);
  });

  test(`a waiter learns the end of a ${state} task whose database became unusable`, async () => {
    await openState();
    const worker = await startWorker(outcome);
    change('PRAGMA user_version = 2000');
    worker.end();
    assert.equal(await worker.settled(), 'stored');
    assert.match(readTask(worker.taskHandle).result.text, /could not be stored/);
    closeState();
    const out = output();
    assert.equal(await runWaitCli([worker.taskHandle, '--timeout-ms', '0'], out, out), 1);
    assert.match(out.text(), /state: failed[^]*could not be stored/);
  });
}

test('a running task is cancelled by its handle also when its record cannot be read', async () => {
  await openState();
  const worker = await startWorker(COMPLETED);
  change('PRAGMA user_version = 2000');
  assert.equal((await cancelTaskHandle(worker.taskHandle, process.env.coagent8_DIR)).cancelled, true);
  assert.equal(await worker.settled(), 'stored');
});

test('the creation of a session waits for the database only as long as its caller', async () => {
  await openState();
  const workspace = process.env.coagent8_DIR;
  const holder = new DatabaseSync(databaseFile());
  holder.exec('BEGIN IMMEDIATE');
  try {
    const controller = new AbortController();
    const aborted = acquireAndResolveSession(null, 'codex', workspace, { abortSignal: controller.signal });
    setImmediate(() => controller.abort());
    await assert.rejects(aborted, { name: 'ToolError', code: 'ABORTED' });

    const budget = createExecutionBudget({ totalBudgetMs: 100, teardownAllowanceMs: 50 });
    await assert.rejects(acquireAndResolveSession(null, 'codex', workspace, { budget }), { name: 'ToolError', code: 'TIMEOUT' });
    budget.dispose();

    const started = performance.now();
    await assert.rejects(acquireAndResolveSession(null, 'codex', workspace, { timeoutMs: 20 }), { name: 'LockTimeoutError' });
    assert.ok(performance.now() - started < 4000, 'less than the default wait of 5000 ms');
  } finally {
    holder.exec('ROLLBACK');
    holder.close();
  }
  assert.deepEqual(listSessions(workspace), [], 'nothing was created');
});
