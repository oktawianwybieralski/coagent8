require('../helpers/open-state.cjs');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { spawn } = require('node:child_process');
// The Slack prefix is joined at run time, so the source holds no literal token that GitHub
// push protection reports (FEEDBACK-060j).
const SLACK_BOT = ['xo', 'xb-'].join('');

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent8-sessions-history-'));
process.env.coagent8_DIR = tempDir;

const { createHistoryWriter, sessionHistory, getHistory } = require('../../src/sessions/history/index.ts');
const { sanitize } = require('../../src/sessions/history/types.ts');
const { createSession } = require('../../src/sessions/session.ts');
const { truncateToByteLength } = require('../../src/execution/runtime/stream.ts');
const { ageHistory, damageFirstEvent, hasHistory, storedHistoryText } = require('../helpers/records.cjs');

test.after(() => fs.rmSync(tempDir, { recursive: true, force: true }));

test('a Context7 key that the size limit of a message cuts never reaches the history, also after a word character (#227)', async () => {
  const sess = await createSession('codex', tempDir);
  const writer = createHistoryWriter(sess.sessionHandle, tempDir, 'codex', randomUUID());
  const key = ['ctx7sk', 'a1B2c3D4-e5F6-a1B2-c3D4-e5F6a1B2c3D4'].join('-');
  const cut = `prefix_${key.slice(0, 18)}...[truncated]`;
  const text = `${'word '.repeat(300_000).slice(0, 1024 * 1024 - cut.length)}prefix_${key}`;
  assert.ok(truncateToByteLength(text, 1024 * 1024).endsWith(cut), 'the limit cuts the key where the test wants it');
  writer.accept({ type: 'turn_started' });
  writer.accept({ type: 'assistant_delta', messageId: 'm1', text });
  writer.accept({ type: 'turn_finished', status: 'completed' });
  await writer.flush();
  const stored = storedHistoryText(sess.sessionHandle);
  assert.ok(stored.includes('prefix_***[REDACTED]***'), 'the end of the message is stored');
  assert.ok(!stored.includes(key.slice(7, 18)));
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

  const stored = storedHistoryText(sess.sessionHandle);

  // Verify that what is stored NEVER contains unredacted secrets
  assert.ok(!stored.includes(secretGhp), 'the store must never contain raw unredacted ghp token');
  assert.ok(!stored.includes(secretSk), 'the store must never contain raw unredacted sk token');
  assert.ok(!stored.includes(rawPassword), 'the store must never contain raw unredacted URL password');
  assert.ok(!stored.includes('hunter2sec'), 'the store must never contain partial unredacted URL password');
  assert.ok(!stored.includes(dotToken), 'the store must never contain raw unredacted dot-prefixed token');
  assert.ok(!stored.includes('ghp_ABCDEFGHIJKLMN'), 'the store must never contain partial unredacted dot-prefixed token');
  assert.ok(!stored.includes(secretAws), 'the store must never contain raw unredacted aws token');
  assert.ok(!stored.includes('AKIAIOSF'), 'the store must never contain partial unredacted aws token');
  assert.ok(!stored.includes(secretJwt), 'the store must never contain raw unredacted JWT');
  assert.ok(!stored.includes('eyJhbGciOiJIUzI1Ni'), 'the store must never contain partial unredacted JWT header');
  assert.ok(!stored.includes(secretSlack), 'the store must never contain raw unredacted Slack token');
  assert.ok(!stored.includes(`${SLACK_BOT}12345`), 'the store must never contain partial unredacted Slack token');

  // Verify redacted token presence
  assert.ok(stored.includes('ghp_***[REDACTED]***'), 'the store must contain redacted ghp token');
  assert.ok(stored.includes('sk-***[REDACTED]***'), 'the store must contain redacted sk token');
  assert.ok(stored.includes('bob:***[REDACTED]***@host'), 'the store must contain redacted URL credentials');
  assert.ok(stored.includes('AKIA***[REDACTED]***'), 'the store must contain redacted aws token');
  assert.ok(stored.includes('eyJ***[REDACTED]***'), 'the store must contain redacted JWT');
  assert.ok(stored.includes('xox-***[REDACTED]***'), 'the store must contain redacted Slack token');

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

  assert.ok(
    !storedHistoryText(sess.sessionHandle).includes('id AKI'),
    'Potential secret prefix AKI must be held back from disk on intermediate flush',
  );

  // Now flush turn_finished alone without any new deltas: rawAssembled sweep must commit held-back tail
  writer.accept({ type: 'turn_finished', status: 'completed' });
  await writer.flush();

  assert.ok(
    storedHistoryText(sess.sessionHandle).includes('AKI'),
    'Held-back prefix is committed by rawAssembled sweep when turn finishes',
  );

  const history = await getHistory(sess.sessionHandle);
  assert.ok(history);
  const msg = history.events.find(e => e.type === 'assistant_message');
  assert.ok(msg);
  assert.equal(msg.text, 'Connecting with id AKI');
});

test('resuming a session older than 7 days succeeds without lock timeout deadlock', async () => {
  const sess = await createSession('agy', tempDir);

  // Write initial turn
  const writer1 = createHistoryWriter(sess.sessionHandle, tempDir, 'agy', randomUUID());
  writer1.accept({ type: 'turn_started' });
  writer1.accept({ type: 'user_message', text: 'Turn 1' });
  writer1.accept({ type: 'assistant_message', messageId: 'm1', text: 'Response 1' });
  writer1.accept({ type: 'turn_finished', status: 'completed' });
  await writer1.flush();

  // Age the history past 7 days (e.g. 10 days ago)
  ageHistory(sess.sessionHandle, new Date(Date.now() - 10 * 24 * 3600 * 1000));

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

test('history reports byte-limit failures, expires old local files and supports explicit disable', async () => {
  const old = await createSession('agy', tempDir),
    writer = createHistoryWriter(old.sessionHandle, tempDir, 'agy', randomUUID());
  writer.accept({ type: 'user_message', text: 'old public' });
  await writer.flush();
  ageHistory(old.sessionHandle, new Date(0));
  const fresh = await createSession('agy', tempDir),
    next = createHistoryWriter(fresh.sessionHandle, tempDir, 'agy', randomUUID());
  next.accept({ type: 'turn_started' });
  await next.flush();
  assert.equal(storedHistoryText(old.sessionHandle), '');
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
    return sessionHandle;
  };
  const expired = await archived();
  const resumed = await archived();
  for (const handle of [expired, resumed]) ageHistory(handle, new Date(Date.now() - 9 * 24 * 3600 * 1000));
  process.env.coagent8_HISTORY = 'off';
  try {
    const writer = createHistoryWriter(resumed, tempDir, 'agy', randomUUID());
    writer.accept({ type: 'turn_started' });
    await writer.flush();
  } finally {
    delete process.env.coagent8_HISTORY;
  }
  assert.equal(hasHistory(expired), false);
  assert.equal(hasHistory(resumed), true);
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
  damageFirstEvent(s.sessionHandle);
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

test('the reason of a failed tool is stored bounded and redacted; a record without it reads as before (#227)', async () => {
  const sess = await createSession('codex', tempDir);
  const key = `sk-${'a1B2'.repeat(8)}`;
  const writer = createHistoryWriter(sess.sessionHandle, tempDir, 'codex', randomUUID());
  writer.accept({ type: 'tool_finished', toolId: 'old', name: 'webSearch', success: false });
  writer.accept({
    type: 'tool_finished',
    toolId: 'split',
    name: 'mcpToolCall',
    success: false,
    reason: `\u001b[31mbad ${key.slice(0, 10)}\u001b[0m${key.slice(10)}\nprivate-second-line`,
  });
  writer.accept({ type: 'tool_finished', toolId: 'blank', name: 'mcpToolCall', success: false, reason: '\nprivate-second-line' });
  writer.accept({ type: 'tool_finished', toolId: 'long', name: 'mcpToolCall', success: false, reason: 'word '.repeat(5000) });
  writer.accept({ type: 'tool_finished', toolId: 'ok', name: 'mcpToolCall', success: true, reason: 'private-on-success' });
  assert.throws(
    () => writer.accept({ type: 'tool_finished', toolId: 'bad', name: 'x', success: false, reason: { output: 'x' } }),
    /Invalid tool result/,
  );
  await writer.flush();
  const { events } = await sessionHistory(sess.sessionHandle, tempDir, undefined, 100);
  const byId = Object.fromEntries(events.map(e => [e.toolId, e]));
  assert.equal('reason' in byId.old, false);
  assert.equal('reason' in byId.blank, false);
  assert.equal(byId.split.reason, 'bad sk-***[REDACTED]***');
  assert.ok(Buffer.byteLength(byId.long.reason) <= 300);
  assert.equal('reason' in byId.ok, false);
  assert.doesNotMatch(storedHistoryText(sess.sessionHandle), /a1B2|private-/);
});

test('a stored event never holds a credential that a terminal sequence split, whole or joined (#526)', async () => {
  const sess = await createSession('codex', tempDir);
  const key = ['sk', 'a1B2c3D4e5'.repeat(3)].join('-');
  const split = separator => `${key.slice(0, 14)}${separator}${key.slice(14)}`;
  // On its own too: the writer sanitizes an event twice, and the second time would hide what the first one joined.
  assert.equal(sanitize({ type: 'status', message: split('\x1b[31m') }).message, 'sk-***[REDACTED]***');
  const writer = createHistoryWriter(sess.sessionHandle, tempDir, 'codex', randomUUID());
  writer.accept({ type: 'status', message: `status ${split('\x1b[31m')}` });
  writer.accept({ type: 'warning', message: `warning ${split('\x1b]0;title\x07')}` });
  writer.accept({ type: 'error', error: { code: 'PROCESS_ERROR', message: `error ${split('\x00')}`, retryable: false } });
  // An identifier may hold no C0 control character, but the one-character form of a sequence.
  writer.accept({ type: 'tool_started', toolId: 't1', name: `tool ${split('\u009b31m')}` });
  writer.accept({ type: 'tool_finished', toolId: 't1', name: `tool ${split('\u009b31m')}`, success: false, reason: split('\x08') });
  await writer.flush();

  const { events } = await sessionHistory(sess.sessionHandle, tempDir, undefined, 100);
  const hidden = 'sk-***[REDACTED]***';
  assert.deepEqual(
    events.map(e => e.message ?? e.error?.message ?? e.name),
    [`status ${hidden}`, `warning ${hidden}`, `error ${hidden}`, `tool ${hidden}`, `tool ${hidden}`],
  );
  assert.equal(events.at(-1).reason, hidden);
  for (const part of [key.slice(3, 14), key.slice(14, 25)]) assert.ok(!storedHistoryText(sess.sessionHandle).includes(part));
});
