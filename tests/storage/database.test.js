/** The SQLite database as one process sees it: opening, refusals, transactions, reads, checkpoints. */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { DatabaseSync } = require('node:sqlite');

const { DATABASE_FILE, assertSafeSqlite, openDatabase } = require('../../src/storage/database.ts');
const { DatabaseError, toDatabaseError } = require('../../src/storage/database-error.ts');
const { LockTimeoutError } = require('../../src/storage/lock.ts');
const { macNetworkType, networkFilesystem } = require('../../src/storage/network-directory.ts');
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
  assert.deepEqual(tables, ['history_events', 'history_sessions', 'meta', 'request_claims', 'roots', 'sessions', 'tasks']);

  await put(database, 'kept');
  database.close();
  database.close();
  assert.deepEqual(await keys(await open(dataDir)), ['kept']);
});

test('generated columns follow the record and their queries use the indexes', async () => {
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
    ["SELECT handle FROM sessions WHERE workspace = '/b'", 'sessions_workspace'],
    ["SELECT handle FROM tasks WHERE session_handle = 's1'", 'tasks_session_handle'],
    ["SELECT handle FROM tasks WHERE native_session_id = 'n'", 'tasks_native_session_id'],
    ["SELECT body FROM history_events WHERE handle = 's1' AND seq > 4 ORDER BY seq", 'history_events_handle_seq'],
    ["SELECT body FROM history_events WHERE handle = 's1' AND tool_id = 'x'", 'history_events_tool'],
  ]) {
    assert.match((await one(`EXPLAIN QUERY PLAN ${query}`)).detail, new RegExp(index));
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
  let nested;
  await database.transact(() => {
    nested = assert.rejects(database.transact(insert), /inside another one/);
  });
  await nested;
  // A statement that SQLite refuses is a mistake of the caller, not a failure of the database.
  await assert.rejects(put(database, null), { code: 'ERR_SQLITE_ERROR' });
  assert.deepEqual(await keys(database), []);
});

test('statements are compiled once per connection', async () => {
  const database = await open(dataDirectory());
  const statement = () => database.read(prepare => prepare('SELECT 1'));
  assert.equal(await statement(), await statement());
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

test('a full disk rolls the transaction back and the database stays usable', async () => {
  const database = await open(dataDirectory());
  await put(database, 'before');
  const pages = await pragma(database, 'page_count');
  await assert.rejects(
    database.transact(prepare => {
      prepare(`PRAGMA max_page_count = ${pages + 2}`).get();
      prepare("INSERT INTO meta (key, value) VALUES ('small', '')").run();
      prepare("INSERT INTO meta (key, value) VALUES ('large', ?)").run('x'.repeat(1024 * 1024));
    }),
    isRefusal('full', 'PROCESS_ERROR', /no space left.*was not saved.*Free some disk space/),
  );
  assert.deepEqual(await keys(database), ['before']);
  await database.read(prepare => prepare('PRAGMA max_page_count = 1000000').get());
  await put(database, 'later');
  assert.deepEqual(await keys(database), ['before', 'later']);
});

test('a damaged database is refused and left as it is', async () => {
  const dataDir = dataDirectory();
  const first = await open(dataDir);
  await put(first, 'a', 'x'.repeat(100000));
  first.close();
  const good = fs.readFileSync(fileOf(dataDir));
  const damaged = isRefusal('corrupt', 'PROTOCOL_ERROR', /is damaged\. It was left as it is.*restore the file from a backup/);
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
  await refuses(dataDir, {}, isRefusal('missing', 'PROCESS_ERROR', /No new database was created.*Restore the file next to its log/));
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
    [-1, isRefusal('retired', 'PROTOCOL_ERROR', /exported to an older version.*Continue with that older version/)],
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
  const other = new Error('of the caller');
  assert.equal(toDatabaseError(other, file), other);
});

test('a directory on a network file system is refused', async t => {
  assert.equal(await networkFilesystem(root), null);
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
