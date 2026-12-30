'use strict';

require('../../helpers/open-state.cjs');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { ENDINGS, changedRepo, finishedTask, useTaskDirectory, withEnvironment } = require('../../helpers/task-case.cjs');
const { readResult } = require('../../helpers/result.cjs');
const { until } = require('../../helpers/wait.cjs');

// #505: what a call without `mode` does, and how its session goes on, called through the server.

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent8-default-mode-'));
useTaskDirectory(tempDir);
process.env.CODEX_PATH = path.resolve(__dirname, '../../fixtures/codex-cli/codex.cjs');
const turns = path.join(tempDir, 'turns.jsonl');
process.env.CODEX_FIXTURE_TURN_LOG = turns;

const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { InMemoryTransport } = require('@modelcontextprotocol/sdk/inMemory.js');
const { ElicitRequestSchema } = require('@modelcontextprotocol/sdk/types.js');
const { createServer } = require('../../../src/mcp/server.ts');
const { saveConfig } = require('../../../src/config.ts');
const { stopActiveDelegations } = require('../../../src/execution/delegation.ts');
const { continueArguments } = require('../../../src/sessions/continue-arguments.ts');
const { findRootOfTask, readRoot, reserveRootCall } = require('../../../src/sessions/roots.ts');
const { acquireSessionTurn, closeSession, createSession, releaseSessionTurn, updateSession } = require('../../../src/sessions/session.ts');
const { removeRecord, storeRecord, storedRecord } = require('../../helpers/records.cjs');
const {
  claimTaskContinuation,
  createTaskHandle,
  releaseTaskContinuation,
  writeTask,
  MAX_STORED_TASK_CHAIN_BYTES,
  MAX_TASK_MESSAGES,
  endNotesPath,
  finishedTaskText,
  readTask,
  stripSessionTaskTexts,
  wayOn,
  holdsTaskRequest,
} = require('../../../src/sessions/tasks.ts');

const BASE = {
  defaultBackend: 'codex',
  rootLimits: {},
  limits: {},
  allowedChecks: [],
  routing: { strategy: 'fixed', allowedBackends: ['codex'] },
};
test.beforeEach(() => saveConfig(BASE));

test.after(async () => {
  await stopActiveDelegations();
  fs.rmSync(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

const REQUESTS = {
  consult: { task: 'Is it right?' },
  review: { task: 'Check the constant.' },
  delegate: { task: 'Change a file' },
};
const ROLES = Object.keys(REQUESTS);
/** The deprecated calls that start a turn, with the role of that turn. */
const DEPRECATED = [
  ['run', { action: 'consult', proposal: 'Is it right?' }, 'consult'],
  ['run', { action: 'review', instructions: 'Check the constant.' }, 'review'],
  ['run', { action: 'analyze', task: 'Is it right?' }, 'consult'],
  ['analyze', { task: 'Is it right?' }, 'consult'],
  ['debug', { error_message: 'It broke' }, 'consult'],
  ['implement', { specification: 'A cache' }, 'consult'],
];
const titleOf = (name, args) => (args.action ? `${name} ${args.action}` : name);

let repos = 0;
const fixtureRepo = () => changedRepo(path.join(tempDir, `repo-${++repos}`));
const turnCount = () => (fs.existsSync(turns) ? fs.readFileSync(turns, 'utf8').trim().split('\n').length : 0);

/** A client that shows forms and declines each one. */
async function connect(t, name = 'some-client') {
  const forms = [];
  const server = createServer();
  const client = new Client({ name, version: '1' }, { capabilities: { elicitation: { form: {} } } });
  client.setRequestHandler(ElicitRequestSchema, async request => {
    forms.push(request.params.message);
    return { action: 'decline' };
  });
  t.after(async () => {
    await client.close();
    await server.close();
  });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  return { forms, call: (tool, args, repo) => client.callTool({ name: tool, arguments: { ...args, workspace_path: repo } }) };
}

function started(result) {
  assert.ok(result.structuredContent?.taskHandle, result.content[0].text);
  return { ...result.structuredContent, text: result.content[0].text };
}

/** The limit of a task is what the preparation left of its default. */
function assertTaskLimit({ timeoutMs, timeoutBound }) {
  assert.ok(timeoutMs > 3_500_000 && timeoutMs <= 3_600_000, `${timeoutMs} ms`);
  assert.equal(timeoutBound, 'async_default');
}

/** The handle of a session from the footer; a delegate's answer has a block that `readResult` does not take. */
const sessionOf = result => /session_handle=(\S+) \(/.exec(result.content[0].text)?.[1];

for (const role of ROLES) {
  test(`a ${role} without mode starts a task with the time limit of a task, and mode sync waits`, async t => {
    const { call } = await connect(t);
    const repo = fixtureRepo();
    const task = started(await call(role, REQUESTS[role], repo));
    assertTaskLimit(task);
    assert.equal((await finishedTask(task.taskHandle)).state, 'completed');

    const waited = await call(role, { ...REQUESTS[role], mode: 'sync' }, repo);
    assert.equal(waited.structuredContent, undefined);
    assert.equal(waited.isError, false, waited.content[0].text);
    assert.ok(sessionOf(waited));

    // This turn never ends by itself, so the limit that ended it is that of a synchronous call.
    await saveConfig({ ...BASE, limits: { syncDefaultMs: 100 } });
    const late = await withEnvironment({ CODEX_FIXTURE_MODE: 'interruptible' }, () =>
      call(role, { ...REQUESTS[role], mode: 'sync' }, repo),
    );
    assert.match(late.content[0].text, /^Error \[TIMEOUT/);
    await finishedTask(started(await call(role, REQUESTS[role], repo)).taskHandle);
  });
}

for (const [name, args] of DEPRECATED) {
  test(`${titleOf(name, args)} without mode answers with the result, within the time limit of a synchronous call`, async t => {
    const { call } = await connect(t);
    const repo = fixtureRepo();
    const result = await call(name, args, repo);
    assert.equal(result.structuredContent, undefined, result.content[0].text);
    assert.equal(readResult(result).error, null, result.content[0].text);
    assert.equal(readResult(result).status, 'completed');

    await saveConfig({ ...BASE, limits: { syncDefaultMs: 100 } });
    const late = await withEnvironment({ CODEX_FIXTURE_MODE: 'interruptible' }, () => call(name, args, repo));
    assert.equal(readResult(late).error?.code, 'TIMEOUT', late.content[0].text);
  });
}

test('a deprecated tool still takes an explicit mode async', async t => {
  const { call } = await connect(t);
  const task = started(await call('analyze', { task: 'Is it right?', mode: 'async' }, fixtureRepo()));
  assertTaskLimit(task);
  await finishedTask(task.taskHandle);
});

/** Calls while the user has not consented to host execution, so every call that goes on asks first. */
async function withoutConsent(run) {
  const accepted = process.env.COAGENT8_HOST_EXECUTION;
  delete process.env.COAGENT8_HOST_EXECUTION;
  try {
    return await run();
  } finally {
    if (accepted !== undefined) process.env.COAGENT8_HOST_EXECUTION = accepted;
  }
}

const IN_ROOT = /^Error \[INPUT_LIMIT\]: This session belongs to a root/;

/** Asserts that a call is refused before a form, a check or a turn, and returns the message. */
async function refusal({ call, forms }, name, args, repo, expected = IN_ROOT) {
  const [turnsBefore, formsBefore] = [turnCount(), forms.length];
  const result = await withoutConsent(() => call(name, args, repo));
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, expected);
  assert.deepEqual([turnCount(), forms.length], [turnsBefore, formsBefore], 'no turn and no form');
  return result.content[0].text;
}

for (const role of ROLES) {
  test(`a synchronous ${role} in a session of a root is refused, and both calls the refusal names go on`, async t => {
    const connected = await connect(t);
    const { call } = connected;
    const repo = fixtureRepo();
    const first = started(await call(role, REQUESTS[role], repo));
    const { sessionHandle } = await finishedTask(first.taskHandle);
    const marker = path.join(repo, 'check-ran');
    const checks = role === 'consult' ? {} : { checks: [`node -e "require('fs').writeFileSync('check-ran','')"`] };
    const again = { ...REQUESTS[role], session_handle: sessionHandle };
    const loop = role === 'delegate' ? { loop: true } : {};

    const text = await refusal(connected, role, { ...again, ...checks, ...loop, mode: 'sync' }, repo);
    assert.equal(fs.existsSync(marker), false);
    assert.ok(text.includes(`Call ${role} with mode: async and this session_handle`), text);
    assert.ok(text.includes(`session with action "send", task_handle=${first.taskHandle} and a message`), text);
    assert.equal(readRoot(first.rootHandle).calls, 1);

    // The default is async, so the advice to continue with session_handle needs no mode.
    for (const mode of [{ mode: 'async' }, {}]) {
      const next = started(await call(role, { ...again, ...mode }, repo));
      assert.equal(next.sessionHandle, sessionHandle);
      assert.equal(next.rootHandle, first.rootHandle);
      assert.equal((await finishedTask(next.taskHandle)).state, 'completed');
    }
    const latest = /task_handle=(task_\w+)/.exec(await refusal(connected, role, { ...again, mode: 'sync' }, repo))[1];
    const sent = started(await call('session', { action: 'send', task_handle: latest, message: 'Go on' }, repo));
    assert.equal(sent.sessionHandle, sessionHandle);
    assert.equal((await finishedTask(sent.taskHandle)).state, 'completed');
  });

  test(`a message that continues an ended ${role} says what to do now, as the answer of a started one does`, async t => {
    const repo = fixtureRepo();
    const sentBy = async clientName => {
      const { call } = await connect(t, clientName);
      const { taskHandle } = await finishedTask(started(await call(role, REQUESTS[role], repo)).taskHandle);
      const sent = started(await call('session', { action: 'send', task_handle: taskHandle, message: 'Go on' }, repo));
      assert.equal(sent.delivery, 'continued');
      assert.ok(sent.text.split('\n').includes(sent.next), sent.text);
      await finishedTask(sent.taskHandle);
      return sent;
    };
    const unknown = await sentBy('codex-mcp-client');
    assert.equal(unknown.wakeup, 'none');
    assert.match(unknown.next, /^Run wait_argv now in the foreground and wait for its end/);
    const known = await sentBy('claude-code');
    assert.equal(known.wakeup, 'background_wait');
    assert.match(known.next, /^Start wait_argv now as a background command/);
  });

  test(`the session of a synchronous ${role} belongs to no root and goes on in either mode`, async t => {
    const { call } = await connect(t);
    const repo = fixtureRepo();
    const sessionHandle = sessionOf(await call(role, { ...REQUESTS[role], mode: 'sync' }, repo));
    const again = { ...REQUESTS[role], session_handle: sessionHandle };
    const waited = await call(role, { ...again, mode: 'sync' }, repo);
    assert.equal(waited.isError, false, waited.content[0].text);
    assert.equal(sessionOf(waited), sessionHandle);
    const next = started(await call(role, again, repo));
    assert.equal(next.sessionHandle, sessionHandle);
    assert.equal((await finishedTask(next.taskHandle)).state, 'completed');
  });

  test(`a stopped ${role} goes on with the call its advice names, without a mode`, async t => {
    const { call } = await connect(t);
    const repo = fixtureRepo();
    const stopped = await withEnvironment(ENDINGS.codex.rate_limited, () => call(role, { ...REQUESTS[role], mode: 'sync' }, repo));
    assert.match(stopped.content[0].text, new RegExp(`^To continue: call ${role} again with this session_handle`, 'm'));
    const next = started(await call(role, { ...REQUESTS[role], session_handle: sessionOf(stopped) }, repo));
    assert.equal((await finishedTask(next.taskHandle)).state, 'completed');

    const task = await withEnvironment(ENDINGS.codex.rate_limited, async () =>
      finishedTask(started(await call(role, REQUESTS[role], repo)).taskHandle),
    );
    assert.equal(task.state, 'rate_limited');
    if (role === 'delegate') return;
    // Without its request the task takes no message, so the notice names the tool instead.
    await stripSessionTaskTexts(task.sessionHandle);
    const advice = new RegExp(`call ${role} again with session_handle=(\\S+) and`).exec(finishedTaskText(readTask(task.taskHandle)));
    const resumed = started(await call(role, { ...REQUESTS[role], session_handle: advice[1] }, repo));
    assert.equal(resumed.rootHandle, findRootOfTask(task.taskHandle).rootHandle);
    assert.equal((await finishedTask(resumed.taskHandle)).state, 'completed');
  });
}

test('a deprecated tool in a session of a root is refused with the call of the tool that has the session', async t => {
  const connected = await connect(t);
  const { call } = connected;
  const repo = fixtureRepo();
  const tasks = {};
  for (const role of ['consult', 'review']) {
    tasks[role] = await finishedTask(started(await call(role, REQUESTS[role], repo)).taskHandle);
  }
  for (const [name, args, role] of DEPRECATED) {
    const text = await refusal(connected, name, { ...args, session_handle: tasks[role].sessionHandle }, repo);
    assert.ok(text.includes(`Call ${role} with mode: async`), `${titleOf(name, args)}: ${text}`);
    assert.ok(text.includes(`task_handle=${tasks[role].taskHandle} `), text);
  }
});

test('the refusal names only calls that are accepted', async t => {
  const connected = await connect(t);
  const { call } = connected;
  const repo = fixtureRepo();
  const worker = await finishedTask(started(await call('delegate', REQUESTS.delegate, repo)).taskHandle);
  const asked = await finishedTask(started(await call('consult', REQUESTS.consult, repo)).taskHandle);
  const sync = (role, sessionHandle, workspace = repo) =>
    refusal(connected, role, { ...REQUESTS[role], mode: 'sync', session_handle: sessionHandle }, workspace);

  // Another tool cannot continue these sessions.
  assert.match(await sync('consult', worker.sessionHandle), /Call delegate with mode: async/);
  assert.match(await sync('delegate', asked.sessionHandle), /Call consult with mode: async/);

  // A message to the task of a loop reaches its worker, not the session of its reviewer.
  const thread = '33333333-aaaa-bbbb-cccc-123456789012';
  const { sessionHandle: reviewer } = await createSession('codex', repo, thread, 'read-only', 'review');
  const { rootHandle } = findRootOfTask(worker.taskHandle);
  await reserveRootCall(rootHandle, worker.taskHandle, reviewer);
  const ofReviewer = await sync('review', reviewer);
  assert.match(ofReviewer, /Call review with mode: async/);
  assert.doesNotMatch(ofReviewer, /send/);

  // A record without its request takes no message, and a task of another workspace is not shown.
  const elsewhere = await refusal(
    connected,
    'consult',
    { ...REQUESTS.consult, mode: 'sync', session_handle: asked.sessionHandle },
    fixtureRepo(),
    /^Error \[SESSION_INVALID\]: This session is not available in this workspace/,
  );
  assert.doesNotMatch(elsewhere, /task_/);
  await stripSessionTaskTexts(asked.sessionHandle);
  assert.doesNotMatch(await sync('consult', asked.sessionHandle), /send/);
});

/** Makes a stored session one that no turn of its CLI can resume. */
const UNUSABLE = {
  closed: { why: 'is closed', make: handle => closeSession(handle) },
  expired: {
    why: 'is expired',
    make: handle => storeRecord(handle, { ...storedRecord(handle), lastUsedAt: new Date(0).toISOString() }),
  },
  'never started': { why: 'never reached its CLI', make: handle => updateSession(handle, { threadId: null }) },
};

for (const role of ROLES) {
  for (const [state, { why, make }] of Object.entries(UNUSABLE)) {
    // A review needs nothing of its CLI's session: it goes on in one that never started.
    const goesOn = role === 'review' && state === 'never started';
    test(`a synchronous ${role} in a session of a root that ${why} names a way out that works`, async t => {
      const connected = await connect(t);
      const { call } = connected;
      const repo = fixtureRepo();
      const first = started(await call(role, REQUESTS[role], repo));
      const { sessionHandle } = await finishedTask(first.taskHandle);
      await make(sessionHandle);
      const sync = { ...REQUESTS[role], mode: 'sync', session_handle: sessionHandle };
      const refused = new RegExp(`^Error \\[SESSION_INVALID\\]: This session ${why} and takes no further ${role} call\\.`);

      const text = await refusal(connected, role, sync, repo, goesOn ? IN_ROOT : refused);
      const send = `session with action "send", task_handle=${first.taskHandle} and a message`;
      assert.ok(text.includes(send), text);
      const advised = goesOn ? `Call ${role} with mode: async and this session_handle` : `Call ${role} without session_handle`;
      assert.ok(text.includes(advised), text);

      const sent = started(await call('session', { action: 'send', task_handle: first.taskHandle, message: 'Go on' }, repo));
      assert.equal((await finishedTask(sent.taskHandle)).state, 'completed');

      const called = started(await call(role, goesOn ? { ...sync, mode: 'async' } : REQUESTS[role], repo));
      assert.equal(called.sessionHandle === sessionHandle, goesOn);
      assert.equal((await finishedTask(called.taskHandle)).state, 'completed');

      // A message that started a new session leaves the old task continued: its successor takes the next one.
      if (!goesOn && sent.sessionHandle !== sessionHandle && state !== 'expired') {
        const again = await refusal(connected, role, sync, repo, refused);
        assert.ok(again.includes(`action "send", task_handle=${sent.taskHandle} and a message`), again);
        const next = started(await call('session', { action: 'send', task_handle: sent.taskHandle, message: 'Go on' }, repo));
        assert.equal((await finishedTask(next.taskHandle)).state, 'completed');
      }
    });
  }

  test(`a ${role} whose closed session and record leave nothing to send to is named no message`, async t => {
    const connected = await connect(t);
    const { call } = connected;
    const repo = fixtureRepo();
    const { sessionHandle } = await finishedTask(started(await call(role, REQUESTS[role], repo)).taskHandle);
    await stripSessionTaskTexts(sessionHandle);
    await closeSession(sessionHandle);
    const sync = { ...REQUESTS[role], mode: 'sync', session_handle: sessionHandle };
    const text = await refusal(connected, role, sync, repo, /^Error \[SESSION_INVALID\]: This session is closed/);
    assert.doesNotMatch(text, /send/);
    const next = started(await call(role, REQUESTS[role], repo));
    assert.equal((await finishedTask(next.taskHandle)).state, 'completed');
  });
}

test('the refusal of an unusable session by the turn itself comes only after the consent form', async t => {
  const { call, forms } = await connect(t);
  const repo = fixtureRepo();
  const { sessionHandle } = await finishedTask(started(await call('consult', REQUESTS.consult, repo)).taskHandle);
  await closeSession(sessionHandle);
  const result = await withoutConsent(() => call('consult', { ...REQUESTS.consult, session_handle: sessionHandle }, repo));
  assert.equal(result.isError, true);
  assert.equal(forms.length, 1);
});

for (const role of ['consult', 'review']) {
  test(`a message to a ${role} whose record lost its request is refused with a call that goes on`, async t => {
    const { call } = await connect(t);
    const repo = fixtureRepo();
    const { taskHandle, sessionHandle } = await finishedTask(started(await call(role, REQUESTS[role], repo)).taskHandle);
    await stripSessionTaskTexts(sessionHandle);
    const refusedText = async () => {
      const before = turnCount();
      const refused = await call('session', { action: 'send', task_handle: taskHandle, message: 'Go on' }, repo);
      assert.equal(refused.isError, true);
      assert.match(refused.content[0].text, /^Error \[INPUT_LIMIT\]: The record of this \w+ task does not hold its request/);
      assert.equal(turnCount(), before);
      return refused.content[0].text;
    };

    const text = await refusedText();
    assert.ok(text.includes(`Call ${role} again with ${continueArguments(role, `session_handle=${sessionHandle}`)}.`), text);
    const next = started(await call(role, { ...REQUESTS[role], session_handle: sessionHandle }, repo));
    assert.equal(next.sessionHandle, sessionHandle);
    assert.equal((await finishedTask(next.taskHandle)).state, 'completed');

    // Without the CLI's session the call has to bring the request; only a review still goes on in the session.
    await updateSession(sessionHandle, { threadId: null });
    const kept = role === 'review' ? { session_handle: sessionHandle } : {};
    const named = role === 'review' ? ` and session_handle=${sessionHandle}` : '';
    assert.ok((await refusedText()).includes(`Call ${role} again with the full request${named}.`));
    const fresh = started(await call(role, { ...REQUESTS[role], ...kept }, repo));
    assert.equal((await finishedTask(fresh.taskHandle)).state, 'completed');
    await closeSession(sessionHandle);
    assert.ok((await refusedText()).includes(`Call ${role} again with the full request.`));
  });
}

for (const role of ROLES) {
  test(`the notice of a continued ${role} names the task that takes the message, and it does`, async t => {
    const { call } = await connect(t);
    const repo = fixtureRepo();
    const first = await withEnvironment(ENDINGS.codex.rate_limited, async () =>
      finishedTask(started(await call(role, REQUESTS[role], repo)).taskHandle),
    );
    const send = async taskHandle => call('session', { action: 'send', task_handle: taskHandle, message: 'Go on' }, repo);
    const second = started(await send(first.taskHandle));
    await finishedTask(second.taskHandle);

    const notice = finishedTaskText(readTask(first.taskHandle));
    const named = /was already continued by (task_\w+); send to (task_\w+) instead\./.exec(notice);
    assert.ok(named, notice);
    assert.deepEqual([named[1], named[2]], [second.taskHandle, second.taskHandle]);
    assert.doesNotMatch(notice, /call session with action "send"/);
    const refused = await send(first.taskHandle);
    assert.ok(refused.content[0].text.includes(named[0]), refused.content[0].text);
    assert.equal((await finishedTask(started(await send(named[2])).taskHandle)).state, 'completed');
  });

  test(`a ${role} under a cancelled root is named no message and no session`, async t => {
    const connected = await connect(t);
    const { call } = connected;
    const repo = fixtureRepo();
    const first = await withEnvironment(ENDINGS.codex.rate_limited, async () =>
      finishedTask(started(await call(role, REQUESTS[role], repo)).taskHandle),
    );
    await call('session', { action: 'cancel', root_handle: first.rootHandle }, repo);

    const notice = finishedTaskText(readTask(first.taskHandle));
    assert.ok(notice.includes(`call ${role} again with the full request;`), notice);
    const sync = { ...REQUESTS[role], mode: 'sync', session_handle: first.sessionHandle };
    const expected = /^Error \[ABORTED\]: The root of this session was cancelled/;
    const text = await refusal(connected, role, sync, repo, expected);
    assert.ok(text.includes(`Call ${role} without session_handle.`), text);
    assert.doesNotMatch(text, /send/);
    assert.equal((await finishedTask(started(await call(role, REQUESTS[role], repo)).taskHandle)).state, 'completed');
  });

  test(`a synchronous ${role} beside a running task of its session is told to wait, and the message is taken`, async t => {
    const connected = await connect(t);
    const { call } = connected;
    const repo = fixtureRepo();
    const running = await withEnvironment({ CODEX_FIXTURE_MODE: 'interruptible' }, async () => {
      const task = started(await call(role, REQUESTS[role], repo));
      await until(() => readRoot(task.rootHandle).tasks[0].sessionHandle, 30_000, 'the session');
      return task;
    });
    const sync = { ...REQUESTS[role], mode: 'sync', session_handle: running.sessionHandle };
    const text = await refusal(connected, role, sync, repo);
    assert.ok(text.includes(`Once task ${running.taskHandle} has ended, call ${role} with mode: async`), text);
    const sent = await call('session', { action: 'send', task_handle: running.taskHandle, message: 'Go on' }, repo);
    assert.notEqual(sent.isError, true, sent.content[0].text);
    // The turn does not end by itself.
    await call('session', { action: 'cancel', task_handle: running.taskHandle }, repo);
    await finishedTask(running.taskHandle);
  });
}

/** A rate-limited task and its continuations, `length` tasks in all, each started by a message to the one before. */
async function chainOf(t, role, length) {
  const connected = await connect(t);
  const { call } = connected;
  const repo = fixtureRepo();
  const send = taskHandle => call('session', { action: 'send', task_handle: taskHandle, message: 'Go on' }, repo);
  const first = await withEnvironment(ENDINGS.codex.rate_limited, async () =>
    finishedTask(started(await call(role, REQUESTS[role], repo)).taskHandle),
  );
  const tasks = [first];
  while (tasks.length < length) tasks.push(await finishedTask(started(await send(tasks.at(-1).taskHandle)).taskHandle));
  return { ...connected, repo, send, tasks };
}

const continuedBy = (task, successor, next) => `Task ${task.taskHandle} was already continued by ${successor.taskHandle}; ${next} instead.`;

/** The notice of a task and the refusal of a message to it, which have to name the same way on. */
async function adviceOf(send, { taskHandle }) {
  const refused = await send(taskHandle);
  assert.equal(refused.isError, true);
  assert.match(refused.content[0].text, /^Error \[SESSION_BUSY\]/);
  return [finishedTaskText(readTask(taskHandle)), refused.content[0].text];
}

/** Takes the named call: a new one that brings the full request and no session. */
async function assertNewCallNamed({ call, send, repo }, role, task, successor) {
  for (const text of await adviceOf(send, task)) {
    assert.ok(text.includes(continuedBy(task, successor, `call ${role} again with the full request`)), text);
  }
  const next = started(await call(role, REQUESTS[role], repo));
  assert.equal((await finishedTask(next.taskHandle)).state, 'completed');
}

for (const role of ROLES) {
  test(`every text about a ${role} continued twice names the last task, which takes the message`, async t => {
    const { send, tasks } = await chainOf(t, role, 3);
    const [a, b, c] = tasks;
    for (const text of await adviceOf(send, a)) {
      assert.ok(text.includes(continuedBy(a, b, `send to ${c.taskHandle}`)), text);
    }
    assert.equal((await finishedTask(started(await send(c.taskHandle)).taskHandle)).state, 'completed');
  });
}

test('a continued consult whose texts delete_history removed is still refused with its continuation', async t => {
  const chain = await chainOf(t, 'consult', 2);
  const [a, b] = chain.tasks;
  assert.equal(b.sessionHandle, a.sessionHandle);
  const closed = await chain.call('session', { action: 'close', session_handle: a.sessionHandle, delete_history: true }, chain.repo);
  assert.notEqual(closed.isError, true, closed.content[0].text);
  assert.equal(holdsTaskRequest(readTask(a.taskHandle)), false);

  const before = turnCount();
  await assertNewCallNamed(chain, 'consult', a, b);
  // The named call ran the only turn: neither refused advice started one.
  assert.equal(turnCount(), before + 1);
  assert.equal(readTask(a.taskHandle).continuedBy, b.taskHandle);
});

test('a chain whose last task has a closed session and no task text names a new call', async t => {
  const chain = await chainOf(t, 'delegate', 2);
  const [a, b] = chain.tasks;
  const { originalTask: _text, ...record } = storedRecord(b.taskHandle);
  storeRecord(b.taskHandle, record);
  await closeSession(b.sessionHandle);
  await assertNewCallNamed(chain, 'delegate', a, b);
});

test('an interrupted task under a cancelled root names a new call, not its successor', async t => {
  const chain = await chainOf(t, 'consult', 2);
  const [a, b] = chain.tasks;
  await chain.call('session', { action: 'cancel', root_handle: a.rootHandle }, chain.repo);
  const interrupted = finishedTaskText({ ...readTask(a.taskHandle), state: 'interrupted' });
  assert.ok(interrupted.includes(continuedBy(a, b, 'call consult again with the full request')), interrupted);
  await assertNewCallNamed(chain, 'consult', a, b);
});

test('continuations of damaged records that form a cycle end in a new call', async t => {
  const chain = await chainOf(t, 'consult', 2);
  const [a, b] = chain.tasks;
  storeRecord(b.taskHandle, { ...storedRecord(b.taskHandle), continuedBy: a.taskHandle });
  await assertNewCallNamed(chain, 'consult', a, b);
});

for (const [state, damage] of [
  ['damaged', handle => storeRecord(handle, 'damaged')],
  ['gone', handle => removeRecord(handle)],
]) {
  test(`a successor that is ${state} leaves a new call`, async t => {
    const chain = await chainOf(t, 'consult', 2);
    const [a, b] = chain.tasks;
    damage(b.taskHandle);
    fs.rmSync(path.join(endNotesPath(), `${b.taskHandle}.json`), { force: true });
    await assertNewCallNamed(chain, 'consult', a, b);
  });
}

/** Stored texts that leave no room for one more byte. */
const FULL = {
  count: () => ({ messages: Array(MAX_TASK_MESSAGES).fill('m') }),
  bytes: () => ({ originalTask: 'a'.repeat(MAX_STORED_TASK_CHAIN_BYTES), messages: [] }),
};
const fill = (handle, by) => storeRecord(handle, { ...storedRecord(handle), ...FULL[by]() });

for (const by of Object.keys(FULL)) {
  for (const role of ['consult', 'delegate']) {
    test(`a ${role} whose message chain is full by ${by} is named a new call in its session`, async t => {
      const { call, send, repo, tasks } = await chainOf(t, role, 1);
      const [{ taskHandle, sessionHandle }] = tasks;
      fill(taskHandle, by);
      const notice = finishedTaskText(readTask(taskHandle));
      assert.ok(notice.includes(`call ${role} again with session_handle=${sessionHandle}`), notice);
      assert.doesNotMatch(notice, /action "send"/);
      assert.match((await send(taskHandle)).content[0].text, /^Error \[INPUT_LIMIT\]: .*limit/);
      const next = started(await call(role, { ...REQUESTS[role], session_handle: sessionHandle }, repo));
      assert.equal((await finishedTask(next.taskHandle)).state, 'completed');
    });
  }
}

test('a continued task whose chain is full is refused with its continuation, not the limit', async t => {
  const { send, tasks } = await chainOf(t, 'consult', 2);
  const [a, b] = tasks;
  fill(a.taskHandle, 'bytes');
  const refused = (await send(a.taskHandle)).content[0].text;
  assert.ok(refused.includes(continuedBy(a, b, `send to ${b.taskHandle}`)), refused);
});

test('a task whose session runs another turn is still named a message, accepted once the turn ends', async t => {
  const { send, tasks } = await chainOf(t, 'consult', 1);
  const [{ taskHandle, sessionHandle }] = tasks;
  const { data } = await acquireSessionTurn(sessionHandle);
  let held = true;
  const release = async () => {
    if (held) await releaseSessionTurn(sessionHandle, data.token);
    held = false;
  };
  t.after(release);
  const notice = finishedTaskText(readTask(taskHandle));
  assert.ok(notice.includes(`action "send", task_handle=${taskHandle}`), notice);
  const refused = await send(taskHandle);
  assert.match(refused.content[0].text, /^Error \[SESSION_BUSY\]: .*is currently busy executing another turn/);
  await release();
  assert.equal((await finishedTask(started(await send(taskHandle)).taskHandle)).state, 'completed');
});

test('a task whose root is damaged is named a new call without its session', async t => {
  const { call, repo, tasks } = await chainOf(t, 'consult', 1);
  const [{ taskHandle, rootHandle }] = tasks;
  const record = storedRecord(rootHandle);
  storeRecord(rootHandle, 'damaged');
  t.after(() => storeRecord(rootHandle, record));
  const notice = finishedTaskText(readTask(taskHandle));
  assert.ok(notice.includes('call consult again with the full request;'), notice);
  const next = started(await call('consult', REQUESTS.consult, repo));
  assert.equal((await finishedTask(next.taskHandle)).state, 'completed');
});

test('a running task whose chain, with what waits, is full takes no message', async t => {
  const { tasks } = await chainOf(t, 'consult', 1);
  const running = { ...tasks[0], state: 'running', messages: Array(MAX_TASK_MESSAGES - 1).fill('m') };
  assert.ok('send' in wayOn(running));
  assert.ok('again' in wayOn({ ...running, queuedMessages: ['m'] }));
});

test('a running consult without its stored request is named a message, which it takes; once ended, a new call', async t => {
  const connected = await chainOf(t, 'consult', 1);
  const { call, send, repo, tasks } = connected;
  const [{ taskHandle, sessionHandle }] = tasks;
  // No room is left in the chain of the session, so the next task in it keeps no request.
  fill(taskHandle, 'count');
  const running = await withEnvironment({ CODEX_FIXTURE_MODE: 'interruptible' }, async () => {
    const task = started(await call('consult', { ...REQUESTS.consult, session_handle: sessionHandle }, repo));
    await until(() => readRoot(task.rootHandle).tasks[0].sessionHandle, 30_000, 'the session');
    return task;
  });
  const record = readTask(running.taskHandle);
  assert.equal(record.state, 'running');
  assert.equal(holdsTaskRequest(record), false);
  assert.deepEqual(wayOn(record), { send: running.taskHandle });
  assert.ok('again' in wayOn({ ...record, state: 'completed' }));

  const sync = { ...REQUESTS.consult, mode: 'sync', session_handle: sessionHandle };
  const text = await refusal(connected, 'consult', sync, repo);
  assert.ok(text.includes(`action "send", task_handle=${running.taskHandle}`), text);
  const sent = await send(running.taskHandle);
  assert.notEqual(sent.isError, true, sent.content[0].text);
  // The turn does not end by itself.
  await call('session', { action: 'cancel', task_handle: running.taskHandle }, repo);
  await finishedTask(running.taskHandle);
});

for (const [state, change, way] of [
  ['damaged', () => 'damaged', 'send'],
  ['cancelled', root => ({ ...root, state: 'cancelled' }), 'again'],
]) {
  test(`a task that still runs under a ${state} root is named ${way}, once ended a new call`, async t => {
    const { call } = await connect(t);
    const repo = fixtureRepo();
    const running = await withEnvironment({ CODEX_FIXTURE_MODE: 'interruptible' }, async () => {
      const task = started(await call('consult', REQUESTS.consult, repo));
      await until(() => readRoot(task.rootHandle).tasks[0].sessionHandle, 30_000, 'the session');
      return task;
    });
    const record = readTask(running.taskHandle);
    const root = storedRecord(running.rootHandle);
    storeRecord(running.rootHandle, change(root));
    try {
      assert.ok(way in wayOn(record));
      assert.ok('again' in wayOn({ ...record, state: 'completed' }));
      if (way === 'send') {
        const sent = await call('session', { action: 'send', task_handle: running.taskHandle, message: 'Go on' }, repo);
        assert.notEqual(sent.isError, true, sent.content[0].text);
      }
    } finally {
      storeRecord(running.rootHandle, root);
      await call('session', { action: 'cancel', task_handle: running.taskHandle }, repo);
      await finishedTask(running.taskHandle);
    }
  });
}

test('a task that is being continued is named itself, and takes the message after that start failed', async t => {
  const { send, tasks } = await chainOf(t, 'consult', 1);
  const [a] = tasks;
  const successor = createTaskHandle();
  await claimTaskContinuation(a.taskHandle, successor);
  const text = `Task ${a.taskHandle} is being continued by ${successor} right now; send to ${a.taskHandle} again in a moment.`;
  for (const advice of await adviceOf(send, a)) assert.ok(advice.includes(text), advice);

  await releaseTaskContinuation(a.taskHandle, successor);
  assert.equal((await finishedTask(started(await send(a.taskHandle)).taskHandle)).state, 'completed');
});

test('a continuation of the last task that has no record yet names that task, and its record once written', async t => {
  const { send, tasks } = await chainOf(t, 'consult', 2);
  const [a, b] = tasks;
  const successor = createTaskHandle();
  await claimTaskContinuation(b.taskHandle, successor);
  const waiting = `Task ${a.taskHandle} was already continued by ${b.taskHandle}, which is being continued right now; send to ${b.taskHandle} again in a moment.`;
  for (const advice of await adviceOf(send, a)) assert.ok(advice.includes(waiting), advice);

  const { continuedBy: _by, continuedByPid: _pid, continuedByIdentity: _identity, ...record } = readTask(b.taskHandle);
  await writeTask({ ...record, taskHandle: successor, continues: b.taskHandle });
  // B completed, so it has no notice that advises.
  const [, refused] = await adviceOf(send, b);
  assert.ok(refused.includes(continuedBy(b, { taskHandle: successor }, `send to ${successor}`)), refused);
});

test('a claim in flight under a cancelled root names a new call, not a message', async t => {
  const chain = await chainOf(t, 'consult', 1);
  const [a] = chain.tasks;
  const successor = createTaskHandle();
  await claimTaskContinuation(a.taskHandle, successor);
  await chain.call('session', { action: 'cancel', root_handle: a.rootHandle }, chain.repo);
  await assertNewCallNamed(chain, 'consult', a, { taskHandle: successor });
});

test('a refused synchronous call names no message while the task is being continued', async t => {
  const chain = await chainOf(t, 'consult', 1);
  const [a] = chain.tasks;
  await claimTaskContinuation(a.taskHandle, createTaskHandle());
  const sync = { ...REQUESTS.consult, mode: 'sync', session_handle: a.sessionHandle };
  assert.doesNotMatch(await refusal(chain, 'consult', sync, chain.repo), /send/);
});

/** Runs the wait command of a start answer with the source of this checkout; `kill` ends it early. */
function runWait({ waitArgv, waitEnv }) {
  const args = ['--require', 'tsx/cjs', path.resolve(__dirname, '../../../src/index.ts'), ...waitArgv.slice(2)];
  const child = spawn(process.execPath, args, { env: { ...process.env, ...waitEnv }, windowsHide: true });
  let out = '';
  child.stdout.on('data', chunk => (out += chunk));
  child.stderr.resume();
  const ended = new Promise((resolve, reject) => {
    child.on('error', reject);
    child.on('close', code => resolve({ code, out }));
  });
  return { ended, kill: () => child.kill() };
}

for (const role of ROLES) {
  test(`the answer of a started ${role} says what to do now, in the text and in the structured content`, async t => {
    const repo = fixtureRepo();
    const nextOf = async clientName => {
      const { call } = await connect(t, clientName);
      const { text, next, wakeup, taskHandle } = started(await call(role, REQUESTS[role], repo));
      assert.ok(text.split('\n').includes(next), text);
      await finishedTask(taskHandle);
      return { next, wakeup };
    };
    const known = await nextOf('claude-code');
    assert.equal(known.wakeup, 'background_wait');
    assert.match(known.next, /^Start wait_argv now as a background command: you are woken when it exits\./);
    const unknown = await nextOf('codex-mcp-client');
    assert.equal(unknown.wakeup, 'none');
    assert.match(unknown.next, /^Run wait_argv now in the foreground and wait for its end/);
    assert.match(unknown.next, /ends without the result, read the result with the session tool, action task\./);
    for (const { next } of [known, unknown]) assert.equal(/Do not edit this work tree/.test(next), role !== 'consult');
  });
}

test('a client without a known wake-up gets the result as its answer says, also after its shell ended the wait', async t => {
  const { call } = await connect(t);
  const repo = fixtureRepo();
  const task = await withEnvironment({ CODEX_FIXTURE_MODE: 'interruptible' }, async () =>
    started(await call('consult', REQUESTS.consult, repo)),
  );
  const cut = runWait(task);
  cut.kill();
  assert.equal((await cut.ended).out, '');
  assert.equal(readTask(task.taskHandle).state, 'running', 'the task goes on');

  const again = runWait(task);
  await call('session', { action: 'cancel', task_handle: task.taskHandle }, repo);
  const { out } = await again.ended;
  const { result } = await finishedTask(task.taskHandle);
  assert.ok(out.includes('state: cancelled'), out);
  assert.ok(out.includes(result.text), out);

  const read = await call('session', { action: 'task', task_handle: task.taskHandle }, repo);
  assert.ok(read.content[0].text.includes(result.text));
});

test('a repeated request says how to read a task that has ended', async t => {
  const { call } = await connect(t);
  const repo = fixtureRepo();
  const request = { ...REQUESTS.consult, request_id: 'ended' };
  const { taskHandle } = started(await call('consult', request, repo));
  await finishedTask(taskHandle);
  const repeated = started(await call('consult', request, repo));
  assert.equal(repeated.taskHandle, taskHandle);
  assert.equal(repeated.next, 'Read the result with the session tool, action task.');
});
