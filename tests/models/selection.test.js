const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent8-model-selection-'));
process.env.coagent8_DIR = tempDir;

const { adapterRegistry } = require('../../src/backends/registry.ts');
const { readModelCatalog } = require('../../src/backends/probe-cache.ts');
const { selectModel } = require('../../src/execution/selection.ts');
const { saveConfig, loadConfig } = require('../../src/config.ts');
const { executeTask } = require('../../src/execution/controller.ts');
const { runDoctor, formatDoctorSummary } = require('../../src/diagnostics/doctor.ts');
const { readResult } = require('../helpers/result.cjs');

const storeFile = path.join(tempDir, 'models.json');
const original = { ...adapterRegistry };
const AGY_CATALOG = {
  source: 'agy models',
  models: [
    { id: 'gemini-3.8-flash', efforts: ['high', 'medium', 'low'], effortRequired: true },
    { id: 'gemini-3.1-pro', efforts: ['high', 'low'], effortRequired: true },
  ],
};
const CODEX_CATALOG = {
  source: 'codex app-server model/list',
  models: [
    { id: 'gpt-5.6-luna', efforts: ['low'] },
    { id: 'gpt-6.1-sol', efforts: ['low'], isDefault: true },
  ],
};

test.afterEach(() => {
  Object.assign(adapterRegistry, original);
});
test.after(() => fs.rmSync(tempDir, { recursive: true, force: true }));

function stub(id, fields = {}) {
  return {
    id,
    name: 'fixture',
    probe: async () => ({ installed: true, version: 'fixture', executionSupported: true, capabilities: { readOnlyVerified: true } }),
    execute: async () => {
      throw new Error('not executed');
    },
    ...fields,
  };
}
const resetConfig = () =>
  saveConfig({
    defaultBackend: null,
    routing: { strategy: 'fixed', allowedBackends: ['codex', 'claude', 'agy'] },
    backends: { codex: {}, claude: {}, agy: {} },
  });

test('a catalog read from the CLI is kept in models.json for later processes, keyed by installation and age', async () => {
  fs.rmSync(storeFile, { force: true });
  let reads = 0;
  const list = async () => {
    reads++;
    return AGY_CATALOG;
  };
  adapterRegistry.agy = stub('agy', { listModels: list });
  process.env.GEMINI_API_KEY = 'secret-credential-value';
  try {
    assert.deepEqual(await readModelCatalog('agy'), AGY_CATALOG);
    assert.equal(reads, 1);
    const stored = fs.readFileSync(storeFile, 'utf8');
    assert.ok(!stored.includes('secret-credential-value'), 'the store holds a hash of the environment, never its values');
    // A later server process: nothing in memory, the store answers without the CLI.
    adapterRegistry.agy = stub('agy', {
      listModels: async () => {
        reads++;
        return AGY_CATALOG;
      },
    });
    assert.deepEqual(await readModelCatalog('agy'), AGY_CATALOG);
    assert.equal(reads, 1, 'no second CLI read');
    // Another installation (a changed credential variable) reads the CLI again.
    process.env.GEMINI_API_KEY = 'another-credential';
    adapterRegistry.agy = stub('agy', {
      listModels: async () => {
        reads++;
        return AGY_CATALOG;
      },
    });
    await readModelCatalog('agy');
    assert.equal(reads, 2);
    // A catalog older than a day is read again.
    const old = JSON.parse(fs.readFileSync(storeFile, 'utf8'));
    old.backends.agy.catalog.observedAt = Date.now() - 25 * 60 * 60 * 1000;
    fs.writeFileSync(storeFile, JSON.stringify(old));
    adapterRegistry.agy = stub('agy', {
      listModels: async () => {
        reads++;
        return AGY_CATALOG;
      },
    });
    await readModelCatalog('agy');
    assert.equal(reads, 3);
    // An unreadable store is a miss and is rewritten.
    fs.writeFileSync(storeFile, '{not json');
    adapterRegistry.agy = stub('agy', {
      listModels: async () => {
        reads++;
        return AGY_CATALOG;
      },
    });
    await readModelCatalog('agy');
    assert.equal(reads, 4);
    assert.equal(JSON.parse(fs.readFileSync(storeFile, 'utf8')).schemaVersion, 3);
  } finally {
    delete process.env.GEMINI_API_KEY;
  }
});

test('the model comes from the call, the session, config.json, the CLI configuration, its catalog or what it reports; never from the bridge', async () => {
  await resetConfig();
  const probe = { installed: true, version: 'fixture' };
  adapterRegistry.codex = stub('codex', { listModels: async () => CODEX_CATALOG });
  adapterRegistry.agy = stub('agy', { listModels: async () => AGY_CATALOG });
  adapterRegistry.claude = stub('claude', {
    observeModel: async requested => ({ '': 'claude-observed-default', sonnet: 'claude-observed-sonnet' })[requested ?? ''],
  });
  assert.deepEqual(await selectModel('codex', probe, { model: 'gpt-5.6-luna', session: 'gpt-6.1-sol' }), {
    model: 'gpt-5.6-luna',
    source: 'request',
  });
  assert.deepEqual(await selectModel('codex', probe, { session: 'gpt-5.6-luna' }), { model: 'gpt-5.6-luna', source: 'session' });
  assert.deepEqual(await selectModel('codex', { ...probe, config: { defaultModel: 'gpt-from-config-toml' } }), {
    model: 'gpt-from-config-toml',
    source: 'cli-config',
  });
  assert.deepEqual(await selectModel('codex', probe), { model: 'gpt-6.1-sol', source: 'catalog' }, "the catalog's declared default");
  assert.deepEqual(
    await selectModel('agy', probe),
    { model: 'gemini-3.8-flash-high', source: 'first-listed' },
    'the first model agy lists, with its effort',
  );
  assert.deepEqual(await selectModel('claude', probe), { model: 'claude-observed-default', source: 'observed' });
  assert.deepEqual(
    await selectModel('claude', probe, { model: 'sonnet' }),
    { model: 'claude-observed-sonnet', source: 'request' },
    'an alias becomes the model the CLI reports',
  );
  await assert.rejects(
    selectModel('claude', probe, { model: 'unreported' }),
    { code: 'MODEL_UNAVAILABLE' },
    'an unresolved name is refused, not governed by its spelling',
  );
  await saveConfig({ backends: { agy: { defaultModel: 'gemini-3.1-pro-low' } } });
  assert.deepEqual(await selectModel('agy', probe), { model: 'gemini-3.1-pro-low', source: 'config' });
  adapterRegistry.agy = stub('agy');
  await saveConfig({ backends: { agy: {} } });
  await assert.rejects(selectModel('agy', probe), { code: 'MODEL_UNAVAILABLE' }, 'no source, no model');
});

test('the first doctor records a default the CLI does not state itself in config.json and says so', async () => {
  await resetConfig();
  fs.rmSync(storeFile, { force: true });
  adapterRegistry.codex = stub('codex', { listModels: async () => CODEX_CATALOG });
  adapterRegistry.agy = stub('agy', { listModels: async () => AGY_CATALOG });
  adapterRegistry.claude = stub('claude', { observeModel: async requested => requested ?? 'claude-observed-default' });
  const first = await runDoctor({ quota: false });
  assert.deepEqual(first.defaultModels.agy, { model: 'gemini-3.8-flash-high', source: 'first-listed', recorded: true });
  assert.deepEqual(first.defaultModels.claude, { model: 'claude-observed-default', source: 'observed', recorded: true, asks: true });
  assert.deepEqual(first.defaultModels.codex, { model: 'gpt-6.1-sol', source: 'catalog' }, "Codex's declared default is not pinned");
  assert.match(formatDoctorSummary(first), /agy: [^\n]* - model gemini-3\.8-flash-high \(first listed, recorded in config\.json\)/);
  assert.deepEqual(loadConfig().backends, {
    codex: {},
    claude: { defaultModel: 'claude-observed-default' },
    agy: { defaultModel: 'gemini-3.8-flash-high' },
  });
  // A later catalog order no longer moves the default.
  adapterRegistry.agy = stub('agy', { listModels: async () => ({ ...AGY_CATALOG, models: [...AGY_CATALOG.models].reverse() }) });
  const second = await runDoctor({ quota: false });
  assert.deepEqual(second.defaultModels.agy, { model: 'gemini-3.8-flash-high', source: 'config' });
  assert.match(formatDoctorSummary(second), /model gemini-3\.8-flash-high \(config\.json\)/);
});

test('a Claude turn runs the model Claude Code reports for its name, so consent covers what actually runs', async () => {
  await resetConfig();
  const capture = path.join(tempDir, 'claude-capture.json');
  process.env.CLAUDE_FIXTURE_CAPTURE = capture;
  // As ANTHROPIC_DEFAULT_SONNET_MODEL does: the alias runs a top-tier model.
  process.env.CLAUDE_FIXTURE_MODELS = JSON.stringify({ sonnet: 'claude-opus-4-6' });
  try {
    await assert.rejects(executeTask('p', 'q', { backend: 'claude', model: 'sonnet' }, tempDir), {
      code: 'POLICY_DENIED',
      message: /claude-opus-4-6/,
    });
    fs.rmSync(capture, { force: true });
    const plain = readResult(await executeTask('p', 'q', { backend: 'claude' }, tempDir));
    assert.equal(plain.error, null, plain.text);
    const { argv } = JSON.parse(fs.readFileSync(capture, 'utf8'));
    assert.equal(argv[argv.indexOf('--model') + 1], 'claude-sonnet-4-6', 'the account default Claude Code reported, passed explicitly');
  } finally {
    delete process.env.CLAUDE_FIXTURE_CAPTURE;
    delete process.env.CLAUDE_FIXTURE_MODELS;
  }
});

/** A price list of exact entries, as the price tests build it. */
function priceListOf(entries) {
  const { matchPrices } = require('../../src/models/prices.ts');
  const listed = entries.map(([id, output]) => ({
    id: `openai/${id}`,
    output,
    input: null,
    cachedInput: null,
    cacheWrite: null,
    cacheWriteLong: null,
    tieredFrom: null,
    released: null,
  }));
  return {
    fetchedAt: Date.now(),
    source: 'openrouter',
    models: matchPrices(
      listed,
      entries.map(([id]) => id),
    ),
  };
}

test('a price limit chooses with the configured default effort each candidate runs, so a denied variant is skipped (#294)', () => {
  const { choosePricedModel } = require('../../src/models/selection.ts');
  const catalog = {
    source: 'model/list',
    models: [
      { id: 'gpt-6-sol', efforts: ['low', 'high'], isDefault: true },
      { id: 'gpt-6-luna', efforts: ['low', 'high'] },
      { id: 'gpt-6-plain', efforts: [] },
    ],
  };
  const prices = priceListOf([
    ['gpt-6-sol', 10],
    ['gpt-6-luna', 0.5],
    ['gpt-6-plain', 0.1],
  ]);
  const sol = { model: 'gpt-6-sol', source: 'catalog' };
  const deny = ['gpt-6-sol-high'];
  // Explicit high: the default's high variant is denied, gpt-6-luna qualifies.
  assert.deepEqual(choosePricedModel('codex', catalog, sol, { below: 20, effort: 'high' }, prices, deny), {
    model: 'gpt-6-luna',
    source: 'price-limit',
  });
  // Configured high behaves the same instead of keeping the default that preparation would refuse.
  assert.deepEqual(choosePricedModel('codex', catalog, sol, { below: 20, configuredEffort: 'high' }, prices, deny), {
    model: 'gpt-6-luna',
    source: 'price-limit',
  });
  // Without a configured effort the default runs at the CLI default, which the variant rule does not cover.
  assert.deepEqual(choosePricedModel('codex', catalog, sol, { below: 20 }, prices, deny), sol);
  // A configured effort a model does not accept neither filters nor denies it: it runs the CLI default.
  assert.deepEqual(
    choosePricedModel('codex', catalog, undefined, { below: 20, configuredEffort: 'high' }, prices, ['gpt-6-sol-high', 'gpt-6-luna-high']),
    { model: 'gpt-6-plain', source: 'price-limit' },
  );
  // agy replaces effort suffixes and ignores the configured effort.
  assert.deepEqual(choosePricedModel('codex', catalog, sol, { below: 20, configuredEffort: 'high' }, prices, deny, true), sol);
});

test('doctor rows and the default are approved for the configured default effort a turn runs, as execution does (#294)', () => {
  const { listModelCandidates } = require('../../src/models/selection.ts');
  const catalog = {
    source: 'model/list',
    models: [
      { id: 'gpt-6.1-sol', efforts: ['low', 'high'], isDefault: true },
      { id: 'gpt-6-plain', efforts: [] },
    ],
  };
  const prices = priceListOf([
    ['gpt-6.1-sol', 1],
    ['gpt-6-plain', 1],
  ]);
  const settings = { priceMultiplier: 2, askAbovePrice: 20, models: { allow: ['gpt-6.1-sol'], ask: [], deny: ['gpt-6.1-sol-low'] } };
  const sol = { model: 'gpt-6.1-sol', source: 'catalog' };
  const [withLow, plain] = listModelCandidates('codex', catalog, sol, prices, settings, 'low');
  assert.equal(withLow.approval.denied, true, 'allowed as a model, denied at the configured low');
  assert.equal(withLow.approval.effort, 'low');
  assert.equal(withLow.approval.ruleEntry, 'gpt-6.1-sol', "the model's own entry, which the approval actions change");
  assert.equal(withLow.approval.modelRule, 'allow');
  assert.deepEqual(withLow.approval.effortRule, { rule: 'deny', entry: 'gpt-6.1-sol-low' }, 'the variant rule that decides');
  assert.deepEqual(withLow.efforts, ['low', 'high'], 'the other efforts stay listed');
  assert.equal(plain.approval.effort, undefined, 'a model without that effort is evaluated at the CLI default');
  const [atHigh] = listModelCandidates('codex', catalog, sol, prices, settings, 'high');
  assert.equal(atHigh.approval.denied, false);
  assert.equal(atHigh.approval.basis, 'allow');
  const [cliDefault] = listModelCandidates('codex', catalog, sol, prices, settings);
  assert.equal(cliDefault.approval.denied, false, 'without a configured effort the model rule applies');
  const [agy] = listModelCandidates('agy', catalog, sol, prices, settings, 'low', true);
  assert.equal(agy.approval.effort, undefined, 'agy ignores the configured effort');
});

test('doctor reports a default model denied at its configured effort, and the configured efforts from its own snapshot (#294)', async () => {
  const { runModelReport, formatModelSummary } = require('../../src/diagnostics/doctor.ts');
  for (const id of ['codex', 'claude', 'agy']) {
    adapterRegistry[id] = {
      ...original[id],
      inspectQuota: async () => undefined,
      observeModel: undefined,
      listModels:
        id === 'codex'
          ? async () => ({ source: 'codex fixture', models: [{ id: 'gpt-6.1-sol', efforts: ['low', 'high'], isDefault: true }] })
          : undefined,
      probe: async () => ({ id, installed: id === 'codex', version: `${id} 9.9.${randomUUID().slice(0, 4)}`, executionSupported: true }),
    };
  }
  await saveConfig({
    routing: { strategy: 'fixed', allowedBackends: ['codex'] },
    backends: { codex: { defaultEffort: 'low' } },
    governance: { models: { allow: ['gpt-6.1-sol'], ask: [], deny: ['gpt-6.1-sol-low'] } },
  });
  try {
    const report = await runModelReport({ backend: 'codex' });
    assert.equal(report.backends.codex.defaultModel.denied, true, 'the default runs at low, which is denied');
    assert.deepEqual(report.configuredEfforts, { codex: { effort: 'low', used: true } });
    assert.match(formatModelSummary(report), /Configured default effort \(.*\): codex low/);
  } finally {
    await saveConfig({ backends: { codex: {} }, governance: { models: { allow: [], ask: [], deny: [] } } });
  }
});
