/** Cancels of work that another real server process runs: by the tool, the command and the live panel (#243). */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { PassThrough } = require('node:stream');
const { setTimeout: delay } = require('node:timers/promises');

const { runPanel } = require('../../src/panel/terminal.ts');
const { createPanelReader } = require('../../src/panel/reader.ts');
const { startStateServer } = require('../helpers/state-server.cjs');
const { HANG_LIMIT_MS, until } = require('../helpers/wait.cjs');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent8 cancel other-'));
test.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }));

const newDirectory = () => fs.mkdtempSync(path.join(root, 'data-'));

/** A server that runs an asynchronous task whose CLI works until it is stopped. */
async function owner(t, dataDir) {
  const server = await startStateServer(t, root, dataDir, { AGY_FIXTURE_MODE: 'hang' });
  const start = async args => {
    const started = await server.consult({ mode: 'async', ...args });
    assert.ok(started.structuredContent?.taskHandle, JSON.stringify(started));
    return started.structuredContent;
  };
  return { ...server, start };
}

/** The final state of a task as a server reads it, whenever it is stored. */
async function endedState(server, taskHandle) {
  const deadline = Date.now() + HANG_LIMIT_MS;
  for (;;) {
    const { state } = (await server.call('session', { action: 'task', task_handle: taskHandle, workspace_path: root })).structuredContent;
    if (state !== 'running') return state;
    assert.ok(Date.now() < deadline, `${taskHandle} ended in time`);
    await delay(50);
  }
}

/** A slow computer can take longer than the wait of a cancel: then the answer says so, and the task ends later. */
const observed = ({ cancelled, state, message }) => {
  assert.equal(cancelled, true, message);
  assert.match(message, state === 'running' ? /requested, not confirmed/ : /execution cancelled and final state stored/);
};

test('a server cancels one task of another server, with the tool cancel as with session, and the others go on', async t => {
  const dataDir = newDirectory();
  const first = await owner(t, dataDir);
  const second = await startStateServer(t, root, dataDir);
  const one = await first.start();
  const two = await first.start({ root_handle: one.rootHandle });
  const three = await first.start({ root_handle: one.rootHandle });

  const cancel = { action: 'cancel', task_handle: two.taskHandle };
  const answer = await second.call('session', cancel);
  assert.notEqual(answer.isError, true, JSON.stringify(answer));
  observed(answer.structuredContent);
  assert.equal(await endedState(second, two.taskHandle), 'cancelled');

  const old = await second.call('cancel', { task_handle: three.taskHandle });
  observed(old.structuredContent);
  assert.equal(await endedState(second, three.taskHandle), 'cancelled');

  const report = (await second.call('session', { action: 'root', root_handle: one.rootHandle, workspace_path: root })).structuredContent;
  assert.equal(report.state, 'open');
  assert.equal(report.tasks.find(task => task.taskHandle === one.taskHandle).state, 'running');
  const again = (await second.call('session', cancel)).structuredContent;
  assert.deepEqual([again.cancelled, again.state], [false, 'cancelled']);
  await first.call('session', { action: 'cancel', root_handle: one.rootHandle });
});

test('coagent8 session cancel stops a task and a root in the data directory it is given', async t => {
  const dataDir = newDirectory();
  const elsewhere = path.join(newDirectory(), 'own');
  const server = await owner(t, dataDir);
  const one = await server.start();
  const two = await server.start({ root_handle: one.rootHandle });
  const repository = path.resolve(__dirname, '../..');
  const run = async (...args) => {
    const child = spawn(
      process.execPath,
      [
        '--require',
        require.resolve('tsx/cjs', { paths: [repository] }),
        path.join(repository, 'src/index.ts'),
        'session',
        'cancel',
        ...args,
      ],
      { cwd: root, env: { ...process.env, coagent8_DIR: elsewhere }, windowsHide: true },
    );
    t.after(() => child.kill());
    let out = '';
    let errors = '';
    child.stdout.on('data', chunk => (out += chunk));
    child.stderr.on('data', chunk => (errors += chunk));
    const code = await new Promise(resolve => child.once('close', resolve));
    return { code, out, errors };
  };
  const task = await run(one.taskHandle, '--data-dir', dataDir, '--json');
  assert.equal(task.code, 0, task.errors);
  observed(JSON.parse(task.out));
  assert.equal(await endedState(server, one.taskHandle), 'cancelled');

  const whole = await run(one.rootHandle, `--data-dir=${dataDir}`, '--json');
  assert.equal(whole.code, 0, whole.errors);
  const reached = JSON.parse(whole.out);
  assert.equal(reached.cancelled, true);
  assert.deepEqual([...reached.ended, ...reached.running], [two.taskHandle]);
  assert.equal(await endedState(server, two.taskHandle), 'cancelled');
  assert.equal(fs.existsSync(elsewhere), false, 'the data directory of the environment is not touched');

  const missing = await run(one.taskHandle, '--data-dir', elsewhere);
  assert.equal(missing.code, 1);
  assert.match(missing.errors, /^Error: /);
  assert.equal(fs.existsSync(elsewhere), false, 'a cancel creates no database');
});

test('the panel cancels a task and then a root of a server whose data directory is not that of the environment', async t => {
  const dataDir = newDirectory();
  const server = await owner(t, dataDir);
  const one = await server.start();
  const two = await server.start({ root_handle: one.rootHandle });

  const { createPanelCancel } = require('../../src/panel/cancel.ts');
  const reader = createPanelReader({ dataDirs: [dataDir], root: one.rootHandle });
  const input = new PassThrough();
  const output = Object.assign(new EventEmitter(), { columns: 200, rows: 40, frame: '', write: text => void (output.frame = text) });
  const run = runPanel({
    input,
    output,
    errors: { write: () => {} },
    reader,
    cancel: createPanelCancel(reader),
    host: new EventEmitter(),
    interval: 50,
  });
  const text = () => output.frame.replaceAll('\x1b[K\r\n', ' ');
  const shows = pattern => until(() => pattern.test(text()), HANG_LIMIT_MS, text);
  const [first, second] = [one, two].map(({ taskHandle }) => taskHandle.slice(5, 13));

  await shows(/2 running/);
  input.write('c');
  await shows(new RegExp(`Cancel consult task ${first} on agy\\?.*Press y`));
  input.write('n');
  await until(() => !/Press y/.test(text()), HANG_LIMIT_MS, text);
  input.write('c');
  await shows(/Press y/);
  input.write('y');
  await shows(/execution cancelled and final state stored|requested, not confirmed/);
  assert.equal(await endedState(server, one.taskHandle), 'cancelled');
  assert.equal(
    (await server.call('session', { action: 'task', task_handle: two.taskHandle, workspace_path: root })).structuredContent.state,
    'running',
    `${second} goes on`,
  );

  await shows(/1 running/);
  input.write('\x1b[H');
  await shows(/> Root /);
  input.write('c');
  await shows(/Cancel root \w{8} with 1 running task\(s\)\?/);
  input.write('y');
  await shows(/Root root_\w+ is cancelled/);
  assert.equal(await endedState(server, two.taskHandle), 'cancelled');
  input.write('q');
  assert.equal(await run, 0);
});
