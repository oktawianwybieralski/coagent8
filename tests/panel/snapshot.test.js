/** The snapshot of the live panel, from databases written as servers write them (#243). */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const { promisify } = require('node:util');
const { setTimeout: delay } = require('node:timers/promises');

const { panelDataDirs } = require('../../src/panel/data-dirs.ts');
const { createPanelReader } = require('../../src/panel/reader.ts');
const { runPanel } = require('../../src/panel/terminal.ts');
const { DATABASE_FILE } = require('../../src/storage/database.ts');
const { BRAND } = require('../../src/brand.ts');
const { initialState, panelRows, render, renderPlain } = require('../../src/panel/view.ts');
const { stripTerminalSequences } = require('../../src/security/redaction.ts');
const { storeRecord } = require('../helpers/records.cjs');
const { deadPid } = require('../helpers/dead-pid.cjs');
const { HANG_LIMIT_MS, until } = require('../helpers/wait.cjs');
const {
  ago,
  inRoot,
  liveIdentity,
  openWriter,
  rootRecord,
  runningTask,
  sessionHandle,
  sessionRecord,
  taskRecord,
  writeActivity,
} = require('../helpers/panel-data.cjs');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent8-panel-'));
test.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }));

const MINUTE = 60_000;

/** An empty data directory and a workspace, with a writer and a reader that are closed after the test. */
async function setup(t, options = {}) {
  const dir = fs.mkdtempSync(path.join(root, 'case-'));
  const dataDir = path.join(dir, 'data');
  const workspace = path.join(dir, 'work');
  fs.mkdirSync(workspace);
  const writer = await openWriter(dataDir);
  const reader = createPanelReader({ dataDirs: [dataDir], ...options });
  t.after(() => {
    reader.close();
    writer.close();
  });
  return { dir, dataDir, workspace, writer, reader };
}

const all = entries => entries.flatMap(entry => [entry, ...all(entry.children)]);
const entriesOf = snapshot => all([...snapshot.roots.flatMap(r => r.tasks), ...snapshot.tasks, ...snapshot.turns]);

test('running and finished tasks form the tree of their root, with what their records say', async t => {
  const { dataDir, workspace, writer, reader } = await setup(t);
  writeActivity(dataDir);
  const parent = runningTask({ workspace, sessionHandle: sessionHandle(), startedAt: ago(5 * MINUTE), turnEffort: 'high' });
  const child = taskRecord({
    workspace,
    role: 'review',
    parentTask: parent.taskHandle,
    startedAt: ago(4 * MINUTE),
    finishedAt: ago(1 * MINUTE),
    usage: { source: 'provider', inputTokens: 100, outputTokens: 20 },
    cost: { usd: 0.0123, source: 'openrouter 2026-10-19' },
  });
  const record = rootRecord({ calls: 2 });
  parent.rootHandle = child.rootHandle = record.rootHandle;
  record.tasks = [inRoot(parent), inRoot(child, { depth: 2, parentTask: parent.taskHandle })];
  await writer.task(parent);
  await writer.task(child);
  await writer.root(record);
  await writer.history(parent.sessionHandle, workspace, [{ type: 'tool_started', toolId: 't1', name: 'shell' }]);

  const snapshot = await reader.snapshot();
  assert.equal(snapshot.version, 1);
  assert.deepEqual(snapshot.sources, [{ dataDir: snapshot.sources[0].dataDir, warnings: [] }]);
  const [shown] = snapshot.roots;
  assert.equal(shown.rootHandle, record.rootHandle);
  assert.equal(shown.running, true);
  assert.equal(shown.calls, 2);
  assert.equal(shown.maxCalls, 64);
  assert.equal(shown.limitMs, 240 * MINUTE);
  assert.equal(shown.graceMs, 60 * MINUTE);
  const [entry] = shown.tasks;
  assert.equal(entry.state, 'running');
  assert.equal(entry.model, parent.model);
  assert.equal(entry.effort, 'high');
  assert.equal(entry.progress, 'tool started: shell');
  assert.equal(entry.usage, null);
  assert.equal(entry.cost, null);
  assert.equal(entry.elapsedMs, Date.parse(snapshot.generatedAt) - Date.parse(parent.startedAt));
  const [below] = entry.children;
  assert.equal(below.state, 'completed');
  assert.equal(below.role, 'review');
  assert.equal(below.effort, null, 'a record without the field');
  assert.equal(below.elapsedMs, Date.parse(child.finishedAt) - Date.parse(child.startedAt));
  assert.equal(below.usage.inputTokens, 100);
  assert.deepEqual(below.cost, { usd: 0.0123, source: 'openrouter 2026-10-19' });
});

test('a finished task stays for 10 minutes, or for good with all; its running parent keeps a finished tree', async t => {
  const { dataDir, workspace, writer, reader } = await setup(t);
  writeActivity(dataDir);
  const old = taskRecord({ workspace, startedAt: ago(20 * MINUTE), finishedAt: ago(11 * MINUTE) });
  const recent = taskRecord({ workspace, startedAt: ago(20 * MINUTE), finishedAt: ago(9 * MINUTE) });
  const parent = taskRecord({ workspace, startedAt: ago(30 * MINUTE), finishedAt: ago(25 * MINUTE) });
  const child = runningTask({ workspace, parentTask: parent.taskHandle });
  const record = rootRecord();
  parent.rootHandle = child.rootHandle = record.rootHandle;
  record.tasks = [inRoot(parent), inRoot(child, { depth: 2, parentTask: parent.taskHandle })];
  for (const task of [old, recent, parent, child]) await writer.task(task);
  await writer.root(record);

  const snapshot = await reader.snapshot();
  assert.deepEqual(
    entriesOf(snapshot).map(entry => entry.id),
    [parent.taskHandle, child.taskHandle, recent.taskHandle],
  );

  const everything = createPanelReader({ dataDirs: [dataDir], all: true });
  t.after(() => everything.close());
  assert.equal(entriesOf(await everything.snapshot()).length, 4);
});

test('the workspace of the start directory limits the entries, and --root limits them to one root', async t => {
  const { dir, dataDir, workspace, writer } = await setup(t);
  writeActivity(dataDir);
  const other = path.join(dir, 'other');
  fs.mkdirSync(path.join(other, '.git'), { recursive: true });
  const nested = path.join(other, 'sub');
  fs.mkdirSync(nested);
  const here = runningTask({ workspace: other });
  const there = runningTask({ workspace });
  const record = rootRecord();
  there.rootHandle = record.rootHandle;
  record.tasks = [inRoot(there)];
  await writer.task(here);
  await writer.task(there);
  await writer.root(record);
  const read = async options => {
    const reader = createPanelReader({ dataDirs: [dataDir], ...options });
    try {
      return entriesOf(await reader.snapshot()).map(entry => entry.id);
    } finally {
      reader.close();
    }
  };

  assert.deepEqual(await read({ cwd: nested }), [here.taskHandle], 'the repository around the directory');
  assert.deepEqual(await read({ cwd: workspace }), [there.taskHandle], 'a recorded workspace without Git');
  assert.equal((await read({ cwd: dir })).length, 2, 'outside any workspace');
  assert.deepEqual(await read({ cwd: other, root: record.rootHandle }), [there.taskHandle]);
});

test('a named directory stands for the recorded workspace around it, and without a record for itself', async t => {
  const { dir, dataDir, workspace, writer } = await setup(t);
  writeActivity(dataDir);
  const task = await writer.task(runningTask({ workspace }));
  const below = path.join(workspace, 'below');
  const unrecorded = path.join(dir, 'unrecorded');
  for (const made of [below, unrecorded]) fs.mkdirSync(made);
  const read = async named => {
    const reader = createPanelReader({ dataDirs: [dataDir], workspaces: [named] });
    t.after(() => reader.close());
    const snapshot = await reader.snapshot();
    return { workspace: snapshot.workspace, ids: entriesOf(snapshot).map(entry => entry.id) };
  };

  assert.deepEqual((await read(below)).ids, [task.taskHandle]);
  const alone = await read(unrecorded);
  assert.notEqual(alone.workspace, null);
  assert.deepEqual(alone.ids, []);
});

test('a record of the home directory does not make it the workspace of everything below', async t => {
  const { dir, dataDir, workspace, writer } = await setup(t);
  writeActivity(dataDir);
  const home = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
  t.after(() => Object.assign(process.env, home));
  process.env.HOME = process.env.USERPROFILE = dir;
  await writer.task(runningTask({ workspace: dir }));
  await writer.task(runningTask({ workspace }));
  const below = path.join(dir, 'below');
  fs.mkdirSync(below);
  const reader = createPanelReader({ dataDirs: [dataDir], cwd: below });
  t.after(() => reader.close());
  const snapshot = await reader.snapshot();
  assert.equal(snapshot.workspace, null);
  assert.equal(entriesOf(snapshot).length, 2);
});

test('a task of a server that is gone is interrupted, also when another process has its PID', async t => {
  const { dataDir, workspace, writer, reader } = await setup(t, { all: true });
  writeActivity(dataDir);
  const dead = runningTask({ workspace, serverPid: deadPid(), startedAt: ago(30 * MINUTE) });
  // This process has the recorded PID, and the activity file of that PID is that of another server.
  const reused = runningTask({ workspace, serverIdentity: 'an-earlier-server', startedAt: ago(30 * MINUTE) });
  // A file that was left from before the start of the host.
  const old = runningTask({ workspace, serverIdentity: 'before-the-boot', startedAt: ago(30 * MINUTE) });
  const file = writeActivity(dataDir, process.pid, 'before-the-boot');
  const before = new Date(Date.now() - os.uptime() * 1000 - 3600_000);
  fs.utimesSync(file, before, before);
  const record = rootRecord();
  dead.rootHandle = record.rootHandle;
  const seenAt = ago(20 * MINUTE);
  record.tasks = [inRoot(dead, { seenAt })];
  await writer.root(record);
  for (const task of [dead, reused, old]) await writer.task(task);

  const snapshot = await reader.snapshot();
  assert.deepEqual(
    entriesOf(snapshot).map(entry => entry.state),
    ['interrupted', 'interrupted', 'interrupted'],
  );
  const [shown] = snapshot.roots;
  assert.equal(shown.running, false);
  const seenMs = Date.parse(seenAt) - Date.parse(dead.startedAt);
  assert.equal(shown.runningMs, seenMs, 'counted to the last time the task was seen');
  assert.equal(shown.tasks[0].elapsedMs, seenMs);
});

test('a root near its limits shows the running time and calls it has left', async t => {
  const { dataDir, workspace, writer, reader } = await setup(t);
  writeActivity(dataDir);
  const task = runningTask({ workspace, startedAt: ago(239 * MINUTE) });
  const record = rootRecord({ calls: 63 });
  task.rootHandle = record.rootHandle;
  record.tasks = [inRoot(task)];
  await writer.task(task);
  await writer.root(record);
  const [shown] = (await reader.snapshot()).roots;
  assert.ok(shown.runningMs >= 239 * MINUTE && shown.runningMs <= Date.now() - Date.parse(task.startedAt));
  assert.equal(shown.limitMs, 240 * MINUTE);
  assert.equal(shown.calls, 63);
});

test('a synchronous turn shows while its server works, with what this turn stored', async t => {
  const { dataDir, workspace, writer, reader } = await setup(t);
  writeActivity(dataDir);
  const turn = overrides => {
    const turnToken = randomUUID();
    return sessionRecord({
      workspace,
      sessionHandle: sessionHandle(),
      state: 'running',
      role: 'consult',
      activePid: process.pid,
      activePidIdentity: liveIdentity(),
      activeTurnAt: Date.now() - MINUTE,
      turnToken,
      // Of the earlier turn of the session.
      model: 'earlier-model',
      turnRun: { turnToken, model: 'gpt-6.1-sol', effort: 'low' },
      ...overrides,
    });
  };
  const current = await writer.session(turn());
  const stale = await writer.session(turn({ turnRun: { turnToken: randomUUID(), model: 'x' } }));
  await writer.session(turn({ activePid: deadPid() }));
  await writer.session(turn({ state: 'idle' }));
  // The session of a running task is that task, not a turn of its own.
  const taken = await writer.session(turn());
  await writer.task(runningTask({ workspace, sessionHandle: taken.sessionHandle }));
  await writer.history(current.sessionHandle, workspace, [{ type: 'status', message: 'Reading' }]);

  const { turns } = await reader.snapshot();
  assert.deepEqual(turns.map(entry => entry.id).sort(), [current.sessionHandle, stale.sessionHandle].sort());
  const shown = turns.find(entry => entry.id === current.sessionHandle);
  assert.equal(shown.model, 'gpt-6.1-sol');
  assert.equal(shown.effort, 'low');
  assert.equal(shown.progress, 'status: Reading');
  assert.ok(shown.elapsedMs >= MINUTE);
  assert.equal(turns.find(entry => entry.id === stale.sessionHandle).model, null);
});

test('stored texts are redacted and lose terminal sequences', async t => {
  const { dataDir, workspace, writer, reader } = await setup(t);
  writeActivity(dataDir);
  const secret = 'sk-abcdefghijklmnopqrstuvwxyz0123';
  await writer.task(
    runningTask({
      workspace,
      backend: 'codex\x1b]52;c;aGk=\x07',
      model: `\x1b[31mred\n${secret}\x1b[0m\x9b2J`,
    }),
  );
  const [entry] = (await reader.snapshot()).tasks;
  assert.equal(entry.backend, 'codex');
  assert.equal(entry.model, 'red sk-***[REDACTED]***');
  assert.doesNotMatch(JSON.stringify(entry), /\\u001b|\\u009b|abcdefghij/);
});

test('the reason of a failed tool call shows without its terminal sequences (#227)', async t => {
  const { dataDir, workspace, writer, reader } = await setup(t);
  writeActivity(dataDir);
  const task = await writer.task(runningTask({ workspace, sessionHandle: sessionHandle() }));
  // A color code inside a key, built from parts, at a place where the line of progress would cut the key.
  const key = ['sk', 'a1B2c3D4e5'.repeat(3)].join('-');
  const reason = `${'word '.repeat(36)}${key.slice(0, 12)}\x1b[31m${key.slice(12)}`;
  await writer.history(task.sessionHandle, workspace, [{ type: 'tool_finished', toolId: 't1', name: 'shell', success: false, reason }]);

  const [entry] = (await reader.snapshot()).tasks;
  assert.equal(entry.progress, `tool finished: shell (error: ${'word '.repeat(36)}sk-***[REDACTED]***)`);
});

test('an event of an older version with an unfinished terminal sequence does not take the later ones with it (#526)', async t => {
  const { dataDir, workspace, writer, reader } = await setup(t);
  writeActivity(dataDir);
  const task = await writer.task(runningTask({ workspace, sessionHandle: sessionHandle() }));
  await writer.history(task.sessionHandle, workspace, [
    { type: 'warning', message: 'stored before' },
    { type: 'assistant_message', messageId: 'm', text: 'the later answer\x1b]0;title' },
    { type: 'warning', message: 'the last one' },
  ]);
  // This version removes such a sequence before it stores a warning.
  const connection = new DatabaseSync(path.join(dataDir, DATABASE_FILE));
  const { changes } = connection
    .prepare("UPDATE history_events SET body = replace(body, 'stored before', ?)")
    .run('stored before\\u001b]0;title');
  connection.close();
  assert.ok(changes > 0);
  const [entry] = (await reader.snapshot()).tasks;
  const { lines } = await reader.history(entry);
  for (const line of ['> Warning: stored before', 'the later answer', '> Warning: the last one'])
    assert.ok(lines.includes(line), lines.join('\n'));
});

test('a credential split by a terminal sequence or control character is redacted, not joined again', async t => {
  const { dataDir, workspace, writer, reader } = await setup(t);
  writeActivity(dataDir);
  // Built from parts, so that no scanner takes it for a real one.
  const key = ['sk', 'a1B2c3D4e5'.repeat(3)].join('-');
  // A color code, a control character without ESC, and the one-character forms of both.
  const separators = ['\x1b[31m', '\x00', '\x7f', '\u009b0m', '\u0085', '\u009b\x00m'];
  const split = separator => `${key.slice(0, 12)}${separator}${key.slice(12)}`;
  const tasks = [];
  for (const separator of separators) {
    const text = split(separator);
    const task = await writer.task(runningTask({ workspace, sessionHandle: sessionHandle(), model: text.replaceAll('\0', '\x08') }));
    await writer.history(task.sessionHandle, workspace, [
      { type: 'assistant_message', messageId: 'm', text: `The key is ${text}` },
      // Long enough that the line of progress is cut inside the key.
      { type: 'status', message: `${'word '.repeat(36)}${text}` },
    ]);
    tasks.push(task);
  }

  const snapshot = await reader.snapshot();
  const lines = [...renderPlain(snapshot, 400), JSON.stringify(snapshot)];
  for (const entry of entriesOf(snapshot)) lines.push(...(await reader.history(entry)).lines);
  assert.equal(entriesOf(snapshot).length, tasks.length);
  // The progress is that of the latest event.
  for (const entry of entriesOf(snapshot)) assert.match(entry.progress, /^status: word /);
  // As a terminal or a later strip would put the parts together.
  const shown = stripTerminalSequences(lines.join('\n')).replace(/[\x80-\x9f]/g, '');
  for (const part of [key.slice(3, 12), key.slice(12, 21)]) assert.ok(!shown.includes(part), `shows ${part}`);
  assert.ok(shown.includes('sk-***[REDACTED]***'));
});

test('damaged records are left out and counted', async t => {
  const { dataDir, workspace, writer, reader } = await setup(t);
  writeActivity(dataDir);
  const good = await writer.task(runningTask({ workspace }));
  const connection = new DatabaseSync(path.join(dataDir, DATABASE_FILE));
  const insert = connection.prepare('INSERT INTO tasks (handle, record, updated_at) VALUES (?, ?, 1)');
  insert.run(`task_${'0'.repeat(32)}`, 'null');
  insert.run(`task_${'1'.repeat(32)}`, '{"state":1}');
  connection.prepare("INSERT INTO roots (handle, record, updated_at) VALUES (?, '[]', 1)").run(`root_${'2'.repeat(32)}`);
  connection.close();
  const snapshot = await reader.snapshot();
  assert.deepEqual(
    entriesOf(snapshot).map(entry => entry.id),
    [good.taskHandle],
  );
  assert.deepEqual(snapshot.sources[0].warnings, [{ kind: 'damaged', message: '3 stored record(s) cannot be read and are left out.' }]);
});

test('only known states, roles and counts of a record reach a view', async t => {
  const { dataDir, workspace, writer, reader } = await setup(t);
  writeActivity(dataDir);
  await writer.task(runningTask({ workspace, state: 'a\x1b[2J' }));
  await writer.task(runningTask({ workspace, role: 'b\x1b]0;x\x07', usage: { inputTokens: 1, 'c\x1b[2J': 2, outputTokens: 'many' } }));
  const snapshot = await reader.snapshot();
  assert.equal(snapshot.tasks.length, 1);
  assert.equal(snapshot.tasks[0].role, null);
  assert.deepEqual(snapshot.tasks[0].usage, { inputTokens: 1, source: 'provider' });
  assert.equal(snapshot.sources[0].warnings[0].kind, 'damaged');
});

/** Every file below a directory with its content and time of change, without the index SQLite keeps for readers. */
function filesOf(dir) {
  return fs
    .readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter(entry => !entry.name.endsWith('-shm'))
    .map(entry => {
      const file = path.join(entry.parentPath, entry.name);
      return entry.isFile() ? [file, fs.readFileSync(file).toString('base64'), fs.statSync(file).mtimeMs] : [file];
    })
    .sort(([a], [b]) => a.localeCompare(b));
}

/** Lines as macOS `mount` prints them for local volumes. */
const MAC_MOUNTS = `/dev/disk3s1s1 on / (apfs, sealed, local, read-only, journaled)
devfs on /dev (devfs, local, nobrowse)
/dev/disk3s5 on /System/Volumes/Data (apfs, local, journaled, nobrowse)
map auto_home on /System/Volumes/Data/home (autofs, automounted, nobrowse)
`;

/**
 * Replaces the functions that start programs, so that only the list of mounts of macOS can be had, and
 * the platform for the time of a snapshot.
 * @param mount - Answers in place of the program.
 */
function replaceSystem(t, platform, mount) {
  const childProcess = require('node:child_process');
  const started = [];
  const original = {};
  for (const name of ['spawn', 'spawnSync', 'exec', 'execSync', 'execFile', 'execFileSync', 'fork']) {
    original[name] = childProcess[name];
    childProcess[name] = (...args) => {
      started.push([name, args[0]]);
      throw new Error('A snapshot starts no process.');
    };
  }
  const system = Object.getOwnPropertyDescriptor(process, 'platform');
  mount ??= async (...args) =>
    system.value === 'darwin' ? original.execFile[promisify.custom](...args) : { stdout: MAC_MOUNTS, stderr: '' };
  // The promise form of `execFile` resolves to both outputs, which a plain replacement would not.
  childProcess.execFile[promisify.custom] = async (...args) => {
    started.push(['execFile', args[0]]);
    if (args[0] !== '/sbin/mount') throw new Error('A snapshot starts no process.');
    return mount(...args);
  };
  t.after(() => Object.assign(childProcess, original));
  // Only for the refresh, which is what opens databases: paths that fixtures stored keep the rules of this system.
  const snapshotOn = async reader => {
    Object.defineProperty(process, 'platform', { ...system, value: platform });
    try {
      return await reader.snapshot();
    } finally {
      Object.defineProperty(process, 'platform', system);
    }
  };
  return { started, original, snapshotOn };
}

// The check of a database's place reads the platform when it runs, so the way of macOS is also run elsewhere.
for (const platform of new Set([process.platform, 'darwin'])) {
  test(`on ${platform} a snapshot and a history change no file and start ${platform === 'darwin' ? 'only one mount for each data directory, when it is first read' : 'no process'}`, async t => {
    const { dir, dataDir, workspace, writer } = await setup(t);
    const second = path.join(dir, 'second');
    const other = await openWriter(second);
    t.after(() => other.close());
    writeActivity(dataDir);
    writeActivity(second);
    const task = await writer.task(runningTask({ workspace, sessionHandle: sessionHandle() }));
    // Another process, so that telling whether it lives could take a program.
    await writer.task(runningTask({ workspace, serverPid: process.ppid }));
    await writer.history(task.sessionHandle, workspace, [{ type: 'assistant_message', messageId: 'm', text: 'Reading' }]);
    await other.task(runningTask({ workspace }));

    const childProcess = require('node:child_process');
    const { started, original, snapshotOn } = replaceSystem(t, platform);

    /** One refresh and one history, which leave every file as it is. */
    const look = async reader => {
      const files = filesOf(dir);
      const snapshot = await snapshotOn(reader);
      const entry = entriesOf(snapshot).find(candidate => candidate.id === task.taskHandle);
      assert.ok((await reader.history(entry)).lines.some(line => line.includes('Reading')));
      assert.ok(snapshot.sources.every(source => !source.warnings.length));
      assert.deepEqual(filesOf(dir), files);
    };
    /** What was started since this was last asked. */
    const since = () => started.splice(0);
    const mounts = count => (platform === 'darwin' ? Array(count).fill(['execFile', '/sbin/mount']) : []);
    const open = (dataDirs = [dataDir, second]) => {
      const reader = createPanelReader({ dataDirs, cwd: workspace });
      t.after(() => reader.close());
      return reader;
    };

    const dirs = [dataDir];
    const served = open(() => dirs);
    await look(served);
    assert.deepEqual(since(), mounts(1));
    dirs.push(second);
    await look(served);
    assert.deepEqual(since(), mounts(1));
    await look(served);
    assert.deepEqual(since(), []);
    served.close();
    writer.close();
    other.close();
    assert.equal(fs.existsSync(path.join(dataDir, `${DATABASE_FILE}-wal`)), false);

    const alone = open();
    await look(alone);
    assert.deepEqual(since(), mounts(2));
    await look(alone);
    assert.deepEqual(since(), []);

    // A server that comes back makes each database be opened anew, and its place is known already.
    for (const directory of [dataDir, second]) {
      // A server may start programs; only what the reader starts is counted.
      const watched = { ...childProcess };
      Object.assign(childProcess, original);
      const server = await openWriter(directory);
      Object.assign(childProcess, watched);
      t.after(() => server.close());
    }
    await look(alone);
    assert.deepEqual(since(), []);
  });
}

test('on darwin a database that stays busy starts one mount, not one for each refresh', async t => {
  const { dataDir, workspace, writer } = await setup(t);
  await writer.task(runningTask({ workspace }));
  writer.close();
  const holder = new DatabaseSync(path.join(dataDir, DATABASE_FILE));
  t.after(() => holder.isOpen && holder.close());
  holder.exec('PRAGMA locking_mode = EXCLUSIVE; BEGIN IMMEDIATE; COMMIT');
  // Without a log the reader would open the file as immutable, which no lock holds up.
  assert.ok(fs.existsSync(path.join(dataDir, `${DATABASE_FILE}-wal`)));
  const { started, snapshotOn } = replaceSystem(t, 'darwin');
  const reader = createPanelReader({ dataDirs: [dataDir], cwd: workspace });
  t.after(() => reader.close());

  for (let refresh = 0; refresh < 3; refresh++) {
    const snapshot = await snapshotOn(reader);
    assert.deepEqual(entriesOf(snapshot), []);
    assert.deepEqual(snapshot.sources[0].warnings, []);
  }
  assert.deepEqual(started, [['execFile', '/sbin/mount']]);

  holder.close();
  assert.equal(entriesOf(await snapshotOn(reader)).length, 1);
  assert.equal(started.length, 1);
});

test('on darwin a list of mounts that outlasts the wait is asked for again', async t => {
  const { dataDir, workspace, writer } = await setup(t);
  await writer.task(runningTask({ workspace }));
  let isSlow = true;
  const { started, snapshotOn } = replaceSystem(t, 'darwin', async () => {
    if (!isSlow) return { stdout: MAC_MOUNTS, stderr: '' };
    isSlow = false;
    // Longer than the reader waits to open a database.
    await delay(600);
    throw new Error('mount was stopped at its time limit');
  });
  const reader = createPanelReader({ dataDirs: [dataDir], cwd: workspace });
  t.after(() => reader.close());

  assert.deepEqual(entriesOf(await snapshotOn(reader)), []);
  assert.equal(entriesOf(await snapshotOn(reader)).length, 1);
  assert.equal(started.length, 2);
});

test('a missing, older, newer or damaged database gives a warning and no entries', async t => {
  const kinds = async (dataDir, prepare) => {
    prepare?.();
    const reader = createPanelReader({ dataDirs: [dataDir] });
    try {
      const snapshot = await reader.snapshot();
      assert.deepEqual(entriesOf(snapshot), []);
      return snapshot.sources[0].warnings.map(warning => warning.kind);
    } finally {
      reader.close();
    }
  };
  const missing = path.join(fs.mkdtempSync(path.join(root, 'none-')), 'data');
  assert.deepEqual(await kinds(missing), ['missing']);
  assert.equal(fs.existsSync(missing), false, 'the directory is not created');

  for (const [version, kind] of [
    [999, 'older'],
    [2000, 'newer'],
  ]) {
    const { dataDir, writer } = await setup(t);
    writer.close();
    const connection = new DatabaseSync(path.join(dataDir, DATABASE_FILE));
    connection.exec(`PRAGMA user_version = ${version}`);
    connection.close();
    assert.deepEqual(await kinds(dataDir), [kind]);
  }

  const damaged = fs.mkdtempSync(path.join(root, 'damaged-'));
  fs.writeFileSync(path.join(damaged, DATABASE_FILE), 'not a database'.repeat(100));
  assert.deepEqual(await kinds(damaged), ['damaged']);
});

test('a database is read again only after it changed, and a server that stops is told without a change', async t => {
  const { dataDir, workspace, writer, reader } = await setup(t);
  const activity = writeActivity(dataDir);
  const task = await writer.task(runningTask({ workspace }));
  assert.equal((await reader.snapshot()).tasks[0].state, 'running');

  const { StatementSync } = require('node:sqlite');
  const { all: readAll } = StatementSync.prototype;
  let lists = 0;
  StatementSync.prototype.all = function (...values) {
    if (/FROM tasks/.test(this.sourceSQL)) lists++;
    return readAll.apply(this, values);
  };
  t.after(() => (StatementSync.prototype.all = readAll));
  await reader.snapshot();
  assert.equal(lists, 0);
  fs.rmSync(activity);
  assert.equal((await reader.snapshot()).tasks[0].state, 'interrupted');
  await writer.task({ ...task, state: 'completed', finishedAt: new Date().toISOString() });
  assert.equal((await reader.snapshot()).tasks[0].state, 'completed');
  assert.equal(lists, 1);
});

test('a database that no process has open is read again after a server wrote and left', async t => {
  const { dataDir, workspace, writer, reader } = await setup(t);
  writeActivity(dataDir);
  await writer.task(runningTask({ workspace }));
  writer.close();
  assert.equal(fs.existsSync(path.join(dataDir, `${DATABASE_FILE}-wal`)), false);
  assert.equal((await reader.snapshot()).tasks.length, 1);
  const next = await openWriter(dataDir);
  await next.task(runningTask({ workspace }));
  assert.equal((await reader.snapshot()).tasks.length, 2, 'while the server has it open');
  next.close();
  assert.equal((await reader.snapshot()).tasks.length, 2);
});

test('the history of an entry comes from the data directory it is in, and pages toward older events', async t => {
  const { dataDir, workspace, writer, reader } = await setup(t);
  writeActivity(dataDir);
  const task = await writer.task(runningTask({ workspace, sessionHandle: sessionHandle() }));
  const events = Array.from({ length: 70 }, (_, i) => ({ type: 'assistant_message', messageId: `m${i}`, text: `line ${i}\x1b[2J` }));
  await writer.history(task.sessionHandle, workspace, events);
  const [entry] = (await reader.snapshot()).tasks;
  const latest = await reader.history(entry);
  assert.ok(latest.lines.includes('line 69'));
  assert.ok(!latest.lines.includes('line 0'));
  const older = await reader.history(entry, latest.olderCursor);
  assert.ok(older.lines.includes('line 0'));
  assert.equal(older.olderCursor, null);
  assert.deepEqual((await reader.history({ ...entry, id: 'task_unknown' })).lines, ['No history of this entry can be read.']);
});

test('the data directories: the named one, else that of coagent8_DIR, else the default ones', t => {
  const home = fs.mkdtempSync(path.join(root, 'home-'));
  const env = { APPDATA: path.join(home, 'appdata'), XDG_CONFIG_HOME: path.join(home, 'config') };
  const userData =
    process.platform === 'win32'
      ? env.APPDATA
      : process.platform === 'darwin'
        ? path.join(home, 'Library', 'Application Support')
        : env.XDG_CONFIG_HOME;
  const extension = path.join(userData, 'Code', 'User', 'globalStorage', BRAND.EXTENSION_STORAGE_NAME);
  const own = path.join(home, '.coagent8');
  // That of external clients is read also before it exists; one of an editor only with a database.
  assert.deepEqual(panelDataDirs(undefined, home, env), [own]);
  fs.mkdirSync(extension, { recursive: true });
  assert.deepEqual(panelDataDirs(undefined, home, env), [own]);
  fs.writeFileSync(path.join(extension, DATABASE_FILE), '');
  assert.deepEqual(panelDataDirs(undefined, home, env), [own, extension]);
  const set = path.join(home, 'set');
  assert.deepEqual(panelDataDirs(undefined, home, { ...env, coagent8_DIR: set }), [set]);
  assert.deepEqual(panelDataDirs(extension, home, { ...env, coagent8_DIR: set }), [extension]);
});

test('an activity folder that cannot be read is told, and the tasks are not called dead', async t => {
  const { dataDir, workspace, writer, reader } = await setup(t);
  fs.writeFileSync(path.join(dataDir, 'activity'), 'not a folder');
  await writer.task(runningTask({ workspace }));
  const snapshot = await reader.snapshot();
  assert.equal(snapshot.tasks[0].state, 'running');
  assert.equal(snapshot.sources[0].warnings[0].kind, 'unavailable');
});

test('records that name each other as parents are still listed', async t => {
  const { dataDir, workspace, writer, reader } = await setup(t);
  writeActivity(dataDir);
  const first = runningTask({ workspace });
  const second = runningTask({ workspace, parentTask: first.taskHandle });
  first.parentTask = second.taskHandle;
  await writer.task(first);
  await writer.task(second);
  assert.equal(entriesOf(await reader.snapshot()).length, 2);
});

/** A session whose turn this process runs, with what that turn stored. */
function runningSession(overrides = {}, run = {}) {
  const turnToken = randomUUID();
  return sessionRecord({
    sessionHandle: sessionHandle(),
    state: 'running',
    activePid: process.pid,
    activePidIdentity: liveIdentity(),
    activeTurnAt: Date.now() - MINUTE,
    turnToken,
    turnRun: { turnToken, ...run },
    ...overrides,
  });
}

/** What an entry says of the turn that runs, and whose entry it is. */
const presentOf = entry => [entry.backend, entry.model, entry.effort, entry.progress];

test('a task in a later turn of another session shows that turn, under its own id, role, session and history', async t => {
  const { dataDir, workspace, writer, reader } = await setup(t);
  writeActivity(dataDir);
  const first = sessionRecord({ workspace, sessionHandle: sessionHandle() });
  const task = runningTask({ workspace, sessionHandle: first.sessionHandle, model: 'first-model', turnEffort: 'high' });
  const review = runningSession({ workspace, backend: 'claude', role: 'review' }, { model: 'review-model', effort: 'low' });
  // Two further sessions that run: the one whose turn started last is the present one.
  const earlier = runningSession({ workspace, role: 'review', activeTurnAt: Date.now() - 2 * MINUTE }, { model: 'earlier-model' });
  const record = rootRecord();
  task.rootHandle = record.rootHandle;
  record.tasks = [inRoot(task, { sessionHandles: [review.sessionHandle, earlier.sessionHandle] })];
  for (const session of [first, review, earlier]) await writer.session(session);
  await writer.task(task);
  await writer.root(record);
  await writer.history(task.sessionHandle, workspace, [{ type: 'assistant_message', messageId: 'w', text: 'the work' }]);
  await writer.history(review.sessionHandle, workspace, [{ type: 'status', message: 'Reviewing' }]);

  const snapshot = await reader.snapshot();
  const [entry] = snapshot.roots[0].tasks;
  assert.deepEqual(presentOf(entry), ['claude', 'review-model', 'low', 'status: Reviewing']);
  assert.deepEqual([entry.id, entry.role, entry.sessionHandle], [task.taskHandle, 'delegate', task.sessionHandle]);
  assert.deepEqual(snapshot.turns, []);
  assert.ok((await reader.history(entry)).lines.includes('the work'));

  // The review turns ended: the task shows what its record says again.
  for (const session of [review, earlier]) {
    await writer.session({ ...session, state: 'idle', activePid: null, activeTurnAt: null, turnToken: null });
  }
  const [after] = (await reader.snapshot()).roots[0].tasks;
  assert.deepEqual(presentOf(after), ['codex', 'first-model', 'high', 'assistant message (8 bytes)']);
});

test('a task without a root record shows the newer turn of its own session, but none of another server', async t => {
  const { dataDir, workspace, writer, reader } = await setup(t);
  writeActivity(dataDir);
  const continued = runningSession({ workspace }, { model: 'later-model', effort: 'low' });
  const foreign = runningSession({ workspace, activePid: process.ppid }, { model: 'foreign-model' });
  const own = runningTask({ workspace, sessionHandle: continued.sessionHandle, model: 'first-model', turnEffort: 'high' });
  const other = runningTask({ workspace, sessionHandle: foreign.sessionHandle, model: 'first-model', turnEffort: 'high' });
  await writer.session(continued);
  await writer.session(foreign);
  await writer.task(own);
  await writer.task(other);

  const { tasks } = await reader.snapshot();
  const byId = new Map(tasks.map(entry => [entry.id, entry]));
  assert.deepEqual(presentOf(byId.get(own.taskHandle)), ['codex', 'later-model', 'low', null]);
  assert.deepEqual(presentOf(byId.get(other.taskHandle)), ['codex', 'first-model', 'high', null]);
});

/** What a stored field can be found to hold instead of what its writer puts there. */
const WRONG_VALUES = [null, 7, 1e300, 'x', 'a\0b', ['x'], { toString: 1, valueOf: 1 }];

/** The paths of every field of a record, the nested ones included. */
function fieldsOf(value, prefix = []) {
  if (!value || typeof value !== 'object') return [];
  return Object.entries(value).flatMap(([key, inner]) => [[...prefix, key], ...fieldsOf(inner, [...prefix, key])]);
}

function withValue(record, field, value) {
  const changed = structuredClone(record);
  const parent = field.slice(0, -1).reduce((at, key) => at[key], changed);
  parent[field.at(-1)] = value;
  return changed;
}

test('a wrong value in any field of a task, root or session never ends the panel or hides the records beside it', async t => {
  const { dataDir, workspace, writer } = await setup(t);
  writeActivity(dataDir);
  const previous = process.env.coagent8_DIR;
  t.after(() => (process.env.coagent8_DIR = previous));
  process.env.coagent8_DIR = dataDir;

  const healthy = await writer.task(runningTask({ workspace, sessionHandle: sessionHandle() }));
  const healthyRoot = rootRecord();
  const inHealthy = runningTask({ workspace, sessionHandle: sessionHandle(), rootHandle: healthyRoot.rootHandle });
  healthyRoot.tasks = [inRoot(inHealthy)];
  await writer.task(inHealthy);
  await writer.root(healthyRoot);
  const healthyTurn = await writer.session(runningSession({ workspace }, { model: 'turn-model' }));

  const second = runningSession({ workspace }, { model: 'm', effort: 'low' });
  const root = rootRecord({
    refundedMs: 1,
    clockOffsetMs: 1,
    hostClock: { bootId: 'b', monotonicMs: 1, timelineMs: 1, recordDigest: 'd' },
  });
  const task = runningTask({
    workspace,
    sessionHandle: sessionHandle(),
    rootHandle: root.rootHandle,
    parentTask: healthy.taskHandle,
    role: 'delegate',
    turnEffort: 'high',
    reasoningEffort: 'high',
    finishedAt: ago(MINUTE),
    usage: { source: 'provider', inputTokens: 1, outputTokens: 1, incomplete: true },
    cost: { usd: 1, source: 'list' },
  });
  root.tasks = [inRoot(task, { sessionHandles: [second.sessionHandle], seenAt: ago(MINUTE), endedAt: ago(MINUTE) })];
  const records = [
    ['task', task.taskHandle, task],
    ['root', root.rootHandle, root],
    ['session', second.sessionHandle, second],
  ];
  for (const [, handle, record] of records) storeRecord(handle, record);

  const expected = [healthy.taskHandle, inHealthy.taskHandle, healthyTurn.sessionHandle];
  const failures = [];
  for (const [kind, handle, record] of records) {
    // The root task of the first is open, so that its sessions and times are read.
    const valid = kind === 'root' ? withValue(record, ['tasks', '0', 'endedAt'], undefined) : record;
    for (const field of fieldsOf(valid)) {
      for (const value of WRONG_VALUES) {
        storeRecord(handle, withValue(valid, field, value));
        const reader = createPanelReader({ dataDirs: [dataDir], cwd: workspace, all: true });
        try {
          const snapshot = await reader.snapshot();
          const shown = new Set(entriesOf(snapshot).map(entry => entry.id));
          assert.deepEqual(
            expected.filter(id => !shown.has(id)),
            [],
          );
          render(snapshot, { columns: 120, rows: 40 }, initialState());
          renderPlain(snapshot, 80);
          panelRows(snapshot, 'x');
          JSON.parse(JSON.stringify(snapshot));
        } catch (err) {
          failures.push(`${kind}.${field.join('.')} = ${JSON.stringify(value)}: ${err.message.split('\n')[0]}`);
        } finally {
          reader.close();
        }
      }
      storeRecord(handle, record);
    }
  }
  assert.deepEqual(failures, []);
});

test('a recorded workspace that cannot be resolved does not stop the panel', async t => {
  const { dir, dataDir, workspace, writer } = await setup(t);
  writeActivity(dataDir);
  const locked = path.join(dir, 'locked');
  await writer.task(runningTask({ workspace: locked }));
  await writer.task(runningTask({ workspace }));
  const { native } = fs.realpathSync;
  t.after(() => (fs.realpathSync.native = native));
  fs.realpathSync.native = (target, ...rest) => {
    if (String(target).includes('locked')) throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
    return native(target, ...rest);
  };
  const reader = createPanelReader({ dataDirs: [dataDir], cwd: workspace });
  t.after(() => reader.close());
  assert.equal((await reader.snapshot()).tasks.length, 1);
});

test('a root counts all its running tasks, also those of other workspaces, and a shown directory is found again', async t => {
  const { dir, dataDir, workspace, writer } = await setup(t);
  writeActivity(dataDir);
  const elsewhere = path.join(dir, 'elsewhere');
  fs.mkdirSync(path.join(workspace, '.git'));
  fs.mkdirSync(elsewhere);
  const record = rootRecord();
  const tasks = [
    runningTask({ workspace }),
    runningTask({ workspace: elsewhere }),
    taskRecord({ workspace }),
    runningTask({ workspace, serverPid: deadPid() }),
  ].map(task => ({ ...task, rootHandle: record.rootHandle }));
  record.tasks = tasks.map(task => inRoot(task));
  for (const task of tasks) await writer.task(task);
  await writer.root(record);
  const reader = createPanelReader({ dataDirs: [dataDir], cwd: workspace });
  t.after(() => reader.close());
  const [shown] = (await reader.snapshot()).roots;
  assert.equal(shown.runningTasks, 2);
  assert.ok(!entriesOf({ roots: [shown], tasks: [], turns: [] }).some(entry => entry.id === tasks[1].taskHandle));
  assert.equal(reader.dataDirOf(shown.dataDir), dataDir);
  assert.equal(reader.dataDirOf('elsewhere'), undefined);
});

/** The panel on fake terminal streams over this reader; so many rows that a frame holds a whole history. */
function openPanel(t, reader) {
  const input = new PassThrough();
  input.setRawMode = () => {};
  const output = new EventEmitter();
  let frame = '';
  Object.assign(output, { columns: 200, rows: 5000, write: text => (frame = text) });
  const run = runPanel({
    input,
    output,
    errors: { write: () => {} },
    reader,
    cancel: async () => assert.fail('nothing was confirmed'),
    host: new EventEmitter(),
    interval: 60_000,
  });
  t.after(async () => {
    input.end();
    await run;
  });
  const screen = () => stripTerminalSequences(frame).split(/\r?\n/);
  const shows = pattern =>
    until(
      () => screen().some(line => pattern.test(line)),
      HANG_LIMIT_MS,
      () => `${pattern} on ${screen().join('\n')}`,
    );
  return { input, screen, shows };
}

/** A running task with the appender of its one turn. */
async function runningTurn(t) {
  const context = await setup(t);
  writeActivity(context.dataDir);
  const task = await context.writer.task(runningTask({ workspace: context.workspace, sessionHandle: sessionHandle() }));
  const turn = { handle: task.sessionHandle, workspace: context.workspace, provider: 'codex', turnId: randomUUID() };
  return { ...context, task, append: context.writer.store.history.appender(turn) };
}

const message = (messageId, text) => ({ type: 'assistant_message', messageId, text });
const delta = (messageId, text) => ({ type: 'assistant_delta', messageId, text });
const PAGE_UP = '\x1b[5~';

test('the history of a running agent is read back to its start while the agent goes on', async t => {
  const { reader, append } = await runningTurn(t);
  await append(Array.from({ length: 120 }, (_, i) => message(`m${i}`, `line ${i};`)));
  const panel = openPanel(t, reader);
  await panel.shows(/turns|running/);
  panel.input.write('\r');
  await panel.shows(/line 119;/);

  for (let page = 0; page < 2; page++) {
    // The turn goes on: the text of its first message grows, and new events follow.
    await append([delta('m0', ` more ${page}.`), message(`later${page}`, `stored later ${page}`)]);
    panel.input.write(PAGE_UP);
    await panel.shows(page ? /line 0;/ : /line 20;|HISTORY_CHANGED/);
    assert.ok(!panel.screen().some(line => line.includes('HISTORY_CHANGED')), panel.screen().join('\n'));
  }

  const shown = panel.screen();
  const numbers = shown.flatMap(line => (/^line (\d+);/.test(line) ? [Number(line.match(/\d+/)[0])] : []));
  assert.deepEqual(
    numbers,
    Array.from({ length: 120 }, (_, i) => i),
  );
  assert.equal(shown.filter(line => line.startsWith('## Session History')).length, 1);
  assert.equal(shown.filter(line => line.startsWith('### Turn')).length, 1);
  assert.ok(!shown.some(line => line.includes('older events')));
});

/** Numbered lines that are too long for one page of a history. */
const longText = (word, count = 3000) => Array.from({ length: count }, (_, i) => `${word} ${i}; ${'x'.repeat(90)}`).join('\n');
const numbered = (lines, word) => lines.flatMap(line => (line.startsWith(`${word} `) ? [parseInt(line.slice(word.length + 1), 10)] : []));
const upTo = count => Array.from({ length: count }, (_, i) => i);

for (const [name, change, word, count] of [
  ['grows', delta('long', `\n${longText('grown', 2)}`), 'part', 3000],
  // Longer at its start, so that the bytes held so far are at other offsets.
  ['is replaced', message('long', `A new beginning.\n${longText('part')}`), 'part', 3000],
]) {
  test(`a message split between two pages that ${name} is neither doubled, cut nor shifted`, async t => {
    const { reader, task, append } = await runningTurn(t);
    await append([message('first', 'the first line'), message('long', longText('part')), message('last', 'the last line')]);
    const [entry] = (await reader.snapshot()).tasks;
    assert.equal(entry.sessionHandle, task.sessionHandle);

    let history = await reader.history(entry);
    assert.ok(!history.lines.some(line => line.startsWith('part 0;')), 'the message is split');
    await append([change]);
    for (let pages = 0; history.olderCursor; pages++) {
      assert.ok(pages < 20, 'the start is reached');
      history = await reader.history(entry, history.olderCursor);
    }

    assert.deepEqual(numbered(history.lines, word), upTo(count));
    for (const text of ['the first line', 'the last line']) assert.equal(history.lines.filter(line => line === text).length, 1);
    assert.equal(history.lines.filter(line => line.startsWith('## ')).length, 1);
    assert.ok(!history.lines.some(line => line.includes('continued')));
  });
}

for (const [name, after] of [
  ['removed', async () => {}],
  [
    'replaced by a new one',
    // As the next turn of the session would, with a turn of its own.
    ({ writer, task, workspace }) =>
      writer.history(
        task.sessionHandle,
        workspace,
        Array.from({ length: 80 }, (_, i) => message(`n${i}`, `new ${i};`)),
      ),
  ],
]) {
  test(`a history that was ${name} while it was read is told in words, and the panel goes on`, async t => {
    const context = await runningTurn(t);
    const { reader, writer, task, workspace, append } = context;
    await append(Array.from({ length: 70 }, (_, i) => message(`m${i}`, `line ${i};`)));
    const panel = openPanel(t, reader);
    await panel.shows(/turns|running/);
    panel.input.write('\r');
    await panel.shows(/line 69;/);

    await writer.store.history.remove(task.sessionHandle, workspace);
    await after(context);
    panel.input.write(PAGE_UP);
    await panel.shows(/removed or replaced meanwhile/);

    assert.deepEqual(numbered(panel.screen(), 'line'), upTo(70).slice(20), 'what was read stays');
    assert.deepEqual(numbered(panel.screen(), 'new'), []);
    assert.ok(!panel.screen().some(line => line.includes('scroll up')));
    panel.input.write('\x7f');
    await panel.shows(/Enter history/);
  });
}
