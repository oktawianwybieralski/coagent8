'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent8-task-prep-'));
process.env.coagent8_DIR = tempDir;

const { adapterRegistry } = require('../../src/backends/registry.ts');
const { saveConfig, loadConfigSnapshot } = require('../../src/config.ts');
const { validateTaskContext, prepareTask, confirmTaskConsent } = require('../../src/execution/preparation.ts');
const { createExecutionBudget } = require('../../src/execution/runtime/budget.ts');
const { ToolError } = require('../../src/contracts/error.ts');

test.after(() => fs.rmSync(tempDir, { recursive: true, force: true }));

function createMockSession(handle, workspace, backend = 'codex', threadId = 'thread_123', model = 'gpt-6-luna') {
  const file = path.join(tempDir, 'sessions', `${handle}.json`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(
    file,
    JSON.stringify({
      schemaVersion: 2,
      sessionHandle: handle,
      backend,
      threadId,
      workspace,
      model,
      reasoningEffort: 'low',
      activePid: null,
      activeTurnAt: null,
      createdAt: new Date().toISOString(),
      lastUsedAt: new Date().toISOString(),
    }),
  );
}

test('validateTaskContext: rejects invalid model identifiers before any backend or probe run', () => {
  const cwd = tempDir;
  assert.throws(() => validateTaskContext({ model: '--malicious-flag' }, cwd), { code: 'INPUT_LIMIT' });
  assert.throws(() => validateTaskContext({ model: 'gpt 4 with spaces' }, cwd), { code: 'INPUT_LIMIT' });
  assert.throws(() => validateTaskContext({ model: '' }, cwd), { code: 'INPUT_LIMIT' });
  assert.doesNotThrow(() => validateTaskContext({ model: 'gpt-6-luna' }, cwd));
});

test('validateTaskContext: rejects pre-aborted caller signals', () => {
  const cwd = tempDir;
  const ac = new AbortController();
  ac.abort();
  assert.throws(() => validateTaskContext({}, cwd, { abortSignal: ac.signal }), { code: 'ABORTED' });
});

test('a closed session is refused with its state and readable history; another workspace learns nothing (FEEDBACK-060e)', () => {
  const cwd = tempDir,
    foreign = path.join(tempDir, 'foreign-closed');
  fs.mkdirSync(foreign, { recursive: true });
  for (const [handle, workspace] of [
    ['syn_sess_closed_here', cwd],
    ['syn_sess_closed_foreign', foreign],
  ]) {
    createMockSession(handle, workspace);
    const file = path.join(tempDir, 'sessions', `${handle}.json`);
    fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, 'utf8')), state: 'closed', threadId: null }));
  }
  assert.throws(
    () => validateTaskContext({ session_handle: 'syn_sess_closed_here' }, cwd),
    error => error.code === 'SESSION_INVALID' && /Session is closed/.test(error.message) && /history/.test(error.message),
  );
  assert.throws(
    () => validateTaskContext({ session_handle: 'syn_sess_closed_foreign' }, cwd),
    error =>
      error.code === 'SESSION_INVALID' && error.message === 'Session is expired, invalidated, closed or belongs to another workspace.',
  );
});

test('validateTaskContext: validates session existence, workspace binding, and provider lock', () => {
  const cwd = tempDir;
  const foreignWorkspace = path.join(tempDir, 'foreign');
  fs.mkdirSync(foreignWorkspace, { recursive: true });

  // Missing session
  assert.throws(() => validateTaskContext({ session_handle: 'syn_sess_missing' }, cwd), { code: 'SESSION_INVALID' });

  // Foreign workspace session
  createMockSession('syn_sess_foreign', foreignWorkspace, 'codex', 'thread_foreign');
  assert.throws(() => validateTaskContext({ session_handle: 'syn_sess_foreign' }, cwd), { code: 'SESSION_INVALID' });

  // Valid session in local workspace
  createMockSession('syn_sess_valid_abc', cwd, 'codex', 'thread_valid');
  const validated = validateTaskContext({ session_handle: 'syn_sess_valid_abc' }, cwd);
  assert.ok(validated.previousSession);
  assert.equal(validated.previousSession.sessionHandle, 'syn_sess_valid_abc');

  // Attempting provider switch
  assert.throws(() => validateTaskContext({ session_handle: 'syn_sess_valid_abc', backend: 'claude' }, cwd), { code: 'SESSION_INVALID' });

  // Permitted provider specifications (auto, smart_quota, or same provider)
  assert.doesNotThrow(() => validateTaskContext({ session_handle: 'syn_sess_valid_abc', backend: 'auto' }, cwd));
  assert.doesNotThrow(() => validateTaskContext({ session_handle: 'syn_sess_valid_abc', backend: 'codex' }, cwd));

  // Session without native continuation (threadId null)
  createMockSession('syn_sess_no_thread', cwd, 'codex', null);
  assert.throws(() => validateTaskContext({ session_handle: 'syn_sess_no_thread' }, cwd), { code: 'SESSION_INVALID' });
});

test('prepareTask: prepares auto execution with single configuration snapshot', async () => {
  const original = { ...adapterRegistry };
  try {
    adapterRegistry.codex = {
      id: 'codex',
      name: 'fixture',
      probe: async () => ({
        installed: true,
        executionSupported: true,
        version: '1.0.0',
        config: { defaultModel: 'gpt-6-luna' },
      }),
      execute: async () => {
        throw new Error('Must not execute');
      },
    };

    await saveConfig({
      defaultBackend: 'codex',
      routing: { strategy: 'fixed', allowedBackends: ['codex'] },
    });

    const snapshot = loadConfigSnapshot();
    const cwd = tempDir;

    const prepared = await prepareTask({}, cwd, { config: snapshot });
    assert.equal(prepared.backend.id, 'codex');
    assert.equal(prepared.model, 'gpt-6-luna');
    assert.equal(prepared.previousSession, null);
    assert.equal(prepared.configSnapshot.changeIdentity, snapshot.changeIdentity);
    assert.equal(typeof prepared.assertPriceLimit, 'function');
    assert.equal(typeof prepared.confirmConsent, 'function');
  } finally {
    Object.assign(adapterRegistry, original);
  }
});

test('prepareTask: respects continuation session model and reasoning effort inheritance', async () => {
  const original = { ...adapterRegistry };
  try {
    adapterRegistry.codex = {
      id: 'codex',
      name: 'fixture',
      probe: async () => ({
        installed: true,
        executionSupported: true,
        version: '1.0.0',
        config: { defaultModel: 'gpt-6-luna' },
      }),
      execute: async () => {
        throw new Error('Must not execute');
      },
    };

    const cwd = tempDir;
    createMockSession('syn_sess_cont_abc', cwd, 'codex', 'thread_cont', 'gpt-6-luna');

    const prepared = await prepareTask({ session_handle: 'syn_sess_cont_abc' }, cwd);
    assert.equal(prepared.backend.id, 'codex');
    assert.equal(prepared.model, 'gpt-6-luna');
    assert.equal(prepared.reasoningEffort, 'low');
    assert.ok(prepared.previousSession);
  } finally {
    Object.assign(adapterRegistry, original);
  }
});

test('prepareTask & confirmConsent: handles consent verification and price limits', async () => {
  const original = { ...adapterRegistry };
  try {
    adapterRegistry.codex = {
      id: 'codex',
      name: 'fixture',
      probe: async () => ({
        installed: true,
        executionSupported: true,
        version: '1.0.0',
        config: { defaultModel: 'gpt-6-luna' },
      }),
      execute: async () => {
        throw new Error('Must not execute');
      },
    };

    await saveConfig({
      defaultBackend: 'codex',
      routing: { strategy: 'fixed', allowedBackends: ['codex'] },
      governance: { priceMultiplier: 2, askAbovePrice: 20, models: { allow: [], ask: [], deny: [] } },
    });

    const cwd = tempDir;

    // Price limit passes for gpt-6-luna (< 1.00; listed at 0.50)
    const prepLuna = await prepareTask({ model: 'gpt-6-luna', output_price_below: 1.0 }, cwd);
    assert.equal(prepLuna.model, 'gpt-6-luna');
    const note = await prepLuna.assertPriceLimit();
    assert.ok(note.includes('0.5 USD per million output tokens'));

    // Price limit rejects for gpt-6-luna if limit is 0.20
    await assert.rejects(prepareTask({ model: 'gpt-6-luna', output_price_below: 0.2 }, cwd), { code: 'PRICE_LIMIT' });

    // gpt-6-astra (50.00 USD) requires consent because askAbovePrice is 20
    const prepAstra = await prepareTask({ model: 'gpt-6-astra' }, cwd);

    // Consent denied when askConsent is missing
    await assert.rejects(prepAstra.confirmConsent(), { code: 'POLICY_DENIED' });

    // Consent denied when user rejects
    await assert.rejects(
      prepAstra.confirmConsent({
        askConsent: async () => ({ approved: false }),
      }),
      { code: 'POLICY_DENIED' },
    );

    // Consent granted
    const consentResult = await confirmTaskConsent(prepAstra, {
      askConsent: async () => ({ approved: true }),
    });
    assert.deepEqual(consentResult.warnings, []);
  } finally {
    Object.assign(adapterRegistry, original);
  }
});

test('EXEC-001-T05a: catalog observation obtained during routing is reused in model selection and check', async () => {
  const original = { ...adapterRegistry };
  try {
    let catalogReads = 0;
    adapterRegistry.codex = {
      id: 'codex',
      name: 'fixture',
      probe: async () => ({
        installed: true,
        executionSupported: true,
        version: '1.0.0',
        config: { defaultModel: 'gpt-6.1-sol' },
      }),
      listModels: async () => {
        catalogReads++;
        return {
          source: 'codex-catalog',
          models: [
            { id: 'gpt-6.1-sol', efforts: ['low'], isDefault: true },
            { id: 'gpt-6-astra', efforts: ['low'] },
          ],
        };
      },
      execute: async () => {
        throw new Error('Must not execute');
      },
    };

    await saveConfig({
      defaultBackend: 'codex',
      routing: { strategy: 'fixed', allowedBackends: ['codex'] },
      governance: { priceMultiplier: 2, askAbovePrice: 20, models: { allow: [], ask: [], deny: [] } },
    });

    const prepared = await prepareTask({ model: 'gpt-6-astra' }, tempDir);
    assert.equal(prepared.backend.id, 'codex');
    assert.equal(prepared.model, 'gpt-6-astra');
    assert.equal(prepared.defaultModel, 'gpt-6.1-sol', 'defaultModel is kept distinct from requested model');
    assert.ok(prepared.backend.catalog, 'catalog is attached to resolved backend');
    assert.equal(catalogReads, 1, 'routing reads catalog once; model selection and validation reuse it');
  } finally {
    Object.assign(adapterRegistry, original);
  }
});

test('EXEC-001-T05b: defaultModel is reused in consent and handles missing backend default', async () => {
  const original = { ...adapterRegistry };
  try {
    adapterRegistry.codex = {
      id: 'codex',
      name: 'fixture',
      probe: async () => ({
        installed: true,
        executionSupported: true,
        version: '1.0.0',
      }),
      listModels: async () => ({
        source: 'codex-catalog',
        models: [{ id: 'gpt-6.1-sol', efforts: ['low'] }],
      }),
      execute: async () => {
        throw new Error('Must not execute');
      },
    };

    await saveConfig({
      defaultBackend: 'codex',
      routing: { strategy: 'fixed', allowedBackends: ['codex'] },
      backends: { codex: { defaultModel: undefined } },
      governance: { priceMultiplier: 2, askAbovePrice: 20, models: { allow: [], ask: [], deny: [] } },
    });

    // 1. With declared first-listed catalog default
    const prep1 = await prepareTask({ model: 'gpt-6.1-sol' }, tempDir);
    assert.equal(prep1.defaultModel, 'gpt-6.1-sol');

    // 2. When backend has no catalog and no default model (unknown-default)
    adapterRegistry.codex.listModels = undefined;
    const prep2 = await prepareTask({ model: 'gpt-6.1-sol' }, tempDir);
    assert.equal(prep2.defaultModel, null, 'unknown-default backend yields defaultModel = null');

    // Confirming consent with defaultModel = null still runs governance cleanly
    const consentRes = await prep2.confirmConsent();
    assert.deepEqual(consentRes.warnings, []);
  } finally {
    Object.assign(adapterRegistry, original);
  }
});

test('EXEC-001-T05c: price change while consent is pending triggers re-validation failure', async () => {
  const { recordPrices } = require('../../src/models/store.ts');
  const original = { ...adapterRegistry };
  try {
    adapterRegistry.codex = {
      id: 'codex',
      name: 'fixture',
      probe: async () => ({
        installed: true,
        executionSupported: true,
        version: '1.0.0',
        config: { defaultModel: 'gpt-6.1-sol' },
      }),
      listModels: async () => ({
        source: 'codex-catalog',
        models: [{ id: 'gpt-6.1-sol', efforts: ['low'], isDefault: true }],
      }),
      execute: async () => {
        throw new Error('Must not execute');
      },
    };

    await saveConfig({
      defaultBackend: 'codex',
      routing: { strategy: 'fixed', allowedBackends: ['codex'] },
      governance: { priceMultiplier: 2, askAbovePrice: 50, models: { allow: [], ask: ['gpt-6.1-sol'], deny: [] } },
    });

    // Initial price for gpt-6.1-sol is 10 USD; output_price_below limit is 15 USD.
    const prepared = await prepareTask({ model: 'gpt-6.1-sol', output_price_below: 15 }, tempDir);
    assert.equal(prepared.model, 'gpt-6.1-sol');

    // While consent prompt is pending, price increases to 25 USD (above the 15 USD limit)
    await assert.rejects(
      prepared.confirmConsent({
        askConsent: async () => {
          await recordPrices({
            fetchedAt: Date.now(),
            source: 'openrouter',
            models: {
              'gpt-6.1-sol': { output: 25, input: 5, cachedInput: 2.5, matched: 'openai/gpt-6.1-sol', exact: true },
            },
          });
          return { approved: true };
        },
      }),
      {
        code: 'PRICE_LIMIT',
        message: /costs 25 USD per million output tokens.*not below 15 USD/,
      },
    );
  } finally {
    Object.assign(adapterRegistry, original);
  }
});

test('EXEC-001-T10b: confirmConsent price increase without price limit throws POLICY_DENIED and leaves models.allow untouched', async () => {
  const { recordPrices } = require('../../src/models/store.ts');
  const { loadConfig } = require('../../src/config.ts');
  const original = { ...adapterRegistry };
  try {
    adapterRegistry.codex = {
      id: 'codex',
      name: 'fixture',
      probe: async () => ({
        installed: true,
        executionSupported: true,
        version: '1.0.0',
        config: { defaultModel: 'gpt-6.1-sol' },
      }),
      listModels: async () => ({
        source: 'codex-catalog',
        models: [{ id: 'gpt-6.1-sol', efforts: ['low'], isDefault: true }],
      }),
      execute: async () => {
        throw new Error('Must not execute');
      },
    };

    await saveConfig({
      defaultBackend: 'codex',
      routing: { strategy: 'fixed', allowedBackends: ['codex'] },
      governance: { priceMultiplier: 2, askAbovePrice: 50, models: { allow: [], ask: ['gpt-6.1-sol'], deny: [] } },
    });

    await recordPrices({
      fetchedAt: Date.now(),
      source: 'openrouter',
      models: {
        'gpt-6.1-sol': { output: 10, input: 2, cachedInput: 1, matched: 'openai/gpt-6.1-sol', exact: true },
      },
    });

    const prepared = await prepareTask({ model: 'gpt-6.1-sol' }, tempDir);

    await assert.rejects(
      prepared.confirmConsent({
        askConsent: async () => {
          // Price increased to 30 USD while waiting
          await recordPrices({
            fetchedAt: Date.now(),
            source: 'openrouter',
            models: {
              'gpt-6.1-sol': { output: 30, input: 5, cachedInput: 2.5, matched: 'openai/gpt-6.1-sol', exact: true },
            },
          });
          return { approved: true, remember: true };
        },
      }),
      err => {
        assert.equal(err.code, 'POLICY_DENIED');
        assert.match(
          err.message,
          /The approval for model 'gpt-6.1-sol' was invalidated because conditions changed while awaiting consent/i,
        );
        assert.match(err.message, /Its output price increased from 10 USD to 30 USD per million tokens/i);
        assert.match(err.message, /Retry the request to approve under current conditions/i);
        return true;
      },
    );

    assert.ok(!loadConfig().governance.models.allow.includes('gpt-6.1-sol'), 'models.allow must remain untouched when consent invalidated');
  } finally {
    Object.assign(adapterRegistry, original);
  }
});

test('EXEC-001-T10b: confirmConsent governance config change invalidates approval and leaves models.allow untouched', async () => {
  const { loadConfig } = require('../../src/config.ts');
  try {
    fs.unlinkSync(path.join(tempDir, 'models.json'));
  } catch {}
  const original = { ...adapterRegistry };
  try {
    adapterRegistry.codex = {
      id: 'codex',
      name: 'fixture',
      probe: async () => ({
        installed: true,
        executionSupported: true,
        version: '1.0.0',
        config: { defaultModel: 'gpt-6.1-sol' },
      }),
      listModels: async () => ({
        source: 'codex-catalog',
        models: [
          { id: 'gpt-6.1-sol', efforts: ['low'], isDefault: true },
          { id: 'gpt-non-default', efforts: ['low'] },
        ],
      }),
      execute: async () => {
        throw new Error('Must not execute');
      },
    };

    await saveConfig({
      defaultBackend: 'codex',
      routing: { strategy: 'fixed', allowedBackends: ['codex'] },
      governance: { priceMultiplier: 2, askAbovePrice: 50, models: { allow: [], ask: [], deny: [] } },
    });

    const prepared = await prepareTask({ model: 'gpt-non-default' }, tempDir);

    await assert.rejects(
      prepared.confirmConsent({
        askConsent: async () => {
          // Config changed: threshold lowered to 5 USD
          await saveConfig({
            defaultBackend: 'codex',
            routing: { strategy: 'fixed', allowedBackends: ['codex'] },
            governance: { priceMultiplier: 2, askAbovePrice: 5, models: { allow: [], ask: [], deny: [] } },
          });
          return { approved: true, remember: true };
        },
      }),
      err => {
        assert.equal(err.code, 'POLICY_DENIED');
        assert.match(err.message, /governance.askAbovePrice (was lowered|changed) from 50 USD to 5 USD/i);
        assert.match(err.message, /Retry the request to approve under current conditions/i);
        return true;
      },
    );

    assert.ok(
      !loadConfig().governance.models.allow.includes('gpt-non-default'),
      'models.allow must remain untouched when consent invalidated',
    );
  } finally {
    Object.assign(adapterRegistry, original);
  }
});

test('EXEC-001-T10b: confirmConsent unchanged conditions with remember: true succeeds and updates models.allow', async () => {
  const { loadConfig } = require('../../src/config.ts');
  try {
    fs.unlinkSync(path.join(tempDir, 'models.json'));
  } catch {}
  const original = { ...adapterRegistry };
  try {
    adapterRegistry.codex = {
      id: 'codex',
      name: 'fixture',
      probe: async () => ({
        installed: true,
        executionSupported: true,
        version: '2.0.0',
        config: { defaultModel: 'gpt-6.1-sol' },
      }),
      listModels: async () => ({
        source: 'codex-catalog',
        models: [
          { id: 'gpt-6.1-sol', efforts: ['low'], isDefault: true },
          { id: 'gpt-unpriced', efforts: ['low'] },
        ],
      }),
      execute: async () => {
        throw new Error('Must not execute');
      },
    };

    await saveConfig({
      defaultBackend: 'codex',
      routing: { strategy: 'fixed', allowedBackends: ['codex'] },
      governance: { priceMultiplier: 2, askAbovePrice: 20, models: { allow: [], ask: [], deny: [] } },
    });

    const prepared = await prepareTask({ model: 'gpt-unpriced' }, tempDir);

    const res = await prepared.confirmConsent({
      askConsent: async () => ({ approved: true, remember: true }),
    });

    assert.deepEqual(res.warnings, []);
    assert.ok(loadConfig().governance.models.allow.includes('gpt-unpriced'), 'Valid approval remembered in models.allow');
  } finally {
    Object.assign(adapterRegistry, original);
  }
});

test('EXEC-001-T10c: confirmConsent preserves valid approval when storage fails, recording redacted warning (Primary Task Supremacy)', async () => {
  const { loadConfig } = require('../../src/config.ts');
  const original = { ...adapterRegistry };
  // Configuration writes replace the file through the asynchronous atomic writer (AUDIT-001-A07).
  const originalRename = fs.promises.rename;
  try {
    adapterRegistry.codex = {
      id: 'codex',
      name: 'fixture',
      probe: async () => ({
        installed: true,
        executionSupported: true,
        version: '2.0.0',
        config: { defaultModel: 'gpt-6.1-sol' },
      }),
      listModels: async () => ({
        source: 'codex-catalog',
        models: [
          { id: 'gpt-6.1-sol', efforts: ['low'], isDefault: true },
          { id: 'gpt-unpriced', efforts: ['low'] },
        ],
      }),
      execute: async () => {
        throw new Error('Must not execute');
      },
    };

    await saveConfig({
      defaultBackend: 'codex',
      routing: { strategy: 'fixed', allowedBackends: ['codex'] },
      governance: { priceMultiplier: 2, askAbovePrice: 20, models: { allow: [], ask: [], deny: [] } },
    });

    const prepared = await prepareTask({ model: 'gpt-unpriced' }, tempDir);

    // Simulate disk/permissions failure with sensitive path and credential in error
    const userHome = os.homedir();
    const sensitiveErrorMsg = `EACCES: permission denied, open '${path.join(userHome, '.coagent8', 'config.json')}' with token=sk-ant-secret12345678901234567890`;
    fs.promises.rename = async function (from, to) {
      if (typeof to === 'string' && to.includes('config.json')) {
        throw new Error(sensitiveErrorMsg);
      }
      return originalRename.apply(this, arguments);
    };

    const res = await prepared.confirmConsent({
      askConsent: async () => ({ approved: true, remember: true }),
    });

    // Primary Task Supremacy: approval preserved and valid turn ready
    assert.ok(res, 'Consent confirmation must resolve successfully despite secondary storage error');
    assert.equal(res.warnings.length, 1);
    assert.match(res.warnings[0], /The approval of 'gpt-unpriced' was not remembered:/);
    assert.ok(!res.warnings[0].includes('sk-ant-secret12345678901234567890'), 'Tokens/credentials must be redacted');
    assert.ok(!res.warnings[0].includes(userHome), 'User home paths must be redacted');
    assert.ok(res.warnings[0].length <= 350, 'Warning must respect bounded diagnostic length');

    // Next-call policy consistency: disk state does not contain the model
    assert.ok(!loadConfig().governance.models.allow.includes('gpt-unpriced'), 'Model must NOT be persisted in models.allow');
  } finally {
    fs.promises.rename = originalRename;
    Object.assign(adapterRegistry, original);
  }
});

test('EXEC-001-T10c: confirmConsent cancellation before storage rejects with ABORTED and leaves models.allow untouched', async () => {
  const { loadConfig } = require('../../src/config.ts');
  const { ToolError } = require('../../src/contracts/error.ts');
  const original = { ...adapterRegistry };
  try {
    adapterRegistry.codex = {
      id: 'codex',
      name: 'fixture',
      probe: async () => ({
        installed: true,
        executionSupported: true,
        version: '2.0.0',
        config: { defaultModel: 'gpt-6.1-sol' },
      }),
      listModels: async () => ({
        source: 'codex-catalog',
        models: [
          { id: 'gpt-6.1-sol', efforts: ['low'], isDefault: true },
          { id: 'gpt-unpriced', efforts: ['low'] },
        ],
      }),
      execute: async () => {
        throw new Error('Must not execute');
      },
    };

    await saveConfig({
      defaultBackend: 'codex',
      routing: { strategy: 'fixed', allowedBackends: ['codex'] },
      governance: { priceMultiplier: 2, askAbovePrice: 20, models: { allow: [], ask: [], deny: [] } },
    });

    const ac = new AbortController();
    const prepared = await prepareTask({ model: 'gpt-unpriced' }, tempDir, { abortSignal: ac.signal });

    await assert.rejects(
      prepared.confirmConsent({
        abortSignal: ac.signal,
        askConsent: async () => {
          // Abort during consent wait before storage
          ac.abort();
          return { approved: true, remember: true };
        },
      }),
      err => {
        assert.ok(err instanceof ToolError);
        assert.equal(err.code, 'ABORTED');
        return true;
      },
    );

    assert.ok(
      !loadConfig().governance.models.allow.includes('gpt-unpriced'),
      'models.allow must remain untouched when cancelled before storage',
    );
  } finally {
    Object.assign(adapterRegistry, original);
  }
});

test('EXEC-001-T10c: confirmConsent budget timeout before storage rejects with TIMEOUT and leaves models.allow untouched', async () => {
  const { loadConfig } = require('../../src/config.ts');
  const { ToolError } = require('../../src/contracts/error.ts');
  const { createExecutionBudget } = require('../../src/execution/runtime/budget.ts');
  const original = { ...adapterRegistry };
  try {
    adapterRegistry.codex = {
      id: 'codex',
      name: 'fixture',
      probe: async () => ({
        installed: true,
        executionSupported: true,
        version: '2.0.0',
        config: { defaultModel: 'gpt-6.1-sol' },
      }),
      listModels: async () => ({
        source: 'codex-catalog',
        models: [
          { id: 'gpt-6.1-sol', efforts: ['low'], isDefault: true },
          { id: 'gpt-unpriced', efforts: ['low'] },
        ],
      }),
      execute: async () => {
        throw new Error('Must not execute');
      },
    };

    await saveConfig({
      defaultBackend: 'codex',
      routing: { strategy: 'fixed', allowedBackends: ['codex'] },
      governance: { priceMultiplier: 2, askAbovePrice: 20, models: { allow: [], ask: [], deny: [] } },
    });

    let simulatedTime = 0;
    const budget = createExecutionBudget({
      totalBudgetMs: 50,
      teardownAllowanceMs: 0,
      clock: () => simulatedTime,
    });

    const prepared = await prepareTask({ model: 'gpt-unpriced' }, tempDir, { budget });

    await assert.rejects(
      prepared.confirmConsent({
        budget,
        askConsent: async () => {
          // Advance clock to trigger monotonic deadline expiry before storage
          simulatedTime = 100;
          return { approved: true, remember: true };
        },
      }),
      err => {
        assert.ok(err instanceof ToolError);
        assert.equal(err.code, 'TIMEOUT');
        return true;
      },
    );

    assert.ok(
      !loadConfig().governance.models.allow.includes('gpt-unpriced'),
      'models.allow must remain untouched when timed out before storage',
    );
  } finally {
    Object.assign(adapterRegistry, original);
  }
});

test('prepareTask reclassifies probe abortion from budget expiration as TIMEOUT', async () => {
  const original = { ...adapterRegistry };
  let simulatedTime = 0;
  const budget = createExecutionBudget({
    totalBudgetMs: 50,
    teardownAllowanceMs: 0,
    clock: () => simulatedTime,
  });

  adapterRegistry.codex = {
    id: 'codex',
    name: 'Codex CLI',
    probe: async (_config, options) => {
      simulatedTime = 60;
      if (options?.context?.abortSignal?.aborted) {
        throw new ToolError('ABORTED', 'Probe cancelled');
      }
      return { installed: true, executionSupported: true, config: { defaultModel: 'gpt-4o' } };
    },
    execute: async () => {
      throw new Error('Must not execute');
    },
  };

  try {
    await saveConfig({
      defaultBackend: 'codex',
      routing: { strategy: 'fixed', allowedBackends: ['codex'] },
    });

    await assert.rejects(prepareTask({ backend: 'codex' }, tempDir, { budget }), err => {
      assert.ok(err instanceof ToolError);
      assert.equal(err.code, 'TIMEOUT');
      return true;
    });
  } finally {
    budget.dispose();
    Object.assign(adapterRegistry, original);
  }
});

test('prepareTask computes effectiveReasoningEffort from explicit, session, configured default, Codex config.toml, Claude env, and agy suffix (#307)', async () => {
  const original = { ...adapterRegistry };
  const previousClaudeEffort = process.env.CLAUDE_CODE_EFFORT_LEVEL;
  fs.rmSync(path.join(tempDir, 'models.json'), { force: true });
  let codexProbeDefault = 'low';
  const codexCatalog = {
    source: 'fixture',
    models: [
      { id: 'gpt-6-luna', efforts: ['low', 'medium', 'high'], isDefault: true },
      { id: 'gpt-6-other', efforts: ['low', 'high'] },
    ],
  };

  adapterRegistry.codex = {
    id: 'codex',
    name: 'Codex CLI',
    probe: async () => ({
      installed: true,
      executionSupported: true,
      version: '307.0.0',
      config: { defaultModel: 'gpt-6-luna', ...(codexProbeDefault ? { defaultReasoningEffort: codexProbeDefault } : {}) },
    }),
    listModels: async () => codexCatalog,
    execute: async () => {
      throw new Error('Must not execute');
    },
  };
  adapterRegistry.claude = {
    id: 'claude',
    name: 'Claude CLI',
    probe: async () => ({
      installed: true,
      executionSupported: true,
      version: '307.0.0',
      config: { defaultModel: 'claude-sonnet' },
    }),
    listModels: async () => ({
      source: 'fixture',
      models: [{ id: 'claude-sonnet', efforts: ['low', 'medium', 'high'], isDefault: true }],
    }),
    execute: async () => {
      throw new Error('Must not execute');
    },
  };
  adapterRegistry.agy = {
    id: 'agy',
    name: 'agy CLI',
    effortReplacesModelSuffix: true,
    probe: async () => ({
      installed: true,
      executionSupported: true,
      version: '307.0.0',
      config: { defaultModel: 'gemini-3.8-flash-high' },
    }),
    listModels: async () => ({
      source: 'fixture',
      models: [{ id: 'gemini-3.8-flash', efforts: ['low', 'medium', 'high'], effortRequired: true, isDefault: true }],
    }),
    execute: async () => {
      throw new Error('Must not execute');
    },
  };

  try {
    delete process.env.CLAUDE_CODE_EFFORT_LEVEL;
    await saveConfig({
      defaultBackend: 'codex',
      routing: { strategy: 'fixed', allowedBackends: ['codex', 'claude', 'agy'] },
      backends: { codex: {}, claude: {}, agy: {} },
    });

    // 1. Explicit reasoning_effort wins and is lower-cased.
    const explicit = await prepareTask({ backend: 'codex', reasoning_effort: 'HIGH' }, tempDir);
    assert.equal(explicit.effectiveReasoningEffort, 'high');

    // 2. Session-kept effort applies on same model, drops on different model (falling back to Codex config.toml).
    createMockSession('syn_sess_eff_307', tempDir, 'codex', 'thread_eff', 'gpt-6-luna');
    codexProbeDefault = 'medium';
    adapterRegistry.codex = {
      ...adapterRegistry.codex,
      probe: async () => ({
        installed: true,
        executionSupported: true,
        version: '307.0.0',
        config: { defaultModel: 'gpt-6-luna', defaultReasoningEffort: codexProbeDefault },
      }),
    };
    const fromSession = await prepareTask({ session_handle: 'syn_sess_eff_307' }, tempDir);
    assert.equal(fromSession.effectiveReasoningEffort, 'low');
    const switchedModel = await prepareTask({ session_handle: 'syn_sess_eff_307', model: 'gpt-6-other' }, tempDir);
    assert.equal(switchedModel.effectiveReasoningEffort, 'medium');

    // 3. Configured backends.<id>.defaultEffort applies when accepted by the catalog.
    await saveConfig({
      defaultBackend: 'codex',
      routing: { strategy: 'fixed', allowedBackends: ['codex', 'claude', 'agy'] },
      backends: { codex: { defaultEffort: 'high' }, claude: {}, agy: {} },
    });
    const configured = await prepareTask({ backend: 'codex' }, tempDir);
    assert.equal(configured.effectiveReasoningEffort, 'high');

    // 4. Configured defaultEffort not accepted by model falls back to Codex config.toml effort.
    await saveConfig({
      defaultBackend: 'codex',
      routing: { strategy: 'fixed', allowedBackends: ['codex', 'claude', 'agy'] },
      backends: { codex: { defaultEffort: 'xhigh' }, claude: {}, agy: {} },
    });
    const unsupportedConfigured = await prepareTask({ backend: 'codex' }, tempDir);
    assert.equal(unsupportedConfigured.defaultReasoningEffort, undefined);
    assert.equal(unsupportedConfigured.effectiveReasoningEffort, 'medium');

    // 5. Codex probe without config.defaultReasoningEffort resolves to null when neither explicit nor configured applies.
    codexProbeDefault = '';
    adapterRegistry.codex = {
      ...adapterRegistry.codex,
      probe: async () => ({
        installed: true,
        executionSupported: true,
        version: '307.0.0',
        config: { defaultModel: 'gpt-6-luna' },
      }),
    };
    await saveConfig({
      defaultBackend: 'codex',
      routing: { strategy: 'fixed', allowedBackends: ['codex', 'claude', 'agy'] },
      backends: { codex: {}, claude: {}, agy: {} },
    });
    const codexNone = await prepareTask({ backend: 'codex' }, tempDir);
    assert.equal(codexNone.effectiveReasoningEffort, null);

    // 6. Claude without explicit, configured, or inherited env effort resolves to null;
    //    with inherited CLAUDE_CODE_EFFORT_LEVEL it falls back to that value (lower-cased).
    const claudeNone = await prepareTask({ backend: 'claude' }, tempDir);
    assert.equal(claudeNone.effectiveReasoningEffort, null);

    process.env.CLAUDE_CODE_EFFORT_LEVEL = 'MEDIUM';
    const claudeInherited = await prepareTask({ backend: 'claude' }, tempDir);
    assert.equal(claudeInherited.effectiveReasoningEffort, 'medium');

    const claudeExplicitOverInherited = await prepareTask({ backend: 'claude', reasoning_effort: 'high' }, tempDir);
    assert.equal(claudeExplicitOverInherited.effectiveReasoningEffort, 'high');

    await saveConfig({
      defaultBackend: 'claude',
      routing: { strategy: 'fixed', allowedBackends: ['codex', 'claude', 'agy'] },
      backends: { codex: {}, claude: { defaultEffort: 'low' }, agy: {} },
    });
    const claudeConfiguredOverInherited = await prepareTask({ backend: 'claude' }, tempDir);
    assert.equal(claudeConfiguredOverInherited.effectiveReasoningEffort, 'low');

    // 7. agy (effortReplacesModelSuffix) always stores null effectiveReasoningEffort because the
    //    resolved model name already carries the effort variant.
    const agySuffixed = await prepareTask({ backend: 'agy', model: 'gemini-3.8-flash-high' }, tempDir);
    assert.equal(agySuffixed.model, 'gemini-3.8-flash-high');
    assert.equal(agySuffixed.effectiveReasoningEffort, null);

    const agySeparateEffort = await prepareTask({ backend: 'agy', model: 'gemini-3.8-flash', reasoning_effort: 'high' }, tempDir);
    assert.equal(agySeparateEffort.model, 'gemini-3.8-flash-high');
    assert.equal(agySeparateEffort.effectiveReasoningEffort, null);

    const agyDifferentEffort = await prepareTask({ backend: 'agy', model: 'gemini-3.8-flash-high', reasoning_effort: 'low' }, tempDir);
    assert.equal(agyDifferentEffort.model, 'gemini-3.8-flash-low');
    assert.equal(agyDifferentEffort.effectiveReasoningEffort, null);
  } finally {
    if (previousClaudeEffort === undefined) delete process.env.CLAUDE_CODE_EFFORT_LEVEL;
    else process.env.CLAUDE_CODE_EFFORT_LEVEL = previousClaudeEffort;
    Object.assign(adapterRegistry, original);
  }
});
