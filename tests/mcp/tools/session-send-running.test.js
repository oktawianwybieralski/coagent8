'use strict';

require('../../helpers/open-state.cjs');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { changedRepo, finishedTask, turnRead, useTaskDirectory, withEnvironment } = require('../../helpers/task-case.cjs');

// #494: `session` action `send` to a consult or a review that is still running.

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent8-send-running-'));
useTaskDirectory(tempDir);

const { handleConsult } = require('../../../src/mcp/tools/consult.tool.ts');
const { handleReview } = require('../../../src/mcp/tools/review.tool.ts');
const { handleSession, handleCancelSession } = require('../../../src/mcp/tools/session.tool.ts');
const { saveConfig } = require('../../../src/config.ts');
const { adapterRegistry } = require('../../../src/backends/registry.ts');
const { stopActiveDelegations } = require('../../../src/execution/delegation.ts');
require('../../../src/execution/controller.ts').composeExecutionCancellation();
const { finishedTaskText, readTask } = require('../../../src/sessions/tasks.ts');

test.after(async () => {
  await stopActiveDelegations();
  fs.rmSync(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

const CONFIG = { defaultBackend: 'codex', allowedChecks: [], routing: { strategy: 'fixed', allowedBackends: ['codex', 'claude', 'agy'] } };
const approve = { askConsent: async () => ({ approved: true, remember: false }) };
const envelope = (verdict, ...findings) =>
  ['REVIEW: 7', 'COVERAGE: COMPLETE', `VERDICT: ${verdict}`, 'Reviewed: a.ts', ...findings, 'CHECKS: not run by the reviewer'].join('\n');
const P1 = '[P1] a.ts:1\nProblem: The constant is wrong.\nEvidence: a.ts:1 says 2.\nFix: Use 3.';

test.beforeEach(() => saveConfig(CONFIG));

let count = 0;
const fresh = name => path.join(tempDir, `${name}-${++count}`);
const newRepo = () => changedRepo(fresh('repo'));

async function until(check, what) {
  const deadline = Date.now() + 60_000;
  while (!check()) {
    assert.ok(Date.now() < deadline, `timed out waiting for ${what}`);
    await delay(15);
  }
}
/** A turn of the Codex fixture that runs until it is released. */
function heldTurn(turn) {
  const holdFile = fresh('hold');
  const startedFile = fresh('started');
  fs.writeFileSync(holdFile, '');
  return {
    turn: { ...turn, holdFile, startedFile },
    started: () => until(() => fs.existsSync(startedFile), 'the held turn'),
    release: () => fs.rmSync(holdFile, { force: true }),
  };
}
/** Runs `run` with these answers of the Codex fixture; `run` gets a reader of the turns it ran. */
function withTurns(turns, run, more = {}) {
  const script = fresh('script');
  const log = fresh('log');
  fs.writeFileSync(script, JSON.stringify(turns));
  fs.writeFileSync(log, '');
  const ran = () => fs.readFileSync(log, 'utf8').split('\n').filter(Boolean).map(JSON.parse);
  return withEnvironment({ CODEX_FIXTURE_TURN_SCRIPT: script, CODEX_FIXTURE_TURN_LOG: log, ...more }, () => run(ran));
}
function handleOf(started) {
  assert.ok(started.structuredContent, started.content[0].text);
  return started.structuredContent.taskHandle;
}
const START = {
  consult: (repo, args, options) =>
    handleConsult('consult', { task: 'Which cache fits?', backend: 'codex', mode: 'async', ...args }, repo, null, null, options),
  review: (repo, args, options) =>
    handleReview('review', { task: 'Check the constant.', backend: 'codex', mode: 'async', ...args }, repo, null, null, options),
};
const start = async (role, repo, args = {}, options = approve) => handleOf(await START[role](repo, args, options));
const send = (task_handle, repo, message, more = {}) => handleSession({ action: 'send', task_handle, message, ...more }, repo, approve);

test('a running consult on Codex takes the message in its turn', async () => {
  const repo = newRepo();
  const held = heldTurn({ reply: 'FIRST' });
  await withTurns(
    [held.turn],
    async ran => {
      const task = await start('consult', repo);
      await turnRead(task);
      const sent = await send(task, repo, 'And option B?');
      assert.equal(sent.structuredContent.delivery, 'steered');
      assert.equal(sent.structuredContent.taskHandle, task);
      assert.match(sent.content[0].text, /running turn of the consult/);
      held.release();
      const done = await finishedTask(task);
      assert.equal(ran().length, 1);
      assert.match(done.result.text, /STEERED And option B\?/);
      assert.deepEqual(done.messages, ['And option B?']);
    },
    { CODEX_FIXTURE_STEER: 'accept' },
  );
});

/** Replaces a backend by one whose first turn waits for `release`. */
function heldBackend(t, id, answer) {
  const original = adapterRegistry[id];
  let release;
  const held = new Promise(resolve => (release = resolve));
  const turns = [];
  adapterRegistry[id] = {
    id,
    name: 'fixture',
    nativeSessionBoundToCwd: original.nativeSessionBoundToCwd,
    probe: async () => ({ installed: true, executionSupported: true, version: 'fixture', config: { defaultModel: 'fixture-model' } }),
    execute: async (prompt, options) => {
      const nativeSessionId = options.nativeSessionId ?? randomUUID();
      turns.push({ prompt, resumed: options.nativeSessionId ?? undefined, nativeSessionId, steerable: Boolean(options.onSteerable) });
      const output = answer(turns.length);
      if (turns.length === 1) await held;
      return {
        status: 'completed',
        isError: false,
        output,
        nativeSessionId,
        model: 'fixture-model',
        truncated: false,
        continuationAvailable: true,
      };
    },
  };
  t.after(() => {
    release();
    adapterRegistry[id] = original;
  });
  return { turns, release, started: () => until(() => turns.length > 0, `the first turn of ${id}`) };
}

for (const backend of ['claude', 'agy']) {
  test(`messages to a running consult on ${backend} run together as the next turn of its session`, async t => {
    const repo = newRepo();
    const held = heldBackend(t, backend, turn => `ANSWER ${turn}`);
    const task = await start('consult', repo, {
      backend,
      task_type: 'architecture',
      specific_questions: 'At what cost?',
      context_files: ['a.ts'],
    });
    await held.started();
    const sent = await send(task, repo, 'And option B?', { request_id: 'once' });
    assert.equal(sent.structuredContent.delivery, 'queued');
    await send(task, repo, 'And option B?', { request_id: 'once' });
    await send(task, repo, 'And option C?');
    assert.deepEqual(readTask(task).queuedMessages, ['And option B?', 'And option C?']);
    held.release();
    const done = await finishedTask(task);
    assert.equal(done.state, 'completed', done.result.text);
    assert.equal(held.turns.length, 2);
    const [first, second] = held.turns;
    assert.equal(second.resumed, first.nativeSessionId);
    assert.match(second.prompt, /And option B\?\s+And option C\?/);
    assert.match(first.prompt, /Target files:\na\.ts/);
    assert.doesNotMatch(second.prompt, /At what cost|ARCHITECTURAL|CODE CHANGE|Target files/, 'the first question is not asked again');
    assert.match(done.result.text, /ANSWER 1[\s\S]*ANSWER 2/);
    assert.deepEqual(done.messages, ['And option B?', 'And option C?']);
    assert.equal(done.queuedMessages, undefined);
    assert.equal(readTask(task).continuedBy, undefined);
  });
}

test('a message to a running review is not steered: it starts a round on the tree as it is then, and the first round stays', async () => {
  const repo = newRepo();
  const first = heldTurn({ reply: envelope('BLOCKED', P1) });
  const second = heldTurn({ reply: envelope('READY') });
  await withTurns(
    [first.turn, second.turn],
    async ran => {
      const task = await start('review', repo);
      await turnRead(task);
      const sent = await send(task, repo, 'The constant is meant to be 2.');
      assert.equal(sent.structuredContent.delivery, 'queued');
      assert.match(sent.content[0].text, /new round of this review/);
      fs.writeFileSync(path.join(repo, 'b.ts'), 'export const b = 1;\n');
      first.release();
      await second.started();
      assert.match(readTask(task).result.text, /The constant is wrong/, 'kept for a server that ends in the second round');
      second.release();
      const done = await finishedTask(task);
      assert.equal(done.state, 'completed', done.result.text);
      assert.equal(done.review.verdict, 'READY');
      assert.deepEqual(done.messages, ['The constant is meant to be 2.']);
      const [, round] = ran();
      assert.equal(ran().length, 2);
      for (const text of ['Check the constant.', 'The constant is meant to be 2.', 'b.ts', P1, 'no request of the caller waives one'])
        assert.ok(round.prompt.includes(text), text);
      const { text } = done.result;
      const at = text.indexOf('Earlier round 1 of this review (server verdict then: BLOCKED');
      assert.ok(at > 0, text);
      const [last, earlier] = [text.slice(0, at), text.slice(at)];
      assert.ok(last.includes(`REVIEW: 2\nSNAPSHOT: ${done.review.snapshot}\n`), last);
      assert.doesNotMatch(last, /The constant is wrong/);
      assert.match(earlier, /REVIEW: 1\nSNAPSHOT: /);
      assert.ok(earlier.includes(P1));
      assert.ok(!earlier.includes(done.review.snapshot), 'the earlier envelope keeps its own snapshot');
      assert.deepEqual(text.match(/^Verdict: \w+/gm), ['Verdict: READY']);
    },
    { CODEX_FIXTURE_STEER: 'accept' },
  );
});

for (const backend of ['claude', 'agy']) {
  test(`a message to a running review on ${backend} becomes a round in a session of its own copy`, async t => {
    const repo = newRepo();
    const held = heldBackend(t, backend, turn => (turn === 1 ? envelope('READY') : envelope('BLOCKED', P1)));
    const task = await start('review', repo, { backend });
    await held.started();
    assert.equal((await send(task, repo, 'Look again.')).structuredContent.delivery, 'queued');
    held.release();
    const done = await finishedTask(task);
    assert.equal(done.review.verdict, 'BLOCKED', done.result.text);
    assert.match(done.result.text, /Earlier round 1 of this review \(server verdict then: READY/);
    assert.equal(held.turns.length, 2);
    assert.equal(held.turns[1].resumed, undefined);
    assert.ok(held.turns.every(turn => !turn.steerable));
  });
}

const node = JSON.stringify(process.execPath);
/** A check that leaves one line in `file` for each run, and from its second run on waits while `hold` exists. */
const check = (file, hold) =>
  `${node} -e ${JSON.stringify("const fs=require('fs');const [f,h]=process.argv.slice(1);fs.appendFileSync(f,'run\\n');const wait=()=>fs.readFileSync(f,'utf8').length>4&&fs.existsSync(h)&&setTimeout(wait,20);wait()").replaceAll('\\\\', '\\')} ${JSON.stringify(file)} ${JSON.stringify(hold)}`;
const runs = file => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim().split('\n').length : 0);

for (const cancelled of [false, true]) {
  const name = cancelled
    ? 'a review cancelled before the turn of its next round has no verdict of its own, and names the message'
    : 'the checks approved on the form run again in the next round without a second question';
  test(name, async () => {
    const repo = newRepo();
    const file = fresh('runs').replaceAll('\\', '/');
    const hold = fresh('check-hold').replaceAll('\\', '/');
    if (cancelled) fs.writeFileSync(hold, '');
    const command = check(file, hold);
    const held = heldTurn({ reply: envelope('READY') });
    await withTurns([held.turn, { reply: envelope('READY') }], async ran => {
      const asked = [];
      const options = { ...approve, askChecks: async checks => (asked.push(...checks), 'approved') };
      const task = await start('review', repo, { checks: [command] }, options);
      await held.started();
      await send(task, repo, 'Look again.');
      held.release();
      await until(() => runs(file) === 2, 'the check of the second round');
      if (cancelled) await handleCancelSession({ task_handle: task, workspace_path: repo });
      const done = await finishedTask(task);
      assert.deepEqual(asked, [command]);
      assert.equal(done.state, cancelled ? 'cancelled' : 'completed', done.result.text);
      assert.equal(done.review.verdict, cancelled ? 'NOT_RUN' : 'READY');
      assert.equal(ran().length, cancelled ? 1 : 2);
      assert.match(done.result.text, /Earlier round 1 of this review \(server verdict then: READY/);
      if (cancelled) {
        assert.match(done.result.text, /Message not delivered \(.*\): "Look again\."/);
        assert.deepEqual(done.queuedMessages, ['Look again.']);
      }
    });
  });
}

test('a round refused before its CLI starts keeps the earlier verdict and names the message', async () => {
  const repo = newRepo();
  const file = fresh('runs').replaceAll('\\', '/');
  const hold = fresh('check-hold').replaceAll('\\', '/');
  fs.writeFileSync(hold, '');
  const command = check(file, hold);
  const held = heldTurn({ reply: envelope('BLOCKED', P1) });
  await withTurns([held.turn, { reply: envelope('READY') }], async ran => {
    const task = await start('review', repo, { checks: [command] }, { ...approve, askChecks: async () => 'approved' });
    await held.started();
    await send(task, repo, 'Look again.');
    held.release();
    await until(() => runs(file) === 2, 'the check of the second round');
    // The reviewed files change while the check runs, so the server refuses the round with POLICY_DENIED.
    fs.writeFileSync(path.join(repo, 'b.ts'), 'export const b = 1;\n');
    fs.rmSync(hold);
    const done = await finishedTask(task);
    assert.equal(done.state, 'completed', done.result.text);
    assert.equal(done.review.verdict, 'BLOCKED');
    assert.equal(ran().length, 1);
    assert.ok(done.result.text.includes(P1), done.result.text);
    assert.deepEqual(done.result.text.match(/^Verdict: \w+/gm), ['Verdict: BLOCKED']);
    assert.doesNotMatch(done.result.text, /Earlier round/);
    assert.match(done.result.text, /Message not delivered \(The check .* changed the reviewed files.*\): "Look again\."/);
    assert.deepEqual(done.queuedMessages, ['Look again.']);
    assert.equal(done.messages, undefined);
  });
});

test('a consult whose question is too long to keep goes on after its end only when it got a message while it ran', async () => {
  const repo = newRepo();
  const first = await finishedTask(await start('consult', repo));
  const long = { task: 'x'.repeat(65 * 1024), session_handle: first.sessionHandle };
  for (const messaged of [false, true]) {
    const held = heldTurn({ reply: 'ANSWER' });
    await withTurns([held.turn, { reply: 'NEXT' }, { reply: 'LAST' }], async () => {
      const started = await START.consult(repo, long, approve);
      assert.match(started.content[0].text, /Once it has ended, session action "send" cannot continue it, unless it got a message/);
      const task = handleOf(started);
      await held.started();
      if (messaged) await send(task, repo, 'And option B?');
      held.release();
      const done = await finishedTask(task);
      assert.equal(done.state, 'completed', done.result.text);
      if (messaged) assert.equal((await finishedTask(handleOf(await send(task, repo, 'Go on')))).state, 'completed');
      else await assert.rejects(send(task, repo, 'Go on'), err => err.code === 'INPUT_LIMIT' && /too long to keep/.test(err.message));
    });
  }
});

test('a round that stops at the limit ends the review there, with the earlier verdict kept', async () => {
  const repo = newRepo();
  const held = heldTurn({ reply: envelope('BLOCKED', P1) });
  await withTurns([held.turn, { mode: 'rate' }, { reply: envelope('READY') }], async ran => {
    const task = await start('review', repo);
    await held.started();
    await send(task, repo, 'Look again.');
    held.release();
    const done = await finishedTask(task);
    assert.equal(done.state, 'rate_limited');
    assert.equal(done.review.verdict, 'NOT_RUN');
    assert.match(done.result.text, /Earlier round 1 of this review \(server verdict then: BLOCKED/);
    assert.deepEqual(done.messages, ['Look again.']);
    // The message after it still leads to the findings of the first round.
    const next = await finishedTask(handleOf(await send(task, repo, 'Continue.')));
    assert.equal(next.review.verdict, 'READY');
    for (const text of [P1, 'Look again.', 'Continue.']) assert.ok(ran()[2].prompt.includes(text), text);
  });
});

for (const role of ['consult', 'review']) {
  test(`a message waiting when the turn of a ${role} fails or is cancelled is named in the result`, async () => {
    for (const state of ['failed', 'cancelled']) {
      const repo = newRepo();
      const held = heldTurn(state === 'failed' ? { mode: 'auth' } : {});
      await withTurns([held.turn], async ran => {
        const task = await start(role, repo);
        await held.started();
        await send(task, repo, 'Do not lose this.');
        if (state === 'cancelled') await handleCancelSession({ task_handle: task, workspace_path: repo });
        held.release();
        const done = await finishedTask(task);
        assert.equal(done.state, state);
        assert.equal(ran().length, 1);
        assert.match(done.result.text, new RegExp(`Message not delivered \\(the turn before it ended ${state}\\): "Do not lose this\\."`));
        assert.match(finishedTaskText({ ...done, state: 'interrupted' }), /1 accepted message was not delivered/);
      });
    }
  });
}

test('an equal review does not answer for a round: a finding of this review is checked again', async () => {
  const repo = newRepo();
  const turns = [envelope('READY'), envelope('READY'), envelope('BLOCKED', P1), envelope('READY')].map(reply => ({ reply }));
  await withTurns(turns, async ran => {
    const first = await start('review', repo);
    await finishedTask(first);
    await finishedTask(handleOf(await send(first, repo, 'Go on')));
    const other = await start('review', repo);
    assert.equal((await finishedTask(other)).review.verdict, 'BLOCKED');
    const next = await finishedTask(handleOf(await send(other, repo, 'Go on')));
    assert.equal(next.review.verdict, 'READY');
    assert.equal(ran().length, 4);
    assert.ok(ran()[3].prompt.includes(P1));
  });
});

test('a repeated review answered without a turn leads a message to the findings of the review it repeats', async () => {
  const repo = newRepo();
  await withTurns([{ reply: envelope('BLOCKED', P1) }, { reply: envelope('READY') }], async ran => {
    const first = await start('review', repo);
    await finishedTask(first);
    const repeated = await START.review(repo, {}, approve);
    assert.equal(ran().length, 1);
    assert.match(repeated.content[0].text, /No model turn/);
    assert.equal(repeated.structuredContent, undefined, 'no task of its own that a message could go to');
    const named = /action "send", task_handle=(task_\w+)/.exec(repeated.content[0].text)?.[1];
    assert.equal(named, first, repeated.content[0].text);
    const next = await finishedTask(handleOf(await send(named, repo, 'Is that one real?')));
    assert.equal(next.review.verdict, 'READY');
    assert.ok(ran()[1].prompt.includes(P1));
  });
});
