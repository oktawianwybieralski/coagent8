require('../helpers/open-state.cjs');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// #325: the flags for test edits in the request of a review, and a tester review with checks.

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent8-review-test-edits-'));
const { useTaskDirectory } = require('../helpers/task-case.cjs');
useTaskDirectory(tempDir);

const { adapterRegistry } = require('../../src/backends/registry.ts');
const { handleReview } = require('../../src/mcp/tools/review.tool.ts');
const { saveConfig } = require('../../src/config.ts');
const { readResult } = require('../helpers/result.cjs');
require('../../src/execution/controller.ts').composeExecutionCancellation();

test.after(() => fs.rmSync(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }));

const SKIP = 'sk' + 'ip';
const BASE = "test('adds', () => {\n  assert.equal(1 + 1, 2);\n  assert.ok(true);\n});\n";
const WEAKENED = `test.${SKIP}('adds', () => {\n  assert.ok(true);\n});\n`;

let repos = 0;
function repo(files = { 'tests/a.test.js': BASE }) {
  const dir = path.join(tempDir, `repo-${++repos}`);
  fs.mkdirSync(dir);
  const git = (...args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8', windowsHide: true }).trim();
  git('init', '-q');
  git('config', 'user.name', 'Fixture');
  git('config', 'user.email', 'fixture@example.invalid');
  git('config', 'core.autocrlf', 'false');
  const write = entries => {
    for (const [file, content] of Object.entries(entries)) {
      fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
      fs.writeFileSync(path.join(dir, file), content);
    }
  };
  const commit = message => {
    git('add', '-A');
    git('commit', '-qm', message);
  };
  write(files);
  commit('base');
  return { dir, git, write, commit };
}

/** Runs a synchronous review with a stub backend and returns the request and the read result. */
async function review(dir, args = {}, turn = {}) {
  const original = adapterRegistry.agy;
  const prompts = [];
  adapterRegistry.agy = {
    id: 'agy',
    name: 'fixture',
    probe: async () => ({ installed: true, executionSupported: true, config: { defaultModel: 'fixture-model' } }),
    execute: async prompt => {
      prompts.push(prompt);
      return {
        status: 'completed',
        isError: false,
        output: 'REVIEW: 1\nCOVERAGE: COMPLETE\nVERDICT: READY\nReviewed: the change.\nCHECKS: not run by the reviewer',
        model: 'fixture-model',
        truncated: false,
        continuationAvailable: false,
        ...turn,
      };
    },
  };
  try {
    await saveConfig({
      defaultBackend: 'agy',
      routing: { strategy: 'fixed', allowedBackends: ['agy'] },
      governance: { models: { allow: ['fixture-model'] } },
    });
    const result = await handleReview('review', { mode: 'sync', ...args }, dir);
    return { prompt: prompts[0], result: readResult(result) };
  } finally {
    adapterRegistry.agy = original;
  }
}

const ITEM = /^Required: the server flagged these edits of tests .*$/m;

test('working changes: an added skip and a deleted assertion are flagged in the request, and counted on READY', async () => {
  const { dir, write } = repo();
  write({ 'tests/a.test.js': WEAKENED, 'tests/new.test.js': `test.${SKIP}('later', () => {});\n` });
  const { prompt, result } = await review(dir);
  assert.match(prompt, ITEM);
  assert.ok(prompt.includes('\n1. assertions-removed "tests/a.test.js" old line 2: 1 removed, 0 added\n'), prompt);
  assert.ok(prompt.includes('\n2. skip-added "tests/a.test.js" line 1\n3. skip-added "tests/new.test.js" line 1\n'), prompt);
  assert.match(prompt, /^Test edit <number>: <justified \| not justified> - <one sentence>$/m);
  assert.doesNotMatch(prompt, /exercise the change/, 'asked only when checks ran');
  assert.ok(!prompt.includes('1 + 1'), 'no source text');
  assert.equal(result.verdict, 'READY', result.text);
  assert.match(result.reason, /3 test edits flagged/);
});

test('a commit: the flags come from the commit, not from the work tree beside it', async () => {
  const { dir, write, commit, git } = repo();
  write({ 'tests/a.test.js': WEAKENED });
  commit('weaken');
  const head = git('rev-parse', 'HEAD');
  write({ 'tests/a.test.js': BASE });
  const { prompt, result } = await review(dir, { target: head });
  assert.match(prompt, ITEM);
  assert.match(prompt, /^1\. assertions-removed "tests\/a\.test\.js"/m);
  assert.match(prompt, /^2\. skip-added "tests\/a\.test\.js" line 1$/m);
  assert.match(result.reason, /2 test edits flagged/);
});

test('staged, branch and range scopes are scanned too', async () => {
  const { dir, write, commit, git } = repo();
  git('branch', 'start');
  write({ 'tests/a.test.js': WEAKENED });
  git('add', '-A');
  assert.match((await review(dir, { target: 'staged' })).prompt, ITEM);
  commit('weaken');
  for (const target of ['start', 'start..HEAD']) assert.match((await review(dir, { target })).prompt, ITEM, target);
});

test('no flags: no item and nothing on the verdict line', async () => {
  const { dir, write } = repo();
  write({ 'tests/a.test.js': `${BASE}test('more', () => assert.ok(1));\n` });
  const { prompt, result } = await review(dir);
  assert.doesNotMatch(prompt, /flagged|Test edit/);
  assert.doesNotMatch(result.reason ?? '', /test edit/);
  assert.deepEqual(result.warnings, []);
});

test('a scan that fails is a warning, is said to the reviewer, and does not block', async () => {
  const { dir, write, commit, git } = repo();
  // One line longer than the scan reads: Git gives it whole, and the line bound refuses it.
  write({ 'data.txt': `${'x'.repeat(5 * 1024 * 1024)}\n` });
  commit('long line');
  const { prompt, result } = await review(dir, { target: git('rev-parse', 'HEAD') });
  assert.match(prompt, /^The server could not scan this change for test edits/m);
  assert.doesNotMatch(prompt, ITEM);
  assert.equal(result.verdict, 'READY', result.text);
  assert.ok(
    result.warnings.some(warning => warning.startsWith('Test edits could not be scanned')),
    result.text,
  );
});

/** The request and the result of a review whose scan failed: the reviewer and the caller are told. */
function assertNotScanned({ prompt, result }, reason) {
  assert.match(prompt, /^The server could not scan this change for test edits/m);
  assert.doesNotMatch(prompt, ITEM);
  assert.equal(result.verdict, 'READY', result.text);
  assert.ok(result.warnings.includes(`Test edits could not be scanned, so none is flagged: ${reason}`), result.text);
}

test('a change with more test lines than the scan tracks is a warning, not a shortened list', async () => {
  const { dir, write, commit, git } = repo();
  write({ 'tests/big.test.js': 'assert.ok(1);\n'.repeat(100_001) });
  commit('many assertions');
  assertNotScanned(await review(dir, { target: git('rev-parse', 'HEAD') }), 'The change has too many test lines or files to scan.');
});

test('an untracked file that becomes unreadable after collection is a warning', async t => {
  const { dir, write, git } = repo({ 'tests/a.test.js': BASE, '.gitattributes': '*.dat filter=fixture\n', 'x.dat': 'x\n' });
  git('config', 'filter.fixture.smudge', 'cat');
  write({ 'tests/new.test.js': `test.${SKIP}('later', () => {});\n` });
  const files = require('node:fs/promises');
  const open = files.open;
  // Only the scan's read fails: collection has read the file before.
  t.mock.method(files, 'open', async (file, ...rest) => {
    if (String(file).endsWith('new.test.js') && new Error().stack.includes('streamReviewDiff')) {
      throw Object.assign(new Error(`EACCES: permission denied, open '${file}'`), { code: 'EACCES' });
    }
    return open(file, ...rest);
  });
  assertNotScanned(await review(dir), 'An untracked file can no longer be read: "tests/new.test.js"');
});

test('a repeated review of an unchanged change names the number of flags again, without a turn', async () => {
  const { dir, write } = repo();
  write({ 'tests/a.test.js': WEAKENED });
  const session = { continuationAvailable: true, nativeSessionId: '11111111-2222-3333-4444-555555555555' };
  const first = await review(dir, {}, session);
  assert.match(first.result.reason, /2 test edits flagged/);
  const second = await review(dir, {}, session);
  assert.equal(second.prompt, undefined, 'no turn');
  assert.equal(second.result.verdict, 'READY', second.result.text);
  assert.match(second.result.reason, /2 test edits flagged/);
});

const node = JSON.stringify(process.execPath);
const PASS = `${node} -e "process.exitCode=0"`;
const FAIL = `${node} -e "process.exitCode=4"`;

for (const [backend, model, variable] of [
  ['claude', 'claude-sonnet-4-6', 'CLAUDE_FIXTURE_MODE'],
  ['codex', 'gpt-6.1-sol', 'CODEX_FIXTURE_MODE'],
  ['agy', 'gemini-3.8-flash-high', 'AGY_FIXTURE_MODE'],
]) {
  test(`a tester review on ${backend} runs the approved checks, reports them and leaves the workspace unchanged`, async () => {
    const { dir, write, git } = repo();
    write({ 'tests/a.test.js': WEAKENED });
    const state = () => [git('status', '--porcelain', '--untracked-files=all', '--ignored'), git('rev-parse', 'HEAD'), git('diff')];
    const before = state();
    const saved = process.env[variable];
    process.env[variable] = 'acceptance';
    try {
      await saveConfig({
        defaultBackend: backend,
        routing: { strategy: 'fixed', allowedBackends: [backend] },
        governance: { models: { allow: [model] } },
        allowedChecks: [PASS, FAIL],
      });
      const result = readResult(await handleReview('review', { mode: 'sync', backend, model, checks: [PASS, FAIL] }, dir));
      assert.equal(result.provider, backend, result.text);
      assert.equal(result.verdict, 'BLOCKED', result.text);
      assert.ok(result.reason.includes(`A check the server ran did not pass (${FAIL}: failed)`), result.reason);
      assert.deepEqual(state(), before);
      const captured = fs.readFileSync(path.join(tempDir, `${backend}.json`), 'utf8');
      // The captures hold the request as JSON text.
      for (const part of [`- ${PASS}: passed`, `- ${FAIL}: failed`, 'Leave the workspace as you found it', 'exercise the change']) {
        assert.ok(captured.includes(JSON.stringify(part).slice(1, -1)), `${backend}: ${part}`);
      }
    } finally {
      if (saved === undefined) delete process.env[variable];
      else process.env[variable] = saved;
    }
  });
}

test('a review without a snapshot scans the workspace, its untracked files too', async () => {
  // A checkout filter: no copy can be made, so the reviewer works in the workspace.
  const { dir, write, git } = repo({ 'tests/a.test.js': BASE, '.gitattributes': '*.dat filter=fixture\n', 'x.dat': 'x\n' });
  git('config', 'filter.fixture.smudge', 'cat');
  write({ 'tests/a.test.js': WEAKENED, 'tests/new.test.js': `test.${SKIP}('later', () => {});\n` });
  const { prompt, result } = await review(dir);
  assert.ok(
    result.warnings.some(warning => warning.startsWith('The reviewer ran in the workspace')),
    result.text,
  );
  assert.match(prompt, /^3\. skip-added "tests\/new\.test\.js" line 1$/m);
  assert.match(result.reason, /3 test edits flagged/);
});
