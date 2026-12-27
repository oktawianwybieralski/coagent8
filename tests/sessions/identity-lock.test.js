require('../helpers/open-state.cjs');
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
const { createRoot, readRoot } = require('../../src/sessions/roots.ts');
const { createSession } = require('../../src/sessions/session.ts');
const { createTaskHandle } = require('../../src/sessions/tasks.ts');
const { WRITER_RECORD_FILE } = require('../../src/sessions/writer.ts');
const { isAnyRecordHeld } = require('../helpers/records.cjs');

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

let gates = 0;
/** Runs `operation` in a child, and `take` here, which needs the lock, while the child reads its identity. */
async function assertLockFreeWhileReading(take, operation) {
  const gate = path.join(tempDir, `gate-${++gates}`);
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
    await take();
  } finally {
    fs.writeFileSync(gate, '');
    await exited;
  }
  assert.equal(output, 'reading\ndone\n');
}

test('a slow identity read does not keep the database', async () => {
  const { rootHandle } = await createRoot();
  const { sessionHandle } = await createSession('codex', tempDir);
  await assertLockFreeWhileReading(
    () => assert.equal(isAnyRecordHeld(), false),
    `await require(${source('sessions/state.ts')}).openState();
     await require(${source('sessions/roots.ts')}).reserveRootTask('${rootHandle}', { taskHandle: '${createTaskHandle('root')}' });
     const turn = await require(${source('sessions/session.ts')}).acquireSessionTurn('${sessionHandle}');
     if (!turn.ok) throw new Error(turn.error);`,
  );
});

// Makes each identity read of the child take `ms`, and notes the reads made inside an immediate
// transaction of the child. Where the system is asked through a program, the program is replaced: its real duration
// must not decide the result.
const slowIdentityReads = ms => `
  const fs = require('node:fs');
  const childProcess = require('node:child_process');
  const reads = { all: 0, locked: 0 };
  const read = fs.readFileSync;
  const { DatabaseSync } = require('node:sqlite');
  const { exec } = DatabaseSync.prototype;
  let isHolding = false;
  DatabaseSync.prototype.exec = function (sql) {
    const result = exec.call(this, sql);
    if (sql === 'BEGIN IMMEDIATE') isHolding = true;
    if (sql === 'COMMIT' || sql === 'ROLLBACK') isHolding = false;
    return result;
  };
  const slow = () => {
    reads.all++;
    if (isHolding) reads.locked++;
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

test('servers that stay alive reserve on one root without reading an identity in a transaction', async () => {
  const servers = 6;
  const root = await createRoot({ maxCalls: servers - 1, maxConcurrent: 64 });
  // Read in a transaction, the identities of the others would keep the last server waiting for 1 + 2 + 3 + 4 reads, longer than the 5 s of a wait.
  const script = `${slowIdentityReads(700)}
    const { reserveRootTask } = require(${source('sessions/roots.ts')});
    process.stdin.once('data', () =>
      reserveRootTask('${root.rootHandle}', { taskHandle: 'task_' + String(process.pid).padStart(32, '0') })
        .then(() => 'reserved', err => err.code ?? err.message)
        .then(answer => console.log(JSON.stringify({ answer, ...reads }))));
    process.stdin.once('end', () => process.exit(0));
    require(${source('sessions/state.ts')}).openState().then(() => console.log('ready'));`;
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
      'identity reads of a server while it holds the database',
    );
    assert.equal(readRoot(root.rootHandle).calls, servers - 1);
  } finally {
    for (const { child } of children) child.stdin.end();
    await Promise.all(children.map(({ exited }) => exited));
  }
});

test('a slow identity read does not keep the writer lock', async () => {
  const gitDir = fs.mkdtempSync(path.join(tempDir, 'git-'));
  await assertLockFreeWhileReading(
    () => withFileLock(path.join(gitDir, WRITER_RECORD_FILE), async () => {}),
    `await (await require(${source('sessions/writer.ts')}).acquireWriterLease(${JSON.stringify(gitDir)})).release();`,
  );
});
