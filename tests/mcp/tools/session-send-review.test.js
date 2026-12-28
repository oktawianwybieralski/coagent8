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
  changedRepo,
  finishedTask,
  lastTurn,
  useTaskDirectory,
  withEnvironment,
} = require('../../helpers/task-case.cjs');

// #477: `session` action `send` starts a new round of an ended asynchronous review.

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent8-send-review-'));
useTaskDirectory(tempDir);
process.env.CODEX_FIXTURE_REPLIES = path.join(tempDir, 'replies.json');

const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { InMemoryTransport } = require('@modelcontextprotocol/sdk/inMemory.js');
const { ElicitRequestSchema } = require('@modelcontextprotocol/sdk/types.js');
const { handleReview } = require('../../../src/mcp/tools/review.tool.ts');
const { handleSession, handleCancelSession } = require('../../../src/mcp/tools/session.tool.ts');
const { createServer } = require('../../../src/mcp/server.ts');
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

const CONFIG = { defaultBackend: 'codex', allowedChecks: [], routing: { strategy: 'fixed', allowedBackends: ['codex', 'claude', 'agy'] } };
const approve = { askConsent: async () => ({ approved: true, remember: false }) };
const replies = (...answers) => fs.writeFileSync(process.env.CODEX_FIXTURE_REPLIES, JSON.stringify(answers));
const envelope = (verdict, ...findings) =>
  ['REVIEW: 1', 'COVERAGE: COMPLETE', `VERDICT: ${verdict}`, 'Reviewed: a.ts', ...findings, 'CHECKS: not run by the reviewer'].join('\n');
const P1 = '[P1] a.ts:1\nProblem: The constant is wrong.\nEvidence: a.ts:1 says 2.\nFix: Use 3.';
const P2 = 'P2 a.ts:1\nProblem: No test covers it.\nEvidence: There is none.\nFix: Add one.';
const P3 = '[P3] a.ts:1 a nicer name';
// The gate blocks on a bracketed P1 or P2 anywhere in an answer, so the request says where a tag belongs.
const TAG_RULE =
  'Write a severity tag in brackets only at the head of a finding that is open in the change now; name anything else, such as a resolved earlier finding or a mention of severities, by file and line without its tag.';

test.beforeEach(async () => {
  await saveConfig(CONFIG);
  replies(envelope('BLOCKED', P1, P2, P3), envelope('READY'), envelope('READY'));
});

let repos = 0;
const newRepo = () => changedRepo(path.join(tempDir, `repo-${++repos}`));
async function review(repo, args = {}, options = approve) {
  const started = await handleReview(
    'review',
    { instructions: 'Check the constant.', backend: 'codex', mode: 'async', ...args },
    repo,
    null,
    null,
    options,
  );
  assert.ok(started.structuredContent, started.content[0].text);
  return started.structuredContent.taskHandle;
}
const send = (task, repo, message = 'Go on', options = approve) =>
  handleSession({ action: 'send', task_handle: task.taskHandle, message }, repo, options);
async function sent(task, repo, message, options) {
  const started = await send(task, repo, message, options);
  assert.ok(started.structuredContent, started.content[0].text);
  return finishedTask(started.structuredContent.taskHandle);
}
const node = JSON.stringify(process.execPath);
/** A check that leaves one line in `file` for each run. */
const countingCheck = file => `${node} -e "require('fs').appendFileSync(process.argv[1], 'run\\n')" ${JSON.stringify(file)}`;
const runs = file => fs.readFileSync(file, 'utf8').trim().split('\n').length;

test('a round on an unchanged tree is a new turn with the earlier P1 and P2 findings, and the earlier verdict stays', async () => {
  const repo = newRepo();
  const first = await finishedTask(await review(repo));
  assert.equal(first.review.verdict, 'BLOCKED');
  assert.ok(lastTurn('codex').prompt.includes(TAG_RULE), 'a first review says where a severity tag belongs');
  const next = await sent(first, repo, 'The constant is meant to be 2.');
  assert.doesNotMatch(next.result.text, /No model turn/);
  assert.equal(next.review.verdict, 'READY', 'the verdict of this round alone');
  assert.doesNotMatch(next.result.text, /The constant is wrong/);
  const { prompt } = lastTurn('codex');
  for (const text of [P1, P2]) assert.ok(prompt.includes(text), text);
  assert.ok(prompt.includes(first.result.text), 'the whole earlier result');
  assert.ok(prompt.includes(`Review round ${first.taskHandle}:`), 'marked as an earlier round');
  assert.ok(prompt.includes(TAG_RULE), 'a further round says where a severity tag belongs');
  assert.deepEqual(readTask(first.taskHandle).review, first.review);
  assert.deepEqual(readTask(first.taskHandle).result, first.result);
});

test('the target is collected again, and a round that judged nothing passes the earlier findings on', async () => {
  const repo = newRepo();
  const first = await finishedTask(await review(repo));
  const limited = await withEnvironment(ENDINGS.codex.rate_limited, () => sent(first, repo, 'First message'));
  assert.equal(limited.state, 'rate_limited');
  assert.equal(limited.review.verdict, 'NOT_RUN');
  assert.match(finishedTaskText(limited), new RegExp(`action "send", task_handle=${limited.taskHandle}`));
  fs.writeFileSync(path.join(repo, 'b.ts'), 'export const b = 1;\n');
  // The refused turn used no answer or one of them, so the next is set again.
  replies(envelope('READY'));
  const next = await sent(limited, repo, 'Second message');
  assert.equal(next.review.verdict, 'READY');
  assert.notEqual(next.review.snapshot, first.review.snapshot);
  const { prompt } = lastTurn('codex');
  for (const text of ['b.ts', 'First message', 'Second message', P1, P2]) assert.ok(prompt.includes(text), text);
});

for (const [name, answer, found] of [
  ['numbered findings', envelope('BLOCKED', `1. ${P1}`, `2) **[P2]** a.ts:2 no test`), ['The constant is wrong.', '**[P2]** a.ts:2']],
  ['CHECKS before a finding', `${envelope('BLOCKED')}\n${P1}\nEND_REVIEW`, ['The constant is wrong.']],
  [
    'a fenced block and a second finding, cut off',
    `${envelope('BLOCKED', P1).split('\nCHECKS')[0]}\n\`\`\`\nconst a = 3;\n\`\`\`\n[P2] a.ts:2\nProblem: No test`,
    ['The constant is wrong.', '[P2] a.ts:2'],
  ],
]) {
  test(`the next round gets an answer with ${name}`, async () => {
    const repo = newRepo();
    replies(answer);
    const first = await finishedTask(await review(repo));
    assert.equal(first.review.verdict, 'BLOCKED');
    replies(envelope('READY'));
    const next = await sent(first, repo);
    assert.equal(next.review.verdict, 'READY');
    const { prompt } = lastTurn('codex');
    for (const text of found) assert.ok(prompt.includes(text), text);
  });
}

for (const [name, spoil] of [
  ['whose reviewed state changed during the turn', { edit: true }],
  ['with incomplete input', { large: true }],
]) {
  test(`a round ${name} passes the earlier findings on`, async () => {
    await saveConfig({ ...CONFIG, ...ASK_FIRST });
    const repo = newRepo();
    replies(envelope('BLOCKED', P2));
    const first = await finishedTask(await review(repo));
    if (spoil.large) fs.writeFileSync(path.join(repo, 'large.txt'), 'line\n'.repeat(1024 * 1024));
    replies(envelope('READY'));
    const second = await sent(first, repo, 'First message', {
      // Asked after the change is collected and before the turn.
      askConsent: async () => {
        if (spoil.edit) fs.writeFileSync(path.join(repo, 'a.ts'), 'export const a = 4;\n');
        return { approved: true, remember: false };
      },
    });
    assert.equal(second.review.verdict, 'BLOCKED');
    assert.match(second.review.reason, spoil.edit ? /changed during the turn/ : /input is incomplete/);
    replies(envelope('READY'));
    await sent(second, repo, 'Second message');
    assert.ok(lastTurn('codex').prompt.includes(P2));
    assert.deepEqual([first.review.judgedWhole, second.review.judgedWhole], [true, undefined]);
  });
}

test('earlier results have a bound, and the request and the caller learn what was cut', async () => {
  const repo = newRepo();
  replies(envelope('BLOCKED', P1, 'x'.repeat(300 * 1024), P2));
  const first = await finishedTask(await review(repo));
  replies(envelope('READY'));
  const started = await send(first, repo);
  assert.match(started.content[0].text, new RegExp(`Warning: .*${first.taskHandle}.*cut`));
  await finishedTask(started.structuredContent.taskHandle);
  const { prompt } = lastTurn('codex');
  assert.ok(prompt.includes(P1));
  assert.ok(!prompt.includes('x'.repeat(128 * 1024)));
  assert.match(prompt, new RegExp(`cut here.*action "task", task_handle=${first.taskHandle}`));
});

for (const [name, answer] of [
  ['cut off', envelope('BLOCKED').split('\nCHECKS')[0]],
  ['partial', envelope('BLOCKED').replace('COMPLETE', 'PARTIAL')],
]) {
  test(`a round with a ${name} answer and no finding passes the earlier findings on`, async () => {
    await saveConfig({ ...CONFIG, review: { maxContinuations: 0 } });
    const repo = newRepo();
    replies(envelope('BLOCKED', P2));
    const first = await finishedTask(await review(repo));
    replies(answer);
    const second = await sent(first, repo, 'First message');
    assert.equal(second.review.verdict, 'BLOCKED');
    assert.doesNotMatch(second.result.text, /No test covers it/);
    replies(envelope('READY'));
    await sent(second, repo, 'Second message');
    assert.ok(lastTurn('codex').prompt.includes(P2));
  });
}

test('the recorded target and reviewer_checks are used, not the defaults', async () => {
  const repo = newRepo();
  const first = await finishedTask(await review(repo, { scope: 'HEAD', reviewer_checks: 'run' }));
  assert.deepEqual(first.reviewRequest, { target: 'HEAD', reviewerChecks: 'run' });
  const firstPrompt = lastTurn('codex').prompt;
  await sent(first, repo, 'Go on');
  const { prompt } = lastTurn('codex');
  assert.equal(prompt.split('\n')[0], firstPrompt.split('\n')[0]);
  assert.match(prompt, /CHECKS: typecheck=<PASS\|FAIL\|NOT_RUN>/);
});

test('the checks run again with the same consent, and one that fails blocks the round', async () => {
  const repo = newRepo();
  const file = path.join(tempDir, 'check-runs.txt');
  const check = countingCheck(file);
  await saveConfig({ ...CONFIG, allowedChecks: [check] });
  const first = await finishedTask(await review(repo, { checks: [check] }));
  assert.equal(runs(file), 1);
  const shown = await handleSession({ action: 'task', task_handle: first.taskHandle }, repo);
  assert.equal(shown.structuredContent.checksCount, 1);
  const next = await sent(first, repo, 'Go on');
  assert.equal(runs(file), 2);
  assert.equal(next.review.verdict, 'READY');
  assert.deepEqual(next.checks, [check]);

  // No longer allowed: the user is asked again, and nothing starts without an answer.
  await saveConfig(CONFIG);
  await assert.rejects(send(next, repo), err => err.code === 'POLICY_DENIED');
  assert.equal(runs(file), 2);
  assert.equal(readTask(next.taskHandle).continuedBy, undefined);
  const asked = [];
  const approved = await sent(next, repo, 'Go on', {
    ...approve,
    askChecks: async checks => {
      asked.push(...checks);
      return 'approved';
    },
  });
  assert.deepEqual(asked, [check]);
  assert.equal(approved.state, 'completed', approved.result.text);
  assert.equal(runs(file), 3);
});

test('the server asks for the checks of a review as such, and a refused message has a verdict line', async () => {
  const repo = newRepo();
  const check = countingCheck(path.join(tempDir, 'asked-runs.txt'));
  await saveConfig({ ...CONFIG, allowedChecks: [check] });
  const first = await finishedTask(await review(repo, { checks: [check] }));
  await saveConfig(CONFIG);
  const server = createServer();
  const client = new Client({ name: 'review-sender', version: '1' }, { capabilities: { elicitation: {} } });
  const forms = [];
  client.setRequestHandler(ElicitRequestSchema, async request => {
    forms.push(request.params.message);
    return { action: 'accept', content: { approve: !/commands/.test(request.params.message) } };
  });
  const [ours, theirs] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(theirs), client.connect(ours)]);
  try {
    const refused = await client.callTool({
      name: 'session',
      arguments: { action: 'send', task_handle: first.taskHandle, message: 'Go on', workspace_path: repo },
    });
    assert.ok(
      forms.some(form => /before the review, run these commands/.test(form)),
      forms.join('\n'),
    );
    assert.equal(refused.isError, true);
    assert.match(refused.content[0].text, /Verdict: NOT_RUN \(policy denied\)/);
  } finally {
    await client.close();
    await server.close();
  }
});

test('an expired or closed review session is replaced by a new one', async () => {
  const repo = newRepo();
  const first = await finishedTask(await review(repo));
  editRecord(first.sessionHandle, record => {
    record.lastUsedAt = new Date(Date.now() - DEFAULT_SESSION_TTL_MS - 60_000).toISOString();
  });
  const second = await sent(first, repo, 'First message');
  assert.notEqual(second.sessionHandle, first.sessionHandle);
  assert.equal(lastTurn('codex').resumed, undefined);
  await handleSession({ action: 'close', session_handle: second.sessionHandle }, repo);
  const third = await sent(second, repo, 'Second message');
  assert.equal(third.state, 'completed', third.result.text);
  const { prompt } = lastTurn('codex');
  for (const text of ['Check the constant.', 'First message', 'Second message']) assert.ok(prompt.includes(text), text);
});

test('a stopped review stores the copy its CLI session belongs to', async () => {
  const repo = newRepo();
  const first = await withEnvironment(ENDINGS.claude.cancelled, async () => {
    const handle = await review(repo, { backend: 'claude' });
    await handleCancelSession({ task_handle: handle, workspace_path: repo });
    return finishedTask(handle);
  });
  const session = getSession(first.sessionHandle);
  assert.ok(session.threadId, 'the interrupted turn left a CLI session');
  assert.ok(session.snapshotName, 'without the name a later turn in the workspace would resume it from the wrong directory');
});

test('a running review answers SESSION_BUSY; a record without its request is refused with the way out', async () => {
  const repo = newRepo();
  const done = await withEnvironment({ CODEX_FIXTURE_MODE: 'interruptible' }, async () => {
    const task = readTask(await review(repo));
    await assert.rejects(send(task, repo), err => err.code === 'SESSION_BUSY' && /once the task has ended/.test(err.message));
    await handleCancelSession({ task_handle: task.taskHandle, workspace_path: repo });
    return finishedTask(task.taskHandle);
  });
  const { originalTask: _instructions, reviewRequest: _request, ...rest } = done;
  const old = { ...rest, taskHandle: createTaskHandle() };
  await writeTask(old);
  await assert.rejects(
    send(old, repo),
    err =>
      err.code === 'INPUT_LIMIT' && /Call review again/.test(err.message) && err.message.includes(`session_handle=${done.sessionHandle}`),
  );
});

test('a review without instructions gets a round too; its request is hidden and removed with the history', async () => {
  const repo = newRepo();
  const first = await finishedTask(await review(repo, { instructions: undefined }));
  const next = await sent(first, repo, 'Only this message');
  assert.equal(next.state, 'completed', next.result.text);
  assert.ok(lastTurn('codex').prompt.includes('Only this message'));
  const shown = await handleSession({ action: 'task', task_handle: next.taskHandle }, repo);
  assert.equal(shown.structuredContent.reviewRequest, undefined);
  assert.ok(!JSON.stringify(shown.structuredContent).includes('Only this message'));
  await handleSession({ action: 'close', session_handle: next.sessionHandle, delete_history: true }, repo);
  const stripped = readTask(next.taskHandle);
  for (const field of ['originalTask', 'messages', 'reviewRequest']) assert.equal(stripped[field], undefined, field);
});
