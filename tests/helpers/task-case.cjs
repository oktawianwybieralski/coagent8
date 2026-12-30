'use strict';

const { execFileSync } = require('node:child_process');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { HANG_LIMIT_MS } = require('./wait.cjs');

/** What a test of asynchronous tasks with the CLI fixtures starts from. */

/**
 * Points the data, the end notes and the fixtures' captures of this process into `dir`. Call it before the
 * Codex adapter is loaded, which reads `CODEX_CONFIG_PATH` then.
 */
function useTaskDirectory(dir) {
  process.env.coagent8_DIR = path.join(dir, 'data');
  process.env.coagent8_END_NOTES_DIR = path.join(dir, 'notes');
  process.env.CODEX_CONFIG_PATH = path.join(dir, 'config.toml');
  process.env.CODEX_FIXTURE_CAPTURE = path.join(dir, 'codex.json');
  process.env.CLAUDE_FIXTURE_CAPTURE = path.join(dir, 'claude.json');
  process.env.coagent8_FIXTURE_CAPTURE = path.join(dir, 'agy.json');
}

/** A repository with one commit and an uncommitted change of `a.ts`. */
function changedRepo(dir) {
  fs.mkdirSync(dir);
  const git = (...args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8', stdio: 'pipe', windowsHide: true }).trim();
  git('init', '-q');
  git('config', 'user.name', 'Fixture');
  git('config', 'user.email', 'fixture@example.invalid');
  fs.writeFileSync(path.join(dir, 'a.ts'), 'export const a = 1;\n');
  git('add', '.');
  git('commit', '-qm', 'base');
  fs.writeFileSync(path.join(dir, 'a.ts'), 'export const a = 2;\n');
  return dir;
}

/** The final record of a task. */
async function finishedTask(handle, waitMs = 60_000) {
  const { readTask } = require('../../src/sessions/tasks.ts');
  const deadline = Date.now() + waitMs;
  for (;;) {
    const task = readTask(handle);
    if (task && task.state !== 'running') return task;
    assert.ok(Date.now() < deadline, `task ${handle} finished in time`);
    await delay(25);
  }
}

/**
 * Waits until the server has read what lets a message join the running turn: the Codex fixture's answer to
 * `turn/start`, the Claude fixture's replay of the prompt. A file of the fixture does not show it, since it can
 * exist before the server reads that event. An event of `shown` in the session's history does: the fixture sends
 * what it records on the same stream, later.
 */
async function turnRead(taskHandle, shown = ['assistant_message']) {
  const { readTask } = require('../../src/sessions/tasks.ts');
  const { handleSession } = require('../../src/mcp/tools/session.tool.ts');
  const deadline = Date.now() + HANG_LIMIT_MS;
  for (;;) {
    const { sessionHandle, workspace } = readTask(taskHandle);
    if (sessionHandle) {
      const history = await handleSession({ action: 'history', session_handle: sessionHandle, limit: 100 }, workspace);
      const types = history.structuredContent.events.map(event => event.type);
      // After the last prompt, so that the reply of an earlier turn does not count.
      if (shown.some(type => types.lastIndexOf(type) > types.lastIndexOf('user_message'))) return;
    }
    assert.ok(Date.now() < deadline, `the server read the turn of ${taskHandle} in time`);
    await delay(25);
  }
}

/** The prompt of the last turn a CLI fixture ran, and the CLI's own session it resumed, if any. */
function lastTurn(backend) {
  const file = { codex: 'CODEX_FIXTURE_CAPTURE', claude: 'CLAUDE_FIXTURE_CAPTURE', agy: 'coagent8_FIXTURE_CAPTURE' }[backend];
  const seen = JSON.parse(fs.readFileSync(process.env[file], 'utf8'));
  const after = (args, flag) => (args.includes(flag) ? args[args.indexOf(flag) + 1] : undefined);
  if (backend === 'codex') return { prompt: seen.prompt, resumed: seen.records.find(r => r.method === 'thread/resume')?.params.threadId };
  if (backend === 'claude') return { prompt: seen.stdin, resumed: after(seen.argv, '--resume') };
  return { prompt: seen.prompt, resumed: after(seen.args, '--conversation') };
}

/** How each fixture is made to end a turn; the Claude one has no scenario for a provider's limit. */
const ENDINGS = {
  codex: {
    completed: {},
    failed: { CODEX_FIXTURE_MODE: 'auth' },
    rate_limited: { CODEX_FIXTURE_MODE: 'rate', CODEX_FIXTURE_RATE_MESSAGE: 'Usage limit reached. Resets in 2h.' },
    cancelled: { CODEX_FIXTURE_MODE: 'interruptible' },
    timed_out: { CODEX_FIXTURE_MODE: 'interruptible' },
  },
  claude: {
    completed: {},
    failed: { CLAUDE_FIXTURE_SCENARIO: 'auth-failed' },
    cancelled: { CLAUDE_FIXTURE_SCENARIO: 'interruptible' },
    timed_out: { CLAUDE_FIXTURE_SCENARIO: 'interruptible' },
  },
  agy: {
    completed: {},
    failed: { AGY_FIXTURE_MODE: 'exit-failed' },
    rate_limited: { AGY_FIXTURE_MODE: 'rate-before-init' },
    cancelled: { AGY_FIXTURE_MODE: 'hang' },
    timed_out: { AGY_FIXTURE_MODE: 'hang' },
  },
};

/** The models the fixtures run by default: asked for, so that a test acts just before a turn starts. */
const ASK_FIRST = { governance: { models: { allow: [], deny: [], ask: ['gpt-6.1-sol', 'claude-sonnet-4-6', 'gemini-3.8-flash-high'] } } };

/**
 * A call whose turn runs out of time, however long its preparation takes: at the approval its clock jumps
 * to 3 seconds before the end. The configuration needs {@link ASK_FIRST}.
 */
function callOutOfTime() {
  const { DEFAULT_TEARDOWN_GRACE_MS } = require('../../src/contracts/execution.ts');
  const timeoutMs = 600_000;
  const end = performance.now() + timeoutMs - DEFAULT_TEARDOWN_GRACE_MS;
  let ahead = 0;
  const askConsent = async () => {
    ahead = end - 3000 - performance.now();
    return { approved: true, remember: false };
  };
  return { args: { timeout_ms: timeoutMs }, options: { askConsent, clock: () => performance.now() + ahead } };
}

/** Runs `run` with these variables set, and removes them afterwards. */
async function withEnvironment(variables, run) {
  Object.assign(process.env, variables);
  try {
    return await run();
  } finally {
    for (const name of Object.keys(variables)) delete process.env[name];
  }
}

module.exports = { ASK_FIRST, ENDINGS, callOutOfTime, changedRepo, finishedTask, lastTurn, turnRead, useTaskDirectory, withEnvironment };
