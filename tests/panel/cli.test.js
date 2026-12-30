'use strict';

/** `coagent8 top` through the real CLI process, without a terminal (#243). */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const { BRAND } = require('../../src/brand.ts');
const { openWriter, runningTask, writeActivity } = require('../helpers/panel-data.cjs');

const root = path.resolve(__dirname, '../..');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent8 top-'));
const dataDir = path.join(dir, 'data');
const env = { ...process.env, coagent8_DIR: path.join(dir, 'own') };
delete env.COAGENT8_DISABLE_AUTORUN;

const top = args => [
  process.execPath,
  ['--require', require.resolve('tsx/cjs', { paths: [root] }), path.join(root, 'src/index.ts'), 'top', ...args],
];
const command = args => top(['--data-dir', dataDir, ...args]);
const run = (...args) => spawnSync(...command(args), { cwd: dir, env, encoding: 'utf8', windowsHide: true, timeout: 60_000 });

let writer;
let task;
test.before(async () => {
  writer = await openWriter(dataDir);
  writeActivity(dataDir);
  task = await writer.task(runningTask({ workspace: dir, model: 'model-of-the-test' }));
});
test.after(() => {
  writer.close();
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
});

test('--once prints the state as text, or as one snapshot with --json, and ends', () => {
  const text = run('--once');
  assert.equal(text.status, 0, text.stderr);
  assert.match(text.stdout, /model-of-the-test/);
  assert.doesNotMatch(text.stdout, /\x1b/);
  const json = run('--once', '--json');
  assert.equal(json.status, 0, json.stderr);
  const lines = json.stdout.trim().split('\n');
  assert.equal(lines.length, 1);
  const snapshot = JSON.parse(lines[0]);
  assert.equal(snapshot.version, 1);
  assert.deepEqual(
    snapshot.tasks.map(entry => [entry.id, entry.state]),
    [[task.taskHandle, 'running']],
  );
});

test('--json writes a line for each change and ends when its input closes', async t => {
  const child = spawn(...command(['--json']), { cwd: dir, env, windowsHide: true });
  t.after(() => child.kill());
  let errors = '';
  child.stderr.on('data', chunk => (errors += chunk));
  const lines = require('node:readline').createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  const next = async () => {
    const { value, done } = await lines.next();
    assert.ok(!done, errors);
    return JSON.parse(value);
  };
  assert.equal((await next()).tasks[0].state, 'running');
  await writer.task({ ...task, state: 'completed', finishedAt: new Date().toISOString() });
  assert.equal((await next()).tasks[0].state, 'completed');
  const exit = new Promise(resolve => child.once('exit', resolve));
  child.stdin.end();
  assert.equal(await exit, 0, errors);
});

test('without a terminal, --json and --once it ends with exit code 2, says why and serves no MCP', () => {
  const res = run();
  assert.equal(res.status, 2);
  assert.equal(res.stdout, '');
  assert.match(res.stderr, /needs an interactive terminal/);
  const wrong = run('--bogus');
  assert.equal(wrong.status, 2);
  assert.match(wrong.stderr, /Unknown argument '--bogus'/);
});

test('values are taken with a space or with =, and a wrong or missing one ends with exit code 2', () => {
  for (const args of [['--root', `root_${'0'.repeat(32)}`], [`--root=root_${'0'.repeat(32)}`]]) {
    const res = run('--once', '--json', ...args);
    assert.equal(res.status, 0, res.stderr);
    assert.deepEqual(JSON.parse(res.stdout).tasks, [], 'the task has no such root');
  }
  for (const [args, message] of [
    [['--root', 'nonsense'], /Invalid root handle/],
    [['--root'], /Missing value/],
    [['--data-dir', '--json'], /Missing value/],
  ]) {
    const res = run(...args);
    assert.equal(res.status, 2);
    assert.match(res.stderr, message);
  }
});

/** A home directory of its own, where the default data directories are looked for. */
function emptyHome(t) {
  const home = fs.mkdtempSync(path.join(dir, 'home-'));
  const environment = {
    ...env,
    HOME: home,
    USERPROFILE: home,
    APPDATA: path.join(home, 'appdata'),
    XDG_CONFIG_HOME: path.join(home, 'config'),
  };
  delete environment.coagent8_DIR;
  const writers = [];
  t.after(() => writers.forEach(open => open.close()));
  /** The first server of a client: a database with one running task. */
  const serve = async dataDirectory => {
    const server = await openWriter(dataDirectory);
    writers.push(server);
    writeActivity(dataDirectory);
    return server.task(runningTask({ workspace: home }));
  };
  const extension = path.join(home, '.vscode-server', 'data', 'User', 'globalStorage', BRAND.EXTENSION_STORAGE_NAME);
  return { home, environment, serve, extension, own: path.join(home, '.coagent8') };
}

test('a default data directory that a first server creates later is read without a new start', async t => {
  const { home, environment, serve, extension } = emptyHome(t);
  const child = spawn(...top(['--json']), { cwd: home, env: environment, windowsHide: true });
  t.after(() => child.kill());
  let errors = '';
  child.stderr.on('data', chunk => (errors += chunk));
  const lines = require('node:readline').createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  const next = async () => {
    const { value, done } = await lines.next();
    assert.ok(!done, errors);
    return JSON.parse(value);
  };
  assert.equal((await next()).sources.length, 1);
  const task = await serve(extension);
  // A line can show the new directory before its task is written; three heartbeats are the longest wait.
  let shown = await next();
  for (let line = 1; line < 3 && !shown.tasks.length; line++) shown = await next();
  assert.equal(shown.sources.length, 2);
  assert.deepEqual(
    shown.tasks.map(entry => entry.id),
    [task.taskHandle],
  );
  const exit = new Promise(resolve => child.once('exit', resolve));
  child.stdin.end();
  assert.equal(await exit, 0, errors);
});

test('coagent8_DIR names the one directory that is read, as --data-dir does, which wins over it', async t => {
  const { home, environment, serve, extension, own } = emptyHome(t);
  await serve(own);
  const editor = await serve(extension);
  const read = (variables, ...args) => {
    const res = spawnSync(...top(['--once', '--json', ...args]), {
      cwd: home,
      env: { ...environment, ...variables },
      encoding: 'utf8',
      windowsHide: true,
      timeout: 60_000,
    });
    assert.equal(res.status, 0, res.stderr);
    return JSON.parse(res.stdout);
  };
  assert.equal(read({}).sources.length, 2);
  // What a turn of an agent gets: a directory that holds nothing of the user.
  const turn = { coagent8_DIR: path.join(home, 'turn') };
  const inTurn = read(turn);
  assert.equal(inTurn.sources.length, 1);
  assert.deepEqual(inTurn.tasks, []);
  const named = read(turn, '--data-dir', extension);
  assert.equal(named.sources.length, 1);
  assert.deepEqual(
    named.tasks.map(entry => entry.id),
    [editor.taskHandle],
  );
});

test('--data-dir can be named more than once; --workspace and --all-workspaces choose what is shown', async t => {
  const other = path.join(dir, 'other data');
  const elsewhere = path.join(dir, 'elsewhere');
  fs.mkdirSync(elsewhere);
  const second = await openWriter(other);
  t.after(() => second.close());
  writeActivity(other);
  const there = await second.task(runningTask({ workspace: elsewhere }));
  const read = (...args) => {
    const res = run('--once', '--json', '--data-dir', other, ...args);
    assert.equal(res.status, 0, res.stderr);
    const snapshot = JSON.parse(res.stdout);
    return { sources: snapshot.sources.length, ids: snapshot.tasks.map(entry => entry.id).sort() };
  };
  assert.deepEqual(read('--all-workspaces', '--all'), { sources: 2, ids: [task.taskHandle, there.taskHandle].sort() });
  assert.deepEqual(read('--workspace', elsewhere, '--all'), { sources: 2, ids: [there.taskHandle] });
  assert.deepEqual(read('--workspace', elsewhere, '--workspace', dir, '--all').ids.length, 2);
  const both = run('--once', '--workspace', dir, '--all-workspaces');
  assert.equal(both.status, 2);
  const handle = `root_${'0'.repeat(32)}`;
  const narrowed = run('--once', '--root', handle, '--workspace', dir);
  assert.equal(narrowed.status, 2, narrowed.stderr);
  assert.match(narrowed.stderr, /'--root' and '--workspace' exclude each other/);
  assert.equal(run('--once', '--root', handle, '--all-workspaces').status, 0);
});
