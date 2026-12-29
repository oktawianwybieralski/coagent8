'use strict';

/** What a turn and a task store for the live panel, through the consult tool with a mocked backend (#243). */
require('../helpers/open-state.cjs');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent8-panel-records-'));
process.env.coagent8_DIR = dataDir;
process.env.coagent8_QUOTA_CACHE = path.join(dataDir, 'quota-cache.json');

const { adapterRegistry } = require('../../src/backends/registry.ts');
const { saveConfig } = require('../../src/config.ts');
const { composeExecutionCancellation } = require('../../src/execution/controller.ts');
const { formatTaskOutcome } = require('../../src/mcp/tools/async-task.ts');
const { handleConsult } = require('../../src/mcp/tools/consult.tool.ts');
const { createPanelReader } = require('../../src/panel/reader.ts');
const { beginServerActivity } = require('../../src/sessions/activity.ts');
const { until } = require('../helpers/wait.cjs');

const MODEL = 'gpt-panel-test';
const USAGE = { source: 'provider', inputTokens: 100, cachedInputTokens: 0, cacheWriteInputTokens: 0, outputTokens: 20 };

const original = adapterRegistry.codex;
let during = async () => {};
let endActivity;

test.before(async () => {
  composeExecutionCancellation();
  endActivity = beginServerActivity();
  await saveConfig({
    defaultBackend: 'codex',
    routing: { strategy: 'fixed', allowedBackends: ['codex'] },
    governance: { models: { allow: [MODEL] } },
    backends: { codex: { defaultModel: MODEL, defaultEffort: 'high' } },
  });
  adapterRegistry.codex = {
    id: 'codex',
    name: 'codex-fixture',
    probe: async () => ({
      installed: true,
      executionSupported: true,
      version: '1.0.0',
      authStatus: 'authenticated',
      config: { defaultModel: MODEL },
      capabilities: { resume: true, streaming: true, reasoningEffort: true },
    }),
    listModels: async () => ({
      source: 'fixture',
      models: [{ id: MODEL, displayName: MODEL, default: true, efforts: ['high'] }],
    }),
    execute: async () => {
      await during();
      return { success: true, response: 'Answer.', model: MODEL, usage: USAGE, duration: 1 };
    },
  };
});

test.after(() => {
  endActivity();
  adapterRegistry.codex = original;
  fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 5 });
});

const snapshotNow = async () => {
  const reader = createPanelReader({ dataDirs: [dataDir] });
  try {
    return await reader.snapshot();
  } finally {
    reader.close();
  }
};

test('a synchronous turn shows its model and effort while it runs, before any answer', async () => {
  let seen;
  during = async () => (seen = await snapshotNow());
  await handleConsult('consult', { task: 'A question' }, dataDir);
  assert.equal(seen.turns.length, 1);
  assert.deepEqual([seen.turns[0].model, seen.turns[0].effort, seen.turns[0].role], [MODEL, 'high', 'consult']);
});

test('a task stores the effort it started with and the usage it ended with', async () => {
  during = async () => {};
  await handleConsult('consult', { task: 'A background question', mode: 'async' }, dataDir);
  let entry;
  await until(
    async () => {
      entry = (await snapshotNow()).roots.flatMap(root => root.tasks)[0];
      return entry?.state === 'completed';
    },
    10_000,
    () => `the end of the task: ${JSON.stringify(entry)}`,
  );
  assert.deepEqual([entry.model, entry.effort], [MODEL, 'high']);
  assert.equal(entry.usage.inputTokens, 100);
  assert.equal(entry.cost, null, 'no price list, so unavailable');
});

test('the stored cost is the number the result text shows, with its source', () => {
  const listPrice = {
    model: MODEL,
    inputUsdPerMTok: 2,
    cachedInputUsdPerMTok: 0.5,
    cacheWriteUsdPerMTok: null,
    cacheWriteLongUsdPerMTok: null,
    tieredFromInputTokens: null,
    outputUsdPerMTok: 10,
    source: 'openrouter 2026-10-19',
  };
  const result = { success: true, response: 'Answer.', model: MODEL, usage: USAGE, duration: 1 };
  const outcome = { result, listPrice, warnings: [], meta: { turn: 1, toolCount: 0, durationMs: 1, historyAvailable: false } };
  const formatted = formatTaskOutcome(outcome);
  assert.deepEqual(formatted.cost, { usd: 0.0004, source: 'openrouter 2026-10-19' });
  assert.deepEqual(formatted.usage, USAGE);
  assert.match(formatted.text, /list price ~0\.0004 USD \(openrouter 2026-10-19\)/);
  assert.equal(formatTaskOutcome({ ...outcome, listPrice: undefined }).cost, undefined);
});
