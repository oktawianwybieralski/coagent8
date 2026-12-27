/** The limits of the history: 100 MiB in total and 7 days, kept by removing whole sessions. */
require('../helpers/open-state.cjs');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent8-history-capacity-'));
process.env.coagent8_DIR = tempDir;

const { TOTAL_LIMIT, createHistoryWriter, deleteHistory, sessionHistory } = require('../../src/sessions/history/index.ts');
const { closeSession, createSession } = require('../../src/sessions/session.ts');
const { ageHistory, hasHistory, removeHistory, sessionRecord, storeHistory, storeRecord } = require('../helpers/records.cjs');

test.after(() => fs.rmSync(tempDir, { recursive: true, force: true }));

const MINUTE = 60 * 1000;
const DAY = 24 * 60 * MINUTE;
const ago = ms => new Date(Date.now() - ms);

async function newWriter() {
  const { sessionHandle } = await createSession('agy', tempDir);
  return { sessionHandle, writer: createHistoryWriter(sessionHandle, tempDir, 'agy', randomUUID()) };
}

/** A stored session with a history of this size, whose turn may run in this process. */
function storeSession(t, bytes, date, isRunning = false) {
  const record = sessionRecord(isRunning ? { state: 'running', activePid: process.pid, turnToken: randomUUID() } : {});
  storeRecord(record.sessionHandle, record);
  storeHistory(record.sessionHandle, bytes, date);
  t.after(() => hasHistory(record.sessionHandle) && removeHistory(record.sessionHandle));
  return record.sessionHandle;
}

test('the total limit refuses a write while no history can be removed, and holds again after a deletion', async t => {
  const { sessionHandle, writer } = await newWriter();
  writer.accept({ type: 'turn_started' });
  await writer.flush();
  storeSession(t, TOTAL_LIMIT - 12_000, new Date(), true);

  writer.accept({ type: 'warning', message: 'this still fits' });
  await writer.flush();
  writer.accept({ type: 'assistant_message', messageId: 'm1', text: 'x'.repeat(20_000) });
  await assert.rejects(writer.flush(), /History total limit reached\./);
  assert.deepEqual(
    (await sessionHistory(sessionHandle, tempDir)).events.map(e => e.type),
    ['turn_started', 'warning'],
    'nothing of the refused write is stored',
  );

  await deleteHistory(sessionHandle, tempDir);
  const next = await newWriter();
  next.writer.accept({ type: 'turn_started' });
  await next.writer.flush();
  await deleteHistory(next.sessionHandle, tempDir);
});

test('the room of a deleted history is free for a turn that has already begun to write', async t => {
  const message = (messageId, length) => ({ type: 'assistant_message', messageId, text: 'x'.repeat(length) });
  const deleted = await newWriter();
  deleted.writer.accept(message('m1', 40_000));
  await deleted.writer.flush();
  const { sessionHandle, writer } = await newWriter();
  // Files keep a message twice, in the log and in the snapshot.
  storeSession(t, TOTAL_LIMIT - 150_000, new Date(), true);
  writer.accept({ type: 'turn_started' });
  await writer.flush();
  await deleteHistory(deleted.sessionHandle, tempDir);

  writer.accept(message('m1', 50_000));
  await writer.flush();
  assert.equal((await sessionHistory(sessionHandle, tempDir)).events.at(-1).text.length, 50_000);
  await deleteHistory(sessionHandle, tempDir);
});

test('room is made by removing the oldest sessions one at a time, but none with a running turn', async t => {
  const { writer, sessionHandle } = await newWriter();
  writer.accept({ type: 'turn_started' });
  await writer.flush();
  const share = Math.floor(TOTAL_LIMIT / 4);
  const running = storeSession(t, share, ago(4 * MINUTE), true);
  const oldest = storeSession(t, share, ago(3 * MINUTE));
  const older = storeSession(t, share, ago(2 * MINUTE));
  const newest = storeSession(t, share - 10_000, ago(MINUTE));

  writer.accept({ type: 'assistant_message', messageId: 'm1', text: 'x'.repeat(20_000) });
  await writer.flush();
  assert.deepEqual([running, oldest, older, newest].map(hasHistory), [true, false, true, true]);
  assert.equal((await sessionHistory(sessionHandle, tempDir)).events.at(-1).text.length, 20_000);
  await deleteHistory(sessionHandle, tempDir);
});

test('a history ends 7 days after its last event, except the one of a running turn', async t => {
  const expired = storeSession(t, 1000, ago(7 * DAY + MINUTE));
  const running = storeSession(t, 1000, ago(7 * DAY + MINUTE), true);
  const kept = storeSession(t, 1000, ago(7 * DAY - MINUTE));
  const { sessionHandle, writer } = await newWriter();
  writer.accept({ type: 'turn_started' });
  await writer.flush();
  assert.deepEqual([expired, running, kept].map(hasHistory), [false, true, true], 'at the first write of a turn');

  ageHistory(kept, ago(8 * DAY));
  await closeSession(sessionHandle, tempDir);
  assert.deepEqual([running, kept, sessionHandle].map(hasHistory), [true, false, true], 'and when a session is closed');
});
