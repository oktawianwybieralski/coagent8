'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createClaudeStreamCollector } = require('../../../src/backends/claude/collector.ts');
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

test('a message is delivered once, by its replay and not by a result that lists it', async () => {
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
  assert.deepEqual(turn.seen.delivered, ['one'], 'the CLI lists a message it did not take, too');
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

test('a message heard in one turn may be listed by a later result, and nothing waits for that', async () => {
  const events = fs
    .readFileSync(path.join(__dirname, '../../fixtures/claude-cli/recordings/steered-late.jsonl'), 'utf8')
    .trim()
    .split('\n')
    .map(JSON.parse);
  const delivered = [];
  let steer;
  const steering = createClaudeSteering({ onSteerable: given => (steer = given), onIdle() {} });
  const sent = [];
  steering.open({ send: value => sent.push(value) > 0, close() {} });
  const collector = createClaudeStreamCollector({
    expectedSessionId: events[0].session_id,
    allowedTools: events.find(event => event.subtype === 'init').tools,
    messages: steering.events,
  });
  const [prompt, added] = events.filter(event => event.isReplay).map(event => event.uuid);
  const line = event =>
    collector.line(
      JSON.stringify(event)
        .replaceAll(prompt, steering.promptUuid)
        .replaceAll(added, sent[0]?.uuid ?? added),
    );
  const first = events.findIndex(event => event.type === 'result');
  for (const event of events.slice(0, first)) {
    line(event);
    if (steer && !sent.length) await steer('added', () => delivered.push('added'));
  }
  line(events.find(event => event.uuid === added));
  line(events[first]);
  assert.deepEqual(delivered, ['added']);
  assert.equal(steering.isWaiting(), false, 'the model has it, so stdin may close');
  for (const event of events.slice(first + 1)) line(event);
  assert.equal(collector.snapshot().output, 'FIRST ANSWER\n\nSECOND ANSWER');
  assert.deepEqual(delivered, ['added']);
  assert.throws(() => line(events.findLast(event => event.type === 'result')), { code: 'PROTOCOL_ERROR' });
});

test('a turn that starts at the end of the wait keeps the input open, one that starts later is still followed', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (const late of [false, true]) {
    const turn = running({ startWaitMs: 100 });
    await turn.steer('late');
    const { uuid } = turn.sent[0];
    turn.events.turnEnded([turn.promptUuid]);
    t.mock.timers.tick(late ? 100 : 99);
    turn.events.turnStarted(CAPABILITIES);
    t.mock.timers.tick(1000);
    assert.equal(turn.seen.idle, late ? 1 : 0);
    assert.equal(turn.isWaiting(), true, 'a turn runs');
    assert.equal(turn.hasPendingTurn(), true);
    turn.events.replayed(uuid);
    assert.equal(turn.isWaiting(), true);
    turn.events.turnEnded([uuid]);
    assert.deepEqual(turn.seen.delivered, ['late']);
    assert.equal(turn.isWaiting(), false);
    assert.equal(turn.hasPendingTurn(), false);
  }
});

test('a message sent between turns waits for its start like any other', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const turn = running({ startWaitMs: 100 });
  turn.events.turnEnded([turn.promptUuid]);
  await turn.steer('between');
  assert.equal(turn.isWaiting(), true);
  t.mock.timers.tick(100);
  assert.equal(turn.isWaiting(), false);
  assert.equal(turn.seen.idle, 1);
});
