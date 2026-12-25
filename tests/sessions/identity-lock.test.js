const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { createInterface } = require('node:readline');

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent8-identity-lock-'));
process.env.coagent8_DIR = tempDir;
delete process.env.coagent8_HISTORY;

const { withFileLock } = require('../../src/storage/lock.ts');
const { createRoot, readRoot, reserveRootTask } = require('../../src/sessions/roots.ts');
const { createSession, getSessionFilePath } = require('../../src/sessions/session.ts');
const { createTaskHandle } = require('../../src/sessions/tasks.ts');
const { WRITER_RECORD_FILE } = require('../../src/sessions/writer.ts');
const { deadPid } = require('../helpers/dead-pid.cjs');

test.after(() => fs.rmSync(tempDir, { recursive: true, force: true }));

const repoRoot = path.resolve(__dirname, '../..');
const source = name => JSON.stringify(path.join(repoRoot, 'src', name));

// Blocks the child's first read of its own identity until `gate` exists: a slow read of any length.
// Linux reads /proc, the other systems start a process.
const holdIdentityRead = gate => `
  const fs = require('node:fs');
  const childProcess = require('node:child_process');
  let held = false;
  const hold = () => {
    if (held) return;
    held = true;
    fs.writeSync(1, 'reading\\n');
    const cell = new Int32Array(new SharedArrayBuffer(4));
    const until = Date.now() + 60000;
    while (!fs.existsSync(${JSON.stringify(gate)}) && Date.now() < until) Atomics.wait(cell, 0, 0, 20);
  };
  if (process.platform === 'linux') {
    const read = fs.readFileSync;
    fs.readFileSync = (file, ...rest) => {
      if (file === '/proc/' + process.pid + '/stat') hold();
      return read(file, ...rest);
    };
  } else {
    const run = childProcess.spawnSync;
    childProcess.spawnSync = (command, args, options) => {
      if (args?.some(arg => arg.includes(String(process.pid)))) hold();
      return run(command, args, options);
    };
  }
  require('tsx/cjs');
`;

/** Runs `operation` in a child and takes `resource` here while the child reads its identity. */
async function assertLockFreeWhileReading(resource, operation) {
  const gate = path.join(tempDir, `gate-${path.basename(resource)}-${Date.now()}`);
  const script = `${holdIdentityRead(gate)}
    Promise.resolve()
      .then(async () => { ${operation} })
      .then(() => console.log('done'), err => console.log('failed: ' + err.message));`;
  const child = spawn(process.execPath, ['-e', script], { cwd: repoRoot, stdio: ['ignore', 'pipe', 'inherit'], windowsHide: true });
  let output = '';
  const exited = new Promise(resolve => child.once('close', resolve));
  const reading = new Promise(resolve => {
    child.stdout.on('data', chunk => {
      output += chunk;
      if (output.includes('reading\n')) resolve();
    });
  });
  try {
    await Promise.race([reading, exited]);
    assert.match(output, /^reading\n/, 'the operation reads the identity of its process');
    await withFileLock(resource, async () => {});
  } finally {
    fs.writeFileSync(gate, '');
    await exited;
  }
  assert.equal(output, 'reading\ndone\n');
}

test('a slow identity read does not keep the root lock', async () => {
  const { rootHandle } = await createRoot();
  await assertLockFreeWhileReading(
    path.join(tempDir, 'delegations', 'roots', `${rootHandle}.json`),
    `await require(${source('sessions/roots.ts')}).reserveRootTask('${rootHandle}', { taskHandle: '${createTaskHandle('root')}' });`,
  );
});

// Makes each identity read of the child take `ms`, and notes the reads made while the child itself holds
// the lease. Where the system is asked through a program, the program is replaced: its real duration
// must not decide the result.
const slowIdentityReads = (lease, ms) => `
  const fs = require('node:fs');
  const childProcess = require('node:child_process');
  const reads = { all: 0, locked: 0 };
  const read = fs.readFileSync;
  const slow = () => {
    reads.all++;
    try {
      if (JSON.parse(read(${JSON.stringify(lease)}, 'utf8')).pid === process.pid) reads.locked++;
    } catch {
      // No lease, or one that another process is just replacing: not held by this process.
    }
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ${ms});
  };
  if (process.platform === 'linux') {
    fs.readFileSync = (file, ...rest) => {
      if (/^\\/proc\\/\\d+\\/stat$/.test(file)) slow();
      return read(file, ...rest);
    };
  } else {
    const run = childProcess.spawnSync;
    childProcess.spawnSync = (command, args, options) => {
      const pid = /powershell\\.exe$|\\/ps$/i.test(command) && /(?:-Id |^)(\\d+)/.exec(args.at(-1))?.[1];
      if (!pid) return run(command, args, options);
      slow();
      return { status: 0, stdout: 'started-' + pid };
    };
  }
  require('tsx/cjs');
`;

test('servers that stay alive reserve on one root without reading an identity under its lock', async () => {
  const servers = 6;
  const root = await createRoot({ maxCalls: servers - 1, maxConcurrent: 64 });
  const lease = path.join(tempDir, 'delegations', 'roots', `${root.rootHandle}.json.lease`);
  // On the code before the fix the last server waits for 1 + 2 + 3 + 4 reads of the others, longer than the 5 s of the lock.
  const script = `${slowIdentityReads(lease, 700)}
    const { reserveRootTask } = require(${source('sessions/roots.ts')});
    process.stdin.once('data', () =>
      reserveRootTask('${root.rootHandle}', { taskHandle: 'task_' + String(process.pid).padStart(32, '0') })
        .then(() => 'reserved', err => err.code ?? err.message)
        .then(answer => console.log(JSON.stringify({ answer, ...reads }))));
    process.stdin.once('end', () => process.exit(0));
    console.log('ready');`;
  const children = Array.from({ length: servers }, () => {
    const child = spawn(process.execPath, ['-e', script], { cwd: repoRoot, stdio: ['pipe', 'pipe', 'inherit'], windowsHide: true });
    const exited = new Promise(resolve => child.once('close', resolve));
    const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
    return { child, exited, line: async () => (await lines.next()).value };
  });
  try {
    assert.deepEqual(await Promise.all(children.map(({ line }) => line())), Array(servers).fill('ready'));
    // Together, so that they compete, and each one stays alive until all have their answer.
    for (const { child } of children) child.stdin.write('go\n');
    const answers = (await Promise.all(children.map(({ line }) => line()))).map(line => JSON.parse(line));
    assert.deepEqual(answers.map(({ answer }) => answer).sort(), ['ROOT_LIMIT', ...Array(servers - 1).fill('reserved')]);
    assert.ok(
      answers.some(({ all }) => all > 1),
      'a server also reads the identity of another one',
    );
    assert.deepEqual(
      answers.map(({ locked }) => locked),
      Array(servers).fill(0),
      'identity reads of a server while it holds the lock',
    );
    assert.equal(readRoot(root.rootHandle).calls, servers - 1);
  } finally {
    for (const { child } of children) child.stdin.end();
    await Promise.all(children.map(({ exited }) => exited));
  }
});

/** Calls `asked` whenever this process tests whether `isSought` accepts the PID of a process. */
function onLivenessCheck(t, isSought, asked) {
  const kill = process.kill;
  t.mock.method(process, 'kill', (pid, signal) => {
    if (signal === 0 && isSought(pid)) asked(pid);
    return kill.call(process, pid, signal);
  });
}

test('a server that joins between the questions and the lock makes the update start over', async t => {
  const { rootHandle } = await createRoot();
  const file = path.join(tempDir, 'delegations', 'roots', `${rootHandle}.json`);
  // The process that started this test lives as long as it does. Without an identity no program is needed.
  const joiner = { taskHandle: createTaskHandle(), pid: process.ppid, depth: 1, startedAt: new Date().toISOString() };
  const joined = JSON.stringify({ ...readRoot(rootHandle), calls: 1, tasks: [joiner] });
  const asked = [];
  onLivenessCheck(
    t,
    pid => pid === joiner.pid,
    () => asked.push({ locked: fs.existsSync(`${file}.lease`), unchanged: fs.readFileSync(file, 'utf8') === joined }),
  );

  let changes = 0;
  const clock = () => {
    changes++;
    return performance.now();
  };
  const own = createTaskHandle();
  let reservation;
  await withFileLock(file, async () => {
    // The call asks its questions before it first waits, which here is for this lock.
    reservation = reserveRootTask(rootHandle, { taskHandle: own, clock });
    fs.writeFileSync(file, joined);
  });
  await reservation;

  assert.deepEqual(asked, [{ locked: false, unchanged: true }], 'asked once, without the lock, before anything was written');
  assert.equal(changes, 1, 'the change ran once');
  const root = readRoot(rootHandle);
  assert.equal(root.calls, 2);
  assert.deepEqual(
    root.tasks.map(task => task.taskHandle),
    [joiner.taskHandle, own],
  );
  assert.ok(root.tasks[0].seenAt, 'the server that joined counts as running');
});

test('an update gives up unchanged when servers join in every round', async t => {
  const { rootHandle } = await createRoot();
  const file = path.join(tempDir, 'delegations', 'roots', `${rootHandle}.json`);
  const highest = deadPid();
  const joiner = pid => ({ taskHandle: createTaskHandle(), pid, depth: 1, startedAt: new Date().toISOString() });
  let newest = highest;
  let stored = JSON.stringify({ ...readRoot(rootHandle), tasks: [joiner(newest)] });
  fs.writeFileSync(file, stored);
  // The question about the newest server is the moment in which the next one joins.
  onLivenessCheck(
    t,
    pid => pid === newest,
    () => {
      const record = JSON.parse(stored);
      record.tasks.push(joiner(--newest));
      stored = JSON.stringify(record);
      fs.writeFileSync(file, stored);
    },
  );
  await assert.rejects(reserveRootTask(rootHandle, { taskHandle: createTaskHandle() }), { code: 'SESSION_BUSY' });
  assert.equal(highest - newest, 64, 'one server joined in each round');
  assert.equal(fs.readFileSync(file, 'utf8'), stored, 'no round wrote anything');
});

test('a slow identity read does not keep the writer lock', async () => {
  const gitDir = fs.mkdtempSync(path.join(tempDir, 'git-'));
  await assertLockFreeWhileReading(
    path.join(gitDir, WRITER_RECORD_FILE),
    `await (await require(${source('sessions/writer.ts')}).acquireWriterLease(${JSON.stringify(gitDir)})).release();`,
  );
});

test('a slow identity read does not keep the session lock', async () => {
  const { sessionHandle } = createSession('codex', tempDir);
  await assertLockFreeWhileReading(
    getSessionFilePath(sessionHandle),
    `const turn = await require(${source('sessions/session.ts')}).acquireSessionTurn('${sessionHandle}');
     if (!turn.ok) throw new Error(turn.error);`,
  );
});

test('a slow identity read does not keep the lock of a request claim', async () => {
  const handle = createTaskHandle('claim');
  await assertLockFreeWhileReading(
    path.join(tempDir, 'delegations', `${handle}.json.starting`),
    `await (await require(${source('sessions/tasks.ts')}).claimTaskRequest('${handle}'))();`,
  );
});

test('a slow identity read does not keep the lock of a continued task', async () => {
  const handle = createTaskHandle('continued');
  const file = path.join(tempDir, 'delegations', `${handle}.json`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ schemaVersion: 1, taskHandle: handle, state: 'completed', workspace: tempDir }));
  await assertLockFreeWhileReading(
    file,
    `await require(${source('sessions/tasks.ts')}).claimTaskContinuation('${handle}', '${createTaskHandle('successor')}');`,
  );
});

// The sweep reads the identity only for a record with this PID, as one left by an earlier process.
test('a slow identity read does not keep the history capacity lock', async () => {
  const { sessionHandle } = createSession('codex', tempDir);
  const session = getSessionFilePath(sessionHandle);
  const history = path.join(tempDir, 'history');
  const log = path.join(history, `${sessionHandle}.jsonl`);
  fs.mkdirSync(history, { recursive: true });
  fs.writeFileSync(log, '');
  const old = new Date(Date.now() - 8 * 24 * 3600 * 1000);
  fs.utimesSync(log, old, old);
  await assertLockFreeWhileReading(
    path.join(history, '.capacity.lock'),
    `const file = ${JSON.stringify(session)};
     const record = JSON.parse(fs.readFileSync(file, 'utf8'));
     fs.writeFileSync(file, JSON.stringify({ ...record, activePid: process.pid, activePidIdentity: 'of an earlier process' }));
     await require(${source('sessions/history/retention.ts')}).pruneHistoryDirectory();`,
  );
});
