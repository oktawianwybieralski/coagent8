'use strict';

require('../../helpers/open-state.cjs');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  ASK_FIRST,
  ENDINGS,
  callOutOfTime,
  changedRepo,
  finishedTask,
  lastTurn,
  useTaskDirectory,
  withEnvironment,
} = require('../../helpers/task-case.cjs');

// #477: a new round of a review with `session` action `send`, for each way a turn ends on each backend.

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent8-send-review-endings-'));
useTaskDirectory(tempDir);

const { handleReview } = require('../../../src/mcp/tools/review.tool.ts');
const { handleSession, handleCancelSession } = require('../../../src/mcp/tools/session.tool.ts');
const { saveConfig } = require('../../../src/config.ts');
const { stopActiveDelegations } = require('../../../src/execution/delegation.ts');
require('../../../src/execution/controller.ts').composeExecutionCancellation();
const { getSession } = require('../../../src/sessions/session.ts');

test.after(async () => {
  await stopActiveDelegations();
  fs.rmSync(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

test.before(() =>
  saveConfig({ defaultBackend: 'codex', routing: { strategy: 'fixed', allowedBackends: ['codex', 'claude', 'agy'] }, ...ASK_FIRST }),
);

const approve = { askConsent: async () => ({ approved: true, remember: false }) };
let repos = 0;
/** The handle of the task a call started. */
function started(result) {
  assert.ok(result.structuredContent, result.content[0].text);
  return result.structuredContent.taskHandle;
}

for (const [backend, endings] of Object.entries(ENDINGS)) {
  for (const [state, variables] of Object.entries(endings)) {
    test(`a ${state} review on ${backend} gets a new round`, async () => {
      const repo = changedRepo(path.join(tempDir, `repo-${++repos}`));
      const first = await withEnvironment(variables, async () => {
        const args = {
          instructions: 'Check the constant.',
          backend,
          mode: 'async',
        };
        const late = state === 'timed_out' ? callOutOfTime() : undefined;
        const handle = started(await handleReview('review', { ...args, ...late?.args }, repo, null, null, late?.options ?? approve));
        if (state === 'cancelled') await handleCancelSession({ task_handle: handle, workspace_path: repo });
        return finishedTask(handle);
      });
      assert.equal(first.state, state, first.result?.text);
      const native = getSession(first.sessionHandle)?.threadId ?? undefined;
      const message = { action: 'send', task_handle: first.taskHandle, message: 'Look at the callers too.' };
      const next = await finishedTask(started(await handleSession(message, repo, approve)));
      assert.equal(next.state, 'completed', next.result.text);
      assert.equal(next.role, 'review');
      assert.equal(next.continues, first.taskHandle);
      const { prompt, resumed } = lastTurn(backend);
      for (const text of ['Review this change: ', 'Check the constant.', 'Look at the callers too.'])
        assert.ok(prompt.includes(text), text);
      // A session of Claude Code or agy belongs to the directory of the earlier copy.
      assert.equal(resumed, backend === 'codex' ? native : undefined);
    });
  }
}
