/** The screen of the live panel as lines, and what its keys do (#243). */
const { test } = require('node:test');
const assert = require('node:assert/strict');

const { pressKey } = require('../../src/panel/keys.ts');
const { entryKey, initialState, render, renderPlain } = require('../../src/panel/view.ts');
const { entry, snapshot } = require('../helpers/panel-snapshot.cjs');

const child = entry('task_child', {
  role: 'review',
  state: 'completed',
  elapsedMs: 3000,
  cost: { usd: 1.5, source: 'openrouter 2026-10-19' },
});
const sample = snapshot({
  roots: [
    {
      rootHandle: 'root_abcdef0123456789',
      dataDir: '~/.coagent8',
      state: 'open',
      runningMs: 239 * 60_000,
      limitMs: 240 * 60_000,
      graceMs: 60 * 60_000,
      calls: 63,
      maxCalls: 64,
      running: true,
      tasks: [entry('task_parent', { children: [child] })],
    },
  ],
  turns: [entry('syn_sess_turn', { kind: 'turn', role: 'consult', backend: 'claude', model: null, effort: null })],
  sources: [{ dataDir: '~/.coagent8', warnings: [{ kind: 'damaged', message: '1 stored record(s) cannot be read.' }] }],
});

const fits = (lines, { columns, rows }) => {
  assert.ok(lines.length <= rows, `${lines.length} lines of ${rows}`);
  for (const line of lines) assert.ok([...line].length <= columns, line);
  return lines.join('\n');
};

test('a wide screen lists roots, their tree, the synchronous turns, warnings and the selected entry', () => {
  const size = { columns: 160, rows: 30 };
  const text = fits(render(sample, size, initialState()), size);
  assert.match(text, /CoAgent8 agents: 2 running \| all workspaces/);
  assert.match(text, /Warning \(damaged\) ~\/\.coagent8: 1 stored/);
  assert.match(text, /Root abcdef01 open: ran 3h 59m of 4h 0m \(\+1h 0m grace\), calls 63\/64/);
  assert.match(text, /> running +delegate +codex +gpt-6\.1-sol +high +1m 5s +- +project +tool started: shell/);
  assert.match(text, /  completed +- review +codex +gpt-6\.1-sol +high +3s +~\$1\.50/);
  assert.match(text, /Synchronous turns \(only their server can stop them\)/);
  assert.match(text, /running +consult +claude +unavailable/);
  assert.match(text, /task task_parent \| delegate \| codex \| model gpt-6\.1-sol \| effort high/);
  assert.match(text, /usage unavailable \| cost unavailable/);
});

test('a narrow or short screen keeps state, role, backend and time, and every line inside it', () => {
  for (const size of [
    { columns: 50, rows: 12 },
    { columns: 20, rows: 5 },
    { columns: 3, rows: 1 },
  ]) {
    fits(render(sample, size, initialState()), size);
  }
  const text = render(sample, { columns: 60, rows: 12 }, initialState()).join('\n');
  assert.match(text, /running +delegate +codex +1m 5s/);
  assert.doesNotMatch(text, /tool started/);
});

test('running timers advance by the time since the snapshot, finished ones stay', () => {
  const text = render(sample, { columns: 160, rows: 30 }, initialState(), 60_000).join('\n');
  assert.match(text, /ran 4h 0m of/);
  assert.match(text, /delegate .* 2m 5s/);
  assert.match(text, /review .* 3s/);
});

test('hostile text reaches no terminal and keeps the width', () => {
  const hostile = 'a\x1b[2J\x1b]52;c;aGk=\x07b\r\nc\x9b1md\x90e\t' + '\u{1F600}'.repeat(300);
  const hostileView = snapshot({
    workspace: hostile,
    sources: [{ dataDir: hostile, warnings: [{ kind: 'damaged', message: hostile }] }],
    tasks: [entry('task_x', { backend: hostile, model: hostile, progress: hostile, workspace: hostile })],
  });
  const size = { columns: 70, rows: 20 };
  const text = fits(render(hostileView, size, initialState()), size);
  assert.doesNotMatch(text, /[\x00-\x09\x0b-\x1f\x7f-\x9f]/);
  assert.doesNotMatch(renderPlain(hostileView, 70).join(''), /[\x00-\x1f\x7f-\x9f]/);
});

test('the selected entry stays in view in a long list, and an empty list says so', () => {
  const tasks = Array.from({ length: 50 }, (_, i) => entry(`task_${i}`, { model: `model-${i}` }));
  const long = snapshot({ tasks });
  const size = { columns: 120, rows: 16 };
  const text = render(long, size, { ...initialState(), selected: entryKey(tasks[40]) }).join('\n');
  assert.match(text, /> running .*model-40/);
  assert.match(render(snapshot(), size, initialState()).join('\n'), /No agents to show\. --all includes older ones\./);
  assert.match(renderPlain(snapshot(), 80).join('\n'), /No agents to show/);
});

const size = { columns: 100, rows: 20 };
const press = (view, state, keys) => {
  let outcome = { state };
  for (const [text, name, extra] of keys) outcome = pressKey(view, outcome.state, text, { name, ...extra }, size);
  return outcome;
};
const UP = [undefined, 'up'];
const DOWN = [undefined, 'down'];
const ENTER = ['\r', 'return'];
const ESCAPE = ['\x1b', 'escape'];

test('arrows move over the entries and stop at the ends', () => {
  const keys = list => press(sample, initialState(), list).state.selected;
  const [parent, turn] = [entryKey(sample.roots[0].tasks[0]), entryKey(sample.turns[0])];
  assert.equal(keys([DOWN]), entryKey(child));
  assert.equal(keys([DOWN, DOWN, DOWN]), turn);
  assert.equal(keys([DOWN, DOWN, DOWN, UP]), entryKey(child));
  assert.equal(keys([UP]), parent);
  assert.equal(keys([[undefined, 'end']]), turn);
  assert.equal(
    keys([
      [undefined, 'end'],
      [undefined, 'home'],
    ]),
    parent,
  );
  assert.equal(keys([[undefined, 'pagedown']]), turn);
});

test('/ filters as it is typed, Enter keeps the filter and Escape drops it', () => {
  const typed = press(sample, initialState(), [['/'], ['c', 'c'], ['l', 'l'], ['a', 'a'], ['q', 'q'], [undefined, 'backspace']]).state;
  assert.equal(typed.filter, 'cla');
  assert.equal(typed.filtering, true);
  const text = render(sample, size, typed).join('\n');
  assert.match(text, /filter: cla_/);
  assert.match(text, /consult/);
  assert.doesNotMatch(text, /delegate +codex/);
  const kept = press(sample, typed, [ENTER]).state;
  assert.deepEqual([kept.filter, kept.filtering], ['cla', false]);
  assert.equal(press(sample, kept, [ESCAPE]).state.filter, '');
  assert.equal(press(sample, typed, [ESCAPE]).state.filter, '');
  // A parent is listed with a child that matches.
  const review = press(sample, initialState(), [['/'], ['r'], ['e'], ['v']]).state;
  assert.match(render(sample, size, review).join('\n'), /delegate[\s\S]*review/);
  assert.match(render(sample, size, { ...initialState(), filter: 'zzz' }).join('\n'), /No entry matches the filter\./);
});

test('q and Ctrl+C leave from the list and the history; no key cancels anything', () => {
  const history = press(sample, initialState(), [ENTER]).state;
  for (const state of [initialState(), history]) {
    assert.equal(press(sample, state, [['q', 'q']]).quit, true);
    assert.equal(press(sample, state, [['\x03', 'c', { ctrl: true }]]).quit, true);
  }
  const filtering = press(sample, initialState(), [['/']]).state;
  assert.equal(press(sample, filtering, [['\x03', 'c', { ctrl: true }]]).quit, true);
  for (const text of ['c', 'x', 'd', 'k']) {
    const outcome = press(sample, initialState(), [[text, text]]);
    assert.deepEqual(outcome, { state: initialState() });
  }
});

test('Enter asks for the history, which scrolls, loads older events at its top and goes back with Escape', () => {
  const opened = press(sample, initialState(), [DOWN, ENTER]);
  assert.equal(opened.read.entry.id, 'task_child');
  assert.equal(opened.state.history.lines, null);
  assert.match(render(sample, size, opened.state).join('\n'), /History of review task_child[\s\S]*Reading the history/);

  const lines = Array.from({ length: 40 }, (_, i) => `line ${i}`);
  const loaded = { ...opened.state, history: { ...opened.state.history, lines, olderCursor: 'older', loading: false } };
  assert.match(render(sample, size, loaded).join('\n'), /line 39/);
  const up = press(sample, loaded, [UP]).state;
  assert.equal(up.history.offset, 1);
  assert.doesNotMatch(render(sample, size, up).join('\n'), /line 39/);
  assert.equal(press(sample, up, [DOWN, DOWN]).state.history.offset, 0);
  const top = press(sample, loaded, [[undefined, 'home']]).state;
  assert.equal(top.history.offset, 22);
  const older = press(sample, top, [UP]);
  assert.deepEqual([older.read.cursor, older.read.entry.id], ['older', 'task_child']);
  assert.equal(press(sample, older.state, [UP]).read, undefined, 'one read at a time');
  for (const key of [ESCAPE, [undefined, 'backspace'], [undefined, 'left']]) assert.equal(press(sample, up, [key]).state.history, null);
  // A long line is broken, not cut.
  const wide = { ...loaded, history: { ...loaded.history, lines: ['x'.repeat(250)] } };
  assert.equal(render(sample, size, wide).join('').match(/x/g).length, 250 + 0);
  assert.equal(press(snapshot(), initialState(), [ENTER]).read, undefined);
});
