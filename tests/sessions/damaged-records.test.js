/** One damaged task or root record keeps neither the sweeps nor the lookups from the others (#412). */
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
const { DEFAULT_ROOT_LIMITS } = require('../../src/contracts/execution.ts');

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
  const file = path.join(tasksDir, `${taskOf(digit)}.json`);
  const task = {
    schemaVersion: 1,
    taskHandle: taskOf(digit),
    state: 'completed',
    workspace: tempDir,
    sessionHandle: sessionOf(digit),
    backend: 'codex',
    model: null,
    serverPid: process.pid,
    startedAt: LONG_AGO.toISOString(),
    finishedAt: LONG_AGO.toISOString(),
    originalTask: 'PRIVATE',
  };
  fs.writeFileSync(file, text ?? JSON.stringify(task));
  fs.utimesSync(file, LONG_AGO, LONG_AGO);
  return file;
}

function rootRecord(digit) {
  const at = LONG_AGO.toISOString();
  return {
    schemaVersion: 1,
    rootHandle: rootOf(digit),
    state: 'open',
    limits: DEFAULT_ROOT_LIMITS,
    createdAt: at,
    calls: 1,
    tasks: [{ taskHandle: taskOf(digit), sessionHandle: sessionOf(digit), pid: process.pid, depth: 1, startedAt: at, endedAt: at }],
  };
}

function storeRoot(digit, text) {
  const file = path.join(rootsDir, `${rootOf(digit)}.json`);
  fs.writeFileSync(file, text ?? JSON.stringify(rootRecord(digit)));
  return file;
}

const DAMAGED_ROOTS = {
  ...DAMAGED,
  'an empty task': JSON.stringify({ ...rootRecord('b'), tasks: [null] }),
  'the handle of another root': JSON.stringify(rootRecord('e')),
  'no creation time': JSON.stringify({ ...rootRecord('b'), createdAt: undefined }),
  'a creation time that is no date': JSON.stringify({ ...rootRecord('b'), createdAt: 'yesterday' }),
};

/** The lines that `run` writes to stderr. */
function warningsOf(t, run) {
  let text = '';
  const { mock } = t.mock.method(process.stderr, 'write', chunk => ((text += chunk), true));
  try {
    run();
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
    test(`the sweep of old ${kind} leaves a damaged record (${damage}), names it once and removes the others`, t => {
      const [before, damaged, after] = [store('a'), store('b', text), store('c')];
      const warnings = warningsOf(t, () => sweep());
      assert.deepEqual([before, damaged, after].map(fs.existsSync), [false, true, false]);
      assert.equal(fs.readFileSync(damaged, 'utf8'), text);
      assert.equal(warnings.length, 1, warnings.join('\n'));
      assert.ok(warnings[0].includes(path.basename(damaged)), warnings[0]);
    });
  }

  test(`the sweep of old ${kind} goes on after a file that cannot be removed`, t => {
    const [before, held, after] = [store('a'), store('b'), store('c')];
    const { rmSync } = fs;
    const { mock } = t.mock.method(fs, 'rmSync', (file, ...rest) => {
      if (file === held) throw Object.assign(new Error('EBUSY: held open, token=PRIVATE_VALUE'), { code: 'EBUSY' });
      return rmSync(file, ...rest);
    });
    let warnings;
    try {
      warnings = warningsOf(t, () => sweep());
    } finally {
      mock.restore();
    }
    assert.deepEqual([before, held, after].map(fs.existsSync), [false, true, false]);
    assert.equal(warnings.length, 1, warnings.join('\n'));
    assert.ok(warnings[0].includes(path.basename(held)) && warnings[0].includes('EBUSY'), warnings[0]);
    assert.ok(!warnings[0].includes('PRIVATE_VALUE'), 'the reason is redacted');
  });
}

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

test('old tasks are removed also when the end notes cannot be listed', t => {
  const notes = process.env.coagent8_END_NOTES_DIR;
  fs.mkdirSync(notes, { recursive: true, mode: 0o700 });
  const old = storeTask('a');
  const { readdirSync } = fs;
  t.mock.method(fs, 'readdirSync', (dir, ...rest) => {
    if (dir === notes) throw Object.assign(new Error('fixture EIO'), { code: 'EIO' });
    return readdirSync(dir, ...rest);
  });
  assert.throws(() => pruneTasks(), /fixture EIO/);
  assert.equal(fs.existsSync(old), false);
});
