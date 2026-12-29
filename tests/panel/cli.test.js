'use strict';

/** `coagent8 top` through the real CLI process, without a terminal (#243). */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const { openWriter, runningTask, writeActivity } = require('../helpers/panel-data.cjs');

const root = path.resolve(__dirname, '../..');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent8 top-'));
const dataDir = path.join(dir, 'data');
const env = { ...process.env, coagent8_DIR: path.join(dir, 'own') };
delete env.COAGENT8_DISABLE_AUTORUN;

const command = args => [
  process.execPath,
  ['--require', require.resolve('tsx/cjs', { paths: [root] }), path.join(root, 'src/index.ts'), 'top', '--data-dir', dataDir, ...args],
];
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
