'use strict';

require('../../helpers/open-state.cjs');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { changedRepo, finishedTask, lastTurn, useTaskDirectory, withEnvironment } = require('../../helpers/task-case.cjs');
const { readResult } = require('../../helpers/result.cjs');

// #505: the names that arguments of consult and review had before, called through the server.

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent8-old-names-'));
useTaskDirectory(tempDir);
process.env.CODEX_PATH = path.resolve(__dirname, '../../fixtures/codex-cli/codex.cjs');
const turns = path.join(tempDir, 'turns.jsonl');
process.env.CODEX_FIXTURE_TURN_LOG = turns;

const { createServer, createToolDefinitions } = require('../../../src/mcp/server.ts');
const { OLD_ARGUMENT_NAMES, withPresentNames } = require('../../../src/mcp/old-names.ts');
const { handleRun } = require('../../../src/mcp/tools/run.tool.ts');
const { saveConfig } = require('../../../src/config.ts');
const { stopActiveDelegations } = require('../../../src/execution/delegation.ts');

const repo = changedRepo(path.join(tempDir, 'repo'));

test.before(() =>
  saveConfig({ hostExecution: 'accepted', defaultBackend: 'codex', routing: { strategy: 'fixed', allowedBackends: ['codex'] } }),
);

test.after(async () => {
  await stopActiveDelegations();
  fs.rmSync(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

const turnCount = () => (fs.existsSync(turns) ? fs.readFileSync(turns, 'utf8').trim().split('\n').length : 0);

function call(name, args) {
  return createServer()._requestHandlers.get('tools/call')(
    { method: 'tools/call', params: { name, arguments: { ...args, workspace_path: repo } } },
    { signal: new AbortController().signal },
  );
}

/** The prompt of a call that completed without a warning. */
async function promptOf(name, args) {
  // `run` answers with the result by itself.
  const result = readResult(await call(name, name === 'run' ? args : { mode: 'sync', ...args }));
  assert.equal(result.error, null, result.text);
  assert.deepEqual(result.warnings, []);
  return lastTurn('codex').prompt;
}

/** Asserts that a call is refused with this message before any turn. */
async function assertRefused(name, args, message) {
  const before = turnCount();
  const { error } = readResult(await call(name, args));
  assert.equal(error?.code, 'INPUT_LIMIT', JSON.stringify(args));
  assert.match(error.message, message);
  assert.equal(turnCount(), before);
}

test('an old name alone, or with an equal value under the present one, asks the same without a warning', async () => {
  const present = await promptOf('consult', { task: 'Which cache fits?', context_files: ['a.ts'] });
  assert.match(present, /Which cache fits\?/);
  assert.match(present, /Target files:\na\.ts/);
  for (const args of [
    { proposal: 'Which cache fits?', file_paths: ['a.ts'] },
    { proposal: 'Which cache fits?', task: 'Which cache fits?', file_paths: ['a.ts'], context_files: ['a.ts'] },
  ]) {
    assert.equal(await promptOf('consult', args), present);
  }
  for (const args of [
    { scope: 'HEAD', instructions: 'Old spelling' },
    { scope: 'HEAD', target: 'HEAD', instructions: 'Both spellings', task: 'Both spellings' },
  ]) {
    const prompt = await promptOf('review', args);
    assert.match(prompt, /^Review this change: Revision HEAD\.$/m);
    assert.ok(prompt.includes(`does not narrow it: ${args.instructions}`));
  }
});

test('an old and a present name with different values are refused, and both are named', async () => {
  await assertRefused('consult', { proposal: 'One', task: 'Two' }, /proposal is the old name of task/);
  await assertRefused(
    'consult',
    { task: 'x', file_paths: ['a.ts'], context_files: ['b.ts'] },
    /file_paths is the old name of context_files/,
  );
  await assertRefused('review', { instructions: 'One', task: 'Two' }, /instructions is the old name of task/);
  await assertRefused('review', { scope: 'staged', target: 'HEAD' }, /scope is the old name of target/);
});

test('a value an old name never took is refused under the name that was passed', async () => {
  await assertRefused('review', { scope: ['src'] }, /scope of review is no list of paths: pass target/);
  await assertRefused('review', { scope: 3 }, /arguments\.scope: expected string/);
  await assertRefused('consult', { proposal: 3 }, /arguments\.proposal: expected string/);
  await assertRefused('consult', { task: 'x', file_paths: 'a.ts' }, /arguments\.file_paths: expected array/);
  await assertRefused('consult', { task: 'x', file_paths: [3] }, /arguments\.file_paths\[0\]: expected string/);
  for (const [tool, name] of [
    ['consult', 'proposal'],
    ['review', 'instructions'],
    ['review', 'scope'],
  ]) {
    await assertRefused(tool, { [name]: ' ' }, new RegExp(`arguments\\.${name}: string must not be empty`));
    await assertRefused(tool, { [name]: null }, new RegExp(`arguments\\.${name}: expected string`));
  }
});

test('other tools and other arguments keep their names, and the object of the client stays as it is', async () => {
  const refuse = () => assert.fail('nothing to validate');
  const args = { scope: ['src'], task: 'x' };
  assert.equal(withPresentNames('delegate', args, refuse), args);
  assert.equal(withPresentNames('toString', args, refuse), args);
  for (const raw of [undefined, null, 'text', ['proposal'], { task: 'x' }]) assert.equal(withPresentNames('consult', raw, refuse), raw);

  const given = Object.freeze({ mode: 'async', proposal: 'x', extra: 1 });
  const named = withPresentNames('consult', given, () => undefined);
  // The order counts: a request_id stands for the arguments as they are written.
  assert.equal(JSON.stringify(named), JSON.stringify({ mode: 'async', task: 'x', extra: 1 }));
  assert.deepEqual(given, { mode: 'async', proposal: 'x', extra: 1 });
  await assertRefused('delegate', { task: 'x', proposal: 'x' }, /Unknown arguments\.proposal/);
});

test('no old name is advertised', () => {
  for (const [tool, names] of Object.entries(OLD_ARGUMENT_NAMES)) {
    const { properties } = createToolDefinitions().find(t => t.name === tool).inputSchema;
    for (const [old, present] of Object.entries(names)) {
      assert.ok(!Object.hasOwn(properties, old), old);
      assert.ok(Object.hasOwn(properties, present), present);
    }
  }
});

for (const [tool, old, present] of [
  ['consult', { proposal: 'Same question', file_paths: ['a.ts'] }, { task: 'Same question', context_files: ['a.ts'] }],
  ['review', { scope: 'HEAD', instructions: 'Same focus' }, { target: 'HEAD', task: 'Same focus' }],
]) {
  test(`a ${tool} repeated under the present names with its request_id returns the same task`, async () => {
    const id = { mode: 'async', request_id: `${tool}-spelling` };
    const first = await call(tool, { ...old, ...id });
    assert.ok(first.structuredContent, first.content[0].text);
    await finishedTask(first.structuredContent.taskHandle);
    const before = turnCount();
    const second = await call(tool, { ...present, ...id });
    assert.equal(second.structuredContent?.taskHandle, first.structuredContent.taskHandle, second.content[0].text);
    assert.equal(turnCount(), before);
  });
}

test('the same review under both spellings is a repeat', async () => {
  const reply = 'REVIEW: 1\nCOVERAGE: COMPLETE\nVERDICT: READY\nReviewed: a.ts\nCHECKS: not run by the reviewer';
  const script = path.join(tempDir, 'script.json');
  fs.writeFileSync(script, JSON.stringify([{ reply }]));
  const first = await withEnvironment({ CODEX_FIXTURE_TURN_SCRIPT: script }, async () =>
    readResult(await call('review', { mode: 'sync', scope: 'HEAD', instructions: 'Repeat me' })),
  );
  assert.equal(first.error, null, first.text);
  const before = turnCount();
  const second = readResult(await call('review', { mode: 'sync', target: 'HEAD', task: 'Repeat me' }));
  assert.match(second.answer, new RegExp(`^No model turn: .* in session ${first.sessionHandle}`));
  assert.equal(turnCount(), before);
});

test('run keeps the names it was published with', async () => {
  const consulted = await promptOf('run', { action: 'consult', proposal: 'A run question', file_paths: ['a.ts'], task: 'not this' });
  assert.match(consulted, /A run question\n\nTarget files:\na\.ts/);
  assert.ok(!consulted.includes('not this'));
  assert.match(
    await promptOf('run', { action: 'consult', proposal: 'Both lists', context_files: ['b.ts'], file_paths: ['a.ts'] }),
    /Target files:\nb\.ts/,
  );
  const reviewed = await promptOf('run', {
    action: 'review',
    scope: 'HEAD',
    target: 'staged',
    instructions: 'A run focus',
    task: 'not this',
  });
  assert.match(reviewed, /^Review this change: Revision HEAD\.$/m);
  assert.ok(reviewed.includes('does not narrow it: A run focus'));
  assert.ok(!reviewed.includes('not this'));
  assert.match(
    await promptOf('run', { action: 'review', target: 'HEAD', instructions: 'By target' }),
    /^Review this change: Revision HEAD\.$/m,
  );
  await assert.rejects(handleRun({ action: 'consult', task: 'x' }, repo), /proposal must be a non-empty string/);
});
