'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent8-doctor-tool-'));
process.env.coagent8_DIR = tempDir;
process.env.coagent8_CONFIG = path.join(tempDir, 'config.json');
process.env.coagent8_QUOTA_CACHE = path.join(tempDir, 'quota-cache.json');

const { handleDoctor } = require('../../../src/mcp/tools/doctor.tool.ts');
const { configuredEffortsOf, formatConfiguredEfforts, DOCTOR_SUMMARY_MAX_BYTES } = require('../../../src/diagnostics/doctor.ts');
const { saveConfig } = require('../../../src/config.ts');
const { adapterRegistry } = require('../../../src/backends/registry.ts');

const original = { ...adapterRegistry };
test.afterEach(() => Object.assign(adapterRegistry, original));
test.after(() => fs.rmSync(tempDir, { recursive: true, force: true }));

/** Stubs every backend: codex installed with `listModels`, the others not installed. */
function stubBackends(listModels) {
  for (const id of ['codex', 'claude', 'agy']) {
    adapterRegistry[id] = {
      ...original[id],
      observeModel: undefined,
      inspectQuota: async () => undefined,
      listModels: id === 'codex' ? listModels : undefined,
      probe: async () => ({
        id,
        installed: id === 'codex' && Boolean(listModels),
        version: `${id} 1.0.${Date.now()}`,
        executionSupported: true,
      }),
    };
  }
}

test('doctor reports the configured default efforts in the summary and in the full report (#294)', async () => {
  stubBackends(undefined);
  await saveConfig({ backends: { codex: { defaultEffort: 'high' }, agy: { defaultEffort: 'low' } } });
  const expected = { codex: { effort: 'high', used: true }, agy: { effort: 'low', used: false } };
  const line =
    'Configured default effort (used when a call names no reasoning_effort and the model accepts it): codex high, agy low (not used: agy models carry the effort in their name)';
  assert.equal(formatConfiguredEfforts(expected), line);
  assert.deepEqual(configuredEffortsOf({ backends: { codex: { defaultEffort: 'high' } } }, ['claude']), {}, 'only diagnosed backends');

  assert.ok((await handleDoctor({})).content[0].text.split('\n').includes(line));
  const full = await handleDoctor({ detail: 'full' });
  assert.deepEqual(full.structuredContent.configuredEfforts, expected);
  assert.deepEqual(JSON.parse(full.content[0].text).configuredEfforts, expected, 'the JSON text carries it too');
  assert.deepEqual((await handleDoctor({ detail: 'full', backend: 'codex' })).structuredContent.configuredEfforts, {
    codex: expected.codex,
  });
  const health = await handleDoctor({ scope: 'health', detail: 'full', backend: 'codex' });
  assert.deepEqual(health.structuredContent.configuredEfforts, { codex: expected.codex }, 'the health report too');

  await saveConfig({ backends: { codex: {}, agy: {} } });
  assert.ok(!(await handleDoctor({})).content[0].text.includes('Configured default effort'), 'no line without a configured effort');
  assert.deepEqual((await handleDoctor({ detail: 'full' })).structuredContent.configuredEfforts, {});
});

test('doctor takes the configured effort from the snapshot that supplies its models, not a later file (#294)', async () => {
  await saveConfig({ backends: { codex: { defaultModel: 'gpt-6-old', defaultEffort: 'high' } } });
  // The file changes while the report reads the catalog, after its configuration snapshot.
  stubBackends(async () => {
    await saveConfig({ backends: { codex: { defaultModel: 'gpt-6-new', defaultEffort: 'low' } } });
    return { source: 'fixture', models: [{ id: 'gpt-6-old', efforts: ['low', 'high'] }] };
  });
  try {
    const full = (await handleDoctor({ detail: 'full', backend: 'codex' })).structuredContent;
    assert.equal(full.backends.codex.defaultModel.model, 'gpt-6-old');
    assert.deepEqual(full.configuredEfforts, { codex: { effort: 'high', used: true } }, 'the effort of the same snapshot');
  } finally {
    await saveConfig({ backends: { codex: {} } });
  }
});

test('a large model catalog does not push the configured effort line out of the summary (#294)', async () => {
  const models = Array.from({ length: 400 }, (_, index) => ({ id: `gpt-6-long-model-name-${index}`, efforts: ['low', 'high'] }));
  stubBackends(async () => ({ source: 'fixture', models }));
  await saveConfig({ backends: { codex: { defaultEffort: 'high' } } });
  try {
    const summary = (await handleDoctor({ backend: 'codex' })).content[0].text;
    assert.ok(Buffer.byteLength(summary) <= DOCTOR_SUMMARY_MAX_BYTES);
    assert.ok(!summary.includes('[truncated]'), 'rows were dropped to fit, not the text cut');
    assert.match(summary, /\nConfigured default effort \(.*\): codex high(\n|$)/);
  } finally {
    await saveConfig({ backends: { codex: {} } });
  }
});
