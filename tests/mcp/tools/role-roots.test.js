'use strict';

require('../../helpers/open-state.cjs');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { changedRepo, finishedTask, useTaskDirectory, withEnvironment } = require('../../helpers/task-case.cjs');

// #505: a consult and a review join a root as a delegate does.

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent8-role-roots-'));
useTaskDirectory(tempDir);
process.env.CODEX_PATH = path.resolve(__dirname, '../../fixtures/codex-cli/codex.cjs');

const { handleConsult } = require('../../../src/mcp/tools/consult.tool.ts');
const { handleReview } = require('../../../src/mcp/tools/review.tool.ts');
const { handleDelegate } = require('../../../src/mcp/tools/delegate.tool.ts');
const { handleSession, handleCancelSession } = require('../../../src/mcp/tools/session.tool.ts');
const { saveConfig, loadConfig } = require('../../../src/config.ts');
const { stopActiveDelegations } = require('../../../src/execution/delegation.ts');
require('../../../src/execution/controller.ts').composeExecutionCancellation();
const { createRoot, readRoot } = require('../../../src/sessions/roots.ts');
const { readTask } = require('../../../src/sessions/tasks.ts');

test.beforeEach(() => saveConfig({ defaultBackend: 'codex', rootLimits: {}, routing: { strategy: 'fixed', allowedBackends: ['codex'] } }));

test.after(async () => {
  await stopActiveDelegations();
  fs.rmSync(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

const approve = { askConsent: async () => ({ approved: true, remember: false }) };
const CALLS = {
  consult: (args, repo, options = approve) => handleConsult('consult', { task: 'Is it right?', ...args }, repo, null, null, options),
  review: (args, repo, options = approve) => handleReview('review', { task: 'Check the constant.', ...args }, repo, null, null, options),
  delegate: (args, repo, options = approve) => handleDelegate({ task: 'Change a file', ...args }, repo, null, null, options),
};
const ROLES = Object.keys(CALLS);
const code = expected => err => err.code === expected;

let repos = 0;
const fixtureRepo = () => changedRepo(path.join(tempDir, `repo-${++repos}`));

/** What a start answers; the text is kept beside the handles. */
function started(result) {
  assert.ok(result.structuredContent, result.content[0].text);
  return { ...result.structuredContent, text: result.content[0].text };
}

for (const role of ['consult', 'review']) {
  test(`a ${role} joins the root of a delegate, follows a parent and shares the limits`, async () => {
    await saveConfig({ ...loadConfig(), rootLimits: { maxCalls: 4, maxDepth: 2, maxChildren: 1 } });
    const repo = fixtureRepo();
    const worker = started(await CALLS.delegate({}, repo));
    await finishedTask(worker.taskHandle);
    // The limits of a root are those of its creation.
    await saveConfig({ ...loadConfig(), rootLimits: { maxCalls: 1 } });

    const joined = started(await CALLS[role]({ mode: 'async', root_handle: worker.rootHandle }, repo));
    assert.equal(joined.rootHandle, worker.rootHandle);
    assert.equal(joined.parentTask, undefined);
    assert.match(joined.text, /For more tasks under the same limits pass root_handle; session with action cancel and root_handle/);
    assert.doesNotMatch(joined.text, /worker/i);
    assert.match(worker.text, /For more tasks .* A worker finishing does not accept the work/);
    await finishedTask(joined.taskHandle);

    const child = started(await CALLS[role]({ mode: 'async', task: 'A child', parent_task: worker.taskHandle }, repo));
    assert.equal(child.rootHandle, worker.rootHandle, 'a parent names its root');
    assert.equal(child.parentTask, worker.taskHandle);
    assert.equal((await finishedTask(child.taskHandle)).depth, 2);
    const refused = args => assert.rejects(CALLS[role]({ mode: 'async', task: 'Refused', ...args }, repo), code('ROOT_LIMIT'));
    await refused({ parent_task: child.taskHandle });
    await refused({ parent_task: worker.taskHandle });
    assert.equal(readRoot(worker.rootHandle).calls, 3, 'a refusal is not charged');

    const last = started(await CALLS[role]({ mode: 'async', task: 'The last call', root_handle: worker.rootHandle }, repo));
    await finishedTask(last.taskHandle);
    await refused({ root_handle: worker.rootHandle });

    const report = await handleSession({ action: 'root', root_handle: worker.rootHandle }, repo);
    assert.deepEqual(
      report.structuredContent.tasks.map(task => [task.taskHandle, task.state]),
      [worker, joined, child, last].map(task => [task.taskHandle, 'completed']),
    );
  });

  test(`a ${role} stays in its root when it is continued, and a root cancel stops it`, async () => {
    const repo = fixtureRepo();
    const other = await createRoot();
    const first = started(await CALLS[role]({ mode: 'async' }, repo));
    const { sessionHandle } = await finishedTask(first.taskHandle);
    for (const args of [
      { session_handle: sessionHandle, root_handle: other.rootHandle },
      { parent_task: first.taskHandle, root_handle: other.rootHandle },
    ]) {
      await assert.rejects(CALLS[role]({ mode: 'async', ...args }, repo), code('INPUT_LIMIT'));
    }
    await assert.rejects(CALLS[role]({ mode: 'async', root_handle: `root_${'0'.repeat(32)}` }, repo), code('SESSION_INVALID'));

    // A message goes to its task: a root named beside it does not move the continuation.
    const send = { action: 'send', task_handle: first.taskHandle, message: 'Go on', root_handle: other.rootHandle };
    const sent = started(await handleSession(send, repo, approve));
    assert.equal(sent.rootHandle, first.rootHandle);
    await finishedTask(sent.taskHandle);

    await saveConfig({ ...loadConfig(), rootLimits: { maxConcurrent: 1 } });
    await withEnvironment({ CODEX_FIXTURE_MODE: 'interruptible' }, async () => {
      const running = started(await CALLS[role]({ mode: 'async', task: 'Runs on' }, repo));
      await assert.rejects(CALLS[role]({ mode: 'async', task: 'Too many', root_handle: running.rootHandle }, repo), code('ROOT_LIMIT'));
      const cancelled = await handleCancelSession({ root_handle: running.rootHandle });
      assert.deepEqual(cancelled.structuredContent.tasks, [{ taskHandle: running.taskHandle, state: 'cancelled' }]);
      await assert.rejects(CALLS[role]({ mode: 'async', task: 'Too late', root_handle: running.rootHandle }, repo), code('ABORTED'));
    });
  });
}

for (const role of ROLES) {
  test(`a synchronous ${role} takes no root`, async () => {
    const repo = fixtureRepo();
    const { rootHandle } = await createRoot();
    for (const args of [{ root_handle: rootHandle }, { parent_task: `task_${'0'.repeat(32)}` }]) {
      await assert.rejects(CALLS[role]({ ...args, mode: 'sync' }, repo), { code: 'INPUT_LIMIT', message: /need mode: async/ });
    }
    assert.equal(readRoot(rootHandle).calls, 0);
  });
}

test('readTask gives the parent and root that a consult was started with', async () => {
  const repo = fixtureRepo();
  const first = started(await CALLS.consult({ mode: 'async' }, repo));
  await finishedTask(first.taskHandle);
  const id = { mode: 'async', request_id: 'placed', parent_task: first.taskHandle };
  const placed = started(await CALLS.consult(id, repo));
  await finishedTask(placed.taskHandle);
  assert.equal(readTask(placed.taskHandle).parentTask, first.taskHandle);
  assert.equal(started(await CALLS.consult(id, repo)).taskHandle, placed.taskHandle);
  const { parent_task: _parent, ...elsewhere } = id;
  await assert.rejects(CALLS.consult(elsewhere, repo), code('INPUT_LIMIT'), 'the id stands for the place too');
});
