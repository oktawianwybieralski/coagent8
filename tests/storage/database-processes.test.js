/** The SQLite database used by several processes at once, and by processes that are killed. */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { once } = require('node:events');
const { fork } = require('node:child_process');

const { DATABASE_FILE, openDatabase } = require('../../src/storage/database.ts');
const { SCHEMA_STEPS } = require('../../src/storage/schema.ts');

const WORKER = path.join(__dirname, '..', 'fixtures', 'storage', 'database-worker.cjs');
const WRITERS = 8;

/** Removed after the whole file, since a test's own hooks close databases in the order they were registered. */
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent8 database-'));
test.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
const dataDirectory = () => path.join(fs.mkdtempSync(path.join(root, 'case-')), 'data');

async function startWorker(t) {
  const child = fork(WORKER, { stdio: ['ignore', 'pipe', 'pipe', 'ipc'], windowsHide: true });
  const exited = once(child, 'exit');
  let stdout = '';
  let stderr = '';
  let onOutput = () => {};
  child.stdout.setEncoding('utf8').on('data', text => {
    stdout += text;
    onOutput();
  });
  child.stderr.setEncoding('utf8').on('data', text => (stderr += text));
  const kill = async () => {
    child.kill('SIGKILL');
    await exited;
  };
  t.after(kill);

  const reply = async () => {
    const answer = await Promise.race([
      once(child, 'message').then(([message]) => message),
      exited.then(([code, signal]) => ({ error: `the worker ended (${code ?? signal}): ${stderr}` })),
    ]);
    if (answer.error) throw new Error(answer.error);
    return answer.result;
  };
  await reply();
  return {
    kill,
    stdout: () => stdout,
    call(command, rest = {}) {
      const answer = reply();
      child.send({ command, ...rest });
      return answer;
    },
    /** Starts a command that never answers and waits until its output satisfies `ready`. */
    async runUntil(command, rest, ready) {
      const seen = new Promise(resolve => {
        onOutput = () => ready(stdout) && resolve();
      });
      child.send({ command, ...rest });
      const failed = reply().then(result => {
        throw new Error(`${command} ended with ${JSON.stringify(result)}`);
      });
      failed.catch(() => {}); // After `seen` the worker is killed, which ends this wait too.
      await Promise.race([seen, failed]);
    },
  };
}

const startWorkers = (t, count) => Promise.all(Array.from({ length: count }, () => startWorker(t)));
const isHanging = output => output.includes('hanging');
const count = (database, table) => database.read(prepare => prepare(`SELECT count(*) AS n FROM ${table}`).get().n);

/** Rows that a transaction wrote to one table only. */
const unpaired = database =>
  database.read(prepare =>
    prepare(
      `SELECT key FROM meta WHERE value = 'written' AND key NOT IN (SELECT handle FROM roots)
       UNION ALL SELECT handle FROM roots WHERE handle NOT IN (SELECT key FROM meta)`,
    ).all(),
  );
const integrity = database => database.read(prepare => prepare('PRAGMA integrity_check').get().integrity_check);

test('eight processes lose no write and do not pass a limit together', async t => {
  const workers = await startWorkers(t, WRITERS);
  for (let round = 1; round <= 3; round++) {
    const dataDir = dataDirectory();
    const limit = 6000;
    const database = await openDatabase(dataDir);
    try {
      await database.transact(prepare => prepare("INSERT INTO meta (key, value) VALUES ('counter', '0')").run());
      await Promise.all(workers.map(worker => worker.call('open', { dataDir })));
      const started = performance.now();
      const reports = await Promise.all(workers.map((worker, i) => worker.call('countTo', { name: `w${i}`, limit })));
      const elapsed = performance.now() - started;

      const counted = reports.reduce((sum, report) => sum + report.steps, 0);
      assert.equal(counted, limit, 'each step was counted by exactly one process');
      assert.equal(await count(database, 'roots'), limit);
      assert.deepEqual(await unpaired(database), []);
      assert.equal(await integrity(database), 'ok');
      // The time without a turn of the event loop includes the time a busy machine gives the process
      // no processor, so it is reported, not asserted. database.test.js asserts its cause instead:
      // a wait for another connection leaves the event loop running.
      const worst = key => Math.max(...reports.map(report => report[key])).toFixed(1);
      t.diagnostic(
        `round ${round}: ${limit} commits in ${elapsed.toFixed(0)} ms; longest block ${worst('longestBlockMs')} ms, wait p99 ${worst('p99Ms')} ms, max ${worst('maxWaitMs')} ms`,
      );
      await Promise.all(workers.map(worker => worker.call('close')));
    } finally {
      database.close();
    }
  }
});

test('processes that open a new data directory at once share one complete database', async t => {
  const workers = await startWorkers(t, WRITERS);
  for (let round = 0; round < 20; round++) {
    const dataDir = dataDirectory();
    await Promise.all(workers.map(worker => worker.call('open', { dataDir })));
    const database = await openDatabase(dataDir, { create: false });
    await database.transact(prepare => prepare("INSERT INTO meta (key, value) VALUES ('counter', '0')").run());
    const reports = await Promise.all(workers.map((worker, i) => worker.call('countTo', { name: `w${i}`, limit: 40 })));
    assert.equal(
      reports.reduce((sum, report) => sum + report.steps, 0),
      40,
    );
    assert.equal(await count(database, 'roots'), 40, 'all processes wrote to the same file');
    database.close();
    await Promise.all(workers.map(worker => worker.call('close')));
    assert.deepEqual(
      fs.readdirSync(dataDir).filter(name => name.includes('.new-')),
      [],
    );
  }
});

test('a process killed inside a transaction leaves nothing of it and holds no lock', async t => {
  const dataDir = dataDirectory();
  const database = await openDatabase(dataDir);
  t.after(() => database.close());
  for (let round = 0; round < 8; round++) {
    const worker = await startWorker(t);
    await worker.call('open', { dataDir });
    await worker.runUntil('writeAndHang', { name: `k${round}` }, isHanging);
    await assert.rejects(
      database.transact(() => {}, { timeoutMs: 50 }),
      { name: 'LockTimeoutError' },
    );
    await worker.kill();
    await database.transact(prepare => prepare('INSERT INTO meta (key, value) VALUES (?, ?)').run(`after-${round}`, ''));
    assert.equal(await count(database, 'roots'), 0);
    assert.equal(await count(database, 'meta'), round + 1);
  }
  assert.equal(await integrity(database), 'ok');
});

test('processes killed while they write lose no acknowledged commit', async t => {
  const dataDir = dataDirectory();
  for (let round = 0; round < 8; round++) {
    const [first, second] = await startWorkers(t, 2);
    const wanted = 20 + round * 7;
    const enough = output => output.split('\n').length > wanted;
    await Promise.all([first, second].map(worker => worker.call('open', { dataDir })));
    await Promise.all([first, second].map((worker, i) => worker.runUntil('writeUntilKilled', { name: `r${round}-${i}` }, enough)));
    await Promise.all([first.kill(), second.kill()]);

    // No connection is left, so this one recovers the log.
    const database = await openDatabase(dataDir, { create: false });
    const stored = new Set(
      await database.read(prepare =>
        prepare('SELECT handle FROM roots')
          .all()
          .map(row => row.handle),
      ),
    );
    const acknowledged = [first, second].flatMap(worker => [...worker.stdout().matchAll(/^committed (.+)\n/gm)].map(match => match[1]));
    assert.ok(acknowledged.length >= 2 * wanted);
    assert.deepEqual(
      acknowledged.filter(handle => !stored.has(handle)),
      [],
    );
    assert.deepEqual(await unpaired(database), []);
    assert.equal(await integrity(database), 'ok');
    database.close();
  }
});

test('a schema step interrupted by a kill is applied whole by the next process', async t => {
  const step = { version: 1001, apply: connection => connection.exec('CREATE TABLE added (value TEXT) STRICT') };
  for (let round = 0; round < 4; round++) {
    const dataDir = dataDirectory();
    (await openDatabase(dataDir)).close();
    const worker = await startWorker(t);
    await worker.runUntil('upgradeAndHang', { dataDir, version: 1001 }, isHanging);
    await worker.kill();

    const added = "SELECT count(*) AS n FROM sqlite_schema WHERE name = 'added'";
    const before = await openDatabase(dataDir);
    assert.equal(await before.read(prepare => prepare(added).get().n), 0);
    assert.equal(await before.read(prepare => prepare('PRAGMA user_version').get().user_version), 1000);
    before.close();
    const after = await openDatabase(dataDir, { steps: [...SCHEMA_STEPS, step] });
    assert.equal(await after.read(prepare => prepare(added).get().n), 1);
    assert.equal(await after.read(prepare => prepare('PRAGMA user_version').get().user_version), 1001);
    after.close();
  }
});

test('a process killed while it creates the database leaves no database, and the next one cleans up', async t => {
  const dataDir = dataDirectory();
  const worker = await startWorker(t);
  await worker.runUntil('upgradeAndHang', { dataDir, version: 1001 }, isHanging);
  assert.equal(fs.existsSync(path.join(dataDir, DATABASE_FILE)), false);
  await worker.kill();
  const leftovers = fs.readdirSync(dataDir).filter(name => name.includes('.new-'));
  assert.ok(leftovers.length > 0);
  // Younger files could belong to a living process of another container.
  const hourAgo = new Date(Date.now() - 60 * 60 * 1000);
  for (const name of leftovers) fs.utimesSync(path.join(dataDir, name), hourAgo, hourAgo);

  const database = await openDatabase(dataDir);
  assert.equal(await count(database, 'meta'), 0);
  database.close();
  assert.deepEqual(fs.readdirSync(dataDir), [DATABASE_FILE]);
});
