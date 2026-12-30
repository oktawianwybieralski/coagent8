/** The SQLite database as one process sees it: opening, refusals, transactions, reads, checkpoints. */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const fsp = require('node:fs/promises');
const { randomUUID } = require('node:crypto');
const { spawnSync } = require('node:child_process');
const { DatabaseSync } = require('node:sqlite');

const {
  DATABASE_FILE,
  assertSafeSqlite,
  hasDatabase,
  moveDatabaseAside,
  openDatabase,
  removeUnpublishedDatabases,
  replaceVersion,
} = require('../../src/storage/database.ts');
const { DatabaseError, toDatabaseError } = require('../../src/storage/database-error.ts');
const { LockTimeoutError, storageWait } = require('../../src/storage/lock.ts');
const { MountListError, listMounts, macNetworkType, networkFilesystem } = require('../../src/storage/network-directory.ts');
const { APPLICATION_ID, SCHEMA_STEPS } = require('../../src/storage/schema.ts');
const { ToolError } = require('../../src/contracts/error.ts');
const { redactDiagnostic } = require('../../src/security/redaction.ts');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent8 database #1%41-'));
const opened = [];
test.after(() => {
  for (const database of opened) database.close();
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
});

const dataDirectory = () => path.join(fs.mkdtempSync(path.join(root, 'case-')), 'data');
const fileOf = dataDir => path.join(dataDir, DATABASE_FILE);
async function open(dataDir, options) {
  const database = await openDatabase(dataDir, options);
  opened.push(database);
  return database;
}
/** A connection that bypasses the module, for the part of another process. */
function raw(t, dataDir, options = {}) {
  const connection = new DatabaseSync(fileOf(dataDir), options);
  t.after(() => connection.isOpen && connection.close());
  return connection;
}
const put = (database, key, value = '') =>
  database.transact(prepare => prepare('INSERT INTO meta (key, value) VALUES (?, ?)').run(key, value));
const keys = database =>
  database.read(prepare =>
    prepare('SELECT key FROM meta ORDER BY key')
      .all()
      .map(row => row.key),
  );
const pragma = (database, name) => database.read(prepare => Object.values(prepare(`PRAGMA ${name}`).get())[0]);
const isRefusal = (failure, code, text) => err => {
  assert.ok(err instanceof DatabaseError && err instanceof ToolError, String(err?.stack));
  assert.equal(err.failure, failure);
  assert.equal(err.code, code);
  assert.match(err.message, text);
  return true;
};
/** Asserts that opening fails and leaves the database file, present or not, as it was. */
async function refuses(dataDir, options, refusal) {
  const content = () => (fs.existsSync(fileOf(dataDir)) ? fs.readFileSync(fileOf(dataDir)).toString('base64') : null);
  const before = content();
  await assert.rejects(openDatabase(dataDir, options), refusal);
  assert.equal(content(), before);
}

test('a new database has the schema, its version and the settings of the contract', async () => {
  const dataDir = dataDirectory();
  const database = await open(dataDir);
  assert.equal(database.file, fileOf(dataDir));
  const settings = {
    application_id: APPLICATION_ID,
    user_version: 1000,
    journal_mode: 'wal',
    auto_vacuum: 2,
    synchronous: 1,
    secure_delete: 1,
    trusted_schema: 0,
    busy_timeout: 0,
    wal_autocheckpoint: 0,
    journal_size_limit: 8 * 1024 * 1024,
  };
  for (const [name, value] of Object.entries(settings)) assert.equal(await pragma(database, name), value, name);
  const tables = await database.read(prepare =>
    prepare("SELECT name FROM sqlite_schema WHERE type = 'table' ORDER BY name")
      .all()
      .map(row => row.name),
  );
  assert.deepEqual(tables, ['history_events', 'history_sessions', 'history_texts', 'meta', 'request_claims', 'roots', 'sessions', 'tasks']);

  await put(database, 'kept');
  database.close();
  database.close();
  assert.deepEqual(await keys(await open(dataDir)), ['kept']);
});

test('generated columns follow the record, and queries on tasks and history use the indexes', async () => {
  const database = await open(dataDirectory());
  await database.transact(prepare => {
    prepare('INSERT INTO sessions (handle, record) VALUES (?, ?)').run('s1', JSON.stringify({ workspace: '/a' }));
    prepare('INSERT INTO tasks (handle, record, updated_at) VALUES (?, ?, 1)').run('t1', JSON.stringify({ sessionHandle: 's1' }));
    prepare('UPDATE sessions SET record = ?').run(JSON.stringify({ workspace: '/b' }));
  });
  const one = (sql, ...values) => database.read(prepare => ({ ...prepare(sql).get(...values) }));
  assert.deepEqual(await one('SELECT handle, workspace FROM sessions'), { handle: 's1', workspace: '/b' });
  assert.deepEqual(await one('SELECT session_handle, native_session_id FROM tasks'), { session_handle: 's1', native_session_id: null });
  for (const [query, index] of [
    ["SELECT handle FROM tasks WHERE session_handle = 's1'", 'tasks_session_handle'],
    ["SELECT handle FROM tasks WHERE native_session_id = 'n'", 'tasks_native_session_id'],
  ]) {
    assert.match((await one(`EXPLAIN QUERY PLAN ${query}`)).detail, new RegExp(index));
  }
});

test('the queries of the history use its indexes', async () => {
  const database = await open(dataDirectory());
  const since = 'SELECT min(seq) FROM history_events WHERE history_id = ? AND at >= ?';
  const merged = "SELECT seq FROM history_events WHERE type IN ('assistant_message', 'turn_finished') AND type = ?";
  for (const [query, ...plan] of [
    [since, 'SEARCH history_events USING COVERING INDEX history_events_at (history_id=? AND at>?)'],
    [
      `SELECT body FROM history_events e WHERE history_id = ? AND seq >= max(?, (${since})) ORDER BY seq`,
      'SEARCH e USING PRIMARY KEY (history_id=? AND seq>?)',
      'SCALAR SUBQUERY 1',
      'SEARCH history_events USING COVERING INDEX history_events_at (history_id=? AND at>?)',
    ],
    ['SELECT body FROM history_events WHERE history_id = ? ORDER BY seq DESC', 'SEARCH history_events USING PRIMARY KEY (history_id=?)'],
    [
      `${merged} AND history_id = ? AND turn_id = ? AND item_id IS ?`,
      'SEARCH history_events USING COVERING INDEX history_events_merged (history_id=? AND turn_id=? AND type=? AND item_id=?)',
    ],
    [
      "SELECT group_concat(text, '' ORDER BY part) FROM history_texts WHERE history_id = ? AND seq = ?",
      'USE TEMP B-TREE FOR group_concat(ORDER BY)',
      'SEARCH history_texts USING INDEX history_texts_part (history_id=? AND seq=?)',
    ],
    [
      'SELECT * FROM history_sessions WHERE updated_at <= ? ORDER BY updated_at',
      'SEARCH history_sessions USING INDEX history_sessions_updated_at (updated_at<?)',
    ],
  ]) {
    const steps = await database.read(prepare => prepare(`EXPLAIN QUERY PLAN ${query}`).all());
    assert.deepEqual(
      steps.map(step => step.detail),
      plan,
    );
  }
});

test('the database, its side files and its directory are readable only by the user', { skip: process.platform === 'win32' }, async () => {
  const dataDir = dataDirectory();
  const umask = process.umask(0);
  try {
    const database = await open(dataDir);
    await put(database, 'a');
    const modes = Object.fromEntries(fs.readdirSync(dataDir).map(name => [name, fs.statSync(path.join(dataDir, name)).mode & 0o777]));
    assert.deepEqual(modes, { [DATABASE_FILE]: 0o600, [`${DATABASE_FILE}-shm`]: 0o600, [`${DATABASE_FILE}-wal`]: 0o600 });
    assert.equal(fs.statSync(dataDir).mode & 0o777, 0o700);
  } finally {
    process.umask(umask);
  }
});

test('a transaction that throws or returns a promise changes nothing', async () => {
  const database = await open(dataDirectory());
  const insert = prepare => prepare("INSERT INTO meta (key, value) VALUES ('a', '')").run();
  const failure = new Error('refused by the caller');
  await assert.rejects(
    database.transact(prepare => {
      insert(prepare);
      throw failure;
    }),
    err => err === failure,
  );
  await assert.rejects(
    database.transact(async prepare => {
      insert(prepare);
      throw new Error('a rejection nobody handles would fail this test');
    }),
    { name: 'TypeError', message: /must be synchronous/ },
  );
  // A statement kept for later cannot commit on its own after the transaction.
  let late;
  await assert.rejects(
    database.transact(prepare => {
      const kept = prepare("INSERT INTO meta (key, value) VALUES ('late', '')");
      late = Promise.resolve().then(() => kept.run());
      return late;
    }),
    { name: 'TypeError' },
  );
  await assert.rejects(late, /after its transaction had ended/);
  // Neither can a method or an iterator that was taken out while the transaction ran.
  const rows = "INSERT INTO meta (key, value) VALUES ('x', ''), ('y', '') RETURNING key";
  const [run, iterator] = await database.transact(prepare => {
    assert.deepEqual(
      [...prepare(rows).iterate()].map(row => row.key),
      ['x', 'y'],
    );
    prepare('DELETE FROM meta').run();
    return [prepare("INSERT INTO meta (key, value) VALUES ('late', '')").run, prepare('SELECT 1 AS one').iterate()];
  });
  assert.throws(() => run(), /after its transaction had ended/);
  assert.throws(() => iterator.next(), /after its transaction had ended/);
  let nested;
  await database.transact(() => {
    nested = assert.rejects(database.transact(insert), /inside another one/);
  });
  await nested;
  // A statement that SQLite refuses is a mistake of the caller, not a failure of the database.
  await assert.rejects(put(database, null), { code: 'ERR_SQLITE_ERROR' });
  assert.deepEqual(await keys(database), []);
});

for (const method of ['transact', 'read', 'readNow']) {
  test(`rows left unread by ${method} do not keep the connection at an old state`, async () => {
    const dataDir = dataDirectory();
    const [database, other] = [await open(dataDir), await open(dataDir)];
    await put(other, 'a');
    await put(other, 'b');
    const failure = new Error('refused by the caller');
    /** Kept, so that no garbage collection ends the query. */
    const unread = [];
    const takeOne = prepare => {
      const rows = prepare('SELECT key FROM meta ORDER BY key').iterate();
      unread.push(rows);
      return rows.next().value.key;
    };
    const cases = [
      ['returns', async () => assert.equal(await database[method](takeOne), 'a')],
      [
        'throws',
        () =>
          assert.rejects(
            async () =>
              database[method](prepare => {
                takeOne(prepare);
                throw failure;
              }),
            err => err === failure,
          ),
      ],
    ];
    const expected = ['a', 'b'];
    for (const [end, leaveUnread] of cases) {
      await leaveUnread();
      await put(other, `other, ${end}`);
      expected.push(`other, ${end}`);
      expected.sort();
      assert.deepEqual(await keys(database), expected, `a read after a function that ${end}`);
      await database.transact(prepare => prepare('INSERT INTO meta (key, value) VALUES (?, ?)').run(`own, ${end}`, ''), { timeoutMs: 200 });
      expected.push(`own, ${end}`);
      expected.sort();
    }
    // Their transaction has ended, so they give no rows of a later one.
    for (const rows of unread) {
      assert.throws(() => rows.next(), /after its transaction had ended/);
    }
    await database.read(prepare => {
      const all = prepare('SELECT key FROM meta ORDER BY key').iterate();
      assert.equal(all.next().value.key, 'a');
      takeOne(prepare);
    });
    await database.read(() => assert.throws(() => unread.at(-1).next(), /after its transaction had ended/));
  });
}

test('rows left unread by a read inside a transaction end with that transaction', async () => {
  const dataDir = dataDirectory();
  const [database, other] = [await open(dataDir), await open(dataDir)];
  await put(other, 'a');
  await put(other, 'b');
  const take = prepare => prepare('SELECT key FROM meta ORDER BY key').iterate();
  let inner;
  await database.transact(prepare => {
    const outer = prepare('SELECT key FROM meta ORDER BY key DESC').iterate();
    assert.equal(outer.next().value.key, 'b');
    inner = database.readNow(take);
    assert.equal(inner.next().value.key, 'a');
    assert.equal(outer.next().value.key, 'a', 'the read ended no rows of the transaction');
  });
  await put(other, 'c');
  assert.deepEqual(await keys(database), ['a', 'b', 'c']);
  assert.throws(() => inner.next(), /after its transaction had ended/);
});

test('statements are compiled once per connection', async () => {
  const database = await open(dataDirectory());
  const statement = () => database.read(prepare => [prepare('SELECT 1')]);
  const [[first], [second]] = [await statement(), await statement()];
  assert.ok(first === second);
});

test('waiting for another writer leaves the event loop running', async t => {
  const dataDir = dataDirectory();
  const database = await open(dataDir);
  const other = raw(t, dataDir);
  other.exec('BEGIN IMMEDIATE');
  // Only this event loop can release the lock, so a wait that blocks it ends in a timeout.
  let turns = 0;
  const release = () => (++turns < 200 ? setImmediate(release) : setTimeout(() => other.exec('COMMIT'), 30));
  setImmediate(release);
  await put(database, 'a');
  assert.equal(turns, 200);
  assert.deepEqual(await keys(database), ['a']);
});

test('a wait ends with the errors of the file lock', async t => {
  const dataDir = dataDirectory();
  const database = await open(dataDir);
  raw(t, dataDir).exec('BEGIN IMMEDIATE');
  let runs = 0;
  const fn = () => runs++;

  await assert.rejects(database.transact(fn, { timeoutMs: 40 }), LockTimeoutError);
  await assert.rejects(database.transact(fn, { timeoutMs: 0 }), LockTimeoutError);
  const caller = new AbortController();
  const waiting = database.transact(fn, { timeoutMs: 60000, abortSignal: caller.signal });
  setTimeout(() => caller.abort(new Error('stopped by the user')), 30);
  await assert.rejects(waiting, { name: 'ToolError', code: 'ABORTED', message: 'stopped by the user' });
  await assert.rejects(database.transact(fn, { abortSignal: caller.signal }), { code: 'ABORTED' });
  const budget = {
    executionSignal: new AbortController().signal,
    remainingExecutionMs: () => 40,
    isCallerAborted: () => false,
    isExecutionExpired: () => false,
    isTimedOut: () => false,
    abortReason: () => undefined,
  };
  await assert.rejects(database.transact(fn, { budget }), { name: 'ToolError', code: 'TIMEOUT' });
  assert.equal(runs, 0);

  const closed = database.transact(fn, { timeoutMs: 60000 });
  database.close();
  await assert.rejects(closed, /connection is closed/);
  await assert.rejects(database.read(fn), /connection is closed/);
});

test('a read-only connection sees each commit of a writer and cannot write', async () => {
  const dataDir = dataDirectory();
  const writer = await open(dataDir);
  const reader = await open(dataDir, { readOnly: true });
  for (const key of ['a', 'b']) {
    await put(writer, key);
    assert.equal((await keys(reader)).at(-1), key);
  }
  await writer.transact(prepare => {
    prepare("INSERT INTO meta (key, value) VALUES ('c', '')").run();
    // The read runs while the write transaction is open, up to its first await.
    reader.read(prepareRead => assert.equal(prepareRead('SELECT count(*) AS n FROM meta').get().n, 2)).catch(assert.ifError);
  });
  await assert.rejects(put(reader, 'd'), /read-only/);
  await assert.rejects(
    reader.read(prepare => prepare("INSERT INTO meta (key, value) VALUES ('d', '')").run()),
    isRefusal('read-only', 'PROCESS_ERROR', /cannot be written/),
  );
  assert.deepEqual(await keys(writer), ['a', 'b', 'c']);
});

test('a read at once needs no wait for a writer and sees its own running transaction', async t => {
  const dataDir = dataDirectory();
  const database = await open(dataDir);
  const other = raw(t, dataDir);
  const keysNow = () =>
    database.readNow(prepare =>
      prepare('SELECT key FROM meta ORDER BY key')
        .all()
        .map(row => row.key),
    );
  other.exec("BEGIN IMMEDIATE; INSERT INTO meta (key, value) VALUES ('other', '')");
  assert.deepEqual(keysNow(), []);
  other.exec('COMMIT');
  assert.deepEqual(keysNow(), ['other']);
  await database.transact(prepare => {
    prepare("INSERT INTO meta (key, value) VALUES ('own', '')").run();
    assert.deepEqual(keysNow(), ['other', 'own']);
  });
  assert.throws(
    () =>
      database.readNow(() => {
        throw new TypeError('of the caller');
      }),
    TypeError,
  );
  assert.deepEqual(keysNow(), ['other', 'own'], 'a failed read leaves the connection usable');
});

test('a read at once waits a short time for the recovery of the log, and no longer', async t => {
  const database = await open(dataDirectory());
  const one = () => database.readNow(prepare => prepare('SELECT 1 AS one').get().one);
  // Only a busy answer moves the clock: five real pauses of 1 ms take 78 ms on Windows, close to the limit (#545).
  let now = 0;
  t.mock.method(performance, 'now', () => now);
  let busy = 5;
  const { exec } = DatabaseSync.prototype;
  t.mock.method(DatabaseSync.prototype, 'exec', function (sql) {
    // SQLITE_BUSY_RECOVERY, which another process causes only while it reads the log after a crash.
    if (sql === 'BEGIN DEFERRED' && busy > 0) {
      busy--;
      now += 10;
      throw Object.assign(new Error('database is locked'), { code: 'ERR_SQLITE_ERROR', errcode: 261 });
    }
    return exec.call(this, sql);
  });
  assert.equal(one(), 1);
  assert.equal(now, 50, 'each busy answer is followed by another attempt');
  now = 0;
  busy = 50;
  assert.throws(one, LockTimeoutError);
  assert.equal(now, 100, 'it gives up at the limit');
  busy = 0;
  assert.equal(one(), 1);
  database.close();
  assert.throws(one, /connection is closed/);
});

test('what follows a commit runs before other code of this process, and only after a commit', async () => {
  const database = await open(dataDirectory());
  const order = [];
  const written = database.transact(
    prepare => {
      prepare("INSERT INTO meta (key, value) VALUES ('a', '')").run();
      queueMicrotask(() => order.push('other code'));
    },
    undefined,
    () => order.push(database.readNow(prepare => prepare('SELECT count(*) AS n FROM meta').get().n)),
  );
  await written;
  assert.deepEqual(order, [1, 'other code']);
  await assert.rejects(
    database.transact(
      () => {
        throw new Error('refused');
      },
      undefined,
      () => order.push('never'),
    ),
    /refused/,
  );
  assert.equal(order.length, 2);
});

test('a confirmed checkpoint leaves no deleted content; a reader in a query prevents the confirmation', async t => {
  const dataDir = dataDirectory();
  const database = await open(dataDir);
  for (let i = 0; i < 40; i++) await put(database, `k${i}`, 'DELETED-MARKER '.repeat(200));
  assert.equal(await database.checkpoint(), true);
  const onDisk = () =>
    fs
      .readdirSync(dataDir)
      .filter(name => !name.endsWith('-shm'))
      .some(name => fs.readFileSync(path.join(dataDir, name)).includes('DELETED-MARKER'));

  const reader = raw(t, dataDir, { readOnly: true });
  const query = reader.prepare('SELECT * FROM meta').iterate();
  query.next();
  await database.transact(prepare => prepare('DELETE FROM meta').run());
  assert.equal(await database.checkpoint({ timeoutMs: 50 }), false);
  await assert.rejects(database.checkpoint({ abortSignal: AbortSignal.abort() }), { code: 'ABORTED' });
  const confirmed = database.checkpoint({ timeoutMs: 60000 });
  assert.equal([...query].length, 39, 'the query still reads the state it started with');
  assert.equal(await confirmed, true);
  assert.equal(fs.statSync(`${fileOf(dataDir)}-wal`).size, 0);
  // Closed first: on POSIX, reading the file here would drop the locks of this process.
  reader.close();
  database.close();
  assert.equal(onDisk(), false);
});

test('commits keep the log short', async () => {
  const dataDir = dataDirectory();
  const database = await open(dataDir);
  for (let i = 0; i < 60; i++) await put(database, `k${i}`, 'x'.repeat(512 * 1024));
  assert.ok(fs.statSync(`${fileOf(dataDir)}-wal`).size <= 8 * 1024 * 1024);
});

test('a reached page limit reports a full disk, rolls the transaction back and leaves the database usable', async () => {
  const database = await open(dataDirectory());
  await put(database, 'before');
  const pages = await pragma(database, 'page_count');
  await assert.rejects(
    database.transact(prepare => {
      prepare(`PRAGMA max_page_count = ${pages + 2}`).get();
      prepare("INSERT INTO meta (key, value) VALUES ('small', '')").run();
      prepare("INSERT INTO meta (key, value) VALUES ('large', ?)").run('x'.repeat(1024 * 1024));
    }),
    isRefusal('full', 'PROCESS_ERROR', /no space left.*Nothing was saved.*Free some disk space/),
  );
  assert.deepEqual(await keys(database), ['before']);
  await database.read(prepare => prepare('PRAGMA max_page_count = 1000000').get());
  await put(database, 'later');
  assert.deepEqual(await keys(database), ['before', 'later']);
});

test('a damaged database is refused', async () => {
  const dataDir = dataDirectory();
  const first = await open(dataDir);
  await put(first, 'a', 'x'.repeat(100000));
  first.close();
  const good = fs.readFileSync(fileOf(dataDir));
  const damaged = isRefusal(
    'corrupt',
    'PROTOCOL_ERROR',
    /is damaged\. CoAgent8 did not repair or replace it\..*move the file away together with its -wal and -shm files\. After that, copy a backup/,
  );
  for (const content of [Buffer.alloc(0), Buffer.from('not a database'), Buffer.alloc(8192, 65), good.subarray(0, 8192)]) {
    fs.writeFileSync(fileOf(dataDir), content);
    await refuses(dataDir, {}, damaged);
    await refuses(dataDir, { readOnly: true }, damaged);
  }
  // Damage behind the header shows when the page is read.
  fs.writeFileSync(fileOf(dataDir), Buffer.concat([good.subarray(0, 4096), Buffer.alloc(good.length - 4096, 0x55)]));
  const database = await open(dataDir);
  await assert.rejects(keys(database), damaged);
});

test('a missing database is created only on request, and never next to a log that lost its database', async () => {
  const dataDir = dataDirectory();
  const missing = isRefusal('missing', 'PROCESS_ERROR', /does not exist.*coagent8_DIR/);
  await assert.rejects(openDatabase(dataDir, { readOnly: true }), missing);
  await assert.rejects(openDatabase(dataDir, { create: false }), missing);
  assert.equal(fs.existsSync(dataDir), false);

  fs.mkdirSync(dataDir);
  fs.writeFileSync(`${fileOf(dataDir)}-wal`, 'log');
  await refuses(
    dataDir,
    {},
    isRefusal(
      'missing',
      'PROCESS_ERROR',
      /No new database was created.*put this same file back next to its log\. Otherwise move the -wal and -shm files away first, then copy a backup/,
    ),
  );
});

test('a database of another program, a newer schema and a retired database are refused', async t => {
  const dataDir = dataDirectory();
  fs.mkdirSync(dataDir);
  const foreign = raw(t, dataDir);
  foreign.exec('CREATE TABLE theirs (x)');
  foreign.close();
  await refuses(dataDir, {}, isRefusal('foreign', 'PROTOCOL_ERROR', /is not a CoAgent8 database.*Move it to another place/));
  fs.rmSync(fileOf(dataDir));

  const database = await open(dataDir);
  const other = raw(t, dataDir);
  const refusals = [
    [2000, isRefusal('newer', 'PROTOCOL_ERROR', /newer version of CoAgent8 \(schema 2000\).*Update CoAgent8/)],
    [
      -1,
      isRefusal(
        'retired',
        'PROTOCOL_ERROR',
        /export to an older version.*runs, .*wait for its end.*succeeded, continue with that older version.*taken back, try again.*interrupted, repeat it with 'coagent8 data export/,
      ),
    ],
  ];
  for (const [version, refusal] of refusals) {
    other.exec(`PRAGMA user_version = ${version}`);
    await assert.rejects(openDatabase(dataDir), refusal);
    await assert.rejects(openDatabase(dataDir, { readOnly: true }), refusal);
    // A connection that was open before the change is refused too.
    await assert.rejects(put(database, 'late'), refusal);
    await assert.rejects(keys(database), refusal);
  }
  other.exec('PRAGMA user_version = 1007');
  await put(database, 'a newer minor version only adds');
  await put(await open(dataDir), 'and is not set back');
  assert.equal(await pragma(database, 'user_version'), 1007);
});

test('only with its option a retired database opens, unchanged, and can be put in use again', async () => {
  const dataDir = dataDirectory();
  const server = await open(dataDir);
  await put(server, 'before');
  const exporter = await open(dataDir, { acceptRetired: true });
  assert.equal(await pragma(exporter, 'synchronous'), 2, 'its commits are on the disk when they return');
  assert.equal(await pragma(exporter, 'fullfsync'), 1, 'also on macOS');
  assert.equal(await exporter.transact(prepare => replaceVersion(prepare, -1)), 1000);
  const refusal = isRefusal('retired', 'PROTOCOL_ERROR', /export to an older version/);
  await assert.rejects(put(server, 'late'), refusal);
  await assert.rejects(openDatabase(dataDir), refusal);

  const again = await open(dataDir, { acceptRetired: true });
  assert.equal(await pragma(again, 'user_version'), -1);
  await put(again, 'of the exporter');
  assert.equal(await again.transact(prepare => replaceVersion(prepare, 1000)), -1);
  await put(server, 'after');
  assert.deepEqual(await keys(server), ['after', 'before', 'of the exporter']);
});

test('a database is moved aside with its log, also by the call after an interrupted one', async () => {
  const dataDir = dataDirectory();
  (await openDatabase(dataDir)).close();
  const names = endings => endings.map(ending => `coagent8.db.old${ending}`);
  for (const ending of ['-wal', '-shm']) fs.writeFileSync(fileOf(dataDir) + ending, ending);
  fs.renameSync(fileOf(dataDir), `${fileOf(dataDir)}.old`);
  assert.equal(await moveDatabaseAside(dataDir, 'old'), true);
  assert.deepEqual(fs.readdirSync(dataDir).sort(), names(['', '-shm', '-wal']));
  assert.equal(await moveDatabaseAside(dataDir, 'old'), true);

  // Nothing that is there already is written over.
  (await openDatabase(dataDir)).close();
  assert.equal(await moveDatabaseAside(dataDir, 'old'), false);
  assert.equal(await hasDatabase(dataDir), true);
  assert.equal(fs.readFileSync(`${fileOf(dataDir)}.old-wal`, 'utf8'), '-wal');
});

test('a database whose log cannot be moved into the file is not published', async t => {
  const dataDir = dataDirectory();
  // A reader keeps the last part of the log out of the file, as a full disk does.
  let reader;
  t.after(() => reader?.close());
  const read = connection => {
    reader = new DatabaseSync(connection.location(), { readOnly: true });
    reader.exec('BEGIN; SELECT * FROM sqlite_schema');
    connection.exec('CREATE TABLE late (x)');
  };
  await assert.rejects(
    openDatabase(dataDir, { timeoutMs: 100, steps: [...SCHEMA_STEPS, { version: 1001, apply: read }] }),
    LockTimeoutError,
  );
  assert.equal(fs.existsSync(fileOf(dataDir)), false);
  reader.close();
  reader = undefined;
  assert.deepEqual(await keys(await open(dataDir)), []);
});

const newFiles = dataDir => fs.readdirSync(dataDir).filter(name => name.includes('.new-'));

test('a new database is published with its content, and only once it is complete', async () => {
  const dataDir = dataDirectory();
  const seen = [];
  const look = step => seen.push([step, fs.existsSync(fileOf(dataDir)), newFiles(dataDir).filter(name => name.endsWith('-wal')).length]);
  const database = await open(dataDir, {
    content: {
      async fill(filled) {
        assert.equal(filled.file, fileOf(dataDir));
        assert.equal(await pragma(filled, 'fullfsync'), 1, 'on macOS the content is on the disk before the name');
        await put(filled, 'first');
        await new Promise(setImmediate);
        await put(filled, 'second');
        assert.deepEqual(await keys(filled), ['first', 'second']);
        look('filled');
      },
      beforePublish: () => look('complete'),
    },
  });
  // With the log gone, the file alone holds everything.
  assert.deepEqual(seen, [
    ['filled', false, 1],
    ['complete', false, 0],
  ]);
  assert.deepEqual(await keys(database), ['first', 'second']);
  assert.deepEqual(newFiles(dataDir), []);

  const unexpected = () => assert.fail('the database exists');
  assert.deepEqual(await keys(await open(dataDir, { content: { fill: unexpected, beforePublish: unexpected } })), ['first', 'second']);
});

test('a creation whose content fails publishes nothing and leaves no file', async () => {
  const dataDir = dataDirectory();
  const failure = new Error('simulated');
  const fail = () => {
    throw failure;
  };
  const isFailure = err => err === failure;
  const controller = new AbortController();
  const late = new AbortController();
  const fillDisk = async database => {
    await put(database, 'before');
    const pages = await pragma(database, 'page_count');
    await database.read(prepare => prepare(`PRAGMA max_page_count = ${pages + 2}`).get());
    await put(database, 'large', 'x'.repeat(1024 * 1024));
  };
  for (const [options, refusal] of [
    [{ content: { fill: fail } }, isFailure],
    [{ content: { fill: async database => put(database, 'a').then(fail) } }, isFailure],
    [{ content: { fill: database => put(database, 'a'), beforePublish: fail } }, isFailure],
    [{ content: { fill: () => {}, beforePublish: async () => fail() } }, isFailure],
    [{ content: { fill: () => {}, beforePublish: () => late.abort() }, abortSignal: late.signal }, { code: 'ABORTED' }],
    [{ content: { fill: () => controller.abort() }, abortSignal: controller.signal }, { code: 'ABORTED' }],
    [{ content: { fill: fillDisk } }, isRefusal('full', 'PROCESS_ERROR', /no space left/)],
  ]) {
    await assert.rejects(openDatabase(dataDir, options), refusal);
    assert.deepEqual(fs.readdirSync(dataDir), []);
  }
  assert.deepEqual(await keys(await open(dataDir)), []);
});

test('content is lost when another process publishes a database first', async () => {
  const dataDir = dataDirectory();
  const database = await open(dataDir, {
    content: { fill: filled => put(filled, 'mine'), beforePublish: async () => put(await open(dataDir), 'theirs') },
  });
  assert.deepEqual(await keys(database), ['theirs']);
  assert.deepEqual(newFiles(dataDir), []);
});

test('the time a creation takes for its content is not taken from the wait after it', async t => {
  const dataDir = dataDirectory();
  const timeoutMs = 1000;
  let reader;
  t.after(() => reader?.isOpen && reader.close());
  await open(dataDir, {
    timeoutMs,
    content: {
      async fill(filled) {
        const [name] = newFiles(dataDir);
        reader = new DatabaseSync(path.join(dataDir, name), { readOnly: true });
        reader.exec('BEGIN; SELECT * FROM sqlite_schema');
        await put(filled, 'kept');
        await new Promise(resolve => setTimeout(resolve, timeoutMs + 100));
        // The log cannot be emptied before the reader ends, so there is a wait after the filling.
        setTimeout(() => reader.close(), 100);
      },
    },
  });
});

test('a really full disk gives the defined error and never an incomplete database', async t => {
  const mountPoint = fs.mkdtempSync(path.join(root, 'full-'));
  const script = path.join(__dirname, '..', 'fixtures', 'storage', 'full-disk.cjs');
  // Without rights of root: a namespace of its own lets a user mount a small tmpfs, where Linux allows it.
  const allowed = process.platform === 'linux' && spawnSync('unshare', ['-Urm', 'mount', '-t', 'tmpfs', 'tmpfs', mountPoint]).status === 0;
  if (!allowed) return t.skip('this system lets no ordinary user mount a small disk');
  const child = spawnSync('unshare', ['-Urm', process.execPath, script, mountPoint], { encoding: 'utf8' });
  assert.equal(child.status, 0, child.stderr);
  const reports = child.stdout
    .trim()
    .split('\n')
    .map(line => JSON.parse(line));
  for (const report of reports) {
    const text = JSON.stringify(report);
    assert.ok(['opened', 'full'].includes(report.open), text);
    if (report.open === 'opened') assert.equal(report.write, 'full', text);
    assert.equal(report.later, report.written, `after some space was freed: ${text}`);
  }
  assert.ok(reports.some(report => report.open === 'full') && reports.some(report => report.written > 0));
});

test('a used up quota is reported as missing space', async t => {
  const database = await open(dataDirectory());
  // What SQLite raises for EDQUOT, and for a full disk while it extends the index of the log.
  const attempt = errcode =>
    database.transact(() => {
      throw Object.assign(new Error('disk I/O error'), { code: 'ERR_SQLITE_ERROR', errcode });
    });
  await assert.rejects(attempt(778), isRefusal('unavailable', 'PROCESS_ERROR', /SQLite error 778/));
  t.mock.method(fsp, 'writeFile', async () => {
    throw Object.assign(new Error('EDQUOT'), { code: 'EDQUOT', syscall: 'write' });
  });
  for (const errcode of [778, 4874]) await assert.rejects(attempt(errcode), isRefusal('full', 'PROCESS_ERROR', /quota is used up/));
  assert.deepEqual(
    fs.readdirSync(path.dirname(database.file)).filter(name => name.includes('.new-')),
    [],
  );
});

test('an open connection refuses a file that was moved, deleted or replaced', { skip: process.platform === 'win32' }, async () => {
  const moved = isRefusal(
    'missing',
    'PROCESS_ERROR',
    /was moved, deleted or replaced while it was open.* A later call opens the file that is there by then\. Only if you put another file/,
  );
  const changes = {
    moved: file => fs.renameSync(file, `${file}.old`),
    deleted: file => fs.rmSync(file),
    replaced: file => {
      fs.copyFileSync(file, `${file}.copy`);
      fs.renameSync(`${file}.copy`, file);
    },
  };
  for (const change of Object.values(changes)) {
    const dataDir = dataDirectory();
    const database = await open(dataDir);
    const reader = await open(dataDir, { readOnly: true });
    await put(database, 'a');
    change(database.file);
    await assert.rejects(put(database, 'b'), moved);
    await assert.rejects(keys(reader), moved);
    await assert.rejects(database.checkpoint(), moved);
  }
});

test('Windows refuses to move or delete an open database', { skip: process.platform !== 'win32' }, async () => {
  const database = await open(dataDirectory());
  await put(database, 'a');
  assert.throws(() => fs.renameSync(database.file, `${database.file}.old`), { code: 'EBUSY' });
  assert.throws(() => fs.rmSync(database.file), /EPERM|EBUSY/);
  assert.throws(() => fs.renameSync(path.dirname(database.file), `${path.dirname(database.file)}.old`), /EPERM|EBUSY/);
});

test('a temporary name that cannot be removed does not fail the creation, and a later opening removes it', async t => {
  const dataDir = dataDirectory();
  const leftovers = () => fs.readdirSync(dataDir).filter(name => name.includes('.new-'));
  // As on Windows, while another program has the name open.
  const rm = t.mock.method(fsp, 'rm', async () => {
    throw Object.assign(new Error('EBUSY'), { code: 'EBUSY', syscall: 'rm' });
  });
  const database = await open(dataDir);
  await put(database, 'a');
  assert.equal(leftovers().length, 1);
  database.close();
  rm.mock.restore();

  // The name above is of this process, which lives, but is another name of the database.
  const { pid } = spawnSync(process.execPath, ['-e', ''], { windowsHide: true });
  const file = (name, age) => {
    fs.writeFileSync(path.join(dataDir, name), '');
    const time = new Date(Date.now() - age);
    fs.utimesSync(path.join(dataDir, name), time, time);
    return name;
  };
  const temporary = owner => `${DATABASE_FILE}.new-${owner}-${randomUUID()}`;
  const hour = 60 * 60 * 1000;
  for (const suffix of ['', '-wal', '-shm', '-journal']) file(temporary(pid) + suffix, hour);
  const kept = [
    file(temporary(process.pid), hour),
    // The process can live in another container.
    file(temporary(pid), 0),
    // Files of the user.
    file(`${DATABASE_FILE}.new-2026-12-24`, hour),
    file(`${DATABASE_FILE}.new-${pid}`, hour),
    file(`${temporary(pid)}.bak`, hour),
  ];
  assert.deepEqual(await keys(await open(dataDir)), ['a']);
  assert.deepEqual(leftovers(), kept.sort());
});

test('databases that were not published are removed whatever their age, and then cannot be published', async () => {
  const dataDir = dataDirectory();
  const kept = ['notes.txt', `${DATABASE_FILE}.new-notes`];
  const remove = async () => {
    for (const name of kept) fs.writeFileSync(path.join(dataDir, name), '');
    fs.writeFileSync(path.join(dataDir, `${DATABASE_FILE}.new-1-${randomUUID()}-wal`), '');
    await removeUnpublishedDatabases(dataDir);
  };
  await assert.rejects(openDatabase(dataDir, { content: { fill: () => {}, beforePublish: remove } }), { code: 'PROCESS_ERROR' });
  assert.deepEqual(fs.readdirSync(dataDir).sort(), [...kept].sort());
  assert.equal(await hasDatabase(dataDir), false);

  await open(dataDir);
  await removeUnpublishedDatabases(dataDir);
  assert.equal(await hasDatabase(dataDir), true);
});

test('a directory that cannot be listed does not prevent the opening', { skip: process.platform === 'win32' }, async t => {
  if (process.getuid() === 0) return t.skip('root may list everything');
  const dataDir = dataDirectory();
  (await open(dataDir)).close();
  fs.chmodSync(dataDir, 0o300);
  t.after(() => fs.chmodSync(dataDir, 0o700));
  await put(await open(dataDir), 'a');
});

test('a checkpoint notices a file that is moved while it waits', { skip: process.platform === 'win32' }, async t => {
  const dataDir = dataDirectory();
  const database = await open(dataDir);
  await put(database, 'a');
  const reader = raw(t, dataDir, { readOnly: true });
  reader.exec('BEGIN; SELECT * FROM meta');
  await put(database, 'b');
  const waiting = database.checkpoint({ timeoutMs: 60000 });
  fs.renameSync(database.file, `${database.file}.old`);
  reader.exec('COMMIT');
  await assert.rejects(waiting, isRefusal('missing', 'PROCESS_ERROR', /was moved/));
});

test('one opening has one deadline for all its waits', async t => {
  const dataDir = dataDirectory();
  (await open(dataDir)).close();
  const other = raw(t, dataDir);
  // The opening and each step meet a lock that is released before the time of a single wait ends. A
  // microtask runs after the commit of its step and before the next step begins.
  const block = () => {
    other.exec('BEGIN IMMEDIATE');
    setTimeout(() => other.exec('COMMIT'), 300);
  };
  const step = version => ({ version, apply: () => queueMicrotask(block) });
  block();
  await assert.rejects(
    openDatabase(dataDir, { timeoutMs: 450, steps: [...SCHEMA_STEPS, step(1001), step(1002), step(1003)] }),
    LockTimeoutError,
  );
  // The last lock of this test is released before the connection is closed.
  while (other.isTransaction) await new Promise(resolve => setTimeout(resolve, 10));
});

test('schema steps run once and in order; a failed one leaves the previous version', async () => {
  const dataDir = dataDirectory();
  const applied = [];
  const step = (version, sql) => ({
    version,
    apply(connection) {
      applied.push(version);
      connection.exec(sql);
    },
  });
  const steps = [...SCHEMA_STEPS, step(1001, 'CREATE TABLE one (x)'), step(2000, 'CREATE TABLE two (x)')];
  (await open(dataDir)).close();
  await assert.rejects(
    openDatabase(dataDir, { readOnly: true, steps }),
    isRefusal('older', 'PROTOCOL_ERROR', /schema of an older version \(1000\).*Restart the MCP client/),
  );
  const files = fs.readdirSync(dataDir);
  const seen = await openDatabase(dataDir, { inspect: true, steps });
  try {
    assert.equal(
      seen.readNow(prepare => prepare('SELECT count(*) AS n FROM meta').get().n),
      0,
    );
    assert.equal(
      seen.readNow(prepare => prepare('PRAGMA user_version').get().user_version),
      1000,
    );
  } finally {
    seen.close();
  }
  assert.deepEqual(fs.readdirSync(dataDir), files);
  assert.equal(await pragma(await open(dataDir), 'user_version'), 1000);
  assert.deepEqual(applied, []);
  await assert.rejects(
    openDatabase(dataDir, { steps: [...steps.slice(0, 2), step(2000, 'CREATE TABLE two (x); nonsense')] }),
    /syntax error/,
  );
  assert.equal(await pragma(await open(dataDir), 'user_version'), 1001);
  await Promise.all([open(dataDir, { steps }), open(dataDir, { steps })]);
  assert.deepEqual(applied, [1001, 2000, 2000]);
  assert.equal(await pragma(await open(dataDir, { steps, readOnly: true }), 'user_version'), 2000);
});

test('a database that cannot be written is refused', async t => {
  const dataDir = dataDirectory();
  (await open(dataDir)).close();
  const readOnly = isRefusal('read-only', 'PROCESS_ERROR', /cannot be written.*write permission/);
  fs.chmodSync(fileOf(dataDir), 0o400);
  t.after(() => fs.chmodSync(fileOf(dataDir), 0o600));
  if (process.getuid?.() === 0) return t.skip('root may write everything');
  await refuses(dataDir, {}, readOnly);
  fs.chmodSync(fileOf(dataDir), 0o600);
  // Windows keeps no write permission in the mode of a directory.
  if (process.platform === 'win32') return;
  fs.chmodSync(dataDir, 0o500);
  t.after(() => fs.chmodSync(dataDir, 0o700));
  await refuses(dataDir, {}, readOnly);
  await assert.rejects(openDatabase(path.join(dataDir, 'new')), readOnly);
});

test('errors of the file system and of SQLite have a defined form', () => {
  const file = path.join(os.homedir(), 'data', DATABASE_FILE);
  const system = code => Object.assign(new Error(code), { code, syscall: 'open' });
  const sqlite = errcode => Object.assign(new Error('text'), { code: 'ERR_SQLITE_ERROR', errcode });
  for (const [err, failure] of [
    [system('ENOSPC'), 'full'],
    [system('EROFS'), 'read-only'],
    [system('EIO'), 'unavailable'],
    [sqlite(1544), 'read-only'],
    [sqlite(1032), 'missing'],
    [sqlite(4874), 'unavailable'],
    [sqlite(14), 'unavailable'],
    [sqlite(267), 'corrupt'],
  ]) {
    const mapped = toDatabaseError(err, file);
    assert.equal(mapped.failure, failure, err.message);
    assert.equal(mapped.cause, err);
    assert.ok(!redactDiagnostic(mapped).includes(os.homedir()), 'the shown text does not name the home directory');
  }
  assert.match(
    toDatabaseError(sqlite(1032), file).message,
    /A later call opens the file .* Only if you put another file .* move the -wal and -shm files/,
  );
  const other = new Error('of the caller');
  assert.equal(toDatabaseError(other, file), other);
});

test('a local directory passes, a macOS mount list is parsed, and a UNC path where there is one is refused', async t => {
  assert.equal(await networkFilesystem(root, storageWait()), null);
  const mounts = [
    '/dev/disk3s1s1 on / (apfs, sealed, local, read-only, journaled)',
    '/dev/disk3s5 on /System/Volumes/Data (apfs, local, journaled, nobrowse)',
    '//user@server/share on /Volumes/My share (smbfs, nodev, nosuid, mounted by user)',
    '/dev/disk5s1 on /Volumes/My share/local (apfs, local)',
  ].join('\n');
  assert.equal(macNetworkType(mounts, '/Users/user/.coagent8'), null);
  assert.equal(macNetworkType(mounts, '/Volumes/My share/data'), 'smbfs');
  assert.equal(macNetworkType(mounts, '/Volumes/My share'), 'smbfs');
  assert.equal(macNetworkType(mounts, '/Volumes/My shared'), null);
  assert.equal(macNetworkType(mounts, '/Volumes/My share/local/x'), null);

  // The administrative share of this machine is the one network path a test can expect on Windows.
  const share = process.platform === 'win32' ? root.replace(/^([a-z]):/i, '\\\\localhost\\$1$$') : null;
  if (!share || !fs.existsSync(share)) return t.diagnostic('no network path to open here');
  await assert.rejects(openDatabase(share), isRefusal('network', 'PROCESS_ERROR', /network directory \(UNC path\).*local disk/));
  assert.equal(fs.existsSync(fileOf(root)), false);
});

test('each Linux network file system is refused when the database is opened', { skip: process.platform !== 'linux' }, async t => {
  // Numbers of include/uapi/linux/magic.h; a negative one is how a 32-bit system gives the same bits.
  const types = [
    [0x6969, 'NFS'],
    [0x517b, 'SMB'],
    [0xff534d42, 'CIFS'],
    [0xff534d42 | 0, 'CIFS'],
    [0xfe534d42, 'SMB2'],
    [0x01021997, '9p'],
    [0x5346414f, 'AFS'],
    [0x6b414653, 'AFS'],
    [0x00c36400, 'Ceph'],
    [0x73757245, 'Coda'],
    [0x564c, 'NCP'],
  ];
  const dataDir = dataDirectory();
  const statfs = t.mock.method(fsp, 'statfs');
  for (const [type, name] of types) {
    statfs.mock.mockImplementation(async () => ({ type }));
    await assert.rejects(openDatabase(dataDir), isRefusal('network', 'PROCESS_ERROR', new RegExp(`network directory \\(${name}\\)`)));
  }
  assert.deepEqual(fs.readdirSync(dataDir), []);
});

test('the list of mounts obeys the caller and names its own failure', async () => {
  const hanging = [process.execPath, '-e', 'setInterval(() => {}, 1000)'];
  await assert.rejects(listMounts(storageWait({ timeoutMs: 50 }), hanging), LockTimeoutError);
  const caller = new AbortController();
  const listing = listMounts(storageWait({ timeoutMs: 60000, abortSignal: caller.signal }), hanging);
  caller.abort(new Error('stopped by the user'));
  await assert.rejects(listing, { code: 'ABORTED', message: 'stopped by the user' });
  await assert.rejects(listMounts(storageWait(), [process.execPath, '-e', 'process.exit(3)']), MountListError);
  assert.equal(await listMounts(storageWait({ timeoutMs: 0 }), [process.execPath, '-p', '1']), '1\n');
  await assert.rejects(listMounts(storageWait({ timeoutMs: 0 }), [process.execPath, '-e', 'process.exit(3)']), MountListError);
});

test('a Node.js without a safe SQLite is refused', () => {
  for (const version of ['3.51.3', '3.53.3', '4.0.0']) assert.doesNotThrow(() => assertSafeSqlite(version));
  for (const version of ['3.51.2', '3.49.1', '3.9.9', undefined, 'unknown']) {
    assert.throws(
      () => assertSafeSqlite(version),
      isRefusal('unsupported-node', 'PROCESS_ERROR', /needs SQLite 3\.51\.3.*Install Node\.js 24\.15\.0/),
    );
  }
});

test('node:sqlite is loaded by the first database, not by the module', () => {
  const script = `
    const loaded = () => process.moduleLoadList.includes('NativeModule sqlite');
    const { openDatabase } = require(process.argv[1]);
    const before = loaded();
    openDatabase(process.argv[2]).then(database => {
      database.close();
      console.log(JSON.stringify([before, loaded()]));
    });`;
  const child = spawnSync(
    process.execPath,
    ['--require', 'tsx/cjs', '-e', script, path.resolve(__dirname, '../../src/storage/database.ts'), dataDirectory()],
    { encoding: 'utf8', windowsHide: true },
  );
  assert.equal(child.stdout.trim(), '[false,true]', child.stderr);
});

test('a database that is only inspected gets no file beside it, and its log is read when there is one', async () => {
  const dataDir = dataDirectory();
  const read = async () => {
    // Options for writing change nothing about a look.
    const database = await openDatabase(dataDir, { inspect: true, readOnly: false, create: true });
    try {
      assert.throws(() => database.readNow(prepare => prepare("INSERT INTO meta VALUES ('y', 'z')").run()));
      return database.readNow(prepare => prepare('SELECT count(*) AS n FROM meta').get().n);
    } finally {
      database.close();
    }
  };
  await assert.rejects(read(), isRefusal('missing', 'PROCESS_ERROR', /does not exist/));
  assert.equal(fs.existsSync(dataDir), false);
  const server = await openDatabase(dataDir);
  await server.transact(prepare => prepare("INSERT INTO meta (key, value) VALUES ('x', 'y')").run());
  assert.equal(await read(), 1);
  server.close();
  const before = fs.readdirSync(dataDir);
  assert.equal(await read(), 1);
  assert.deepEqual(fs.readdirSync(dataDir), before);
});
