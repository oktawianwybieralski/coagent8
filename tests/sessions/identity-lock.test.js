const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent8-identity-lock-'));
process.env.coagent8_DIR = tempDir;
delete process.env.coagent8_HISTORY;

const { withFileLock } = require('../../src/storage/lock.ts');
const { createRoot } = require('../../src/sessions/roots.ts');
const { createSession, getSessionFilePath } = require('../../src/sessions/session.ts');
const { createTaskHandle } = require('../../src/sessions/tasks.ts');
const { WRITER_RECORD_FILE } = require('../../src/sessions/writer.ts');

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
