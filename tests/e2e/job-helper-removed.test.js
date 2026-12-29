// #411: what a caller reads when an antivirus program may have removed or changed the Windows job
// helper. The server is a package built from this checkout into a temporary directory, so that no
// shared or installed helper is touched.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { connect } = require('../helpers/stdio.cjs');
const { awaitBeforeCallSettles, until } = require('../helpers/wait.cjs');
const { jobHelperPath } = require('../../src/execution/job-helper.ts');

const root = path.resolve(__dirname, '../..');
const helper = jobHelperPath();
const skip = process.platform !== 'win32' ? 'the job helper runs on Windows only' : helper ? false : 'needs the Windows job helper';
const HELPER_FILE = path.join('dist', `win32-${process.arch}`, 'coagent8-job.exe');
const ADVICE =
  /An antivirus program may have removed or blocked it\. Look in its protection history, then restore or allow the file\. Otherwise reinstall CoAgent8 and restart the client\./;

let temp;
let checkout;
before(() => {
  if (skip) return;
  temp = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent8-removed-helper-'));
  checkout = path.join(temp, 'checkout');
  for (const entry of ['src', 'tooling/scripts', 'skills', 'assets', 'package.json', 'tsconfig.json']) {
    fs.cpSync(path.join(root, entry), path.join(checkout, entry), { recursive: true });
  }
  const notices = 'native/coagent8-job/THIRD_PARTY_NOTICES.txt';
  fs.cpSync(path.join(root, notices), path.join(checkout, notices));
  const staged = path.join(checkout, '.artifacts', 'job-helper', `win32-${process.arch}`);
  fs.mkdirSync(staged, { recursive: true });
  fs.copyFileSync(helper, path.join(staged, 'coagent8-job.exe'));
  const modules = path.join(checkout, 'node_modules');
  fs.symlinkSync(path.join(root, 'node_modules'), modules, 'junction');
  try {
    execFileSync(process.execPath, [path.join(checkout, 'tooling/scripts/build.cjs')], {
      cwd: checkout,
      stdio: 'pipe',
      windowsHide: true,
    });
  } finally {
    // Removes the junction, never what it points to.
    fs.rmdirSync(modules);
  }
});
after(() => {
  if (temp) fs.rmSync(temp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

/** A server from its own copy of the package, a Git work tree and a backend CLI fixture. */
async function start(t, cli, env = {}) {
  const dir = fs.mkdtempSync(path.join(temp, 'case-'));
  const pkg = path.join(dir, 'pkg');
  for (const entry of ['dist', 'skills', 'package.json']) fs.cpSync(path.join(checkout, entry), path.join(pkg, entry), { recursive: true });
  const file = path.join(pkg, HELPER_FILE);
  const workspace = path.join(dir, 'workspace');
  fs.mkdirSync(workspace);
  const git = (...args) => execFileSync('git', args, { cwd: workspace, stdio: 'pipe', windowsHide: true });
  git('init', '-q');
  git('config', 'user.name', 'Fixture');
  git('config', 'user.email', 'fixture@example.invalid');
  fs.writeFileSync(path.join(workspace, 'a.txt'), 'one\n');
  git('add', '.');
  git('commit', '-qm', 'base');
  fs.writeFileSync(path.join(workspace, 'a.txt'), 'two\n');
  const log = path.join(dir, 'turns.log');
  const connection = connect(process.execPath, [path.join(pkg, 'dist', 'index.cjs')], {
    cwd: workspace,
    timeoutMs: 60_000,
    env: {
      ...process.env,
      coagent8_DIR: path.join(dir, 'data'),
      [`${cli.toUpperCase()}_PATH`]: path.join(root, 'tests/fixtures/job-helper-cli/wrapper.cjs'),
      JOB_HELPER_FIXTURE_CLI: cli,
      JOB_HELPER_FIXTURE_FILE: file,
      JOB_HELPER_FIXTURE_LOG: log,
      ...env,
    },
  });
  t.after(() => connection.cleanup());
  await connection.request('initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'test', version: '1' } });
  connection.proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
  const call = async (name, args) => {
    const response = await connection.request('tools/call', { name, arguments: args });
    return response.result.content.map(part => part.text).join('\n');
  };
  const role = (tool, more = {}) =>
    call(tool, {
      backend: cli,
      workspace_path: workspace,
      ...(tool === 'review' ? {} : { task: 'Look at a.txt.' }),
      ...(tool === 'delegate' ? { scope: ['a.txt'] } : {}),
      ...more,
    });
  return { file, log, workspace, call, role };
}

for (const [damage, apply] of [
  ['a missing', file => fs.rmSync(file)],
  ['a changed', file => fs.appendFileSync(file, 'x')],
]) {
  test(`every role and doctor name an antivirus program for ${damage} helper`, { skip }, async t => {
    const server = await start(t, 'codex');
    apply(server.file);
    for (const [tool, args] of [
      ['consult', {}],
      ['review', {}],
      ['delegate', { mode: 'sync' }],
      ['delegate', { mode: 'async' }],
    ]) {
      const text = await server.role(tool, args);
      assert.match(text, /^Error \[SANDBOX_UNAVAILABLE\]/, tool);
      assert.ok(text.includes(`${tool} cannot run. The Windows job helper coagent8-job.exe is missing or was changed.`), text);
      assert.match(text, ADVICE, tool);
    }
    const report = JSON.parse(await server.call('doctor', { scope: 'health', backend: 'codex', detail: 'full' }));
    assert.equal(report.windowsJobHelper, 'unavailable');
    const advice = report.recommendations.find(line => line.includes('coagent8-job.exe'));
    assert.match(advice, ADVICE);
    assert.match(advice, /Until it is back, consult, review and delegate refuse to run\./);
  });
}

const BACKENDS = {
  codex: { env: { CODEX_FIXTURE_MODE: 'hang' }, cliError: /The CLI reported: Codex exited with code \d+\./ },
  claude: { env: { CLAUDE_FIXTURE_SCENARIO: 'interruptible' }, cliError: /The CLI reported: Claude Code exited with code \d+\./ },
  agy: { env: { AGY_FIXTURE_MODE: 'hang' }, cliError: /The CLI reported: Gemini process failed/ },
};
const DISAPPEARED =
  /The Windows job helper coagent8-job\.exe disappeared or was changed while this turn ran\. An antivirus program may have removed or blocked it\./;

/**
 * Ends the helper of the running turn, as an antivirus program does, and deletes its file.
 * @param server - The server whose fixture logged the turn.
 * @param pending - The call that must still run.
 * @param deleteAfterMs - How long the file outlives the process; `null` keeps it.
 */
async function endHelper(server, pending, deleteAfterMs = 0) {
  const logged = () => fs.existsSync(server.log) && Number(fs.readFileSync(server.log, 'utf8').split('\n')[0]);
  const pid = await awaitBeforeCallSettles(
    until(logged, 30_000, () => 'no turn started'),
    pending,
    'the turn',
  );
  // The fixture's parent, alive while the fixture waits for its turn to end.
  process.kill(pid);
  if (deleteAfterMs === null) return;
  await delay(deleteAfterMs);
  await until(
    () => {
      try {
        fs.rmSync(server.file);
        return true;
      } catch (error) {
        // Windows still holds the file of the ending process.
        if (error.code !== 'EPERM' && error.code !== 'EBUSY' && error.code !== 'EACCES') throw error;
        return false;
      }
    },
    5_000,
    () => 'the helper stayed locked',
  );
}

async function delegateAsync(server) {
  const started = await server.role('delegate', { mode: 'async' });
  const handle = /task_handle: (\S+)/.exec(started)[1];
  const ended = async () => {
    for (;;) {
      const text = await server.call('session', { action: 'task', task_handle: handle, workspace_path: server.workspace });
      if (!/^state: running$/m.test(text)) return text;
      await delay(100);
    }
  };
  return { ended };
}

for (const [cli, { env, cliError }] of Object.entries(BACKENDS)) {
  test(`a ${cli} consult names the removed helper before the CLI's error`, { skip }, async t => {
    const server = await start(t, cli, env);
    const pending = server.role('consult', { mode: 'sync' });
    await endHelper(server, pending);
    const text = await pending;
    assert.match(text, /^Error \[PROCESS_ERROR\]: The Windows job helper/);
    assert.match(text, DISAPPEARED);
    assert.match(text, ADVICE);
    assert.match(text, cliError);
  });

  test(`an asynchronous ${cli} delegate reports the removed helper`, { skip }, async t => {
    const server = await start(t, cli, env);
    const task = await delegateAsync(server);
    await endHelper(server, delay(60_000, undefined, { ref: false }));
    const text = await task.ended();
    assert.match(text, /^state: failed$/m);
    assert.match(text, /Error \[PROCESS_ERROR\]: The Windows job helper/);
    assert.match(text, DISAPPEARED);
    assert.match(text, cliError);
    assert.match(text, /this work tree stays reserved/);
  });
}

test('a helper removed shortly after its process ended is still named', { skip }, async t => {
  const server = await start(t, 'codex', BACKENDS.codex.env);
  const pending = server.role('consult', { mode: 'sync' });
  await endHelper(server, pending, 500);
  assert.match(await pending, DISAPPEARED);
});

test('a helper that ends and stays is not blamed on an antivirus program', { skip }, async t => {
  const server = await start(t, 'codex', BACKENDS.codex.env);
  const pending = server.role('consult', { mode: 'sync' });
  await endHelper(server, pending, null);
  const text = await pending;
  assert.match(text, /^Error \[PROCESS_ERROR\]: Codex exited with code \d+\./);
  assert.doesNotMatch(text, /antivirus/);
  assert.match(text, /did not confirm that every process of this turn ended/);
});

// Each point is a process of the call after which its next one finds no helper.
for (const [cli, point] of [
  ['codex', '--version'],
  ['claude', '--version'],
  ['claude', 'auth'],
  ['agy', '--version'],
]) {
  test(`a ${cli} helper gone after ${point} is no missing model, and is not remembered`, { skip }, async t => {
    const server = await start(t, cli, { JOB_HELPER_FIXTURE_REMOVE_AT: point });
    const text = await server.role('consult', { mode: 'sync' });
    assert.match(text, /^Error \[SANDBOX_UNAVAILABLE\]/);
    assert.match(text, ADVICE);
    assert.doesNotMatch(text, /MODEL_UNAVAILABLE|No default model/);
    // Restored, the same server answers: nothing of the refused read was kept.
    fs.renameSync(`${server.file}.removed`, server.file);
    const second = await server.role('consult', { mode: 'sync' });
    // The fixture removes it again when the read is repeated, so only the refusal proves a new read.
    assert.match(second, /^Error \[SANDBOX_UNAVAILABLE\]/);
    assert.ok(fs.existsSync(`${server.file}.removed`), 'the probe ran again');
  });
}
