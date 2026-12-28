/** One damaged record of each kind leaves the other sessions, tasks and roots usable (#381, #412). */
require('../helpers/open-state.cjs');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent8-damaged-'));
process.env.coagent8_DIR = path.join(tempDir, 'data');
process.env.coagent8_END_NOTES_DIR = path.join(tempDir, 'notes');
delete process.env.coagent8_SESSIONS;
delete process.env.coagent8_SESSIONS_DIR;

const { cancelRootTasks } = require('../../src/execution/delegation.ts');
const { handleSession } = require('../../src/mcp/tools/session.tool.ts');
const sessions = require('../../src/sessions/session.ts');
const tasks = require('../../src/sessions/tasks.ts');
const roots = require('../../src/sessions/roots.ts');
const { deadPid } = require('../helpers/dead-pid.cjs');
const {
  sessionRecord,
  taskRecord,
  rootRecord,
  storeRecord,
  storedRecord,
  damageResult,
  ageRecord,
  removeRecord,
  storedHandles,
  interceptLists,
} = require('../helpers/records.cjs');

test.afterEach(() => {
  for (const kind of ['sessions', 'tasks', 'roots']) storedHandles(kind).forEach(removeRecord);
});
test.after(() => fs.rmSync(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }));

const LONG_AGO = new Date(Date.now() - 30 * 24 * 3600_000);
/** Handles that a store lists before every other one, so that a damaged record comes first. */
const first = (prefix, digits, n) => `${prefix}${String(n).padStart(digits, '0')}`;
/** Stored texts that are no record: no JSON object, or one without what a record needs. */
const DAMAGED = ['damaged', 'null', '{}'];

/** Texts that are no root, and roots with a value that no server writes. */
const DAMAGED_ROOTS = [
  ...DAMAGED,
  ...[{ tasks: [null] }, { rootHandle: `root_${'e'.repeat(32)}` }, { createdAt: undefined }, { createdAt: 'yesterday' }].map((change, i) =>
    JSON.stringify(rootRecord({ rootHandle: first('root_', 32, DAMAGED.length + i), createdAt: LONG_AGO.toISOString(), ...change })),
  ),
];

/** Stores a damaged record of each form and returns the handles. */
function storeDamaged(prefix, digits, date, texts = DAMAGED) {
  return texts.map((text, i) => {
    const handle = first(prefix, digits, i);
    storeRecord(handle, text);
    if (date) ageRecord(handle, date);
    return handle;
  });
}

/** What the code under test writes to stderr during `run`. */
async function warningsOf(t, run) {
  let text = '';
  const { mock } = t.mock.method(process.stderr, 'write', chunk => ((text += chunk), true));
  try {
    await run();
  } finally {
    mock.restore();
  }
  return text;
}

function assertNamedOnce(warnings, handles) {
  const lines = warnings.split('\n');
  for (const handle of handles)
    assert.equal(lines.filter(line => line.includes(handle)).length, 1, `one warning names ${handle} in:\n${warnings}`);
}

test('a damaged session leaves the others to be listed, continued, removed and closed', async () => {
  const damaged = storeDamaged('syn_sess_', 24);
  const session = sessionRecord({ workspace: tempDir });
  const expired = sessionRecord({ workspace: tempDir, lastUsedAt: LONG_AGO.toISOString() });
  for (const record of [session, expired]) storeRecord(record.sessionHandle, record);

  assert.deepEqual(
    sessions.listSessions(tempDir).map(listed => listed.sessionHandle),
    [session.sessionHandle],
  );
  for (const handle of damaged) assert.equal(sessions.getSession(handle), null);
  const { session: continued } = await sessions.acquireAndResolveSession(session.sessionHandle, 'codex', tempDir);
  assert.equal(continued.state, 'running');
  assert.equal((await sessions.releaseSessionTurn(session.sessionHandle)).ok, true);

  await sessions.pruneExpiredSessions(true);
  assert.deepEqual(storedHandles('sessions'), [...damaged, session.sessionHandle].sort(), 'only the expired one is removed');
  assert.equal(await sessions.closeSession(session.sessionHandle, tempDir), true);
});

test('a damaged task or result leaves the other tasks to be read and continued', async () => {
  storeDamaged('task_', 32);
  const cut = taskRecord({ workspace: tempDir, result: { text: 'cut', isError: false } });
  const task = taskRecord({ workspace: tempDir, nativeSessionId: 'native-1', result: { text: 'the answer', isError: false } });
  for (const record of [cut, task]) storeRecord(record.taskHandle, record);
  damageResult(cut.taskHandle);

  assert.throws(() => tasks.readTask(cut.taskHandle), { code: 'PROTOCOL_ERROR', message: new RegExp(cut.taskHandle) });
  for (const handle of storedHandles('tasks').slice(0, DAMAGED.length)) {
    assert.throws(() => tasks.readTask(handle), { code: 'PROTOCOL_ERROR', message: new RegExp(handle) });
  }
  assert.equal(tasks.readTask(task.taskHandle).result.text, 'the answer');
  assert.ok(tasks.nativeSessionTasks('delegate', 'codex', tempDir, 'native-1').some(listed => listed.taskHandle === task.taskHandle));
  const next = tasks.createTaskHandle();
  assert.equal((await tasks.claimTaskContinuation(task.taskHandle, next)).continuedBy, next);
});

test('delete_history removes the texts of every task it can and names the damaged ones', async () => {
  const session = sessionRecord({ workspace: tempDir });
  storeRecord(session.sessionHandle, session);
  const owned = digit =>
    taskRecord({
      taskHandle: `task_${digit.repeat(32)}`,
      workspace: tempDir,
      sessionHandle: session.sessionHandle,
      originalTask: 'PRIVATE',
      messages: ['PRIVATE'],
      result: { text: 'the answer', isError: false },
    });
  const damaged = storeDamaged('task_', 32);
  const cut = owned('5');
  const others = [owned('4'), owned('6')];
  for (const task of [cut, ...others]) storeRecord(task.taskHandle, task);
  damageResult(cut.taskHandle);

  const close = async () =>
    (await handleSession({ action: 'close', session_handle: session.sessionHandle, delete_history: true }, tempDir)).content[0].text;
  const text = await close();
  for (const task of others) {
    const kept = storedRecord(task.taskHandle);
    assert.equal(kept.originalTask, undefined);
    assert.equal(kept.messages, undefined);
    assert.ok(!text.includes(task.taskHandle));
  }
  for (const handle of [...damaged, cut.taskHandle]) assert.ok(text.includes(handle), `${handle} is named in: ${text}`);
  assert.match(text, /can still be stored/);

  for (const handle of [...damaged, cut.taskHandle]) removeRecord(handle);
  assert.doesNotMatch(await close(), /can still be/);
});

test('delete_history names a damaged task also when an end note answers for it', async () => {
  const session = sessionRecord({ workspace: tempDir });
  storeRecord(session.sessionHandle, session);
  const result = { text: 'the answer', isError: false };
  const task = taskRecord({ workspace: tempDir, sessionHandle: session.sessionHandle, originalTask: 'PRIVATE', result });
  await tasks.writeFinalTask(task, async () => {
    throw new Error('simulated ENOSPC');
  });
  storeRecord(task.taskHandle, task);
  damageResult(task.taskHandle);
  assert.match(tasks.readTask(task.taskHandle).result.text, /could not be stored/, 'the note answers');

  const answer = await handleSession({ action: 'close', session_handle: session.sessionHandle, delete_history: true }, tempDir);
  assert.match(answer.content[0].text, new RegExp(`can still be stored in: ${task.taskHandle}`));
});

test('the sweep of old tasks names each damaged one once, leaves it and removes the others', async t => {
  const damaged = storeDamaged('task_', 32, LONG_AGO);
  const cut = taskRecord({ taskHandle: first('task_', 32, 7), result: { text: 'cut', isError: false } });
  const old = [taskRecord(), taskRecord()];
  const recent = taskRecord();
  for (const task of [cut, ...old, recent]) storeRecord(task.taskHandle, task);
  damageResult(cut.taskHandle);
  for (const task of [cut, ...old]) ageRecord(task.taskHandle, LONG_AGO);

  const warnings = await warningsOf(t, () => tasks.pruneTasks());
  assert.deepEqual(storedHandles('tasks'), [...damaged, cut.taskHandle, recent.taskHandle].sort());
  assertNamedOnce(warnings, [...damaged, cut.taskHandle]);
});

test('old tasks are removed also when the end notes cannot be listed', async t => {
  const notes = process.env.coagent8_END_NOTES_DIR;
  fs.mkdirSync(notes, { recursive: true, mode: 0o700 });
  const old = taskRecord();
  storeRecord(old.taskHandle, old);
  ageRecord(old.taskHandle, LONG_AGO);
  const { readdirSync } = fs;
  t.mock.method(fs, 'readdirSync', (dir, ...rest) => {
    if (dir === notes) throw Object.assign(new Error('fixture EIO'), { code: 'EIO' });
    return readdirSync(dir, ...rest);
  });
  await assert.rejects(tasks.pruneTasks(), /fixture EIO/);
  assert.deepEqual(storedHandles('tasks'), []);
});

test('the sweep of old roots names each damaged one once, leaves it and removes the others', async t => {
  const damaged = storeDamaged('root_', 32, LONG_AGO, DAMAGED_ROOTS);
  const old = [rootRecord({ createdAt: LONG_AGO.toISOString() }), rootRecord({ createdAt: LONG_AGO.toISOString() })];
  const recent = rootRecord();
  for (const root of [...old, recent]) storeRecord(root.rootHandle, root);

  const warnings = await warningsOf(t, () => roots.pruneRoots());
  assert.deepEqual(storedHandles('roots'), [...damaged, recent.rootHandle].sort());
  assertNamedOnce(warnings, damaged);
});

test('the sweep of old roots fails when the roots cannot be listed', async () => {
  const old = rootRecord({ createdAt: LONG_AGO.toISOString() });
  storeRecord(old.rootHandle, old);
  const end = interceptLists('roots', () => {
    throw new Error('simulated EIO');
  });
  try {
    await assert.rejects(roots.pruneRoots(), /simulated EIO/);
  } finally {
    end();
  }
  assert.deepEqual(storedHandles('roots'), [old.rootHandle]);
});

test('the root of a session or task is found next to a damaged root, and is never taken for none', async () => {
  const member = { taskHandle: tasks.createTaskHandle(), sessionHandle: 'syn_sess_aaaaaaaaaaaaaaaaaaaaaaaa', pid: process.pid, depth: 1 };
  const root = rootRecord({ tasks: [{ ...member, startedAt: new Date().toISOString() }] });
  storeRecord(root.rootHandle, root);
  assert.equal(roots.findRootOfSession('syn_sess_bbbbbbbbbbbbbbbbbbbbbbbb'), null);

  for (const [i, text] of DAMAGED_ROOTS.entries()) {
    const handle = first('root_', 32, i);
    storeRecord(handle, text);
    assert.equal(roots.findRootOfSession(member.sessionHandle).rootHandle, root.rootHandle);
    assert.equal(roots.findRootOfTask(member.taskHandle).rootHandle, root.rootHandle);
    const refusal = { code: 'PROTOCOL_ERROR', message: new RegExp(handle) };
    assert.throws(() => roots.findRootOfSession('syn_sess_bbbbbbbbbbbbbbbbbbbbbbbb'), refusal);
    assert.throws(() => roots.findRootOfTask(tasks.createTaskHandle()), refusal);
    removeRecord(handle);
  }
  await roots.reserveRootTask(root.rootHandle, { taskHandle: tasks.createTaskHandle() });
  assert.equal(roots.readRoot(root.rootHandle).calls, 1);
});

test('a root whose list of tasks holds something else is damaged', () => {
  const root = rootRecord();
  for (const entry of [null, {}, 'task']) {
    storeRecord(root.rootHandle, { ...root, tasks: [entry] });
    assert.throws(() => roots.readRoot(root.rootHandle), {
      code: 'PROTOCOL_ERROR',
      message: new RegExp(`${root.rootHandle}.* is not valid`),
    });
  }
});

test('a root with a damaged task is reported and cancelled with its other tasks', async () => {
  const damaged = first('task_', 32, 0);
  // Their server died while both ran, so neither has ended when the root is cancelled.
  const pid = deadPid();
  const healthy = taskRecord({ state: 'running', serverPid: pid, finishedAt: undefined });
  storeRecord(damaged, 'damaged');
  storeRecord(healthy.taskHandle, healthy);
  const member = taskHandle => ({
    taskHandle,
    sessionHandle: healthy.sessionHandle,
    pid,
    depth: 1,
    startedAt: healthy.startedAt,
  });
  const root = rootRecord({ calls: 2, tasks: [member(damaged), member(healthy.taskHandle)] });
  storeRecord(root.rootHandle, root);

  const report = await handleSession({ action: 'root', root_handle: root.rootHandle }, tempDir);
  assert.deepEqual(
    report.structuredContent.tasks.map(task => task.state),
    ['unreadable', 'interrupted'],
  );
  const cancelled = await cancelRootTasks(root.rootHandle);
  const both = [damaged, healthy.taskHandle];
  assert.deepEqual(
    { ...cancelled, tasks: cancelled.tasks.map(task => task.taskHandle) },
    { tasks: both, ended: [], running: [], interrupted: both },
  );
});
