const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawn } = require('node:child_process');
const { setTimeout: delay } = require('node:timers/promises');
const { connect } = require('../helpers/stdio.cjs');
const { HANG_LIMIT_MS, until } = require('../helpers/wait.cjs');
const { runCommand } = require('../../src/execution/process.ts');
const { guardedCommand, guardedStartFailure } = require('../../src/execution/runtime/server-death-guard.ts');
const { isProcessAlive, isProcessGroupAlive } = require('../../src/sessions/activity.ts');

// #186: a server that dies without its teardown leaves no process of a turn's group behind. The real server
// runs over stdio with fixture CLIs; the processes checked are the ones the fixtures report.

const skip = process.platform === 'win32' ? 'POSIX process groups; on Windows the job helper ends the tree' : false;
const FIXTURES = path.resolve(__dirname, '../fixtures');
/** These CLIs end within seconds of SIGTERM; stays under the 50 s after which the guard kills anyway. */
const GONE_WITHIN_MS = 15_000;

const BACKENDS = {
  codex: { variable: 'CODEX_PATH', cli: 'codex-cli/codex.cjs', model: 'gpt-6.1-sol', env: { CODEX_FIXTURE_MODE: 'interruptible' } },
  claude: { variable: 'CLAUDE_PATH', cli: 'claude-cli/claude.cjs', env: { CLAUDE_FIXTURE_SCENARIO: 'interruptible' } },
  agy: { variable: 'AGY_PATH', cli: 'agy-cli/agy.cjs', model: 'gemini-3.8-flash-high', env: { coagent8_FIXTURE_MODE: 'hang' } },
};

const beatOf = turn => Number(fs.readFileSync(turn.beat, 'utf8')) || 0;

/** A server with one backend, a Git work tree with a change to review, and the turns its CLI reports. */
async function startServer(t, backend, env = {}) {
  const { variable, cli, env: fixtureEnv } = BACKENDS[backend];
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent8-server-death-'));
  const repo = path.join(dir, 'repo');
  const beats = path.join(dir, 'beats');
  for (const folder of [repo, beats, path.join(repo, 'a'), path.join(repo, 'b')]) fs.mkdirSync(folder);
  const git = (...args) => execFileSync('git', args, { cwd: repo });
  git('init', '-q');
  git('config', 'user.name', 'Fixture');
  git('config', 'user.email', 'fixture@example.invalid');
  fs.writeFileSync(path.join(repo, 'a', 'file.txt'), 'one\n');
  fs.writeFileSync(path.join(repo, 'b', 'file.txt'), 'one\n');
  git('add', '.');
  git('commit', '-qm', 'base');
  fs.writeFileSync(path.join(repo, 'a', 'file.txt'), 'two\n');
  const c = connect(process.execPath, ['--require', 'tsx/cjs', path.resolve(__dirname, '../../src/index.ts')], {
    env: {
      ...process.env,
      ...fixtureEnv,
      coagent8_DIR: path.join(dir, 'data'),
      [variable]: path.join(FIXTURES, 'heartbeat-cli/cli.cjs'),
      HEARTBEAT_CLI: path.join(FIXTURES, cli),
      HEARTBEAT_DIR: beats,
      ...env,
    },
  });
  const turns = () =>
    fs
      .readdirSync(beats)
      .filter(name => name.startsWith('turn-'))
      .map(name => JSON.parse(fs.readFileSync(path.join(beats, name), 'utf8')));
  t.after(async () => {
    await c.cleanup();
    // What a failed test left: the turn's own group, and a descendant the fixture put in its own session.
    for (const turn of turns()) {
      for (const group of [turn.pid, turn.descendant]) if (isProcessGroupAlive(group)) process.kill(-group, 'SIGKILL');
    }
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  });
  await c.request('initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'fixture', version: '1' } });
  c.proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
  const call = async (name, args) => {
    const { result } = await c.request('tools/call', { name, arguments: { workspace_path: repo, backend, mode: 'async', ...args } });
    assert.ok(!result.isError, JSON.stringify(result));
    return result;
  };
  const model = BACKENDS[backend].model ? { model: BACKENDS[backend].model } : {};
  return {
    c,
    beats,
    delegate: (args = {}) => call('delegate', { task: 'HEARTBEAT: change a file', ...model, ...args }),
    review: () => call('review', { task: 'HEARTBEAT', ...model }),
    turns: count =>
      until(
        () => turns().length >= count && turns(),
        HANG_LIMIT_MS,
        () => `${count} turns, got ${turns().length}: ${c.getStderr()}`,
      ),
    async kill() {
      c.proc.kill('SIGKILL');
      await c.waitForExit();
    },
  };
}

async function assertGone(turns) {
  const groups = () => turns.filter(turn => isProcessGroupAlive(turn.pid));
  await until(
    () => !groups().length,
    GONE_WITHIN_MS,
    () =>
      `the group of a turn ends after its server died; left: ${execFileSync('ps', ['-eo', 'pid,ppid,pgid,args'], { encoding: 'utf8' })
        .split('\n')
        .filter(line => groups().some(turn => Number(line.trim().split(/\s+/)[2]) === turn.pid))
        .map(line => line.slice(0, 100))
        .join(' | ')}`,
  );
  const last = turns.map(beatOf);
  await delay(300);
  assert.deepEqual(turns.map(beatOf), last, 'no descendant writes any more');
}

// Each case mostly waits for its own server, so they share the time.
describe('server death', { concurrency: 4 }, () => {
  for (const backend of Object.keys(BACKENDS)) {
    for (const role of ['delegate', 'review']) {
      test(`a server killed during a ${backend} ${role} turn leaves no process of it (#186)`, { skip }, async t => {
        const server = await startServer(t, backend);
        await server[role]();
        const turns = await server.turns(1);
        assert.ok(isProcessGroupAlive(turns[0].pid), 'the turn runs in its own group');
        await server.kill();
        await assertGone(turns);
      });
    }
  }

  test('a server killed with two parallel turns leaves neither (#186)', { skip }, async t => {
    const server = await startServer(t, 'codex');
    await server.delegate({ scope: ['a'] });
    await server.delegate({ scope: ['b'] });
    const turns = await server.turns(2);
    await server.kill();
    await assertGone(turns);
  });

  test('a stopped and continued server keeps its turn (#186)', { skip }, async t => {
    const server = await startServer(t, 'agy');
    await server.delegate();
    const [turn] = await server.turns(1);
    server.c.proc.kill('SIGSTOP');
    await delay(3000);
    const whileStopped = beatOf(turn);
    server.c.proc.kill('SIGCONT');
    await server.c.request('ping', {});
    assert.ok(isProcessAlive(turn.pid), 'the CLI still runs');
    await until(
      () => beatOf(turn) > whileStopped,
      HANG_LIMIT_MS,
      () => 'the descendant still writes',
    );
  });

  for (const replaced of [false, true]) {
    const name = `a CLI finishes three seconds of cleanup after its server died${replaced ? ', also with a sleep on PATH that does not wait' : ''} (#186)`;
    test(name, { skip }, async t => {
      const env = { HEARTBEAT_CLEANUP_MS: '3000' };
      if (replaced) {
        const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent8-sleep-'));
        t.after(() => fs.rmSync(bin, { recursive: true, force: true }));
        fs.writeFileSync(path.join(bin, 'sleep'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
        env.PATH = `${bin}${path.delimiter}${process.env.PATH}`;
      }
      const server = await startServer(t, 'agy', env);
      await server.delegate();
      const turns = await server.turns(1);
      await server.kill();
      await assertGone(turns);
      assert.ok(fs.existsSync(path.join(server.beats, `cleanup-${turns[0].pid}`)), 'the cleanup reached its end');
    });
  }

  test('known limit: a descendant in its own session outlives the server (#186)', { skip }, async t => {
    const server = await startServer(t, 'agy', { HEARTBEAT_OWN_SESSION: '1' });
    await server.delegate();
    const [turn] = await server.turns(1);
    await server.kill();
    await until(
      () => !isProcessGroupAlive(turn.pid),
      GONE_WITHIN_MS,
      () => 'the group of the turn ends',
    );
    const before = beatOf(turn);
    await until(
      () => beatOf(turn) > before,
      HANG_LIMIT_MS,
      () => 'the descendant outside the group still writes',
    );
  });
});

const ended = async code => {
  const result = await runCommand(process.execPath, ['-e', code]);
  return [result.exitCode, result.signal];
};

test('the exit code and the signal of a guarded CLI are its own (#186)', { skip }, async () => {
  assert.deepEqual(await ended('process.exit(7)'), [7, null]);
  assert.deepEqual(await ended("process.kill(process.pid, 'SIGTERM'); setTimeout(() => {}, 5000)"), [null, 'SIGTERM']);
});

test('a guarded CLI gets its arguments, its directory and every variable, and no extra descriptor (#186)', { skip }, async t => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'coagent8 launch-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  // BASH_ENV and an exported function must neither run nor get lost.
  const startup = path.join(dir, 'startup.sh');
  fs.writeFileSync(startup, `echo ran > '${dir}/startup-ran'\n`);
  const odd = {
    'npm_config_//registry.example/:_authToken': 'fixture',
    'a-b': 'one\ntwo',
    'BASH_FUNC_exec%%': '() {  echo hijacked\n}',
    BASH_ENV: startup,
    ENV: startup,
  };
  const args = ['-x', 'a b', 'c\nd', '$HOME `id` "\'', '', '*'];
  const print = 'console.log(JSON.stringify({ args: process.argv.slice(1), cwd: process.cwd(), env: process.env }))';
  const result = await runCommand(process.execPath, ['-e', print, '--', ...args], { cwd: dir, env: { ...process.env, ...odd } });
  assert.equal(result.status, 'completed', result.stderr);
  const seen = JSON.parse(result.stdout);
  assert.deepEqual(seen.args, args);
  assert.equal(seen.cwd, dir);
  for (const [name, value] of Object.entries(odd)) assert.equal(seen.env[name], value, name);
  assert.equal(fs.existsSync(path.join(dir, 'startup-ran')), false, "the user's startup file did not run");
  const descriptor = await runCommand('/bin/sh', ['-c', '(: <&3) 2>/dev/null && echo open || echo closed']);
  assert.equal(descriptor.stdout.trim(), 'closed');
});

test('an inherited TMOUT neither ends a running CLI nor gets lost (#186)', { skip }, async () => {
  // Four times the timeout: a guard that gives up its wait sends SIGTERM after one second.
  const code = 'setTimeout(() => console.log(process.env.TMOUT), 4000)';
  const result = await runCommand(process.execPath, ['-e', code], { env: { ...process.env, TMOUT: '1' } });
  assert.deepEqual([result.status, result.exitCode, result.signal, result.stdout], ['completed', 0, null, '1\n']);
});

test('a CLI that cannot start is still a typed error that names it (#186)', { skip }, async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent8-launch-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const cli = path.join(dir, 'cli');
  fs.writeFileSync(cli, '#!/no/such/interpreter\n', { mode: 0o755 });
  const noInterpreter = await runCommand(cli, []);
  assert.equal(noInterpreter.error?.code, 'CLI_NOT_FOUND', JSON.stringify(noInterpreter));
  assert.match(noInterpreter.error.message, /could not be started: .*cli/);
  assert.equal(noInterpreter.notLaunched, true);
  fs.writeFileSync(cli, `#!${dir}\n`);
  const denied = await runCommand(cli, []);
  assert.equal(denied.error?.code, 'PROCESS_ERROR', JSON.stringify(denied));
  const noDirectory = await runCommand(process.execPath, [], { cwd: path.join(dir, 'absent') });
  assert.ok(noDirectory.error.message.includes(path.basename(process.execPath)), noDirectory.error.message);
  // The program's own exit code is no failed start.
  for (const code of [1, 126, 127]) {
    const own = await runCommand(process.execPath, ['-e', `console.error("x: not found"); process.exit(${code})`]);
    assert.deepEqual([own.exitCode, own.error], [code, undefined]);
  }
});

test('a locale that is not installed changes neither the stderr nor the diagnosis of a CLI (#186)', { skip }, async () => {
  for (const name of ['LC_ALL', 'LC_CTYPE']) {
    const env = { ...process.env, [name]: 'xx_XX.UTF-8' };
    const code = `console.log(process.env.${name}); console.error('own'); process.exit(127)`;
    const result = await runCommand(process.execPath, ['-e', code], { env });
    assert.equal(result.stderr, 'own\n', name);
    assert.equal(result.stdout, 'xx_XX.UTF-8\n', name);
    assert.equal(result.exitCode, 127);
    assert.equal(result.error, undefined, 'the CLI ran');
  }
});

test('a failed start is recognized in any language (#186)', { skip }, t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent8-launch-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const script = (name, interpreter) => {
    fs.writeFileSync(path.join(dir, name), `#!${interpreter}\n`, { mode: 0o755 });
    return path.join(dir, name);
  };
  const translated = 'coagent8-launch: Zeile 18: Datei oder Verzeichnis nicht gefunden\n';
  assert.equal(guardedStartFailure(script('missing', '/no/such/interpreter'), 127, translated).code, 'CLI_NOT_FOUND');
  assert.equal(guardedStartFailure(script('present', '/bin/sh'), 126, translated).code, 'PROCESS_ERROR');
  assert.equal(guardedStartFailure(path.join(dir, 'absent'), 127, translated).code, 'CLI_NOT_FOUND');
  assert.doesNotMatch(guardedStartFailure(path.join(dir, 'absent'), 127, translated).message, /Zeile/);
  assert.equal(guardedStartFailure(path.join(dir, 'present'), 2, translated), undefined, 'no exit code of a failed exec');
});

test('a failed start is recognized by the exit codes of bash 3.2 and of a current bash (#186)', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent8-launch-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = (name, content, mode) => {
    fs.writeFileSync(path.join(dir, name), content, { mode });
    return path.join(dir, name);
  };
  // Exit codes measured with bash 3.2 (the version of macOS) and with a current one.
  const cases = [
    { what: 'a missing interpreter', program: file('missing', '#!/no/such/interpreter\n', 0o755), codes: [1, 127], error: 'CLI_NOT_FOUND' },
    { what: 'an absent program', program: path.join(dir, 'absent'), codes: [126, 127], error: 'CLI_NOT_FOUND' },
    { what: 'a directory as interpreter', program: file('directory', `#!${dir}\n`, 0o755), codes: [1, 126], error: 'PROCESS_ERROR', skip },
    { what: 'no execute permission', program: file('denied', '#!/bin/sh\n', 0o644), codes: [126, 126], error: 'PROCESS_ERROR', skip },
  ];
  for (const { what, program, codes, error, skip: skipped = false } of cases) {
    await t.test(what, { skip: skipped }, () => {
      for (const code of codes) {
        assert.equal(guardedStartFailure(program, code, 'coagent8-launch: line 18: failed\n')?.code, error, `exit code ${code}`);
        assert.equal(guardedStartFailure(program, code, 'failed\n'), undefined, `the program's own exit code ${code}`);
      }
    });
  }
});

test('the setup check leaves no CLI behind when its process is killed (#186)', { skip }, async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent8-rpc-death-'));
  const file = path.join(dir, 'pid');
  // The CLI stays when its input closes, so only the guard ends it.
  const cli = "require('fs').writeFileSync(process.argv[1], String(process.pid)); setTimeout(() => {}, 60000)";
  const check = `require('tsx/cjs'); require('./src/integrations/rpc.ts').withStdioRpc(process.execPath, ['-e', process.argv[1], process.argv[2]], rpc => rpc.request('probe', {}))`;
  const owner = spawn(process.execPath, ['-e', check, cli, file], { cwd: path.resolve(__dirname, '../..'), stdio: 'ignore' });
  const group = () => (fs.existsSync(file) ? Number(fs.readFileSync(file, 'utf8')) : 0);
  t.after(() => {
    owner.kill('SIGKILL');
    if (group() && isProcessGroupAlive(group())) process.kill(-group(), 'SIGKILL');
    fs.rmSync(dir, { recursive: true, force: true });
  });
  await until(group, HANG_LIMIT_MS, () => 'the CLI starts');
  owner.kill('SIGKILL');
  await until(
    () => !isProcessGroupAlive(group()),
    GONE_WITHIN_MS,
    () => 'the CLI of the killed check ends',
  );
});

test('a CLI that ignores SIGTERM lives until the limit of the guard and is killed then (#186)', { skip }, async t => {
  const limitSeconds = 3;
  const cli = "process.on('SIGTERM', () => console.log('SIGTERM')); setInterval(() => {}, 1000); console.log('ready')";
  const guarded = guardedCommand(process.execPath, ['-e', cli], process.env, limitSeconds);
  const proc = spawn(guarded.command, guarded.args, { stdio: ['ignore', 'pipe', 'ignore', 'pipe', 'pipe'], detached: true });
  t.after(() => {
    if (isProcessGroupAlive(proc.pid)) process.kill(-proc.pid, 'SIGKILL');
  });
  let endedAt;
  proc.once('exit', () => (endedAt = performance.now()));
  let output = '';
  proc.stdout.on('data', chunk => (output += chunk));
  await until(
    () => output.includes('ready'),
    HANG_LIMIT_MS,
    () => 'the CLI starts',
  );
  // What the system does with the pipe of a dead server.
  const closedAt = performance.now();
  proc.stdio[3].destroy();
  await until(
    () => output.includes('SIGTERM'),
    GONE_WITHIN_MS,
    () => 'the CLI gets SIGTERM',
  );
  assert.ok(isProcessGroupAlive(proc.pid), 'the group outlives SIGTERM');
  await until(
    () => endedAt !== undefined && !isProcessGroupAlive(proc.pid),
    limitSeconds * 1000 + GONE_WITHIN_MS,
    () => 'the group is killed after the limit',
  );
  assert.equal(proc.signalCode, 'SIGKILL');
  assert.ok(endedAt - closedAt >= limitSeconds * 1000, `killed after ${endedAt - closedAt} ms, before the limit`);
});

test('a normal end leaves no guard and does not wait for one (#186)', { skip }, async () => {
  const times = [];
  for (let i = 0; i < 9; i++) {
    const started = performance.now();
    const result = await runCommand('/bin/sh', ['-c', 'echo $$']);
    times.push(performance.now() - started);
    assert.equal(result.status, 'completed', result.stderr);
    assert.equal(isProcessGroupAlive(Number(result.stdout)), false, 'the group has no member left');
  }
  // An unreleased guard costs at least 250 ms on every launch.
  assert.ok(times.sort((a, b) => a - b)[4] < 200, `median ${times[4]} ms`);
});

test('without bash an environment the shell would cut starts unguarded, and so does process 1 (#186)', { skip }, async t => {
  assert.equal(guardedCommand('/cli', ['x'], { 'a-b': '1' }).args.at(-2), '/cli');
  const exists = fs.existsSync;
  t.mock.method(fs, 'existsSync', file => file !== '/bin/bash' && exists(file));
  assert.equal(guardedCommand('/cli', [], { PATH: '/bin' }).command, '/bin/sh');
  assert.equal(guardedCommand('/cli', [], { 'a-b': '1' }), undefined);
  assert.equal((await runCommand(process.execPath, ['-e', 'process.exit(3)'])).exitCode, 3, 'and /bin/sh runs a CLI');
  t.mock.property(process, 'pid', 1);
  assert.equal(guardedCommand('/cli', [], { PATH: '/bin' }), undefined);
});
