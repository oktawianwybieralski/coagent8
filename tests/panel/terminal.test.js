/** The live panel on fake terminal streams: frames, resize, and the terminal given back on every way out (#243). */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const { setTimeout: delay } = require('node:timers/promises');

const { runPanel } = require('../../src/panel/terminal.ts');
const { streamSnapshots } = require('../../src/panel/stream.ts');
const { entry, snapshot } = require('../helpers/panel-snapshot.cjs');
const { until } = require('../helpers/wait.cjs');

const ENTER = '\x1b[?1049h';
const LEAVE = '\x1b[?7h\x1b[?25h\x1b[?1049l';

function harness(t, readerOverrides = {}) {
  const input = new PassThrough();
  input.raw = [];
  input.setRawMode = raw => input.raw.push(raw);
  const output = new EventEmitter();
  Object.assign(output, { columns: 80, rows: 20, writes: [], write: text => output.writes.push(text) });
  const errors = [];
  const host = new EventEmitter();
  const reader = {
    closed: 0,
    view: snapshot({ tasks: [entry('task_one'), entry('task_two', { model: 'second' })] }),
    snapshot: async () => reader.view,
    history: async () => ({ lines: ['the history line'], olderCursor: null }),
    close: () => reader.closed++,
    ...readerOverrides,
  };
  const start = (options = {}) =>
    runPanel({
      input,
      output,
      errors: { write: text => errors.push(text) },
      reader,
      cancel: async () => assert.fail('nothing was confirmed'),
      host,
      interval: 10,
      ...options,
    });
  const all = () => output.writes.join('');
  const shows = text =>
    until(
      () => all().includes(text),
      5000,
      () => `${text} in ${all()}`,
    );
  return { input, output, errors, host, reader, start, all, shows };
}

/** The terminal is as before, and nothing listens any more. */
function restored({ input, output, host, reader }) {
  assert.equal(output.writes.filter(write => write === LEAVE).length, 1);
  assert.equal(output.writes.at(-1), LEAVE);
  assert.deepEqual(input.raw, [true, false]);
  // A destroyed stream reads nothing more, and whether it can still be paused differs between Node versions.
  if (!input.destroyed) assert.equal(input.isPaused(), true);
  assert.equal(reader.closed, 1);
  assert.deepEqual(host.eventNames(), []);
  // What stays only takes an error that a gone terminal reports late.
  assert.deepEqual(output.eventNames(), ['error']);
  assert.equal(input.listenerCount('keypress'), 0);
}

test('the panel takes the alternate screen and writes one frame per change, without clearing in between', async t => {
  const h = harness(t);
  const run = h.start();
  await h.shows('task_one');
  await delay(60);
  assert.equal(h.output.writes.length, 2, 'one write to enter and one frame; an unchanged screen is not written again');
  assert.ok(h.output.writes[0].startsWith(ENTER));
  h.input.write('\x1b[B');
  await h.shows('task task_two');
  assert.equal(h.output.writes.length, 3);
  for (const frame of h.output.writes.slice(1)) {
    assert.ok(frame.startsWith('\x1b[H'));
    assert.ok(!frame.includes('\x1b[2J'));
  }
  h.reader.view = snapshot({ tasks: [entry('task_three')] });
  await h.shows('task_three');
  h.input.write('\r');
  await h.shows('the history line');
  h.input.write('q');
  assert.equal(await run, 0);
  restored(h);
});

test('a resize draws the frame anew at the new size', async t => {
  const h = harness(t);
  const run = h.start({ interval: 60_000 });
  await h.shows('task_one');
  Object.assign(h.output, { columns: 30, rows: 6 });
  h.output.emit('resize');
  const frame = h.output.writes.at(-1);
  const lines = frame.replaceAll(/\x1b\[[HJK]/g, '').split('\r\n');
  assert.equal(h.output.writes.length, 3);
  assert.ok(lines.length <= 6);
  for (const line of lines) assert.ok(line.length <= 29, line);
  h.input.write('\x03');
  assert.equal(await run, 0);
  restored(h);
});

for (const [name, code, leave] of [
  ['SIGINT', 130, h => h.host.emit('SIGINT')],
  ['SIGQUIT', 131, h => h.host.emit('SIGQUIT')],
  ['SIGTERM', 143, h => h.host.emit('SIGTERM')],
  ['SIGHUP', 129, h => h.host.emit('SIGHUP')],
  ['SIGBREAK', 149, h => h.host.emit('SIGBREAK')],
  ['an uncaught error', 1, h => h.host.emit('uncaughtException', new Error('boom token=hidden-value'))],
  ['an unhandled rejection', 1, h => h.host.emit('unhandledRejection', new Error('boom'))],
  ['the end of the input', 0, h => h.input.end()],
  ['a failing input', 1, h => h.input.emit('error', new Error('boom'))],
  ['an input that closes without an end', 0, h => h.input.destroy()],
  [
    'an end of the input followed by its close',
    0,
    h => {
      h.input.emit('end');
      h.input.emit('close');
    },
  ],
  ['an output that closes without an error', 0, h => h.output.emit('close')],
  ['a failing output', 1, h => h.output.emit('error', new Error('boom'))],
  ['a failing read', 1, h => (h.reader.snapshot = async () => Promise.reject(new Error('boom')))],
  ['a failing frame', 1, h => (h.reader.view = { ...h.reader.view, sources: null })],
]) {
  test(`${name} ends the panel with exit code ${code} and the terminal restored`, async t => {
    const h = harness(t);
    const run = h.start();
    await h.shows('task_one');
    leave(h);
    assert.equal(await run, code);
    restored(h);
    if (code === 1) assert.match(h.errors.join(''), /coagent8 top: /);
    assert.doesNotMatch(h.errors.join(''), /hidden-value/);
  });
}

test('the exit of the process restores the terminal, and a panel left before its first read never takes it', async t => {
  const h = harness(t);
  h.start();
  await h.shows('task_one');
  h.host.emit('exit');
  assert.equal(h.output.writes.at(-1), LEAVE);
  assert.deepEqual(h.input.raw, [true, false]);
  h.input.write('q');

  const early = harness(t, { snapshot: () => delay(30).then(() => snapshot()) });
  const run = early.start();
  early.host.emit('SIGTERM');
  assert.equal(await run, 143);
  await delay(60);
  assert.deepEqual(early.output.writes, []);
  assert.deepEqual(early.input.raw, []);
});

test('a history that cannot be read is told in its place', async t => {
  const h = harness(t, { history: async () => Promise.reject(new Error('History not found in this workspace.')) });
  const run = h.start();
  await h.shows('task_one');
  h.input.write('\r');
  await h.shows('History not found in this workspace.');
  h.input.write('q');
  assert.equal(await run, 0);
});

test('a page asked for a history that was closed since is not shown in the next one', async t => {
  const pages = [];
  const h = harness(t, { history: () => new Promise(resolve => pages.push(resolve)) });
  const run = h.start();
  await h.shows('task_one');
  h.input.write('\r');
  await until(
    () => pages.length === 1,
    5000,
    () => 'the first opening',
  );
  h.input.write('\x7f\r');
  await until(
    () => pages.length === 2,
    5000,
    () => 'the second opening',
  );
  pages[0]({ lines: ['the closed page'], olderCursor: null });
  pages[1]({ lines: ['the open page'], olderCursor: null });
  await h.shows('the open page');
  assert.ok(!h.all().includes('the closed page'));
  h.input.write('q');
  assert.equal(await run, 0);
});

test('an error text with a credential split by a color code is redacted on the screen and after the panel', async t => {
  // Built from parts, so that no scanner takes it for a real one.
  const key = ['sk', 'a1B2c3D4e5'.repeat(3)].join('-');
  const failure = new Error(`no history of ${key.slice(0, 12)}\x1b[31m${key.slice(12)}`);
  const h = harness(t, { history: async () => Promise.reject(failure) });
  const run = h.start();
  await h.shows('task_one');
  h.input.write('\r');
  await h.shows('no history of');
  h.host.emit('uncaughtException', failure);
  assert.equal(await run, 1);
  for (const shown of [h.all(), h.errors.join('')]) {
    assert.ok(!shown.includes(key.slice(12, 21)), shown);
    assert.match(shown, /sk-\*\*\*\[REDACTED\]/);
  }
});

for (const [name, close] of [
  ['input', h => h.input.destroy()],
  ['output', h => h.output.emit('close')],
]) {
  test(`an ${name} that closes before the first read ends the panel, which never takes the terminal`, async t => {
    const h = harness(t, { snapshot: () => delay(200).then(() => snapshot()) });
    const run = h.start();
    close(h);
    assert.equal(await Promise.race([run, delay(2000, 'still running')]), 0);
    await delay(250);
    assert.deepEqual(h.output.writes, []);
    assert.deepEqual(h.input.raw, []);
  });
}

test('an error that a stream reports after the panel was left does not end the process', async t => {
  const h = harness(t);
  const run = h.start();
  await h.shows('task_one');
  h.input.write('q');
  await run;
  // A terminal that is gone fails the write that gives it back, after the fact.
  assert.doesNotThrow(() => h.output.emit('error', new Error('EIO')));
  assert.doesNotThrow(() => h.input.emit('error', new Error('EIO')));
});

test('a terminal that does not keep up gets the latest frame later, not a queue', async t => {
  const h = harness(t);
  const run = h.start();
  await h.shows('task_one');
  h.output.write = text => {
    h.output.writes.push(text);
    return false;
  };
  h.reader.view = snapshot({ tasks: [entry('task_two')] });
  await h.shows('task_two');
  const count = h.output.writes.length;
  h.reader.view = snapshot({ tasks: [entry('task_three')] });
  await delay(60);
  assert.equal(h.output.writes.length, count);
  h.output.emit('drain');
  await h.shows('task_three');
  h.input.write('q');
  assert.equal(await run, 0);
});

function jsonHarness(views) {
  const input = new PassThrough();
  const output = new PassThrough();
  const lines = [];
  output.on('data', chunk => lines.push(...String(chunk).split('\n').filter(Boolean)));
  const reader = { closed: 0, snapshot: async () => views.current, close: () => reader.closed++ };
  const start = options =>
    streamSnapshots({ input, output, errors: { write: () => {} }, reader, host: new EventEmitter(), interval: 5, ...options });
  return { input, output, lines, reader, start };
}

test('the stream writes a line for a change but not for passing time, and ends with its input', async () => {
  const views = { current: snapshot({ tasks: [entry('task_one')] }) };
  const h = jsonHarness(views);
  const run = h.start({ heartbeat: 60_000 });
  await until(
    () => h.lines.length === 1,
    5000,
    () => 'the first line',
  );
  views.current = snapshot({ generatedAt: new Date().toISOString(), tasks: [entry('task_one', { elapsedMs: 70_000 })] });
  await delay(50);
  assert.equal(h.lines.length, 1);
  views.current = snapshot({ tasks: [entry('task_one', { state: 'completed' })] });
  await until(
    () => h.lines.length === 2,
    5000,
    () => 'the change',
  );
  assert.equal(JSON.parse(h.lines[1]).tasks[0].state, 'completed');
  h.input.end();
  assert.equal(await run, 0);
  assert.equal(h.reader.closed, 1);
});

test('the stream writes a heartbeat, and no queue for a reader that does not keep up', async () => {
  const views = { current: snapshot() };
  const h = jsonHarness(views);
  const run = h.start({ heartbeat: 1 });
  await until(
    () => h.lines.length >= 3,
    5000,
    () => 'heartbeats',
  );
  let writes = 0;
  h.output.write = () => {
    writes++;
    return false;
  };
  await delay(60);
  assert.equal(writes, 1);
  h.output.emit('drain');
  await until(
    () => writes === 2,
    5000,
    () => 'a line after drain',
  );
  h.input.end();
  assert.equal(await run, 0);
});

test('the stream ends when its output closes, and takes an error reported after that', async () => {
  const h = jsonHarness({ current: snapshot() });
  const run = h.start();
  await until(
    () => h.lines.length === 1,
    5000,
    () => 'the first line',
  );
  h.output.destroy();
  assert.equal(await Promise.race([run, delay(2000, 'still running')]), 0);
  assert.equal(h.reader.closed, 1);
  assert.doesNotThrow(() => h.output.emit('error', new Error('EPIPE')));
});

test('a confirmed cancel leaves the view live while it waits, then its result is shown', async t => {
  const h = harness(t);
  const asked = [];
  let end;
  const cancel = (target, signal) => {
    asked.push({ target, signal });
    return new Promise(resolve => (end = resolve));
  };
  const run = h.start({ cancel });
  await h.shows('task_one');
  h.input.write('c');
  await h.shows('Press y');
  assert.deepEqual(asked, []);
  h.input.write('y');
  await h.shows('waiting for its end');
  assert.deepEqual(
    asked.map(({ target }) => target),
    [{ dataDir: '~/.coagent8', handle: 'task_one' }],
  );
  h.reader.view = snapshot({ tasks: [entry('task_one'), entry('task_later', { model: 'second' })] });
  h.input.write('\x1b[B');
  await h.shows('> running      delegate       codex  1m 5s    second');
  end('the observed result');
  await h.shows('the observed result');
  h.input.write('q');
  assert.equal(await run, 0);
  restored(h);
});

test('a cancel that fails is told on the screen, redacted, and the panel goes on', async t => {
  const h = harness(t);
  const run = h.start({ cancel: async () => Promise.reject(new Error('refused token=hidden-value')) });
  await h.shows('task_one');
  h.input.write('c');
  h.input.write('y');
  await h.shows('The cancel failed: refused');
  assert.doesNotMatch(h.all(), /hidden-value/);
  h.input.write('q');
  assert.equal(await run, 0);
});

test('leaving gives the terminal back at once, ends the wait of a cancel and lets its request be stored', async t => {
  const h = harness(t);
  let stored = false;
  let store;
  const cancel = async (_target, signal) => {
    await new Promise(resolve => (store = resolve));
    assert.equal(signal.aborted, true);
    stored = true;
    return 'not shown';
  };
  const run = h.start({ cancel });
  await h.shows('task_one');
  h.input.write('c');
  h.input.write('y');
  await h.shows('waiting for its end');
  h.input.write('q');
  await until(
    () => h.output.writes.at(-1) === LEAVE,
    5000,
    () => 'the terminal given back',
  );
  store();
  assert.equal(await run, 0);
  assert.equal(stored, true);
  restored(h);
});

test('the result of a cancel that ended while a history was open is shown back in the list', async t => {
  const h = harness(t);
  let end;
  const run = h.start({ cancel: () => new Promise(resolve => (end = resolve)) });
  // Also when an assertion fails: a panel that is still open would keep the process.
  t.after(() => h.input.end());
  await h.shows('task_one');
  h.input.write('c');
  h.input.write('y');
  await h.shows('waiting for its end');
  h.input.write('\r');
  await h.shows('the history line');
  end('the observed result');
  // The look that follows the result takes a changed list.
  h.reader.view = snapshot({ tasks: [entry('task_one', { state: 'cancelled' })] });
  await delay(60);
  h.input.write('\x7f');
  await h.shows('the observed result');
  h.input.write('q');
  assert.equal(await run, 0);
});
