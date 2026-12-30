const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const bundle = path.resolve(__dirname, '../../dist/index.cjs');
const COMMANDS = [
  'mcp',
  'models',
  'doctor',
  'session',
  'wait',
  'top',
  'issue',
  'setup',
  'repair',
  'status',
  'cleanup',
  'skills',
  'runtime',
  'data',
];

/** A profile of its own, empty, so that writes to its home or data folder show up in it. */
function createProfile(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent8 help-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, 'home');
  fs.mkdirSync(home);
  const env = { ...process.env, HOME: home, USERPROFILE: home, coagent8_DIR: path.join(root, 'data') };
  delete env.COAGENT8_DISABLE_AUTORUN;
  const run = (args, entry = bundle) =>
    spawnSync(process.execPath, [entry, ...args], { cwd: root, env, encoding: 'utf8', windowsHide: true, timeout: 60_000 });
  const files = () => fs.readdirSync(root, { recursive: true }).sort();
  return { root, run, files };
}

test('every command of the root help is covered', t => {
  const res = createProfile(t).run(['--help']);
  const listed = res.stdout
    .split('Commands:')[1]
    .split('Global Options:')[0]
    .matchAll(/^ {2}([a-z]+)/gm);
  assert.deepEqual([...new Set([...listed].map(match => match[1]))].sort(), [...COMMANDS].sort());
});

test('the notes of the root help say which commands write at once and how a preview is applied (#510)', t => {
  const notes = createProfile(t).run(['--help']).stdout.split('Notes:')[1].replace(/\s+/g, ' ');
  assert.match(notes, /setup, repair, runtime pin\|rollback\|unpin\|prune and data export --to-0\.8 write at once\./);
  assert.match(notes, /cleanup, skills install\|uninstall\|enable\|disable and data migrate show a preview first/);
  assert.match(notes, /cleanup and skills with --apply=<preview token>, data migrate with --apply\./);
});

for (const command of COMMANDS) {
  test(`coagent8 ${command} --help and -h print the usage, exit 0 and write nothing`, t => {
    const profile = createProfile(t);
    for (const flag of ['--help', '-h']) {
      const res = profile.run([command, flag]);
      assert.equal(res.status, 0, `${flag}: ${res.stderr}`);
      assert.ok(res.stdout.startsWith(`Usage: coagent8 ${command}`), `${flag}: ${res.stdout}`);
      assert.equal(res.stderr, '', flag);
    }
    assert.deepEqual(profile.files(), ['home']);
  });
}

test('the usage is printed next to other arguments, and they have no effect', t => {
  const profile = createProfile(t);
  const calls = [
    ['setup', '--clients=codex', '--help'],
    ['repair', '-h', '--clients=nobody'],
    ['status', '--unknown', '--help'],
    ['cleanup', '--apply=token', '-h'],
    ['skills', 'install', '--clients=agy', '--help'],
    ['runtime', 'prune', '-h'],
    ['data', 'migrate', '--apply', '--help'],
    ['data', 'export', '--to-0.8', '-h'],
    ['wait', 'task', '--data-dir', 'other', '--help'],
    ['wait', '--timeout-ms', '-h'],
  ];
  for (const args of calls) {
    const res = profile.run(args);
    assert.equal(res.status, 0, `${args.join(' ')}: ${res.stderr}`);
    assert.ok(res.stdout.startsWith(`Usage: coagent8 ${args[0]}`), `${args.join(' ')}: ${res.stdout}`);
  }
  assert.deepEqual(profile.files(), ['home']);
});

test('a wrong argument keeps its exit code', t => {
  const profile = createProfile(t);
  for (const [command, status] of [
    ['setup', 1],
    ['repair', 1],
    ['status', 1],
    ['cleanup', 1],
    ['skills', 1],
    ['runtime', 1],
    ['wait', 2],
    ['mcp', 2],
    ['models', 2],
    ['doctor', 2],
    ['session', 2],
    ['top', 2],
    ['issue', 2],
    ['data', 2],
  ]) {
    const res = profile.run([command, '--unknown']);
    assert.equal(res.status, status, `${command}: ${res.stdout}${res.stderr}`);
    assert.equal(res.stdout, '', command);
  }
});

test('coagent8 wait --help from a runtime copy takes no lease', t => {
  const profile = createProfile(t);
  const runtime = path.join(profile.root, 'runtime');
  const copy = path.join(runtime, 'a'.repeat(64), 'index.cjs');
  fs.mkdirSync(path.dirname(copy), { recursive: true });
  fs.copyFileSync(bundle, copy);
  const before = profile.files();
  const res = profile.run(['wait', '--help'], copy);
  assert.equal(res.status, 0, res.stderr);
  assert.deepEqual(profile.files(), before);
});
