'use strict';

require('../../helpers/open-state.cjs');
const { turnRead } = require('../../helpers/task-case.cjs');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync, spawn } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');

// #330 step 1b: queueing follow-up messages onto a running `delegate` task via `session` action `send`.

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent8-session-send-queue-'));
process.env.coagent8_DIR = path.join(tempDir, 'data');
process.env.coagent8_END_NOTES_DIR = path.join(tempDir, 'notes');
process.env.CODEX_PATH = path.resolve(__dirname, '../../fixtures/codex-cli/codex.cjs');
process.env.CODEX_FIXTURE_CAPTURE = path.join(tempDir, 'capture.json');
process.env.CODEX_CONFIG_PATH = path.join(tempDir, 'config.toml');

const { startBackgroundTask, startDelegation, stopActiveDelegations } = require('../../../src/execution/delegation.ts');
const { handleDelegate, delegatePrompt } = require('../../../src/mcp/tools/delegate.tool.ts');
const { handleSession, handleCancelSession } = require('../../../src/mcp/tools/session.tool.ts');
const { formatTaskOutcome } = require('../../../src/mcp/tools/async-task.ts');
const { saveConfig } = require('../../../src/config.ts');
const { adapterRegistry } = require('../../../src/backends/registry.ts');
require('../../../src/execution/controller.ts').composeExecutionCancellation();
const {
  readTask,
  writeTask,
  writeFinalTask,
  createTaskHandle,
  finishedTaskText,
  endNotesPath,
  MAX_STORED_TASK_CHAIN_BYTES,
} = require('../../../src/sessions/tasks.ts');
const { createSession } = require('../../../src/sessions/session.ts');
const { readRoot, requestTaskCancel } = require('../../../src/sessions/roots.ts');

test.after(async () => {
  await stopActiveDelegations();
  fs.rmSync(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

const approve = { askConsent: async () => ({ approved: true, remember: false }) };
const MODEL = 'gpt-6.1-sol';
const REQUEST = { task: 'Implement feature alpha in a.ts', backend: 'codex', model: MODEL };
const node = JSON.stringify(process.execPath);
const PASS_CHECK = `${node} -e "process.exit(0)"`;

let counter = 0;
function fixtureRepo() {
  const repo = path.join(tempDir, `repo-${++counter}`);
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

async function waitFor(check, description, waitMs = 60_000) {
  const deadline = Date.now() + waitMs;
  for (;;) {
    const value = check();
    if (value) return value;
    assert.ok(Date.now() < deadline, `timed out waiting for ${description}`);
    await delay(15);
  }
}

async function finished(handle, waitMs = 60_000) {
  return waitFor(
    () => {
      const task = readTask(handle);
      return task && task.state !== 'running' ? task : null;
    },
    `task ${handle} to finish`,
    waitMs,
  );
}

function setupTurnScript(turns) {
  const id = ++counter;
  const scriptFile = path.join(tempDir, `turns-${id}.json`);
  const logFile = path.join(tempDir, `turns-${id}.jsonl`);
  fs.writeFileSync(scriptFile, JSON.stringify(turns));
  process.env.CODEX_FIXTURE_TURN_SCRIPT = scriptFile;
  process.env.CODEX_FIXTURE_TURN_LOG = logFile;
  return {
    readLog() {
      if (!fs.existsSync(logFile)) return [];
      return fs
        .readFileSync(logFile, 'utf8')
        .trim()
        .split('\n')
        .filter(Boolean)
        .map(line => JSON.parse(line));
    },
  };
}

function createHold() {
  const id = ++counter;
  const holdFile = path.join(tempDir, `hold-${id}.lock`);
  const startedFile = path.join(tempDir, `started-${id}.flag`);
  fs.writeFileSync(holdFile, 'hold\n');
  return {
    holdFile,
    startedFile,
    waitStarted: () => waitFor(() => fs.existsSync(startedFile), `turn start (${startedFile})`),
    release: () => fs.rmSync(holdFile, { force: true }),
  };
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
  delete process.env.CODEX_FIXTURE_TURN_SCRIPT;
  delete process.env.CODEX_FIXTURE_TURN_LOG;
  delete process.env.CODEX_FIXTURE_STEER;
});

test('a message queued during a turn runs in the same native session and the task result holds both answers', async () => {
  const repo = fixtureRepo();
  const hold = createHold();
  const log = setupTurnScript([
    {
      reply: 'FIRST_TURN_ANSWER',
      holdFile: hold.holdFile,
      startedFile: hold.startedFile,
      writes: { 'a.ts': 'export const a = 2;\n' },
    },
    {
      reply: 'SECOND_TURN_ANSWER',
      writes: { 'a.ts': 'export const a = 3;\n' },
    },
  ]);

  const started = await handleDelegate(REQUEST, repo, null, null, approve);
  const taskHandle = started.structuredContent.taskHandle;
  await hold.waitStarted();

  const queued = await handleSession({ action: 'send', task_handle: taskHandle, message: 'Also set a to 3.' }, repo, approve);
  assert.equal(queued.structuredContent.taskHandle, taskHandle);
  assert.equal(queued.structuredContent.delivery, 'queued');
  assert.equal(queued.structuredContent.state, 'running');
  assert.match(queued.content[0].text, /delivery: queued/);
  assert.match(queued.content[0].text, /next turn after the current one completes/i);
  assert.match(queued.content[0].text, /same wait goes on/i);

  // While waiting, queuedMessages holds the message and messages does not yet.
  const mid = readTask(taskHandle);
  assert.deepEqual(mid.queuedMessages, ['Also set a to 3.']);
  assert.equal(mid.messages, undefined);

  hold.release();
  const done = await finished(taskHandle);
  assert.equal(done.state, 'completed');
  assert.deepEqual(done.messages, ['Also set a to 3.']);
  assert.equal(done.queuedMessages, undefined);
  assert.match(done.result.text, /FIRST_TURN_ANSWER/);
  assert.match(done.result.text, /SECOND_TURN_ANSWER/);
  assert.ok(done.result.text.indexOf('FIRST_TURN_ANSWER') < done.result.text.indexOf('SECOND_TURN_ANSWER'));
  assert.equal(fs.readFileSync(path.join(repo, 'a.ts'), 'utf8'), 'export const a = 3;\n');

  const turns = log.readLog();
  assert.equal(turns.length, 2);
  assert.equal(turns[0].resumed, false);
  assert.equal(turns[1].resumed, true, 'queued message resumed the same native session');
  assert.equal(turns[1].threadId, turns[0].threadId);
  assert.match(turns[1].prompt, /Also set a to 3\./);

  // Public session history shows the queued message as the second turn's user message.
  const history = await handleSession({ action: 'messages', session_handle: done.sessionHandle }, repo);
  assert.match(history.content[0].text, /Also set a to 3\./);
});

test('two messages queued during a turn run together in one turn in acceptance order', async () => {
  const repo = fixtureRepo();
  const hold = createHold();
  const log = setupTurnScript([
    { reply: 'TURN_ONE_OK', holdFile: hold.holdFile, startedFile: hold.startedFile },
    { reply: 'TURN_TWO_COMBINED_OK' },
  ]);

  const started = await handleDelegate(REQUEST, repo, null, null, approve);
  const taskHandle = started.structuredContent.taskHandle;
  await hold.waitStarted();

  await handleSession({ action: 'send', task_handle: taskHandle, message: 'FIRST_QUEUED_NOTE' }, repo, approve);
  await handleSession({ action: 'send', task_handle: taskHandle, message: 'SECOND_QUEUED_NOTE' }, repo, approve);
  assert.deepEqual(readTask(taskHandle).queuedMessages, ['FIRST_QUEUED_NOTE', 'SECOND_QUEUED_NOTE']);

  hold.release();
  const done = await finished(taskHandle);
  assert.equal(done.state, 'completed');
  assert.deepEqual(done.messages, ['FIRST_QUEUED_NOTE', 'SECOND_QUEUED_NOTE']);
  assert.equal(done.queuedMessages, undefined);
  assert.match(done.result.text, /TURN_ONE_OK/);
  assert.match(done.result.text, /TURN_TWO_COMBINED_OK/);

  const turns = log.readLog();
  assert.equal(turns.length, 2, 'both queued messages ran in one turn');
  const p = turns[1].prompt;
  assert.match(p, /FIRST_QUEUED_NOTE/);
  assert.match(p, /SECOND_QUEUED_NOTE/);
  assert.ok(p.indexOf('FIRST_QUEUED_NOTE') < p.indexOf('SECOND_QUEUED_NOTE'), 'messages kept acceptance order');
});

test('a looped task runs queued messages before its checks, names them in reviewer instructions, and starts another supervised pass when accepted during review', async () => {
  const repo = fixtureRepo();
  const hold = createHold();
  const checkLogFile = path.join(tempDir, `check-runs-${++counter}.txt`);
  const checkCommand = `${node} -e "require('fs').appendFileSync(${JSON.stringify(checkLogFile).replaceAll('"', "'")}, 'check\\n');process.exit(0)"`;

  const log = setupTurnScript([
    {
      reply: 'LOOP_TURN_1',
      holdFile: hold.holdFile,
      startedFile: hold.startedFile,
      writes: { 'a.ts': 'export const a = 10;\n' },
    },
    {
      reply: 'LOOP_TURN_2_QUEUED_BEFORE_CHECKS',
      writes: { 'a.ts': 'export const a = 11;\n' },
    },
    {
      reply: 'LOOP_TURN_3_FIX_ROUND',
      writes: { 'a.ts': 'export const a = 12;\n' },
    },
    {
      reply: 'LOOP_TURN_4_QUEUED_DURING_REVIEW',
      writes: { 'a.ts': 'export const a = 13;\n' },
    },
  ]);

  const originalAgy = adapterRegistry.agy;
  const reviewPrompts = [];
  let taskHandle = '';
  let reviewCount = 0;
  adapterRegistry.agy = {
    id: 'agy',
    name: 'fixture-reviewer',
    probe: async () => ({ installed: true, version: 'fixture', config: { defaultModel: 'gemini-review' } }),
    execute: async prompt => {
      reviewCount++;
      reviewPrompts.push(prompt);
      if (reviewCount === 1) {
        // Trigger one fix round on pass 1 so we also verify cumulative fixRounds across passes.
        return {
          status: 'completed',
          isError: false,
          output: [
            'REVIEW: 1',
            'COVERAGE: COMPLETE',
            'VERDICT: BLOCKED',
            '[P1] a.ts:1',
            'Problem: bump value to 12.',
            'Evidence: a.ts:1',
            'Fix: set a = 12.',
            'CHECKS: not run by the reviewer',
            'END_REVIEW',
          ].join('\n'),
          nativeSessionId: randomUUID(),
          model: 'gemini-review',
          truncated: false,
          continuationAvailable: true,
        };
      }
      if (reviewCount === 2) {
        // While pass 1's second review runs and returns READY, a new message arrives!
        const queued = await handleSession({ action: 'send', task_handle: taskHandle, message: 'DURING_REVIEW_FOLLOWUP' }, repo, approve);
        assert.equal(queued.structuredContent.delivery, 'queued');
      }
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
      allowedChecks: [checkCommand],
      routing: { strategy: 'fixed', allowedBackends: ['codex', 'agy'] },
      governance: { models: { allow: [MODEL, 'gemini-review'], ask: [], deny: [] } },
    });

    const started = await handleDelegate(
      { task: 'Original looped task in a.ts', backend: 'codex', model: MODEL, loop: true, checks: [checkCommand] },
      repo,
      null,
      null,
      approve,
    );
    taskHandle = started.structuredContent.taskHandle;
    await hold.waitStarted();

    // Queue a message during turn 1; checks must not have run yet.
    await handleSession({ action: 'send', task_handle: taskHandle, message: 'BEFORE_CHECKS_FOLLOWUP' }, repo, approve);
    assert.equal(fs.existsSync(checkLogFile), false, 'checks did not run before turn 1 and queued turn finished');

    hold.release();
    const done = await finished(taskHandle);
    assert.equal(done.state, 'completed');
    assert.match(done.result.text, /Loop by CoAgent8: passed, 1 fix round\(s\)\./);
    assert.deepEqual(done.messages, ['BEFORE_CHECKS_FOLLOWUP', 'DURING_REVIEW_FOLLOWUP']);
    const answers = ['LOOP_TURN_1', 'LOOP_TURN_2', 'LOOP_TURN_3', 'LOOP_TURN_4'].map(text => done.result.text.indexOf(text));
    assert.ok(!answers.includes(-1), 'a fix round keeps the answers to the messages');
    assert.deepEqual(
      answers,
      answers.toSorted((a, b) => a - b),
    );

    // Worker ran 4 turns all in the same worker thread (never in the reviewer session).
    const workerTurns = log.readLog();
    assert.equal(workerTurns.length, 4);
    assert.match(workerTurns[1].prompt, /BEFORE_CHECKS_FOLLOWUP/);
    assert.match(workerTurns[2].prompt, /FIX ROUND 1/);
    assert.match(workerTurns[3].prompt, /DURING_REVIEW_FOLLOWUP/);
    assert.equal(new Set(workerTurns.map(t => t.threadId)).size, 1, 'all worker turns stayed in the worker thread');

    // Checks ran 3 times (after turn 2, after fix round turn 3, and after pass 2 turn 4).
    const checkRuns = fs.readFileSync(checkLogFile, 'utf8').trim().split('\n');
    assert.equal(checkRuns.length, 3, 'queued message before checks ran before the first check');

    // Reviewer ran 3 times: pass 1 review 1 & 2 included BEFORE_CHECKS_FOLLOWUP; pass 2 review 3 also included DURING_REVIEW_FOLLOWUP.
    assert.equal(reviewPrompts.length, 3);
    assert.match(reviewPrompts[0], /Original looped task in a\.ts/);
    assert.match(reviewPrompts[0], /BEFORE_CHECKS_FOLLOWUP/);
    assert.doesNotMatch(reviewPrompts[0], /DURING_REVIEW_FOLLOWUP/);
    assert.match(reviewPrompts[2], /Original looped task in a\.ts/);
    assert.match(reviewPrompts[2], /BEFORE_CHECKS_FOLLOWUP/);
    assert.match(reviewPrompts[2], /DURING_REVIEW_FOLLOWUP/);
  } finally {
    adapterRegistry.agy = originalAgy;
  }
});

test('when the turn before ends rate_limited or failed, queued messages are not delivered, warning names them, and messages omits them', async () => {
  for (const [fixtureMode, expectedState] of [
    ['rate', 'rate_limited'],
    ['auth', 'failed'],
  ]) {
    const repo = fixtureRepo();
    const hold = createHold();
    const log = setupTurnScript([
      { reply: 'PARTIAL_BEFORE_ERR', mode: fixtureMode, holdFile: hold.holdFile, startedFile: hold.startedFile },
      { reply: 'SHOULD_NEVER_RUN' },
    ]);

    const started = await handleDelegate(REQUEST, repo, null, null, approve);
    const taskHandle = started.structuredContent.taskHandle;
    await hold.waitStarted();

    const msg = `Queued before ${expectedState} with sk-fixtureSecret1234567890abcdef`;
    await handleSession({ action: 'send', task_handle: taskHandle, message: msg }, repo, approve);

    hold.release();
    const done = await finished(taskHandle);
    assert.equal(done.state, expectedState);
    assert.equal(done.messages, undefined, `undelivered message must not be in messages (${expectedState})`);
    assert.deepEqual(done.queuedMessages, [msg]);
    assert.equal(log.readLog().length, 1, `no second turn started after ${expectedState}`);
    assert.match(done.result.text, new RegExp(`Message not delivered \\(the turn before it ended ${expectedState}\\):`));
    assert.match(done.result.text, new RegExp(`Queued before ${expectedState}`));
    assert.doesNotMatch(done.result.text, /sk-fixtureSecret1234567890abcdef/, 'undelivered warning is redacted');
  }
});

test('cancel after queueing runs nothing more and reports the queued message as not delivered', async () => {
  const repo = fixtureRepo();
  const hold = createHold();
  const log = setupTurnScript([
    { reply: 'CANCELLED_TURN_1', holdFile: hold.holdFile, startedFile: hold.startedFile },
    { reply: 'MUST_NOT_RUN_AFTER_CANCEL' },
  ]);

  const started = await handleDelegate(REQUEST, repo, null, null, approve);
  const taskHandle = started.structuredContent.taskHandle;
  await hold.waitStarted();

  await handleSession({ action: 'send', task_handle: taskHandle, message: 'Queued before cancel' }, repo, approve);
  await handleCancelSession({ task_handle: taskHandle, workspace_path: repo });
  hold.release();

  const done = await finished(taskHandle);
  assert.equal(done.state, 'cancelled');
  assert.equal(log.readLog().length, 1, 'no queued turn ran after cancel');
  assert.equal(done.messages, undefined);
  assert.match(done.result.text, /Message not delivered.*Queued before cancel/);
});

test('a cancel requested by another process runs no queued message, in a turn and in a check of the loop (#243)', async () => {
  const requestCancel = async taskHandle => {
    const task = readTask(taskHandle);
    assert.equal(await requestTaskCancel(task.rootHandle, task), 'requested');
    return finished(taskHandle);
  };
  const hold = createHold();
  const inTurn = setupTurnScript([
    { reply: 'CANCELLED_TURN_1', holdFile: hold.holdFile, startedFile: hold.startedFile },
    { reply: 'MUST_NOT_RUN_AFTER_CANCEL' },
  ]);
  const repo = fixtureRepo();
  const first = (await handleDelegate(REQUEST, repo, null, null, approve)).structuredContent.taskHandle;
  await hold.waitStarted();
  await handleSession({ action: 'send', task_handle: first, message: 'Queued before the request' }, repo, approve);
  const turnEnded = await requestCancel(first);
  assert.equal(turnEnded.state, 'cancelled');
  assert.equal(inTurn.readLog().length, 1);
  assert.match(turnEnded.result.text, /Message not delivered.*Queued before the request/);

  const checkStarted = path.join(tempDir, `check-started-${++counter}`);
  const file = JSON.stringify(checkStarted).replaceAll('"', "'");
  const endless = `${node} -e "require('fs').writeFileSync(${file}, '');setInterval(()=>{},1000)"`;
  await saveConfig({
    defaultBackend: 'codex',
    rootLimits: {},
    allowedChecks: [endless],
    routing: { strategy: 'fixed', allowedBackends: ['codex', 'agy'] },
    governance: { models: { allow: [MODEL], ask: [], deny: [] } },
  });
  const inLoop = setupTurnScript([{ reply: 'LOOP_TURN_1', writes: { 'a.ts': 'export const a = 2;\n' } }, { reply: 'MUST_NOT_RUN' }]);
  const looped = fixtureRepo();
  const second = (await handleDelegate({ ...REQUEST, loop: true, checks: [endless] }, looped, null, null, approve)).structuredContent
    .taskHandle;
  await waitFor(() => fs.existsSync(checkStarted), 'the check to start');
  await handleSession({ action: 'send', task_handle: second, message: 'Queued during the check' }, looped, approve);
  const loopEnded = await requestCancel(second);
  assert.equal(loopEnded.state, 'cancelled');
  assert.equal(inLoop.readLog().length, 1, 'neither the message nor a fix round ran');
  assert.match(loopEnded.result.text, /Message not delivered.*Queued during the check/);
});

test('repeated request_id does not queue twice while running or after ending, and a different message with the same request_id is INPUT_LIMIT', async () => {
  const repo = fixtureRepo();
  const hold = createHold();
  const log = setupTurnScript([
    { reply: 'IDEMP_TURN_1', holdFile: hold.holdFile, startedFile: hold.startedFile },
    { reply: 'IDEMP_TURN_2' },
  ]);

  const started = await handleDelegate(REQUEST, repo, null, null, approve);
  const taskHandle = started.structuredContent.taskHandle;
  await hold.waitStarted();

  const first = await handleSession(
    { action: 'send', task_handle: taskHandle, message: 'Idempotent queued message', request_id: 'queue-req-1' },
    repo,
    approve,
  );
  assert.equal(first.structuredContent.delivery, 'queued');
  assert.equal(first.structuredContent.taskHandle, taskHandle);

  // Repeating while still running returns the same queued response without queueing twice.
  const repeatRunning = await handleSession(
    { action: 'send', task_handle: taskHandle, message: 'Idempotent queued message', request_id: 'queue-req-1' },
    repo,
    approve,
  );
  assert.equal(repeatRunning.structuredContent.delivery, 'queued');
  assert.equal(repeatRunning.structuredContent.taskHandle, taskHandle);
  assert.deepEqual(readTask(taskHandle).queuedMessages, ['Idempotent queued message']);

  // Same request_id with a different message while running -> INPUT_LIMIT.
  await assert.rejects(
    handleSession(
      { action: 'send', task_handle: taskHandle, message: 'Different queued message', request_id: 'queue-req-1' },
      repo,
      approve,
    ),
    err => err.code === 'INPUT_LIMIT' && /already used/.test(err.message),
  );

  hold.release();
  const done = await finished(taskHandle);
  assert.equal(done.state, 'completed');
  assert.deepEqual(done.messages, ['Idempotent queued message']);
  assert.equal(log.readLog().length, 2);

  // Repeating after the task ended returns the same task without starting a continuation.
  const repeatEnded = await handleSession(
    { action: 'send', task_handle: taskHandle, message: 'Idempotent queued message', request_id: 'queue-req-1' },
    repo,
    approve,
  );
  assert.equal(repeatEnded.structuredContent.taskHandle, taskHandle);
  assert.equal(repeatEnded.structuredContent.delivery, 'queued');
  assert.equal(repeatEnded.structuredContent.state, 'completed');
  assert.equal(readTask(taskHandle).continuedBy, undefined, 'no continuation was started');

  // Same request_id with a different message after ending -> INPUT_LIMIT.
  await assert.rejects(
    handleSession({ action: 'send', task_handle: taskHandle, message: 'Different after ended', request_id: 'queue-req-1' }, repo, approve),
    err => err.code === 'INPUT_LIMIT' && /already used/.test(err.message),
  );
});

test('when root call limit is reached before the queued turn starts, the first completed result stays and the message is reported as not delivered', async () => {
  const repo = fixtureRepo();
  await saveConfig({
    defaultBackend: 'codex',
    rootLimits: { maxCalls: 1 },
    routing: { strategy: 'fixed', allowedBackends: ['codex'] },
    governance: { models: { allow: [MODEL], ask: [], deny: [] } },
  });

  const hold = createHold();
  const log = setupTurnScript([
    { reply: 'FIRST_COMPLETED_ANSWER', holdFile: hold.holdFile, startedFile: hold.startedFile },
    { reply: 'SHOULD_NOT_START' },
  ]);

  const started = await handleDelegate(REQUEST, repo, null, null, approve);
  const taskHandle = started.structuredContent.taskHandle;
  await hold.waitStarted();

  await handleSession({ action: 'send', task_handle: taskHandle, message: 'Blocked by root maxCalls' }, repo, approve);
  hold.release();

  const done = await finished(taskHandle);
  assert.equal(done.state, 'completed', 'earlier completed result stays the task result');
  assert.equal(log.readLog().length, 1, 'second turn never started');
  assert.equal(done.messages, undefined);
  assert.deepEqual(done.queuedMessages, ['Blocked by root maxCalls']);
  assert.match(done.result.text, /FIRST_COMPLETED_ANSWER/);
  assert.match(done.result.text, /Message not delivered \(Root root_\w+ used its 1 calls\.\): "Blocked by root maxCalls"/);
});

test('a message whose turn never launched its CLI is stored as not delivered and is not repeated by a later send (#439)', async () => {
  const repo = fixtureRepo();
  const originalAgy = adapterRegistry.agy;
  const prompts = [];
  let release;
  const held = new Promise(resolve => {
    release = resolve;
  });
  let taskHandle = '';
  let during;
  const answer = output => ({
    status: 'completed',
    isError: false,
    output,
    nativeSessionId: '11111111-2222-3333-4444-555555555555',
    model: 'gemini-worker',
    truncated: false,
    continuationAvailable: true,
  });
  adapterRegistry.agy = {
    id: 'agy',
    name: 'fixture',
    probe: async () => ({ installed: true, executionSupported: true, version: 'fixture', config: { defaultModel: 'gemini-worker' } }),
    execute: async prompt => {
      prompts.push(prompt);
      if (prompts.length === 1) {
        await held;
        return answer('ANSWER_BEFORE_REFUSAL');
      }
      if (prompts.length === 2) {
        during = readTask(taskHandle);
        const error = { code: 'POLICY_DENIED', message: 'fixture refusal, so the turn did not start', retryable: false };
        return { status: 'failed', isError: true, output: '', error, truncated: false, continuationAvailable: false, notLaunched: true };
      }
      return answer('ANSWER_OF_CONTINUATION');
    },
  };
  try {
    await saveConfig({
      defaultBackend: 'codex',
      rootLimits: {},
      routing: { strategy: 'fixed', allowedBackends: ['codex', 'agy'] },
      governance: { models: { allow: ['gemini-worker'], ask: [], deny: [] } },
    });
    const started = await handleDelegate({ task: 'Change a.ts', backend: 'agy', model: 'gemini-worker' }, repo, null, null, approve);
    taskHandle = started.structuredContent.taskHandle;
    await waitFor(() => prompts.length === 1, 'the first turn to start');
    await handleSession({ action: 'send', task_handle: taskHandle, message: 'REFUSED_MESSAGE' }, repo, approve);
    release();

    const done = await finished(taskHandle);
    assert.deepEqual(during.messages, ['REFUSED_MESSAGE'], 'stored as possibly heard while its turn runs');
    assert.equal(done.state, 'completed', done.result.text);
    assert.equal(done.messages, undefined);
    assert.deepEqual(done.queuedMessages, ['REFUSED_MESSAGE']);
    assert.match(done.result.text, /ANSWER_BEFORE_REFUSAL/);
    assert.match(done.result.text, /Message not delivered \(fixture refusal, so the turn did not start\): "REFUSED_MESSAGE"/);

    const sent = await handleSession({ action: 'send', task_handle: taskHandle, message: 'LATER_MESSAGE' }, repo, approve);
    const continued = await finished(sent.structuredContent.taskHandle);
    assert.equal(continued.state, 'completed', continued.result.text);
    assert.deepEqual(continued.messages, ['LATER_MESSAGE']);
    assert.equal(prompts.length, 3);
    assert.match(prompts[2], /LATER_MESSAGE/);
    assert.doesNotMatch(prompts[2], /REFUSED_MESSAGE/);
  } finally {
    release();
    adapterRegistry.agy = originalAgy;
  }
});

test('close race: a push after the queue closes waits for the task to settle, fails with SESSION_BUSY, and starts nothing', async () => {
  const repo = fixtureRepo();
  const log = setupTurnScript([{ reply: 'ONLY_TURN_ANSWER' }]);

  let taskHandle = '';
  let raceSendPromise = null;
  const started = await startDelegation({
    prompt: delegatePrompt(REQUEST.task, [], [], false, false),
    publicInput: REQUEST.task,
    args: { backend: 'codex', model: MODEL },
    cwd: repo,
    scope: [],
    messagePrompt: messages => delegatePrompt(messages.join('\n\n'), [], [], false, false),
    root: { limits: {} },
    taskMetadata: { loop: false, originalTask: REQUEST.task },
    format: outcome => {
      // format() runs inside beforeRelease right after runSupervised synchronously closed the
      // queue, while the task is still in delegationByTask and not yet finished on disk.
      if (!raceSendPromise && taskHandle) {
        raceSendPromise = handleSession({ action: 'send', task_handle: taskHandle, message: 'Too late after close' }, repo, approve);
        // Observed below; it may reject before that.
        raceSendPromise.catch(() => undefined);
      }
      return formatTaskOutcome(outcome);
    },
    options: { requireEnvelope: false, ...approve },
  });
  assert.ok('task' in started);
  taskHandle = started.task.taskHandle;

  const done = await finished(taskHandle);
  assert.equal(done.state, 'completed');
  assert.ok(raceSendPromise, 'close-race send was triggered after close and before finish');

  await assert.rejects(
    raceSendPromise,
    err =>
      err.code === 'SESSION_BUSY' &&
      err.message ===
        `Task ${taskHandle} ended (completed) while the message was being sent; nothing was started. Send it again to continue the task.`,
  );
  assert.equal(log.readLog().length, 1, 'no second turn started');
  assert.equal(readTask(taskHandle).continuedBy, undefined, 'no continuation started');
  assert.equal(readTask(taskHandle).messages, undefined);
});

test('a message refused after another one ran in a passed loop leaves no outdated READY', async () => {
  const repo = fixtureRepo();
  const second = createHold();
  setupTurnScript([
    { reply: 'BASE', writes: { 'a.ts': 'export const a = 20;\n' } },
    { reply: 'AFTER_REVIEW', writes: { 'a.ts': 'export const a = 21;\n' }, holdFile: second.holdFile, startedFile: second.startedFile },
  ]);
  const originalAgy = adapterRegistry.agy;
  let taskHandle = '';
  let reviews = 0;
  adapterRegistry.agy = {
    id: 'agy',
    name: 'fixture-reviewer',
    probe: async () => ({ installed: true, version: 'fixture', config: { defaultModel: 'gemini-review' } }),
    execute: async () => {
      if (++reviews === 1) await handleSession({ action: 'send', task_handle: taskHandle, message: 'One more change' }, repo, approve);
      return {
        status: 'completed',
        isError: false,
        output: 'REVIEW: 1\nCOVERAGE: COMPLETE\nVERDICT: READY\nReviewed: fixture review ok.\nCHECKS: not run by the reviewer\nEND_REVIEW',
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
      // Worker, review and the first message: nothing is left for the second message or another review.
      rootLimits: { maxCalls: 3 },
      allowedChecks: [PASS_CHECK],
      routing: { strategy: 'fixed', allowedBackends: ['codex', 'agy'] },
      governance: { models: { allow: [MODEL, 'gemini-review'], ask: [], deny: [] } },
    });
    const started = await handleDelegate({ ...REQUEST, loop: true, checks: [PASS_CHECK] }, repo, null, null, approve);
    taskHandle = started.structuredContent.taskHandle;
    await second.waitStarted();
    await handleSession({ action: 'send', task_handle: taskHandle, message: 'Refused by the limit' }, repo, approve);
    second.release();
    const done = await finished(taskHandle);
    assert.doesNotMatch(done.result.text, /Loop by CoAgent8: passed/);
    assert.match(done.result.text, /Loop by CoAgent8: needs_input/);
    assert.match(done.result.text, /AFTER_REVIEW/);
    assert.match(done.result.text, /Message not delivered \(.*used its 3 calls\.\): "Refused by the limit"/);
    assert.deepEqual(done.messages, ['One more change']);
    assert.deepEqual(done.queuedMessages, ['Refused by the limit']);
  } finally {
    adapterRegistry.agy = originalAgy;
  }
});

test('a message accepted during a review that then fails still gets its turn and a new review', async () => {
  const repo = fixtureRepo();
  const log = setupTurnScript([{ reply: 'BASE', writes: { 'a.ts': 'export const a = 30;\n' } }, { reply: 'AFTER_FAILED_REVIEW' }]);
  const originalAgy = adapterRegistry.agy;
  let taskHandle = '';
  let reviews = 0;
  adapterRegistry.agy = {
    id: 'agy',
    name: 'fixture-reviewer',
    probe: async () => ({ installed: true, version: 'fixture', config: { defaultModel: 'gemini-review' } }),
    execute: async () => {
      const common = { nativeSessionId: randomUUID(), model: 'gemini-review', truncated: false, continuationAvailable: true };
      if (++reviews === 1) {
        await handleSession({ action: 'send', task_handle: taskHandle, message: 'Sent during the review' }, repo, approve);
        const error = { code: 'PROCESS_ERROR', message: 'The reviewer crashed.', retryable: false };
        return { ...common, status: 'failed', isError: true, output: '', error };
      }
      const output = 'REVIEW: 1\nCOVERAGE: COMPLETE\nVERDICT: READY\nReviewed: ok.\nCHECKS: not run by the reviewer\nEND_REVIEW';
      return { ...common, status: 'completed', isError: false, output };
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
    const started = await handleDelegate({ ...REQUEST, loop: true, checks: [PASS_CHECK] }, repo, null, null, approve);
    taskHandle = started.structuredContent.taskHandle;
    const done = await finished(taskHandle);
    assert.match(done.result.text, /Loop by CoAgent8: passed/);
    assert.match(done.result.text, /AFTER_FAILED_REVIEW/);
    assert.deepEqual(done.messages, ['Sent during the review']);
    assert.equal(log.readLog().length, 2);
    assert.equal(reviews, 2);
  } finally {
    adapterRegistry.agy = originalAgy;
  }
});

test('any refusal before the turn starts keeps the finished answer, and a run that throws still names the message', async () => {
  // The model is no longer allowed when its turn would start.
  const repo = fixtureRepo();
  const hold = createHold();
  setupTurnScript([{ reply: 'KEPT_ANSWER', holdFile: hold.holdFile, startedFile: hold.startedFile }]);
  const started = await handleDelegate(REQUEST, repo, null, null, approve);
  const taskHandle = started.structuredContent.taskHandle;
  await hold.waitStarted();
  await handleSession({ action: 'send', task_handle: taskHandle, message: 'No model for this' }, repo, approve);
  await saveConfig({
    defaultBackend: 'codex',
    rootLimits: {},
    routing: { strategy: 'fixed', allowedBackends: ['claude'] },
    governance: { models: { allow: [MODEL], ask: [], deny: [] } },
  });
  hold.release();
  const done = await finished(taskHandle);
  assert.equal(done.state, 'completed', done.result.text);
  assert.match(done.result.text, /KEPT_ANSWER/);
  assert.match(done.result.text, /Message not delivered \(.+\): "No model for this"/);

  // The operation itself throws after the message was accepted.
  let sent;
  const thrown = await startBackgroundTask({
    role: 'delegate',
    publicInput: 'Fixture',
    args: {},
    cwd: repo,
    scope: [],
    format: formatTaskOutcome,
    options: {},
    run: async env => {
      await env.onTurnStart({ sessionHandle: 'syn_sess_0123456789abcdef01234567', backend: 'codex', model: null });
      await waitFor(() => sent, 'the message to be sent');
      await sent;
      throw new Error('fixture failure');
    },
  });
  sent = handleSession({ action: 'send', task_handle: thrown.task.taskHandle, message: 'Lost with the run' }, repo, approve);
  const failed = await finished(thrown.task.taskHandle);
  assert.equal(failed.state, 'failed');
  assert.match(failed.result.text, /fixture failure/);
  assert.match(failed.result.text, /Message not delivered \(the turn before it ended failed\): "Lost with the run"/);
});

test('the RESULT section is the one of the last turn; earlier answers stay above it', async () => {
  const repo = fixtureRepo();
  await saveConfig({
    defaultBackend: 'codex',
    rootLimits: {},
    delegate: { resultSection: true },
    routing: { strategy: 'fixed', allowedBackends: ['codex'] },
    governance: { models: { allow: [MODEL], ask: [], deny: [] } },
  });
  const hold = createHold();
  setupTurnScript([
    {
      reply: 'FIRST\nRESULT\nChanged: a.ts - first\nCheck: none\nUndone: none',
      holdFile: hold.holdFile,
      startedFile: hold.startedFile,
    },
    { reply: 'SECOND without a section' },
  ]);
  const started = await handleDelegate(REQUEST, repo, null, null, approve);
  await hold.waitStarted();
  await handleSession({ action: 'send', task_handle: started.structuredContent.taskHandle, message: 'More' }, repo, approve);
  hold.release();
  const { result } = await finished(started.structuredContent.taskHandle);
  assert.ok(result.text.indexOf('Changed: a.ts - first') < result.text.indexOf('SECOND without a section'), result.text);
  assert.match(result.text, /The worker's answer has no RESULT section\./);
});

test('a running task owned by another live server process is refused with SESSION_BUSY', async () => {
  const repo = fixtureRepo();
  const sleeper = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { stdio: 'ignore', windowsHide: true });
  try {
    const foreignHandle = createTaskHandle();
    const sess = await createSession('codex', repo, '11111111-aaaa-bbbb-cccc-123456789012', 'workspace-write', 'delegate');
    await writeTask({
      schemaVersion: 1,
      taskHandle: foreignHandle,
      state: 'running',
      role: 'delegate',
      workspace: repo,
      sessionHandle: sess.sessionHandle,
      backend: 'codex',
      model: MODEL,
      serverPid: sleeper.pid,
      startedAt: new Date().toISOString(),
      loop: false,
      originalTask: 'Owned by another server',
    });

    await assert.rejects(
      handleSession({ action: 'send', task_handle: foreignHandle, message: 'Cannot reach other server' }, repo, approve),
      err =>
        err.code === 'SESSION_BUSY' && /another CoAgent8 server process/i.test(err.message) && err.message.includes(String(sleeper.pid)),
    );
  } finally {
    sleeper.kill();
  }
});

test('session action task hides queuedMessages and messageRequests; interrupted tasks report only the undelivered count; close delete_history and end notes handle queuedMessages like messages; size limits cover delivered plus queued', async () => {
  const repo = fixtureRepo();
  const hold = createHold();
  setupTurnScript([{ reply: 'PRIVACY_TURN_1', holdFile: hold.holdFile, startedFile: hold.startedFile }, { reply: 'PRIVACY_TURN_2' }]);

  const started = await handleDelegate({ ...REQUEST, task: 'BASE_TASK_TEXT_PRIVATE' }, repo, null, null, approve);
  const taskHandle = started.structuredContent.taskHandle;
  await hold.waitStarted();

  const secretQueued = 'QUEUED_SECRET_TEXT_MUST_NOT_PRINT';
  await handleSession({ action: 'send', task_handle: taskHandle, message: secretQueued, request_id: 'priv-req-1' }, repo, approve);

  // 1. action "task" while running does not print queuedMessages or messageRequests.
  const inspected = await handleSession({ action: 'task', task_handle: taskHandle }, repo);
  assert.equal('queuedMessages' in inspected.structuredContent, false);
  assert.equal('messageRequests' in inspected.structuredContent, false);
  assert.doesNotMatch(inspected.content[0].text, /QUEUED_SECRET_TEXT_MUST_NOT_PRINT/);
  assert.doesNotMatch(JSON.stringify(inspected.structuredContent), /QUEUED_SECRET_TEXT_MUST_NOT_PRINT/);

  // 2. Size limits apply across delivered + queued messages.
  await assert.rejects(
    handleSession({ action: 'send', task_handle: taskHandle, message: 'x'.repeat(MAX_STORED_TASK_CHAIN_BYTES) }, repo, approve),
    err => err.code === 'INPUT_LIMIT' && /byte limit/.test(err.message),
  );

  hold.release();
  const done = await finished(taskHandle);
  assert.equal(done.state, 'completed');

  // 3. Interrupted task with queuedMessages reports only the count, never the text.
  const interruptedHandle = createTaskHandle();
  await writeTask({
    ...done,
    taskHandle: interruptedHandle,
    state: 'running',
    serverPid: 999999,
    serverIdentity: 'dead-process-identity',
    finishedAt: undefined,
    queuedMessages: ['UNDELIVERED_ONE_PRIVATE', 'UNDELIVERED_TWO_PRIVATE'],
  });
  const interrupted = readTask(interruptedHandle);
  assert.equal(interrupted.state, 'interrupted');
  const interruptedText = finishedTaskText(interrupted);
  assert.match(interruptedText, /2 accepted messages were not delivered before the server ended\./);
  assert.doesNotMatch(interruptedText, /UNDELIVERED_ONE_PRIVATE|UNDELIVERED_TWO_PRIVATE/);

  // 4. End notes omit queuedMessages, and reading through an end note restores it from the task record.
  const noteHandle = createTaskHandle();
  const noteRecord = {
    ...done,
    taskHandle: noteHandle,
    state: 'running',
    finishedAt: undefined,
    queuedMessages: ['NOTE_QUEUED_PRIVATE'],
  };
  await writeTask(noteRecord);
  await writeFinalTask({ ...noteRecord, state: 'failed', finishedAt: new Date().toISOString() }, async () => {
    throw new Error('simulated ENOSPC');
  });
  const noteFiles = fs.readdirSync(endNotesPath()).filter(name => name.startsWith(noteHandle));
  assert.equal(noteFiles.length, 1);
  assert.doesNotMatch(fs.readFileSync(path.join(endNotesPath(), noteFiles[0]), 'utf8'), /NOTE_QUEUED_PRIVATE/);
  assert.deepEqual(readTask(noteHandle).queuedMessages, ['NOTE_QUEUED_PRIVATE']);

  // 5. close with delete_history strips queuedMessages on finished task records.
  await handleSession({ action: 'close', session_handle: done.sessionHandle, delete_history: true }, repo);
  assert.equal(readTask(interruptedHandle).queuedMessages, undefined);
  assert.equal(readTask(noteHandle).queuedMessages, undefined);

  // 6. That close also takes the message texts out of a stored result, and leaves the answer.
  setupTurnScript([{ reply: 'LIMIT_ANSWER', holdFile: createHold().holdFile, startedFile: hold.startedFile }]);
  fs.rmSync(hold.startedFile, { force: true });
  const cancelled = (await handleDelegate(REQUEST, repo, null, null, approve)).structuredContent.taskHandle;
  await hold.waitStarted();
  await handleSession({ action: 'send', task_handle: cancelled, message: `${'\u017c'.repeat(150)} LONG_PRIVATE` }, repo, approve);
  await handleSession({ action: 'send', task_handle: cancelled, message: 'SHORT_PRIVATE' }, repo, approve);
  await handleCancelSession({ task_handle: cancelled }, repo);
  const ended = await finished(cancelled);
  assert.match(ended.result.text, /SHORT_PRIVATE/);
  await handleSession({ action: 'close', session_handle: ended.sessionHandle, delete_history: true }, repo);
  const kept = readTask(cancelled);
  assert.doesNotMatch(JSON.stringify(kept), /PRIVATE|\u017c/);
  assert.equal(kept.result.text.match(/Message not delivered \(.*\)$/gm).length, 2);
});

test('messages join a running Codex turn in order, once each, without another turn or root call', async () => {
  const repo = fixtureRepo();
  const hold = createHold();
  const log = setupTurnScript([{ reply: 'FIRST_ANSWER', holdFile: hold.holdFile, startedFile: hold.startedFile }]);
  process.env.CODEX_FIXTURE_STEER = 'accept';
  const started = await handleDelegate(REQUEST, repo, null, null, approve);
  const taskHandle = started.structuredContent.taskHandle;
  await turnRead(taskHandle);
  const send = (message, request_id) => handleSession({ action: 'send', task_handle: taskHandle, message, request_id }, repo, approve);
  const [one, two] = await Promise.all([send('JOIN_ONE', 'join-1'), send('JOIN_TWO')]);
  assert.equal(one.structuredContent.delivery, 'steered');
  assert.equal(two.structuredContent.delivery, 'steered');
  assert.equal(one.structuredContent.taskHandle, taskHandle);
  assert.match(one.content[0].text, /same wait goes on/i);
  assert.equal((await send('JOIN_ONE', 'join-1')).structuredContent.delivery, 'steered');
  // Known as delivered while the turn still runs.
  await waitFor(() => readTask(taskHandle).messages?.length === 2, 'both messages to be delivered');
  assert.equal(readTask(taskHandle).queuedMessages, undefined);

  hold.release();
  const done = await finished(taskHandle);
  assert.equal(done.state, 'completed');
  assert.deepEqual(done.messages, ['JOIN_ONE', 'JOIN_TWO']);
  for (const answer of ['FIRST_ANSWER', 'STEERED JOIN_ONE', 'STEERED JOIN_TWO']) assert.ok(done.result.text.includes(answer), answer);
  assert.doesNotMatch(done.result.text, /not delivered/);
  assert.equal(log.readLog().length, 1);
  assert.equal(readRoot(done.rootHandle).calls, 1);
  const history = (await handleSession({ action: 'messages', session_handle: done.sessionHandle }, repo)).content[0].text;
  for (const text of ['JOIN_ONE', 'JOIN_TWO']) assert.equal(history.split(`\n${text}\n`).length, 2, `${text} is recorded once`);
});

for (const [steer, delivery] of [
  ['undelivered', 'steered'],
  ['recorded', 'steered'],
  ['old', 'queued'],
]) {
  test(`a message the turn never worked on runs once, as the next turn (${steer})`, async () => {
    const repo = fixtureRepo();
    const hold = createHold();
    const log = setupTurnScript([
      { reply: 'FIRST_ANSWER', holdFile: hold.holdFile, startedFile: hold.startedFile },
      { reply: 'SECOND_ANSWER' },
    ]);
    process.env.CODEX_FIXTURE_STEER = steer;
    const taskHandle = (await handleDelegate(REQUEST, repo, null, null, approve)).structuredContent.taskHandle;
    await turnRead(taskHandle);
    const sent = await handleSession({ action: 'send', task_handle: taskHandle, message: 'TOO_LATE' }, repo, approve);
    assert.equal(sent.structuredContent.delivery, delivery);
    assert.deepEqual(readTask(taskHandle).queuedMessages, ['TOO_LATE']);
    hold.release();
    const done = await finished(taskHandle);
    assert.deepEqual(done.messages, ['TOO_LATE']);
    assert.match(done.result.text, /SECOND_ANSWER/);
    assert.match(log.readLog()[1].prompt, /TOO_LATE/);
    assert.equal(log.readLog().length, 2);
    assert.doesNotMatch(done.result.text, /STEERED/);
  });
}

test('a turn that is cancelled names the message it accepted but never took', async () => {
  const repo = fixtureRepo();
  const hold = createHold();
  setupTurnScript([{ reply: 'FIRST_ANSWER', holdFile: hold.holdFile, startedFile: hold.startedFile }]);
  process.env.CODEX_FIXTURE_STEER = 'undelivered';
  const taskHandle = (await handleDelegate(REQUEST, repo, null, null, approve)).structuredContent.taskHandle;
  await turnRead(taskHandle);
  const sent = await handleSession({ action: 'send', task_handle: taskHandle, message: 'NEVER_TAKEN' }, repo, approve);
  assert.equal(sent.structuredContent.delivery, 'steered');
  await handleCancelSession({ task_handle: taskHandle }, repo);
  const done = await finished(taskHandle);
  assert.equal(done.state, 'cancelled');
  assert.equal(done.messages, undefined);
  assert.match(done.result.text, /Message not delivered \(.*\): "NEVER_TAKEN"/);
});

test('in a loop a message joins the worker turn and reaches the review; one sent during the review waits', async () => {
  const repo = fixtureRepo();
  const hold = createHold();
  const log = setupTurnScript([
    { reply: 'BASE', writes: { 'a.ts': 'export const a = 40;\n' }, holdFile: hold.holdFile, startedFile: hold.startedFile },
    { reply: 'AFTER_REVIEW' },
  ]);
  process.env.CODEX_FIXTURE_STEER = 'accept';
  const originalAgy = adapterRegistry.agy;
  const prompts = [];
  let taskHandle = '';
  let during;
  adapterRegistry.agy = {
    id: 'agy',
    name: 'fixture-reviewer',
    probe: async () => ({ installed: true, version: 'fixture', config: { defaultModel: 'gemini-review' } }),
    execute: async (prompt, options) => {
      assert.equal(options.onSteerable, undefined, 'the reviewer gets no messages');
      if (prompts.push(prompt) === 1)
        during = await handleSession({ action: 'send', task_handle: taskHandle, message: 'DURING_REVIEW' }, repo, approve);
      const output = 'REVIEW: 1\nCOVERAGE: COMPLETE\nVERDICT: READY\nReviewed: ok.\nCHECKS: not run by the reviewer\nEND_REVIEW';
      const common = { nativeSessionId: randomUUID(), model: 'gemini-review', truncated: false, continuationAvailable: true };
      return { ...common, status: 'completed', isError: false, output };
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
    taskHandle = (await handleDelegate({ ...REQUEST, loop: true, checks: [PASS_CHECK] }, repo, null, null, approve)).structuredContent
      .taskHandle;
    await turnRead(taskHandle);
    const sent = await handleSession({ action: 'send', task_handle: taskHandle, message: 'DURING_WORK' }, repo, approve);
    assert.equal(sent.structuredContent.delivery, 'steered');
    hold.release();
    const done = await finished(taskHandle);
    assert.match(done.result.text, /Loop by CoAgent8: passed/);
    assert.equal(during.structuredContent.delivery, 'queued');
    assert.match(prompts[0], /DURING_WORK/);
    assert.match(prompts[1], /DURING_REVIEW/);
    assert.equal(log.readLog().length, 2);
  } finally {
    adapterRegistry.agy = originalAgy;
  }
});

test('a refused message is never overtaken by a later one, and an unanswered one ends with the turn', async () => {
  const { createTaskMessages } = require('../../../src/execution/message-queue.ts');
  const messages = createTaskMessages();
  const seen = [];
  let refuse;
  messages.setTurn(text => {
    seen.push(text);
    return new Promise(resolve => (refuse = () => resolve(false)));
  });
  const first = messages.steer(messages.push('first'), () => {});
  const second = messages.steer(messages.push('second'), () => {});
  await waitFor(() => refuse, 'the first message to reach the turn');
  refuse();
  assert.deepEqual(await Promise.all([first, second]), [false, false]);
  assert.deepEqual(seen, ['first']);

  const repo = fixtureRepo();
  const hold = createHold();
  setupTurnScript([{ reply: 'FIRST_ANSWER', holdFile: hold.holdFile, startedFile: hold.startedFile }, { reply: 'SECOND_ANSWER' }]);
  process.env.CODEX_FIXTURE_STEER = 'silent';
  const taskHandle = (await handleDelegate(REQUEST, repo, null, null, approve)).structuredContent.taskHandle;
  await turnRead(taskHandle);
  const sending = handleSession({ action: 'send', task_handle: taskHandle, message: 'UNANSWERED' }, repo, approve);
  await waitFor(() => readTask(taskHandle).queuedMessages?.length, 'the message to be accepted');
  await delay(200);
  hold.release();
  assert.equal((await sending).structuredContent.delivery, 'queued');
  assert.deepEqual((await finished(taskHandle)).messages, ['UNANSWERED']);
});
