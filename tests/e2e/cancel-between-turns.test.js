/** Cancels that come while a background task has no turn: before its first one, and between two of them (#507). */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { startStateServer } = require('../helpers/state-server.cjs');
const { changedRepo } = require('../helpers/task-case.cjs');
const { HANG_LIMIT_MS, until } = require('../helpers/wait.cjs');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent8 cancel between-'));
test.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }));

const CHECK = path.join(root, 'check.cjs');
fs.writeFileSync(
  CHECK,
  `const fs = require('node:fs');
const [dir, holds] = process.argv.slice(2);
fs.appendFileSync(dir + '/runs', 'x');
if (fs.readFileSync(dir + '/runs', 'utf8').length === Number(holds)) {
  fs.writeFileSync(dir + '/held', '');
  setInterval(() => {}, 1000);
}
`,
);

let cases = 0;
/** A repository, a data directory and a server of it whose reviews may run a check that holds at its given run. */
async function reviewCase(t, holds, turns = []) {
  const dir = path.join(root, `case ${++cases}`);
  const dataDir = path.join(dir, 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  const repo = changedRepo(path.join(dir, 'repo'));
  const at = name => path.join(dir, name);
  const check = [process.execPath, CHECK, dir.replaceAll('\\', '/'), holds].map(part => JSON.stringify(part)).join(' ');
  fs.writeFileSync(
    path.join(dataDir, 'config.json'),
    JSON.stringify({
      schemaVersion: 1,
      defaultBackend: 'codex',
      allowedChecks: [check],
      routing: { strategy: 'fixed', allowedBackends: ['codex'] },
      governance: { models: { allow: ['gpt-6.1-sol'], ask: [], deny: [] } },
    }),
  );
  fs.writeFileSync(at('turns.json'), JSON.stringify(turns));
  const env = { CODEX_FIXTURE_CAPTURE: at('codex.json'), CODEX_FIXTURE_TURN_LOG: at('turns.log') };
  const server = await startStateServer(t, root, dataDir, { ...env, CODEX_FIXTURE_TURN_SCRIPT: at('turns.json') });
  const inRepo = args => ({ backend: 'codex', mode: 'async', workspace_path: repo, ...args });
  return {
    dataDir,
    env,
    server,
    at,
    review: args => server.call('review', inRepo({ checks: [check], ...args })),
    consult: (from, args) => from.call('consult', inRepo({ task: 'A question', ...args })),
    session: (from, args) => from.call('session', { workspace_path: repo, ...args }),
    exists: name =>
      until(
        () => fs.existsSync(at(name)),
        HANG_LIMIT_MS,
        () => name,
      ),
    turns: () => (fs.existsSync(at('turns.log')) ? fs.readFileSync(at('turns.log'), 'utf8').trim().split('\n').length : 0),
  };
}

const text = answer => answer.content[0].text;

for (const [who, isOther] of [
  ['its own server', false],
  ['another server', true],
]) {
  test(`a cancel by task_handle through ${who} stops a task whose start waits for a check`, async t => {
    const { dataDir, env, server, review, consult, session, exists, turns } = await reviewCase(t, 1);
    const asked = isOther ? await startStateServer(t, root, dataDir, env) : server;
    const { rootHandle, taskHandle: first } = (await consult(server)).structuredContent;
    const report = async () => (await session(asked, { action: 'root', root_handle: rootHandle })).structuredContent;
    const request = { root_handle: rootHandle, request_id: 'the review' };
    const start = review(request);
    await exists('held');
    const { taskHandle } = (await report()).tasks.find(task => task.state === 'starting');

    const cancelled = await asked.call('session', { action: 'cancel', task_handle: taskHandle });
    assert.notEqual(cancelled.isError, true, text(cancelled));
    const { cancelled: isCancelled, state, message } = cancelled.structuredContent;
    assert.deepEqual([isCancelled, state], [true, 'not_started'], message);
    const refused = await start;
    assert.equal(refused.isError, true);
    assert.match(text(refused), /ABORTED|cancelled/);

    // What a reader finds afterwards agrees with the answer.
    const after = await report();
    assert.deepEqual([after.state, after.calls, after.tasks.map(task => task.taskHandle)], ['open', 1, [first]]);
    assert.match(text(await session(asked, { action: 'task', task_handle: taskHandle })), /^Error \[SESSION_INVALID\]: No task /);
    assert.equal(turns(), 1, 'only the consult ran a turn');

    // The request id is free again: the check holds only its first run.
    const again = await review(request);
    assert.equal(again.structuredContent?.taskHandle, taskHandle, text(again));
  });
}

test('a session cancel that is refused for a turn of another server stops no task of this one', async t => {
  const reply = 'REVIEW: 1\nCOVERAGE: COMPLETE\nVERDICT: READY\nReviewed: a.ts\nCHECKS: not run by the reviewer';
  const { dataDir, env, server, at, review, consult, session, exists } = await reviewCase(t, 2, [
    { reply, startedFile: path.join(root, 'started'), holdFile: path.join(root, 'hold') },
  ]);
  fs.writeFileSync(path.join(root, 'hold'), '');
  const { taskHandle, sessionHandle } = (await review()).structuredContent;
  // The message waits for the verdict; then its round runs the check again, with the session idle.
  assert.equal((await session(server, { action: 'send', task_handle: taskHandle, message: 'Again' })).structuredContent.delivery, 'queued');
  fs.rmSync(path.join(root, 'hold'));
  await exists('held');

  const other = await startStateServer(t, root, dataDir, {
    ...env,
    CODEX_FIXTURE_CAPTURE: at('other.json'),
    CODEX_FIXTURE_MODE: 'interruptible',
  });
  const theirs = await consult(other, { session_handle: sessionHandle });
  assert.ok(theirs.structuredContent?.taskHandle, text(theirs));

  const stateOf = async handle => (await session(server, { action: 'task', task_handle: handle })).structuredContent.state;
  const cancelled = await session(server, { action: 'cancel', session_handle: sessionHandle });
  assert.equal(cancelled.isError, true, text(cancelled));
  assert.match(text(cancelled), /^Error \[SESSION_BUSY\]: .*another CoAgent8 server process/);
  assert.equal(await stateOf(taskHandle), 'running', 'the refused cancel stopped nothing');
  assert.equal(await stateOf(theirs.structuredContent.taskHandle), 'running');
  assert.match(text(cancelled), /[Nn]othing was stopped/);

  const own = await session(server, { action: 'cancel', task_handle: taskHandle });
  assert.equal(own.structuredContent.cancelled, true, text(own));
  await session(other, { action: 'cancel', session_handle: sessionHandle });
});
