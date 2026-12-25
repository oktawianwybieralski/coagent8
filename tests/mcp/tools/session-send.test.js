'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync, spawn } = require('node:child_process');
const fs = require('node:fs');
const fsPromises = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');

// #330 part 1: send a follow-up message to an ended delegate task via `session` action `send`.

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent8-session-send-'));
process.env.coagent8_DIR = path.join(tempDir, 'data');
process.env.coagent8_END_NOTES_DIR = path.join(tempDir, 'notes');
process.env.CODEX_PATH = path.resolve(__dirname, '../../fixtures/codex-cli/codex.cjs');
process.env.CODEX_FIXTURE_CAPTURE = path.join(tempDir, 'capture.json');
process.env.CODEX_CONFIG_PATH = path.join(tempDir, 'config.toml');

const { handleDelegate } = require('../../../src/mcp/tools/delegate.tool.ts');
const { handleSession, handleCancelSession } = require('../../../src/mcp/tools/session.tool.ts');
const { createServer } = require('../../../src/mcp/server.ts');
const { loadConfig, saveConfig } = require('../../../src/config.ts');
const { adapterRegistry } = require('../../../src/backends/registry.ts');
const { stopActiveDelegations } = require('../../../src/execution/delegation.ts');
require('../../../src/execution/controller.ts').composeExecutionCancellation();
const {
  readTask,
  writeTask,
  writeFinalTask,
  createTaskHandle,
  finishedTaskText,
  pruneTasks,
  endNotesPath,
  MAX_STORED_TASK_BYTES,
  MAX_TASK_MESSAGE_BYTES,
  MAX_STORED_TASK_CHAIN_BYTES,
} = require('../../../src/sessions/tasks.ts');
const {
  getSession,
  closeSession,
  getSessionFilePath,
  pruneExpiredSessions,
  createSession,
  getSessionsDir,
  updateSession,
  DEFAULT_SESSION_TTL_MS,
  MAX_RATE_LIMIT_RESUME_MS,
} = require('../../../src/sessions/session.ts');
const { ownProcessIdentity } = require('../../../src/sessions/activity.ts');
const { readRoot, cancelRoot, createRoot, reserveRootTask, bindRootTask } = require('../../../src/sessions/roots.ts');
const { readPrices } = require('../../../src/models/prices.ts');
const { acquireWriterLease } = require('../../../src/sessions/writer.ts');
const { inProcessLocks, withFileLock } = require('../../../src/storage/lock.ts');
const { editRecord, recordFile, storeRecord, storedRecord, taskRecord } = require('../../helpers/records.cjs');

test.after(async () => {
  await stopActiveDelegations();
  fs.rmSync(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

const approve = { askConsent: async () => ({ approved: true, remember: false }) };
const MODEL = 'gpt-6.1-sol';
const REQUEST = { task: 'Implement feature alpha in a.ts', backend: 'codex', model: MODEL };
const node = JSON.stringify(process.execPath);
const PASS_CHECK = `${node} -e "process.exit(0)"`;

let repos = 0;
function fixtureRepo() {
  const repo = path.join(tempDir, `repo-${++repos}`);
  fs.mkdirSync(repo);
  const git = (...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8', windowsHide: true }).trim();
  git('init', '-q');
  git('config', 'user.name', 'Fixture');
  git('config', 'user.email', 'fixture@example.invalid');
  fs.writeFileSync(path.join(repo, 'a.ts'), 'export const a = 1;\n');
  git('add', '.');
  git('commit', '-qm', 'base');
  return repo;
}

async function finished(handle, waitMs = 60_000) {
  const deadline = Date.now() + waitMs;
  for (;;) {
    const task = readTask(handle);
    if (task && task.state !== 'running') return task;
    assert.ok(Date.now() < deadline, `task ${handle} finished in time`);
    await delay(25);
  }
}

function readCapture() {
  return JSON.parse(fs.readFileSync(process.env.CODEX_FIXTURE_CAPTURE, 'utf8'));
}

async function writePriceFixture(file, outputUsdPerMTok) {
  fs.writeFileSync(
    file,
    JSON.stringify({
      data: [
        {
          id: `openai/${MODEL}`,
          created: 1788912000,
          pricing: { prompt: '0.000001', completion: String(outputUsdPerMTok / 1_000_000) },
        },
      ],
    }),
  );
  await readPrices({ fresh: true, models: [MODEL] });
}

test.beforeEach(async () => {
  await saveConfig({
    defaultBackend: 'codex',
    rootLimits: {},
    routing: { strategy: 'fixed', allowedBackends: ['codex'] },
    governance: { models: { allow: [MODEL], ask: [], deny: [] } },
  });
  delete process.env.CODEX_FIXTURE_MODE;
  delete process.env.CODEX_FIXTURE_WRITES;
  delete process.env.CODEX_FIXTURE_RATE_MESSAGE;
});

test('a rate_limited task continues in the same native session with scope, checks, model and effort, and ends rate_limited with a new resume time when still limited', async () => {
  const repo = fixtureRepo();
  const reset1 = new Date(Date.now() + 5 * 3600 * 1000).toISOString();
  const reset2 = new Date(Date.now() + 9 * 3600 * 1000).toISOString();
  process.env.CODEX_FIXTURE_MODE = 'rate';
  process.env.CODEX_FIXTURE_RATE_MESSAGE = `Usage limit reached. Limit resets at ${reset1}.`;

  const first = await handleDelegate(
    { ...REQUEST, scope: ['a.ts'], checks: [PASS_CHECK], reasoning_effort: 'high' },
    repo,
    null,
    null,
    approve,
  );
  const t1 = await finished(first.structuredContent.taskHandle);
  assert.equal(t1.state, 'rate_limited');
  assert.equal(t1.resumeAfter, reset1);
  assert.equal(t1.reasoningEffort, 'high');
  assert.deepEqual(t1.scope, ['a.ts']);
  assert.deepEqual(t1.checks, [PASS_CHECK]);

  // Continue while the backend is still rate limited with a newer reset time.
  process.env.CODEX_FIXTURE_RATE_MESSAGE = `Usage limit reached. Limit resets at ${reset2}.`;
  const second = await handleSession(
    { action: 'send', task_handle: t1.taskHandle, message: 'Continue where you left off.' },
    repo,
    approve,
  );
  assert.equal(second.structuredContent.continues, t1.taskHandle);
  assert.equal(second.structuredContent.delivery, 'continued');
  assert.equal(second.structuredContent.sessionHandle, t1.sessionHandle, 'reuses the same CoAgent8 session');
  assert.match(second.content[0].text, /delivery: continued/);
  assert.match(second.content[0].text, new RegExp(`continues: ${t1.taskHandle}`));
  assert.ok(Array.isArray(second.structuredContent.waitArgv));

  const t2 = await finished(second.structuredContent.taskHandle);
  assert.equal(t2.state, 'rate_limited');
  assert.equal(t2.resumeAfter, reset2, 'records the new reset time');
  assert.equal(t2.continues, t1.taskHandle);
  assert.equal(t2.sessionHandle, t1.sessionHandle);
  assert.equal(t2.model, MODEL);
  assert.equal(t2.reasoningEffort, 'high');
  assert.deepEqual(t2.scope, ['a.ts']);
  assert.deepEqual(t2.checks, [PASS_CHECK]);
  assert.equal(readTask(t1.taskHandle).continuedBy, t2.taskHandle);

  const capture = readCapture();
  assert.ok(
    capture.records.some(r => r.method === 'thread/resume'),
    'resumed the existing native thread',
  );
  const turnStart = capture.records.find(r => r.method === 'turn/start');
  assert.equal(turnStart.params.effort, 'high', 'preserved explicit reasoning effort');
  assert.match(capture.prompt, /Change only: a\.ts\./);
  assert.match(capture.prompt, /CHECKS:/);
  assert.match(capture.prompt, /Continue where you left off\./);

  // Now the limit cleared; continuing t2 completes in the same native session.
  delete process.env.CODEX_FIXTURE_MODE;
  delete process.env.CODEX_FIXTURE_RATE_MESSAGE;
  process.env.CODEX_FIXTURE_WRITES = JSON.stringify({ 'a.ts': 'export const a = 2;\n' });
  const third = await handleSession({ action: 'send', task_handle: t2.taskHandle, message: 'Finish the edit.' }, repo, approve);
  const t3 = await finished(third.structuredContent.taskHandle);
  assert.equal(t3.state, 'completed');
  assert.equal(t3.continues, t2.taskHandle);
  assert.equal(t3.sessionHandle, t1.sessionHandle);
  assert.match(t3.result.text, /a\.ts/);
});

test('completed, failed, cancelled, timed_out and interrupted tasks all continue', async () => {
  // 1. completed
  {
    const repo = fixtureRepo();
    const first = await handleDelegate(REQUEST, repo, null, null, approve);
    const t1 = await finished(first.structuredContent.taskHandle);
    assert.equal(t1.state, 'completed');
    const next = await handleSession({ action: 'send', task_handle: t1.taskHandle, message: 'Follow up after completed' }, repo, approve);
    const t2 = await finished(next.structuredContent.taskHandle);
    assert.equal(t2.state, 'completed');
    assert.equal(t2.continues, t1.taskHandle);
    assert.equal(t2.sessionHandle, t1.sessionHandle);
  }

  // 2. failed
  {
    const repo = fixtureRepo();
    process.env.CODEX_FIXTURE_MODE = 'auth';
    const first = await handleDelegate(REQUEST, repo, null, null, approve);
    const t1 = await finished(first.structuredContent.taskHandle);
    assert.equal(t1.state, 'failed');
    delete process.env.CODEX_FIXTURE_MODE;
    const next = await handleSession({ action: 'send', task_handle: t1.taskHandle, message: 'Retry after failure' }, repo, approve);
    const t2 = await finished(next.structuredContent.taskHandle);
    assert.equal(t2.state, 'completed');
    assert.equal(t2.continues, t1.taskHandle);
  }

  // 3. cancelled
  {
    const repo = fixtureRepo();
    process.env.CODEX_FIXTURE_MODE = 'interruptible';
    const first = await handleDelegate(REQUEST, repo, null, null, approve);
    await handleCancelSession({ task_handle: first.structuredContent.taskHandle, workspace_path: repo });
    const t1 = await finished(first.structuredContent.taskHandle);
    assert.equal(t1.state, 'cancelled');
    delete process.env.CODEX_FIXTURE_MODE;
    const next = await handleSession({ action: 'send', task_handle: t1.taskHandle, message: 'Continue after cancel' }, repo, approve);
    const t2 = await finished(next.structuredContent.taskHandle);
    assert.equal(t2.state, 'completed');
    assert.equal(t2.continues, t1.taskHandle);
  }

  // 4. timed_out
  {
    const repo = fixtureRepo();
    process.env.CODEX_FIXTURE_MODE = 'interruptible';
    const first = await handleDelegate({ ...REQUEST, timeout_ms: 9000 }, repo, null, null, approve);
    const t1 = await finished(first.structuredContent.taskHandle);
    assert.equal(t1.state, 'timed_out');
    delete process.env.CODEX_FIXTURE_MODE;
    const next = await handleSession({ action: 'send', task_handle: t1.taskHandle, message: 'Continue after timeout' }, repo, approve);
    const t2 = await finished(next.structuredContent.taskHandle);
    assert.equal(t2.state, 'completed');
    assert.equal(t2.continues, t1.taskHandle);
  }

  // 5. interrupted (dead serverPid on a running record)
  {
    const repo = fixtureRepo();
    const first = await handleDelegate(REQUEST, repo, null, null, approve);
    const done = await finished(first.structuredContent.taskHandle);
    // Simulate a task left running by a server process that died.
    const interruptedHandle = createTaskHandle();
    await writeTask({
      ...done,
      taskHandle: interruptedHandle,
      state: 'running',
      serverPid: 999999,
      serverIdentity: 'dead-process-identity',
      finishedAt: undefined,
    });
    const read = readTask(interruptedHandle);
    assert.equal(read.state, 'interrupted');
    assert.match(finishedTaskText(read), new RegExp(`action "send", task_handle=${interruptedHandle}`));
    const next = await handleSession(
      { action: 'send', task_handle: interruptedHandle, message: 'Continue after interruption' },
      repo,
      approve,
    );
    const t2 = await finished(next.structuredContent.taskHandle);
    assert.equal(t2.state, 'completed');
    assert.equal(t2.continues, interruptedHandle);
  }
});

test('a looped task stays looped, and its reviewer instructions hold the original task and every message sent since', async () => {
  const repo = fixtureRepo();
  const originalAgy = adapterRegistry.agy;
  const reviewPrompts = [];
  const { randomUUID } = require('node:crypto');
  adapterRegistry.agy = {
    id: 'agy',
    name: 'fixture-reviewer',
    probe: async () => ({ installed: true, version: 'fixture', config: { defaultModel: 'gemini-review' } }),
    execute: async prompt => {
      reviewPrompts.push(prompt);
      return {
        status: 'completed',
        isError: false,
        output: [
          'REVIEW: 1',
          'COVERAGE: COMPLETE',
          'VERDICT: READY',
          'Reviewed: fixture review ok.',
          'CHECKS: not run by the reviewer',
          'END_REVIEW',
        ].join('\n'),
        nativeSessionId: randomUUID(),
        model: 'gemini-review',
        truncated: false,
        continuationAvailable: true,
      };
    },
  };
  try {
    await saveConfig({
      defaultBackend: 'codex',
      rootLimits: {},
      allowedChecks: [PASS_CHECK],
      routing: { strategy: 'fixed', allowedBackends: ['codex', 'agy'] },
      governance: { models: { allow: [MODEL, 'gemini-review'], ask: [], deny: [] } },
    });
    process.env.CODEX_FIXTURE_WRITES = JSON.stringify({ 'a.ts': 'export const a = 10;\n' });
    const first = await handleDelegate(
      { task: 'Original looped task: update a.ts', backend: 'codex', model: MODEL, loop: true, checks: [PASS_CHECK] },
      repo,
      null,
      null,
      approve,
    );
    const t1 = await finished(first.structuredContent.taskHandle);
    assert.equal(t1.state, 'completed');
    assert.equal(t1.loop, true);
    assert.match(t1.result.text, /Loop by CoAgent8: passed/);

    reviewPrompts.length = 0;
    process.env.CODEX_FIXTURE_WRITES = JSON.stringify({ 'a.ts': 'export const a = 20;\n' });
    const second = await handleSession({ action: 'send', task_handle: t1.taskHandle, message: 'Also export b = 20.' }, repo, approve);
    const t2 = await finished(second.structuredContent.taskHandle);
    assert.equal(t2.state, 'completed');
    assert.equal(t2.loop, true);
    assert.match(t2.result.text, /Loop by CoAgent8: passed/);
    assert.equal(reviewPrompts.length, 1, 'independent review ran on the continued looped task');
    assert.match(reviewPrompts[0], /Original looped task: update a\.ts/);
    assert.match(reviewPrompts[0], /Also export b = 20\./);
  } finally {
    adapterRegistry.agy = originalAgy;
  }
});

test('a seed keeps root, depth, grace, model, effort and price limit, and its prompt holds the task, earlier messages and work tree notice', async () => {
  const repo = fixtureRepo();
  const savedPricesUrl = process.env.coagent8_PRICES_URL;
  const priceFile = path.join(tempDir, 'seed-prices.json');
  process.env.coagent8_PRICES_URL = priceFile;
  try {
    await writePriceFixture(priceFile, 3);
    await saveConfig({
      defaultBackend: 'codex',
      rootLimits: { maxMinutes: 1, graceMinutes: 10 },
      routing: { strategy: 'fixed', allowedBackends: ['codex'] },
      governance: { models: { allow: [MODEL], ask: [], deny: [] } },
    });

    // Start a parent task so we can test depth = 2 and parentTask preservation on a seed.
    const parent = await handleDelegate({ ...REQUEST, task: 'Parent task' }, repo, null, null, approve);
    const parentDone = await finished(parent.structuredContent.taskHandle);

    const child = await handleDelegate(
      {
        task: 'Child task: refactor a.ts cleanly',
        backend: 'codex',
        model: MODEL,
        reasoning_effort: 'high',
        output_price_below: 5,
        scope: ['a.ts'],
        checks: [PASS_CHECK],
        root_handle: parentDone.rootHandle,
        parent_task: parentDone.taskHandle,
      },
      repo,
      null,
      null,
      approve,
    );
    const t1 = await finished(child.structuredContent.taskHandle);
    assert.equal(t1.depth, 2);
    assert.equal(t1.parentTask, parentDone.taskHandle);
    assert.equal(t1.outputPriceBelow, 5);

    // First send continues the native session so there is an earlier message in the chain.
    const mid = await handleSession({ action: 'send', task_handle: t1.taskHandle, message: 'First follow-up message.' }, repo, approve);
    const t2 = await finished(mid.structuredContent.taskHandle);
    assert.equal(t2.sessionHandle, t1.sessionHandle);

    // Close the session so the next send MUST seed a fresh session.
    await closeSession(t2.sessionHandle, repo);

    // Exhaust the root's base maxMinutes (1m) while leaving graceMinutes (10m) available, proving
    // the seeded continuation still recognizes its predecessor by task handle and gets grace.
    const rootFile = path.join(process.env.coagent8_DIR, 'delegations', 'roots', `${t1.rootHandle}.json`);
    const rootRecord = JSON.parse(fs.readFileSync(rootFile, 'utf8'));
    const end = Date.now() - 1000;
    rootRecord.tasks.unshift({
      taskHandle: `task_${'e'.repeat(32)}`,
      pid: 1,
      depth: 1,
      startedAt: new Date(end - 90_000).toISOString(),
      endedAt: new Date(end).toISOString(),
    });
    fs.writeFileSync(rootFile, JSON.stringify(rootRecord));

    // Verify price limit enforcement on seed: raising price above 5 refuses with PRICE_LIMIT and leaves t2 unchanged.
    await writePriceFixture(priceFile, 10);
    await assert.rejects(
      handleSession({ action: 'send', task_handle: t2.taskHandle, message: 'Second follow-up after close.' }, repo, approve),
      err => err.code === 'PRICE_LIMIT',
    );
    assert.equal(readTask(t2.taskHandle).continuedBy, undefined, 'failed price check leaves previous task unchanged');

    // Restore price below limit -> seed succeeds!
    await writePriceFixture(priceFile, 3);
    const seeded = await handleSession(
      { action: 'send', task_handle: t2.taskHandle, message: 'Second follow-up after close.' },
      repo,
      approve,
    );
    const t3 = await finished(seeded.structuredContent.taskHandle);
    assert.equal(t3.state, 'completed');
    assert.notEqual(t3.sessionHandle, t2.sessionHandle, 'started a fresh session');
    assert.equal(t3.rootHandle, t1.rootHandle, 'kept the recorded root');
    assert.equal(t3.depth, 2, 'kept the original depth');
    assert.equal(t3.parentTask, parentDone.taskHandle, 'kept the original parentTask');
    assert.equal(t3.timeoutBound, 'root_grace', 'seeded continuation received root grace minutes');
    assert.equal(t3.model, MODEL);
    assert.equal(t3.reasoningEffort, 'high');
    assert.equal(t3.outputPriceBelow, 5);

    const capture = readCapture();
    assert.ok(
      capture.records.some(r => r.method === 'thread/start'),
      'started a fresh native thread',
    );
    assert.equal(
      capture.records.some(r => r.method === 'thread/resume'),
      false,
      'did not try to resume the closed session',
    );
    const turnStart = capture.records.find(r => r.method === 'turn/start');
    assert.equal(turnStart.params.effort, 'high');
    assert.match(capture.prompt, /Child task: refactor a\.ts cleanly/);
    assert.match(capture.prompt, /First follow-up message\./);
    assert.match(capture.prompt, /Second follow-up after close\./);
    assert.match(capture.prompt, /Change only: a\.ts\./);
    assert.match(capture.prompt, /CHECKS:/);
    assert.match(capture.prompt, /git status and git diff/i);
  } finally {
    if (savedPricesUrl === undefined) delete process.env.coagent8_PRICES_URL;
    else process.env.coagent8_PRICES_URL = savedPricesUrl;
    await readPrices({ fresh: true, models: [MODEL] });
  }
});

test('an expired session record continues the native session with the recorded timeout; a closed session never does', async () => {
  const repo = fixtureRepo();
  const first = await handleDelegate({ ...REQUEST, timeout_ms: 600_000 }, repo, null, null, approve);
  const t1 = await finished(first.structuredContent.taskHandle);
  const native = getSession(t1.sessionHandle).threadId;
  assert.equal(t1.nativeSessionId, native);
  const shown = await handleSession({ action: 'task', task_handle: t1.taskHandle }, repo);
  assert.ok(!JSON.stringify(shown).includes(native), 'the native session id is internal');

  const file = getSessionFilePath(t1.sessionHandle);
  const record = JSON.parse(fs.readFileSync(file, 'utf8'));
  fs.writeFileSync(file, JSON.stringify({ ...record, lastUsedAt: new Date(Date.now() - DEFAULT_SESSION_TTL_MS - 60_000).toISOString() }));
  const sent = await handleSession({ action: 'send', task_handle: t1.taskHandle, message: 'After the expiry' }, repo, approve);
  const t2 = await finished(sent.structuredContent.taskHandle);
  assert.equal(t2.state, 'completed');
  assert.notEqual(t2.sessionHandle, t1.sessionHandle);
  assert.equal(t2.nativeSessionId, native);
  assert.equal(t2.rootHandle, t1.rootHandle);
  assert.equal(t2.requestedTimeoutMs, 600_000);
  assert.equal(t2.timeoutBound, 'timeout_ms');
  const capture = readCapture();
  assert.equal(capture.records.find(r => r.method === 'thread/resume').params.threadId, native);
  assert.doesNotMatch(capture.prompt, /ORIGINAL TASK:/, 'the native session already knows the task');

  // Closing forgets the native session, also once the session record itself is gone.
  await handleSession({ action: 'close', session_handle: t2.sessionHandle }, repo);
  assert.equal(readTask(t2.taskHandle).nativeSessionId, undefined);
  assert.equal(readTask(t1.taskHandle).nativeSessionId, undefined, 'also under the handle that expired');
  fs.rmSync(getSessionFilePath(t2.sessionHandle));
  const seeded = await handleSession({ action: 'send', task_handle: t2.taskHandle, message: 'After the close' }, repo, approve);
  await finished(seeded.structuredContent.taskHandle);
  assert.match(readCapture().prompt, /ORIGINAL TASK:/);
});

/** A finished task whose session record has expired. */
async function taskWithExpiredSession(repo) {
  const started = await handleDelegate(REQUEST, repo, null, null, approve);
  const task = await finished(started.structuredContent.taskHandle);
  editRecord(task.sessionHandle, record => {
    record.lastUsedAt = new Date(Date.now() - DEFAULT_SESSION_TTL_MS - 60_000).toISOString();
  });
  return task;
}

/** Runs `fn` while a damaged root is stored. */
async function besideDamagedRoot(fn) {
  const handle = `root_${'0'.repeat(32)}`;
  storeRecord(handle, '{"schemaVersion":1,"ro');
  try {
    await fn();
  } finally {
    fs.rmSync(recordFile(handle), { force: true });
  }
}

const sendTo = (task, repo) => handleSession({ action: 'send', task_handle: task.taskHandle, message: 'Go on' }, repo, approve);

for (const pruned of [false, true]) {
  test(`a task with an expired session continues beside a damaged unrelated root${pruned ? ', also after its own root was pruned' : ''} (#412)`, async () => {
    const repo = fixtureRepo();
    const task = await taskWithExpiredSession(repo);
    if (pruned) fs.rmSync(recordFile(task.rootHandle));
    await besideDamagedRoot(async () => {
      const next = await finished((await sendTo(task, repo)).structuredContent.taskHandle);
      assert.equal(next.state, 'completed');
      assert.equal(next.nativeSessionId, task.nativeSessionId);
      assert.equal(next.rootHandle === task.rootHandle, !pruned);
    });
  });
}

test('a send whose session no readable root holds stays in the root of its task; a known conflict is refused (#412)', async () => {
  const repo = fixtureRepo();
  const task = await taskWithExpiredSession(repo);
  // Another live record of the same CLI session, which the send then continues.
  const live = await createSession(task.backend, repo, task.nativeSessionId, 'workspace-write', 'delegate');
  await besideDamagedRoot(async () => {
    // Without a continued task the damaged root could be the one of the session.
    const named = { ...REQUEST, root_handle: task.rootHandle, session_handle: live.sessionHandle };
    await assert.rejects(handleDelegate(named, repo, null, null, approve), { code: 'PROTOCOL_ERROR' });

    const other = await createRoot();
    const taskHandle = createTaskHandle();
    await reserveRootTask(other.rootHandle, { taskHandle });
    await bindRootTask(other.rootHandle, taskHandle, live.sessionHandle);
    await assert.rejects(sendTo(task, repo), { code: 'INPUT_LIMIT', message: /different roots/ });
    fs.rmSync(recordFile(other.rootHandle));

    const next = await finished((await sendTo(task, repo)).structuredContent.taskHandle);
    assert.equal(next.sessionHandle, live.sessionHandle);
    assert.equal(next.rootHandle, task.rootHandle);
  });
});

test('two tasks of one expired session continue under one record, never in the CLI session at once', async () => {
  const repo = fixtureRepo();
  const first = await finished((await handleDelegate(REQUEST, repo, null, null, approve)).structuredContent.taskHandle);
  const again = { ...REQUEST, task: 'Second task', session_handle: first.sessionHandle };
  const second = await finished((await handleDelegate(again, repo, null, null, approve)).structuredContent.taskHandle);
  assert.equal(second.nativeSessionId, first.nativeSessionId);
  const file = getSessionFilePath(first.sessionHandle);
  const record = JSON.parse(fs.readFileSync(file, 'utf8'));
  fs.writeFileSync(file, JSON.stringify({ ...record, lastUsedAt: new Date(Date.now() - DEFAULT_SESSION_TTL_MS - 60_000).toISOString() }));

  const send = task => handleSession({ action: 'send', task_handle: task.taskHandle, message: 'Go on' }, repo, approve);
  const t1 = await finished((await send(first)).structuredContent.taskHandle);
  const live = JSON.parse(fs.readFileSync(getSessionFilePath(t1.sessionHandle), 'utf8'));
  const busy = { ...live, activePid: process.pid, activePidIdentity: ownProcessIdentity() };
  fs.writeFileSync(getSessionFilePath(t1.sessionHandle), JSON.stringify(busy));
  await assert.rejects(send(second), { code: 'SESSION_BUSY' });
  fs.writeFileSync(getSessionFilePath(t1.sessionHandle), JSON.stringify(live));
  const t2 = await finished((await send(second)).structuredContent.taskHandle);
  assert.equal(t2.state, 'completed');
  assert.equal(t2.sessionHandle, t1.sessionHandle);
});

test('messages sent at once to two tasks of one expired session share the new record', async () => {
  const repo = fixtureRepo();
  const first = await finished((await handleDelegate(REQUEST, repo, null, null, approve)).structuredContent.taskHandle);
  const again = { ...REQUEST, task: 'Second task', session_handle: first.sessionHandle };
  const second = await finished((await handleDelegate(again, repo, null, null, approve)).structuredContent.taskHandle);
  editRecord(first.sessionHandle, record => {
    record.lastUsedAt = new Date(Date.now() - DEFAULT_SESSION_TTL_MS - 60_000).toISOString();
  });
  const stored = () => fs.readdirSync(getSessionsDir()).filter(name => name.endsWith('.json'));
  const before = stored();

  const sent = await Promise.allSettled(
    [first, second].map(task => handleSession({ action: 'send', task_handle: task.taskHandle, message: 'Go on' }, repo, approve)),
  );
  const started = sent.filter(answer => answer.status === 'fulfilled').map(answer => answer.value.structuredContent);
  assert.ok(started.length > 0);
  for (const answer of sent) if (answer.status === 'rejected') assert.equal(answer.reason.code, 'SESSION_BUSY');
  for (const { taskHandle } of started) await finished(taskHandle);
  // A refused start closes a record of its own, so every new file counts, not only the live sessions.
  const created = stored().filter(name => !before.includes(name));
  assert.equal(created.length, 1);
  for (const { sessionHandle } of started) assert.equal(`${sessionHandle}.json`, created[0]);
});

/**
 * Two ended tasks of one expired session, and a writer of a.ts that the test holds: a message to the
 * task with scope a.ts is refused, one to the task with scope b.ts gets as far as its consent form.
 */
async function expiredSessionWithBusyPath(scopes) {
  const repo = fixtureRepo();
  const ended = async args =>
    finished((await handleDelegate({ ...REQUEST, ...args }, repo, null, null, approve)).structuredContent.taskHandle);
  const first = await ended({ scope: [scopes[0]] });
  const second = await ended({ scope: [scopes[1]], task: 'Second task', session_handle: first.sessionHandle });
  assert.equal(second.nativeSessionId, first.nativeSessionId);
  editRecord(first.sessionHandle, record => {
    record.lastUsedAt = new Date(Date.now() - DEFAULT_SESSION_TTL_MS - 60_000).toISOString();
  });
  await saveConfig({ ...loadConfig(), governance: { models: { allow: [], ask: [MODEL], deny: [] } } });
  const stored = () => fs.readdirSync(getSessionsDir()).filter(name => name.endsWith('.json'));
  const before = stored();
  return {
    first,
    second,
    lease: await acquireWriterLease(path.join(repo, '.git'), undefined, ['a.ts']),
    send: (task, askConsent) => handleSession({ action: 'send', task_handle: task.taskHandle, message: 'Go on' }, repo, { askConsent }),
    /** Handles of the session records stored since. */
    created: () =>
      stored()
        .filter(name => !before.includes(name))
        .map(name => name.slice(0, -'.json'.length)),
  };
}

test('a refused message leaves the new record to another one that is still starting in it', async () => {
  const { first, second, lease, send, created } = await expiredSessionWithBusyPath(['a.ts', 'b.ts']);
  try {
    // The first message creates the record.
    const refused = send(first, approve.askConsent);
    const starting = send(second, async () => {
      await assert.rejects(refused, { code: 'SESSION_BUSY' });
      return { approved: true, remember: false };
    });
    const [creator, joined] = await Promise.allSettled([refused, starting]);
    assert.equal(creator.status, 'rejected');
    assert.equal(creator.reason.code, 'SESSION_BUSY');
    assert.equal(joined.status, 'fulfilled', String(joined.reason));
    const task = await finished(joined.value.structuredContent.taskHandle);
    assert.equal(task.state, 'completed');
    assert.deepEqual(created(), [task.sessionHandle]);

    // Nor does a message refused once the task has ended close the record.
    await assert.rejects(send(first, approve.askConsent), { code: 'SESSION_BUSY' });
    assert.deepEqual(created(), [task.sessionHandle]);
    assert.equal(storedRecord(task.sessionHandle).state, 'idle');
  } finally {
    await lease.release();
  }
});

for (const [last, scopes] of [
  ['the message that joined', ['a.ts', 'b.ts']],
  ['the message that created it', ['b.ts', 'a.ts']],
]) {
  test(`a new record whose messages are all refused is closed when ${last} ends last`, async () => {
    const { first, second, lease, send, created } = await expiredSessionWithBusyPath(scopes);
    try {
      const sent = [];
      let whileStarting;
      const decline = async () => {
        await assert.rejects(sent[scopes.indexOf('a.ts')], { code: 'SESSION_BUSY' });
        whileStarting = created().map(handle => storedRecord(handle).state);
        return { approved: false, remember: false };
      };
      sent.push(send(first, decline), send(second, decline));
      const answers = await Promise.allSettled(sent);
      assert.deepEqual(
        answers.map(answer => answer.reason?.code),
        scopes.map(scope => (scope === 'a.ts' ? 'SESSION_BUSY' : 'POLICY_DENIED')),
      );
      assert.deepEqual(whileStarting, ['idle'], 'open while the other message is starting');
      assert.deepEqual(
        created().map(handle => storedRecord(handle).state),
        ['closed'],
      );
    } finally {
      await lease.release();
    }
  });
}

test('a message sent while the unused new record is being closed continues under another one', async () => {
  const { first, second, lease, send, created } = await expiredSessionWithBusyPath(['b.ts', 'b.ts']);
  let release;
  let held;
  try {
    let unused;
    let closing = () => false;
    const refused = send(first, async () => {
      [unused] = created();
      const file = getSessionFilePath(unused);
      await new Promise((resolve, reject) => {
        held = withFileLock(file, () => {
          resolve();
          return new Promise(done => (release = done));
        });
        held.catch(reject);
      });
      // The close queues behind the lock held here, which replaces the end of the queue.
      const queueEnd = inProcessLocks.get(path.resolve(file));
      closing = () => inProcessLocks.get(path.resolve(file)) !== queueEnd;
      return { approved: false, remember: false };
    });
    refused.catch(() => undefined);
    const deadline = Date.now() + 60_000;
    while (!closing()) {
      assert.ok(Date.now() < deadline, 'the close waits for the record');
      await delay(5);
    }
    const sent = send(second, approve.askConsent);
    release();
    await assert.rejects(refused, { code: 'POLICY_DENIED' });
    const task = await finished((await sent).structuredContent.taskHandle);
    assert.equal(task.state, 'completed');
    assert.notEqual(task.sessionHandle, unused);
    assert.equal(storedRecord(unused).state, 'closed');
    assert.equal(created().length, 2);
  } finally {
    release?.();
    await held;
    await lease.release();
  }
});

/**
 * Lets the next new session record be stored and fails later writes of it, as a full disk does.
 * @param failures - How many of them fail.
 */
function failWritesAfterCreation(t, failures) {
  const original = fsPromises.rename;
  let file;
  let failed = 0;
  t.mock.method(fsPromises, 'rename', function (from, to) {
    if (!file && path.dirname(to) === getSessionsDir() && to.endsWith('.json') && !fs.existsSync(to)) file = to;
    else if (to === file && failed < failures) {
      failed++;
      return Promise.reject(Object.assign(new Error(`ENOSPC: failed write ${failed}`), { code: 'ENOSPC' }));
    }
    return original.call(this, from, to);
  });
  return () => failed;
}

test('a new record that could not be completed is closed, and a waiting message continues under a complete one', async t => {
  const { first, second, lease, send, created } = await expiredSessionWithBusyPath(['b.ts', 'b.ts']);
  try {
    const projectInstructionsHash = 'a'.repeat(64);
    for (const task of [first, second]) editRecord(task.taskHandle, record => Object.assign(record, { projectInstructionsHash }));
    const failed = failWritesAfterCreation(t, 1);
    let records;
    // The first message creates the record, the second one waits for it.
    const [creator, waiting] = await Promise.allSettled([
      send(first, approve.askConsent),
      send(second, async () => {
        records = created().map(storedRecord);
        return { approved: true, remember: false };
      }),
    ]);
    assert.equal(failed(), 1);
    assert.match(String(creator.reason), /ENOSPC: failed write 1/);
    assert.equal(waiting.status, 'fulfilled', String(waiting.reason));
    const task = await finished(waiting.value.structuredContent.taskHandle);
    assert.equal(task.state, 'completed');
    // Read at the consent form: the turn itself changes the record.
    const used = records.find(record => record.sessionHandle === task.sessionHandle);
    assert.equal(used.model, MODEL);
    assert.equal(used.projectInstructionsHash, projectInstructionsHash);
    assert.equal(used.threadId, first.nativeSessionId);
    assert.deepEqual(
      records.filter(record => record !== used).map(record => record.state),
      ['closed'],
    );
  } finally {
    await lease.release();
  }
});

test('a message whose new record can be neither completed nor closed is refused with the first error', async t => {
  const { first, lease, send } = await expiredSessionWithBusyPath(['b.ts', 'b.ts']);
  try {
    const failed = failWritesAfterCreation(t, 2);
    await assert.rejects(send(first, approve.askConsent), /ENOSPC: failed write 1/);
    assert.equal(failed(), 2, 'the close was tried');
  } finally {
    await lease.release();
  }
});

test('a turn ending SESSION_INVALID invalidates its session and a second send to that failed task seeds', async () => {
  const repo = fixtureRepo();
  const first = await handleDelegate(REQUEST, repo, null, null, approve);
  const t1 = await finished(first.structuredContent.taskHandle);

  // First send tries to resume the native thread and gets SESSION_INVALID from the CLI.
  process.env.CODEX_FIXTURE_MODE = 'invalid-session';
  const second = await handleSession({ action: 'send', task_handle: t1.taskHandle, message: 'First send' }, repo, approve);
  const t2 = await finished(second.structuredContent.taskHandle);
  assert.equal(t2.state, 'failed');
  assert.equal(getSession(t1.sessionHandle, { workspace: repo }), null, 'session was invalidated');

  // Second send targets t2 and seeds a fresh session.
  delete process.env.CODEX_FIXTURE_MODE;
  const third = await handleSession({ action: 'send', task_handle: t2.taskHandle, message: 'Second send seeds' }, repo, approve);
  const t3 = await finished(third.structuredContent.taskHandle);
  assert.equal(t3.state, 'completed');
  assert.notEqual(t3.sessionHandle, t1.sessionHandle);
  const capture = readCapture();
  assert.match(capture.prompt, /Implement feature alpha in a\.ts/);
  assert.match(capture.prompt, /First send/);
  assert.match(capture.prompt, /Second send seeds/);
});

test('a real rate_limited turn stores resumeAfter on the session, keeps it across sweep and failed pre-backend starts, bounds to 8 days, and ignores malformed values', async () => {
  const repo = fixtureRepo();
  const now = Date.now();
  const resetFuture = new Date(now + 4 * 3600 * 1000).toISOString();
  process.env.CODEX_FIXTURE_MODE = 'rate';
  process.env.CODEX_FIXTURE_RATE_MESSAGE = `Usage limit reached. Limit resets at ${resetFuture}.`;

  // 1. End-to-end: real rate_limited turn writes resumeAfter on the session record via controller.
  const first = await handleDelegate(REQUEST, repo, null, null, approve);
  const t1 = await finished(first.structuredContent.taskHandle);
  assert.equal(t1.state, 'rate_limited');
  assert.equal(t1.resumeAfter, resetFuture);
  const sessFile = getSessionFilePath(t1.sessionHandle);
  const sessAfterTurn = getSession(t1.sessionHandle, { workspace: repo });
  assert.equal(sessAfterTurn?.resumeAfter, resetFuture, 'real rate_limited turn persisted resumeAfter on session');

  // 2. Backdating lastUsedAt by 6h (>2h TTL) keeps the session readable and unpruned while before resumeAfter + TTL.
  const sixHoursAgo = new Date(now - 6 * 3600 * 1000).toISOString();
  const rawSess = JSON.parse(fs.readFileSync(sessFile, 'utf8'));
  rawSess.lastUsedAt = sixHoursAgo;
  fs.writeFileSync(sessFile, JSON.stringify(rawSess));
  assert.ok(getSession(t1.sessionHandle, { workspace: repo }), 'alive before resumeAfter despite >2h idle');
  await pruneExpiredSessions(true);
  assert.ok(fs.existsSync(sessFile), 'sweep keeps rate-limited session before resumeAfter');

  // 3. A start that fails after acquiring the session turn but before the backend runs (e.g. cancelled
  //    in onTurnStart / simulateRegistrationFault) preserves resumeAfter on the session.
  const { executeTask } = require('../../../src/execution/controller.ts');
  delete process.env.CODEX_FIXTURE_MODE;
  delete process.env.CODEX_FIXTURE_RATE_MESSAGE;
  await assert.rejects(
    executeTask('Check', 'Check', { backend: 'codex', model: MODEL, session_handle: t1.sessionHandle }, repo, null, null, {
      ...approve,
      role: 'delegate',
      simulateRegistrationFault: () => {
        throw new Error('simulated pre-backend failure');
      },
    }),
    /simulated pre-backend failure/,
  );
  assert.equal(
    getSession(t1.sessionHandle, { workspace: repo })?.resumeAfter,
    resetFuture,
    'pre-backend failure preserves resumeAfter on the session',
  );

  // 4. Within normal TTL (1h) after resumeAfter -> still kept; past normal TTL (3h) after resumeAfter -> expired & swept.
  const afterReset = await createSession('codex', repo, '11111111-aaaa-bbbb-cccc-123456789012', 'workspace-write', 'delegate');
  const afterFile = getSessionFilePath(afterReset.sessionHandle);
  const afterRec = JSON.parse(fs.readFileSync(afterFile, 'utf8'));
  afterRec.lastUsedAt = sixHoursAgo;
  afterRec.resumeAfter = new Date(now - 60 * 60 * 1000).toISOString();
  fs.writeFileSync(afterFile, JSON.stringify(afterRec));
  assert.ok(getSession(afterReset.sessionHandle, { workspace: repo }), 'alive within normal TTL after resumeAfter');
  await pruneExpiredSessions(true);
  assert.ok(fs.existsSync(afterFile), 'sweep keeps session within normal TTL after resumeAfter');

  afterRec.resumeAfter = new Date(now - 3 * 3600 * 1000).toISOString();
  fs.writeFileSync(afterFile, JSON.stringify(afterRec));
  assert.equal(getSession(afterReset.sessionHandle, { workspace: repo }), null, 'expired after resumeAfter + normal TTL');
  await pruneExpiredSessions(true);
  assert.equal(fs.existsSync(afterFile), false, 'sweep removes session after resumeAfter + normal TTL');

  // 5. Implausibly far resumeAfter (1 year in the future) is bounded to 8 days past lastUsedAt + normal TTL.
  const far = await createSession('codex', repo, '11111111-aaaa-bbbb-cccc-123456789012', 'workspace-write', 'delegate');
  const farFile = getSessionFilePath(far.sessionHandle);
  const farRec = JSON.parse(fs.readFileSync(farFile, 'utf8'));
  farRec.lastUsedAt = new Date(now - MAX_RATE_LIMIT_RESUME_MS - 3 * 3600 * 1000).toISOString();
  farRec.resumeAfter = new Date(now + 365 * 24 * 3600 * 1000).toISOString();
  fs.writeFileSync(farFile, JSON.stringify(farRec));
  assert.equal(getSession(far.sessionHandle, { workspace: repo }), null, '8-day cap expires implausibly far resumeAfter');
  await pruneExpiredSessions(true);
  assert.equal(fs.existsSync(farFile), false, 'sweep removes session past 8-day cap + normal TTL');

  // 6. Malformed resumeAfter in a session file is dropped instead of making the session unreadable.
  const malformed = await createSession('codex', repo, '11111111-aaaa-bbbb-cccc-123456789012', 'workspace-write', 'delegate');
  const malformedFile = getSessionFilePath(malformed.sessionHandle);
  const malformedRec = JSON.parse(fs.readFileSync(malformedFile, 'utf8'));
  malformedRec.resumeAfter = 'not-a-valid-iso-date';
  fs.writeFileSync(malformedFile, JSON.stringify(malformedRec));
  const parsed = getSession(malformed.sessionHandle, { workspace: repo });
  assert.ok(parsed, 'session with malformed resumeAfter remains readable');
  assert.equal(parsed.resumeAfter, undefined, 'malformed resumeAfter field is dropped');
});

test('a task that ran on a configured model the CLI does not list is seeded on that model', async () => {
  const repo = fixtureRepo();
  const hidden = 'gpt-internal';
  fs.writeFileSync(process.env.CODEX_CONFIG_PATH, `model = "${hidden}"\n`);
  await saveConfig({
    defaultBackend: 'codex',
    routing: { strategy: 'fixed', allowedBackends: ['codex'] },
    governance: { models: { allow: [hidden], ask: [], deny: [] } },
  });
  try {
    const first = await handleDelegate({ task: 'Run on the configured model', backend: 'codex' }, repo, null, null, approve);
    const t1 = await finished(first.structuredContent.taskHandle);
    assert.equal(t1.model, hidden);
    await closeSession(t1.sessionHandle, repo);
    const sent = await handleSession({ action: 'send', task_handle: t1.taskHandle, message: 'Go on' }, repo, approve);
    const t2 = await finished(sent.structuredContent.taskHandle);
    assert.equal(t2.state, 'completed');
    assert.equal(t2.model, hidden);

    // The model rules still apply to the recorded model.
    await saveConfig({
      defaultBackend: 'codex',
      routing: { strategy: 'fixed', allowedBackends: ['codex'] },
      governance: { models: { allow: [], ask: [], deny: [hidden] } },
    });
    await assert.rejects(handleSession({ action: 'send', task_handle: t2.taskHandle, message: 'Again' }, repo, approve), {
      code: 'POLICY_DENIED',
    });
  } finally {
    fs.rmSync(process.env.CODEX_CONFIG_PATH, { force: true });
  }
});

test('a repeated limit without a reset time keeps the known one on the new task', async () => {
  const repo = fixtureRepo();
  const reset = new Date(Date.now() + 5 * 3600 * 1000).toISOString();
  process.env.CODEX_FIXTURE_MODE = 'rate';
  process.env.CODEX_FIXTURE_RATE_MESSAGE = `Usage limit reached. Limit resets at ${reset}.`;
  const first = await handleDelegate(REQUEST, repo, null, null, approve);
  const t1 = await finished(first.structuredContent.taskHandle);
  process.env.CODEX_FIXTURE_RATE_MESSAGE = 'Usage limit reached.';
  const sent = await handleSession({ action: 'send', task_handle: t1.taskHandle, message: 'continue' }, repo, approve);
  const t2 = await finished(sent.structuredContent.taskHandle);
  assert.equal(t2.state, 'rate_limited');
  assert.equal(Date.parse(t2.resumeAfter), Date.parse(reset));
  assert.equal(getSession(t2.sessionHandle, { workspace: repo }).resumeAfter, t2.resumeAfter);

  // A reset time that has passed says nothing about the new limit.
  const sessionFile = getSessionFilePath(t2.sessionHandle);
  const record = JSON.parse(fs.readFileSync(sessionFile, 'utf8'));
  fs.writeFileSync(sessionFile, JSON.stringify({ ...record, resumeAfter: new Date(Date.now() - 60_000).toISOString() }));
  const later = await handleSession({ action: 'send', task_handle: t2.taskHandle, message: 'continue' }, repo, approve);
  const t3 = await finished(later.structuredContent.taskHandle);
  assert.equal(t3.state, 'rate_limited');
  assert.equal(t3.resumeAfter, undefined);
  assert.equal(getSession(t3.sessionHandle, { workspace: repo }).resumeAfter, undefined);
});

test('two concurrent sends start one turn; a repeated request_id returns the same task even across a switch to a seed', async () => {
  const repo = fixtureRepo();
  const first = await handleDelegate(REQUEST, repo, null, null, approve);
  const t1 = await finished(first.structuredContent.taskHandle);

  // Two concurrent sends without request_id -> exactly one succeeds, the other is refused naming the newer task.
  const [r1, r2] = await Promise.allSettled([
    handleSession({ action: 'send', task_handle: t1.taskHandle, message: 'Concurrent A' }, repo, approve),
    handleSession({ action: 'send', task_handle: t1.taskHandle, message: 'Concurrent B' }, repo, approve),
  ]);
  const fulfilled = [r1, r2].filter(r => r.status === 'fulfilled');
  const rejected = [r1, r2].filter(r => r.status === 'rejected');
  assert.equal(fulfilled.length, 1, 'exactly one concurrent send succeeds');
  assert.equal(rejected.length, 1, 'the second concurrent send is refused');
  const winnerHandle = fulfilled[0].value.structuredContent.taskHandle;
  assert.equal(rejected[0].reason.code, 'SESSION_BUSY');
  assert.match(rejected[0].reason.message, new RegExp(winnerHandle));
  const winner = await finished(winnerHandle);

  // Repeated request_id on winner: first call continues session, then close session (repeat would seed),
  // repeat still returns the exact same task!
  const sent = await handleSession(
    { action: 'send', task_handle: winner.taskHandle, message: 'Idempotent follow-up', request_id: 'send-req-1' },
    repo,
    approve,
  );
  const sentDone = await finished(sent.structuredContent.taskHandle);
  assert.equal(sentDone.sessionHandle, winner.sessionHandle);

  await closeSession(winner.sessionHandle, repo);
  assert.equal(getSession(winner.sessionHandle, { workspace: repo }), null);

  const repeated = await handleSession(
    { action: 'send', task_handle: winner.taskHandle, message: 'Idempotent follow-up', request_id: 'send-req-1' },
    repo,
    approve,
  );
  assert.equal(repeated.structuredContent.taskHandle, sentDone.taskHandle);
  assert.equal(repeated.structuredContent.continues, winner.taskHandle);
  assert.match(repeated.content[0].text, /already finished/);

  // Same request_id with a different message is refused.
  await assert.rejects(
    handleSession(
      { action: 'send', task_handle: winner.taskHandle, message: 'Different message', request_id: 'send-req-1' },
      repo,
      approve,
    ),
    err => err.code === 'INPUT_LIMIT' && /already used/.test(err.message),
  );
});

test('a consent refusal starts nothing and leaves the previous task unchanged so a later send still works', async () => {
  const repo = fixtureRepo();
  const first = await handleDelegate(REQUEST, repo, null, null, approve);
  const t1 = await finished(first.structuredContent.taskHandle);

  // Require consent for MODEL, then decline it.
  await saveConfig({
    defaultBackend: 'codex',
    routing: { strategy: 'fixed', allowedBackends: ['codex'] },
    governance: { models: { allow: [], ask: [MODEL], deny: [] } },
  });
  await assert.rejects(
    handleSession({ action: 'send', task_handle: t1.taskHandle, message: 'Needs approval' }, repo, {
      askConsent: async () => ({ approved: false, remember: false }),
    }),
    err => err.code === 'POLICY_DENIED',
  );
  assert.equal(readTask(t1.taskHandle).continuedBy, undefined, 'continuedBy was rolled back after consent refusal');

  // Approving on a later send succeeds.
  const second = await handleSession({ action: 'send', task_handle: t1.taskHandle, message: 'Now approved' }, repo, approve);
  const t2 = await finished(second.structuredContent.taskHandle);
  assert.equal(t2.state, 'completed');
  assert.equal(readTask(t1.taskHandle).continuedBy, t2.taskHandle);
});

test('review task, running task, unknown handle, another workspace, empty message, oversized message and old records give the documented answers', async () => {
  const repo = fixtureRepo();
  const otherRepo = fixtureRepo();

  // 1. review task -> refused naming session_handle to pass to review
  const reviewHandle = createTaskHandle();
  const reviewSession = await createSession('codex', repo, '11111111-aaaa-bbbb-cccc-123456789012', 'read-only', 'review');
  await writeTask({
    schemaVersion: 1,
    taskHandle: reviewHandle,
    state: 'completed',
    role: 'review',
    workspace: repo,
    sessionHandle: reviewSession.sessionHandle,
    backend: 'codex',
    model: MODEL,
    serverPid: process.pid,
    startedAt: new Date().toISOString(),
    finishedAt: new Date().toISOString(),
  });
  await assert.rejects(
    handleSession({ action: 'send', task_handle: reviewHandle, message: 'Check more' }, repo, approve),
    err =>
      err.code === 'INPUT_LIMIT' && err.message.includes('review') && err.message.includes(`session_handle=${reviewSession.sessionHandle}`),
  );

  // 2. running task in this server -> queues the message on the same task; cancel stops before it runs
  process.env.CODEX_FIXTURE_MODE = 'interruptible';
  const running = await handleDelegate(REQUEST, repo, null, null, approve);
  const queued = await handleSession(
    { action: 'send', task_handle: running.structuredContent.taskHandle, message: 'Steer it' },
    repo,
    approve,
  );
  assert.equal(queued.structuredContent.taskHandle, running.structuredContent.taskHandle);
  assert.equal(queued.structuredContent.delivery, 'queued');
  assert.match(queued.content[0].text, /delivery: queued/);
  await handleCancelSession({ task_handle: running.structuredContent.taskHandle, workspace_path: repo });
  const ended = await finished(running.structuredContent.taskHandle);
  assert.equal(ended.state, 'cancelled');
  assert.match(ended.result.text, /Message not delivered.*Steer it/);
  delete process.env.CODEX_FIXTURE_MODE;

  // 3. unknown handle
  const unknownHandle = `task_${'0'.repeat(32)}`;
  await assert.rejects(
    handleSession({ action: 'send', task_handle: unknownHandle, message: 'Hello' }, repo, approve),
    err => err.code === 'SESSION_INVALID' && /No task/.test(err.message),
  );

  // 4. another workspace
  await assert.rejects(
    handleSession({ action: 'send', task_handle: ended.taskHandle, message: 'Hello' }, otherRepo, approve),
    err => err.code === 'SESSION_INVALID' && /another workspace/i.test(err.message),
  );

  // 5. empty message
  await assert.rejects(
    handleSession({ action: 'send', task_handle: ended.taskHandle, message: '   ' }, repo, approve),
    err => err.code === 'INPUT_LIMIT' && /message/.test(err.message),
  );

  // 6. oversized message and oversized chain are refused instead of cut
  await assert.rejects(
    handleSession({ action: 'send', task_handle: ended.taskHandle, message: 'x'.repeat(MAX_TASK_MESSAGE_BYTES + 1) }, repo, approve),
    err => err.code === 'INPUT_LIMIT' && /byte limit/.test(err.message),
  );
  const bigChainHandle = createTaskHandle();
  await writeTask({
    ...ended,
    taskHandle: bigChainHandle,
    originalTask: 'x'.repeat(MAX_STORED_TASK_CHAIN_BYTES - 10),
    messages: [],
  });
  await assert.rejects(
    handleSession({ action: 'send', task_handle: bigChainHandle, message: 'y'.repeat(20) }, repo, approve),
    err => err.code === 'INPUT_LIMIT' && /byte limit/.test(err.message),
  );

  // 7. old record (no loop field, no originalTask):
  //    a) with live session -> continues with warning about unknown loop
  const liveOldSession = await createSession('codex', repo, '11111111-aaaa-bbbb-cccc-123456789012', 'workspace-write', 'delegate');
  const oldLiveHandle = createTaskHandle();
  await writeTask({
    schemaVersion: 1,
    taskHandle: oldLiveHandle,
    state: 'completed',
    workspace: repo,
    sessionHandle: liveOldSession.sessionHandle,
    backend: 'codex',
    model: MODEL,
    serverPid: process.pid,
    startedAt: new Date().toISOString(),
    finishedAt: new Date().toISOString(),
  });
  const oldContinued = await handleSession({ action: 'send', task_handle: oldLiveHandle, message: 'Continue old record' }, repo, approve);
  assert.match(oldContinued.content[0].text, /does not say whether loop was enabled/i);
  assert.ok(oldContinued.structuredContent.warnings.some(w => /loop/i.test(w)));
  await finished(oldContinued.structuredContent.taskHandle);

  //    b) with closed session (needs seed) and no originalTask -> refused clearly
  const oldClosedHandle = createTaskHandle();
  await writeTask({
    schemaVersion: 1,
    taskHandle: oldClosedHandle,
    state: 'completed',
    workspace: repo,
    sessionHandle: 'syn_sess_000000000000000000000000',
    backend: 'codex',
    model: MODEL,
    serverPid: process.pid,
    startedAt: new Date().toISOString(),
    finishedAt: new Date().toISOString(),
  });
  await assert.rejects(
    handleSession({ action: 'send', task_handle: oldClosedHandle, message: 'Need seed' }, repo, approve),
    err => err.code === 'SESSION_INVALID' && /no stored task text/i.test(err.message),
  );
});

test('action task does not return stored task text or follow-up messages', async () => {
  const repo = fixtureRepo();
  const secretTask = 'SECRET_ORIGINAL_TASK_TEXT_DO_NOT_LEAK';
  const secretMsg = 'SECRET_FOLLOWUP_MESSAGE_DO_NOT_LEAK';
  const first = await handleDelegate({ ...REQUEST, task: secretTask }, repo, null, null, approve);
  const t1 = await finished(first.structuredContent.taskHandle);
  const second = await handleSession({ action: 'send', task_handle: t1.taskHandle, message: secretMsg }, repo, approve);
  const t2 = await finished(second.structuredContent.taskHandle);

  // Stored on disk for continuation/seeding...
  assert.equal(t2.originalTask, secretTask);
  assert.deepEqual(t2.messages, [secretMsg]);

  // ...but stripped from action "task".
  const read = await handleSession({ action: 'task', task_handle: t2.taskHandle }, repo);
  assert.equal('originalTask' in read.structuredContent, false);
  assert.equal('messages' in read.structuredContent, false);
  assert.doesNotMatch(JSON.stringify(read.structuredContent), /SECRET_ORIGINAL_TASK_TEXT_DO_NOT_LEAK/);
  assert.doesNotMatch(JSON.stringify(read.structuredContent), /SECRET_FOLLOWUP_MESSAGE_DO_NOT_LEAK/);
  assert.equal(read.structuredContent.continues, t1.taskHandle);
  assert.match(read.content[0].text, new RegExp(`continues: ${t1.taskHandle}`));
});

test('pruned root starts a new root with a warning; cancelled root refuses', async () => {
  const repo = fixtureRepo();
  const first = await handleDelegate(REQUEST, repo, null, null, approve);
  const t1 = await finished(first.structuredContent.taskHandle);

  // Delete the root file to simulate pruning.
  const rootFile = path.join(process.env.coagent8_DIR, 'delegations', 'roots', `${t1.rootHandle}.json`);
  fs.rmSync(rootFile, { force: true });
  assert.equal(readRoot(t1.rootHandle), null);

  const afterPrune = await handleSession(
    { action: 'send', task_handle: t1.taskHandle, message: 'Continue after root prune' },
    repo,
    approve,
  );
  const t2 = await finished(afterPrune.structuredContent.taskHandle);
  assert.notEqual(t2.rootHandle, t1.rootHandle, 'started a new root');
  assert.match(afterPrune.content[0].text, /pruned.*new root/i);

  // Cancel the new root -> send refuses with ABORTED and leaves t2 unchanged.
  await cancelRoot(t2.rootHandle);
  await assert.rejects(
    handleSession({ action: 'send', task_handle: t2.taskHandle, message: 'Should fail on cancelled root' }, repo, approve),
    err => err.code === 'ABORTED' && /cancelled/i.test(err.message),
  );
  assert.equal(readTask(t2.taskHandle).continuedBy, undefined);
});

test('MCP server gives session action send execution setup and refuses a deleted workspace while keeping list working', async () => {
  const repo = fixtureRepo();
  const first = await handleDelegate(REQUEST, repo, null, null, approve);
  const t1 = await finished(first.structuredContent.taskHandle);

  const server = createServer();
  const call = server._requestHandlers.get('tools/call');

  // 1. Send succeeds via MCP server with execution setup.
  const sent = await call(
    {
      method: 'tools/call',
      params: { name: 'session', arguments: { action: 'send', task_handle: t1.taskHandle, message: 'Via server', workspace_path: repo } },
    },
    { signal: new AbortController().signal },
  );
  assert.equal(sent.isError, undefined, sent.content[0].text);
  assert.equal(sent.structuredContent.continues, t1.taskHandle);
  const continued = await finished(sent.structuredContent.taskHandle);
  assert.equal(continued.timeoutBound, 'async_default');

  // The recorded timeout holds also above the default of an asynchronous call.
  await writeTask({ ...continued, requestedTimeoutMs: 7_200_000 });
  const long = await call(
    {
      method: 'tools/call',
      params: {
        name: 'session',
        arguments: { action: 'send', task_handle: continued.taskHandle, message: 'Longer', workspace_path: repo },
      },
    },
    { signal: new AbortController().signal },
  );
  assert.ok(long.structuredContent.timeoutMs > 7_000_000, String(long.structuredContent.timeoutMs));
  assert.equal(long.structuredContent.timeoutBound, 'timeout_ms');
  await finished(long.structuredContent.taskHandle);
  // A limit lowered since cuts it: the caller of `send` has no other way to change it.
  await saveConfig({ ...loadConfig(), limits: { asyncDefaultMs: 600_000, asyncMaxMs: 1_200_000 } });
  const cut = await call(
    {
      method: 'tools/call',
      params: {
        name: 'session',
        arguments: { action: 'send', task_handle: ` ${long.structuredContent.taskHandle} `, message: 'Shorter', workspace_path: repo },
      },
    },
    { signal: new AbortController().signal },
  );
  assert.ok(cut.structuredContent?.timeoutMs <= 1_200_000 && cut.structuredContent.timeoutMs > 1_100_000, cut.content[0].text);
  await finished(cut.structuredContent.taskHandle);

  // 2. Deleted workspace is refused for action "send", while action "list" still works.
  const deletedDir = path.join(tempDir, 'deleted-workspace');
  const sendDeleted = await call(
    {
      method: 'tools/call',
      params: {
        name: 'session',
        arguments: { action: 'send', task_handle: t1.taskHandle, message: 'Deleted', workspace_path: deletedDir },
      },
    },
    { signal: new AbortController().signal },
  );
  assert.equal(sendDeleted.isError, true);
  assert.match(sendDeleted.content[0].text, /does not exist/i);

  const listDeleted = await call(
    {
      method: 'tools/call',
      params: { name: 'session', arguments: { action: 'list', workspace_path: deletedDir } },
    },
    { signal: new AbortController().signal },
  );
  assert.equal(listDeleted.isError, undefined);
});

test('continuedBy crash window allows dead-owner and released-claim takeover, blocks live foreign claims, and hides claimer pid in action task', async () => {
  const repo = fixtureRepo();
  const first = await handleDelegate(REQUEST, repo, null, null, approve);
  const t1 = await finished(first.structuredContent.taskHandle);

  // 1. Live foreign process holds continuedBy without a successor record -> refused naming successor.
  const sleeper = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { stdio: 'ignore', windowsHide: true });
  try {
    const foreignSuccessor = createTaskHandle();
    await writeTask({
      ...t1,
      continuedBy: foreignSuccessor,
      continuedByPid: sleeper.pid,
    });

    // Action "task" hides internal continuedByPid / continuedByIdentity fields.
    const inspected = await handleSession({ action: 'task', task_handle: t1.taskHandle }, repo);
    assert.equal('continuedByPid' in inspected.structuredContent, false);
    assert.equal('continuedByIdentity' in inspected.structuredContent, false);
    assert.equal(inspected.structuredContent.continuedBy, foreignSuccessor);
    assert.doesNotMatch(inspected.content[0].text, /continuedByPid/);

    await assert.rejects(
      handleSession({ action: 'send', task_handle: t1.taskHandle, message: 'Blocked by live foreign claim' }, repo, approve),
      err => err.code === 'SESSION_BUSY' && err.message.includes(foreignSuccessor),
    );
  } finally {
    sleeper.kill();
  }

  // 2. Crashed server left continuedBy with dead PID and no successor record -> retry with the SAME request_id takes over!
  const retryReqId = 'crash-window-retry-1';
  const expectedHandle = createTaskHandle(`${repo}\n${retryReqId}`);
  await writeTask({
    ...t1,
    continuedBy: expectedHandle,
    continuedByPid: 999999,
    continuedByIdentity: 'dead-server-identity',
  });
  const recovered = await handleSession(
    { action: 'send', task_handle: t1.taskHandle, message: 'Recover after crash', request_id: retryReqId },
    repo,
    approve,
  );
  assert.equal(recovered.structuredContent.taskHandle, expectedHandle);
  const t2 = await finished(expectedHandle);
  assert.equal(t2.state, 'completed');
  assert.equal(readTask(t1.taskHandle).continuedBy, expectedHandle);

  // 3. Released in-process claim (e.g. rollback write failed leaving continuedByPid === process.pid on disk
  //    while no successor record exists and no in-flight claim is active) -> takeover succeeds!
  const orphanHandle = createTaskHandle();
  await writeTask({
    ...t2,
    continuedBy: orphanHandle,
    continuedByPid: process.pid,
  });
  const retried = await handleSession({ action: 'send', task_handle: t2.taskHandle, message: 'Take over stale own claim' }, repo, approve);
  const t3 = await finished(retried.structuredContent.taskHandle);
  assert.equal(t3.state, 'completed');
  assert.equal(readTask(t2.taskHandle).continuedBy, t3.taskHandle);
});

test('continuing in the native session restores the task model and effort even when the session changed, and does not inherit a later session effort', async () => {
  const repo = fixtureRepo();
  await saveConfig({
    defaultBackend: 'codex',
    rootLimits: {},
    routing: { strategy: 'fixed', allowedBackends: ['codex'] },
    governance: { models: { allow: [MODEL, 'gpt-6-astra'], ask: [], deny: [] } },
  });

  // 1. Task recorded with MODEL + effort "high"; session later overwritten with different model and effort "low".
  const first = await handleDelegate({ ...REQUEST, reasoning_effort: 'high' }, repo, null, null, approve);
  const t1 = await finished(first.structuredContent.taskHandle);
  await updateSession(t1.sessionHandle, { model: 'gpt-6-astra', reasoningEffort: 'low' });

  const cont1 = await handleSession(
    { action: 'send', task_handle: t1.taskHandle, message: 'Keep task model and high effort' },
    repo,
    approve,
  );
  const t2 = await finished(cont1.structuredContent.taskHandle);
  assert.equal(t2.model, MODEL);
  assert.equal(t2.reasoningEffort, 'high');
  const cap1 = readCapture();
  const resume1 = cap1.records.find(r => r.method === 'thread/resume');
  assert.equal(resume1.params.model, MODEL, 'passed task model instead of session model');
  assert.equal(cap1.records.find(r => r.method === 'turn/start').params.effort, 'high', 'passed task effort instead of session effort');

  // 2. Task recorded with MODEL + NO explicit effort; session later gets effort "high" -> send does NOT inherit "high".
  const repo2 = fixtureRepo();
  const noEffort = await handleDelegate(REQUEST, repo2, null, null, approve);
  const u1 = await finished(noEffort.structuredContent.taskHandle);
  assert.equal(u1.reasoningEffort, undefined);
  await updateSession(u1.sessionHandle, { model: 'gpt-6.1-sol-2026-10-01', reasoningEffort: 'high' });

  const cont2 = await handleSession({ action: 'send', task_handle: u1.taskHandle, message: 'Keep no explicit effort' }, repo2, approve);
  const u2 = await finished(cont2.structuredContent.taskHandle);
  assert.equal(u2.model, MODEL, 'restored requested catalog model over resolved session model');
  assert.equal(u2.reasoningEffort, undefined, 'did not inherit later session effort');
  const cap2 = readCapture();
  assert.equal(
    cap2.records.find(r => r.method === 'turn/start').params.effort,
    'low',
    'used Codex default effort instead of inheriting later session high effort',
  );
});

test('pruneTasks keeps a rate_limited task record until bounded resumeAfter plus the session idle lifetime', async () => {
  const repo = fixtureRepo();
  const finishedAtMs = Date.UTC(2026, 0, 1, 0, 0, 0);
  const handle = createTaskHandle();
  const resumeAtMs = finishedAtMs + 7.5 * 24 * 3600 * 1000;
  const limited = {
    state: 'rate_limited',
    workspace: repo,
    startedAt: new Date(finishedAtMs - 1000).toISOString(),
    finishedAt: new Date(finishedAtMs).toISOString(),
  };
  storeRecord(handle, taskRecord({ ...limited, taskHandle: handle, resumeAfter: new Date(resumeAtMs).toISOString() }));
  const file = recordFile(handle);
  const mtime = new Date(finishedAtMs);
  fs.utimesSync(file, mtime, mtime);

  // At 7.2 days (past 7-day TASK_RETENTION_MS, before resumeAfter): kept!
  await pruneTasks(finishedAtMs + 7.2 * 24 * 3600 * 1000);
  assert.ok(fs.existsSync(file), 'kept past 7 days before resumeAfter');

  // At resumeAfter + 1h (within DEFAULT_SESSION_TTL_MS): still kept!
  await pruneTasks(resumeAtMs + DEFAULT_SESSION_TTL_MS / 2);
  assert.ok(fs.existsSync(file), 'kept within session idle lifetime after resumeAfter');

  // Past resumeAfter + DEFAULT_SESSION_TTL_MS: pruned!
  await pruneTasks(resumeAtMs + DEFAULT_SESSION_TTL_MS + 1000);
  assert.equal(fs.existsSync(file), false, 'pruned once past resumeAfter + session idle lifetime');

  // Implausibly far resumeAfter (1 year out) is capped at MAX_RATE_LIMIT_RESUME_MS + DEFAULT_SESSION_TTL_MS.
  const farHandle = createTaskHandle();
  const farResume = new Date(finishedAtMs + 365 * 24 * 3600 * 1000).toISOString();
  storeRecord(farHandle, taskRecord({ ...limited, taskHandle: farHandle, resumeAfter: farResume }));
  const farFile = recordFile(farHandle);
  fs.utimesSync(farFile, mtime, mtime);
  await pruneTasks(finishedAtMs + MAX_RATE_LIMIT_RESUME_MS + DEFAULT_SESSION_TTL_MS + 1000);
  assert.equal(fs.existsSync(farFile), false, 'pruned past 8-day cap + session idle lifetime');
});

test('session close with delete_history strips stored task text and messages, including when coagent8_HISTORY=off', async () => {
  const savedHistory = process.env.coagent8_HISTORY;
  try {
    for (const historyMode of [undefined, 'off']) {
      if (historyMode === undefined) delete process.env.coagent8_HISTORY;
      else process.env.coagent8_HISTORY = historyMode;

      const repo = fixtureRepo();
      const first = await handleDelegate({ ...REQUEST, task: `Task text (${historyMode ?? 'on'})` }, repo, null, null, approve);
      const t1 = await finished(first.structuredContent.taskHandle);
      const second = await handleSession({ action: 'send', task_handle: t1.taskHandle, message: 'Follow-up text' }, repo, approve);
      const t2 = await finished(second.structuredContent.taskHandle);
      assert.ok(readTask(t1.taskHandle).originalTask, `task text stored with history=${historyMode ?? 'on'}`);
      assert.deepEqual(readTask(t2.taskHandle).messages, ['Follow-up text']);

      await handleSession({ action: 'close', session_handle: t1.sessionHandle, delete_history: true }, repo);

      assert.equal(readTask(t1.taskHandle).originalTask, undefined, `t1 originalTask stripped (history=${historyMode ?? 'on'})`);
      assert.equal(readTask(t2.taskHandle).originalTask, undefined, `t2 originalTask stripped (history=${historyMode ?? 'on'})`);
      assert.equal(readTask(t2.taskHandle).messages, undefined, `t2 messages stripped (history=${historyMode ?? 'on'})`);

      // A later send cannot seed because stored task text was stripped.
      await assert.rejects(
        handleSession({ action: 'send', task_handle: t2.taskHandle, message: 'Try seeding after delete' }, repo, approve),
        err => err.code === 'SESSION_INVALID' && /no stored task text/i.test(err.message),
      );
    }
  } finally {
    if (savedHistory === undefined) delete process.env.coagent8_HISTORY;
    else process.env.coagent8_HISTORY = savedHistory;
  }
});

test('the 256 KiB task text limit applies only to async delegate, not sync delegate', async () => {
  const repo = fixtureRepo();
  const oversized = 'x'.repeat(MAX_STORED_TASK_BYTES + 1);
  await assert.rejects(
    handleDelegate({ ...REQUEST, task: oversized, mode: 'async' }, repo, null, null, approve),
    err => err.code === 'INPUT_LIMIT' && /byte limit/.test(err.message),
  );
  const syncResult = await handleDelegate({ ...REQUEST, task: oversized, mode: 'sync' }, repo, null, null, approve);
  assert.equal(syncResult.isError, false, 'sync delegate does not enforce the async stored-task limit');
});

test('async delegate with session_handle carries over originalTask and messages, handles no earlier record and too-long chains, and does not set continues/continuedBy', async () => {
  // 1. Carried over and seeded with the true original task.
  {
    const repo = fixtureRepo();
    const first = await handleDelegate({ ...REQUEST, task: 'True original task alpha' }, repo, null, null, approve);
    const t1 = await finished(first.structuredContent.taskHandle);

    const second = await handleDelegate(
      { ...REQUEST, session_handle: t1.sessionHandle, task: 'Short follow-up beta' },
      repo,
      null,
      null,
      approve,
    );
    const t2 = await finished(second.structuredContent.taskHandle);
    assert.equal(t2.originalTask, 'True original task alpha');
    assert.deepEqual(t2.messages, ['Short follow-up beta']);
    assert.equal(t2.continues, undefined, 'delegate session_handle route does not set continues');
    assert.equal(readTask(t1.taskHandle).continuedBy, undefined, 'delegate session_handle route does not set continuedBy');

    await closeSession(t1.sessionHandle, repo);
    const seeded = await handleSession({ action: 'send', task_handle: t2.taskHandle, message: 'Third step gamma' }, repo, approve);
    const t3 = await finished(seeded.structuredContent.taskHandle);
    assert.equal(t3.state, 'completed');
    const capture = readCapture();
    assert.match(capture.prompt, /True original task alpha/);
    assert.match(capture.prompt, /Short follow-up beta/);
    assert.match(capture.prompt, /Third step gamma/);
  }

  // 2. No earlier task record (e.g. session created by sync delegate or directly): call succeeds with no originalTask;
  //    native send still works, while seeded send is refused.
  {
    const repo = fixtureRepo();
    const orphanSession = await createSession('codex', repo, '11111111-aaaa-bbbb-cccc-123456789012', 'workspace-write', 'delegate');
    const continued = await handleDelegate(
      { ...REQUEST, session_handle: orphanSession.sessionHandle, task: 'Follow-up without earlier record' },
      repo,
      null,
      null,
      approve,
    );
    const t1 = await finished(continued.structuredContent.taskHandle);
    assert.equal(t1.state, 'completed');
    assert.equal(t1.originalTask, undefined);
    assert.deepEqual(t1.messages, ['Follow-up without earlier record']);

    const nativeNext = await handleSession({ action: 'send', task_handle: t1.taskHandle, message: 'Native follow-up' }, repo, approve);
    const t2 = await finished(nativeNext.structuredContent.taskHandle);
    assert.equal(t2.state, 'completed');
    assert.equal(t2.originalTask, undefined);
    assert.deepEqual(t2.messages, ['Follow-up without earlier record', 'Native follow-up']);

    await closeSession(orphanSession.sessionHandle, repo);
    await assert.rejects(
      handleSession({ action: 'send', task_handle: t2.taskHandle, message: 'Seed should refuse' }, repo, approve),
      err => err.code === 'SESSION_INVALID' && /no stored task text/i.test(err.message),
    );
  }

  // 3. Combined text exceeds stored bounds: delegate call still succeeds, stores no originalTask, and later seed refuses.
  {
    const repo = fixtureRepo();
    const first = await handleDelegate({ ...REQUEST, task: 'Base task' }, repo, null, null, approve);
    const t1 = await finished(first.structuredContent.taskHandle);
    // Inflate stored originalTask close to the chain cap so appending the next task exceeds MAX_STORED_TASK_CHAIN_BYTES.
    await writeTask({ ...t1, originalTask: 'a'.repeat(MAX_STORED_TASK_CHAIN_BYTES - 5) });

    const second = await handleDelegate({ ...REQUEST, session_handle: t1.sessionHandle, task: 'b'.repeat(20) }, repo, null, null, approve);
    assert.match(JSON.stringify(second), /task text of this session is not kept with this task/);
    const t2 = await finished(second.structuredContent.taskHandle);
    assert.equal(t2.state, 'completed');
    assert.equal(t2.originalTask, undefined);
    assert.equal(t2.messages, undefined);

    await closeSession(t1.sessionHandle, repo);
    await assert.rejects(
      handleSession({ action: 'send', task_handle: t2.taskHandle, message: 'Seed after overflow' }, repo, approve),
      err => err.code === 'SESSION_INVALID' && /no stored task text/i.test(err.message),
    );
  }
});

test('close with delete_history reports skipped still-running task records, end notes omit task text and messages, and confirmed continuedBy stays final after successor pruning', async () => {
  const repo = fixtureRepo();

  // 1. Session idle while a looped task record is still running: close with delete_history names the skipped task.
  const idleSession = await createSession('codex', repo, '11111111-aaaa-bbbb-cccc-123456789012', 'workspace-write', 'delegate');
  const runningHandle = createTaskHandle();
  await writeTask({
    schemaVersion: 1,
    taskHandle: runningHandle,
    state: 'running',
    role: 'delegate',
    workspace: repo,
    sessionHandle: idleSession.sessionHandle,
    backend: 'codex',
    model: MODEL,
    serverPid: process.pid,
    startedAt: new Date().toISOString(),
    originalTask: 'Still-running loop task text',
    messages: ['In-flight message'],
  });
  const closedReply = await handleSession({ action: 'close', session_handle: idleSession.sessionHandle, delete_history: true }, repo);
  assert.match(closedReply.content[0].text, new RegExp(runningHandle));
  assert.match(closedReply.content[0].text, /cancel/i);
  assert.match(closedReply.content[0].text, /close with delete_history/i);
  assert.equal(readTask(runningHandle).originalTask, 'Still-running loop task text');

  // Once the task finishes, a subsequent close with delete_history removes the stored text cleanly.
  await writeTask({ ...readTask(runningHandle), state: 'completed', finishedAt: new Date().toISOString() });
  const secondClose = await handleSession({ action: 'close', session_handle: idleSession.sessionHandle, delete_history: true }, repo);
  assert.doesNotMatch(secondClose.content[0].text, new RegExp(runningHandle));
  assert.equal(readTask(runningHandle).originalTask, undefined);
  assert.equal(readTask(runningHandle).messages, undefined);

  // 2. End notes never store originalTask or messages.
  const endNoteHandle = createTaskHandle();
  const stored = await writeFinalTask(
    {
      schemaVersion: 1,
      taskHandle: endNoteHandle,
      state: 'completed',
      role: 'delegate',
      nativeSessionId: 'NATIVE_ID_PRIVATE',
      workspace: repo,
      sessionHandle: idleSession.sessionHandle,
      backend: 'codex',
      model: MODEL,
      serverPid: process.pid,
      startedAt: new Date().toISOString(),
      finishedAt: new Date().toISOString(),
      originalTask: 'SECRET_END_NOTE_TASK',
      messages: ['SECRET_END_NOTE_MSG'],
    },
    async () => {
      throw new Error('simulated ENOSPC');
    },
  );
  assert.equal(stored, true);
  const noteFiles = fs.readdirSync(endNotesPath()).filter(name => name.startsWith(endNoteHandle));
  assert.equal(noteFiles.length, 1);
  const noteRaw = fs.readFileSync(path.join(endNotesPath(), noteFiles[0]), 'utf8');
  assert.doesNotMatch(noteRaw, /NATIVE_ID_PRIVATE/);
  assert.doesNotMatch(noteRaw, /SECRET_END_NOTE_TASK/);
  assert.doesNotMatch(noteRaw, /SECRET_END_NOTE_MSG/);

  // A record whose final write failed keeps its text: the end note only answers for the state.
  const notedHandle = createTaskHandle();
  const noted = {
    schemaVersion: 1,
    taskHandle: notedHandle,
    state: 'running',
    role: 'delegate',
    workspace: repo,
    sessionHandle: idleSession.sessionHandle,
    backend: 'codex',
    model: MODEL,
    serverPid: process.pid,
    startedAt: new Date().toISOString(),
    originalTask: 'NOTED_TASK',
    messages: ['NOTED_MESSAGE'],
  };
  await writeTask(noted);
  await writeFinalTask({ ...noted, state: 'completed', finishedAt: new Date().toISOString() }, async () => {
    throw new Error('simulated ENOSPC');
  });
  assert.equal(readTask(notedHandle).state, 'failed', 'a result that could not be stored reads as failed');
  assert.equal(readTask(notedHandle).originalTask, 'NOTED_TASK');
  assert.deepEqual(readTask(notedHandle).messages, ['NOTED_MESSAGE']);
  await handleSession({ action: 'close', session_handle: idleSession.sessionHandle, delete_history: true }, repo);
  const notedRaw = fs.readFileSync(path.join(process.env.coagent8_DIR, 'delegations', `${notedHandle}.json`), 'utf8');
  assert.doesNotMatch(notedRaw, /NOTED_/);
  assert.equal(readTask(notedHandle).originalTask, undefined);

  // 3. Confirmed continuedBy clears continuedByPid/continuedByIdentity once successor exists, so
  //    even if the successor record is later pruned, the predecessor cannot be continued again.
  const first = await handleDelegate(REQUEST, repo, null, null, approve);
  const t1 = await finished(first.structuredContent.taskHandle);
  const second = await handleSession({ action: 'send', task_handle: t1.taskHandle, message: 'Single successor' }, repo, approve);
  const t2 = await finished(second.structuredContent.taskHandle);
  const t1After = readTask(t1.taskHandle);
  assert.equal(t1After.continuedBy, t2.taskHandle);
  assert.equal(t1After.continuedByPid, undefined, 'claimant PID cleared once successor record exists');
  assert.equal(t1After.continuedByIdentity, undefined, 'claimant identity cleared once successor record exists');

  // Delete successor record to simulate pruning before a rate_limited predecessor expires.
  fs.rmSync(path.join(process.env.coagent8_DIR, 'delegations', `${t2.taskHandle}.json`), { force: true });
  assert.equal(readTask(t2.taskHandle), null);
  await assert.rejects(
    handleSession({ action: 'send', task_handle: t1.taskHandle, message: 'Second continuation must fail' }, repo, approve),
    err => err.code === 'SESSION_BUSY' && err.message.includes(t2.taskHandle),
  );
});
