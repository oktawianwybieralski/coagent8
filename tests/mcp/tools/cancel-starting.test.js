'use strict';

require('../../helpers/open-state.cjs');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { ASK_FIRST, changedRepo, finishedTask, useTaskDirectory } = require('../../helpers/task-case.cjs');

// #507: a cancel by `task_handle` while the user's approval holds the start of the task back.

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent8-cancel-starting-'));
useTaskDirectory(tempDir);

const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { InMemoryTransport } = require('@modelcontextprotocol/sdk/inMemory.js');
const { ElicitRequestSchema } = require('@modelcontextprotocol/sdk/types.js');
const { createServer } = require('../../../src/mcp/server.ts');
const { saveConfig } = require('../../../src/config.ts');
const { stopActiveDelegations } = require('../../../src/execution/delegation.ts');
require('../../../src/execution/controller.ts').composeExecutionCancellation();

test.after(async () => {
  await stopActiveDelegations();
  fs.rmSync(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

test('a cancel while a consent form is open closes the form and frees the writer, the root and the continued task', async t => {
  await saveConfig({ defaultBackend: 'codex', routing: { strategy: 'fixed', allowedBackends: ['codex'] }, ...ASK_FIRST });
  const repo = changedRepo(path.join(tempDir, 'repo'));
  const server = createServer();
  const client = new Client({ name: 'cancel-starting', version: '1' }, { capabilities: { elicitation: {} } });
  let onForm = async () => ({ action: 'accept', content: { approve: true } });
  client.setRequestHandler(ElicitRequestSchema, (_request, extra) => onForm(extra));
  const [ours, theirs] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(theirs), client.connect(ours)]);
  t.after(async () => {
    await client.close();
    await server.close();
  });
  const call = async (name, args) => client.callTool({ name, arguments: { workspace_path: repo, ...args } });
  const session = args => call('session', args);

  const { taskHandle: first, rootHandle } = (await call('delegate', { task: 'Change a.ts', backend: 'codex' })).structuredContent;
  assert.equal((await finishedTask(first)).state, 'completed');
  const rootNow = async () => (await session({ action: 'root', root_handle: rootHandle })).structuredContent;
  const continuedBy = async () => (await session({ action: 'task', task_handle: first })).structuredContent.continuedBy;
  const before = await rootNow();

  const approveForm = onForm;
  const opened = Promise.withResolvers();
  const closed = Promise.withResolvers();
  onForm = ({ signal }) =>
    new Promise(resolve => {
      signal.addEventListener('abort', () => {
        closed.resolve();
        resolve({ action: 'cancel' });
      });
      opened.resolve();
    });
  const message = { action: 'send', task_handle: first, message: 'Go on' };
  const sent = session(message);
  await opened.promise;
  const starting = (await rootNow()).tasks.find(task => task.state === 'starting').taskHandle;
  assert.equal(await continuedBy(), starting);

  const { structuredContent: cancelled } = await session({ action: 'cancel', task_handle: starting });
  assert.deepEqual([cancelled.cancelled, cancelled.state], [true, 'not_started'], cancelled.message);
  await closed.promise;
  const after = await rootNow();
  assert.deepEqual([after.calls, after.tasks], [before.calls, before.tasks]);
  assert.equal(await continuedBy(), undefined);
  const refused = await sent;
  assert.equal(refused.isError, true);
  assert.match(refused.content[0].text, /cancelled/);

  // The same message starts at once: neither the writer nor the claim on the earlier task is held.
  onForm = approveForm;
  const again = await session(message);
  assert.ok(again.structuredContent?.taskHandle, again.content[0].text);
  assert.equal((await finishedTask(again.structuredContent.taskHandle)).state, 'completed');
});
