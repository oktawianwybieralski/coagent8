require('../../helpers/open-state.cjs');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');

// #387: an asynchronous consult or review takes `request_id`, called through the server.

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent8-request-id-'));
process.env.coagent8_DIR = path.join(tempDir, 'data');
// Never the user's own notes.
process.env.coagent8_END_NOTES_DIR = path.join(tempDir, 'notes');
process.env.CODEX_PATH = path.resolve(__dirname, '../../fixtures/codex-cli/codex.cjs');
process.env.CODEX_CONFIG_PATH = path.join(tempDir, 'config.toml');
const { createServer } = require('../../../src/mcp/server.ts');
const { saveConfig } = require('../../../src/config.ts');
const { stopActiveDelegations } = require('../../../src/execution/delegation.ts');
require('../../../src/execution/controller.ts').composeExecutionCancellation();
const { readTask } = require('../../../src/sessions/tasks.ts');

test.after(async () => {
  await stopActiveDelegations();
  fs.rmSync(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

test.before(async () => {
  await saveConfig({
    hostExecution: 'accepted',
    defaultBackend: 'codex',
    routing: { strategy: 'fixed', allowedBackends: ['codex'] },
  });
});

function fixtureRepo(name) {
  const repo = path.join(tempDir, name);
  fs.mkdirSync(repo);
  const git = (...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8', windowsHide: true });
  git('init', '-q');
  git('config', 'user.name', 'Fixture');
  git('config', 'user.email', 'fixture@example.invalid');
  fs.writeFileSync(path.join(repo, 'a.ts'), 'export const a = 1;\n');
  git('add', '.');
  git('commit', '-qm', 'base');
  fs.writeFileSync(path.join(repo, 'a.ts'), 'export const a = 2;\n');
  return repo;
}

async function finished(handle) {
  const deadline = Date.now() + 15000;
  while (readTask(handle).state === 'running') {
    assert.ok(Date.now() < deadline, 'the task finished in time');
    await delay(25);
  }
}

for (const [name, request, other] of [
  ['consult', { proposal: 'Is this safe?' }, { proposal: 'Something else' }],
  ['review', { instructions: 'Check the constant.' }, { instructions: 'Something else' }],
]) {
  test(`an asynchronous ${name} with a repeated request_id returns its task and starts no second turn`, async () => {
    const repo = fixtureRepo(name);
    const turns = path.join(tempDir, `${name}-turns.jsonl`);
    process.env.CODEX_FIXTURE_TURN_LOG = turns;
    const turnCount = () => fs.readFileSync(turns, 'utf8').trim().split('\n').length;
    const server = createServer();
    const call = args =>
      server._requestHandlers.get('tools/call')(
        { method: 'tools/call', params: { name, arguments: { mode: 'async', ...args, request_id: `${name}-1`, workspace_path: repo } } },
        { signal: new AbortController().signal },
      );

    const first = await call(request);
    assert.equal(first.isError, undefined, first.content[0].text);
    const { taskHandle } = first.structuredContent;
    await finished(taskHandle);
    assert.equal(turnCount(), 1);

    // The work tree is no argument of the request, so the id still stands for the earlier task.
    fs.writeFileSync(path.join(repo, 'a.ts'), 'export const a = 3;\n');
    const repeated = await call(request);
    assert.equal(repeated.structuredContent.taskHandle, taskHandle, repeated.content[0].text);
    assert.equal(turnCount(), 1);

    const refused = await call(other);
    assert.equal(refused.isError, true);
    assert.match(refused.content[0].text, /INPUT_LIMIT.*already used for a different request/);
    assert.equal(turnCount(), 1);

    // As for delegate, a synchronous call ignores the id.
    const sync = await call({ ...other, mode: 'sync' });
    assert.equal(sync.isError, false, sync.content[0].text);
    assert.equal(turnCount(), 2);
  });
}
