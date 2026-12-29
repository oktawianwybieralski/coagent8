'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createClaudeSteering } = require('../../../src/backends/claude/steering.ts');

const CAPABILITIES = ['interrupt_cancel_queued_v1'];

/** A process whose first turn started and repeated the prompt. */
function running({ capabilities = CAPABILITIES, startWaitMs, open = true } = {}) {
  const sent = [];
  const seen = { idle: 0, delivered: [] };
  let steer;
  const steering = createClaudeSteering({ onSteerable: given => (steer = given), onIdle: () => seen.idle++, startWaitMs });
  steering.open({ send: value => open && sent.push(value) > 0, close() {} });
  steering.events.turnStarted(capabilities);
  assert.equal(steer, undefined, 'nothing is offered before the CLI repeated the prompt');
  steering.events.replayed(steering.promptUuid);
  return { ...steering, sent, seen, steer: steer && (text => steer(text, () => seen.delivered.push(text))) };
}

test('a message is delivered once, by its replay or by the result that lists it', async () => {
  const turn = running();
  assert.equal(await turn.steer('one'), true);
  assert.equal(await turn.steer('two'), true);
  const [one, two] = turn.sent.map(message => message.uuid);
  assert.deepEqual(turn.seen.delivered, []);
  turn.events.replayed(one);
  turn.events.replayed(one);
  turn.events.replayed('00000000-0000-4000-8000-000000000000');
  assert.deepEqual(turn.seen.delivered, ['one']);
  turn.events.turnEnded([turn.promptUuid, one, two]);
  assert.deepEqual(turn.seen.delivered, ['one', 'two']);
  assert.equal(turn.isWaiting(), false);
  assert.equal(turn.events.hasUnanswered([turn.promptUuid, one, two]), false);
});

test('an unanswered message keeps the input open until its turn starts, or for a limited time', async () => {
  const turn = running({ startWaitMs: 20 });
  await turn.steer('late');
  turn.events.turnEnded([turn.promptUuid]);
  assert.equal(turn.isWaiting(), true);
  await new Promise(resolve => {
    const poll = setInterval(() => turn.seen.idle && resolve(clearInterval(poll)), 5);
  });
  assert.equal(turn.isWaiting(), false);
  assert.equal(await turn.steer('later'), false, 'the input is about to close');
  assert.equal(turn.events.hasUnanswered([turn.sent[0].uuid]), true, 'the CLI may still run what it holds');
  assert.equal(turn.events.hasUnanswered([turn.promptUuid]), false, 'the prompt has its result');
  assert.equal(turn.seen.idle, 1);
});

test('nothing is accepted after an interrupt, on a closed input or without the capability', async () => {
  const turn = running();
  await turn.steer('waiting');
  turn.interrupt();
  assert.equal(await turn.steer('after'), false);
  assert.equal(turn.isWaiting(), true, 'until the interrupted turn reports its result');
  turn.events.dropped([turn.sent[0].uuid]);
  turn.events.turnEnded([turn.promptUuid]);
  assert.equal(turn.isWaiting(), false);
  assert.deepEqual(turn.seen.delivered, []);
  assert.equal(await running({ open: false }).steer('closed'), false);
  assert.equal(running({ capabilities: [] }).steer, undefined);
});
