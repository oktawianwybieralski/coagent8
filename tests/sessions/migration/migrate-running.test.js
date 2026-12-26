/** Servers of 0.8 that still work on the old folders while they are migrated (#383). */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { once } = require('node:events');

const { deadPid } = require('../../helpers/dead-pid.cjs');
const { interceptOperations, refusalOf } = require('../../helpers/disk-operations.cjs');
const { Fence } = require('../../../src/sessions/migration/fence.ts');
const { rootRecord, sessionRecord, taskRecord } = require('../../helpers/records.cjs');
const {
  SESSIONS,
  TASK,
  ROOT,
  WRITTEN_AT,
  assertMigrated,
  contentsOf,
  createCase,
  hasDatabase,
  isFolder,
  migrate,
  readIntent,
  rowsOf,
  writeOld,
} = require('../../helpers/migration-case.cjs');

const { startWorker } = require('../../helpers/worker.cjs');

const WORKER = path.join(__dirname, '../../fixtures/migration/migrate-worker.cjs');
const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent8-migrate-work-'));
test.after(() => fs.rmSync(tempDir, { recursive: true, force: true, maxRetries: 5 }));

let cases = 0;
const newCase = () => createCase(path.join(tempDir, `case-${++cases}`));
/** A process that lives as long as the test and is not this one. */
const OTHER = process.ppid;
const NEW = `syn_sess_${'e'.repeat(24)}`;

const session = (sessionHandle, more) => JSON.stringify(sessionRecord({ sessionHandle, ...more }));
/** What a server of 0.8 writes while it works, by the kind of the work. */
const WORK = [
  { kind: 'a turn', file: `sessions/${NEW}.json`, text: pid => session(NEW, { activePid: pid }), named: NEW },
  {
    kind: 'a task',
    file: `delegations/${TASK}.json`,
    text: pid => JSON.stringify(taskRecord({ taskHandle: TASK, state: 'running', serverPid: pid, finishedAt: undefined })),
    named: TASK,
  },
  { kind: 'a claim', file: `delegations/${TASK}.json.starting`, text: pid => JSON.stringify({ pid, token: 'x' }), named: TASK },
  { kind: 'a call', file: 'activity/server.json', text: pid => JSON.stringify({ pid, active: 1 }), named: 'older version' },
];

for (const { kind, file, text, named } of WORK) {
  test(`${kind} of another server that lives ends the wait with an error that names it, and nothing is changed`, async () => {
    const data = newCase();
    writeOld(path.join(data.dataDir, file), text(OTHER));
    const contents = contentsOf(data.folders);
    const started = performance.now();
    await assert.rejects(migrate(data, { bounds: { workMs: 200 } }), err => {
      assert.equal(err.code, 'SESSION_BUSY');
      for (const part of [named, `process ${OTHER}`]) assert.ok(err.message.includes(part), err.message);
      return true;
    });
    assert.ok(performance.now() - started >= 190, 'it waited');
    assert.deepEqual(contentsOf(data.folders), contents);
    assert.equal(fs.existsSync(path.join(data.dataDir, 'migration.json')), false);
  });

  test(`${kind} that ends within the wait delays the migration, and one of a dead server or of this process does not`, async () => {
    const data = newCase();
    const target = path.join(data.dataDir, file);
    writeOld(target, text(OTHER));
    setTimeout(() => writeOld(target, text(deadPid()), WRITTEN_AT + 1), 150);
    const started = performance.now();
    await migrate(data);
    assert.ok(performance.now() - started >= 140);

    const own = newCase();
    writeOld(path.join(own.dataDir, file), text(process.pid));
    assert.equal((await migrate(own, { bounds: { workMs: 0 } })).isNew, true);
  });
}

/** Calls `act` once before the first operation of this name whose target `target` accepts. */
function beforeFirst(t, name, target, act) {
  const seen = [];
  let isDone = false;
  const restore = interceptOperations({
    before(operation) {
      seen.push(`${operation.name} ${operation.target}`);
      if (isDone || operation.name !== name || !target(operation.target)) return undefined;
      isDone = true;
      return act();
    },
  });
  t.after(restore);
  return () => {
    restore();
    assert.ok(isDone, 'the moment came');
    return seen;
  };
}
const movesAway = folder => target => target.startsWith(`${folder} > `);
const movesBack = folder => target => target.endsWith(` > ${folder}`);

test('a turn that begins between the look and the rename of the sessions is waited for with the folders in place', async t => {
  const data = newCase();
  const { sessions } = data.folders;
  const file = path.join(sessions, `${NEW}.json`);
  let wasBack;
  const end = beforeFirst(t, 'rename', movesAway(sessions), () => {
    writeOld(file, session(NEW, { activePid: OTHER }));
    // The turn goes on in the folder it knows, and ends there.
    const timer = setInterval(() => {
      if (!isFolder(sessions)) return;
      clearInterval(timer);
      wasBack = fs.existsSync(file);
      setTimeout(() => writeOld(file, session(NEW, { turnCount: 7 }), WRITTEN_AT + 1), 50);
    }, 5);
  });
  await migrate(data, { bounds: { workMs: 5000 } });
  const moves = end().filter(operation => operation.startsWith('rename') && operation.includes(sessions));
  assert.equal(moves.length, 3, 'away, back, and away again');
  assert.equal(wasBack, true);
  const row = rowsOf(data.dataDir).sessions.find(({ handle }) => handle === NEW);
  assert.equal(JSON.parse(row.record).turnCount, 7);
});

test('a turn that does not end after the rename of the sessions leaves the folders as they were', async t => {
  const data = newCase();
  // Without them no other look follows the rename.
  for (const folder of [data.folders.delegations, data.folders.history]) fs.rmSync(folder, { recursive: true });
  const file = path.join(data.folders.sessions, `${NEW}.json`);
  const end = beforeFirst(t, 'rename', movesAway(data.folders.sessions), () => writeOld(file, session(NEW, { activePid: OTHER })));
  await assert.rejects(migrate(data, { bounds: { workMs: 300 } }), err => err.code === 'SESSION_BUSY' && err.message.includes(NEW));
  end();
  assert.equal(fs.existsSync(file), true);
  assert.deepEqual(fs.readdirSync(data.dataDir), ['sessions']);
});

test('the last write has to be some time ago; an old one costs no time, and one in the future only that time', async () => {
  const quietMs = 400;
  const take = async (seconds, bounds) => {
    const data = newCase();
    if (seconds !== undefined) fs.utimesSync(path.join(data.folders.history, `${SESSIONS[0]}.jsonl`), seconds, seconds);
    const started = performance.now();
    await migrate(data, { bounds });
    return performance.now() - started;
  };
  assert.ok((await take(Date.now() / 1000, { quietMs })) >= quietMs - 50);
  const ofFuture = await take(Date.now() / 1000 + 3600, { quietMs });
  assert.ok(ofFuture >= quietMs - 50 && ofFuture < 30_000);
  assert.ok((await take(undefined, { quietMs: 30_000 })) < 20_000);
});

test('while a folder cannot be moved, new work is noticed before each attempt', async () => {
  const data = newCase();
  const { sessions } = data.folders;
  let attempts = 0;
  const restore = interceptOperations({
    before(operation) {
      if (operation.name !== 'rename' || !movesAway(sessions)(operation.target)) return;
      if (++attempts === 2) writeOld(path.join(sessions, `${NEW}.json`), session(NEW, { activePid: OTHER }));
      throw refusalOf(operation, 'EBUSY');
    },
  });
  await assert.rejects(migrate(data, { bounds: { refusedMs: 20_000, workMs: 300 } }), { code: 'SESSION_BUSY' });
  restore();
  assert.equal(attempts, 2);
});

test(
  'a folder with a file that another process holds open is moved once it is free, and named when it stays',
  { skip: process.platform !== 'win32' },
  async t => {
    const data = newCase();
    const contents = contentsOf(data.folders);
    const [file] = fs.readdirSync(data.folders.history).map(name => path.join(data.folders.history, name));
    const script = `require('fs').openSync(process.argv[1], 'r'); console.log('open'); setInterval(() => {}, 1000);`;
    const holder = spawn(process.execPath, ['-e', script, file], { stdio: ['ignore', 'pipe', 'inherit'], windowsHide: true });
    t.after(() => holder.kill());
    await once(holder.stdout, 'data');

    await assert.rejects(migrate(data), err => err.code === 'PROCESS_ERROR' && err.message.includes(`"${data.folders.history}"`));
    assert.deepEqual(contentsOf(data.folders), contents);
    assert.equal(fs.existsSync(path.join(data.dataDir, 'migration.json')), false);

    setTimeout(() => holder.kill(), 200);
    await migrate(data, { bounds: { refusedMs: 20_000 } });
    assertMigrated(data, { rows: rowsOf(data.dataDir), contents });
  },
);

/** What an old server leaves when it creates the sessions or the delegations again. */
function recreate(folder, { sessions, delegations }) {
  if (folder === sessions) {
    writeOld(path.join(sessions, `${SESSIONS[0]}.json`), session(SESSIONS[0], { turnCount: 11 }), WRITTEN_AT - 100);
    writeOld(path.join(sessions, `${SESSIONS[1]}.json`), session(SESSIONS[1], { turnCount: 12 }), WRITTEN_AT + 100);
    writeOld(path.join(sessions, `${NEW}.json`), session(NEW, { turnCount: 13 }));
  } else if (folder === delegations) {
    writeOld(path.join(delegations, 'roots', `${ROOT}.json`), JSON.stringify(rootRecord({ rootHandle: ROOT, calls: 5 })), WRITTEN_AT + 100);
  }
}
const turnsIn = data => rowsOf(data.dataDir).sessions.map(({ handle, record }) => [handle, JSON.parse(record).turnCount]);
const TURNS = [
  [SESSIONS[0], 0],
  [SESSIONS[1], 12],
  [NEW, 13],
];
const lostIn = data => fs.readdirSync(data.dataDir).filter(name => name.includes('.older-0.8-'));

for (const kind of ['sessions', 'delegations']) {
  test(`a ${kind} folder that is created again before its fence is merged, and the newer of two files counts`, async t => {
    const data = newCase();
    const folder = data.folders[kind];
    const end = beforeFirst(
      t,
      'link',
      target => target.endsWith(`> ${folder}`),
      () => recreate(folder, data.folders),
    );
    await migrate(data);
    end();
    assert.equal(readIntent(data.dataDir).state, 'done');
    assert.equal(isFolder(folder), false);
    const lost = lostIn(data).map(file => JSON.parse(fs.readFileSync(path.join(data.dataDir, file), 'utf8')));
    if (kind === 'sessions') {
      assert.deepEqual(turnsIn(data), TURNS);
      assert.deepEqual(lost.map(({ turnCount }) => turnCount).sort(), [0, 11]);
    } else {
      assert.equal(JSON.parse(rowsOf(data.dataDir).roots[0].record).calls, 5);
      assert.deepEqual(
        lost.map(({ calls }) => calls),
        [0],
      );
    }
  });
}

test('folders that an old server created again after a crash are merged by the next call', async t => {
  const data = newCase();
  const worker = await startWorker(t, WORKER);
  const { operations } = await worker.call('migrate', newCase());
  const moved = operations.find(({ name, target }) => name === 'rename' && target.includes('sessions.backup'));
  await assert.rejects(worker.call('migrate', { ...data, killAfter: moved.n }), /the worker ended/);
  recreate(data.folders.sessions, data.folders);
  await migrate(data);
  assert.deepEqual(turnsIn(data), TURNS);
  assert.equal(lostIn(data).length, 2);
});

test('a turn in a backup is noticed beside an idle record of the same name and time', async t => {
  const data = newCase();
  const { sessions } = data.folders;
  const worker = await startWorker(t, WORKER);
  const { operations } = await worker.call('migrate', newCase());
  const moved = operations.find(({ name, target }) => name === 'rename' && target.includes('sessions.backup'));
  await assert.rejects(worker.call('migrate', { ...data, killAfter: moved.n }), /the worker ended/);
  const name = `${SESSIONS[0]}.json`;
  writeOld(path.join(`${sessions}.backup-0.8-${readIntent(data.dataDir).id}`, name), session(SESSIONS[0], { activePid: OTHER }));
  writeOld(path.join(sessions, name), session(SESSIONS[0]));
  await assert.rejects(migrate(data, { bounds: { workMs: 100 } }), err => {
    assert.equal(err.code, 'SESSION_BUSY');
    assert.ok(err.message.includes(SESSIONS[0]), err.message);
    return true;
  });
  assert.equal(hasDatabase(data.dataDir), false);
});

test('a sessions folder that is created again during the undo is merged there too', async t => {
  const data = newCase();
  const { sessions } = data.folders;
  const controller = new AbortController();
  let isRecreated = false;
  const restore = interceptOperations({
    after: ({ name }) => name === 'commit' && controller.abort(),
    before({ name, target }) {
      if (isRecreated || name !== 'rename' || !movesBack(sessions)(target)) return;
      isRecreated = true;
      recreate(sessions, data.folders);
    },
  });
  t.after(restore);
  await assert.rejects(migrate(data, { abortSignal: controller.signal }), { code: 'ABORTED' });
  restore();
  assert.equal(hasDatabase(data.dataDir), false);
  assert.equal(fs.readdirSync(sessions).length, 3);
  assert.equal(lostIn(data).length, 2);
  await migrate(data);
  assert.deepEqual(turnsIn(data), TURNS);
});

test('a folder that keeps coming back ends the migration, which names it and keeps every file', async t => {
  const data = newCase();
  const { sessions } = data.folders;
  let created = 0;
  const restore = interceptOperations({
    before({ name, target }) {
      if (name === 'link' && target.endsWith(`> ${sessions}`))
        writeOld(path.join(sessions, `syn_sess_${String(++created).padStart(24, '0')}.json`), '{}');
    },
  });
  t.after(restore);
  await assert.rejects(migrate(data), err => err.code === 'PROCESS_ERROR' && err.message.includes(`"${sessions}"`));
  restore();
  assert.ok(created > 5);
  assert.equal(fs.readdirSync(sessions).length, SESSIONS.length + created);
  assert.equal(hasDatabase(data.dataDir), false);
});

test('what is merged is on the disk before the folder it came from is removed', async t => {
  const dataDir = path.join(tempDir, 'synced');
  const folder = path.join(dataDir, 'delegations');
  const fence = new Fence(folder, { id: 'one', dataDir, guard: () => Promise.resolve(), refusedMs: 0 }, false);
  writeOld(path.join(folder, 'new.json'), 'new');
  writeOld(path.join(folder, 'roots', 'both.json'), 'older', WRITTEN_AT - 1);
  writeOld(path.join(fence.backup, 'roots', 'both.json'), 'newer');

  const steps = [];
  const nameOf = target => path.relative(dataDir, target).replaceAll(path.sep, '/') || '.';
  const { open, rmdir } = fsp;
  // Windows cannot sync a directory, so the steps of the other systems are looked at there with a stand-in.
  const platform = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', { ...platform, value: 'linux' });
  t.after(() => Object.defineProperty(process, 'platform', platform));
  t.mock.method(fsp, 'open', async (target, ...rest) => {
    if (!isFolder(target)) return open(target, ...rest);
    return { sync: async () => void steps.push(`sync ${nameOf(target)}`), close: async () => {} };
  });
  t.mock.method(fsp, 'rmdir', target => {
    steps.push(`rmdir ${nameOf(target)}`);
    return rmdir(target);
  });
  await fence.raise(() => Promise.resolve());
  const before = removed => steps.slice(0, steps.indexOf(`rmdir ${removed}`));
  const backup = nameOf(fence.backup);
  assert.ok(before('delegations/roots').includes('sync .'), `the file that lost: ${steps}`);
  assert.ok(before('delegations/roots').includes(`sync ${backup}/roots`), `${steps}`);
  assert.ok(before('delegations').includes(`sync ${backup}`), `${steps}`);
});

test('a process that may change nothing more does not prepare a fence either', async () => {
  const dataDir = path.join(tempDir, 'guarded');
  fs.mkdirSync(dataDir);
  const refusal = new Error('simulated');
  const fence = new Fence(path.join(dataDir, 'history'), { id: 'one', dataDir, guard: () => Promise.reject(refusal), refusedMs: 0 }, false);
  await assert.rejects(
    fence.raise(() => Promise.resolve()),
    err => err === refusal,
  );
  assert.deepEqual(fs.readdirSync(dataDir), []);
});
