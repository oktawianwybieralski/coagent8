'use strict';

/**
 * Records what published versions leave in the folders of their state, for the tests of the migration
 * (#383): `node tests/fixtures/migration/record.cjs` writes `<version>.json` beside this file for each one.
 *
 * Run by hand only: it needs the npm registry. The packages are installed without their scripts into a
 * temporary folder, which also holds the data, and is removed at the end. The backend CLIs are fixtures.
 */
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
require('tsx/cjs');
const prettier = require('prettier');
const { createTestEnvironment } = require('../../helpers/environment.cjs');
const { connect } = require('../../helpers/stdio.cjs');
const { until } = require('../../helpers/wait.cjs');
const { packDataSet } = require('../../helpers/migration-data.cjs');

const VERSIONS = ['0.8.3', '0.8.4'];
const FOLDERS = ['sessions', 'delegations', 'delegations/roots', 'history'];
const WAIT_MS = 60_000;

function install(version, directory, env) {
  const npm = path.join(path.dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js');
  fs.mkdirSync(directory);
  fs.writeFileSync(path.join(directory, 'package.json'), '{"private":true}');
  const args = ['install', '--ignore-scripts', '--no-audit', '--no-fund', '--save-exact', `coagent8@${version}`];
  execFileSync(process.execPath, [npm, ...args], { cwd: directory, env, windowsHide: true, stdio: ['ignore', 'ignore', 'inherit'] });
  const installed = path.join(directory, 'node_modules', 'coagent8');
  const { version: found } = JSON.parse(fs.readFileSync(path.join(installed, 'package.json'), 'utf8'));
  if (found !== version) throw new Error(`Installed ${found} in place of ${version}.`);
  return path.join(installed, 'dist', 'index.cjs');
}

function createWorkspace(directory, env) {
  fs.mkdirSync(directory);
  const git = (...args) => execFileSync('git', args, { cwd: directory, env, windowsHide: true });
  git('init', '-q');
  git('config', 'user.name', 'Fixture');
  git('config', 'user.email', 'fixture@example.invalid');
  fs.writeFileSync(path.join(directory, 'a.ts'), 'export const a = 1;\n');
  git('add', '.');
  git('commit', '-qm', 'base');
  fs.writeFileSync(path.join(directory, 'a.ts'), 'export const a = 2;\n');
}

/** A published server with its tools as functions; a refused call throws. */
function connectServer(bundle, { env, workspace }) {
  const connection = connect(process.execPath, [bundle, 'mcp'], { env, cwd: workspace, timeoutMs: WAIT_MS });
  return {
    async initialize() {
      await connection.request('initialize', {
        protocolVersion: '2025-11-25',
        capabilities: {},
        clientInfo: { name: 'recorder', version: '1' },
      });
      connection.proc.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
    },
    /** Gives the text of the answer; `mayFail` accepts one that reports an error. */
    async call(name, args, { mayFail = false } = {}) {
      const message = await connection.request('tools/call', { name, arguments: { workspace_path: workspace, ...args } });
      const text = (message.result?.content ?? []).map(part => part.text).join('\n');
      if (message.error || (message.result.isError && !mayFail)) throw new Error(`${name} failed: ${JSON.stringify(message)}`);
      return text;
    },
    async end() {
      connection.proc.stdin.end();
      await connection.waitForExit(WAIT_MS);
    },
    /** Ends it with everything it started, as a crash would; also one that has ended. */
    kill: () => connection.cleanup(),
  };
}

const handleIn = (text, prefix) => {
  const handle = new RegExp(`${prefix}_[a-f0-9]{24,32}`).exec(text)?.[0];
  if (!handle) throw new Error(`No ${prefix} handle in: ${text}`);
  return handle;
};

/**
 * Runs the calls whose records the tests need.
 * @param start - Starts the published server with these variables added to its environment.
 */
async function recordCalls(start, { env, root }) {
  const data = env.coagent8_DIR;
  const script = path.join(root, 'turns.json');
  const ready = path.join(root, 'ready.json');
  Object.assign(env, { CODEX_FIXTURE_TURN_SCRIPT: script, CLAUDE_FIXTURE_READY: ready });
  const nextTurn = turn => fs.writeFileSync(script, JSON.stringify([turn]));
  const file = (folder, name) => path.join(data, folder, name);
  const read = name => (fs.existsSync(name) ? fs.readFileSync(name, 'utf8') : '');
  const modified = name => fs.statSync(name, { throwIfNoEntry: false })?.mtimeMs ?? 0;
  const ended = task =>
    until(
      () => {
        const text = read(file('delegations', `${task}.json`));
        return text && JSON.parse(text).state !== 'running';
      },
      WAIT_MS,
      () => `the end of ${task}`,
    );
  const isStreamStored = session => read(file('history', `${session}.jsonl`)).includes('"tool_finished"');

  let server = await start();

  // Two turns of one session, each with a tool call and usage.
  nextTurn({ reply: 'The first answer.' });
  const consulted = handleIn(await server.call('consult', { proposal: 'First question', backend: 'codex' }), 'syn_sess');
  nextTurn({ reply: 'The second answer.' });
  await server.call('consult', { proposal: 'Second question', backend: 'codex', session_handle: consulted });

  nextTurn({ reply: 'REVIEW: 1\nCOVERAGE: COMPLETE\nVERDICT: READY\nCHECKS: not run by the reviewer\nEND_REVIEW' });
  await server.call('review', { backend: 'codex', instructions: 'Look at a.ts.' }, { mayFail: true });

  // A finished task with its root and request id, and the task that a message to it starts.
  nextTurn({ reply: 'RESULT\nChanged: b.ts\nCheck: none\nUndone: nothing', writes: { 'b.ts': 'export const b = 1;\n' } });
  const task = handleIn(
    await server.call('delegate', { task: 'Add b.ts', backend: 'codex', mode: 'async', scope: ['b.ts'], request_id: 'request-1' }),
    'task',
  );
  await ended(task);
  nextTurn({ reply: 'RESULT\nChanged: b.ts\nCheck: none\nUndone: nothing', writes: { 'b.ts': 'export const b = 2;\n' } });
  const sent = await server.call('session', { action: 'send', task_handle: task, message: 'Make b two.', request_id: 'message-1' });
  const continued = [...sent.matchAll(/task_[a-f0-9]{32}/g)].map(([handle]) => handle).find(handle => handle !== task);
  if (!continued) throw new Error(`No continuing task in: ${sent}`);
  await ended(continued);

  nextTurn({ mode: 'auth', reply: 'Not signed in.' });
  await ended(handleIn(await server.call('delegate', { task: 'A task that fails', backend: 'codex', mode: 'async' }), 'task'));

  nextTurn({ mode: 'hang', reply: 'Working.' });
  const hanging = await server.call('delegate', { task: 'A task that is cancelled', backend: 'codex', mode: 'async' });
  await until(
    () => isStreamStored(handleIn(hanging, 'syn_sess')),
    WAIT_MS,
    () => 'the running task',
  );
  await server.call('cancel', { task_handle: handleIn(hanging, 'task') }, { mayFail: true });
  await ended(handleIn(hanging, 'task'));
  await server.end();

  // A turn cancelled after some of its model calls: 0.8.4 marks its usage as incomplete.
  server = await start({ CLAUDE_FIXTURE_SCENARIO: 'usage-interruptible' });
  const interrupted = await server.call('consult', { proposal: 'A cancelled question', backend: 'claude', mode: 'async' });
  await until(
    () => fs.existsSync(ready),
    WAIT_MS,
    () => 'the turn to cancel',
  );
  await server.call('cancel', { task_handle: handleIn(interrupted, 'task') }, { mayFail: true });
  await ended(handleIn(interrupted, 'task'));

  // A server that dies in the second turn of a session leaves a log ahead of its snapshot.
  nextTurn({ reply: 'The answer before the crash.' });
  const killed = handleIn(await server.call('consult', { proposal: 'Before the crash', backend: 'codex' }), 'syn_sess');
  nextTurn({ mode: 'hang', reply: 'The answer that the crash cut.' });
  const lost = server.call('consult', { proposal: 'During the crash', backend: 'codex', session_handle: killed }).catch(() => {});
  await until(
    () =>
      read(file('history', `${killed}.jsonl`)).includes('The answer that the crash cut.') &&
      modified(file('history', `${killed}.jsonl`)) > modified(file('history', `${killed}.json`)),
    WAIT_MS,
    () => 'the log ahead of its snapshot',
  );
  // Longer than the interval of the writer, so that no write is cut.
  await delay(1000);
  await server.kill();
  await lost;
}

/** Fails when the text could tell whose computer it was recorded on. */
function assertNeutral(text, root) {
  const { username, homedir } = os.userInfo();
  const known = [username, homedir, os.hostname(), path.basename(root), os.tmpdir(), process.execPath];
  const lower = text.toLowerCase();
  for (const word of known) {
    for (const form of [word, word.replaceAll('\\', '\\\\'), word.replaceAll('\\', '/')]) {
      if (lower.includes(form.toLowerCase())) throw new Error('The recorded data names this computer or its user.');
    }
  }
}

async function record(version) {
  // What the shell of an agent sets, such as the id of its session, would be stored with the records.
  const base = Object.fromEntries(
    Object.entries(process.env).filter(([name]) => !/^(claude|codex|gemini|agy|anthropic|openai)/i.test(name)),
  );
  const { env, root } = createTestEnvironment(base);
  const workspace = path.join(root, 'workspace');
  env.coagent8_END_NOTES_DIR = path.join(root, 'notes');
  const servers = [];
  try {
    const bundle = install(version, path.join(root, 'package'), base);
    createWorkspace(workspace, env);
    const start = async (variables = {}) => {
      const server = connectServer(bundle, { env: { ...env, ...variables }, workspace });
      servers.push(server);
      await server.initialize();
      return server;
    };
    await recordCalls(start, { env, root });
    const text = await prettier.format(JSON.stringify(packDataSet(env.coagent8_DIR, FOLDERS, root)), {
      ...(await prettier.resolveConfig(__filename)),
      parser: 'json',
    });
    assertNeutral(text, root);
    fs.writeFileSync(path.join(__dirname, `${version}.json`), text);
  } finally {
    for (const server of servers) await server.kill();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
}

(async () => {
  for (const version of VERSIONS) {
    await record(version);
    console.log(`Recorded ${version}.`);
  }
  process.exit(0);
})().catch(err => {
  console.error(err);
  process.exit(1);
});
