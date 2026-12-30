'use strict';

require('../../helpers/open-state.cjs');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const {
  ASK_FIRST,
  callOutOfTime,
  changedRepo,
  finishedTask,
  turnRead,
  useTaskDirectory,
  withEnvironment,
} = require('../../helpers/task-case.cjs');

// #330 step 3: `session` action `send` to a running Claude Code turn.

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent8-send-claude-'));
useTaskDirectory(tempDir);

const { handleConsult } = require('../../../src/mcp/tools/consult.tool.ts');
const { handleDelegate } = require('../../../src/mcp/tools/delegate.tool.ts');
const { handleReview } = require('../../../src/mcp/tools/review.tool.ts');
const { handleSession, handleCancelSession } = require('../../../src/mcp/tools/session.tool.ts');
const { saveConfig } = require('../../../src/config.ts');
const { stopActiveDelegations } = require('../../../src/execution/delegation.ts');
require('../../../src/execution/controller.ts').composeExecutionCancellation();
const { INTERRUPT_GRACE_MS } = require('../../../src/execution/process.ts');
const { readRoot } = require('../../../src/sessions/roots.ts');
const { readTask } = require('../../../src/sessions/tasks.ts');

test.after(async () => {
  await stopActiveDelegations();
  fs.rmSync(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});
test.beforeEach(() =>
  saveConfig({ defaultBackend: 'claude', routing: { strategy: 'fixed', allowedBackends: ['claude'] }, rootLimits: {}, ...ASK_FIRST }),
);

const approve = { askConsent: async () => ({ approved: true, remember: false }) };
let count = 0;
const fresh = name => path.join(tempDir, `${name}-${++count}`);

async function until(check, what) {
  const deadline = Date.now() + 60_000;
  for (;;) {
    const value = check();
    if (value) return value;
    assert.ok(Date.now() < deadline, `timed out waiting for ${what}`);
    await delay(15);
  }
}
/** Holds a turn of the fixture until `release`. */
function createHold() {
  const file = fresh('hold');
  const started = fresh('started');
  fs.writeFileSync(file, '');
  return {
    file,
    started,
    reached: () => until(() => fs.existsSync(started), 'the held turn'),
    release: () => fs.rmSync(file, { force: true }),
  };
}
function isAlive(pid) {
  try {
    return process.kill(pid, 0);
  } catch {
    return false;
  }
}
/** Starts a task whose first turn is held, and gives what a test does with it. */
async function withHeldTask(mode, run, { role = 'delegate', args = {}, options = approve, more = {} } = {}) {
  const repo = changedRepo(fresh('repo'));
  const hold = createHold();
  const logFile = fresh('log');
  fs.writeFileSync(logFile, '');
  const log = () => fs.readFileSync(logFile, 'utf8').split('\n').filter(Boolean).map(JSON.parse);
  const variables = {
    CLAUDE_FIXTURE_STEER: mode,
    CLAUDE_FIXTURE_HOLD: hold.file,
    CLAUDE_FIXTURE_STARTED: hold.started,
    CLAUDE_FIXTURE_LOG: logFile,
    ...more,
  };
  await withEnvironment(variables, async () => {
    const request = { task: 'Look at a.ts', backend: 'claude', mode: 'async', ...args };
    const started = await {
      delegate: () => handleDelegate(request, repo, null, null, options),
      consult: () => handleConsult('consult', request, repo, null, null, options),
      review: () => handleReview('review', request, repo, null, null, options),
    }[role]();
    assert.ok(started.structuredContent, started.content[0].text);
    const task = started.structuredContent.taskHandle;
    try {
      await hold.reached();
      // The turn takes messages once the server read the prompt's replay, which the CLI sends before the tool call
      // or the answer text that the history shows.
      await turnRead(task, ['tool_started', 'assistant_message']);
      await run({
        repo,
        task,
        release: hold.release,
        log,
        /** Waits until the CLI has read these messages: `steered` only says that the server wrote them to its stdin. */
        read: (...texts) =>
          until(() => texts.every(text => log().some(entry => entry.stdin?.message.content === text)), 'the CLI to read the messages'),
        starts: () => log().filter(entry => entry.start),
        /** How many model requests got a user message with this text. */
        heard: text => log().filter(entry => entry.texts?.some(sent => sent.includes(text))).length,
        send: async (message, request_id) =>
          (await handleSession({ action: 'send', task_handle: task, message, request_id }, repo, approve)).structuredContent?.delivery,
        cancel: () => handleCancelSession({ task_handle: task }, repo),
        messages: async done => (await handleSession({ action: 'messages', session_handle: done.sessionHandle }, repo)).content[0].text,
      });
    } finally {
      hold.release();
      await finishedTask(task);
      await until(() => log().every(entry => !entry.start || !isAlive(entry.start)), 'the end of every CLI process');
    }
  });
}
const unheard = text => new RegExp(`Message not delivered \\(.*\\): "${text}"`);

for (const role of ['delegate', 'consult']) {
  test(`messages during a tool call join the running ${role} turn in order, once each`, () =>
    withHeldTask(
      'tool',
      async ({ task, send, release, read, log, starts, heard, messages }) => {
        const [one, two] = await Promise.all([send('/usage JOIN_ONE', 'once'), send('JOIN_TWO')]);
        assert.deepEqual([one, two], ['steered', 'steered']);
        assert.equal(await send('/usage JOIN_ONE', 'once'), 'steered');
        assert.deepEqual(readTask(task).queuedMessages, ['/usage JOIN_ONE', 'JOIN_TWO'], 'accepted is not delivered');
        await read('/usage JOIN_ONE', 'JOIN_TWO');
        release();
        const done = await finishedTask(task);
        assert.equal(done.state, 'completed', done.result.text);
        assert.deepEqual(done.messages, ['/usage JOIN_ONE', 'JOIN_TWO']);
        assert.equal(done.queuedMessages, undefined);
        assert.match(done.result.text, /ANSWER with \/usage JOIN_ONE and JOIN_TWO/);
        assert.doesNotMatch(done.result.text, /not delivered/);
        assert.equal(starts().length, 1);
        assert.deepEqual([heard('JOIN_ONE'), heard('JOIN_TWO')], [1, 1]);
        assert.equal(readRoot(done.rootHandle).calls, 1);
        const added = log()
          .filter(entry => entry.stdin)
          .slice(1);
        for (const { stdin } of added) {
          assert.equal(stdin.client_composed, true, 'a leading slash is no command');
          assert.deepEqual(Object.keys(stdin).sort(), ['client_composed', 'message', 'type', 'uuid']);
        }
        assert.deepEqual(
          added.map(({ stdin }) => stdin.message),
          ['/usage JOIN_ONE', 'JOIN_TWO'].map(content => ({ role: 'user', content })),
        );
        const history = await messages(done);
        for (const text of ['/usage JOIN_ONE', 'JOIN_TWO'])
          assert.equal(history.split(`\n${text}\n`).length, 2, `${text} is recorded once`);
      },
      { role },
    ));
}

test('a message while the answer streams gets the second result of the same turn, whose answers and usage are joined', () =>
  withHeldTask('stream', async ({ task, send, release, starts, heard, messages }) => {
    assert.equal(await send('LATE with sk-fixtureSecret1234567890abcdef'), 'steered');
    release();
    const done = await finishedTask(task);
    assert.equal(done.state, 'completed', done.result.text);
    assert.match(done.result.text, /ANSWER [\s\S]*ANSWER LATE/);
    assert.equal(done.messages.length, 1);
    assert.equal(starts().length, 1);
    assert.equal(heard('LATE'), 1);
    assert.equal(readRoot(done.rootHandle).calls, 1);
    assert.match(done.result.text, /20 input - 10 output tokens/, 'two results of 10 and 5 tokens');
    const history = await messages(done);
    assert.match(history, /LATE with/);
    assert.doesNotMatch(history, /sk-fixtureSecret1234567890abcdef/);
  }));

for (const [mode, moment] of [
  ['tool', 'the last request'],
  ['stream', 'the end of the answer'],
  ['tool', 'the exit of the CLI'],
])
  test(`a message sent at the moment the turn ends is heard once (${mode}, ${moment})`, t =>
    withHeldTask(mode, async ({ repo, task, release, log, starts, heard }) => {
      const sendNow = () => handleSession({ action: 'send', task_handle: task, message: 'AT_THE_END' }, repo, approve);
      release();
      if (moment === 'the last request') await until(() => log().some(entry => entry.request === 2), moment);
      if (moment === 'the exit of the CLI') await until(() => !isAlive(starts()[0].start), moment);
      // Refused is right only for a task that ended while the message was being sent.
      const refusal = `Task ${task} ended (completed) while the message was being sent; nothing was started. Send it again to continue the task.`;
      let sent = await sendNow().catch(err => {
        if (err.code !== 'SESSION_BUSY' || err.message !== refusal) throw err;
      });
      t.diagnostic(`outcome: ${sent?.structuredContent.delivery ?? 'refused'}`);
      const done = await finishedTask(task);
      assert.equal(done.state, 'completed', done.result.text);
      if (!sent) {
        assert.equal(starts().length, 1, 'no second turn started');
        assert.equal(heard('AT_THE_END'), 0);
        assert.equal(done.continuedBy, undefined, 'no continuation started');
        assert.equal(done.messages, undefined);
        sent = await sendNow();
        assert.equal(sent.structuredContent.delivery, 'continued');
      }
      // Whatever the message met: the open turn, the end of the turn, or a task that had just ended.
      const { delivery, taskHandle } = sent.structuredContent;
      assert.ok(['steered', 'queued', 'continued'].includes(delivery), delivery);
      const ran = await finishedTask(taskHandle);
      assert.equal(ran.state, 'completed', ran.result.text);
      assert.equal(heard('AT_THE_END'), 1);
      if (delivery !== 'continued') assert.deepEqual(ran.messages, ['AT_THE_END']);
    }));

for (const ignored of ['0', '1'])
  test(`a cancel drops an accepted message the model did not hear and names it (interrupt ignored: ${ignored})`, () =>
    withHeldTask(
      'tool',
      async ({ task, send, cancel, log, starts, heard }) => {
        assert.equal(await send('NEVER_HEARD'), 'steered');
        await cancel();
        const done = await finishedTask(task);
        assert.equal(done.state, 'cancelled');
        assert.equal(done.messages, undefined);
        assert.match(done.result.text, unheard('NEVER_HEARD'));
        assert.equal(log().find(entry => entry.interrupt).interrupt.cancel_queued, true);
        assert.equal(starts().length, 1);
        assert.equal(heard('NEVER_HEARD'), 0);
      },
      { more: { CLAUDE_FIXTURE_IGNORE_INTERRUPT: ignored } },
    ));

test('a cancel after the model heard the message counts it as delivered and keeps the earlier answer', async () => {
  const further = createHold();
  await withHeldTask(
    'stream',
    async ({ task, send, release, cancel, starts, heard }) => {
      assert.equal(await send('HEARD'), 'steered');
      release();
      await further.reached();
      await until(() => readTask(task).messages?.length, 'the delivery');
      await cancel();
      const done = await finishedTask(task);
      assert.equal(done.state, 'cancelled');
      assert.deepEqual(done.messages, ['HEARD']);
      assert.doesNotMatch(done.result.text, /not delivered/);
      assert.match(done.result.text, /ANSWER .*a\.ts/);
      assert.equal(starts().length, 1);
      assert.equal(heard('HEARD'), 1);
    },
    { more: { CLAUDE_FIXTURE_HOLD_FURTHER: further.file, CLAUDE_FIXTURE_STARTED_FURTHER: further.started } },
  );
});

test('a time limit drops an accepted message the model did not hear and names it', () =>
  withHeldTask(
    'tool',
    async ({ task, send, log, heard }) => {
      assert.equal(await send('OUT_OF_TIME'), 'steered');
      const done = await finishedTask(task);
      assert.equal(done.state, 'timed_out');
      assert.match(done.result.text, unheard('OUT_OF_TIME'));
      assert.equal(log().find(entry => entry.interrupt).interrupt.cancel_queued, true);
      assert.equal(heard('OUT_OF_TIME'), 0);
    },
    callOutOfTime(),
  ));

test('an exit of the CLI after it accepted a message fails the task and names the message', () =>
  withHeldTask('exit', async ({ task, send, starts, heard }) => {
    assert.equal(await send('LOST_CLI'), 'steered');
    const done = await finishedTask(task);
    assert.equal(done.state, 'failed');
    assert.equal(done.messages, undefined);
    assert.match(done.result.text, unheard('LOST_CLI'));
    assert.equal(starts().length, 1);
    assert.equal(heard('LOST_CLI'), 0);
  }));

/** Runs a turn whose message the CLI took, with its own turn held before it starts. */
async function withHeldStart(run) {
  const start = createHold();
  try {
    await withHeldTask(
      'stream',
      async test => {
        assert.equal(await test.send('HELD'), 'steered');
        test.release();
        await start.reached();
        await run({ ...test, start, closed: () => until(() => test.log().some(entry => entry.eof), 'the end of the wait') });
      },
      { more: { CLAUDE_FIXTURE_HOLD_START: start.file, CLAUDE_FIXTURE_STARTED_START: start.started } },
    );
  } finally {
    start.release();
  }
}

test('a cancel after the wait ended stops a CLI that still holds the message at once', t =>
  withHeldStart(async ({ task, cancel, closed, starts, heard }) => {
    await closed();
    const cancelledAt = Date.now();
    // Timed to the end of the CLI: what the task does after that takes longer on a busy machine.
    const [stoppedAt] = await Promise.all([until(() => !isAlive(starts()[0].start) && Date.now(), 'the end of the CLI'), cancel()]);
    t.diagnostic(`stopped after ${stoppedAt - cancelledAt} ms`);
    assert.ok(stoppedAt - cancelledAt < INTERRUPT_GRACE_MS, 'the message did not run on for the grace period');
    const done = await finishedTask(task);
    assert.equal(done.state, 'cancelled');
    assert.equal(done.messages, undefined);
    assert.match(done.result.text, unheard('HELD'));
    assert.equal(starts().length, 1);
    assert.equal(heard('HELD'), 0);
  }));

test('a turn that starts after the wait ended still answers the message, once', () =>
  withHeldStart(async ({ task, start, closed, starts, heard }) => {
    await closed();
    start.release();
    const done = await finishedTask(task);
    assert.equal(done.state, 'completed', done.result.text);
    assert.match(done.result.text, /ANSWER HELD/);
    assert.doesNotMatch(done.result.text, /not delivered/);
    assert.deepEqual(done.messages, ['HELD']);
    assert.equal(starts().length, 1);
    assert.equal(heard('HELD'), 1);
  }));

test('a cancel while the CLI prepares the turn of a message leaves it undelivered, though the result lists it', () =>
  withHeldStart(async ({ task, cancel, starts, heard }) => {
    await cancel();
    const done = await finishedTask(task);
    assert.equal(done.state, 'cancelled');
    assert.equal(done.messages, undefined);
    assert.match(done.result.text, unheard('HELD'));
    assert.equal(starts().length, 1);
    assert.equal(heard('HELD'), 0);
  }));

test('a message a hook blocks at the start of its own turn is not delivered there and runs once, as the next turn', () =>
  withHeldTask('blocked', async ({ task, send, release, starts, heard }) => {
    assert.equal(await send('BLOCKED'), 'steered');
    release();
    const done = await finishedTask(task);
    assert.equal(done.state, 'completed', done.result.text);
    assert.deepEqual(done.messages, ['BLOCKED']);
    assert.equal(starts().length, 2);
    assert.equal(heard('BLOCKED'), 1);
  }));

test('a result the CLI repeats while a message waits fails the turn', () =>
  withHeldTask('duplicate', async ({ task, send, release, starts }) => {
    assert.equal(await send('WAITING'), 'steered');
    release();
    const done = await finishedTask(task);
    assert.equal(done.state, 'failed', done.result.text);
    assert.match(done.result.text, /second result/);
    assert.doesNotMatch(done.result.text, /ANSWER WAITING/);
    assert.match(done.result.text, unheard('WAITING'));
    assert.equal(starts().length, 1);
  }));

test('an accepted message the CLI drops without a word runs once, as the next turn', () =>
  withHeldTask('drop', async ({ task, send, release, read, starts, heard }) => {
    assert.equal(await send('DROPPED'), 'steered');
    await read('DROPPED');
    release();
    const done = await finishedTask(task);
    assert.equal(done.state, 'completed', done.result.text);
    assert.deepEqual(done.messages, ['DROPPED']);
    assert.equal(heard('DROPPED'), 1);
    assert.equal(starts().length, 2);
    assert.ok(starts()[1].resumed);
  }));

for (const mode of ['no-cancel', 'no-replay'])
  test(`a CLI without the signals keeps messages for the next turn (${mode})`, () =>
    withHeldTask(mode, async ({ task, send, release, log, starts, heard }) => {
      assert.equal(await send('QUEUED'), 'queued');
      assert.equal(log().filter(entry => entry.stdin).length, 1);
      release();
      const done = await finishedTask(task);
      assert.equal(done.state, 'completed', done.result.text);
      assert.deepEqual(done.messages, ['QUEUED']);
      assert.equal(heard('QUEUED'), 1);
      assert.equal(starts().length, 2);
      assert.doesNotMatch(done.result.text, /warning/i);
    }));

test('a failed turn stays failed when the CLI then answers a message, and keeps that answer', async () => {
  const failing = createHold();
  await withHeldTask(
    'fail',
    async ({ task, send, release, starts, heard }) => {
      release();
      await failing.reached();
      assert.equal(await send('AFTER_FAILURE'), 'steered');
      failing.release();
      const done = await finishedTask(task);
      assert.equal(done.state, 'failed');
      assert.deepEqual(done.messages, ['AFTER_FAILURE']);
      assert.match(done.result.text, /ANSWER AFTER_FAILURE/);
      assert.equal(starts().length, 1);
      assert.equal(heard('AFTER_FAILURE'), 1);
    },
    { more: { CLAUDE_FIXTURE_HOLD_FAILURE: failing.file, CLAUDE_FIXTURE_FAILING: failing.started } },
  );
});

test('a reviewer on Claude Code takes no message in its turn', () =>
  withHeldTask(
    'tool',
    async ({ send, cancel, log, starts }) => {
      assert.equal(await send('FOR_THE_REVIEW'), 'queued');
      assert.ok(!starts()[0].argv.includes('--replay-user-messages'));
      assert.equal(log().filter(entry => entry.stdin).length, 1);
      await cancel();
    },
    { role: 'review' },
  ));
