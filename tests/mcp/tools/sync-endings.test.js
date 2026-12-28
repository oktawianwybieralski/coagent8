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
  useTaskDirectory,
  withEnvironment,
} = require('../../helpers/task-case.cjs');
const { readResult } = require('../../helpers/result.cjs');
const { awaitBeforeCallSettles, until } = require('../../helpers/wait.cjs');

// #505: how a stopped synchronous call says to go on, and the limit of a stored request, in every role.

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent8-sync-endings-'));
useTaskDirectory(tempDir);
process.env.CODEX_PATH = path.resolve(__dirname, '../../fixtures/codex-cli/codex.cjs');

const { handleConsult } = require('../../../src/mcp/tools/consult.tool.ts');
const { handleReview } = require('../../../src/mcp/tools/review.tool.ts');
const { handleDelegate } = require('../../../src/mcp/tools/delegate.tool.ts');
const { formatSyncResult } = require('../../../src/mcp/result.ts');
const { saveConfig } = require('../../../src/config.ts');
const { stopActiveDelegations } = require('../../../src/execution/delegation.ts');
require('../../../src/execution/controller.ts').composeExecutionCancellation();
const { MAX_STORED_TASK_BYTES } = require('../../../src/sessions/tasks.ts');

test.beforeEach(() =>
  saveConfig({ defaultBackend: 'codex', rootLimits: {}, routing: { strategy: 'fixed', allowedBackends: ['codex'] }, ...ASK_FIRST }),
);

test.after(async () => {
  await stopActiveDelegations();
  fs.rmSync(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

const approve = { askConsent: async () => ({ approved: true, remember: false }) };
const CALLS = {
  consult: (args, repo, { signal = null, ...options } = approve) =>
    handleConsult('consult', { task: 'Is it right?', ...args }, repo, signal, null, options),
  review: (args, repo, { signal = null, ...options } = approve) =>
    handleReview('review', { task: 'Check the constant.', ...args }, repo, signal, null, options),
  delegate: (args, repo, { signal = null, ...options } = approve) =>
    handleDelegate({ task: 'Change a file', ...args }, repo, signal, null, options),
};
const ROLES = Object.keys(CALLS);

let repos = 0;
const fixtureRepo = () => changedRepo(path.join(tempDir, `repo-${++repos}`));

/** What a start answers; the text is kept beside the handles. */
function started(result) {
  assert.ok(result.structuredContent, result.content[0].text);
  return { ...result.structuredContent, text: result.content[0].text };
}

/** How a call ended, from its text: a delegate's has a block of changes, which `readResult` does not take. */
function readEnding(result) {
  const { text } = result.content[0];
  const [, sessionHandle, state] = /session_handle=(\S+) \((?:turn \d+, )?(ready|finished)/.exec(text) ?? [];
  return {
    text,
    error: /^Error \[([A-Z_]+)/.exec(text)?.[1] ?? null,
    sessionHandle,
    continuationAvailable: state === 'ready',
    continueWith: /^To continue: call (\w+) again with this session_handle\.$/m.exec(text)?.[1] ?? null,
  };
}

for (const role of ROLES) {
  for (const [state, variables] of Object.entries(ENDINGS.codex)) {
    // Every ending once, and in each role that one is told and one is not.
    if (role !== 'consult' && state !== 'completed' && state !== 'rate_limited') continue;
    test(`a ${state} synchronous ${role} says how its session goes on only when it stopped`, async () => {
      const repo = fixtureRepo();
      const turnLog = path.join(tempDir, `turns-${repos}.jsonl`);
      const late = state === 'timed_out' ? callOutOfTime() : undefined;
      const controller = new AbortController();
      const result = await withEnvironment({ ...variables, CODEX_FIXTURE_TURN_LOG: turnLog }, async () => {
        const options = { ...(late?.options ?? approve), signal: controller.signal };
        const call = CALLS[role]({ mode: 'sync', ...late?.args }, repo, options);
        if (state === 'cancelled') {
          const isRunning = until(() => fs.existsSync(turnLog), 30_000, 'the turn');
          await awaitBeforeCallSettles(isRunning, call, 'the turn');
          controller.abort();
        }
        return readEnding(await call);
      });
      assert.equal(result.error === null, state === 'completed', result.text);
      assert.equal(result.continueWith, state !== 'completed' && result.continuationAvailable ? role : null, result.text);
      // A sign-in error can come before there is a thread; the other endings leave one.
      if (state !== 'failed') assert.equal(result.continuationAvailable, true, result.text);
      if (state === 'completed' || !result.continueWith) return;
      const next = readEnding(await CALLS[role]({ mode: 'sync', session_handle: result.sessionHandle }, repo));
      assert.equal(next.error, null, next.text);
      assert.equal(next.sessionHandle, result.sessionHandle);
    });
  }

  test(`the stored result of a stopped ${role} task does not ask for the same call again`, async () => {
    const repo = fixtureRepo();
    const { text, state } = await withEnvironment(ENDINGS.codex.rate_limited, async () => {
      const task = await finishedTask(started(await CALLS[role]({ mode: 'async' }, repo)).taskHandle);
      return { text: task.result.text, state: task.state };
    });
    assert.equal(state, 'rate_limited');
    assert.match(text, /session_handle=\S+ \(ready\)/);
    assert.doesNotMatch(text, /To continue: call/);
  });

  test(`a request over 256 KiB is refused for an asynchronous ${role} only`, async () => {
    const repo = fixtureRepo();
    const task = 'x'.repeat(MAX_STORED_TASK_BYTES + 1);
    await assert.rejects(CALLS[role]({ mode: 'async', task }, repo), {
      code: 'INPUT_LIMIT',
      message: /^task exceeds the 262144 byte limit/,
    });
    const result = readEnding(await CALLS[role]({ mode: 'sync', task }, repo));
    assert.equal(result.error, null, result.text.slice(0, 500));
  });
}

test('a stopped call whose session cannot go on names no way to continue it', () => {
  const outcome = {
    isError: true,
    provider: 'codex',
    result: {
      status: 'failed',
      isError: true,
      output: '',
      truncated: false,
      continuationAvailable: true,
      error: { code: 'PROCESS_ERROR', message: 'stopped', retryable: false },
    },
    sessionHandle: 'syn_sess_0000000000000000',
    meta: { turn: 1, toolCount: 0, durationMs: 1, historyAvailable: true },
    warnings: [],
  };
  const continueWith = changed => readResult(formatSyncResult({ ...outcome, ...changed }, 'consult')).continueWith;
  assert.equal(continueWith({}), 'consult');
  assert.equal(continueWith({ sessionHandle: null }), null);
  assert.equal(continueWith({ result: { ...outcome.result, continuationAvailable: false } }), null);
});
