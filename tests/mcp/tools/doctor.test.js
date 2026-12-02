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

const { handleDoctor, readConfiguredEfforts, formatConfiguredEfforts } = require('../../../src/mcp/tools/doctor.tool.ts');
const { saveConfig } = require('../../../src/config.ts');
const { adapterRegistry } = require('../../../src/backends/registry.ts');

test.after(() => fs.rmSync(tempDir, { recursive: true, force: true }));

test('doctor reports the configured default efforts in the summary and in the full report, from one read (#294)', async () => {
  const original = { ...adapterRegistry };
  try {
    for (const id of ['codex', 'claude', 'agy']) {
      adapterRegistry[id] = {
        ...original[id],
        listModels: undefined,
        observeModel: undefined,
        inspectQuota: async () => undefined,
        probe: async () => ({ id, installed: false }),
      };
    }
    await saveConfig({ backends: { codex: { defaultEffort: 'high' }, agy: { defaultEffort: 'low' } } });
    const expected = { codex: { effort: 'high', used: true }, agy: { effort: 'low', used: false } };
    assert.deepEqual(readConfiguredEfforts(), expected);
    assert.deepEqual(readConfiguredEfforts('codex'), { codex: expected.codex });

    const line =
      'Configured default effort (used when a call names no reasoning_effort and the model accepts it): codex high, agy low (not used: agy models carry the effort in their name)';
    assert.equal(formatConfiguredEfforts(expected), line);
    const summary = (await handleDoctor({})).content[0].text;
    assert.equal(summary.split('\n').at(-1), line);

    const full = await handleDoctor({ detail: 'full' });
    assert.deepEqual(full.structuredContent.configuredEfforts, expected);
    assert.deepEqual(JSON.parse(full.content[0].text).configuredEfforts, expected, 'the JSON text carries it too');
    const codexOnly = await handleDoctor({ detail: 'full', backend: 'codex' });
    assert.deepEqual(codexOnly.structuredContent.configuredEfforts, { codex: expected.codex });

    await saveConfig({ backends: { codex: {}, agy: {} } });
    assert.ok(!(await handleDoctor({})).content[0].text.includes('Configured default effort'), 'no line without a configured effort');
    assert.deepEqual((await handleDoctor({ detail: 'full' })).structuredContent.configuredEfforts, {});
  } finally {
    Object.assign(adapterRegistry, original);
  }
});
