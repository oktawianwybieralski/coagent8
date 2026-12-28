/** Continuing a CLI session beside session records that are damaged, and while the database cannot be used. */
require('../helpers/open-state.cjs');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { setTimeout: delay } = require('node:timers/promises');

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent8-native-session-refusal-'));
process.env.coagent8_DIR = path.join(tempDir, 'data');
process.env.coagent8_END_NOTES_DIR = path.join(tempDir, 'notes');
process.env.CODEX_PATH = path.resolve(__dirname, '../fixtures/codex-cli/codex.cjs');
process.env.CODEX_CONFIG_PATH = path.join(tempDir, 'config.toml');
process.env.CODEX_FIXTURE_CAPTURE = path.join(tempDir, 'capture.json');

const { saveConfig } = require('../../src/config.ts');
const { stopActiveDelegations } = require('../../src/execution/delegation.ts');
const { handleSession } = require('../../src/mcp/tools/session.tool.ts');
const { continueNativeSession } = require('../../src/sessions/session.ts');
const { openState } = require('../../src/sessions/state.ts');
const { readTask } = require('../../src/sessions/tasks.ts');
const { DATABASE_FILE } = require('../../src/storage/database.ts');
const { canonicalPath } = require('../../src/workspace/identity.ts');
const { removeRecord, sessionRecord, storeRecord, storedHandles, storedRecord, taskRecord } = require('../helpers/records.cjs');

test.afterEach(async () => {
  await stopActiveDelegations();
  storedHandles('sessions').forEach(removeRecord);
});
test.after(() => fs.rmSync(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }));

const MODEL = 'gpt-6.1-sol';
const workspace = canonicalPath(fs.mkdtempSync(path.join(tempDir, 'repo-')));

test('while the database cannot be used a message is refused and starts nothing; afterwards it continues the live record', async () => {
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
  const live = sessionRecord({ workspace, threadId: randomUUID(), profile: 'workspace-write', role: 'delegate', turnCount: 1 });
  storeRecord(live.sessionHandle, live);
  const task = taskRecord({ workspace, model: MODEL, nativeSessionId: live.threadId, loop: false, originalTask: 'Change a file' });
  storeRecord(task.taskHandle, task);
  const send = () => handleSession({ action: 'send', task_handle: task.taskHandle, message: 'Go on' }, workspace);
  const setVersion = version => {
    const connection = new DatabaseSync(path.join(process.env.coagent8_DIR, DATABASE_FILE));
    connection.exec(`PRAGMA user_version = ${version}`);
    connection.close();
  };

  setVersion(2000);
  await assert.rejects(send(), { name: 'DatabaseError', failure: 'newer' });
  setVersion(1000);
  assert.deepEqual(storedHandles('sessions'), [live.sessionHandle]);
  assert.deepEqual(storedRecord(live.sessionHandle), live);
  assert.deepEqual(storedHandles('tasks'), [task.taskHandle]);
  assert.equal(storedRecord(task.taskHandle).continuedBy, undefined);
  assert.equal(fs.existsSync(process.env.CODEX_FIXTURE_CAPTURE), false, 'no turn started');

  await openState();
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
  const first = await continueNativeSession('delegate', 'codex', workspace, nativeSessionId);
  assert.equal(first.created, true);
  const second = await continueNativeSession('delegate', 'codex', workspace, nativeSessionId);
  assert.equal(second.created, false);
  assert.equal(second.session.sessionHandle, first.session.sessionHandle);
  assert.deepEqual(storedHandles('sessions'), [...damaged, first.session.sessionHandle].sort());
});
