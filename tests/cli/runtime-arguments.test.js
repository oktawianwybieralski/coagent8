const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { createHash } = require('node:crypto');

const bundle = path.resolve(__dirname, '../../dist/index.cjs');
const digest = createHash('sha256').update(fs.readFileSync(bundle)).digest('hex');

/** A home of its own with one installed, unreferenced runtime copy, which prune removes and pin accepts. */
function createProfile(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent8 runtime-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, 'home');
  const copy = path.join(home, '.coagent8', 'runtime', digest);
  fs.mkdirSync(copy, { recursive: true });
  fs.copyFileSync(bundle, path.join(copy, 'index.cjs'));
  fs.writeFileSync(path.join(copy, '.lease-capable'), '1\n');
  const env = { ...process.env, HOME: home, USERPROFILE: home, coagent8_DIR: path.join(home, '.coagent8') };
  for (const name of ['COAGENT8_DISABLE_AUTORUN', 'CODEX_HOME', 'CODEX_CONFIG_PATH', 'CLAUDE_CONFIG_DIR', 'GEMINI_CLI_HOME'])
    delete env[name];
  const run = args =>
    spawnSync(process.execPath, [bundle, 'runtime', ...args], { cwd: root, env, encoding: 'utf8', windowsHide: true, timeout: 60_000 });
  const files = () => fs.readdirSync(root, { recursive: true }).sort();
  return { copy, run, files };
}

function assertRefused(profile, args) {
  const before = profile.files();
  const res = profile.run(args);
  const call = `runtime ${args.join(' ')}`;
  assert.equal(res.status, 1, `${call}: ${res.stdout}${res.stderr}`);
  assert.equal(res.stdout, '', call);
  assert.match(res.stderr, /Usage: coagent8 runtime/, call);
  assert.deepEqual(profile.files(), before, call);
}

test('coagent8 runtime prune --dry-run is refused and keeps the unreferenced copies', t => {
  const profile = createProfile(t);
  assertRefused(profile, ['prune', '--dry-run']);
  assert.ok(fs.existsSync(path.join(profile.copy, 'index.cjs')));
});

for (const [action, calls] of [
  ['status', [['--unknown'], [digest], ['--reason=x'], ['--namespace='], ['--namespace', 'dev'], ['--namespace=dev', '--namespace=dev']]],
  ['prune', [['--namespace=dev'], [digest], ['-n']]],
  ['unpin', [['--version=1.0.0'], ['extra'], ['--json']]],
  ...['pin', 'rollback'].map(name => [
    name,
    [
      [],
      [''],
      [digest, 'extra'],
      [digest, '--dry-run'],
      [digest, '--reasn=typo'],
      [digest, '--version'],
      [digest, '--version', '1.0.0'],
      [digest, '--version='],
      [digest, '--reason='],
      [digest, '--reason=a', '--reason=b'],
    ],
  ]),
]) {
  test(`coagent8 runtime ${action} refuses arguments it does not take and changes nothing`, t => {
    const profile = createProfile(t);
    for (const args of calls) assertRefused(profile, [action, ...args]);
  });
}

test('coagent8 runtime accepts the arguments of each action', t => {
  const profile = createProfile(t);
  const namespace = '--namespace=current';
  for (const args of [
    ['status', namespace],
    ['pin', digest, '--version=9.9.9', '--reason=a=b', namespace],
    ['unpin', namespace],
    ['rollback', namespace, digest, '--version=9.9.9'],
    ['prune'],
  ]) {
    const res = profile.run(args);
    assert.equal(res.status, 0, `${args[0]}: ${res.stderr}`);
  }
});
