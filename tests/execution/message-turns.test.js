'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createTaskMessages } = require('../../src/execution/message-queue.ts');
const { runWithMessages } = require('../../src/execution/message-turns.ts');
const { createExecutionBudget } = require('../../src/execution/runtime/budget.ts');
const { afterFurtherTurn, afterReviewRound } = require('../../src/execution/earlier-turns.ts');

// #494: every role runs the messages of its task here, so the list closes here too.

const budget = createExecutionBudget({ totalBudgetMs: 120_000 });
test.after(() => budget.dispose());
const outcome = (output = 'answer', status = 'completed') => ({
  isError: status !== 'completed',
  provider: 'codex',
  sessionHandle: 'session',
  meta: { turn: 1 },
  warnings: [],
  result: { status, isError: status !== 'completed', output, truncated: false, continuationAvailable: true },
});
const steps = (messages, more = {}) => ({
  messages,
  bounds: { budget },
  first: async () => outcome(),
  turn: async (texts, round) => {
    await round.onTurnStart();
    return outcome(`answer to ${texts.join(' and ')}`);
  },
  join: afterFurtherTurn,
  ...more,
});

test('a message sent in any microtask around the last check is delivered or refused, never accepted and left', async () => {
  let accepted = 0;
  let refused = 0;
  for (const supervised of [false, true]) {
    for (let offset = 0; offset < 40; offset++) {
      const messages = createTaskMessages();
      let message;
      let sender;
      const first = async () => {
        sender = (async () => {
          for (let i = 0; i < offset; i++) await null;
          message = messages.push('late');
        })();
        return outcome();
      };
      const supervise = async last => ({ result: last, final: false });
      const result = await runWithMessages(steps(messages, { first, ...(supervised ? { supervise } : {}) }));
      await sender;
      if (message) {
        accepted++;
        assert.equal(message.delivered, true, `sent after ${offset} microtasks`);
        assert.equal(result.result.output, 'answer to late');
      } else refused++;
    }
  }
  assert.ok(accepted > 0 && refused > 0, `both sides of the check were hit: ${accepted} accepted, ${refused} refused`);
});

for (const [name, more] of [
  ['the first turn throws', { first: async () => Promise.reject(new Error('broken')) }],
  [
    'the turn of a message throws after it started',
    {
      turn: async (_texts, round) => {
        await round.onTurnStart();
        throw new Error('broken');
      },
    },
  ],
]) {
  test(`the list is closed when ${name}`, async () => {
    const messages = createTaskMessages();
    messages.push('waits');
    await assert.rejects(runWithMessages(steps(messages, more)), /broken/);
    assert.equal(messages.push('too late'), undefined);
  });
}

for (const status of ['failed', 'cancelled', 'timed_out']) {
  test(`no message runs after a ${status} turn, and the list is closed`, async () => {
    const messages = createTaskMessages();
    const waiting = messages.push('waits');
    const result = await runWithMessages(steps(messages, { first: async () => outcome('', status) }));
    assert.equal(result.result.status, status);
    assert.deepEqual(messages.waiting(), [waiting]);
    assert.equal(messages.push('too late'), undefined);
  });
}

test('the earlier rounds of a review stay within the bound, the newest whole', () => {
  const large = 'x'.repeat(700 * 1024);
  const second = afterReviewRound(outcome(`1${large}`), outcome(`2${large}`));
  const third = afterReviewRound(second, outcome('3'));
  assert.deepEqual(
    third.earlierRounds.map(round => round.output[0]),
    ['2', '1'],
  );
  assert.equal(third.earlierRounds[0].output, `2${large}`);
  assert.ok(third.earlierRounds.reduce((sum, round) => sum + Buffer.byteLength(round.output), 0) <= 1024 * 1024);
});
