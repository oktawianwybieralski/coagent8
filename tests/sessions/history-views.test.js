/** What can be asked about a session: the events since a time, the running tool, an export. */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent8-history-views-'));
process.env.coagent8_DIR = tempDir;

const {
  createHistoryWriter,
  deleteHistory,
  exportHistory,
  getHistory,
  runningTool,
  sessionHistory,
} = require('../../src/sessions/history/index.ts');
const { load } = require('../../src/sessions/history/file-reader.ts');
const { createSession } = require('../../src/sessions/session.ts');
const { hasHistory } = require('../helpers/records.cjs');

test.after(() => fs.rmSync(tempDir, { recursive: true, force: true }));

const NOWHERE = /History not found in this workspace/;

/** A session, and a function that stores events of its current turn at a time of the mocked clock. */
async function newSession(t) {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-01-01T00:00:00Z') });
  const { sessionHandle } = await createSession('agy', tempDir);
  let writer;
  return {
    handle: sessionHandle,
    beginTurn: () => (writer = createHistoryWriter(sessionHandle, tempDir, 'agy', randomUUID())),
    async store(time, ...events) {
      t.mock.timers.setTime(Date.parse(time));
      events.forEach(event => writer.accept(event));
      await writer.flush();
    },
  };
}

test('the events since a time, in pages of both directions', async t => {
  const { handle, beginTurn, store } = await newSession(t);
  beginTurn();
  await store('2026-01-01T10:00:00Z', { type: 'turn_started' }, { type: 'user_message', text: 'a question' });
  await store('2026-01-01T10:01:00Z', { type: 'assistant_delta', messageId: 'm1', text: 'an ' });
  await store('2026-01-01T10:02:00Z', { type: 'tool_started', toolId: 't1', name: 'shell' });
  await store('2026-01-01T10:03:00Z', { type: 'tool_finished', toolId: 't1', name: 'shell', success: true });
  const typesSince = async (since, options = {}) =>
    (await sessionHistory(handle, tempDir, undefined, 50, { since, ...options })).events.map(e => e.type);

  assert.deepEqual(await typesSince('2026-01-01T10:02:00Z'), ['tool_started', 'tool_finished'], 'the time itself is included');
  assert.deepEqual(await typesSince('2026-01-01T11:02:00.001+01:00'), ['tool_finished'], 'any form of a time');
  assert.deepEqual(await typesSince('2026-01-01T10:04:00Z'), []);
  assert.deepEqual(await typesSince('2026-01-01T10:00:00Z', { messagesOnly: true }), ['user_message', 'assistant_message']);
  await assert.rejects(sessionHistory(handle, tempDir, undefined, 50, { since: 'yesterday' }), /History since must be a time/);
  assert.deepEqual(await typesSince('+010000-01-01T00:00:00Z'), [], 'a year of five digits is later than every event');
  assert.equal((await typesSince('-000001-01-01T00:00:00Z')).length, 5, 'and one before 0000 earlier');

  const since = '2026-01-01T10:01:00Z';
  for (const from of ['start', 'end']) {
    const pages = [];
    let cursor;
    do {
      const page = await sessionHistory(handle, tempDir, cursor, 2, { since, from });
      pages.push(page.events.map(e => e.type));
      cursor = page.nextCursor;
    } while (cursor);
    const expected = {
      start: [['assistant_message', 'tool_started'], ['tool_finished']],
      end: [['tool_started', 'tool_finished'], ['assistant_message']],
    };
    assert.deepEqual(pages, expected[from]);
  }

  await store('2026-01-01T10:05:00Z', { type: 'assistant_message', messageId: 'm1', text: 'an answer' });
  assert.deepEqual(await typesSince('2026-01-01T10:04:00Z'), ['assistant_message'], 'a message sent whole has the time of that');
});

test('a cursor is judged only for a history of this workspace', async t => {
  const { handle, beginTurn, store } = await newSession(t);
  await assert.rejects(sessionHistory(handle, tempDir, 'malformed'), NOWHERE);
  await assert.rejects(sessionHistory(handle, tempDir, 'malformed', 0), /History limit must be/);
  beginTurn();
  await store('2026-01-01T10:00:00Z', { type: 'user_message', text: 'a question' });
  await assert.rejects(sessionHistory(handle, os.tmpdir(), 'malformed'), NOWHERE);
  await assert.rejects(sessionHistory(handle, tempDir, 'malformed'), /Invalid history cursor/);
});

test('the running tool is the one the latest turn started last and has not finished', async t => {
  const { handle, beginTurn, store } = await newSession(t);
  const running = async () => (await runningTool(handle, tempDir))?.toolId ?? null;
  const start = toolId => ({ type: 'tool_started', toolId, name: 'shell' });
  const finish = toolId => ({ type: 'tool_finished', toolId, name: 'shell', success: true });
  const time = '2026-01-01T10:00:00Z';
  await assert.rejects(running(), NOWHERE);

  beginTurn();
  await store(time, { type: 'turn_started' });
  assert.equal(await running(), null);
  await store(time, start('a'), start('b'));
  assert.equal(await running(), 'b');
  const { sequence, timestamp, name } = await runningTool(handle, tempDir);
  assert.deepEqual({ sequence, timestamp, name }, { sequence: 3, timestamp: '2026-01-01T10:00:00.000Z', name: 'shell' });
  await store(time, finish('b'));
  assert.equal(await running(), 'a', 'one that started earlier still runs');
  await store(time, start('b'));
  assert.equal(await running(), 'b', 'an id can be used again');
  await store(time, start('a'));
  assert.equal(await running(), 'a', 'of two starts of an id the later one counts');
  await store(time, finish('a'));
  assert.equal(await running(), 'b', 'and a finish ends both');
  await store(time, { type: 'turn_finished', status: 'cancelled' });
  assert.equal(await running(), null, 'no tool outlives its turn');
  await store(time, start('late'));
  assert.equal(await running(), null, 'none runs in a turn that has ended');

  beginTurn();
  await store(time, { type: 'turn_started' });
  assert.equal(await running(), null, 'a tool of an earlier turn does not count');
  await store(time, finish('a'), start('c'));
  assert.equal(await running(), 'c');
  await assert.rejects(runningTool(handle, os.tmpdir()), NOWHERE);
});

test('an export is JSON Lines that a history file can be made of', async t => {
  const { handle, beginTurn, store } = await newSession(t);
  beginTurn();
  await store(
    '2026-01-01T10:00:00Z',
    { type: 'turn_started' },
    { type: 'user_message', text: 'token=ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789' },
  );
  await store('2026-01-01T10:01:00Z', { type: 'assistant_delta', messageId: 'm1', text: 'line 1\n' });
  await store('2026-01-01T10:02:00Z', { type: 'assistant_delta', messageId: 'm1', text: 'line 2 \u2028 \u0000' });
  await store('2026-01-01T10:03:00Z', { type: 'turn_finished', status: 'completed' });
  await assert.rejects(exportHistory(handle, os.tmpdir()), NOWHERE);

  const exported = await exportHistory(handle, tempDir);
  const history = await getHistory(handle);
  const lines = exported
    .trimEnd()
    .split('\n')
    .map(line => JSON.parse(line));
  assert.equal(lines[0]._type, 'header');
  assert.deepEqual(lines.slice(1), history.events);
  assert.ok(!exported.includes('ABCDEFGHIJKLMNOPQRSTUVWXYZ'));

  const other = fs.mkdtempSync(path.join(tempDir, 'export-'));
  const dataDir = process.env.coagent8_DIR;
  process.env.coagent8_DIR = other;
  try {
    fs.mkdirSync(path.join(other, 'history'));
    fs.writeFileSync(path.join(other, 'history', `${handle}.jsonl`), exported);
    const { events, nextSequence, workspace } = await load(handle);
    assert.deepEqual(
      { events, nextSequence, workspace },
      { events: history.events, nextSequence: history.nextSequence, workspace: history.workspace },
    );
  } finally {
    process.env.coagent8_DIR = dataDir;
  }
});

test('a deletion removes the history also while history is turned off', async t => {
  const { handle, beginTurn, store } = await newSession(t);
  beginTurn();
  await store('2026-01-01T10:00:00Z', { type: 'user_message', text: 'PRIVATE' });
  process.env.coagent8_HISTORY = 'off';
  t.after(() => delete process.env.coagent8_HISTORY);
  await assert.rejects(deleteHistory(handle, os.tmpdir()), /History workspace mismatch/);
  assert.equal(hasHistory(handle), true);
  await deleteHistory(handle, tempDir);
  assert.equal(hasHistory(handle), false);
  await deleteHistory(handle, tempDir);
});
