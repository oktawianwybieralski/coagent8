'use strict';

require('../helpers/open-state.cjs');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');

// #262: a turn that stops at the provider's limit ends `rate_limited`, with the reset when its error gives one.

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent8-rate-limited-'));
process.env.coagent8_DIR = path.join(tempDir, 'data');
process.env.coagent8_END_NOTES_DIR = path.join(tempDir, 'notes');
const { startBackgroundTask, stopActiveDelegations } = require('../../src/execution/delegation.ts');
const { readTask, finishedTaskText, claimTaskContinuation, writeTask, createTaskHandle } = require('../../src/sessions/tasks.ts');
const { ToolError } = require('../../src/contracts/index.ts');
const { parseResumeAfter } = require('../../src/backends/rate-limit.ts');
const { createSession, closeSession, updateSession } = require('../../src/sessions/session.ts');
const { handleSession } = require('../../src/mcp/tools/session.tool.ts');
const { runWaitCli } = require('../../src/sessions/wait-cli.ts');
const { storeRecord, storedRecord } = require('../helpers/records.cjs');

test.after(async () => {
  await stopActiveDelegations();
  fs.rmSync(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

const SESSION = 'syn_sess_0123456789abcdef01234567';
const THREAD = '22222222-aaaa-bbbb-cccc-123456789012';

// The notice names what the session still knows, so the tasks of this file run in a stored one.
test.beforeEach(async () => {
  const session = await createSession('claude', tempDir, THREAD);
  storeRecord(SESSION, { ...storedRecord(session.sessionHandle), sessionHandle: SESSION });
});
const unchanged = role => `The ${role} turn was told to leave the workspace unchanged, but nothing enforces that: check git status.`;
const KEPT = {
  delegate: 'The work done so far is kept in the workspace: inspect it with git status and git diff.',
  consult: unchanged('consult'),
  review: unchanged('review'),
};

function outcomeWith(error) {
  return {
    isError: true,
    provider: 'claude',
    result: { status: 'failed', isError: true, output: 'partial', error, truncated: false, continuationAvailable: true },
    sessionHandle: SESSION,
    meta: {},
    warnings: [],
  };
}

/** Starts a task whose turn ends as `end` says: an outcome, or a thrown error. */
async function runTask(end, extra = {}) {
  const started = await startBackgroundTask({
    role: 'delegate',
    publicInput: 'Add a file',
    args: {},
    cwd: tempDir,
    scope: ['src/a.ts'],
    checks: ['npm test'],
    format: outcome => ({ text: `Error [${outcome.result.error?.code}]: ${outcome.result.error?.message}`, isError: outcome.isError }),
    options: {},
    ...extra,
    run: async env => {
      await env.onTurnStart({ sessionHandle: SESSION, backend: 'claude', model: null });
      await delay(10);
      if (end instanceof Error) throw end;
      return end;
    },
  });
  assert.ok(started.task, 'the turn started, so a task was recorded');
  const deadline = Date.now() + 10000;
  for (;;) {
    const task = readTask(started.task.taskHandle);
    if (task.state !== 'running') return task;
    assert.ok(Date.now() < deadline, 'the task finished in time');
    await delay(20);
  }
}

test('RATE_LIMITED with an ISO reset ends rate_limited and keeps the reset, scope and checks', async () => {
  const task = await runTask(
    outcomeWith({
      code: 'RATE_LIMITED',
      retryable: true,
      message: "You've hit your 5-hour limit. Limit resets at 2026-11-29T21:00:00.000Z.",
    }),
  );
  assert.equal(task.state, 'rate_limited');
  assert.equal(task.resumeAfter, '2026-11-29T21:00:00.000Z');
  assert.equal(task.sessionHandle, SESSION);
  assert.deepEqual(task.scope, ['src/a.ts']);
  assert.deepEqual(task.checks, ['npm test']);
  const text = finishedTaskText(task);
  assert.match(text, /stopped at the provider's limit/);
  assert.match(text, /kept in the workspace/);
  assert.match(text, /The limit resets at 2026-11-29T21:00:00\.000Z\./);
  assert.match(text, new RegExp(`call session with action "send", task_handle=${task.taskHandle} and a short message such as "continue"`));
  assert.match(text, /choose another backend/);
  assert.match(text, /Original scope: src\/a\.ts\./);
  assert.match(text, /Original checks: 1 \(kept by session send\)\./);
  assert.doesNotMatch(text, /npm test/, 'a check command is never presented');
  assert.match(text, /Error \[RATE_LIMITED\]/, 'the stored result follows the notice');
});

test('a structured reset field wins over the message', async () => {
  const task = await runTask(
    outcomeWith({ code: 'RATE_LIMITED', retryable: true, message: 'Usage limit reached', resetsAt: '2026-12-01T08:00:00.000Z' }),
  );
  assert.equal(task.state, 'rate_limited');
  assert.equal(task.resumeAfter, '2026-12-01T08:00:00.000Z');
});

test('a relative reset counts from the time the error was recorded', async () => {
  const before = Date.now();
  const task = await runTask(
    outcomeWith({
      code: 'RATE_LIMITED',
      retryable: true,
      message: 'Individual quota reached. Please upgrade your subscription. Resets in 109h59m8s.',
    }),
  );
  const after = Date.now();
  assert.equal(task.state, 'rate_limited');
  const span = (109 * 3600 + 59 * 60 + 8) * 1000;
  const at = Date.parse(task.resumeAfter);
  assert.ok(at >= before + span && at <= after + span, `${task.resumeAfter} is 109h59m8s after the error`);
});

test('without a reset time the task is rate_limited with no resumeAfter, and the text says unknown', async () => {
  const task = await runTask(outcomeWith({ code: 'RATE_LIMITED', retryable: true, message: 'HTTP 429 Too Many Requests' }));
  assert.equal(task.state, 'rate_limited');
  assert.equal('resumeAfter' in task, false);
  assert.match(finishedTaskText(task), /The limit resets at unknown\./);
});

test('without a reset time the task takes the one its session recorded, only while it is still ahead', async () => {
  // A turn in a fresh native session leaves the session's earlier value in place.
  const session = await createSession('claude', tempDir, '11111111-aaaa-bbbb-cccc-123456789012', 'read-only', 'review');
  const record = storedRecord(session.sessionHandle);
  const outcome = {
    ...outcomeWith({ code: 'RATE_LIMITED', retryable: true, message: 'Usage limit reached.' }),
    sessionHandle: session.sessionHandle,
  };
  const ahead = new Date(Date.now() + 3600 * 1000).toISOString();
  storeRecord(session.sessionHandle, { ...record, resumeAfter: ahead });
  assert.equal((await runTask(outcome)).resumeAfter, ahead);
  storeRecord(session.sessionHandle, { ...record, resumeAfter: new Date(Date.now() - 60_000).toISOString() });
  const task = await runTask(outcome);
  assert.equal(task.state, 'rate_limited');
  assert.equal(task.resumeAfter, undefined);
});

test('a thrown RATE_LIMITED also ends rate_limited; other errors still end failed', async () => {
  const thrown = await runTask(new ToolError('RATE_LIMITED', 'Rate limit exceeded. Try again in 2 hours.'));
  assert.equal(thrown.state, 'rate_limited');
  assert.ok(thrown.resumeAfter);
  const failed = await runTask(outcomeWith({ code: 'AUTH_REQUIRED', retryable: false, message: 'Sign in again.' }));
  assert.equal(failed.state, 'failed');
  assert.equal('resumeAfter' in failed, false);
  assert.doesNotMatch(finishedTaskText(failed), /provider's limit/);
  const thrownFailure = await runTask(new ToolError('PROCESS_ERROR', 'boom'));
  assert.equal(thrownFailure.state, 'failed');
});

test('a consult task that stops at the limit names its own tool and no scope', async () => {
  const task = await runTask(outcomeWith({ code: 'RATE_LIMITED', retryable: true, message: 'Limit resets at 2026-11-29T21:00:00Z.' }), {
    role: 'consult',
    scope: [],
    checks: undefined,
  });
  assert.equal(task.state, 'rate_limited');
  const text = finishedTaskText(task);
  assert.match(text, new RegExp(`call consult again with session_handle=${SESSION}`));
  assert.doesNotMatch(text, /Original scope/);
});

test('check commands are never presented and a credential in a scope path is redacted, while the record keeps both', async () => {
  const secret = 'sk-test-abc123def456ghi789jkl012mno345';
  const password = 'my-private-value';
  const pathSecret = 'ghp_0123456789abcdefghijABCDEFGHIJ012345';
  // No redaction rule recognizes a credential passed as a separate argument.
  const checks = [`curl -H "Authorization: Bearer ${secret}" https://example.invalid/health`, `tool --password ${password}`];
  const scopePath = `src/${pathSecret}/a.ts`;
  const task = await runTask(outcomeWith({ code: 'RATE_LIMITED', retryable: true, message: 'HTTP 429 Too Many Requests' }), {
    scope: [scopePath],
    checks,
  });
  assert.equal(task.state, 'rate_limited');
  assert.deepEqual(task.checks, checks, 'the private record keeps the checks as given');
  assert.deepEqual(task.scope, [scopePath]);

  const notice = finishedTaskText(task);
  assert.match(notice, /Original checks: 2 \(kept by session send\)\./);
  assert.match(notice, /Original scope: src\/ghp_\*\*\*\[REDACTED\]\*\*\*/);

  const read = await handleSession({ action: 'task', task_handle: task.taskHandle }, tempDir);
  const structured = JSON.stringify(read.structuredContent);
  const out = [];
  const sink = { write: chunk => out.push(String(chunk)) };
  assert.equal(await runWaitCli([task.taskHandle, '--timeout-ms', '0'], sink, sink), 1);
  for (const [where, text] of [
    ['notice', notice],
    ['session text', read.content[0].text],
    ['session structuredContent', structured],
    ['wait CLI', out.join('')],
  ]) {
    assert.doesNotMatch(text, new RegExp(secret), `${where} hides the check's token`);
    assert.doesNotMatch(text, new RegExp(password), `${where} hides the check's separate password argument`);
    assert.doesNotMatch(text, /--password|curl -H/, `${where} shows no check command`);
    assert.doesNotMatch(text, new RegExp(pathSecret), `${where} hides the scope's token`);
  }
  assert.equal('checks' in read.structuredContent, false);
  assert.equal(read.structuredContent.checksCount, 2);
  assert.match(read.structuredContent.scope[0], /^src\/ghp_\*\*\*\[REDACTED\]\*\*\*/);
});

test('parseResumeAfter reads ISO, relative and structured forms, and nothing else', () => {
  const at = Date.parse('2026-11-30T00:00:00.000Z');
  assert.equal(parseResumeAfter({ message: 'Limit resets at 2026-11-29T21:00:00.000Z.' }, at), '2026-11-29T21:00:00.000Z');
  assert.equal(parseResumeAfter({ message: 'Resets in 109h59m8s.' }, at), new Date(at + (109 * 3600 + 59 * 60 + 8) * 1000).toISOString());
  assert.equal(parseResumeAfter({ message: 'try again in 5 minutes and 3 seconds' }, at), new Date(at + 303000).toISOString());
  assert.equal(parseResumeAfter({ message: 'x', resetsAt: '2026-12-01T08:00:00Z' }, at), '2026-12-01T08:00:00.000Z');
  assert.equal(parseResumeAfter({ message: 'resets 10pm (Europe/Warsaw)' }, at), undefined);
  assert.equal(parseResumeAfter({ message: 'HTTP 429 Too Many Requests' }, at), undefined);
  assert.equal(parseResumeAfter(undefined, at), undefined);
});

const NOTICE = {
  delegate: task => [
    KEPT.delegate,
    'The limit resets at 2026-11-29T21:00:00.000Z.',
    `To continue after it resets without restating the task, call session with action "send", task_handle=${task.taskHandle} and a short message such as "continue"; or choose another backend for a new delegate call.`,
    'Original scope: src/a.ts.',
    'Original checks: 1 (kept by session send).',
  ],
  consult: () => [
    KEPT.consult,
    'The limit resets at 2026-11-29T21:00:00.000Z.',
    `To continue after it resets, call consult again with session_handle=${SESSION} and a task that says how to go on; or choose another backend for a new session.`,
  ],
  review: () => [
    KEPT.review,
    'The limit resets at 2026-11-29T21:00:00.000Z.',
    `To continue after it resets, call review again with session_handle=${SESSION} and whichever of target, task, checks and reviewer_checks you passed; or choose another backend for a new session.`,
  ],
};

// The consult and review records hold no request; a delegate is continued through session send even then.
for (const [role, lines] of Object.entries(NOTICE)) {
  test(`the notice of a ${role} task at the limit says how to continue it (#505)`, async () => {
    const error = { code: 'RATE_LIMITED', retryable: true, message: 'Limit resets at 2026-11-29T21:00:00Z.' };
    const task = await runTask(outcomeWith(error), role === 'delegate' ? {} : { role, scope: [], checks: undefined });
    const notice = ["The turn stopped at the provider's limit (RATE_LIMITED); it is not resumed automatically.", ...lines(task)];
    const text = finishedTaskText(task);
    assert.ok(text.startsWith(`${notice.join('\n')}\n\n`), text);
  });
}

/** The line of the notice that says how to continue a task whose session is `sessionHandle`. */
const wayOn = task => finishedTaskText(task).split('\n')[3];
const limited = () => outcomeWith({ code: 'RATE_LIMITED', retryable: true, message: 'Usage limit reached.' });
const call = (role, what) => `To continue after it resets, call ${role} again with ${what}; or choose another backend for a new session.`;

// Each case is a state of the session and what the notice of each role then names.
for (const [state, make, expected] of [
  [
    'never reached its CLI',
    () => updateSession(SESSION, { threadId: null }),
    { delegate: 'the full request', consult: 'the full request', review: `the full request and session_handle=${SESSION}` },
  ],
  ['is closed', () => closeSession(SESSION), { delegate: 'the full request', consult: 'the full request', review: 'the full request' }],
]) {
  for (const [role, what] of Object.entries(expected)) {
    test(`the notice of a ${role} task without its request, whose session ${state}, names what a new call needs`, async () => {
      const task = await runTask(limited(), role === 'delegate' ? {} : { role, scope: [], checks: undefined });
      await make();
      assert.equal(wayOn(task), call(role, what));
    });
  }
}

test('the notice names a message only when a session can take it', async () => {
  const task = await runTask(limited(), { taskMetadata: { originalTask: 'Add a file' } });
  await closeSession(SESSION);
  // With its task text a message starts a new session.
  assert.match(wayOn(task), /call session with action "send"/);
  const without = await runTask(outcomeWith({ code: 'RATE_LIMITED', retryable: true, message: 'Usage limit reached.' }));
  await closeSession(SESSION);
  assert.equal(wayOn(without), call('delegate', 'the full request'));
});

test('the notice of a continued task names its successor in the words of the refused send', async () => {
  const task = await runTask(limited(), { taskMetadata: { originalTask: 'Add a file' } });
  const successor = createTaskHandle();
  await writeTask({ ...task, taskHandle: successor, continues: task.taskHandle });
  await claimTaskContinuation(task.taskHandle, successor);
  const continued = readTask(task.taskHandle);
  assert.equal(wayOn(continued), `Task ${task.taskHandle} was already continued by ${successor}; send to ${successor} instead.`);
  assert.match(finishedTaskText(continued), /Original checks: 1 \(kept by session send\)\./);
  // The notice of an interrupted task says the same.
  const interrupted = finishedTaskText({ ...continued, state: 'interrupted' });
  assert.ok(interrupted.includes(`before you edit. Task ${task.taskHandle} was already continued by ${successor}; send to`), interrupted);
  assert.doesNotMatch(interrupted, /action "send"/);
});

test('while a claim is held and the successor not recorded, the task itself is named for later', async () => {
  const task = await runTask(limited(), { taskMetadata: { originalTask: 'Add a file' } });
  const successor = createTaskHandle();
  await claimTaskContinuation(task.taskHandle, successor);
  const claimed = readTask(task.taskHandle);
  assert.equal(
    wayOn(claimed),
    `Task ${task.taskHandle} is being continued by ${successor} right now; send to ${task.taskHandle} again in a moment.`,
  );
});
