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

// #477: `session` action `send` continues an ended asynchronous consult.

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent8-send-consult-'));
useTaskDirectory(tempDir);

const { handleConsult } = require('../../../src/mcp/tools/consult.tool.ts');
const { handleSession, handleCancelSession } = require('../../../src/mcp/tools/session.tool.ts');
const { saveConfig } = require('../../../src/config.ts');
const { stopActiveDelegations } = require('../../../src/execution/delegation.ts');
require('../../../src/execution/controller.ts').composeExecutionCancellation();
const { createTaskHandle, finishedTaskText, readTask, writeTask } = require('../../../src/sessions/tasks.ts');
const { DEFAULT_SESSION_TTL_MS, getSession } = require('../../../src/sessions/session.ts');
const { editRecord } = require('../../helpers/records.cjs');

test.after(async () => {
  await stopActiveDelegations();
  fs.rmSync(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

test.beforeEach(() =>
  saveConfig({ defaultBackend: 'codex', routing: { strategy: 'fixed', allowedBackends: ['codex', 'claude', 'agy'] }, ...ASK_FIRST }),
);

const approve = { askConsent: async () => ({ approved: true, remember: false }) };
const QUESTION = {
  proposal: 'Which cache fits here?',
  specific_questions: 'What does it cost?',
  context_files: ['a.ts'],
  task_type: 'architecture',
};
let repos = 0;
const newRepo = () => changedRepo(path.join(tempDir, `repo-${++repos}`));

async function ask(repo, args = {}, options = approve) {
  const started = await handleConsult('consult', { ...QUESTION, backend: 'codex', mode: 'async', ...args }, repo, null, null, options);
  assert.ok(started.structuredContent, started.content[0].text);
  return started.structuredContent.taskHandle;
}
const send = (task, repo, message = 'Go on', more = {}) =>
  handleSession({ action: 'send', task_handle: task.taskHandle, message, ...more }, repo, approve);
async function sent(task, repo, message, more) {
  const started = await send(task, repo, message, more);
  assert.ok(started.structuredContent, started.content[0].text);
  return finishedTask(started.structuredContent.taskHandle);
}
const expire = task =>
  editRecord(task.sessionHandle, record => {
    record.lastUsedAt = new Date(Date.now() - DEFAULT_SESSION_TTL_MS - 60_000).toISOString();
  });

for (const [backend, endings] of Object.entries(ENDINGS)) {
  for (const [state, variables] of Object.entries(endings)) {
    test(`a ${state} consult on ${backend} goes on in a linked task`, async () => {
      const repo = newRepo();
      const first = await withEnvironment(variables, async () => {
        const late = state === 'timed_out' ? callOutOfTime() : undefined;
        const handle = await ask(repo, { backend, ...late?.args }, late?.options);
        if (state === 'cancelled') await handleCancelSession({ task_handle: handle, workspace_path: repo });
        return finishedTask(handle);
      });
      assert.equal(first.state, state, first.result?.text);
      const native = getSession(first.sessionHandle)?.threadId ?? undefined;
      const next = await sent(first, repo, 'And the second option?');
      assert.equal(next.state, 'completed', next.result.text);
      assert.equal(next.role, 'consult');
      assert.equal(next.continues, first.taskHandle);
      assert.equal(readTask(first.taskHandle).continuedBy, next.taskHandle);
      assert.equal(next.rootHandle, first.rootHandle);
      assert.equal(next.backend, backend);
      const { prompt, resumed } = lastTurn(backend);
      assert.match(prompt, /And the second option\?/);
      assert.doesNotMatch(prompt, /DELEGATED CODE CHANGE/);
      assert.equal(resumed, native);
      // What the CLI's session holds is not repeated; without one the question is.
      assert.equal(prompt.includes(QUESTION.proposal), !native);
      if (native) assert.equal(next.sessionHandle, first.sessionHandle);
    });
  }
}

test("an expired consult goes on in the CLI's own session, a closed one in a new session with the whole question", async () => {
  const repo = newRepo();
  const first = await finishedTask(await ask(repo));
  const native = getSession(first.sessionHandle).threadId;
  assert.equal(first.nativeSessionId, native);
  expire(first);
  const second = await sent(first, repo, 'First follow-up');
  assert.notEqual(second.sessionHandle, first.sessionHandle);
  assert.equal(getSession(second.sessionHandle).role, 'consult');
  assert.equal(lastTurn('codex').resumed, native);

  await handleSession({ action: 'close', session_handle: second.sessionHandle }, repo);
  const third = await sent(second, repo, 'Second follow-up');
  assert.equal(third.state, 'completed', third.result.text);
  const { prompt, resumed } = lastTurn('codex');
  assert.equal(resumed, undefined);
  for (const text of [...Object.values(QUESTION).flat().slice(0, 3), 'First follow-up', 'Second follow-up', 'ARCHITECTURAL']) {
    assert.ok(prompt.includes(text), `the prompt has: ${text}`);
  }
  assert.doesNotMatch(prompt, /git status/, 'a consult made no changes to inspect');
  assert.match(prompt, /You can read files, run commands/, 'the guidance the question got');
});

test('a follow-up by session_handle keeps the first question for a later new session', async () => {
  const repo = newRepo();
  const first = await finishedTask(await ask(repo));
  const second = await finishedTask(await ask(repo, { proposal: 'And option B?', session_handle: first.sessionHandle }));
  await handleSession({ action: 'close', session_handle: first.sessionHandle }, repo);
  await sent(second, repo, 'Go on');
  const { prompt } = lastTurn('codex');
  for (const text of [QUESTION.proposal, 'And option B?', 'Go on']) assert.ok(prompt.includes(text), text);
});

test('the model, effort, price limit and timeout of a consult stay, and a repeated request_id starts nothing', async () => {
  const repo = newRepo();
  const first = await finishedTask(
    await ask(repo, { model: 'gpt-6.1-sol', reasoning_effort: 'high', output_price_below: 1000, timeout_ms: 600_000 }),
  );
  const next = await sent(first, repo, 'Go on', { request_id: 'once' });
  assert.equal(next.model, 'gpt-6.1-sol');
  assert.equal(next.reasoningEffort, 'high');
  assert.equal(next.outputPriceBelow, 1000);
  assert.equal(next.requestedTimeoutMs, 600_000);
  const again = await send(first, repo, 'Go on', { request_id: 'once' });
  assert.equal(again.structuredContent.taskHandle, next.taskHandle);
  assert.match(again.content[0].text, /^Consult already finished\./);
  await assert.rejects(send(first, repo, 'Other'), err => err.code === 'SESSION_BUSY' && err.message.includes(next.taskHandle));
});

test('a running consult answers SESSION_BUSY and takes the message once it has ended', async () => {
  const repo = newRepo();
  await withEnvironment({ CODEX_FIXTURE_MODE: 'interruptible' }, async () => {
    const task = readTask(await ask(repo));
    await assert.rejects(
      send(task, repo),
      err => err.code === 'SESSION_BUSY' && /send it again once the task has ended/i.test(err.message),
    );
    await handleCancelSession({ task_handle: task.taskHandle, workspace_path: repo });
    assert.doesNotMatch((await finishedTask(task.taskHandle)).result.text, /not delivered/);
  });
});

test('a consult record without its question is refused with the way out, and its notice does not promise send', async () => {
  const repo = newRepo();
  const done = await finishedTask(await ask(repo));
  const { originalTask: _question, ...rest } = done;
  const old = { ...rest, taskHandle: createTaskHandle(), state: 'rate_limited' };
  await writeTask(old);
  await assert.rejects(
    send(old, repo),
    err =>
      err.code === 'INPUT_LIMIT' &&
      err.message.includes(`Call consult again`) &&
      err.message.includes(`session_handle=${done.sessionHandle}`),
  );
  assert.match(finishedTaskText(old), new RegExp(`call consult again with session_handle=${done.sessionHandle}`));
  assert.match(finishedTaskText({ ...done, state: 'rate_limited' }), new RegExp(`action "send", task_handle=${done.taskHandle}`));
  assert.match(finishedTaskText({ ...done, state: 'interrupted' }), new RegExp(`action "send", task_handle=${done.taskHandle}`));
});

test('the question is hidden from action task and removed by delete_history', async () => {
  const repo = newRepo();
  const done = await finishedTask(await ask(repo));
  const shown = await handleSession({ action: 'task', task_handle: done.taskHandle }, repo);
  assert.ok(!JSON.stringify(shown.structuredContent).includes(QUESTION.proposal));
  await handleSession({ action: 'close', session_handle: done.sessionHandle, delete_history: true }, repo);
  assert.equal(readTask(done.taskHandle).originalTask, undefined);
  await assert.rejects(send(done, repo), err => err.code === 'INPUT_LIMIT');
});
