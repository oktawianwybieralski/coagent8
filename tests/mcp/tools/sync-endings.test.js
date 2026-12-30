'use strict';

require('../../helpers/open-state.cjs');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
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
const { awaitBeforeCallSettles, until } = require('../../helpers/wait.cjs');

// #505: how a stopped synchronous call says to go on, and the limit of a stored request, in every role.

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent8-sync-endings-'));
useTaskDirectory(tempDir);
process.env.CODEX_PATH = path.resolve(__dirname, '../../fixtures/codex-cli/codex.cjs');

const { handleConsult } = require('../../../src/mcp/tools/consult.tool.ts');
const { handleReview } = require('../../../src/mcp/tools/review.tool.ts');
const { handleDelegate } = require('../../../src/mcp/tools/delegate.tool.ts');
const { formatSyncResult } = require('../../../src/mcp/result.ts');
const { createServer } = require('../../../src/mcp/server.ts');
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

const ADVICE = {
  consult: 'To continue: call consult again with this session_handle and a task that says how to go on.',
  review: 'To continue: call review again with this session_handle and whichever of target, task, checks and reviewer_checks you passed.',
  delegate:
    'To continue: call delegate again with this session_handle, a task that says how to go on, and whichever of scope, checks and loop you passed.',
};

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
    advice: /^To continue: .*$/m.exec(text)?.[0] ?? null,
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
      assert.equal(result.advice, state !== 'completed' && result.continuationAvailable ? ADVICE[role] : null, result.text);
      // A sign-in error can come before there is a thread; the other endings leave one.
      if (state !== 'failed') assert.equal(result.continuationAvailable, true, result.text);
      if (state === 'completed' || !result.advice) return;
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
  const advice = changed => readEnding(formatSyncResult({ ...outcome, ...changed }, 'consult')).advice;
  assert.equal(advice({}), ADVICE.consult);
  assert.equal(advice({ sessionHandle: null }), null);
  assert.equal(advice({ result: { ...outcome.result, continuationAvailable: false } }), null);
});

test('the call a stopped review of a range describes resumes the review of that range', async t => {
  const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
  const { InMemoryTransport } = require('@modelcontextprotocol/sdk/inMemory.js');
  // This client shows no approval form, so no model may need one.
  await saveConfig({ governance: { models: { allow: [], deny: [], ask: [] } } });
  const repo = fixtureRepo();
  const git = (...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8', stdio: 'pipe', windowsHide: true }).trim();
  git('commit', '-qam', 'change');
  // The default target would review this instead of the range.
  fs.writeFileSync(path.join(repo, 'b.ts'), 'export const b = 1;\n');
  const [base, head] = [git('rev-parse', 'HEAD~1'), git('rev-parse', 'HEAD')];

  const server = createServer();
  const client = new Client({ name: 'resume-client', version: '1' });
  t.after(async () => {
    await client.close();
    await server.close();
  });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  const passed = { mode: 'sync', target: `${base}..${head}`, task: 'Check the constant.', workspace_path: repo };
  const review = args => client.callTool({ name: 'review', arguments: args });
  const reviewed = () => lastTurn('codex').prompt.match(/^Review this change: .*$|^ {2}git .*$/gm);

  const stopped = await withEnvironment(ENDINGS.codex.rate_limited, async () => readEnding(await review(passed)));
  assert.equal(stopped.advice, ADVICE.review, stopped.text);
  const first = reviewed();
  assert.ok(first.join('\n').includes(base), first.join('\n'));

  const resumed = readEnding(await review({ ...passed, session_handle: stopped.sessionHandle }));
  assert.equal(resumed.error, null, resumed.text);
  assert.equal(resumed.sessionHandle, stopped.sessionHandle);
  assert.deepEqual(reviewed(), first);
});
