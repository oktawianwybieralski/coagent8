/** Several server processes that continue one CLI session whose session record expired. */
require('../helpers/open-state.cjs');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent8-native-session-'));
process.env.coagent8_DIR = path.join(tempDir, 'data');
process.env.coagent8_END_NOTES_DIR = path.join(tempDir, 'notes');
process.env.CODEX_PATH = path.resolve(__dirname, '../fixtures/codex-cli/codex.cjs');
process.env.CODEX_CONFIG_PATH = path.join(tempDir, 'config.toml');
test.after(() => fs.rmSync(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }));

const { saveConfig } = require('../../src/config.ts');
const { handleSession } = require('../../src/mcp/tools/session.tool.ts');
const { readTask } = require('../../src/sessions/tasks.ts');
const { canonicalPath } = require('../../src/workspace/identity.ts');
const { storeRecord, storedHandles, storedRecord, taskRecord } = require('../helpers/records.cjs');
const { startWorker, startWorkers } = require('../helpers/worker.cjs');

const WORKER = path.join(__dirname, '..', 'fixtures', 'storage', 'state-worker.cjs');
const MODEL = 'gpt-6.1-sol';
const SERVERS = 4;

const configure = models =>
  saveConfig({
    defaultBackend: 'codex',
    rootLimits: {},
    routing: { strategy: 'fixed', allowedBackends: ['codex'] },
    governance: { models: { allow: [], ask: [], deny: [], ...models } },
  });

/** Ended tasks of one CLI session, each with a scope of its own; their session record is gone. */
function endedTasks(count) {
  const workspace = canonicalPath(fs.mkdtempSync(path.join(tempDir, 'repo-')));
  const git = (...args) => execFileSync('git', args, { cwd: workspace, windowsHide: true });
  git('init', '-q');
  git('config', 'user.name', 'Fixture');
  git('config', 'user.email', 'fixture@example.invalid');
  git('commit', '-q', '--allow-empty', '-m', 'base');
  const nativeSessionId = randomUUID();
  const tasks = Array.from({ length: count }, (_, i) => {
    const task = taskRecord({ workspace, model: MODEL, nativeSessionId, loop: false, scope: [`${i}.ts`], originalTask: 'Change a file' });
    storeRecord(task.taskHandle, task);
    return task;
  });
  const before = storedHandles('sessions');
  return {
    workspace,
    tasks,
    /** The session records stored since. */
    created: () =>
      storedHandles('sessions')
        .filter(handle => !before.includes(handle))
        .map(storedRecord),
  };
}

async function until(condition, what) {
  const deadline = Date.now() + 60_000;
  while (!condition()) {
    assert.ok(Date.now() < deadline, what);
    await delay(10);
  }
}

test('messages that several servers send at once to tasks of one expired session share one record and one turn', async t => {
  await configure({ allow: [MODEL] });
  const workers = await startWorkers(t, WORKER, SERVERS);
  for (let round = 0; round < 3; round++) {
    const { workspace, tasks, created } = endedTasks(SERVERS);
    const hold = path.join(workspace, '..', `hold-${round}`);
    fs.writeFileSync(hold, '');
    const started = i => `${hold}-started-${i}`;
    const at = Date.now() + 100;
    const answers = await Promise.all(
      workers.map((worker, i) => {
        // The turn runs until the file is gone, so a second one would run beside it.
        const turnScript = `${hold}-script-${i}`;
        fs.writeFileSync(turnScript, JSON.stringify([{ startedFile: started(i), holdFile: hold }]));
        return worker.call('send', { taskHandle: tasks[i].taskHandle, workspace, at, turnScript });
      }),
    );
    const accepted = answers.flatMap(({ task }, i) => (task ? [{ task, i }] : []));
    t.diagnostic(`round ${round + 1}: ${accepted.length} accepted, live records: ${created().filter(s => s.state !== 'closed').length}`);
    try {
      for (const { i } of accepted) await until(() => fs.existsSync(started(i)), 'the turn starts');
    } finally {
      fs.rmSync(hold);
    }
    for (const { task, i } of accepted) assert.equal((await workers[i].call('endOfTask', { taskHandle: task })).state, 'completed');

    assert.equal(accepted.length, 1, 'one turn at a time runs in the CLI session');
    for (const { task, code, message } of answers) {
      if (task) continue;
      assert.equal(code, 'SESSION_BUSY', message);
      assert.match(message, /currently busy executing another turn/);
    }
    const [record, ...others] = created();
    assert.deepEqual(others, [], 'one record was created');
    assert.equal(record.state, 'idle');
    assert.equal(record.turnCount, 1);
    const [{ task, i }] = accepted;
    assert.equal(readTask(task).sessionHandle, record.sessionHandle);

    // A refused message can be sent again, and continues under the same record.
    const other = (i + 1) % SERVERS;
    const again = await workers[other].call('send', { taskHandle: tasks[other].taskHandle, workspace });
    assert.ok(again.task, again.message);
    assert.equal((await workers[other].call('endOfTask', { taskHandle: again.task })).sessionHandle, record.sessionHandle);
    assert.equal(created().length, 1);
  }
});

/** Sends a message from this process, as one server; `form` is its consent form, which declines. */
async function sendDeclined({ workspace, tasks }, form) {
  const askConsent = async () => {
    await form();
    return { approved: false, remember: false };
  };
  await assert.rejects(handleSession({ action: 'send', task_handle: tasks[0].taskHandle, message: 'Go on' }, workspace, { askConsent }), {
    code: 'POLICY_DENIED',
  });
}

test('a message starting in a record that another server closes unused runs no turn and says to send it again', async t => {
  await configure({ ask: [MODEL] });
  const worker = await startWorker(t, WORKER);
  const ended = endedTasks(2);
  const form = path.join(tempDir, 'form-closed');
  const send = () => worker.call('send', { taskHandle: ended.tasks[1].taskHandle, workspace: ended.workspace, form });
  let joined;
  await sendDeclined(ended, async () => {
    joined = send();
    await until(() => fs.existsSync(form), 'the other server asks for consent');
    assert.equal(ended.created().length, 1, 'both use one record');
  });
  const [unused] = ended.created();
  assert.equal(unused.state, 'closed');
  fs.rmSync(form);
  const refused = await joined;
  assert.equal(refused.task, undefined);
  assert.equal(refused.code, 'SESSION_BUSY');
  assert.match(refused.message, /was closed while the message was being sent; nothing was started\. Send the message again/);
  assert.deepEqual(ended.created(), [unused], 'no turn touched the closed record');

  await configure({ allow: [MODEL] });
  const again = await send();
  assert.ok(again.task, again.message);
  const task = await worker.call('endOfTask', { taskHandle: again.task });
  assert.equal(task.state, 'completed');
  assert.equal(task.nativeSessionId, ended.tasks[1].nativeSessionId, 'it continued the CLI session');
  assert.notEqual(task.sessionHandle, unused.sessionHandle);
});

test('a server whose own message started nothing leaves the record in which another one ran a turn', async t => {
  await configure({ ask: [MODEL] });
  const worker = await startWorker(t, WORKER);
  const ended = endedTasks(2);
  const form = path.join(tempDir, 'form-used');
  let used;
  await sendDeclined(ended, async () => {
    const sent = worker.call('send', { taskHandle: ended.tasks[1].taskHandle, workspace: ended.workspace, form });
    await until(() => fs.existsSync(form), 'the other server asks for consent');
    fs.rmSync(form);
    const answer = await sent;
    assert.ok(answer.task, answer.message);
    used = await worker.call('endOfTask', { taskHandle: answer.task });
    assert.equal(used.state, 'completed');
  });
  const [record, ...others] = ended.created();
  assert.deepEqual(others, []);
  assert.equal(record.sessionHandle, used.sessionHandle);
  assert.equal(record.state, 'idle');
});
