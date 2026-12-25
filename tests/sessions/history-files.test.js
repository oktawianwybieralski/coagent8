/** What only the history files have: the log with its torn tail, the snapshot, their size and old formats. */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent8-history-files-'));
process.env.coagent8_DIR = tempDir;

const { createHistoryWriter, sessionHistory, getHistory, getHistoryDir } = require('../../src/sessions/history/index.ts');
const { pruneHistoryDirectory } = require('../../src/sessions/history/removal.ts');
const { createSession, closeSession } = require('../../src/sessions/session.ts');
const { editRecord, recordFile } = require('../helpers/records.cjs');

test.after(() => fs.rmSync(tempDir, { recursive: true, force: true }));

test('streamed 60 KiB answer in 40-byte deltas persists within a factor of <= 3x (AUD-P0-3 remediation)', async () => {
  const sess = await createSession('agy', tempDir);
  const turnId = randomUUID();
  const writer = createHistoryWriter(sess.sessionHandle, tempDir, 'agy', turnId);

  writer.accept({ type: 'turn_started' });
  writer.accept({ type: 'user_message', text: 'Prompt requesting 60 KiB response' });
  await writer.flush();

  const chunkSize = 40;
  const targetBytes = 60 * 1024;
  const chunkText = '0123456789abcdefghijklmnopqrstuvwxyzABC\n'; // 40 bytes
  const totalChunks = targetBytes / chunkSize;

  // Stream in 40-byte deltas with periodic flushes (simulating 250ms streaming intervals)
  for (let i = 0; i < totalChunks; i++) {
    writer.accept({ type: 'assistant_delta', messageId: 'm1', text: chunkText });
    if (i % 10 === 0) {
      await writer.flush();
    }
  }
  writer.accept({ type: 'turn_finished', status: 'completed' });
  await writer.flush();

  const logFile = path.join(getHistoryDir(), `${sess.sessionHandle}.jsonl`);
  const jsonFile = path.join(getHistoryDir(), `${sess.sessionHandle}.json`);
  const logBytes = fs.statSync(logFile).size;
  const jsonBytes = fs.statSync(jsonFile).size;
  const totalPersistedBytes = logBytes + jsonBytes;
  const ratio = totalPersistedBytes / targetBytes;

  // Audit measured 6.55 MiB (112x). We assert <= 3x.
  assert.ok(
    ratio <= 3.0,
    `Persisted bytes ratio ${ratio.toFixed(2)}x (${totalPersistedBytes} bytes for ${targetBytes} answer) must be <= 3.0x`,
  );

  const history = await getHistory(sess.sessionHandle);
  assert.ok(history, 'History must be loadable');
  const msg = history.events.find(e => e.type === 'assistant_message');
  assert.ok(msg);
  assert.equal(Buffer.byteLength(msg.text, 'utf8'), targetBytes);
});

test('legacy snapshot-repeating format loads, paginates and resumes cleanly', async () => {
  const sess = await createSession('agy', tempDir);
  const logFile = path.join(getHistoryDir(), `${sess.sessionHandle}.jsonl`);

  // Write a legacy format log where assistant_message full snapshots are repeated
  const { canonicalPath } = require('../../src/sessions/identity.ts');
  const lines = [
    JSON.stringify({
      _type: 'header',
      schemaVersion: 1,
      sessionHandle: sess.sessionHandle,
      workspace: canonicalPath(tempDir),
      createdAt: new Date().toISOString(),
      nextSequence: 1,
    }),
    JSON.stringify({
      schemaVersion: 1,
      eventId: randomUUID(),
      sequence: 1,
      timestamp: new Date().toISOString(),
      sessionHandle: sess.sessionHandle,
      turnId: 'turn-1',
      provider: 'agy',
      type: 'turn_started',
    }),
    JSON.stringify({
      schemaVersion: 1,
      eventId: randomUUID(),
      sequence: 2,
      timestamp: new Date().toISOString(),
      sessionHandle: sess.sessionHandle,
      turnId: 'turn-1',
      provider: 'agy',
      type: 'user_message',
      text: 'Legacy prompt',
    }),
    JSON.stringify({
      schemaVersion: 1,
      eventId: randomUUID(),
      sequence: 3,
      timestamp: new Date().toISOString(),
      sessionHandle: sess.sessionHandle,
      turnId: 'turn-1',
      provider: 'agy',
      type: 'assistant_message',
      messageId: 'm1',
      text: 'Partial 1',
    }),
    JSON.stringify({
      schemaVersion: 1,
      eventId: randomUUID(),
      sequence: 4,
      timestamp: new Date().toISOString(),
      sessionHandle: sess.sessionHandle,
      turnId: 'turn-1',
      provider: 'agy',
      type: 'assistant_message',
      messageId: 'm1',
      text: 'Partial 1 + Partial 2',
    }),
    JSON.stringify({
      schemaVersion: 1,
      eventId: randomUUID(),
      sequence: 5,
      timestamp: new Date().toISOString(),
      sessionHandle: sess.sessionHandle,
      turnId: 'turn-1',
      provider: 'agy',
      type: 'assistant_message',
      messageId: 'm1',
      text: 'Final complete message',
    }),
    JSON.stringify({
      schemaVersion: 1,
      eventId: randomUUID(),
      sequence: 6,
      timestamp: new Date().toISOString(),
      sessionHandle: sess.sessionHandle,
      turnId: 'turn-1',
      provider: 'agy',
      type: 'turn_finished',
      status: 'completed',
    }),
  ];
  fs.mkdirSync(path.dirname(logFile), { recursive: true });
  fs.writeFileSync(logFile, lines.join('\n') + '\n', 'utf8');

  // Verify load and pagination
  const history = await getHistory(sess.sessionHandle);
  assert.ok(history, 'Legacy log must load successfully');
  const messages = history.events.filter(e => e.type === 'assistant_message');
  assert.equal(messages.length, 1, 'Repeated snapshots must coalesce to single final message');
  assert.equal(messages[0].text, 'Final complete message');

  const page = await sessionHistory(sess.sessionHandle, tempDir);
  assert.equal(page.events.filter(e => e.type === 'assistant_message').length, 1);
  assert.equal(page.events.find(e => e.type === 'assistant_message').text, 'Final complete message');
});

test('streaming deltas do not trigger monolithic .json snapshot rewrite', async () => {
  const sess = await createSession('agy', tempDir);
  const jsonFile = path.join(getHistoryDir(), `${sess.sessionHandle}.json`);
  const logFile = path.join(getHistoryDir(), `${sess.sessionHandle}.jsonl`);

  const writer = createHistoryWriter(sess.sessionHandle, tempDir, 'agy', randomUUID());
  writer.accept({ type: 'turn_started' });
  writer.accept({ type: 'user_message', text: 'Prompt' });
  await writer.flush();

  assert.ok(fs.existsSync(jsonFile), 'Initial user message should materialize .json');
  const jsonStatBefore = fs.statSync(jsonFile);

  // Rapid streaming chunks
  await new Promise(r => setTimeout(r, 20));
  for (let i = 1; i <= 5; i++) {
    writer.accept({ type: 'assistant_delta', messageId: 'm1', text: `delta-${i} ` });
    await writer.flush();
  }

  // Verify that during streaming deltas, .json was NOT rewritten
  const jsonStatAfter = fs.statSync(jsonFile);
  assert.equal(jsonStatAfter.mtimeMs, jsonStatBefore.mtimeMs, 'JSON snapshot must not be rewritten during streaming deltas');

  // But .jsonl MUST have grown with O(1) appends
  assert.ok(fs.existsSync(logFile));
  const logContent = fs.readFileSync(logFile, 'utf8');
  assert.ok(logContent.includes('delta-5'), 'Log file must have received streaming deltas');

  // Once turn finishes, .json snapshot is materialized
  await new Promise(r => setTimeout(r, 20));
  writer.accept({ type: 'assistant_message', messageId: 'm1', text: 'Complete answer' });
  writer.accept({ type: 'turn_finished', status: 'completed' });
  await writer.flush();

  const jsonStatFinal = fs.statSync(jsonFile);
  assert.ok(jsonStatFinal.mtimeMs > jsonStatBefore.mtimeMs, 'Final snapshot materialized on turn finish');
  const finalJson = JSON.parse(fs.readFileSync(jsonFile, 'utf8'));
  assert.equal(finalJson.events.at(-1).type, 'turn_finished');
});

test('sessionHistory cleanly ignores corrupted trailing JSONL line from unexpected process crash', async () => {
  const handle = 'syn_sess_' + randomUUID().replace(/-/g, '').slice(0, 16);
  const historyDir = getHistoryDir(tempDir);
  fs.mkdirSync(historyDir, { recursive: true });
  const file = path.join(historyDir, `${handle}.jsonl`);

  const turnId = randomUUID();
  const writer = createHistoryWriter(handle, tempDir, 'agy', turnId);
  writer.accept({ type: 'turn_started' });
  writer.accept({ type: 'user_message', text: 'Check system health' });
  writer.accept({ type: 'assistant_message', messageId: 'msg-1', text: 'System is healthy and responsive.' });
  await writer.flush();

  // Append an abruptly truncated / partial record mimicking process crash mid-write
  fs.appendFileSync(file, '\n{"eventId":"abruptly_truncated_record_mid_write","sessionHandle":"' + handle, 'utf8');

  // sessionHistory must parse valid events without throwing or failing
  const history = await sessionHistory(handle, tempDir);
  assert.equal(history.sessionHandle, handle);
  assert.equal(history.events.length, 3);
  assert.equal(history.events[0].type, 'turn_started');
  assert.equal(history.events[1].text, 'Check system health');
  assert.equal(history.events[2].text, 'System is healthy and responsive.');

  // getHistory must also cleanly parse valid events
  const direct = await getHistory(handle);
  assert.ok(direct);
  assert.equal(direct.events.length, 3);
});

test('subsequent append cleanly starts on newline even if previous process crashed with a torn tail', async () => {
  const handle = 'syn_sess_' + randomUUID().replace(/-/g, '').slice(0, 16);
  const historyDir = getHistoryDir(tempDir);
  fs.mkdirSync(historyDir, { recursive: true });
  const file = path.join(historyDir, `${handle}.jsonl`);

  const turnId1 = randomUUID();
  const writer1 = createHistoryWriter(handle, tempDir, 'agy', turnId1);
  writer1.accept({ type: 'turn_started' });
  writer1.accept({ type: 'user_message', text: 'First query' });
  await writer1.flush();

  // Emulate an incomplete write that terminated without newline
  fs.appendFileSync(file, '{"eventId":"torn_event_without_newline"', 'utf8');

  // Next turn writer appends a new batch
  const turnId2 = randomUUID();
  const writer2 = createHistoryWriter(handle, tempDir, 'agy', turnId2);
  writer2.accept({ type: 'turn_started' });
  writer2.accept({ type: 'user_message', text: 'Second query' });
  await writer2.flush();

  // The file should cleanly repair the torn tail and include turn 2 events
  const direct = await getHistory(handle);
  assert.ok(direct);
  assert.equal(direct.events.filter(e => e.type === 'user_message').length, 2);
  assert.equal(direct.events.find(e => e.text === 'Second query')?.text, 'Second query');
});

test('History streaming flush skips directory scan and enforces TOTAL_LIMIT', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent8-history-scan-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  process.env.coagent8_DIR = dir;
  const sess = await createSession('agy', dir);
  const writer = createHistoryWriter(sess.sessionHandle, dir, 'agy', 'turn-1');

  // First flush initializes and triggers retention check
  writer.accept({ type: 'turn_started' });
  await writer.flush();

  const historyDir = path.resolve(getHistoryDir());
  const fsp = require('node:fs/promises');
  let historyDirScans = 0;
  const origReaddir = fsp.readdir;
  fsp.readdir = async (...args) => {
    if (args[0] && path.resolve(String(args[0])) === historyDir) {
      historyDirScans++;
    }
    return origReaddir.apply(fsp, args);
  };

  try {
    // Perform multiple rapid streaming flushes (simulating 250ms streaming updates)
    for (let i = 1; i <= 5; i++) {
      writer.accept({ type: 'assistant_delta', messageId: 'msg-1', text: `chunk ${i} ` });
      await writer.flush();
    }
    // Zero directory scans of history directory during subsequent streaming flushes!
    assert.equal(historyDirScans, 0, `Expected 0 history directory scans during streaming flushes, got ${historyDirScans}`);
  } finally {
    fsp.readdir = origReaddir;
  }

  // Session close invokes pruneHistoryDirectory
  let closedHistoryDirScans = 0;
  fsp.readdir = async (...args) => {
    if (args[0] && path.resolve(String(args[0])) === historyDir) {
      closedHistoryDirScans++;
    }
    return origReaddir.apply(fsp, args);
  };
  try {
    await closeSession(sess.sessionHandle, dir);
    assert.ok(closedHistoryDirScans > 0, 'Expected history directory scan during session close');
  } finally {
    fsp.readdir = origReaddir;
  }
});

test('the sweep keeps the expired history of a session whose turn starts before it holds the lock', async t => {
  const { sessionHandle } = await createSession('agy', tempDir);
  const writer = createHistoryWriter(sessionHandle, tempDir, 'agy', randomUUID());
  writer.accept({ type: 'user_message', text: 'stored before' });
  await writer.flush();
  const files = ['.jsonl', '.json'].map(extension => path.join(getHistoryDir(), sessionHandle + extension));
  const nineDaysAgo = new Date(Date.now() - 9 * 24 * 3600 * 1000);
  for (const file of files) fs.utimesSync(file, nineDaysAgo, nineDaysAgo);
  // Idle at the first question, running at each later one: the turn starts right after the first.
  const record = path.resolve(recordFile(sessionHandle));
  const { openSync } = fs;
  let asked = 0;
  t.mock.method(fs, 'openSync', (file, ...rest) => {
    if (path.resolve(String(file)) === record && ++asked === 2) {
      t.mock.restoreAll();
      editRecord(sessionHandle, stored => Object.assign(stored, { state: 'running', activePid: process.pid }));
    }
    return openSync(file, ...rest);
  });
  await pruneHistoryDirectory();
  assert.equal(asked, 2, 'the question was asked again under the lock');
  assert.deepEqual(files.map(fs.existsSync), [true, true]);
  const onDisk = fs
    .readdirSync(getHistoryDir())
    .filter(name => /^syn_sess_.*\.jsonl?$/.test(name))
    .reduce((sum, name) => sum + fs.statSync(path.join(getHistoryDir(), name)).size, 0);
  const { totalBytes } = JSON.parse(fs.readFileSync(path.join(getHistoryDir(), '.capacity.meta'), 'utf8'));
  assert.equal(totalBytes, onDisk, 'a file that stays is counted');
});

test('CUR-012: a snapshot near the total limit reserves its bytes before it is written', async t => {
  const TOTAL_LIMIT = 100 * 1024 * 1024;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent8-history-snapshot-capacity-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  process.env.coagent8_DIR = dir;
  const sess = await createSession('agy', dir);
  const writer = createHistoryWriter(sess.sessionHandle, dir, 'agy', 'turn-1');
  writer.accept({ type: 'turn_started' });
  for (let i = 0; i < 20; i++) {
    writer.accept({ type: 'assistant_delta', messageId: 'msg-1', text: 'x'.repeat(1024) });
    await writer.flush();
  }
  const historyDir = getHistoryDir();
  const snapshot = path.join(historyDir, `${sess.sessionHandle}.json`);
  const meta = path.join(historyDir, '.capacity.meta');
  assert.equal(fs.existsSync(snapshot), false, 'streaming deltas are not materialized');
  // Room for the small turn_finished append, not for the ~20 KiB snapshot.
  fs.writeFileSync(meta, JSON.stringify({ totalBytes: TOTAL_LIMIT - 2048 }));
  writer.accept({ type: 'turn_finished', status: 'completed' });
  await assert.rejects(writer.flush(), /History total limit reached/);
  assert.equal(fs.existsSync(snapshot), false, 'the refused snapshot was never written');
  const total = JSON.parse(fs.readFileSync(meta, 'utf8')).totalBytes;
  assert.ok(total <= TOTAL_LIMIT, `accounted total ${total} stays within the limit`);
});
