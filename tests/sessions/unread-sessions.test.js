/** Continuing a CLI session while a session record cannot be read; the file store alone, where a read can be refused. */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent8-unread-sessions-'));
process.env.coagent8_DIR = path.join(tempDir, 'data');
process.env.coagent8_END_NOTES_DIR = path.join(tempDir, 'notes');
process.env.CODEX_PATH = path.resolve(__dirname, '../fixtures/codex-cli/codex.cjs');
process.env.CODEX_CONFIG_PATH = path.join(tempDir, 'config.toml');
process.env.CODEX_FIXTURE_CAPTURE = path.join(tempDir, 'capture.json');
delete process.env.coagent8_SESSIONS_DIR;

const { saveConfig } = require('../../src/config.ts');
const { stopActiveDelegations } = require('../../src/execution/delegation.ts');
const { handleSession } = require('../../src/mcp/tools/session.tool.ts');
const { continueNativeSession } = require('../../src/sessions/session.ts');
const { readTask } = require('../../src/sessions/tasks.ts');
const { canonicalPath } = require('../../src/workspace/identity.ts');
const {
  isAnyRecordHeld,
  recordFile,
  removeRecord,
  sessionRecord,
  storeRecord,
  storedHandles,
  storedRecord,
  taskRecord,
} = require('../helpers/records.cjs');

test.afterEach(async () => {
  await stopActiveDelegations();
  storedHandles('sessions').forEach(removeRecord);
});
test.after(() => fs.rmSync(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }));

const MODEL = 'gpt-6.1-sol';
const workspace = canonicalPath(fs.mkdtempSync(path.join(tempDir, 'repo-')));

/** Stores the live session record of a CLI session. */
function storeLive() {
  const live = sessionRecord({ workspace, threadId: randomUUID(), profile: 'workspace-write', role: 'delegate', turnCount: 1 });
  storeRecord(live.sessionHandle, live);
  return live;
}

/** Refuses each read of a record for which `isRefused` returns true, as Windows does while another process renames it. */
function refuseReads(t, handle, isRefused) {
  const file = recordFile(handle);
  const { openSync } = fs;
  const { mock } = t.mock.method(fs, 'openSync', (opened, ...rest) => {
    if (opened === file && isRefused()) throw Object.assign(new Error('EPERM: fixture'), { code: 'EPERM' });
    return openSync(opened, ...rest);
  });
  return mock;
}

test('a live record whose read is refused once is continued, and no second one is created', async t => {
  const live = storeLive();
  let refused = 0;
  // Under the lock: the read before it only finds questions about processes.
  refuseReads(t, live.sessionHandle, () => isAnyRecordHeld() && refused++ === 0);
  const { session, created } = await continueNativeSession('codex', workspace, live.threadId);
  assert.equal(session.sessionHandle, live.sessionHandle);
  assert.equal(created, false);
  assert.deepEqual(storedHandles('sessions'), [live.sessionHandle]);
  assert.ok(refused > 1, 'one read was refused and a later one was not');
});

test('while a record stays unread a message is refused and starts nothing; afterwards it continues the live record', async t => {
  await saveConfig({
    defaultBackend: 'codex',
    rootLimits: {},
    routing: { strategy: 'fixed', allowedBackends: ['codex'] },
    governance: { models: { allow: [MODEL], ask: [], deny: [] } },
  });
  const git = (...args) => execFileSync('git', args, { cwd: workspace, windowsHide: true });
  git('init', '-q');
  git('config', 'user.name', 'Fixture');
  git('config', 'user.email', 'fixture@example.invalid');
  git('commit', '-q', '--allow-empty', '-m', 'base');
  const live = storeLive();
  const task = taskRecord({ workspace, model: MODEL, nativeSessionId: live.threadId, loop: false, originalTask: 'Change a file' });
  storeRecord(task.taskHandle, task);
  const tasksBefore = storedHandles('tasks');
  const send = () => handleSession({ action: 'send', task_handle: task.taskHandle, message: 'Go on' }, workspace);

  const reads = refuseReads(t, live.sessionHandle, () => true);
  const held = [];
  const sampling = setInterval(() => held.push(isAnyRecordHeld()), 1);
  try {
    await assert.rejects(send(), err => {
      assert.equal(err.name, 'ToolError');
      assert.equal(err.code, 'PROTOCOL_ERROR');
      assert.match(err.message, new RegExp(`${live.sessionHandle} cannot be read \\(EPERM\\)`));
      assert.match(err.message, /session record.*nothing was started.*[Tt]ry again/);
      return true;
    });
  } finally {
    clearInterval(sampling);
    reads.restore();
  }
  assert.ok(held.includes(false), 'the wait holds no lock and leaves the event loop free');
  assert.deepEqual(storedHandles('sessions'), [live.sessionHandle]);
  assert.deepEqual(storedRecord(live.sessionHandle), live);
  assert.deepEqual(storedHandles('tasks'), tasksBefore);
  assert.equal(readTask(task.taskHandle).continuedBy, undefined);
  assert.equal(fs.existsSync(process.env.CODEX_FIXTURE_CAPTURE), false, 'no turn started');

  const { taskHandle, sessionHandle } = (await send()).structuredContent;
  assert.equal(sessionHandle, live.sessionHandle);
  while (readTask(taskHandle).state === 'running') await delay(10);
  assert.equal(readTask(taskHandle).state, 'completed');
});

test('a record with damaged content does not keep a CLI session from being continued', async () => {
  const damaged = ['damaged', 'null', '{}'].map((text, i) => {
    const handle = `syn_sess_${String(i).padStart(24, '0')}`;
    storeRecord(handle, text);
    return handle;
  });
  const nativeSessionId = randomUUID();
  const first = await continueNativeSession('codex', workspace, nativeSessionId);
  assert.equal(first.created, true);
  const second = await continueNativeSession('codex', workspace, nativeSessionId);
  assert.equal(second.created, false);
  assert.equal(second.session.sessionHandle, first.session.sessionHandle);
  assert.deepEqual(storedHandles('sessions'), [...damaged, first.session.sessionHandle].sort());
});

test('the live record is continued at once beside another record that cannot be read', async t => {
  const live = storeLive();
  const other = storeLive();
  let looks = 0;
  refuseReads(t, other.sessionHandle, () => {
    if (isAnyRecordHeld()) looks++;
    return true;
  });
  const { session } = await continueNativeSession('codex', workspace, live.threadId);
  assert.equal(session.sessionHandle, live.sessionHandle);
  assert.equal(looks, 1);
});
