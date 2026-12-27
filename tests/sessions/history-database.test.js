/** The history in the database: the same as from a log of its events, read in parts, written in parts and removed in steps. */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { DatabaseSync } = require('node:sqlite');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent8-history-database-'));
const { DATABASE_FILE, Database, openDatabase } = require('../../src/storage/database.ts');
const { openDatabaseHistory } = require('../../src/sessions/history/database-store.ts');
const { toConversationEvent } = require('../../src/sessions/history/types.ts');
const { parseHistoryLog } = require('../../src/sessions/migration/history-files.ts');
const { TOTAL_LIMIT, createHistoryWriter, paginateHistory } = require('../../src/sessions/history/index.ts');
const { historyPageRange } = require('../../src/sessions/history/page.ts');
const { handleSession } = require('../../src/mcp/tools/session.tool.ts');
const { closeState, openState, state } = require('../../src/sessions/state.ts');
const { LockTimeoutError } = require('../../src/storage/lock.ts');
const {
  ageHistory,
  damageFirstEvent,
  hasHistory,
  isAnyRecordHeld,
  removeHistory,
  sessionRecord,
  storeHistory,
  storeRecord,
} = require('../helpers/records.cjs');
const { canonicalPath } = require('../../src/workspace/identity.ts');
const { startWorkers } = require('../helpers/worker.cjs');

test.beforeEach(async () => {
  process.env.coagent8_DIR = fs.mkdtempSync(path.join(root, 'case-'));
  await openState();
});
test.afterEach(closeState);
test.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }));

const newHandle = () => `syn_sess_${crypto.randomBytes(12).toString('hex')}`;
const databaseFile = () => path.join(process.env.coagent8_DIR, DATABASE_FILE);
const turn = (handle, turnId = crypto.randomUUID()) => ({ handle, workspace: root, provider: 'agy', turnId });
const text = (messageId, content) => ({ type: 'assistant_message', messageId, text: content });
const delta = (messageId, content) => ({ type: 'assistant_delta', messageId, text: content });

/** How often a text occurs in the files of the database. In another process: on POSIX, reading the file here would drop its locks. */
function occurrences(marker) {
  const script = `
    const { existsSync, readFileSync } = require('node:fs');
    const [file, marker] = process.argv.slice(1);
    const texts = [file, file + '-wal'].filter(existsSync).map(name => readFileSync(name, 'latin1'));
    console.log(texts.reduce((sum, text) => sum + text.split(marker).length - 1, 0));`;
  const child = spawnSync(process.execPath, ['-e', script, databaseFile(), marker], { encoding: 'utf8', windowsHide: true });
  assert.equal(child.status, 0, child.stderr);
  return Number(child.stdout);
}

/** Batches of a few turns as a writer gives them to a store; the same for the same seed. */
function randomTurns(seed) {
  const random = limit => {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    return Math.floor((seed / 2147483648) * limit);
  };
  const pieces = [
    'plain ',
    '"quoted" \\ \n',
    '\u0000\u0001',
    'zażółć ',
    '\ud83d',
    '\ude00',
    '\ud83d\ude00'.repeat(40),
    '',
    'x'.repeat(90_000),
  ];
  return Array.from({ length: 3 }, (_, t) => {
    const batches = [[{ type: 'turn_started' }, { type: 'user_message', text: `question ${t}` }]];
    for (let b = 0; b < 12; b++) {
      const batch = [];
      for (let e = random(5); e >= 0; e--) {
        const messageId = `m${random(3)}`;
        const toolId = `t${random(4)}`;
        const kind = random(6);
        if (kind < 2) batch.push(delta(messageId, pieces[random(pieces.length)]));
        else if (kind === 2) batch.push({ ...text(messageId, pieces[random(pieces.length)]), nativeEventId: `n${b}` });
        else if (kind === 3) batch.push({ type: 'warning', message: `warning ${b}` });
        else if (kind === 4) batch.push({ type: 'tool_started', toolId, name: 'shell' });
        else batch.push({ type: 'tool_finished', toolId, name: 'shell', success: b % 2 === 0 });
      }
      if (batch.length) batches.push(batch);
    }
    const error = { code: 'TIMEOUT', message: 'too long', retryable: true };
    if (t < 2)
      batches.push([
        { type: 'error', error },
        { type: 'turn_finished', status: 'failed', usage: { source: 'provider', inputTokens: 3 } },
      ]);
    // The end of a turn stored twice counts once.
    if (t === 1) batches.push([{ type: 'turn_finished', status: 'completed' }]);
    return batches;
  });
}

/** The tool of a turn that started last and has no finish after it. */
function runningIn(log, turnId) {
  const events = log.filter(event => event.turnId === turnId);
  if (events.some(({ type }) => type === 'turn_finished')) return undefined;
  const isFinished = ({ toolId, sequence }) =>
    events.some(event => event.type === 'tool_finished' && event.toolId === toolId && event.sequence > sequence);
  return events.findLast(event => event.type === 'tool_started' && !isFinished(event));
}

test('the database gives the same events, pages, order and cursor positions as a log of all events', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-01-01T00:00:00Z') });
  const store = state().history;
  for (let seed = 1; seed <= 12; seed++) {
    const handle = newHandle();
    const log = [];
    for (const [index, batches] of randomTurns(seed).entries()) {
      const written = turn(handle, `turn-${index}`);
      const append = store.appender(written);
      for (const batch of batches) {
        t.mock.timers.tick(1000);
        await append(structuredClone(batch));
        for (const event of batch) log.push(toConversationEvent(event, written, log.length + 1));
        const { tool } = await store.runningTool(handle);
        assert.equal(tool?.sequence, runningIn(log, written.turnId)?.sequence, `seed ${seed}: the running tool`);
      }
    }
    // Only the identifiers of events and of the revision are random.
    const normal = history => ({ ...history, revision: 'r', events: history.events.map(e => ({ ...e, eventId: 'e' })) });
    const { history } = parseHistoryLog(log.map(event => JSON.stringify(event)).join('\n'), handle, 0);
    const expectedWhole = normal({ ...history, workspace: canonicalPath(root) });
    const whole = normal(await store.read(handle));
    assert.equal(JSON.stringify(whole.events), JSON.stringify(expectedWhole.events), `seed ${seed}: the whole history`);
    assert.equal(whole.nextSequence, expectedWhole.nextSequence);
    assert.equal(whole.workspace, expectedWhole.workspace);
    const turns = { workspace: expectedWhole.workspace, turnIds: ['turn-0', 'turn-1', 'turn-2'] };
    assert.deepEqual(await store.turnIds(handle), turns, `seed ${seed}: the turns in their order`);

    const middle = expectedWhole.events[expectedWhole.events.length >> 1].timestamp;
    for (const from of ['start', 'end'])
      for (const messagesOnly of [false, true])
        for (const since of [undefined, middle])
          for (const limit of [1, 3, 100]) {
            const options = { from, messagesOnly, since };
            let cursor;
            let pages = 0;
            do {
              const expected = paginateHistory(expectedWhole, handle, cursor, limit, options);
              const part = normal(await store.read(handle, historyPageRange(handle, cursor, limit, options)));
              assert.deepEqual(paginateHistory(part, handle, cursor, limit, options), expected, `seed ${seed} ${JSON.stringify(options)}`);
              cursor = expected.nextCursor;
              pages++;
            } while (cursor);
            assert.ok(limit === 100 || pages > 1 || expectedWhole.events.length <= limit);
          }
  }
});

/**
 * Overwrites the pages with the oldest rows of the history tables and their indexes, so that whatever
 * visits one of these rows fails, also when it does not return the row. The database is closed.
 */
function destroyOldRows() {
  const connection = new DatabaseSync(databaseFile());
  const pageSize = connection.prepare('PRAGMA page_size').get().page_size;
  const old = ['history_events', 'history_events_at', 'history_events_merged', 'history_texts', 'history_texts_part'].flatMap(name => {
    const leaves = connection.prepare("SELECT pageno FROM dbstat WHERE name = ? AND pagetype = 'leaf' ORDER BY path").all(name);
    assert.ok(leaves.length > 10, `${name} has ${leaves.length} pages`);
    // An append also reads the pages next to the last one.
    return leaves.slice(0, -4);
  });
  connection.close();
  const file = fs.openSync(databaseFile(), 'r+');
  for (const { pageno } of old) fs.writeSync(file, Buffer.alloc(pageSize), 0, pageSize, (pageno - 1) * pageSize);
  fs.closeSync(file);
}

test('a page, the events since a time, the running tool and an append visit no older events', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-01-01T00:00:00Z') });
  const handle = newHandle();
  const older = state().history.appender(turn(handle, 'turn-1'));
  for (let i = 0; i < 40; i++) {
    t.mock.timers.tick(1000);
    await older(Array.from({ length: 100 }, (_, m) => text(`old-${i}-${m}`, 'an old answer')));
  }
  t.mock.timers.tick(1000);
  const since = new Date().toISOString();
  const started = { type: 'tool_started', toolId: 't', name: 'shell' };
  await state().history.appender(turn(handle, 'turn-2'))([{ type: 'user_message', text: 'x' }, started, text('m', 'answer')]);
  closeState();
  destroyOldRows();
  await openState();

  const { history } = state();
  const damaged = /is damaged/;
  await assert.rejects(history.read(handle), damaged);
  await assert.rejects(history.read(handle, historyPageRange(handle)), damaged);
  const typesOf = async (limit, options) =>
    (await history.read(handle, historyPageRange(handle, undefined, limit, options))).events.map(e => e.type);
  const all = ['user_message', 'tool_started', 'assistant_message'];
  assert.deepEqual(await typesOf(2, { from: 'end' }), all, 'one more than the page');
  for (const from of ['start', 'end']) {
    assert.deepEqual(await typesOf(50, { since, from }), all);
    assert.deepEqual(await typesOf(50, { since, from, messagesOnly: true }), ['user_message', 'assistant_message']);
  }
  assert.equal((await history.runningTool(handle)).tool.toolId, 't');

  await history.appender(turn(handle, 'turn-2'))([delta('m', ' and more'), { type: 'warning', message: 'w' }]);
  const { events } = await history.read(handle, historyPageRange(handle, undefined, 2, { from: 'end' }));
  assert.deepEqual(
    events.map(e => e.text ?? e.type),
    ['tool_started', 'answer and more', 'warning'],
  );
});

test('a page reads no more texts than it can hold', async () => {
  const handle = newHandle();
  const { history } = state();
  const append = history.appender(turn(handle));
  for (let i = 0; i < 8; i++) await append([text(`m${i}`, 'x'.repeat(200 * 1024))]);
  for (const from of ['start', 'end']) {
    const { events } = await history.read(handle, historyPageRange(handle, undefined, 100, { from }));
    assert.equal(events.length, 3, 'the page is full after the second text; the third one shows that there is more');
  }
});

test('a page of characters divided between parts leads to the events after it', async () => {
  const handle = newHandle();
  const { history } = state();
  const append = history.appender(turn(handle));
  await append([text('before-1', 'first'), text('before-2', 'second')]);
  // Each part ends with the first half of a character and the next one begins with the other half.
  await append([delta('m', '\ud83d'), ...Array.from({ length: 21_000 }, () => delta('m', '\ude00\ud83d')), delta('m', '\ude00')]);
  await append([text('after-1', 'third'), text('after-2', 'fourth')]);
  const messages = ['before-1', 'before-2', 'm', 'after-1', 'after-2'];
  for (const from of ['start', 'end']) {
    const seen = [];
    let cursor;
    do {
      const part = await history.read(handle, historyPageRange(handle, cursor, 100, { from }));
      const page = paginateHistory(part, handle, cursor, 100, { from });
      seen.push(...page.events.map(e => e.messageId));
      cursor = page.nextCursor;
    } while (cursor);
    assert.deepEqual([...new Set(seen)].sort(), [...messages].sort(), `from ${from}`);
  }
});

test('turns are numbered without reading their events', async () => {
  const handle = newHandle();
  const { history } = state();
  for (const id of ['first', 'second']) await history.appender(turn(handle, id))([text('m', `answer of ${id}`)]);
  damageFirstEvent(handle);
  await assert.rejects(history.read(handle));
  // The page needs one event more than it shows, so it begins after the damaged one.
  await history.appender(turn(handle, 'second'))([{ type: 'turn_finished', status: 'completed' }]);
  const answer = await handleSession({ action: 'history', session_handle: handle, from: 'end', limit: 1 }, root);
  assert.match(answer.content[0].text, /### Turn 2/);
});

test('delete_history empties the log, or says that it could not, also when the tasks cannot be listed', async t => {
  const handle = newHandle();
  const { history, tasks } = state();
  await history.appender(turn(handle))([text('m', 'MARKER')]);
  assert.ok(occurrences('MARKER') > 0);
  const { remove } = history;
  const { entries } = tasks;
  let isListFailing = false;
  t.mock.method(history, 'remove', async (...args) => {
    const removed = await remove(...args);
    isListFailing = true;
    return removed;
  });
  t.mock.method(tasks, 'entries', filter => {
    if (isListFailing) throw new Error('fixture list failure');
    return entries(filter);
  });
  const close = async () => {
    isListFailing = false;
    const answer = await handleSession({ action: 'close', session_handle: handle, delete_history: true }, root);
    assert.equal(answer.isError, true);
    assert.match(answer.content[0].text, /task text failed.*fixture list failure/);
    return answer.content[0].text;
  };
  const unfinished = /can still be in the database files on the disk.*Close with delete_history again/;

  const removed = await close();
  assert.match(removed, /history was removed/);
  assert.doesNotMatch(removed, unfinished);
  assert.equal(occurrences('MARKER'), 0);
  const checkpoint = t.mock.method(Database.prototype, 'checkpoint', async () => false);
  assert.match(await close(), unfinished);
  checkpoint.mock.mockImplementation(() => Promise.reject(new Error('fixture disk failure')));
  const failed = await close();
  assert.match(failed, unfinished);
  assert.match(failed, /fixture disk failure/);
});

test('a streamed message is written in its parts, not again and again', async () => {
  const append = state().history.appender(turn(newHandle()));
  for (let i = 0; i < 150; i++) await append([delta('m', 'x'.repeat(400))]);
  const written = fs.statSync(`${databaseFile()}-wal`).size;
  // Rewriting the message each time wrote 10 MiB (measured); a full log would be 4 MiB here.
  assert.ok(written < 3 * 1024 * 1024, `the log has ${written} bytes for a message of ${150 * 400}`);
});

test('a long history is removed in steps that leave nothing behind and let the server go on', async () => {
  const { history } = state();
  const handle = newHandle();
  const kept = newHandle();
  await history.appender(turn(kept))([text('m', 'KEPT')]);
  // Near the limit of one session
  const append = history.appender(turn(handle));
  const events = Array.from({ length: 400 }, (_, i) => [
    { type: 'tool_started', toolId: `MARKER-${i}`, name: 'MARKER' },
    delta(`MARKER-m${i % 7}`, 'MARKER '.repeat(20)),
  ]).flat();
  for (let i = 0; i < 10; i++) await append(events);
  await append(Array.from({ length: 6 }, (_, i) => text(`big${i}`, 'MARKER '.repeat(140_000))));
  assert.ok(occurrences('MARKER') > 1000);

  // A clock that makes each piece of work take 2 ms, so that the number of steps does not depend on the computer
  const { now } = performance;
  let clock = now.call(performance);
  performance.now = () => (clock += 2);
  let turns = 0;
  let isRemoving = true;
  const removed = history.remove(handle, root).finally(() => (isRemoving = false));
  try {
    while (isRemoving) {
      await new Promise(resolve => setImmediate(resolve));
      if (turns++ === 0) assert.equal(hasHistory(handle), false, 'a reader does not see a part of it');
    }
    await removed;
  } finally {
    performance.now = now;
  }
  assert.ok(turns > 100, `other work of the server could run ${turns} times in between`);
  assert.equal(await state().eraseRemoved(), true);
  assert.equal(occurrences('MARKER'), 0);
  assert.equal(occurrences('KEPT'), 1);
  assert.ok(fs.statSync(databaseFile()).size < 1024 * 1024, 'the space is given back');
});

test('what a crash left of a removed history goes with the next removal or turn', async () => {
  const { history } = state();
  const other = await openDatabase(process.env.coagent8_DIR);
  const crash = () => other.transact(prepare => void prepare('UPDATE history_sessions SET handle = NULL').run());
  const handle = newHandle();
  try {
    for (const clean of [() => history.remove(newHandle(), root), () => history.appender(turn(handle))([text('m', 'NEW')])]) {
      await history.appender(turn(handle))([text('m', 'MARKER')]);
      await crash();
      assert.equal(await history.read(handle), null);
      await clean();
      assert.equal(await state().eraseRemoved(), true);
      assert.equal(occurrences('MARKER'), 0);
    }
  } finally {
    other.close();
  }
  const { events } = await history.read(handle);
  assert.deepEqual(
    events.map(e => [e.sequence, e.text]),
    [[1, 'NEW']],
    'a history of the same session begins again',
  );
});

test('a turn that begins while a history is chosen for removal keeps the history', async () => {
  const database = await openDatabase(process.env.coagent8_DIR);
  try {
    let reads = 0;
    const sessions = { read: () => (++reads === 1 ? { activePid: null } : { activePid: process.pid }) };
    const history = openDatabaseHistory(database, sessions);
    const handle = newHandle();
    storeHistory(handle, 1000, new Date(0));
    await history.prune();
    assert.equal(reads, 4, 'compared in the transaction, and asked about the new process before the next one');
    assert.equal(hasHistory(handle), true);
  } finally {
    database.close();
  }
});

test('nothing is asked about a process while the database is held', async t => {
  const database = await openDatabase(process.env.coagent8_DIR);
  const { kill } = process;
  let asked = 0;
  t.mock.method(process, 'kill', (pid, signal) => {
    asked++;
    assert.equal(isAnyRecordHeld(), false, 'asked outside of a transaction');
    return kill.call(process, pid, signal);
  });
  try {
    let pid = 4_000_000;
    // Each read for `restless` names another ended process, so one asked about in the transaction would show here.
    const sessions = { read: handle => ({ activePid: handle === restless ? ++pid : pid }) };
    const [restless, idle] = [newHandle(), newHandle()];
    storeHistory(restless, 1000, new Date(0));
    storeHistory(idle, 1000, new Date(1));
    await openDatabaseHistory(database, sessions).prune();
    assert.ok(asked > 2);
    assert.equal(hasHistory(restless), true, 'turns keep beginning in its session');
    assert.equal(hasHistory(idle), false, 'and the next history is removed all the same');
  } finally {
    database.close();
  }
});

test('a removal on request refuses another workspace, damaged content or not, and says what stays', async t => {
  const { history } = state();
  const [handle, busy] = [newHandle(), newHandle()];
  for (const one of [handle, busy]) await history.appender(turn(one))([text('m', 'MARKER')]);
  damageFirstEvent(handle);
  await assert.rejects(history.read(handle));
  await assert.rejects(history.remove(handle, os.tmpdir()), /History workspace mismatch/);
  await assert.rejects(history.remove(handle, root, os.tmpdir()), /History workspace mismatch/, 'the session record names another one');
  assert.equal(hasHistory(handle), true);
  assert.deepEqual(await history.remove(handle, root, root), [handle]);
  assert.deepEqual(await history.remove(handle, root), []);

  const { transact } = Database.prototype;
  let calls = 0;
  const failAt = call => {
    calls = 0;
    t.mock.method(Database.prototype, 'transact', function (...args) {
      if (++calls === call) throw new LockTimeoutError();
      return transact.apply(this, args);
    });
  };
  failAt(1);
  await assert.rejects(history.remove(busy, root), /storage is busy, so nothing was removed/);
  assert.equal(hasHistory(busy), true);
  const removeHalf = async () => {
    failAt(2);
    await assert.rejects(history.remove(busy, root), /can no longer be read, but its content is not all deleted yet/);
    t.mock.restoreAll();
    assert.equal(hasHistory(busy), false);
  };
  await removeHalf();
  assert.deepEqual(await history.remove(busy, root), [busy], 'the next try says that it removed the rest');
  assert.deepEqual(await history.remove(busy, root), []);
  for (const [other, workspace] of [
    [newHandle(), root],
    [busy, os.tmpdir()],
  ]) {
    await history.appender(turn(busy))([text('m', 'MARKER')]);
    await removeHalf();
    assert.deepEqual(await history.remove(other, workspace), [], 'the rest of a history is named only to its owner');
  }
  assert.equal(await state().eraseRemoved(), true);
  assert.equal(occurrences('MARKER'), 0, 'the next try deleted the rest');
});

/** What another server can have done with a history that this one has chosen for removal. */
const REMOVED_MEANWHILE = {
  removed: handle => removeHistory(handle),
  'began to remove': handle => {
    const connection = new DatabaseSync(databaseFile());
    connection.prepare('UPDATE history_sessions SET handle = NULL, removed_handle = handle WHERE handle = ?').run(handle);
    connection.close();
  },
  'removed and began again': async handle => {
    removeHistory(handle);
    await state().history.appender(turn(handle))([text('m', 'NEW')]);
  },
};

for (const [what, removeMeanwhile] of Object.entries(REMOVED_MEANWHILE)) {
  for (const hasSecond of [true, false]) {
    test(`a chosen history that another server ${what} makes the room, ${hasSecond ? 'and the next one stays' : 'also as the only one'}`, async t => {
      const database = await openDatabase(process.env.coagent8_DIR);
      t.after(() => database.close());
      const [writing, busy, first, second] = [newHandle(), newHandle(), newHandle(), newHandle()];
      const size = 1024 * 1024;
      // The other server acts when the turn of the first history is asked about, before the transaction that would remove it.
      let meanwhile;
      const { transact } = Database.prototype;
      t.mock.method(Database.prototype, 'transact', async function (...args) {
        if (this === database) await meanwhile;
        return transact.apply(this, args);
      });
      const read = handle => {
        if (handle === first) meanwhile ??= Promise.resolve(removeMeanwhile(first));
        // The turn of `busy` runs, so nobody removes its history.
        return { activePid: handle === busy ? process.pid : null };
      };
      const append = openDatabaseHistory(database, { read }).appender(turn(writing));
      await append([text('m0', 'x')]);
      storeHistory(busy, TOTAL_LIMIT - (hasSecond ? 2 : 1) * size - 2000, new Date(Date.now() - 3000));
      storeHistory(first, size, new Date(Date.now() - 2000));
      if (hasSecond) storeHistory(second, size, new Date(Date.now() - 1000));
      await append([text('m1', 'x'.repeat(10_000))]);
      assert.ok(meanwhile, 'the first history was chosen');
      assert.equal(hasHistory(second), hasSecond);
      assert.equal(hasHistory(busy), true);
      assert.equal(hasHistory(first), what === 'removed and began again');
    });
  }
}

test('a removal whose freed space cannot be given back is complete, and the next one gives it back', async t => {
  const { history } = state();
  const handle = newHandle();
  await history.appender(turn(handle))([text('m', 'MARKER '.repeat(100_000))]);
  const ask = sql => {
    const connection = new DatabaseSync(databaseFile());
    try {
      return Object.values(connection.prepare(sql).get())[0];
    } finally {
      connection.close();
    }
  };
  const { transact } = Database.prototype;
  t.mock.method(Database.prototype, 'transact', function (...args) {
    if (ask('SELECT count(*) FROM history_sessions') === 0) throw new LockTimeoutError();
    return transact.apply(this, args);
  });
  assert.deepEqual(await history.remove(handle, root), [handle]);
  t.mock.restoreAll();
  assert.equal(await state().eraseRemoved(), true);
  assert.equal(occurrences('MARKER'), 0);
  assert.ok(ask('PRAGMA freelist_count') > 100);
  assert.deepEqual(await history.remove(newHandle(), root), []);
  assert.equal(ask('PRAGMA freelist_count'), 0);
});

test('a history that is written after it was chosen for removal is kept', async () => {
  const database = await openDatabase(process.env.coagent8_DIR);
  try {
    const handle = newHandle();
    let isWritten = false;
    const read = () => {
      // The first question about the session comes between the list of expired histories and the removal.
      if (!isWritten) ageHistory(handle, new Date());
      isWritten = true;
      return { activePid: null };
    };
    storeHistory(handle, 1000, new Date(0));
    await openDatabaseHistory(database, { read }).prune();
    assert.equal(hasHistory(handle), true);
  } finally {
    database.close();
  }
});

test('a write that fails reports the error and stores nothing of its batch', async () => {
  const handle = newHandle();
  const writer = createHistoryWriter(handle, root, 'agy', crypto.randomUUID());
  writer.accept({ type: 'turn_started' });
  await writer.flush();
  const other = await openDatabase(process.env.coagent8_DIR);
  await other.transact(prepare => prepare('ALTER TABLE history_texts RENAME TO away').run());
  writer.accept({ type: 'warning', message: 'stored before the failure' });
  writer.accept(text('m', 'answer'));
  await assert.rejects(writer.flush(), /no such table/);
  await other.transact(prepare => prepare('ALTER TABLE away RENAME TO history_texts').run());
  other.close();
  assert.deepEqual(
    (await state().history.read(handle)).events.map(e => e.type),
    ['turn_started'],
  );
});

test('two processes append to one history without a lost event, a gap or a repeated number', async t => {
  const workers = await startWorkers(t, path.join(__dirname, '..', 'fixtures', 'storage', 'state-worker.cjs'), 2);
  const { history } = state();
  const handle = newHandle();
  await history.appender(turn(handle, 'before'))([{ type: 'turn_started' }]);
  const count = 150;
  const turnIds = ['one', 'two'];
  const revisions = await Promise.all(
    workers.map((worker, i) => worker.call('appendHistory', { turn: turn(handle, turnIds[i]), turnIds, count })),
  );
  assert.deepEqual(revisions, [count, count], 'each append gives the history a new revision');
  const { events, nextSequence } = await history.read(handle);
  assert.deepEqual(
    events.map(e => e.sequence),
    Array.from({ length: 1 + 2 * count }, (_, i) => i + 1),
  );
  assert.equal(nextSequence, 2 + 2 * count);
  for (const turnId of turnIds) {
    assert.deepEqual(
      events.filter(e => e.turnId === turnId).map(e => e.message),
      Array.from({ length: count }, (_, i) => `${turnId} ${i}`),
    );
  }
});

test('eight processes do not pass the total limit of the history together', async t => {
  const workers = await startWorkers(t, path.join(__dirname, '..', 'fixtures', 'storage', 'state-worker.cjs'), 8);
  const room = 4 * 1024 * 1024;
  const bytes = 50_000;
  const full = sessionRecord({ state: 'running', activePid: process.pid });
  storeRecord(full.sessionHandle, full);
  storeHistory(full.sessionHandle, TOTAL_LIMIT - room);
  const stored = await Promise.all(workers.map(worker => worker.call('fillHistory', { workspace: root, bytes })));
  t.diagnostic(`messages stored by each process: ${stored.join(', ')}`);
  const total = stored.reduce((sum, count) => sum + count, 0) * bytes;
  assert.ok(total <= room, `${total} bytes in a room of ${room}`);
  assert.ok(total > room / 4, 'the room was used');
});
