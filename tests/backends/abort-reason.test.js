'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent8-abort-reason-'));
process.env.coagent8_DIR = tempDir;
process.env.coagent8_QUOTA_CACHE = path.join(tempDir, 'quota-cache.json');
process.env.GEMINI_CLI_HOME = path.join(tempDir, 'original-home');
process.env.AGY_PATH = path.resolve(__dirname, '../fixtures/agy-cli/agy.cjs');
process.env.CLAUDE_PATH = path.resolve(__dirname, '../fixtures/claude-cli/claude.cjs');
process.env.CODEX_PATH = path.resolve(__dirname, '../fixtures/codex-cli/codex.cjs');
process.env.CODEX_CONFIG_PATH = path.join(tempDir, 'config.toml');

const { agyAdapter } = require('../../src/backends/agy/adapter.ts');
const { claudeAdapter } = require('../../src/backends/claude/adapter.ts');
const { codexAdapter } = require('../../src/backends/codex/adapter.ts');
const { inspectQuotas } = require('../../src/backends/availability.ts');
const { activeProcesses } = require('../../src/execution/process.ts');
const { ToolError } = require('../../src/contracts/index.ts');

test.after(() => fs.rmSync(tempDir, { recursive: true, force: true }));

/** The two ways a turn's signal is aborted: by an ended execution budget and by the caller. */
const STOPS = [
  {
    name: 'an ended time limit',
    reason: () => new ToolError('TIMEOUT', 'Execution deadline exceeded.'),
    status: 'timed_out',
    code: 'TIMEOUT',
  },
  { name: 'a cancellation', reason: () => undefined, status: 'cancelled', code: 'ABORTED' },
];

function abortedWith(stop) {
  const controller = new AbortController();
  controller.abort(stop.reason());
  return controller.signal;
}

/** Runs `call` while the fixture hangs in `mode`, and aborts it once its CLI runs. */
async function stopWhileRunning(variable, mode, stop, call) {
  process.env[variable] = mode;
  try {
    const controller = new AbortController();
    const pending = call(controller.signal);
    const settled = pending.then(
      value => ({ value }),
      error => ({ error }),
    );
    const started = Date.now();
    while (activeProcesses.size === 0 && Date.now() - started < 10000) await delay(10);
    assert.ok(activeProcesses.size > 0, 'the CLI is running');
    controller.abort(stop.reason());
    const outcome = await settled;
    assert.equal(activeProcesses.size, 0, 'the CLI is stopped');
    return outcome;
  } finally {
    delete process.env[variable];
  }
}

const installed = { installed: true, executionSupported: true, version: '99.0.0' };

for (const stop of STOPS) {
  for (const [adapter, model] of [
    [agyAdapter, 'gemini-3.8-flash-high'],
    [claudeAdapter, 'claude-sonnet-4-6'],
    [codexAdapter, 'gpt-6.1-sol'],
  ]) {
    test(`${adapter.id}: a turn stopped by ${stop.name} before its launch is ${stop.status}`, async () => {
      const result = await adapter.execute('prompt', { model, cwd: tempDir, abortSignal: abortedWith(stop) });
      assert.equal(result.status, stop.status);
      assert.equal(result.error.code, stop.code);
    });
  }

  test(
    `agy: a turn stopped by ${stop.name} during the profile check is ${stop.status}`,
    { skip: process.platform !== 'win32' && 'agy has its own profile, and checks it, only on Windows' },
    async () => {
      const { value, error } = await stopWhileRunning('AGY_FIXTURE_MODE', 'hang-mcp', stop, abortSignal =>
        agyAdapter.execute('prompt', { model: 'gemini-3.8-flash-high', cwd: tempDir, abortSignal }),
      );
      assert.ifError(error);
      assert.equal(value.status, stop.status);
      assert.equal(value.error.code, stop.code);
    },
  );

  test(`reads made for a turn take their code from ${stop.name} before their launch`, async () => {
    const context = { abortSignal: abortedWith(stop) };
    const reads = {
      'agy quota': () => agyAdapter.inspectQuota(installed, context),
      'agy models': () => agyAdapter.listModels(installed, context),
      'agy inherited tools': () => agyAdapter.inheritedTools(context),
      'claude probe': () => claudeAdapter.probe(context),
      'claude quota': () => claudeAdapter.inspectQuota(installed, context),
      'claude models': () => claudeAdapter.listModels(installed, context),
      'claude observed model': () => claudeAdapter.observeModel(undefined, installed, context),
      'codex probe': () => codexAdapter.probe(context),
      'codex quota': () => codexAdapter.inspectQuota(installed, context),
      'codex models': () => codexAdapter.listModels(installed, context),
      'quota report': () => inspectQuotas(true, null, { context }),
    };
    for (const [label, read] of Object.entries(reads)) {
      await assert.rejects(read, { name: 'ToolError', code: stop.code }, label);
    }
  });

  for (const [label, variable, mode, read] of [
    ['agy models', 'AGY_FIXTURE_MODE', 'hang-models', context => agyAdapter.listModels(installed, context)],
    ['claude models', 'CLAUDE_FIXTURE_MODE', 'hang-catalog', context => claudeAdapter.listModels(installed, context)],
    ['codex models', 'CODEX_FIXTURE_MODE', 'hang-models', context => codexAdapter.listModels(installed, context)],
    ['codex quota', 'CODEX_FIXTURE_MODE', 'hang-limits', context => codexAdapter.inspectQuota(installed, context)],
  ]) {
    test(`${label}: a running read takes its code from ${stop.name}`, async () => {
      const { error } = await stopWhileRunning(variable, mode, stop, abortSignal => read({ abortSignal }));
      assert.equal(error?.code, stop.code);
    });
  }
}
