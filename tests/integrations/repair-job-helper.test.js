// #516: setup and repair say when the runtime copy they select has no usable Windows job helper.
// The package is built from this checkout into a temporary directory and runs as a program against
// a temporary home, so that no installed helper, runtime or client registration is touched.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync, spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { jobHelperPath } = require('../../src/execution/job-helper.ts');

const root = path.resolve(__dirname, '../..');
const helper = jobHelperPath();
const skip = process.platform !== 'win32' ? 'the job helper runs on Windows only' : helper ? false : 'needs the Windows job helper';
const HELPER = path.join(`win32-${process.arch}`, 'coagent8-job.exe');
const WARNING = /Warning: The Windows job helper coagent8-job\.exe is missing or was changed\./;
const ADVICE = /run `npx -y coagent8 repair`.*If the file is still missing, run `npm install -g coagent8`, then `coagent8 repair`\./;

let temp;
let built;
before(() => {
  if (skip) return;
  temp = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent8-repair-helper-'));
  built = path.join(temp, 'checkout');
  for (const entry of ['src', 'tooling/scripts', 'skills', 'assets', 'package.json', 'tsconfig.json']) {
    fs.cpSync(path.join(root, entry), path.join(built, entry), { recursive: true });
  }
  const notices = 'native/coagent8-job/THIRD_PARTY_NOTICES.txt';
  fs.cpSync(path.join(root, notices), path.join(built, notices));
  const staged = path.join(built, '.artifacts', 'job-helper', HELPER);
  fs.mkdirSync(path.dirname(staged), { recursive: true });
  fs.copyFileSync(helper, staged);
  const modules = path.join(built, 'node_modules');
  fs.symlinkSync(path.join(root, 'node_modules'), modules, 'junction');
  try {
    execFileSync(process.execPath, [path.join(built, 'tooling/scripts/build.cjs')], { cwd: built, stdio: 'pipe', windowsHide: true });
  } finally {
    // Removes the junction, never what it points to.
    fs.rmdirSync(modules);
  }
});
after(() => {
  if (temp) fs.rmSync(temp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

/** An isolated home with CoAgent8 set up from its own intact copy of the package. */
function installation() {
  const dir = fs.mkdtempSync(path.join(temp, 'case-'));
  const pkg = path.join(dir, 'pkg');
  for (const entry of ['dist', 'skills', 'package.json']) fs.cpSync(path.join(built, entry), path.join(pkg, entry), { recursive: true });
  const home = path.join(dir, 'home');
  const cwd = path.join(home, 'workspace');
  fs.mkdirSync(cwd, { recursive: true });
  const env = {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    CODEX_HOME: path.join(home, '.codex'),
    CLAUDE_PATH: path.join(root, 'tests/fixtures/setup-cli/client.cjs'),
    coagent8_DIR: path.join(home, '.coagent8'),
    SETUP_FIXTURE_HOME: home,
  };
  for (const name of ['CLAUDE_CONFIG_DIR', 'CODEX_CONFIG_PATH', 'GEMINI_CLI_HOME']) delete env[name];
  const run = (bundle, command) =>
    spawnSync(process.execPath, [bundle, command, '--clients=claude'], { cwd, env, encoding: 'utf8', windowsHide: true });
  const source = path.join(pkg, 'dist', 'index.cjs');
  const first = run(source, 'setup');
  assert.equal(first.status, 0, first.stderr);
  assert.doesNotMatch(first.stderr, WARNING);
  const runtimes = path.join(home, '.coagent8', 'runtime');
  const digest = fs.readdirSync(runtimes).find(name => /^[a-f0-9]{64}$/.test(name));
  const runtime = path.join(runtimes, digest);
  const registration = path.join(home, '.claude.json');
  return {
    run,
    runtime: (...args) => spawnSync(process.execPath, [source, 'runtime', ...args], { cwd, env, encoding: 'utf8', windowsHide: true }),
    digest,
    source,
    sourceHelper: path.join(pkg, 'dist', HELPER),
    runtimeBundle: path.join(runtime, 'index.cjs'),
    runtimeHelper: path.join(runtime, HELPER),
    registration,
    registered: () => Boolean(JSON.parse(fs.readFileSync(registration, 'utf8')).mcpServers?.coagent8),
  };
}

/** `repair` failed for the helper alone and still did the rest of its work. */
function assertReported(result, install) {
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, WARNING);
  assert.match(result.stderr, ADVICE);
  assert.ok(install.registered(), 'the registration is written all the same');
  const [client] = JSON.parse(result.stdout);
  assert.ok(client.runtimeCallable, result.stdout);
  assert.ok(client.skills.length, 'the skills are reconciled all the same');
}

test('repair started from the runtime copy that lost its helper fails and says how to get it back', { skip }, () => {
  const install = installation();
  fs.rmSync(install.runtimeHelper);
  fs.rmSync(install.registration);
  assertReported(install.run(install.runtimeBundle, 'repair'), install);
  assert.equal(fs.existsSync(install.runtimeHelper), false);
});

test('repair from an intact package restores a missing or changed helper', { skip }, () => {
  const install = installation();
  for (const damage of [() => fs.rmSync(install.runtimeHelper), () => fs.appendFileSync(install.runtimeHelper, 'x')]) {
    damage();
    const result = install.run(install.source, 'repair');
    assert.equal(result.status, 0, result.stderr);
    assert.doesNotMatch(result.stderr, WARNING);
    assert.ok(fs.readFileSync(install.runtimeHelper).equals(fs.readFileSync(helper)));
  }
});

test('repair from a package that also lost its helper fails', { skip }, () => {
  const install = installation();
  fs.rmSync(install.runtimeHelper);
  fs.rmSync(install.sourceHelper);
  fs.rmSync(install.registration);
  assertReported(install.run(install.source, 'repair'), install);
  assert.equal(fs.existsSync(install.runtimeHelper), false);
});

test('repair fails for a helper that is present but changed', { skip }, () => {
  const install = installation();
  fs.appendFileSync(install.runtimeHelper, 'x');
  fs.rmSync(install.sourceHelper);
  assertReported(install.run(install.source, 'repair'), install);
  assert.equal(fs.existsSync(install.runtimeHelper), true);
});

test('a package without the helper is no failure while the selected runtime copy has a good one', { skip }, () => {
  const install = installation();
  fs.rmSync(install.sourceHelper);
  const result = install.run(install.source, 'repair');
  assert.equal(result.status, 0, result.stderr);
  assert.doesNotMatch(result.stderr, WARNING);
});

/** Pins the installed copy under an older version label and makes the package another build. */
function pinAgainstAnotherBuild(install) {
  const pinned = install.runtime('pin', install.digest, '--version=0.0.1');
  assert.equal(pinned.status, 0, pinned.stderr);
  fs.appendFileSync(install.source, '\n// another build\n');
}

test('a pinned copy without a helper is named as pinned, and unpin then repair gets past it', { skip }, () => {
  const install = installation();
  pinAgainstAnotherBuild(install);
  fs.rmSync(install.runtimeHelper);

  const kept = install.run(install.source, 'repair');
  assert.equal(kept.status, 1, kept.stderr);
  assert.match(kept.stderr, WARNING);
  assert.match(
    kept.stderr,
    /This runtime copy is pinned.*restore the file.*`npx -y coagent8 runtime unpin`, then `npx -y coagent8 repair`/,
  );
  assert.doesNotMatch(kept.stderr, /npm install -g/);
  assert.equal(fs.existsSync(install.runtimeHelper), false);

  const unpinned = install.runtime('unpin');
  assert.equal(unpinned.status, 0, unpinned.stderr);
  const repaired = install.run(install.source, 'repair');
  assert.equal(repaired.status, 0, repaired.stderr);
  assert.doesNotMatch(repaired.stderr, WARNING);
});

test('repair from the pinned copy itself, which lost its helper, names the pin', { skip }, () => {
  const install = installation();
  const { version } = require('../../package.json');
  const pinned = install.runtime('pin', install.digest, `--version=${version}`);
  assert.equal(pinned.status, 0, pinned.stderr);
  fs.rmSync(install.runtimeHelper);
  const result = install.run(install.runtimeBundle, 'repair');
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /This runtime copy is pinned.*`npx -y coagent8 runtime unpin`/);
});

test('a pinned copy of another build with a good helper of its own is no failure', { skip }, () => {
  const install = installation();
  pinAgainstAnotherBuild(install);
  fs.rmSync(install.sourceHelper);
  const result = install.run(install.source, 'repair');
  assert.equal(result.status, 0, result.stderr);
  assert.doesNotMatch(result.stderr, WARNING);
});

/** Holds a file as a running program does: others can read it, but not write, rename or delete it. */
async function holdForReading(file) {
  const script =
    "$held = [IO.File]::Open($env:LOCK_FILE, 'Open', 'Read', 'Read'); [Console]::Out.WriteLine('READY'); $null = [Console]::In.ReadLine(); $held.Close()";
  const powershell = path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const child = spawn(powershell, ['-NoProfile', '-NonInteractive', '-Command', script], {
    windowsHide: true,
    env: { ...process.env, LOCK_FILE: file },
  });
  const exited = new Promise(resolve => child.once('close', resolve));
  await new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', code => reject(new Error(`The lock holder ended early (${code}).`)));
    child.stdout.once('data', resolve);
  });
  return async () => {
    child.stdin.end('\n');
    await exited;
  };
}

test('a good helper that is locked and cannot be replaced is no failure', { skip }, async () => {
  const install = installation();
  const release = await holdForReading(install.runtimeHelper);
  try {
    assert.throws(() => fs.rmSync(install.runtimeHelper), /EPERM|EBUSY/, 'the helper is locked');
    const result = install.run(install.source, 'repair');
    assert.equal(result.status, 0, result.stderr);
    assert.doesNotMatch(result.stderr, WARNING);
  } finally {
    await release();
  }
});

test('setup with a missing helper warns, keeps its registrations and keeps its exit code', { skip }, () => {
  const install = installation();
  fs.rmSync(install.runtimeHelper);
  fs.rmSync(install.sourceHelper);
  fs.rmSync(install.registration);
  const result = install.run(install.source, 'setup');
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stderr, WARNING);
  assert.match(result.stderr, ADVICE);
  assert.ok(install.registered());
});
