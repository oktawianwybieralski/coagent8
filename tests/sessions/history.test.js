const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const fsp = require('node:fs/promises');
const { spawn } = require('node:child_process');
// The Slack prefix is joined at run time, so the source holds no literal token that GitHub
// push protection reports (FEEDBACK-060j).
const SLACK_BOT = ['xo', 'xb-'].join('');

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent8-sessions-history-'));
process.env.coagent8_DIR = tempDir;

const {
  createHistoryWriter,
  sessionHistory,
  getHistory,
  getHistoryDir,
  clearHistoryCache,
  invalidateHistoryCache,
  deleteHistory,
  pruneHistoryDirectory,
  setSessionActivityChecker,
} = require('../../src/sessions/history/index.ts');
const { isSessionActive } = require('../../src/sessions/activity.ts');
const { createSession, closeSession } = require('../../src/sessions/session.ts');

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

test('split credentials across multiple streaming deltas and flushes never reach disk unredacted', async () => {
  const sess = await createSession('agy', tempDir);
  const turnId = randomUUID();
  const writer = createHistoryWriter(sess.sessionHandle, tempDir, 'agy', turnId);

  writer.accept({ type: 'turn_started' });
  writer.accept({ type: 'user_message', text: 'Generate split secret' });
  await writer.flush();

  // Split ghp_ token across multiple deltas and flushes
  // ghp_ + 36 alphanumeric characters = 40 chars total
  const secretGhp = 'ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
  const partsGhp = ['prefix text: g', 'hp_ABCDEF', 'GHIJKLMN', 'OPQRSTUV', 'WXYZ0123456789', ' suffix prose\n'];

  for (const part of partsGhp) {
    writer.accept({ type: 'assistant_delta', messageId: 'm1', text: part });
    await writer.flush();
  }

  // Split sk- token across multiple deltas and flushes
  const secretSk = 'sk-abcdefghijklmnopqrstuvwxyz123456';
  const partsSk = ['another: s', 'k-abcdefg', 'hijklmnop', 'qrstuvwxyz', '123456', ' end prose\n'];

  for (const part of partsSk) {
    writer.accept({ type: 'assistant_delta', messageId: 'm1', text: part });
    await writer.flush();
  }

  // Split URL credentials across multiple deltas and flushes
  const rawPassword = 'hunter2secret';
  const partsUrl = ['git clone https://bob:hunter2sec', 'ret@host/x repo\n'];
  for (const part of partsUrl) {
    writer.accept({ type: 'assistant_delta', messageId: 'm1', text: part });
    await writer.flush();
  }

  // Split token preceded by non-whitespace (e.g. dot) across deltas and flushes
  const dotToken = 'ghp_ABCDEFGHIJKLMN0123456789opqrstuvwxyz';
  const partsDot = ['config.ghp_ABCDEFGHIJKLMN', '0123456789opqrstuvwxyz finished\n'];
  for (const part of partsDot) {
    writer.accept({ type: 'assistant_delta', messageId: 'm1', text: part });
    await writer.flush();
  }

  // Split AKIA token across multiple deltas and flushes
  const secretAws = 'AKIAIOSFODNN7EXAMPLE';
  const partsAws = ['aws key: AKIAIOSF', 'ODNN7EXAMPLE done\n'];
  for (const part of partsAws) {
    writer.accept({ type: 'assistant_delta', messageId: 'm1', text: part });
    await writer.flush();
  }

  // Split JWT token across multiple deltas and flushes
  const secretJwt = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.signatureTail1234567890';
  const partsJwt = [
    'auth header: eyJh',
    'bGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.',
    'signatureTail1234567890 finished\n',
  ];
  for (const part of partsJwt) {
    writer.accept({ type: 'assistant_delta', messageId: 'm1', text: part });
    await writer.flush();
  }

  // Split Slack token across multiple deltas and flushes
  const secretSlack = `${SLACK_BOT}123456789012-3456789012345-abcdefghijklmnopqrstuvwx`;
  const partsSlack = [`slack key: ${SLACK_BOT}12345`, '6789012-3456789012345-abcdefghijklmnopqrstuvwx end\n'];
  for (const part of partsSlack) {
    writer.accept({ type: 'assistant_delta', messageId: 'm1', text: part });
    await writer.flush();
  }

  writer.accept({ type: 'turn_finished', status: 'completed' });
  await writer.flush();

  const logFile = path.join(getHistoryDir(), `${sess.sessionHandle}.jsonl`);
  const jsonFile = path.join(getHistoryDir(), `${sess.sessionHandle}.json`);
  const rawLog = fs.readFileSync(logFile, 'utf8');
  const rawJson = fs.readFileSync(jsonFile, 'utf8');

  // Verify the raw .jsonl and .json files NEVER contain unredacted secrets
  assert.ok(!rawLog.includes(secretGhp), '.jsonl must never contain raw unredacted ghp token');
  assert.ok(!rawLog.includes(secretSk), '.jsonl must never contain raw unredacted sk token');
  assert.ok(!rawLog.includes(rawPassword), '.jsonl must never contain raw unredacted URL password');
  assert.ok(!rawLog.includes('hunter2sec'), '.jsonl must never contain partial unredacted URL password');
  assert.ok(!rawLog.includes(dotToken), '.jsonl must never contain raw unredacted dot-prefixed token');
  assert.ok(!rawLog.includes('ghp_ABCDEFGHIJKLMN'), '.jsonl must never contain partial unredacted dot-prefixed token');
  assert.ok(!rawLog.includes(secretAws), '.jsonl must never contain raw unredacted aws token');
  assert.ok(!rawLog.includes('AKIAIOSF'), '.jsonl must never contain partial unredacted aws token');
  assert.ok(!rawLog.includes(secretJwt), '.jsonl must never contain raw unredacted JWT');
  assert.ok(!rawLog.includes('eyJhbGciOiJIUzI1Ni'), '.jsonl must never contain partial unredacted JWT header');
  assert.ok(!rawLog.includes(secretSlack), '.jsonl must never contain raw unredacted Slack token');
  assert.ok(!rawLog.includes(`${SLACK_BOT}12345`), '.jsonl must never contain partial unredacted Slack token');

  assert.ok(!rawJson.includes(secretGhp), '.json must never contain raw unredacted ghp token');
  assert.ok(!rawJson.includes(secretSk), '.json must never contain raw unredacted sk token');
  assert.ok(!rawJson.includes(rawPassword), '.json must never contain raw unredacted URL password');
  assert.ok(!rawJson.includes('hunter2sec'), '.json must never contain partial unredacted URL password');
  assert.ok(!rawJson.includes(dotToken), '.json must never contain raw unredacted dot-prefixed token');
  assert.ok(!rawJson.includes('ghp_ABCDEFGHIJKLMN'), '.json must never contain partial unredacted dot-prefixed token');
  assert.ok(!rawJson.includes(secretAws), '.json must never contain raw unredacted aws token');
  assert.ok(!rawJson.includes('AKIAIOSF'), '.json must never contain partial unredacted aws token');
  assert.ok(!rawJson.includes(secretJwt), '.json must never contain raw unredacted JWT');
  assert.ok(!rawJson.includes('eyJhbGciOiJIUzI1Ni'), '.json must never contain partial unredacted JWT header');
  assert.ok(!rawJson.includes(secretSlack), '.json must never contain raw unredacted Slack token');
  assert.ok(!rawJson.includes(`${SLACK_BOT}12345`), '.json must never contain partial unredacted Slack token');

  // Verify redacted token presence
  assert.ok(rawLog.includes('ghp_***[REDACTED]***'), '.jsonl must contain redacted ghp token');
  assert.ok(rawLog.includes('sk-***[REDACTED]***'), '.jsonl must contain redacted sk token');
  assert.ok(rawLog.includes('bob:***[REDACTED]***@host'), '.jsonl must contain redacted URL credentials');
  assert.ok(rawLog.includes('AKIA***[REDACTED]***'), '.jsonl must contain redacted aws token');
  assert.ok(rawLog.includes('eyJ***[REDACTED]***'), '.jsonl must contain redacted JWT');
  assert.ok(rawLog.includes('xox-***[REDACTED]***'), '.jsonl must contain redacted Slack token');

  const history = await getHistory(sess.sessionHandle);
  assert.ok(history);
  const msg = history.events.find(e => e.type === 'assistant_message');
  assert.ok(msg);
  assert.ok(msg.text.includes('ghp_***[REDACTED]***'));
  assert.ok(msg.text.includes('sk-***[REDACTED]***'));
  assert.ok(msg.text.includes('bob:***[REDACTED]***@host'));
  assert.ok(msg.text.includes('AKIA***[REDACTED]***'));
  assert.ok(msg.text.includes('eyJ***[REDACTED]***'));
  assert.ok(msg.text.includes('xox-***[REDACTED]***'));
});

test('streaming delta ending in potential secret prefix is held back until turn_finished', async () => {
  const sess = await createSession('agy', tempDir);
  const turnId = randomUUID();
  const writer = createHistoryWriter(sess.sessionHandle, tempDir, 'agy', turnId);

  writer.accept({ type: 'turn_started' });
  writer.accept({ type: 'user_message', text: 'Give advice' });
  await writer.flush();

  // Send delta ending in "id AKI" without newline or space, flushed separately
  writer.accept({ type: 'assistant_delta', messageId: 'm1', text: 'Connecting with id AKI' });
  await writer.flush();

  const logFile = path.join(getHistoryDir(), `${sess.sessionHandle}.jsonl`);
  const rawLogAfterFirstFlush = fs.readFileSync(logFile, 'utf8');
  assert.ok(!rawLogAfterFirstFlush.includes('AKI'), 'Potential secret prefix AKI must be held back from disk on intermediate flush');

  // Now flush turn_finished alone without any new deltas: rawAssembled sweep must commit held-back tail
  writer.accept({ type: 'turn_finished', status: 'completed' });
  await writer.flush();

  const rawLogAfterFinish = fs.readFileSync(logFile, 'utf8');
  assert.ok(rawLogAfterFinish.includes('AKI'), 'Held-back prefix is committed by rawAssembled sweep when turn finishes');

  const history = await getHistory(sess.sessionHandle);
  assert.ok(history);
  const msg = history.events.find(e => e.type === 'assistant_message');
  assert.ok(msg);
  assert.equal(msg.text, 'Connecting with id AKI');
});

test('resuming a session older than 7 days succeeds without lock timeout deadlock', async () => {
  const sess = await createSession('agy', tempDir);
  const logFile = path.join(getHistoryDir(), `${sess.sessionHandle}.jsonl`);
  const jsonFile = path.join(getHistoryDir(), `${sess.sessionHandle}.json`);

  // Write initial turn
  const writer1 = createHistoryWriter(sess.sessionHandle, tempDir, 'agy', randomUUID());
  writer1.accept({ type: 'turn_started' });
  writer1.accept({ type: 'user_message', text: 'Turn 1' });
  writer1.accept({ type: 'assistant_message', messageId: 'm1', text: 'Response 1' });
  writer1.accept({ type: 'turn_finished', status: 'completed' });
  await writer1.flush();

  // Age the history files past 7 days (e.g. 10 days ago)
  const tenDaysAgo = new Date(Date.now() - 10 * 24 * 3600 * 1000);
  fs.utimesSync(logFile, tenDaysAgo, tenDaysAgo);
  if (fs.existsSync(jsonFile)) {
    fs.utimesSync(jsonFile, tenDaysAgo, tenDaysAgo);
  }

  // Resume the session with a new turn
  const writer2 = createHistoryWriter(sess.sessionHandle, tempDir, 'agy', randomUUID());
  writer2.accept({ type: 'turn_started' });
  writer2.accept({ type: 'user_message', text: 'Turn 2' });
  writer2.accept({ type: 'assistant_message', messageId: 'm2', text: 'Response 2' });
  writer2.accept({ type: 'turn_finished', status: 'completed' });

  // Must not throw lock timeout or fail
  await writer2.flush();

  const history = await getHistory(sess.sessionHandle);
  assert.ok(history);
  const messages = history.events.filter(e => e.type === 'assistant_message');
  assert.equal(messages.length, 2);
  assert.equal(messages[1].text, 'Response 2');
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

test('capacity limits are strictly enforced during append-only writes', async () => {
  const sess = await createSession('agy', tempDir);
  const writer = createHistoryWriter(sess.sessionHandle, tempDir, 'agy', randomUUID());

  // Oversized message exceeding 10MB session limit must fail on flush
  for (let i = 0; i < 11; i++) {
    writer.accept({ type: 'assistant_message', messageId: `msg-${i}`, text: 'X'.repeat(1024 * 1024) });
  }

  await assert.rejects(async () => {
    await writer.flush();
  }, /History session limit reached\./);
});

test('pagination is deterministically indexed by event sequence', async () => {
  const sess = await createSession('agy', tempDir);
  const writer = createHistoryWriter(sess.sessionHandle, tempDir, 'agy', randomUUID());

  writer.accept({ type: 'turn_started' });
  writer.accept({ type: 'user_message', text: 'Prompt 1' });
  writer.accept({ type: 'assistant_message', messageId: 'm1', text: 'Answer 1' });
  writer.accept({ type: 'turn_finished', status: 'completed' });
  await writer.flush();

  const writer2 = createHistoryWriter(sess.sessionHandle, tempDir, 'agy', randomUUID());
  writer2.accept({ type: 'turn_started' });
  writer2.accept({ type: 'user_message', text: 'Prompt 2' });
  writer2.accept({ type: 'assistant_message', messageId: 'm2', text: 'Answer 2' });
  writer2.accept({ type: 'turn_finished', status: 'completed' });
  await writer2.flush();

  // Page 1 with limit=3
  const page1 = await sessionHistory(sess.sessionHandle, tempDir, undefined, 3);
  assert.equal(page1.events.length, 3);
  assert.ok(page1.nextCursor, 'Next cursor must be present');

  // Verify cursor format: contains sequence after
  const decodedCursor = JSON.parse(Buffer.from(page1.nextCursor, 'base64url').toString('utf8'));
  assert.equal(decodedCursor.handle, sess.sessionHandle);
  assert.equal(decodedCursor.after, 3);

  // Page 2
  const page2 = await sessionHistory(sess.sessionHandle, tempDir, page1.nextCursor, 3);
  assert.equal(page2.events.length, 3);
  assert.equal(page2.events[0].sequence, 4);

  // Remaining events on page 3
  const page3 = await sessionHistory(sess.sessionHandle, tempDir, page2.nextCursor, 3);
  assert.equal(page3.events.length, 2);
  assert.equal(page3.nextCursor, null, 'No next cursor on final page');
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

test('sessionHistory uses binary search pagination and in-memory cache', async () => {
  clearHistoryCache();
  const testDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'coagent8-perf-history-'));
  const session = await createSession('codex', testDir);
  const handle = session.sessionHandle;

  const writer = createHistoryWriter(handle, testDir, 'codex', 'turn-1');
  writer.accept({ type: 'user_message', text: 'Generate performance events' });
  for (let i = 0; i < 20; i++) {
    writer.accept({ type: 'status', message: `Step ${i} completed` });
  }
  writer.accept({ type: 'assistant_message', messageId: 'm1', text: 'All operations finished successfully.' });
  writer.accept({ type: 'turn_finished', status: 'completed' });
  await writer.flush();

  // Page 1: fetch first 10 events
  const page1 = await sessionHistory(handle, testDir, undefined, 10);
  assert.equal(page1.events.length, 10);
  assert.ok(page1.nextCursor, 'Cursor provided for next page');

  // Page 2: fetch next 10 events via cursor
  const page2 = await sessionHistory(handle, testDir, page1.nextCursor, 10);
  assert.equal(page2.events.length, 10);
  assert.notEqual(page1.events[0].sequence, page2.events[0].sequence);

  // In-memory cache should fulfill getHistory rapidly
  const cachedHistory = await getHistory(handle);
  assert.ok(cachedHistory);
  assert.equal(cachedHistory.sessionHandle, handle);

  // Invalidation
  invalidateHistoryCache(handle);
  clearHistoryCache();

  await deleteHistory(handle, testDir);
  await closeSession(handle, testDir);
  await fsp.rm(testDir, { recursive: true, force: true });
});

test('getHistory returns defensive copies protecting cached snapshots from mutation', async () => {
  clearHistoryCache();
  const testDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'coagent8-perf-defensive-'));
  const session = await createSession('codex', testDir);
  const handle = session.sessionHandle;

  const writer = createHistoryWriter(handle, testDir, 'codex', 'turn-1');
  writer.accept({ type: 'user_message', text: 'Immutable cache test' });
  writer.accept({ type: 'error', error: { code: 'CLI_NOT_FOUND', message: 'Original error', retryable: false } });
  writer.accept({ type: 'turn_finished', status: 'completed' });
  await writer.flush();

  const h1 = await getHistory(handle);
  assert.ok(h1);
  const originalLength = h1.events.length;

  // Mutate existing events and nested error objects in returned snapshot
  h1.events[0].text = 'MUTATED_USER_MESSAGE';
  h1.events[0].sequence = 8888;
  if (h1.events[1].type === 'error' && h1.events[1].error) {
    h1.events[1].error.message = 'MUTATED_ERROR_MESSAGE';
  }

  // Push new event into returned array and alter sequence counter
  h1.events.push({
    schemaVersion: 1,
    eventId: 'rogue-id',
    turnId: 'rogue-turn',
    sessionHandle: handle,
    provider: 'codex',
    sequence: 999,
    timestamp: new Date().toISOString(),
    type: 'status',
    message: 'corrupted',
  });
  h1.nextSequence = 1000;

  // Second read from cache should not contain any mutations
  const h2 = await getHistory(handle);
  assert.ok(h2);
  assert.equal(h2.events.length, originalLength);
  assert.equal(h2.nextSequence, 4);
  assert.equal(h2.events[0].text, 'Immutable cache test');
  assert.equal(h2.events[0].sequence, 1);
  if (h2.events[1].type === 'error' && h2.events[1].error) {
    assert.equal(h2.events[1].error.message, 'Original error');
  }
  assert.ok(!h2.events.some(e => e.eventId === 'rogue-id'));

  // sessionHistory pagination should also return pristine events
  const page = await sessionHistory(handle, testDir);
  assert.equal(page.events[0].text, 'Immutable cache test');
  if (page.events[1].type === 'error' && page.events[1].error) {
    assert.equal(page.events[1].error.message, 'Original error');
  }

  clearHistoryCache();
  await deleteHistory(handle, testDir);
  await closeSession(handle, testDir);
  await fsp.rm(testDir, { recursive: true, force: true });
});

test('history reports byte-limit failures, expires old local files and supports explicit disable', async () => {
  const old = await createSession('agy', tempDir),
    writer = createHistoryWriter(old.sessionHandle, tempDir, 'agy', randomUUID());
  writer.accept({ type: 'user_message', text: 'old public' });
  await writer.flush();
  const file = path.join(tempDir, 'history', old.sessionHandle + '.json');
  fs.utimesSync(file, new Date(0), new Date(0));
  const fresh = await createSession('agy', tempDir),
    next = createHistoryWriter(fresh.sessionHandle, tempDir, 'agy', randomUUID());
  next.accept({ type: 'turn_started' });
  await next.flush();
  assert.equal(fs.existsSync(file), false);
  const full = createHistoryWriter(fresh.sessionHandle, tempDir, 'agy', randomUUID());
  for (let i = 0; i < 10; i++) full.accept({ type: 'assistant_message', messageId: 'large-' + i, text: 'x'.repeat(1024 * 1024) });
  await assert.rejects(full.flush(), /session limit/);
  assert.equal((await sessionHistory(fresh.sessionHandle, tempDir)).events.length, 1);
  process.env.coagent8_HISTORY = 'off';
  try {
    const disabled = createHistoryWriter(fresh.sessionHandle, tempDir, 'agy', randomUUID());
    assert.equal(disabled.disabled, true);
    disabled.accept({ type: 'user_message', text: 'never persisted' });
    await disabled.flush();
  } finally {
    delete process.env.coagent8_HISTORY;
  }
  assert.equal((await sessionHistory(fresh.sessionHandle, tempDir)).events.length, 1);
});

test('a turn with coagent8_HISTORY=off removes expired histories, not that of its own session (#422)', async () => {
  const archived = async () => {
    const { sessionHandle } = await createSession('agy', tempDir);
    const writer = createHistoryWriter(sessionHandle, tempDir, 'agy', randomUUID());
    writer.accept({ type: 'user_message', text: 'stored before' });
    await writer.flush();
    const files = ['.jsonl', '.json'].map(extension => path.join(getHistoryDir(), sessionHandle + extension));
    const nineDaysAgo = new Date(Date.now() - 9 * 24 * 3600 * 1000);
    return { sessionHandle, files, expire: () => files.forEach(file => fs.utimesSync(file, nineDaysAgo, nineDaysAgo)) };
  };
  const expired = await archived();
  const resumed = await archived();
  expired.expire();
  resumed.expire();
  process.env.coagent8_HISTORY = 'off';
  try {
    const writer = createHistoryWriter(resumed.sessionHandle, tempDir, 'agy', randomUUID());
    writer.accept({ type: 'turn_started' });
    await writer.flush();
  } finally {
    delete process.env.coagent8_HISTORY;
  }
  assert.deepEqual(expired.files.map(fs.existsSync), [false, false]);
  assert.deepEqual(resumed.files.map(fs.existsSync), [true, true]);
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
  let asked = 0;
  setSessionActivityChecker(handle => handle === sessionHandle && ++asked > 1);
  t.after(() => setSessionActivityChecker(isSessionActive));
  const total = await pruneHistoryDirectory();
  assert.deepEqual(files.map(fs.existsSync), [true, true]);
  const onDisk = fs
    .readdirSync(getHistoryDir())
    .filter(name => /^syn_sess_.*\.jsonl?$/.test(name))
    .reduce((sum, name) => sum + fs.statSync(path.join(getHistoryDir(), name)).size, 0);
  assert.equal(total, onDisk, 'a file that stays is counted');
});

test('history survives a fresh process and failed turns; duplicate native snapshots are canonical', async () => {
  const s = await createSession('agy', tempDir),
    turn = randomUUID();
  const writer = createHistoryWriter(s.sessionHandle, tempDir, 'agy', turn);
  writer.accept({ type: 'turn_started' });
  writer.accept({ type: 'user_message', text: 'public user' });
  writer.accept({ type: 'assistant_delta', messageId: 'm', text: 'draft' });
  await writer.flush();
  writer.accept({ type: 'assistant_message', messageId: 'm', text: 'final' });
  writer.accept({ type: 'assistant_message', messageId: 'm', text: 'final' });
  writer.accept({ type: 'error', error: { code: 'AUTH_REQUIRED', message: 'token=fixtureSecret', retryable: false } });
  writer.accept({ type: 'turn_finished', status: 'failed' });
  await writer.flush();
  const code = `const {sessionHistory}=require(process.argv[1]);sessionHistory(process.argv[2],process.argv[3]).then(h=>process.stdout.write(JSON.stringify(h)));`;
  const output = await new Promise((resolve, reject) => {
    const p = spawn(
      process.execPath,
      ['--require', 'tsx/cjs', '-e', code, path.resolve(__dirname, '../..', 'src/sessions/history/index.ts'), s.sessionHandle, tempDir],
      { env: { ...process.env }, windowsHide: true },
    );
    let out = '';
    p.stdout.on('data', d => (out += d));
    p.on('error', reject);
    p.on('exit', c => (c === 0 ? resolve(out) : reject(new Error('history subprocess failed'))));
  });
  const h = JSON.parse(output);
  assert.equal(h.events.filter(e => e.type === 'assistant_message').length, 1);
  assert.equal(h.events.find(e => e.type === 'assistant_message').text, 'final');
  assert.ok(!output.includes('fixtureSecret'));
});

test('live pagination rejects a changed snapshot so final assistant text is never silently skipped', async () => {
  const s = await createSession('agy', tempDir),
    w = createHistoryWriter(s.sessionHandle, tempDir, 'agy', randomUUID());
  w.accept({ type: 'assistant_delta', messageId: 'm', text: 'draft' });
  w.accept({ type: 'status', message: 'running' });
  await w.flush();
  const before = await sessionHistory(s.sessionHandle, tempDir, undefined, 1);
  assert.equal(before.events[0].text, 'draft');
  assert.ok(before.nextCursor);
  w.accept({ type: 'assistant_message', messageId: 'm', text: 'final' });
  w.accept({ type: 'turn_finished', status: 'completed' });
  await w.flush();
  await assert.rejects(sessionHistory(s.sessionHandle, tempDir, before.nextCursor, 1), /HISTORY_CHANGED.*restart/);
  const after = await sessionHistory(s.sessionHandle, tempDir);
  assert.equal(after.events.filter(e => e.type === 'assistant_message').length, 1);
  assert.equal(after.events[0].text, 'final');
  assert.notEqual(before.revision, after.revision);
});

test('history fragment pagination returns the whole large UTF-8 message at limit=1 without skipping an unreturned prefix', async () => {
  const s = await createSession('agy', tempDir),
    writer = createHistoryWriter(s.sessionHandle, tempDir, 'agy', randomUUID());
  const text = '😀"\n'.repeat(100000);
  writer.accept({ type: 'turn_started' });
  writer.accept({ type: 'assistant_message', messageId: 'large', text });
  await writer.flush();
  let cursor,
    joined = '',
    pages = 0;
  do {
    const page = await sessionHistory(s.sessionHandle, tempDir, cursor, 1);
    assert.ok(Buffer.byteLength(JSON.stringify(page)) < 256 * 1024);
    joined += page.events
      .filter(e => e.type === 'assistant_message')
      .map(e => e.text)
      .join('');
    cursor = page.nextCursor;
    pages++;
    assert.ok(pages < 20);
  } while (cursor);
  assert.equal(joined, text);
  assert.ok(pages > 1);
});

test('history fragments split only at UTF-8 character boundaries, whatever the page budget leaves', () => {
  const { paginateHistory } = require('../../src/sessions/history/page.ts');
  // Each prefix length moves the fragment cut by one byte across the 4-byte characters.
  for (let prefix = 0; prefix < 4; prefix++) {
    const text = 'a'.repeat(prefix) + '😀'.repeat(60000);
    const history = {
      revision: randomUUID(),
      events: [{ type: 'assistant_message', sequence: 1, eventId: randomUUID(), turnId: randomUUID(), messageId: 'large', text }],
    };
    let cursor,
      joined = '',
      pages = 0;
    do {
      const page = paginateHistory(history, 'fixture-handle', cursor, 1);
      for (const event of page.events) {
        assert.ok(!event.text.includes('�'), `no replacement character (prefix ${prefix}, page ${pages})`);
        joined += event.text;
      }
      cursor = page.nextCursor;
      pages++;
      assert.ok(pages < 20);
    } while (cursor);
    assert.equal(joined, text, `prefix ${prefix}`);
    assert.ok(pages > 1);
  }
});
test('oversized provider metadata cannot hang history pagination', async () => {
  const s = await createSession('agy', tempDir),
    writer = createHistoryWriter(s.sessionHandle, tempDir, 'agy', randomUUID());
  assert.throws(() => writer.accept({ type: 'assistant_message', messageId: 'x'.repeat(300 * 1024), text: 'short' }), /identifier/);
  const { createGeminiCollector } = require('../../src/backends/agy/collector.ts');
  assert.throws(
    () =>
      createGeminiCollector().line(
        JSON.stringify({ type: 'message', role: 'assistant', message_id: 'x'.repeat(300 * 1024), content: 'short' }),
      ),
    /metadata/,
  );
  writer.accept({ type: 'assistant_message', messageId: 'safe', text: 'short' });
  await writer.flush();
  const file = path.join(tempDir, 'history', s.sessionHandle + '.json'),
    raw = JSON.parse(fs.readFileSync(file));
  raw.events[0].messageId = 'x'.repeat(300 * 1024);
  fs.writeFileSync(file, JSON.stringify(raw));
  await assert.rejects(sessionHistory(s.sessionHandle, tempDir), /identifier/);
});

test('AX-001f: a turn keeps its token usage in history, and turns without usage still load', async () => {
  const { sessionHistory: readHistory } = require('../../src/sessions/history/index.ts');
  const sess = await createSession('agy', tempDir);
  const usage = { source: 'provider', inputTokens: 120, cachedInputTokens: 100, outputTokens: 30, reasoningTokens: 10, totalTokens: 150 };
  const first = createHistoryWriter(sess.sessionHandle, tempDir, 'agy', randomUUID());
  first.accept({ type: 'turn_started' });
  first.accept({ type: 'user_message', text: 'first' });
  first.accept({ type: 'assistant_message', messageId: 'm1', text: 'answer' });
  first.accept({ type: 'turn_finished', status: 'completed', usage });
  await first.flush();
  const second = createHistoryWriter(sess.sessionHandle, tempDir, 'agy', randomUUID());
  second.accept({ type: 'turn_started' });
  second.accept({ type: 'user_message', text: 'second' });
  second.accept({ type: 'turn_finished', status: 'completed' });
  await second.flush();
  const stopped = createHistoryWriter(sess.sessionHandle, tempDir, 'agy', randomUUID());
  stopped.accept({ type: 'turn_started' });
  stopped.accept({ type: 'turn_finished', status: 'cancelled', usage: { ...usage, incomplete: true } });
  await stopped.flush();
  // Invalid usage (a negative, a false flag or an unknown field) is refused like any invalid event.
  const third = createHistoryWriter(sess.sessionHandle, tempDir, 'agy', randomUUID());
  assert.throws(
    () => third.accept({ type: 'turn_finished', status: 'completed', usage: { source: 'provider', inputTokens: -1 } }),
    /Invalid token usage/,
  );
  assert.throws(
    () => third.accept({ type: 'turn_finished', status: 'completed', usage: { source: 'provider', bogus: 3 } }),
    /Invalid token usage/,
  );
  assert.throws(
    () => third.accept({ type: 'turn_finished', status: 'completed', usage: { source: 'provider', incomplete: false } }),
    /Invalid token usage/,
  );
  const page = await readHistory(sess.sessionHandle, tempDir, undefined, 100);
  const finished = page.events.filter(e => e.type === 'turn_finished');
  assert.equal(finished.length, 3);
  assert.deepEqual(finished[0].usage, usage);
  assert.equal(finished[1].usage, undefined, 'a turn without usage loads unchanged');
  assert.deepEqual(finished[2].usage, { ...usage, incomplete: true });
});

test('latest-page and backward pagination traverse a 1000-event consolidated history without gaps or duplicates', async () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent8-hist-latest-'));
  const otherWorkspace = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent8-hist-latest-other-'));
  try {
    const sess = await createSession('codex', workspace);
    const handle = sess.sessionHandle;
    const writer = createHistoryWriter(handle, workspace, 'codex', randomUUID());
    writer.accept({ type: 'turn_started' });
    writer.accept({ type: 'user_message', text: 'Long delegate task' });
    // Produce ~1000 canonical events including deltas that consolidate into messages.
    for (let i = 0; i < 480; i++) {
      writer.accept({ type: 'tool_started', toolId: `tool-${i}`, name: `op_${i % 5}` });
      writer.accept({ type: 'tool_finished', toolId: `tool-${i}`, name: `op_${i % 5}`, success: i % 7 !== 0 });
      if (i % 20 === 0) {
        writer.accept({ type: 'assistant_delta', messageId: `msg-${i}`, text: `part-a-${i} ` });
        writer.accept({ type: 'assistant_delta', messageId: `msg-${i}`, text: `part-b-${i}` });
        writer.accept({ type: 'assistant_message', messageId: `msg-${i}`, text: `consolidated-${i}` });
      }
    }
    writer.accept({ type: 'tool_started', toolId: 'running-tool', name: 'final_check' });
    await writer.flush();

    const canonical = await getHistory(handle);
    assert.ok(canonical.events.length >= 980, `expected ~1000 canonical events, got ${canonical.events.length}`);

    // 1. Latest 25 canonical events, returned oldest-first
    const latest = await sessionHistory(handle, workspace, undefined, 25, { from: 'end' });
    assert.equal(latest.events.length, 25);
    assert.deepEqual(
      latest.events.map(e => e.eventId),
      canonical.events.slice(-25).map(e => e.eventId),
    );
    assert.equal(latest.events.at(-1).type, 'tool_started');
    assert.equal(latest.events.at(-1).name, 'final_check');
    assert.ok(latest.nextCursor, 'older pages remain');

    // 2. Walk backwards to the start without gaps or duplicates (both with from omitted and from:'end')
    const pages = [latest.events];
    let cursor = latest.nextCursor;
    let step = 0;
    while (cursor) {
      const opts = step % 2 === 0 ? undefined : { from: 'end' };
      const page = await sessionHistory(handle, workspace, cursor, 100, opts);
      assert.ok(page.events.length > 0);
      for (let i = 1; i < page.events.length; i++) {
        assert.ok(page.events[i].sequence > page.events[i - 1].sequence, 'each backward page is oldest-first');
      }
      pages.push(page.events);
      cursor = page.nextCursor;
      step++;
      assert.ok(step < 50, 'bounded backward walk');
    }
    const reconstructed = pages.reverse().flat();
    assert.deepEqual(
      reconstructed.map(e => e.eventId),
      canonical.events.map(e => e.eventId),
      'backward pagination reconstructs full canonical history without gaps or duplicates',
    );

    // 3. messagesOnly applied before choosing latest N
    const canonicalMessages = canonical.events.filter(e => e.type === 'user_message' || e.type === 'assistant_message');
    const latestMsgs = await sessionHistory(handle, workspace, undefined, 5, { from: 'end', messagesOnly: true });
    assert.equal(latestMsgs.events.length, 5);
    assert.deepEqual(
      latestMsgs.events.map(e => e.eventId),
      canonicalMessages.slice(-5).map(e => e.eventId),
    );
    assert.equal(latestMsgs.events.at(-1).text, 'consolidated-460');

    const msgPages = [latestMsgs.events];
    let msgCursor = latestMsgs.nextCursor;
    while (msgCursor) {
      const p = await sessionHistory(handle, workspace, msgCursor, 7, { from: 'end', messagesOnly: true });
      msgPages.push(p.events);
      msgCursor = p.nextCursor;
    }
    assert.deepEqual(
      msgPages
        .reverse()
        .flat()
        .map(e => e.eventId),
      canonicalMessages.map(e => e.eventId),
      'messagesOnly backward pagination recovers all messages without gaps or duplicates',
    );

    // 4. Workspace isolation enforced on from:'end'
    await assert.rejects(sessionHistory(handle, otherWorkspace, undefined, 10, { from: 'end' }), /History not found in this workspace/);

    // 5. Cursor direction mismatch is rejected
    const fwdPage = await sessionHistory(handle, workspace, undefined, 10, { from: 'start' });
    await assert.rejects(sessionHistory(handle, workspace, fwdPage.nextCursor, 10, { from: 'end' }), /Invalid history cursor/);
    await assert.rejects(sessionHistory(handle, workspace, latest.nextCursor, 10, { from: 'start' }), /Invalid history cursor/);

    // 6. History growing between backward calls raises HISTORY_CHANGED
    writer.accept({ type: 'tool_finished', toolId: 'running-tool', name: 'final_check', success: true });
    writer.accept({ type: 'turn_finished', status: 'completed' });
    await writer.flush();
    await assert.rejects(sessionHistory(handle, workspace, latest.nextCursor, 25, { from: 'end' }), /HISTORY_CHANGED.*restart/);
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true });
    fs.rmSync(otherWorkspace, { recursive: true, force: true });
  }
});

test('backward pagination splits oversized multibyte messages at UTF-8 boundaries without gaps or duplicates', async () => {
  const { paginateHistory } = require('../../src/sessions/history/page.ts');
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent8-hist-bwd-frag-'));
  try {
    const sess = await createSession('agy', workspace);
    const writer = createHistoryWriter(sess.sessionHandle, workspace, 'agy', randomUUID());
    const text = '😀"\n'.repeat(100000);
    writer.accept({ type: 'turn_started' });
    writer.accept({ type: 'user_message', text: 'first prompt' });
    writer.accept({ type: 'assistant_message', messageId: 'large', text });
    writer.accept({ type: 'turn_finished', status: 'completed' });
    await writer.flush();

    const pages = [];
    let cursor;
    let count = 0;
    do {
      const page = await sessionHistory(sess.sessionHandle, workspace, cursor, 2, { from: 'end' });
      assert.ok(Buffer.byteLength(JSON.stringify(page)) < 256 * 1024);
      for (const ev of page.events) {
        if (typeof ev.text === 'string') {
          assert.ok(!ev.text.includes('\ufffd'), 'no replacement character in backward fragment');
        }
      }
      pages.push(page.events);
      cursor = page.nextCursor;
      count++;
      assert.ok(count < 20);
    } while (cursor);

    const chronological = pages.reverse().flat();
    assert.equal(chronological[0].type, 'turn_started');
    assert.equal(chronological[1].type, 'user_message');
    assert.equal(chronological[1].text, 'first prompt');
    assert.equal(chronological.at(-1).type, 'turn_finished');
    const reassembled = chronological
      .filter(e => e.type === 'assistant_message')
      .map(e => e.text)
      .join('');
    assert.equal(reassembled, text);

    // Also test all 4 byte alignments across 4-byte UTF-8 characters in backward mode.
    for (let prefix = 0; prefix < 4; prefix++) {
      const alignedText = 'a'.repeat(prefix) + '😀'.repeat(60000);
      const history = {
        revision: randomUUID(),
        events: [
          { type: 'assistant_message', sequence: 1, eventId: randomUUID(), turnId: randomUUID(), messageId: 'large', text: alignedText },
        ],
      };
      const chunks = [];
      let c;
      let p = 0;
      do {
        const page = paginateHistory(history, 'fixture-handle', c, 1, { from: 'end' });
        for (const event of page.events) {
          assert.ok(!event.text.includes('\ufffd'), `no replacement character (prefix ${prefix}, page ${p})`);
          chunks.push(event.text);
        }
        c = page.nextCursor;
        p++;
        assert.ok(p < 20);
      } while (c);
      assert.equal(chunks.reverse().join(''), alignedText, `backward prefix ${prefix}`);
      assert.ok(p > 1);
    }
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true });
  }
});

test('messages expanding 6x in JSON (U+0001) and multibyte messages split cleanly in both directions without empty pages', async () => {
  const { PAGE_LIMIT } = require('../../src/sessions/history/page.ts');
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent8-hist-ctrl-'));
  try {
    for (const [label, bigText] of [
      ['control-chars-45k', '\u0001'.repeat(45000)],
      ['control-chars-100k', '\u0001'.repeat(100000)],
      ['multibyte', '😀\u0001'.repeat(60000)],
    ]) {
      const sess = await createSession('agy', workspace);
      const writer = createHistoryWriter(sess.sessionHandle, workspace, 'agy', randomUUID());
      writer.accept({ type: 'turn_started' });
      writer.accept({ type: 'user_message', text: `before-${label}` });
      writer.accept({ type: 'assistant_message', messageId: 'big', text: bigText });
      writer.accept({ type: 'turn_finished', status: 'completed' });
      await writer.flush();

      // Forward direction
      const fwdPages = [];
      let fwdCursor;
      do {
        const page = await sessionHistory(sess.sessionHandle, workspace, fwdCursor, 2, { from: 'start' });
        assert.ok(page.events.length > 0, `${label} forward page must never be empty`);
        assert.ok(Buffer.byteLength(JSON.stringify(page)) <= PAGE_LIMIT, `${label} forward page fits PAGE_LIMIT`);
        for (const ev of page.events) {
          if (typeof ev.text === 'string') assert.ok(!ev.text.includes('\ufffd'));
        }
        fwdPages.push(page.events);
        fwdCursor = page.nextCursor;
        assert.ok(fwdPages.length < 20);
      } while (fwdCursor);

      const fwdAll = fwdPages.flat();
      assert.equal(fwdAll[0].type, 'turn_started');
      assert.equal(fwdAll[1].text, `before-${label}`);
      assert.equal(fwdAll.at(-1).type, 'turn_finished');
      assert.equal(
        fwdAll
          .filter(e => e.type === 'assistant_message')
          .map(e => e.text)
          .join(''),
        bigText,
        `${label} forward fragments concatenate to original text`,
      );

      // Backward direction
      const bwdPages = [];
      let bwdCursor;
      do {
        const page = await sessionHistory(sess.sessionHandle, workspace, bwdCursor, 2, { from: 'end' });
        assert.ok(page.events.length > 0, `${label} backward page must never be empty`);
        assert.ok(Buffer.byteLength(JSON.stringify(page)) <= PAGE_LIMIT, `${label} backward page fits PAGE_LIMIT`);
        for (const ev of page.events) {
          if (typeof ev.text === 'string') assert.ok(!ev.text.includes('\ufffd'));
        }
        bwdPages.push(page.events);
        bwdCursor = page.nextCursor;
        assert.ok(bwdPages.length < 20);
      } while (bwdCursor);

      const bwdAll = bwdPages.reverse().flat();
      assert.equal(bwdAll[0].type, 'turn_started');
      assert.equal(bwdAll[1].text, `before-${label}`);
      assert.equal(bwdAll.at(-1).type, 'turn_finished');
      assert.equal(
        bwdAll
          .filter(e => e.type === 'assistant_message')
          .map(e => e.text)
          .join(''),
        bigText,
        `${label} backward fragments concatenate to original text`,
      );
    }
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true });
  }
});
