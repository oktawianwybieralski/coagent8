'use strict';

/**
 * #410: each approval form names the end of its wait the same way, through a real MCP client over an
 * in-memory transport: the model approval, the host execution consent and the checks of a review and
 * of a looped delegation. No turn and no check starts in any of these cases.
 */

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { pathToFileURL } = require('node:url');

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent8-approval-form-'));
process.env.coagent8_DIR = path.join(tempDir, 'state');
delete process.env.COAGENT8_HOST_EXECUTION;

const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { InMemoryTransport } = require('@modelcontextprotocol/sdk/inMemory.js');
const { ElicitRequestSchema, ListRootsRequestSchema } = require('@modelcontextprotocol/sdk/types.js');
const { createServer } = require('../../src/mcp/server.ts');
const { adapterRegistry } = require('../../src/backends/registry.ts');
const { loadConfig, saveConfig, getConfigFile } = require('../../src/config.ts');
const { createRoot, reserveRootTask, bindRootTask, endRootTask } = require('../../src/sessions/roots.ts');
const { readResult } = require('../helpers/result.cjs');

const repo = path.join(tempDir, 'repo');
const checkRan = path.join(tempDir, 'check-ran');
const git = (...args) => execFileSync('git', args, { cwd: repo, windowsHide: true });

let turns = 0;
const original = adapterRegistry.agy;
test.before(() => {
  fs.mkdirSync(repo);
  git('init', '-q');
  git('config', 'user.name', 'Fixture');
  git('config', 'user.email', 'fixture@example.invalid');
  fs.writeFileSync(path.join(repo, 'check.js'), `require('node:fs').writeFileSync(${JSON.stringify(checkRan)}, '');\n`);
  git('add', '.');
  git('commit', '-qm', 'base');
  fs.writeFileSync(path.join(repo, 'a.js'), 'module.exports = 1;\n');
  adapterRegistry.agy = {
    id: 'agy',
    name: 'fixture',
    probe: async () => ({ id: 'agy', installed: true, executionSupported: true, config: { defaultModel: 'fixture-model' } }),
    listModels: async () => ({
      source: 'agy',
      models: [{ id: 'asked-model', displayName: 'Asked model', default: false, reasoningEffort: false }],
    }),
    execute: async () => {
      turns++;
      return { status: 'completed', isError: false, output: 'OK', truncated: false, continuationAvailable: false };
    },
  };
});
test.after(() => {
  adapterRegistry.agy = original;
  fs.rmSync(tempDir, { recursive: true, force: true });
});

const forms = {
  'model approval': { name: 'consult', arguments: { proposal: 'Question?', model: 'asked-model' } },
  'host execution consent': { name: 'consult', arguments: { proposal: 'Question?' }, needsHostConsent: true },
  'checks of a review': { name: 'review', arguments: { checks: ['node check.js'] } },
  'checks of a delegation': {
    name: 'delegate',
    arguments: { task: 'Change it', backend: 'agy', loop: true, checks: ['node check.js'], mode: 'sync' },
  },
};

/**
 * Calls the form's tool once and returns the error of the result.
 * @param form - An entry of `forms`, or an object of the same shape.
 * @param options - `answer` plays the client's part once the form is shown; `spentMs` is taken from
 * the budget before the form, so the request's own timer ends before the budget's does; with
 * `hostFormMs` the user first approves the host execution form after that time.
 */
async function call(form, { timeoutMs = 60_000, spentMs = 0, hostFormMs, answer = () => new Promise(() => {}) } = {}) {
  const hostFormFirst = hostFormMs !== undefined;
  fs.rmSync(getConfigFile(), { force: true });
  await saveConfig({
    defaultBackend: 'agy',
    routing: { strategy: 'fixed', allowedBackends: ['agy'] },
    governance: { models: { ask: ['asked-model'] } },
    ...(form.needsHostConsent || hostFormFirst ? {} : { hostExecution: 'accepted' }),
  });
  let now = 10_000;
  const server = createServer({ clock: () => now });
  const client = new Client({ name: 'form-client', version: '1' }, { capabilities: { roots: {}, elicitation: { form: {} } } });
  const abort = new AbortController();
  let asked = 0;
  client.setRequestHandler(ListRootsRequestSchema, async () => {
    now += spentMs;
    return { roots: [{ uri: pathToFileURL(repo).href }] };
  });
  client.setRequestHandler(ElicitRequestSchema, async () => {
    asked++;
    if (hostFormFirst && asked === 1) {
      now += hostFormMs;
      return approve;
    }
    return answer({ abort: () => abort.abort(), passTime: ms => (now += ms) });
  });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  const turnsBefore = turns;
  try {
    // The SDK sends no response for a cancelled request, so the handler is called directly.
    const result = await server._requestHandlers.get('tools/call')(
      { method: 'tools/call', params: { name: form.name, arguments: { ...form.arguments, timeout_ms: timeoutMs } } },
      { signal: abort.signal },
    );
    assert.equal(asked, hostFormFirst ? 2 : 1, 'each form was shown once');
    assert.equal(turns, turnsBefore, 'no turn started');
    assert.equal(fs.existsSync(checkRan), false, 'no check ran');
    if (form.needsHostConsent) assert.notEqual(loadConfig().hostExecution, 'accepted', 'no consent was recorded');
    assert.equal(result.isError, true);
    return readResult(result).error;
  } finally {
    await client.close();
    await server.close();
  }
}

const approve = { action: 'accept', content: { approve: true } };

for (const [title, form] of Object.entries(forms)) {
  test(`${title}: the call's time ends while the form is open`, async () => {
    const error = await call(form, { timeoutMs: 5_000 });
    assert.equal(error.code, 'TIMEOUT', error.message);
  });

  test(`${title}: the request's own timer ends before the budget's`, async () => {
    // 60000 ms less the 3000 ms teardown allowance leaves 2000 ms for the request.
    const error = await call(form, { spentMs: 55_000 });
    assert.equal(error.code, 'TIMEOUT', error.message);
  });

  test(`${title}: the caller cancels while the form is open`, async () => {
    const error = await call(form, {
      answer: ({ abort }) => {
        abort();
        return new Promise(() => {});
      },
    });
    assert.equal(error.code, 'ABORTED', error.message);
  });

  test(`${title}: the client fails the request`, async () => {
    const error = await call(form, {
      answer: () => {
        throw new Error('no window to show it in');
      },
    });
    assert.equal(error.code, 'POLICY_DENIED', error.message);
    assert.match(error.message, /failed: .*no window to show it in/);
  });

  test(`${title}: an approval after the deadline starts nothing`, async () => {
    const error = await call(form, {
      answer: ({ passTime }) => {
        passTime(120_000);
        return approve;
      },
    });
    assert.equal(error.code, 'TIMEOUT', error.message);
  });

  test(`${title}: an approval after the caller cancelled starts nothing`, async () => {
    const error = await call(form, {
      answer: ({ abort }) => {
        abort();
        return approve;
      },
    });
    assert.equal(error.code, 'ABORTED', error.message);
  });
}

test("checks of an async review: the task's time, cut by its root, ends while the form is open", async () => {
  const { rootHandle } = await createRoot({ maxMinutes: 1, graceMinutes: 0 });
  const taskHandle = `task_${'a'.repeat(32)}`;
  const sessionHandle = 'syn_sess_spent_root';
  await reserveRootTask(rootHandle, { taskHandle });
  await bindRootTask(rootHandle, taskHandle, sessionHandle);
  // Leaves 5000 of the root's 60000 ms to a task that continues the session.
  await endRootTask(rootHandle, taskHandle, 55_000);

  let stillOpen;
  try {
    const error = await call(
      { name: 'review', arguments: { checks: ['node check.js'], mode: 'async', session_handle: sessionHandle } },
      {
        timeoutMs: 60_000,
        // The call's own end is a TIMEOUT too: a form open long past the task's time is cancelled, which reads as ABORTED.
        answer: ({ abort }) =>
          new Promise(() => {
            stillOpen = setTimeout(abort, 20_000);
          }),
      },
    );
    assert.equal(error.code, 'TIMEOUT', error.message);
  } finally {
    clearTimeout(stillOpen);
  }
});

for (const title of ['model approval', 'checks of a review', 'checks of a delegation']) {
  test(`${title}, async: an approval between the end of the call's time and of its task's starts nothing`, async () => {
    const form = forms[title];
    const error = await call(
      { ...form, arguments: { ...form.arguments, mode: 'async' } },
      {
        // The call may run until 57000 of its 60000 ms. The task starts at 46000 with the 14000 ms left, of
        // which it keeps 2800 ms for its teardown, so it may run until 57200. Only the clock passes that
        // time; the task's real timer leaves the Git work before the form 11200 ms.
        hostFormMs: 46_000,
        answer: ({ passTime }) => {
          passTime(11_100);
          return approve;
        },
      },
    );
    assert.equal(error.code, 'TIMEOUT', error.message);
  });
}

for (const [title, notStarted] of [
  ['checks of a review', 'No model turn started.'],
  ['checks of a delegation', 'No worker started.'],
]) {
  for (const reason of ['no window to show it in', 'no window to show it in.']) {
    test(`${title}: the client fails the request with "${reason}"`, async () => {
      const error = await call(forms[title], {
        answer: () => {
          throw new Error(reason);
        },
      });
      assert.equal(error.code, 'POLICY_DENIED', error.message);
      const remedy = error.message.split('no window to show it in')[1];
      assert.match(remedy, /^\. Tell the user: .* You cannot approve them\. No [a-z ]+ started\.$/);
      assert.ok(remedy.endsWith(notStarted), remedy);
    });
  }
}
