require('../helpers/open-state.cjs');
// #411: what a turn and a backend read report when the job helper is gone. The helper's lookup is
// replaced, so these run on every platform.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent8-helper-turn-'));
process.env.coagent8_DIR = tempDir;
process.env.coagent8_QUOTA_CACHE = path.join(tempDir, 'quota-cache.json');

const { adapterRegistry } = require('../../src/backends/registry.ts');
const { probeBackend, readModelCatalog, readObservedModel } = require('../../src/backends/probe-cache.ts');
const { executeTask } = require('../../src/execution/controller.ts');
const { runCommand, withRequiredJobHelper } = require('../../src/execution/process.ts');
const { createExecutionBudget } = require('../../src/execution/runtime/budget.ts');
const { saveConfig } = require('../../src/config.ts');

const original = adapterRegistry.agy;
test.before(() => saveConfig({ defaultBackend: 'agy', routing: { strategy: 'fixed', allowedBackends: ['agy'] } }));
test.after(() => {
  adapterRegistry.agy = original;
  fs.rmSync(tempDir, { recursive: true, force: true });
});

const PROBE = {
  installed: true,
  executionSupported: true,
  version: '1.0.0',
  authStatus: 'authenticated',
  config: { defaultModel: 'gemini-3.8-flash' },
  capabilities: { resume: true, streaming: true, reasoningEffort: true },
};
const CATALOG = { source: 'fixture', models: [{ id: 'gemini-3.8-flash', displayName: 'Flash', default: true, reasoningEffort: false }] };

/** One turn that ends as `terminal`, with what the runner knows about its process tree. */
async function turn(terminal, { unconfirmed = true, located } = {}) {
  adapterRegistry.agy = {
    id: 'agy',
    name: 'agy-fixture',
    probe: async () => PROBE,
    listModels: async () => CATALOG,
    execute: async () => ({ output: '', isError: terminal.status !== 'completed', ...terminal }),
  };
  let lookups = 0;
  const outcome = await executeTask('prompt', 'public', { backend: 'agy', timeout_ms: 2000 }, tempDir, null, null, {
    treeUnconfirmed: () => unconfirmed,
    locateJobHelper: () => {
      lookups++;
      return located;
    },
  });
  return { result: outcome.result, lookups };
}

const failed = (status, code) => ({ status, error: { code, message: 'CLI says no.', retryable: false } });

test('a failed turn whose unconfirmed tree left no helper names that before the error of the CLI', async () => {
  const { result } = await turn(failed('failed', 'PROCESS_ERROR'));
  assert.equal(result.error.code, 'PROCESS_ERROR');
  assert.match(
    result.error.message,
    /^The Windows job helper coagent8-job\.exe disappeared or was changed while this turn ran\. An antivirus program may have removed or blocked it\..* The CLI reported: CLI says no\.$/,
  );
});

for (const [name, terminal, how] of [
  ['a helper that stays', failed('failed', 'PROCESS_ERROR'), { located: 'helper' }],
  ['a confirmed tree', failed('failed', 'PROCESS_ERROR'), { unconfirmed: false }],
  ['a cancelled turn', failed('cancelled', 'ABORTED'), {}],
  ['a timed-out turn', failed('timed_out', 'TIMEOUT'), {}],
]) {
  test(`${name} keeps the error of the turn`, async () => {
    const { result, lookups } = await turn(terminal, how);
    assert.equal(result.status, terminal.status);
    assert.equal(result.error.code, terminal.error.code);
    assert.equal(result.error.message, 'CLI says no.');
    if (!how.located) assert.equal(lookups, 0, 'no lookup, so no wait');
  });
}

test('the second look for the helper gets what the call has left for teardown', async t => {
  adapterRegistry.agy = {
    id: 'agy',
    name: 'agy-fixture',
    probe: async () => PROBE,
    listModels: async () => CATALOG,
    execute: async () => ({ output: '', isError: true, ...failed('failed', 'PROCESS_ERROR') }),
  };
  const budget = createExecutionBudget({ totalBudgetMs: 60_000, teardownAllowanceMs: 250 });
  t.after(() => budget.dispose());
  // Each lookup takes 100 ms of this clock, so their number shows how long the controller looked.
  let now = 0;
  let lookups = 0;
  await executeTask('prompt', 'public', { backend: 'agy' }, tempDir, null, null, {
    budget,
    clock: () => now,
    treeUnconfirmed: () => true,
    locateJobHelper: () => {
      lookups++;
      now += 100;
      return 'helper';
    },
  });
  assert.equal(lookups, 3, 'looks at 100, 200 and 300 ms; the whole 2 s would take 21');
});

test('a turn that ended well says nothing about the helper', async () => {
  const { result, lookups } = await turn({ status: 'completed', output: 'Done.' });
  assert.equal(result.error, undefined);
  assert.equal(lookups, 0);
});

// What a refused launch leaves an adapter to report: nothing.
const NOTHING = { probe: { installed: false, probeError: 'failed' }, listModels: undefined, observeModel: undefined };
const READS = [
  ['probe', 'probe', () => probeBackend('agy')],
  ['catalog', 'listModels', () => readModelCatalog('agy', { probe: PROBE })],
  ['observed model', 'observeModel', () => readObservedModel('agy', 'alias', { probe: PROBE })],
];

for (const [name, method, read] of READS) {
  // As when the helper of a running program is ended and removed: no launch is refused, so only the
  // look at the file after the read can tell.
  test(`a ${name} read that ends without the helper fails and is read again, not remembered`, async () => {
    let reads = 0;
    adapterRegistry.agy = {
      id: 'agy',
      [method]: async () => {
        reads++;
        return NOTHING[method];
      },
    };
    const without = () =>
      withRequiredJobHelper(
        read,
        () => {},
        () => undefined,
      );
    await assert.rejects(without, { code: 'SANDBOX_UNAVAILABLE', message: /antivirus program may have removed/ });
    await withRequiredJobHelper(
      read,
      () => {},
      () => 'helper',
    );
    assert.equal(reads, 2, 'the second read asked the adapter again');
  });
}

for (const [name, method, read] of READS) {
  test(`a ${name} read with a refused launch fails also when the helper is back, and the next one does not`, async () => {
    let there = true;
    let reads = 0;
    adapterRegistry.agy = {
      id: 'agy',
      [method]: async () => {
        if (++reads > 1) return NOTHING[method];
        there = false;
        const refused = await runCommand(process.execPath, ['-e', '0'], { timeoutMs: 10_000 });
        assert.equal(refused.error.code, 'SANDBOX_UNAVAILABLE');
        there = true;
        return NOTHING[method];
      },
    };
    // One turn for both reads: the refusal is the first read's alone.
    await withRequiredJobHelper(
      async () => {
        await assert.rejects(read, { code: 'SANDBOX_UNAVAILABLE', message: /^The backend read was discarded\. / });
        await read();
      },
      () => {},
      () => (there ? 'helper' : undefined),
    );
    assert.equal(reads, 2, 'the second read asked the adapter again');
  });
}
