'use strict';

require('../helpers/open-state.cjs');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const childProcess = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// #380: changes of session, task and root records in the shape a synchronous transaction can carry out.

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent8 record update-'));
process.env.coagent8_DIR = path.join(tempDir, 'data');
process.env.coagent8_END_NOTES_DIR = path.join(tempDir, 'notes');
delete process.env.coagent8_SESSIONS;
delete process.env.coagent8_SESSIONS_DIR;

const { updateRecord, recordedProcessAlive } = require('../../src/sessions/record-update.ts');
const sessions = require('../../src/sessions/session.ts');
const tasks = require('../../src/sessions/tasks.ts');
const roots = require('../../src/sessions/roots.ts');
const { DamagedRecordError } = require('../../src/sessions/record-store.ts');
const { state } = require('../../src/sessions/state.ts');
const { acquireWriterLease, WRITER_RECORD_FILE, WRITERS_DIRECTORY } = require('../../src/sessions/writer.ts');
const {
  sessionRecord,
  taskRecord,
  rootRecord,
  storeRecord,
  storedRecord,
  editRecord,
  ageRecord,
  storedHandles,
  claimOf,
  holdRecord,
  interceptWrites,
  isAnyRecordHeld,
} = require('../helpers/records.cjs');
const { inProcessLocks, withFileLock } = require('../../src/storage/lock.ts');

test.after(() => fs.rmSync(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }));

/** Holds the lock of a file, with the same answer as `holdRecord`. */
async function holdFile(file) {
  let end;
  const ended = new Promise(resolve => (end = resolve));
  let holding;
  await new Promise((resolve, reject) => {
    holding = withFileLock(file, () => {
      resolve();
      return ended;
    });
    holding.catch(reject);
  });
  // Whoever waits for the lock in this process replaces the end of its queue.
  const key = path.resolve(file);
  const queueEnd = inProcessLocks.get(key);
  const release = () => {
    end();
    return holding;
  };
  return Object.assign(release, { isAwaited: () => inProcessLocks.get(key) !== queueEnd });
}

const DAY = 24 * 3600_000;
const LONG_AGO = new Date(Date.now() - 30 * DAY);
const taskHandle = digit => `task_${digit.repeat(32)}`;
/** The tests rely on no process having this PID. */
const DEAD = 2 ** 22 + 1;
/** Another process that lives as long as this test: the runner that started it. */
const OTHER = process.ppid;

/** The leases that exist now below a directory. */
function leases(dir) {
  return fs.readdirSync(dir, { recursive: true }).filter(name => name.endsWith('.lease'));
}

function gitDirectory() {
  return fs.mkdtempSync(path.join(tempDir, 'git-'));
}

test('no process is asked about and none is started while a record is locked', async t => {
  const asked = [];
  const locked = [];
  const note = question => {
    asked.push(question);
    if (leases(tempDir).length || isAnyRecordHeld()) locked.push(`${question} ${new Error().stack.split('\n').slice(3, 7).join(' ')}`);
  };
  const kill = process.kill;
  t.mock.method(process, 'kill', (pid, signal) => {
    note(`kill ${pid}`);
    return kill.call(process, pid, signal);
  });
  const spawnSync = childProcess.spawnSync;
  t.mock.method(childProcess, 'spawnSync', (...args) => {
    note(`start ${args[0]}`);
    return spawnSync(...args);
  });

  const old = LONG_AGO.toISOString();
  for (const pid of [DEAD, OTHER]) {
    // An identity the process does not have: for the live one the system is asked for the real one, past the cache too.
    const owner = { activePid: pid, activePidIdentity: 'another', activeTurnAt: 1, turnToken: null, state: 'running' };
    const session = sessionRecord(owner);
    storeRecord(session.sessionHandle, session);
    const { ok, data } = await sessions.acquireSessionTurn(session.sessionHandle);
    assert.equal(ok, true, 'the turn of a process that is gone is taken over');
    await sessions.releaseSessionTurn(session.sessionHandle, data.token);
    editRecord(session.sessionHandle, record => Object.assign(record, owner));
    await sessions.updateSession(session.sessionHandle, { model: 'm' });
    await sessions.cancelSession(session.sessionHandle);
    editRecord(session.sessionHandle, record => Object.assign(record, owner));
    await sessions.closeSession(session.sessionHandle);
    const expired = sessionRecord({ ...owner, lastUsedAt: old });
    storeRecord(expired.sessionHandle, expired);
    await sessions.pruneExpiredSessions(true);
    assert.equal(storedRecord(expired.sessionHandle), null);

    const task = taskRecord({ state: 'running', serverPid: pid, serverIdentity: 'another', originalTask: 'x' });
    storeRecord(task.taskHandle, { ...task, continuedBy: taskHandle('e'), continuedByPid: pid, continuedByIdentity: 'another' });
    await tasks.claimTaskContinuation(task.taskHandle, taskHandle('f'));
    await tasks.releaseTaskContinuation(task.taskHandle, taskHandle('f'));
    await tasks.stripSessionTaskTexts(task.sessionHandle);
    storeRecord(task.taskHandle, task);
    ageRecord(task.taskHandle, LONG_AGO);
    await tasks.pruneTasks();
    assert.equal(storedRecord(task.taskHandle), null);
    storeRecord(claimOf(task.taskHandle), { pid, identity: 'another', token: 'old' });
    await (
      await tasks.claimTaskRequest(task.taskHandle)
    )();

    const gitDir = gitDirectory();
    const writer = { file: path.join(gitDir, WRITER_RECORD_FILE), token: 'old' };
    const gone = { pid, pidIdentity: 'another', token: 'old', startedAt: 'x', workerGroups: [DEAD] };
    fs.writeFileSync(writer.file, JSON.stringify(gone));
    const entry = { taskHandle: taskHandle('1'), pid, pidIdentity: 'another', writer, depth: 1, startedAt: old };
    const root = rootRecord({ createdAt: old, tasks: [entry] });
    storeRecord(root.rootHandle, root);
    await roots.reserveRootTask(root.rootHandle, { taskHandle: taskHandle('2') });
    await roots.bindRootTask(root.rootHandle, taskHandle('2'), 'syn_sess_x', writer);
    await roots.reserveRootCall(root.rootHandle, taskHandle('2'));
    await roots.touchRootTask(root.rootHandle);
    await roots.refundRootTask(root.rootHandle, taskHandle('2'));
    await roots.reserveRootTask(root.rootHandle, { taskHandle: taskHandle('3') });
    await roots.endRootTask(root.rootHandle, taskHandle('3'));
    await roots.cancelRoot(root.rootHandle);
    await roots.pruneRoots();
    assert.equal(storedRecord(root.rootHandle), null);

    fs.mkdirSync(path.join(gitDir, WRITERS_DIRECTORY));
    fs.writeFileSync(path.join(gitDir, WRITERS_DIRECTORY, 'gone.json'), JSON.stringify({ ...gone, claim: ['a'] }));
    const claim = await acquireWriterLease(gitDir, undefined, ['a']);
    fs.writeFileSync(path.join(gitDir, WRITERS_DIRECTORY, 'gone.json'), JSON.stringify({ ...gone, claim: ['b'] }));
    await claim.release();
    assert.deepEqual(fs.readdirSync(path.join(gitDir, WRITERS_DIRECTORY)), []);
    await (await acquireWriterLease(gitDir)).release();
  }
  assert.ok(asked.length > 20, `the operations asked about processes: ${asked.length}`);
  assert.deepEqual(locked, []);
});

/**
 * Starts `update` while the record is held, waits until it queues for the record, so that it has asked
 * its questions, then changes the record before the update gets it.
 */
async function changedBeforeLock(hold, update, change) {
  const release = await hold();
  let ended = false;
  // Observed at once: a refusal must not count as unhandled while the holder ends.
  const outcome = update()
    .then(
      value => ({ value }),
      error => ({ error }),
    )
    .finally(() => (ended = true));
  try {
    while (!release.isAwaited()) {
      assert.equal(ended, false, 'the update waits for the record');
      await new Promise(setImmediate);
    }
    change();
  } finally {
    await release();
  }
  return outcome;
}

test('an update whose record names another live process by the time it is locked judges that process', async () => {
  const session = sessionRecord();
  storeRecord(session.sessionHandle, session);
  const turn = await changedBeforeLock(
    () => holdRecord(),
    () => sessions.acquireSessionTurn(session.sessionHandle),
    () => editRecord(session.sessionHandle, record => Object.assign(record, { state: 'running', activePid: OTHER, turnToken: null })),
  );
  assert.match(turn.value.error, /busy/);
  assert.equal(storedRecord(session.sessionHandle).activePid, OTHER);

  const root = rootRecord();
  root.limits.maxConcurrent = 1;
  storeRecord(root.rootHandle, root);
  const entry = { taskHandle: taskHandle('1'), pid: OTHER, depth: 1, startedAt: new Date().toISOString() };
  const reservation = await changedBeforeLock(
    () => holdRecord(),
    () => roots.reserveRootTask(root.rootHandle, { taskHandle: taskHandle('2') }),
    () => editRecord(root.rootHandle, record => record.tasks.push(entry)),
  );
  assert.equal(reservation.error?.code, 'ROOT_LIMIT');
  assert.equal(storedRecord(root.rootHandle).calls, 0);

  const claim = claimOf(taskHandle('4'));
  const start = await changedBeforeLock(
    () => holdRecord(),
    () => tasks.claimTaskRequest(taskHandle('4')),
    () => storeRecord(claim, { pid: OTHER, token: 'theirs' }),
  );
  assert.equal(start.error?.code, 'SESSION_BUSY');
  assert.equal(storedRecord(claim).token, 'theirs');

  const gitDir = gitDirectory();
  const writer = path.join(gitDir, WRITER_RECORD_FILE);
  const lease = await changedBeforeLock(
    () => holdFile(writer),
    () => acquireWriterLease(gitDir),
    () => fs.writeFileSync(writer, JSON.stringify({ pid: OTHER, token: 'theirs', startedAt: 'x' })),
  );
  assert.equal(lease.error?.code, 'SESSION_BUSY');
  assert.equal(JSON.parse(fs.readFileSync(writer, 'utf8')).token, 'theirs');
});

test('a sweep keeps an old root and an old task that came to life before it locked them', async () => {
  const root = rootRecord({ createdAt: LONG_AGO.toISOString() });
  storeRecord(root.rootHandle, root);
  const entry = { taskHandle: taskHandle('1'), pid: OTHER, depth: 1, startedAt: new Date().toISOString() };
  await changedBeforeLock(
    () => holdRecord(),
    () => roots.pruneRoots(),
    () => editRecord(root.rootHandle, record => record.tasks.push(entry)),
  );
  assert.equal(storedRecord(root.rootHandle)?.tasks.length, 1);

  const task = taskRecord();
  storeRecord(task.taskHandle, task);
  ageRecord(task.taskHandle, LONG_AGO);
  await changedBeforeLock(
    () => holdRecord(),
    () => tasks.pruneTasks(),
    () => {
      editRecord(task.taskHandle, record => Object.assign(record, { state: 'running', serverPid: OTHER, continuedBy: taskHandle('9') }));
      // As old as before, so that what the record says keeps it and not the time of this write.
      ageRecord(task.taskHandle, LONG_AGO);
    },
  );
  assert.equal(storedRecord(task.taskHandle)?.continuedBy, taskHandle('9'));
});

test('an update starts over only so often, and writes nothing when every round finds another process', async () => {
  const file = path.join(tempDir, 'restless.json');
  let reads = 0;
  let changes = 0;
  await assert.rejects(
    updateRecord({
      file,
      read: () => ({ pid: DEAD + ++reads }),
      processes: (record, answers) => void recordedProcessAlive(record.pid, undefined, answers),
      change: () => {
        changes++;
        return { write: {}, result: undefined };
      },
    }),
    { code: 'SESSION_BUSY', message: /restless\.json kept changing.*try again/ },
  );
  assert.equal(changes, 0);
  assert.equal(reads, 128, 'two reads in each of 64 rounds');
  assert.equal(fs.existsSync(file), false);
});

const NO_ABORT = { abortSignal: new AbortController().signal };
const SUCCESSOR = taskHandle('8');
for (const [operation, prepare, looksBefore = 0] of [
  ['updating a session', () => restlessSession(handle => sessions.updateSession(handle, { model: 'm' }))],
  ['closing a session', () => restlessSession(handle => sessions.closeSession(handle))],
  // It looks once more, before it stops anything (#507).
  ['cancelling a session', () => restlessSession(handle => sessions.cancelSession(handle)), 1],
  ['starting a turn', () => restlessSession(handle => sessions.acquireSessionTurn(handle, NO_ABORT))],
  ['continuing a task', () => restlessTask(handle => tasks.claimTaskContinuation(handle, SUCCESSOR))],
  [
    'reserving on a root',
    () => {
      const root = rootRecord();
      const { rootHandle: handle } = root;
      const entry = { taskHandle: taskHandle('1'), depth: 1, startedAt: new Date().toISOString() };
      const store = pid => storeRecord(handle, { ...root, tasks: [{ ...entry, pid }] });
      return { stored: () => storedRecord(handle), store, call: () => roots.reserveRootTask(handle, { taskHandle: taskHandle('2') }) };
    },
  ],
  [
    'claiming a request',
    () => {
      const handle = taskHandle('7');
      const store = pid => storeRecord(claimOf(handle), { pid, token: 'theirs' });
      return { stored: () => storedRecord(claimOf(handle)), store, call: () => tasks.claimTaskRequest(handle) };
    },
  ],
  [
    'taking a work tree',
    () => {
      const gitDir = gitDirectory();
      const file = path.join(gitDir, WRITER_RECORD_FILE);
      const store = pid => fs.writeFileSync(file, JSON.stringify({ pid, token: 'theirs', startedAt: 'x' }));
      return { stored: () => JSON.parse(fs.readFileSync(file, 'utf8')), store, call: () => acquireWriterLease(gitDir) };
    },
  ],
]) {
  test(`${operation} gives up with SESSION_BUSY and nothing changed when its record names another process in every round`, async t => {
    const { stored, store, call } = prepare();
    let newest = DEAD;
    store(newest);
    const kill = process.kill;
    // The question about the newest process is the moment in which the record names the next one.
    t.mock.method(process, 'kill', (pid, signal) => {
      if (signal === 0 && pid === newest) store(++newest);
      return kill.call(process, pid, signal);
    });
    await assert.rejects(call(), { code: 'SESSION_BUSY', message: /kept changing.*try again/ });
    assert.equal(newest - DEAD, 64 + looksBefore, 'one other process in each round');
    const left = stored();
    store(newest);
    assert.deepEqual(left, stored(), 'no round wrote anything');
  });
}

/** A session whose record can name any process as the one running its turn. */
function restlessSession(call) {
  const session = sessionRecord({ state: 'running' });
  const { sessionHandle: handle } = session;
  return {
    stored: () => storedRecord(handle),
    store: pid => storeRecord(handle, { ...session, activePid: pid }),
    call: () => call(handle),
  };
}

/** A running task whose record can name any process as its server. */
function restlessTask(call) {
  const task = taskRecord({ state: 'running' });
  const { taskHandle: handle } = task;
  return { stored: () => storedRecord(handle), store: pid => storeRecord(handle, { ...task, serverPid: pid }), call: () => call(handle) };
}

test('a refusal is thrown after its record is stored, and a change that throws stores nothing', async () => {
  const file = path.join(tempDir, 'refused.json');
  const read = () => JSON.parse(fs.readFileSync(file, 'utf8'));
  fs.writeFileSync(file, JSON.stringify({ counted: 1 }));
  let seen;
  const stored = () => (seen = { ...read(), locked: fs.existsSync(`${file}.lease`) });
  await assert.rejects(
    updateRecord({ file, read, change: record => ({ write: { counted: record.counted + 1 }, refusal: new Error('refused'), stored }) }),
    /refused/,
  );
  assert.deepEqual(read(), { counted: 2 });
  assert.deepEqual(seen, { counted: 2, locked: true });

  await assert.rejects(
    updateRecord({
      file,
      read,
      change: record => {
        record.counted++;
        throw new Error('invalid');
      },
    }),
    /invalid/,
  );
  assert.deepEqual(read(), { counted: 2 });
});

test('one of two claims made at once in this process continues the task', async () => {
  const task = taskRecord();
  storeRecord(task.taskHandle, task);
  const claims = await Promise.allSettled(['5', '6'].map(digit => tasks.claimTaskContinuation(task.taskHandle, taskHandle(digit))));
  assert.deepEqual(claims.map(claim => claim.status).sort(), ['fulfilled', 'rejected']);
  assert.equal(claims.find(claim => claim.status === 'rejected').reason.code, 'SESSION_BUSY');
  assert.equal(storedRecord(task.taskHandle).continuedBy, claims.find(claim => claim.value).value.continuedBy);
});

test('a call cancelled while its session is created starts no turn and leaves no session', async () => {
  const before = storedHandles('sessions');
  const controller = new AbortController();
  let writes = 0;
  const endInterception = interceptWrites(() => {
    writes++;
    controller.abort();
  });
  try {
    await assert.rejects(sessions.acquireAndResolveSession(null, 'codex', tempDir, { abortSignal: controller.signal }), {
      code: 'ABORTED',
    });
  } finally {
    endInterception();
  }
  assert.equal(writes, 1, 'the record was created, and no turn was written into it');
  assert.deepEqual(storedHandles('sessions'), before);
});

test('a write of a new session that fails once the caller gave up is reported as the end of the call', async () => {
  const before = storedHandles('sessions');
  const controller = new AbortController();
  const endInterception = interceptWrites(() => {
    controller.abort();
    throw new Error('simulated ENOSPC');
  });
  try {
    await assert.rejects(sessions.acquireAndResolveSession(null, 'codex', tempDir, { abortSignal: controller.signal }), {
      name: 'ToolError',
      code: 'ABORTED',
    });
    await assert.rejects(sessions.createSession('codex', tempDir), /simulated ENOSPC/);
  } finally {
    endInterception();
  }
  assert.deepEqual(storedHandles('sessions'), before);
});

/** Lets the first read that finds a turn of this process fail, which is the one right after the turn was acquired. */
function failReadOfTurn(t, error) {
  const table = state().sessions;
  const { read } = table;
  let isDone = false;
  t.mock.method(table, 'read', handle => {
    const record = read(handle);
    if (isDone || record?.activePid !== process.pid) return record;
    isDone = true;
    throw error;
  });
  return () => assert.ok(isDone, 'the read after the turn was acquired failed');
}

for (const { name, error, isThrown } of [
  { name: 'throws', error: new Error('the wait is used up'), isThrown: true },
  { name: 'finds nothing', error: new DamagedRecordError('record', Object.assign(new Error('refused'), { code: 'EACCES' })) },
]) {
  test(`when the read right after a turn was acquired ${name}, the turn is given back and a new session is discarded`, async t => {
    const { sessionHandle } = await sessions.createSession('codex', tempDir);
    const before = storedHandles('sessions');
    for (const handle of [sessionHandle, null]) {
      const assertFailed = failReadOfTurn(t, error);
      const acquired = sessions.acquireAndResolveSession(handle, 'codex', tempDir);
      if (isThrown) await assert.rejects(acquired, error);
      else assert.match((await acquired).error, /could not be read.*turn was given back/);
      assertFailed();
      t.mock.restoreAll();
      assert.deepEqual(storedHandles('sessions'), before);
    }
    const { state: step, activePid, turnToken, turnCount } = storedRecord(sessionHandle);
    assert.deepEqual([step, activePid, turnToken, turnCount], ['idle', null, null, 0]);
    const { session } = await sessions.acquireAndResolveSession(sessionHandle, 'codex', tempDir);
    assert.equal(session.state, 'running');
    await sessions.releaseSessionTurn(sessionHandle);
  });
}
