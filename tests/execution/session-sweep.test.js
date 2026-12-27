'use strict';

require('../helpers/open-state.cjs');
/** Removing expired sessions before a turn is housekeeping: its failure is a warning, not the end of the turn. */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent8-session-sweep-'));
process.env.coagent8_DIR = path.join(tempDir, 'data');
delete process.env.coagent8_SESSIONS_DIR;

const { adapterRegistry } = require('../../src/backends/registry.ts');
const { saveConfig } = require('../../src/config.ts');
const { createExecutionBudget } = require('../../src/execution/runtime/budget.ts');
const { runTask } = require('../../src/execution/task.ts');
const { interceptLists, storedHandles } = require('../helpers/records.cjs');

test.after(() => fs.rmSync(tempDir, { recursive: true, force: true, maxRetries: 5 }));

/**
 * Runs a consult whose sweep cannot list the sessions.
 * @param duringSweep - Runs right before that failure.
 */
async function consultWithFailingSweep(t, { duringSweep = () => {}, signal, ...options } = {}) {
  let turns = 0;
  t.mock.property(adapterRegistry, 'agy', {
    id: 'agy',
    name: 'fixture',
    probe: async () => ({ installed: true, version: 'fixture', config: { defaultModel: 'fixture-model' } }),
    execute: async () => {
      turns++;
      return { status: 'completed', isError: false, output: 'the answer', model: 'fixture-model', truncated: false };
    },
  });
  await saveConfig({ defaultBackend: 'agy', routing: { strategy: 'fixed', allowedBackends: ['agy'] } });
  const written = [];
  const stderr = t.mock.method(process.stderr, 'write', chunk => (written.push(String(chunk)), true));
  const endInterception = interceptLists('sessions', () => {
    duringSweep();
    throw new Error(`simulated EIO in ${path.join(os.homedir(), 'private')}`);
  });
  try {
    const outcome = await runTask('consult', {
      prompt: 'p',
      publicInput: 'p',
      args: { backend: 'agy' },
      cwd: tempDir,
      abortSignal: signal,
      options,
    }).then(
      result => ({ result }),
      error => ({ error }),
    );
    return { ...outcome, turns, warnings: written.filter(text => text.includes('simulated EIO')) };
  } finally {
    endInterception();
    stderr.mock.restore();
  }
}

test('a turn runs when the removal of expired sessions fails, and a redacted warning names the failure', async t => {
  const { result, error, turns, warnings } = await consultWithFailingSweep(t);
  assert.equal(error, undefined);
  assert.equal(result.isError, false);
  assert.equal(result.result.output, 'the answer');
  assert.equal(turns, 1);
  assert.equal(warnings.length, 1, warnings.join(''));
  assert.match(warnings[0], /^CoAgent8: the removal of old sessions did not finish: simulated EIO in ~/);
  assert.ok(!warnings[0].includes(os.homedir()), warnings[0]);
});

test('a turn cancelled during a failing sweep ends as cancelled and starts no session', async t => {
  const before = storedHandles('sessions');
  const controller = new AbortController();
  const { error, turns } = await consultWithFailingSweep(t, { duringSweep: () => controller.abort(), signal: controller.signal });
  assert.equal(error?.code, 'ABORTED', String(error));
  assert.equal(turns, 0);
  assert.deepEqual(storedHandles('sessions'), before);
});

test('a budget that expires during a failing sweep ends the turn with its own error', async t => {
  const before = storedHandles('sessions');
  let now = 0;
  const budget = createExecutionBudget({ totalBudgetMs: 600_000, clock: () => now });
  t.after(() => budget.dispose());
  const { error, turns } = await consultWithFailingSweep(t, { duringSweep: () => (now = 700_000), budget });
  assert.equal(error?.code, 'TIMEOUT', String(error));
  assert.equal(turns, 0);
  assert.deepEqual(storedHandles('sessions'), before);
});
