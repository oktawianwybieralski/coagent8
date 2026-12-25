/** One damaged task or root file keeps neither the sweeps nor the lookups from the others (#412); the file store alone. */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent8-damaged-records-'));
process.env.coagent8_DIR = path.join(tempDir, 'data');
process.env.coagent8_END_NOTES_DIR = path.join(tempDir, 'notes');

const { pruneTasks } = require('../../src/sessions/tasks.ts');
const { findRootOfSession, findRootOfTask, pruneRoots } = require('../../src/sessions/roots.ts');
const records = require('../helpers/records.cjs');

const tasksDir = path.join(process.env.coagent8_DIR, 'delegations');
const rootsDir = path.join(tasksDir, 'roots');
const LONG_AGO = new Date(Date.now() - 30 * 24 * 3600_000);
/** Stored texts that are no record of the kind, by what is wrong with them. */
const DAMAGED = { 'cut text': '{"schemaVersion":1,"ta', 'no object': 'null', 'no fields': '{}' };

test.beforeEach(() => fs.mkdirSync(rootsDir, { recursive: true }));
test.afterEach(() => fs.rmSync(process.env.coagent8_DIR, { recursive: true, force: true }));
test.after(() => fs.rmSync(tempDir, { recursive: true, force: true }));

/** Handles are listed in the order of their digit. */
const taskOf = digit => `task_${digit.repeat(32)}`;
const rootOf = digit => `root_${digit.repeat(32)}`;
const sessionOf = digit => `syn_sess_${digit.repeat(24)}`;

function storeTask(digit, text) {
  const file = records.recordFile(taskOf(digit));
  const task = records.taskRecord({
    taskHandle: taskOf(digit),
    workspace: tempDir,
    sessionHandle: sessionOf(digit),
    startedAt: LONG_AGO.toISOString(),
    finishedAt: LONG_AGO.toISOString(),
    originalTask: 'PRIVATE',
  });
  records.storeRecord(taskOf(digit), text ?? task);
  fs.utimesSync(file, LONG_AGO, LONG_AGO);
  return file;
}

function rootRecord(digit) {
  const at = LONG_AGO.toISOString();
  return records.rootRecord({
    rootHandle: rootOf(digit),
    createdAt: at,
    calls: 1,
    tasks: [{ taskHandle: taskOf(digit), sessionHandle: sessionOf(digit), pid: process.pid, depth: 1, startedAt: at, endedAt: at }],
  });
}

function storeRoot(digit, text) {
  records.storeRecord(rootOf(digit), text ?? rootRecord(digit));
  return records.recordFile(rootOf(digit));
}

const DAMAGED_ROOTS = {
  ...DAMAGED,
  'an empty task': JSON.stringify({ ...rootRecord('b'), tasks: [null] }),
  'the handle of another root': JSON.stringify(rootRecord('e')),
  'no creation time': JSON.stringify({ ...rootRecord('b'), createdAt: undefined }),
  'a creation time that is no date': JSON.stringify({ ...rootRecord('b'), createdAt: 'yesterday' }),
};

/** The lines that `run` writes to stderr. */
async function warningsOf(t, run) {
  let text = '';
  const { mock } = t.mock.method(process.stderr, 'write', chunk => ((text += chunk), true));
  try {
    await run();
  } finally {
    mock.restore();
  }
  return text.split('\n').filter(Boolean);
}

for (const [kind, store, sweep, texts] of [
  ['tasks', storeTask, pruneTasks, DAMAGED],
  ['roots', storeRoot, pruneRoots, DAMAGED_ROOTS],
]) {
  for (const [damage, text] of Object.entries(texts)) {
    test(`the sweep of old ${kind} leaves a damaged record (${damage}), names it once and removes the others`, async t => {
      const [before, damaged, after] = [store('a'), store('b', text), store('c')];
      const warnings = await warningsOf(t, () => sweep());
      assert.deepEqual([before, damaged, after].map(fs.existsSync), [false, true, false]);
      assert.equal(fs.readFileSync(damaged, 'utf8'), text);
      assert.equal(warnings.length, 1, warnings.join('\n'));
      assert.ok(warnings[0].includes(path.basename(damaged)), warnings[0]);
    });
  }

  test(`the sweep of old ${kind} goes on after a file that cannot be removed`, async t => {
    const [before, held, after] = [store('a'), store('b'), store('c')];
    const { rmSync } = fs;
    const { mock } = t.mock.method(fs, 'rmSync', (file, ...rest) => {
      if (file === held) throw Object.assign(new Error('EBUSY: held open, token=PRIVATE_VALUE'), { code: 'EBUSY' });
      return rmSync(file, ...rest);
    });
    let warnings;
    try {
      warnings = await warningsOf(t, () => sweep());
    } finally {
      mock.restore();
    }
    assert.deepEqual([before, held, after].map(fs.existsSync), [false, true, false]);
    assert.equal(warnings.length, 1, warnings.join('\n'));
    assert.ok(warnings[0].includes(path.basename(held)) && warnings[0].includes('EBUSY'), warnings[0]);
    assert.ok(!warnings[0].includes('PRIVATE_VALUE'), 'the reason is redacted');
  });
}

test('the sweep of old tasks goes on after a file whose time cannot be read', async t => {
  const [before, unknown, after] = [storeTask('a'), storeTask('b'), storeTask('c')];
  const { statSync } = fs;
  const { mock } = t.mock.method(fs, 'statSync', (file, ...rest) => {
    if (file === unknown) throw Object.assign(new Error('EIO: fixture'), { code: 'EIO' });
    return statSync(file, ...rest);
  });
  let warnings;
  try {
    warnings = await warningsOf(t, () => pruneTasks());
  } finally {
    mock.restore();
  }
  assert.deepEqual([before, unknown, after].map(fs.existsSync), [false, true, false]);
  assert.equal(warnings.length, 1, warnings.join('\n'));
  assert.ok(warnings[0].includes(path.basename(unknown)) && warnings[0].includes('EIO'), warnings[0]);
});

for (const [name, find, valueOf] of [
  ['session', findRootOfSession, sessionOf],
  ['task', findRootOfTask, taskOf],
]) {
  test(`the root of a ${name} is found beside a damaged root, and without a match the lookup is refused`, () => {
    storeRoot('a');
    storeRoot('c');
    assert.equal(find(valueOf('d')), null, 'without a damaged root there is none');
    for (const text of Object.values(DAMAGED_ROOTS)) {
      storeRoot('b', text);
      // On both sides of the damaged root in the listing.
      for (const digit of ['a', 'c']) assert.equal(find(valueOf(digit)).rootHandle, rootOf(digit));
      assert.throws(
        () => find(valueOf('d')),
        err => {
          assert.equal(err.code, 'PROTOCOL_ERROR');
          for (const part of [rootOf('b'), valueOf('d'), 'without session_handle']) assert.ok(err.message.includes(part), err.message);
          return true;
        },
      );
    }
  });
}

/** Puts a directory in place of a record: the system refuses to read it as a file, on each platform. */
function refuseRead(dir, handle) {
  const file = path.join(dir, `${handle}.json`);
  fs.mkdirSync(file);
  fs.utimesSync(file, LONG_AGO, LONG_AGO);
  return file;
}
const REFUSED = /cannot be read \((EISDIR|EPERM|EACCES)\)\./;

/** The message of the refused lookup of a session or task that no readable root holds. */
function refusalOf(find, value) {
  let message;
  assert.throws(
    () => find(value),
    err => ((message = err.message), err.code === 'PROTOCOL_ERROR'),
  );
  return message;
}

for (const [name, find, value] of [
  ['session', findRootOfSession, sessionOf('d')],
  ['task', findRootOfTask, taskOf('d')],
]) {
  test(`the refused lookup of a ${name} advises deletion for a damaged root, not for one the system does not let it read`, () => {
    const oversized = storeRoot('a');
    fs.truncateSync(oversized, 8 * 1024 * 1024 + 1);
    for (const text of [...Object.values(DAMAGED_ROOTS), undefined]) {
      if (text === undefined) fs.rmSync(path.join(rootsDir, `${rootOf('b')}.json`));
      else storeRoot('b', text);
      const message = refusalOf(find, value);
      assert.match(message, new RegExp(`${rootOf('a')}\\.json is not valid\\.`));
      assert.match(
        message,
        new RegExp(`delete its file \\(${rootOf('a')}\\.json${text === undefined ? '' : `, ${rootOf('b')}\\.json`}\\)`),
      );
      assert.doesNotMatch(message, /cannot be read|refused to read/);
    }
    fs.rmSync(oversized);

    refuseRead(rootsDir, rootOf('c'));
    const refused = refusalOf(find, value);
    assert.match(refused, REFUSED);
    assert.match(refused, /try again/);
    assert.doesNotMatch(refused, /delet|damaged|not valid/);
    assert.ok(!refused.includes(path.basename(tempDir)), 'no path without the advice to delete');

    storeRoot('b', DAMAGED['cut text']);
    const both = refusalOf(find, value);
    assert.match(both, new RegExp(`${rootOf('b')}\\.json is not valid\\.`));
    assert.match(both, new RegExp(`${rootOf('c')}\\.json ${REFUSED.source}`));
    assert.match(both, new RegExp(`refused to read ${rootOf('c')}\\.json: try again`));
    assert.match(both, new RegExp(`delete its file \\(${rootOf('b')}\\.json\\)`));
  });
}

test('the sweeps tell a record the system does not let them read from a damaged one', async t => {
  for (const [sweep, dir, handleOf, store] of [
    [pruneTasks, tasksDir, taskOf, storeTask],
    [pruneRoots, rootsDir, rootOf, storeRoot],
  ]) {
    const files = [store('b', DAMAGED['cut text']), refuseRead(dir, handleOf('c'))];
    const [damaged, refused, ...rest] = await warningsOf(t, () => sweep());
    assert.deepEqual(rest, []);
    assert.ok(damaged.includes(handleOf('b')) && /is not valid\./.test(damaged), damaged);
    assert.ok(refused.includes(handleOf('c')) && REFUSED.test(refused), refused);
    assert.deepEqual(files.map(fs.existsSync), [true, true]);
  }
});

test('old tasks are removed also when the end notes cannot be listed', async t => {
  const notes = process.env.coagent8_END_NOTES_DIR;
  fs.mkdirSync(notes, { recursive: true, mode: 0o700 });
  const old = storeTask('a');
  const { readdirSync } = fs;
  t.mock.method(fs, 'readdirSync', (dir, ...rest) => {
    if (dir === notes) throw Object.assign(new Error('fixture EIO'), { code: 'EIO' });
    return readdirSync(dir, ...rest);
  });
  await assert.rejects(pruneTasks(), /fixture EIO/);
  assert.equal(fs.existsSync(old), false);
});
