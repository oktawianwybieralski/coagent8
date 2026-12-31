require('../../helpers/open-state.cjs');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { withAnswerLanguage } = require('../../../src/execution/controller.ts');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const childProcess = require('node:child_process');
const { execFileSync } = childProcess;

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent8-review-'));
process.env.coagent8_DIR = path.join(tempDir, 'data');
const { adapterRegistry } = require('../../../src/backends/registry.ts');
require('../../../src/execution/controller.ts').composeExecutionCancellation();
const { handleReview } = require('../../../src/mcp/tools/review.tool.ts');
const { saveConfig } = require('../../../src/config.ts');
const { storeRecord } = require('../../helpers/records.cjs');
const { readResult } = require('../../helpers/result.cjs');
const { awaitBeforeCallSettles } = require('../../helpers/wait.cjs');
const { collectReviewInput } = require('../../../src/review/input.ts');
const { whenStaleCleanupIdle } = require('../../../src/review/snapshot.ts');
const { createExecutionBudget } = require('../../../src/execution/runtime/budget.ts');
const { ToolError } = require('../../../src/contracts/error.ts');
/** The server verdict and the checks it names as not run. */
const pick = ({ verdict, reason }) => ({ verdict, reason });
test.after(() => fs.rmSync(tempDir, { recursive: true, force: true }));

test('review prompt asks for the change as in a chat: the Git command, the changed files and the envelope, no diff (#282)', async () => {
  const repo = path.join(tempDir, 'repo');
  fs.mkdirSync(repo);
  const git = (...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8', windowsHide: true }).trim();
  git('init', '-q');
  git('config', 'user.name', 'Fixture');
  git('config', 'user.email', 'fixture@example.invalid');
  fs.writeFileSync(path.join(repo, 'a.ts'), 'export const a = 1;\n');
  git('add', '.');
  git('commit', '-qm', 'base');
  fs.writeFileSync(path.join(repo, 'a.ts'), 'export const a = 2;\n');
  const head = git('rev-parse', '--short', 'HEAD');
  const fullHead = git('rev-parse', 'HEAD');
  const original = adapterRegistry.agy;
  let prompt = '';
  let shown = '';
  adapterRegistry.agy = {
    id: 'agy',
    name: 'fixture',
    probe: async () => ({ installed: true, executionSupported: true, config: { defaultModel: 'fixture-model' } }),
    execute: async (received, options) => {
      prompt = received;
      // What the reviewer sees when it runs the command it was given, where it runs.
      const command = /^ {2}(git --no-replace-objects diff --no-ext-diff --no-textconv \S+ HEAD) -- \./m.exec(received)?.[1];
      shown = command ? execFileSync('git', command.split(' ').slice(1), { cwd: options.cwd, encoding: 'utf8', windowsHide: true }) : '';
      return {
        status: 'completed',
        isError: false,
        truncated: false,
        continuationAvailable: true,
        nativeSessionId: '11111111-2222-3333-4444-555555555555',
        model: 'gemini-test',
        output: [
          'REVIEW: 1',
          'COVERAGE: COMPLETE',
          'VERDICT: READY',
          'Reviewed: a.ts',
          '[P3] a.ts:1',
          'Problem: The constant name is short.',
          'CHECKS: typecheck=PASS; tests=PASS',
          'END_REVIEW',
        ].join('\n'),
      };
    },
  };
  try {
    await saveConfig({ defaultBackend: 'agy', routing: { strategy: 'fixed', allowedBackends: ['agy'] } });
    const result = await handleReview('review', { mode: 'sync' }, repo);
    assert.ok(prompt.startsWith(withAnswerLanguage('Review this change: Uncommitted working changes')), prompt.slice(0, 80));
    assert.ok(!prompt.includes('SNAPSHOT:'), 'the prompt does not ask the model to copy SNAPSHOT (#285)');
    assert.match(
      readResult(result).answer,
      new RegExp(`^REVIEW: 1\\nSNAPSHOT: ${head}\\+uncommitted#[0-9a-f]{64}\\nCOVERAGE: COMPLETE`, 'm'),
      'the server writes SNAPSHOT into the returned envelope (#285)',
    );
    for (const line of [
      'REVIEW: <turn>',
      'COVERAGE: COMPLETE | PARTIAL',
      'VERDICT: READY | BLOCKED',
      'Evidence: <at most two sentences, citing file:line>',
      'Fix: <one sentence>',
      'CHECKS is the last line',
      `  git --no-replace-objects diff --no-ext-diff --no-textconv ${fullHead} HEAD -- .\n`,
      'Changed files (1):\n- a.ts',
    ]) {
      assert.ok(prompt.includes(line), line);
    }
    // ENVELOPE-001: the server owns the terminator, so the prompt no longer asks for it.
    assert.ok(!prompt.includes('END_REVIEW'), 'the prompt does not request END_REVIEW');
    assert.ok(prompt.endsWith('CHECKS: not run by the reviewer'), 'the envelope ends the prompt (default reviewer_checks=none)');
    assert.ok(!prompt.includes('+export const a = 2;'), 'no diff text in the prompt');
    assert.ok(!/DIFF:|END OF DIFF|from the file/.test(prompt), 'no diff file in the prompt');
    assert.ok(!prompt.includes('Read other files only'), 'the reviewer reads any file it needs');
    assert.ok(
      prompt.includes('Review the whole change neutrally for correctness, security, edge cases and architecture'),
      'a full review by default',
    );
    assert.ok(!prompt.includes('The caller also asks'), 'no added focus without instructions');
    assert.ok(shown.includes('+export const a = 2;'), `the command shows the change in the reviewer's directory: ${shown}`);
    assert.equal(readResult(result).verdict, 'READY', result.content[0].text);
    // #62: every round asks for all findings, and a follow-up round re-reviews the whole change.
    assert.ok(prompt.includes('Report every P1 and P2 finding in the whole change, not the first few.'));
    assert.ok(!prompt.includes('This is a follow-up round'), 'a first round is not a follow-up');
    fs.writeFileSync(path.join(repo, 'a.ts'), 'export const a = 3;\n');
    // The continuation keeps the model the first turn reported, which has no known price.
    await saveConfig({
      defaultBackend: 'agy',
      routing: { strategy: 'fixed', allowedBackends: ['agy'] },
      governance: { models: { allow: ['gemini-test'] } },
    });
    await handleReview(
      'review',
      { mode: 'sync', session_handle: readResult(result).sessionHandle, task: 'Check that the fix closes the finding.' },
      repo,
    );
    // The caller's focus adds to the full review and never replaces it.
    assert.ok(prompt.includes('Review the whole change neutrally'), prompt.slice(0, 1200));
    assert.ok(
      prompt.includes('it adds to the full review and does not narrow it: Check that the fix closes the finding.'),
      prompt.slice(0, 1200),
    );
    assert.ok(
      prompt.includes('This is a follow-up round: review the whole change again, including code an earlier round already saw.'),
      prompt.slice(0, 1200),
    );
  } finally {
    adapterRegistry.agy = original;
  }
});

test('CUR-001 reproductions cannot turn fake COMPLETE/READY into approval', async () => {
  const repo = path.join(tempDir, 'reproductions');
  fs.mkdirSync(repo);
  const git = (...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8', windowsHide: true }).trim();
  git('init', '-q');
  git('config', 'user.name', 'Fixture');
  git('config', 'user.email', 'fixture@example.invalid');
  fs.writeFileSync(path.join(repo, 'README.md'), 'Base prose.\n');
  git('add', '.');
  git('commit', '-qm', 'base');
  const original = adapterRegistry.agy;
  let wrongSnapshot = false,
    checks = 'typecheck=PASS; tests=PASS',
    mutate = false;
  adapterRegistry.agy = {
    id: 'agy',
    name: 'fixture',
    probe: async () => ({ installed: true, executionSupported: true, config: { defaultModel: 'fixture-model' } }),
    execute: async prompt => {
      if (mutate) fs.appendFileSync(path.join(repo, 'README.md'), 'Changed during review.\n');
      const snapshotLine = wrongSnapshot ? ['SNAPSHOT: not-the-requested-snapshot'] : [];
      return {
        status: 'completed',
        isError: false,
        truncated: false,
        continuationAvailable: false,
        output: [
          'REVIEW: 1',
          ...snapshotLine,
          'COVERAGE: COMPLETE',
          'VERDICT: READY',
          `Reviewed: files`,
          `CHECKS: ${checks}`,
          'END_REVIEW',
        ].join('\n'),
      };
    },
  };
  try {
    await saveConfig({ defaultBackend: 'agy', routing: { strategy: 'fixed', allowedBackends: ['agy'] } });
    fs.appendFileSync(path.join(repo, 'README.md'), 'Prose change.\n');
    checks = 'typecheck=NOT_RUN; tests=NOT_RUN';
    assert.deepEqual(
      pick(readResult(await handleReview('review', { mode: 'sync' }, repo))),
      { verdict: 'READY', reason: null },
      'prose-only checks may be NOT_RUN',
    );
    fs.writeFileSync(path.join(repo, 'new-prose.md'), 'New prose.\n');
    assert.equal(
      readResult(await handleReview('review', { mode: 'sync' }, repo)).verdict,
      'READY',
      'new prose does not require runtime checks',
    );
    fs.unlinkSync(path.join(repo, 'new-prose.md'));
    fs.writeFileSync(path.join(repo, 'source-\u017b.ts'), 'export const value = 1;\n');
    git('add', '.');
    const quoted = await collectReviewInput('uncommitted', repo, null);
    assert.ok(quoted.info.changedPaths.includes('source-\u017b.ts'));
    assert.deepEqual(
      pick(readResult(await handleReview('review', { mode: 'sync' }, repo))),
      { verdict: 'READY', reason: 'typecheck and tests not run' },
      'quoted source paths still require checks',
    );
    git('commit', '-qm', 'source fixture');
    git('mv', 'source-\u017b.ts', 'renamed.md');
    assert.deepEqual(
      pick(readResult(await handleReview('review', { mode: 'sync' }, repo))),
      { verdict: 'READY', reason: 'typecheck and tests not run' },
      'rename sources remain in check classification',
    );
    git('commit', '-qm', 'rename fixture');
    wrongSnapshot = true;
    const wrongSnapshotResult = readResult(await handleReview('review', { mode: 'sync' }, repo));
    assert.equal(wrongSnapshotResult.verdict, 'READY', 'miscopied model SNAPSHOT stays READY when server checks pass (#285)');
    assert.doesNotMatch(wrongSnapshotResult.answer, /not-the-requested-snapshot/, 'server replaces model-written SNAPSHOT');
    assert.match(wrongSnapshotResult.answer, /^SNAPSHOT: \S+#[0-9a-f]{64}$/m);
    wrongSnapshot = false;
    checks = 'typecheck=FAIL; tests=PASS';
    assert.equal(readResult(await handleReview('review', { mode: 'sync', task: 'check fail' }, repo)).verdict, 'BLOCKED');
    checks = 'typecheck=PASS; tests=PASS';
    mutate = true;
    assert.equal(
      readResult(await handleReview('review', { mode: 'sync', task: 'mutate during turn' }, repo)).verdict,
      'BLOCKED',
      'changes during the turn invalidate the snapshot',
    );
    mutate = false;
    fs.writeFileSync(path.join(repo, 'oversized.md'), 'x'.repeat(256 * 1024 + 1));
    assert.equal(readResult(await handleReview('review', { mode: 'sync' }, repo)).verdict, 'BLOCKED', 'omitted untracked input must block');
    fs.unlinkSync(path.join(repo, 'oversized.md'));
    fs.writeFileSync(path.join(repo, 'large.ts'), 'export const item = 1;\n'.repeat(170000));
    git('add', 'large.ts');
    git('add', 'README.md');
    const input = await collectReviewInput('staged', repo, null);
    assert.equal(input.context.inputComplete, false);
    // Working changes above the collection bound are reviewed in one turn, but their input stays incomplete.
    const staged = readResult(await handleReview('review', { mode: 'sync', target: 'staged' }, repo));
    assert.equal(staged.verdict, 'BLOCKED');
    assert.match(staged.reason ?? staged.text, /Review input is incomplete/);
    // Commits bind by their ids, so the same change committed has complete input, whatever its size (#282).
    git('commit', '-qm', 'large');
    assert.equal((await collectReviewInput('HEAD', repo, null)).context.inputComplete, true);
    // A limit exists only when the user sets one.
    await saveConfig({ defaultBackend: 'agy', routing: { strategy: 'fixed', allowedBackends: ['agy'] }, review: { maxDiffLines: 1000 } });
    await assert.rejects(
      handleReview('review', { mode: 'sync', target: 'HEAD' }, repo),
      err => err.code === 'INPUT_LIMIT' && /review\.maxDiffLines \(1000\)/.test(err.message) && /170001|17000\d/.test(err.message),
    );
    await saveConfig({ defaultBackend: 'agy', routing: { strategy: 'fixed', allowedBackends: ['agy'] }, review: undefined });
  } finally {
    adapterRegistry.agy = original;
  }
});

test('CUR-013 refuses another tree for server checks and staged overlays before any backend probe; a committed scope alone reads its snapshot (#281)', async () => {
  const repo = path.join(tempDir, 'tree-binding');
  fs.mkdirSync(repo);
  const git = (...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8', windowsHide: true }).trim();
  git('init', '-q');
  git('config', 'user.name', 'Fixture');
  git('config', 'user.email', 'fixture@example.invalid');
  fs.writeFileSync(path.join(repo, 'README.md'), 'First tree.\n');
  git('add', '.');
  git('commit', '-qm', 'first');
  const first = git('rev-parse', 'HEAD');
  fs.writeFileSync(path.join(repo, 'README.md'), 'Current tree.\n');
  git('commit', '-qam', 'current');
  const original = adapterRegistry.agy;
  let probes = 0;
  adapterRegistry.agy = {
    ...original,
    probe: async () => {
      probes++;
      throw new Error('must not probe');
    },
  };
  try {
    for (const target of [first, 'HEAD~1', `HEAD..${first}`]) {
      // Checks run in the workspace, so it must hold the reviewed commit.
      await assert.rejects(
        handleReview('review', { mode: 'sync', target, backend: 'agy', checks: ['node -e 0'] }, repo),
        error => error.code === 'POLICY_DENIED' && /current workspace/.test(error.message),
      );
      // Without checks the reviewer reads the commits from their snapshot: the work tree does not matter.
      await assert.rejects(handleReview('review', { mode: 'sync', target, backend: 'agy' }, repo), error =>
        /must not probe/.test(error.message),
      );
      probes--;
    }
    fs.writeFileSync(path.join(repo, 'README.md'), 'Staged version.\n');
    git('add', '.');
    fs.writeFileSync(path.join(repo, 'README.md'), 'Another working version.\n');
    await assert.rejects(
      handleReview('review', { mode: 'sync', target: 'staged', backend: 'agy' }, repo),
      error => error.code === 'POLICY_DENIED',
    );
    git('reset', '--hard', 'HEAD');
    for (const flag of ['assume-unchanged', 'skip-worktree']) {
      git('update-index', `--${flag}`, 'README.md');
      fs.writeFileSync(path.join(repo, 'README.md'), 'Hidden working change.\n');
      await assert.rejects(
        handleReview('review', { mode: 'sync', target: 'uncommitted', backend: 'agy' }, repo),
        error => error.code === 'POLICY_DENIED' && /Index flags/.test(error.message),
      );
      await assert.rejects(
        handleReview('review', { mode: 'sync', target: 'HEAD', backend: 'agy', checks: ['node -e 0'] }, repo),
        error => error.code === 'POLICY_DENIED' && /Index flags/.test(error.message),
      );
      git('update-index', `--no-${flag}`, 'README.md');
      fs.writeFileSync(path.join(repo, 'README.md'), 'Current tree.\n');
    }
    assert.equal(probes, 0);
  } finally {
    adapterRegistry.agy = original;
  }
});

test('gitlink summaries never establish complete review input, even when dirty contents change without a new summary', async () => {
  const repo = path.join(tempDir, 'gitlinks'),
    child = path.join(repo, 'module');
  fs.mkdirSync(child, { recursive: true });
  const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', windowsHide: true }).trim();
  for (const cwd of [repo, child]) {
    git(cwd, 'init', '-q');
    git(cwd, 'config', 'user.name', 'Fixture');
    git(cwd, 'config', 'user.email', 'fixture@example.invalid');
  }
  fs.writeFileSync(path.join(child, 'code.ts'), 'export const value = 1;\n');
  git(child, 'add', '.');
  git(child, 'commit', '-qm', 'module');
  const revision = git(child, 'rev-parse', 'HEAD');
  git(repo, 'update-index', '--add', '--cacheinfo', `160000,${revision},module`);
  git(repo, 'commit', '-qm', 'gitlink');
  fs.writeFileSync(path.join(child, 'code.ts'), 'export const value = 2;\n');
  const before = await collectReviewInput('uncommitted', repo, null);
  fs.writeFileSync(path.join(child, 'code.ts'), 'export const value = 3;\n');
  const after = await collectReviewInput('uncommitted', repo, null);
  assert.equal(before.info.diff, after.info.diff, 'Git summarizes both dirty versions identically');
  assert.equal(before.context.inputComplete, false);
  assert.equal(after.context.inputComplete, false);
  const { evaluateStateEnvelopeGate } = require('../../../src/review/gate.ts');
  const output = `REVIEW: 1\nSNAPSHOT: ${after.context.expectedSnapshot}\nCOVERAGE: COMPLETE\nVERDICT: READY\nCHECKS: typecheck=PASS; tests=PASS\nEND_REVIEW`;
  assert.equal(evaluateStateEnvelopeGate(output, false, true, after.context).verdict, 'BLOCKED');
});

test('recheck failure or workspace mutation during review turn blocks READY verdict', async () => {
  const repo = path.join(tempDir, 'recheck-fail');
  fs.mkdirSync(repo);
  const git = (...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8', windowsHide: true }).trim();
  git('init', '-q');
  git('config', 'user.name', 'Fixture');
  git('config', 'user.email', 'fixture@example.invalid');
  fs.writeFileSync(path.join(repo, 'file.ts'), 'const x = 1;\n');
  git('add', '.');
  git('commit', '-qm', 'initial');
  fs.writeFileSync(path.join(repo, 'file.ts'), 'const x = 2;\n');

  const original = adapterRegistry.agy;
  adapterRegistry.agy = {
    id: 'agy',
    name: 'fixture',
    probe: async () => ({ installed: true, executionSupported: true, config: { defaultModel: 'fixture-model' } }),
    execute: async prompt => {
      // Simulate workspace change during turn execution
      fs.writeFileSync(path.join(repo, 'file.ts'), 'const x = 3;\n');
      return {
        status: 'completed',
        isError: false,
        output: [
          'REVIEW: 1',
          'COVERAGE: COMPLETE',
          'VERDICT: READY',
          'Reviewed: file.ts',
          'CHECKS: typecheck=PASS; tests=PASS',
          'END_REVIEW',
        ].join('\n'),
      };
    },
  };

  try {
    await saveConfig({ defaultBackend: 'agy', routing: { strategy: 'fixed', allowedBackends: ['agy'] } });
    const result = await handleReview('review', { mode: 'sync' }, repo);
    const { verdict, reason } = readResult(result);
    assert.equal(verdict, 'BLOCKED', 'Mutated workspace during turn MUST block READY');
    assert.match(reason, /Review workspace or input changed during the turn/i);
    assert.match(reason, /the reviewer answered READY/i);
  } finally {
    adapterRegistry.agy = original;
  }
});

test('an untracked binary is named to the reviewer and READY says it was not reviewed (FEEDBACK-060d, FEEDBACK-070d)', async () => {
  const repo = path.join(tempDir, 'untracked-binary');
  fs.mkdirSync(repo);
  const git = (...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8', windowsHide: true }).trim();
  git('init', '-q');
  git('config', 'user.name', 'Fixture');
  git('config', 'user.email', 'fixture@example.invalid');
  fs.writeFileSync(path.join(repo, 'file.ts'), 'const x = 1;\n');
  git('add', '.');
  git('commit', '-qm', 'initial');
  fs.writeFileSync(path.join(repo, 'file.ts'), 'const x = 2;\n');
  fs.writeFileSync(path.join(repo, 'module.pyc'), Buffer.from([0x55, 0x0d, 0x0d, 0x0a, 0, 0, 0, 0, 0xff, 0x00, 0x01]));

  const original = adapterRegistry.agy;
  adapterRegistry.agy = {
    id: 'agy',
    name: 'fixture',
    probe: async () => ({ installed: true, executionSupported: true, config: { defaultModel: 'fixture-model' } }),
    execute: async prompt => {
      seenPrompt = prompt;
      return {
        status: 'completed',
        isError: false,
        output: [
          'REVIEW: 1',
          'COVERAGE: COMPLETE',
          'VERDICT: READY',
          'Reviewed: file.ts',
          'CHECKS: typecheck=PASS; tests=PASS',
          'END_REVIEW',
        ].join('\n'),
      };
    },
  };
  let seenPrompt = '';

  try {
    await saveConfig({ defaultBackend: 'agy', routing: { strategy: 'fixed', allowedBackends: ['agy'] } });
    const { verdict, reason } = readResult(await handleReview('review', { mode: 'sync' }, repo));
    assert.equal(verdict, 'READY', 'a binary change no longer makes the input PARTIAL');
    assert.equal(reason, '1 binary file not reviewed');
    assert.match(seenPrompt, /^Collected input: COMPLETE\./m);
    assert.match(seenPrompt, /^Binary files changed .*module\.pyc \(added\)\.$/m);
  } finally {
    adapterRegistry.agy = original;
  }
});

test('handleReview with pre-aborted signal stops before turn and rejects promptly', async () => {
  const repo = path.join(tempDir, 'pre-abort-review');
  fs.mkdirSync(repo);
  const git = (...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8', windowsHide: true }).trim();
  git('init', '-q');
  git('config', 'user.name', 'Fixture');
  git('config', 'user.email', 'fixture@example.invalid');
  fs.writeFileSync(path.join(repo, 'a.ts'), 'export const a = 1;\n');
  git('add', '.');
  git('commit', '-qm', 'base');
  fs.writeFileSync(path.join(repo, 'a.ts'), 'export const a = 2;\n');

  const controller = new AbortController();
  controller.abort();

  await assert.rejects(handleReview('review', { mode: 'sync' }, repo, controller.signal), err => {
    assert.ok(err instanceof ToolError, `Expected ToolError, got ${err}`);
    assert.equal(err.code, 'ABORTED');
    return true;
  });
});

test('handleReview with expired budget stops during collection without starting model turn', async () => {
  const repo = path.join(tempDir, 'expired-budget-review');
  fs.mkdirSync(repo);
  const git = (...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8', windowsHide: true }).trim();
  git('init', '-q');
  git('config', 'user.name', 'Fixture');
  git('config', 'user.email', 'fixture@example.invalid');
  fs.writeFileSync(path.join(repo, 'a.ts'), 'export const a = 1;\n');
  git('add', '.');
  git('commit', '-qm', 'base');
  fs.writeFileSync(path.join(repo, 'a.ts'), 'export const a = 2;\n');

  let now = 0;
  const budget = createExecutionBudget({ totalBudgetMs: 10, teardownAllowanceMs: 10, clock: () => now });
  now = 15; // Primary execution expired

  let executeCalled = false;
  const original = adapterRegistry.agy;
  adapterRegistry.agy = {
    id: 'agy',
    name: 'fixture',
    probe: async () => ({ installed: true, executionSupported: true, config: { defaultModel: 'fixture-model' } }),
    execute: async () => {
      executeCalled = true;
      throw new Error('Must not execute');
    },
  };

  try {
    await saveConfig({ defaultBackend: 'agy', routing: { strategy: 'fixed', allowedBackends: ['agy'] } });
    await assert.rejects(handleReview('review', { mode: 'sync' }, repo, null, null, { budget }), err => {
      assert.ok(err instanceof ToolError, `Expected ToolError, got ${err}`);
      assert.equal(err.code, 'TIMEOUT');
      return true;
    });
    assert.equal(executeCalled, false, 'No model turn should be started');
  } finally {
    budget.dispose();
    adapterRegistry.agy = original;
  }
});

test('handleReview passes remaining monotonic execution time to adapter after Git collection', async () => {
  const repo = path.join(tempDir, 'repo-review-timeout');
  fs.mkdirSync(repo);
  const git = (...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8', windowsHide: true }).trim();
  git('init', '-q');
  git('config', 'user.name', 'Fixture');
  git('config', 'user.email', 'fixture@example.invalid');
  fs.writeFileSync(path.join(repo, 'a.ts'), 'export const a = 1;\n');
  git('add', '.');
  git('commit', '-qm', 'base');
  fs.writeFileSync(path.join(repo, 'a.ts'), 'export const a = 2;\n');

  let now = 1000;
  const clock = () => now;
  let receivedTimeoutMs = null;
  const original = adapterRegistry.agy;
  adapterRegistry.agy = {
    id: 'agy',
    name: 'fixture',
    probe: async () => {
      now += 250;
      return { installed: true, executionSupported: true, config: { defaultModel: 'fixture-model' } };
    },
    execute: async (prompt, options) => {
      receivedTimeoutMs = options.timeoutMs;
      const snapshot = prompt.match(/^SNAPSHOT: (.+)$/m)?.[1] ?? 'snapshot';
      return {
        status: 'completed',
        isError: false,
        output: `REVIEW: 1\nSNAPSHOT: ${snapshot}\nCOVERAGE: COMPLETE\nVERDICT: READY\nReviewed: checked a.ts\nCHECKS: typecheck=PASS; tests=PASS\nEND_REVIEW`,
        nativeSessionId: '11111111-2222-3333-4444-555555555555',
        model: 'fixture-model',
        truncated: false,
        continuationAvailable: true,
      };
    },
  };

  // Long in real time too: its own timer must not fire during Git collection under load (#132).
  const budget = createExecutionBudget({ totalBudgetMs: 60000, teardownAllowanceMs: 2000, clock });

  try {
    await saveConfig({
      defaultBackend: 'agy',
      routing: { strategy: 'fixed', allowedBackends: ['agy'] },
      governance: { models: { allow: ['fixture-model'] } },
    });
    const result = await handleReview('review', { mode: 'sync' }, repo, null, null, { budget, clock });
    assert.ok(receivedTimeoutMs !== null, 'Adapter execute should have been called');
    assert.ok(receivedTimeoutMs <= 57750, `Expected remaining timeoutMs <= 57750, got ${receivedTimeoutMs}`);
    assert.ok(receivedTimeoutMs > 0, `Expected positive timeoutMs, got ${receivedTimeoutMs}`);
    assert.equal(readResult(result).verdict, 'READY');
  } finally {
    budget.dispose();
    adapterRegistry.agy = original;
  }
});

test('handleReview verifyReviewSnapshot succeeds during teardown allowance when turn finished near deadline', async () => {
  const repo = path.join(tempDir, 'repo-review-teardown-snapshot');
  fs.mkdirSync(repo);
  const git = (...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8', windowsHide: true }).trim();
  git('init', '-q');
  git('config', 'user.name', 'Fixture');
  git('config', 'user.email', 'fixture@example.invalid');
  fs.writeFileSync(path.join(repo, 'a.ts'), 'export const a = 1;\n');
  git('add', '.');
  git('commit', '-qm', 'base');
  fs.writeFileSync(path.join(repo, 'a.ts'), 'export const a = 2;\n');
  fs.writeFileSync(path.join(repo, 'untracked.ts'), 'export const u = 42;\n');

  let now = 1000;
  const clock = () => now;
  const original = adapterRegistry.agy;
  adapterRegistry.agy = {
    id: 'agy',
    name: 'fixture',
    probe: async () => ({ installed: true, executionSupported: true, config: { defaultModel: 'fixture-model' } }),
    execute: async prompt => {
      // Past executionDeadlineMs (46000) and inside teardown allowance (deadlineMs 61000), leaving 11s for real Git recheck under load.
      now = 50000;
      const snapshot = prompt.match(/^SNAPSHOT: (.+)$/m)?.[1] ?? 'snapshot';
      return {
        status: 'completed',
        isError: false,
        output: `REVIEW: 1\nSNAPSHOT: ${snapshot}\nCOVERAGE: COMPLETE\nVERDICT: READY\nReviewed: checked a.ts\nCHECKS: typecheck=PASS; tests=PASS\nEND_REVIEW`,
        nativeSessionId: '11111111-2222-3333-4444-555555555555',
        model: 'fixture-model',
        truncated: false,
        continuationAvailable: true,
      };
    },
  };

  // Long in real time too: its own timer must not fire under load (#132).
  const budget = createExecutionBudget({ totalBudgetMs: 60000, teardownAllowanceMs: 15000, clock });

  try {
    await saveConfig({
      defaultBackend: 'agy',
      routing: { strategy: 'fixed', allowedBackends: ['agy'] },
      governance: { models: { allow: ['fixture-model'] } },
    });
    const context = {
      abortSignal: budget.executionSignal,
      budget,
      timeoutMs: budget.remainingExecutionMs(),
    };
    const result = await handleReview('review', { mode: 'sync' }, repo, null, null, { budget, clock, context });
    assert.equal(readResult(result).verdict, 'READY');
  } finally {
    budget.dispose();
    adapterRegistry.agy = original;
  }
});

/**
 * Reviews an uncommitted change on an injected clock with a teardown allowance of 1 ms, which no
 * Git command can keep: a check held to it blocks. `turnEndsAtMs` is the call time at which the
 * turn ends, `onCheckCommand` runs as each Git command of the check after the turn starts.
 */
async function reviewWithCheck(t, name, { turnEndsAtMs = 0, teardownMs = 1, onCheckCommand, duringTurn }) {
  const repo = path.join(tempDir, name);
  fs.mkdirSync(repo);
  const git = (...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8', windowsHide: true }).trim();
  git('init', '-q');
  git('config', 'user.name', 'Fixture');
  git('config', 'user.email', 'fixture@example.invalid');
  fs.writeFileSync(path.join(repo, 'a.ts'), 'export const a = 1;\n');
  git('add', '.');
  git('commit', '-qm', 'base');
  fs.writeFileSync(path.join(repo, 'a.ts'), 'export const a = 2;\n');

  let now = 1000;
  const clock = () => now;
  const controller = new AbortController();
  // Long in real time, so that no timer of the call fires under load (#132).
  const budget = createExecutionBudget({ totalBudgetMs: 600000, teardownAllowanceMs: teardownMs, clock, parentSignal: controller.signal });
  const run = { commands: 0, advance: ms => (now += ms), abort: () => controller.abort() };
  let checking = false;
  const spawn = childProcess.spawn;
  const spawnMock = t.mock.method(childProcess, 'spawn', (command, args, options) => {
    // The removal of the copy, which follows the check, is not one of its commands.
    if (checking && !args.includes('update-ref')) onCheckCommand?.(run, ++run.commands);
    return spawn(command, args, options);
  });
  const original = adapterRegistry.agy;
  adapterRegistry.agy = {
    id: 'agy',
    name: 'fixture',
    probe: async () => ({ installed: true, executionSupported: true, config: { defaultModel: 'fixture-model' } }),
    execute: async (_prompt, options) => {
      duringTurn?.({ repo, cwd: options.cwd });
      if (turnEndsAtMs) now = 1000 + turnEndsAtMs;
      checking = true;
      return {
        status: 'completed',
        isError: false,
        output: 'REVIEW: 1\nCOVERAGE: COMPLETE\nVERDICT: READY\nReviewed: a.ts\nCHECKS: typecheck=PASS; tests=PASS\nEND_REVIEW',
        nativeSessionId: '11111111-2222-3333-4444-555555555555',
        model: 'fixture-model',
        truncated: false,
        continuationAvailable: true,
      };
    },
  };
  try {
    await saveConfig({
      defaultBackend: 'agy',
      routing: { strategy: 'fixed', allowedBackends: ['agy'] },
      governance: { models: { allow: ['fixture-model'] } },
    });
    const result = await handleReview('review', { mode: 'sync' }, repo, controller.signal, null, { budget, clock });
    return { ...run, ...readResult(result), text: JSON.stringify(result) };
  } finally {
    budget.dispose();
    adapterRegistry.agy = original;
    spawnMock.mock.restore();
  }
}

/** Lets the check take `ms` on the injected clock, all at its first command. */
const checkTakes = ms => (run, command) => command === 1 && run.advance(ms);

test('a finished review keeps its verdict when the check of its snapshot takes 10 s (#460)', async t => {
  const review = await reviewWithCheck(t, 'repo-check-10s', { onCheckCommand: checkTakes(10000) });
  assert.equal(review.verdict, 'READY', review.text);
  assert.ok(review.commands > 1, 'the check ran its Git commands');
});

test('the check of a snapshot is bounded by 60 s (#460)', async t => {
  const within = await reviewWithCheck(t, 'repo-check-59s', { onCheckCommand: checkTakes(59000) });
  assert.equal(within.verdict, 'READY', within.text);
  const over = await reviewWithCheck(t, 'repo-check-61s', { onCheckCommand: checkTakes(61000) });
  assert.equal(over.verdict, 'BLOCKED', over.text);
  assert.match(over.text, /Cannot verify review snapshot: Execution budget expired/);
});

test('all commands of one check of a snapshot share its deadline (#460)', async t => {
  const review = await reviewWithCheck(t, 'repo-check-shared', { onCheckCommand: run => run.advance(25000) });
  assert.equal(review.verdict, 'BLOCKED', review.text);
  assert.equal(review.commands, 3, 'the third command passes the deadline, and none follows');
});

test('a changed snapshot and a check that cannot run block READY (#460)', async t => {
  const changed = await reviewWithCheck(t, 'repo-check-changed', {
    duringTurn: ({ cwd }) => fs.writeFileSync(path.join(cwd, 'a.ts'), 'export const a = 3;\n'),
  });
  assert.equal(changed.verdict, 'BLOCKED', changed.text);
  assert.match(changed.text, /changed files in the snapshot/);
  const failed = await reviewWithCheck(t, 'repo-check-failed', {
    duringTurn: ({ repo }) => fs.renameSync(path.join(repo, '.git'), path.join(repo, 'git-moved')),
  });
  assert.equal(failed.verdict, 'BLOCKED', failed.text);
});

test('a cancellation ends the check of a snapshot (#460)', async t => {
  const review = await reviewWithCheck(t, 'repo-check-cancelled', { onCheckCommand: run => run.abort() });
  assert.notEqual(review.verdict, 'READY', review.text);
  assert.equal(review.commands, 1, 'no command starts after the cancellation');
});

test('after the execution time is used up the check has only the teardown allowance (#460)', async t => {
  // The turn ends past the execution deadline of 585 s, with 15 s of the call left.
  const times = { turnEndsAtMs: 585000, teardownMs: 15000 };
  const within = await reviewWithCheck(t, 'repo-check-teardown-14s', { ...times, onCheckCommand: checkTakes(14000) });
  assert.equal(within.verdict, 'READY', within.text);
  const over = await reviewWithCheck(t, 'repo-check-teardown-16s', { ...times, onCheckCommand: checkTakes(16000) });
  assert.equal(over.verdict, 'BLOCKED', over.text);
});

test('Issue #20: handleReview on agy recovers automatically from an initial sandbox command denial and passes the State Envelope gate', async () => {
  const repo = path.join(tempDir, 'repo-review-agy-recover');
  fs.mkdirSync(repo);
  const git = (...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8', windowsHide: true }).trim();
  git('init', '-q');
  git('config', 'user.name', 'Fixture');
  git('config', 'user.email', 'fixture@example.invalid');
  fs.writeFileSync(path.join(repo, 'a.ts'), 'export const a = 1;\n');
  git('add', '.');
  git('commit', '-qm', 'base');
  fs.writeFileSync(path.join(repo, 'a.ts'), 'export const a = 2;\n');

  const input = await collectReviewInput('uncommitted', repo, null);
  const originalAgyPath = process.env.AGY_PATH;
  process.env.AGY_PATH = path.resolve(__dirname, '../../fixtures/agy-cli/agy.cjs');
  process.env.coagent8_FIXTURE_MODE = 'sandbox-denied-recover';
  process.env.coagent8_FIXTURE_RECOVER_RESPONSE = [
    'REVIEW: 1',
    `SNAPSHOT: ${input.context.expectedSnapshot}`,
    'COVERAGE: COMPLETE',
    'VERDICT: READY',
    'Reviewed: a.ts',
    'CHECKS: typecheck=PASS; tests=PASS',
    'END_REVIEW',
  ].join('\n');

  try {
    await saveConfig({ defaultBackend: 'agy', routing: { strategy: 'fixed', allowedBackends: ['agy'] } });
    const result = await handleReview('review', { mode: 'sync', backend: 'agy' }, repo);
    const parsed = readResult(result);
    assert.equal(parsed.status, 'completed', JSON.stringify(result));
    assert.equal(parsed.verdict, 'READY', JSON.stringify(parsed));
  } finally {
    if (originalAgyPath === undefined) delete process.env.AGY_PATH;
    else process.env.AGY_PATH = originalAgyPath;
    delete process.env.coagent8_FIXTURE_MODE;
    delete process.env.coagent8_FIXTURE_RECOVER_RESPONSE;
  }
});

test('a continued review keeps the warning of its first turn, marked as earlier (#407)', async () => {
  const repo = path.join(tempDir, 'repo-continued-warning');
  fs.mkdirSync(repo);
  const git = (...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8', windowsHide: true }).trim();
  git('init', '-q');
  git('config', 'user.name', 'Fixture');
  git('config', 'user.email', 'fixture@example.invalid');
  fs.writeFileSync(path.join(repo, 'a.ts'), 'export const a = 1;\n');
  git('add', '.');
  git('commit', '-qm', 'base');
  fs.writeFileSync(path.join(repo, 'a.ts'), 'export const a = 2;\n');
  const original = adapterRegistry.agy;
  let turn = 0;
  let continuationFails = false;
  adapterRegistry.agy = {
    id: 'agy',
    name: 'fixture',
    probe: async () => ({ installed: true, executionSupported: true, config: { defaultModel: 'fixture-model' } }),
    execute: async (_prompt, options) => {
      const first = ++turn === 1;
      if (first) options.onEvent({ type: 'warning', message: 'A tool of the first turn failed.' });
      else if (continuationFails) throw new ToolError('PROCESS_ERROR', 'the CLI ended');
      return {
        status: 'completed',
        isError: false,
        truncated: false,
        continuationAvailable: true,
        nativeSessionId: '11111111-2222-3333-4444-555555555555',
        model: 'gemini-test',
        output: [
          `REVIEW: ${turn}`,
          `COVERAGE: ${first ? 'PARTIAL' : 'COMPLETE'}`,
          'VERDICT: READY',
          'Reviewed: a.ts',
          'CHECKS: not run by the reviewer',
          'END_REVIEW',
        ].join('\n'),
      };
    },
  };
  try {
    // The continuation keeps the model the first turn reported, which has no known price.
    await saveConfig({
      defaultBackend: 'agy',
      routing: { strategy: 'fixed', allowedBackends: ['agy'] },
      governance: { models: { allow: ['gemini-test'] } },
    });
    const continued = await handleReview('review', { mode: 'sync' }, repo);
    assert.equal(turn, 2);
    assert.match(continued.content[0].text, /^Warning: Earlier turn: A tool of the first turn failed\.$/m);

    turn = 0;
    continuationFails = true;
    fs.writeFileSync(path.join(repo, 'a.ts'), 'export const a = 3;\n');
    const kept = await handleReview('review', { mode: 'sync' }, repo);
    assert.equal(turn, 2);
    assert.match(kept.content[0].text, /^Warning: A tool of the first turn failed\.$/m, 'the earlier answer stays current');
  } finally {
    adapterRegistry.agy = original;
  }
});

test('review mode: async returns a task handle, runs checks/snapshot/gate identically, and exposes verdict via task/wait (#246)', async () => {
  const { handleSession, handleCancelSession } = require('../../../src/mcp/tools/session.tool.ts');
  const { stopActiveDelegations } = require('../../../src/execution/delegation.ts');
  const { readTask } = require('../../../src/sessions/tasks.ts');
  const { runWaitCli } = require('../../../src/sessions/wait-cli.ts');
  const { setTimeout: delay } = require('node:timers/promises');

  const repo = path.join(tempDir, 'repo-review-async');
  fs.mkdirSync(repo);
  const git = (...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8', windowsHide: true }).trim();
  git('init', '-q');
  git('config', 'user.name', 'Fixture');
  git('config', 'user.email', 'fixture@example.invalid');
  fs.writeFileSync(path.join(repo, 'a.ts'), 'export const a = 1;\n');
  git('add', '.');
  git('commit', '-qm', 'base');
  fs.writeFileSync(path.join(repo, 'a.ts'), 'export const a = 2;\n');

  const original = adapterRegistry.agy;
  const recordedTimeouts = [];
  let holdExecute = null;
  let mutateDuringTurn = false;
  adapterRegistry.agy = {
    id: 'agy',
    name: 'fixture',
    probe: async () => ({ id: 'agy', installed: true, executionSupported: true, config: { defaultModel: 'fixture-model' } }),
    execute: async (prompt, options) => {
      recordedTimeouts.push(options.timeoutMs);
      if (holdExecute) {
        const aborted = await new Promise(resolve => {
          holdExecute.resolve = () => resolve(false);
          options.abortSignal?.addEventListener('abort', () => resolve(true), { once: true });
        });
        if (aborted) {
          return {
            status: 'cancelled',
            isError: true,
            truncated: false,
            continuationAvailable: false,
            error: { code: 'ABORTED', message: 'cancelled', retryable: false },
            output: '',
          };
        }
      }
      if (mutateDuringTurn) fs.writeFileSync(path.join(repo, 'a.ts'), 'export const a = 99;\n');
      return {
        status: 'completed',
        isError: false,
        truncated: false,
        continuationAvailable: true,
        nativeSessionId: '11111111-2222-3333-4444-555555555566',
        model: 'fixture-model',
        output: ['REVIEW: 1', 'COVERAGE: COMPLETE', 'VERDICT: READY', 'Reviewed: a.ts', 'CHECKS: typecheck=PASS; tests=PASS'].join('\n'),
      };
    },
  };

  const waitTask = async taskHandle => {
    const deadline = Date.now() + 15_000;
    for (;;) {
      const task = readTask(taskHandle);
      if (task && task.state !== 'running') return task;
      assert.ok(Date.now() < deadline, 'async review finished in time');
      await delay(25);
    }
  };

  try {
    await saveConfig({
      defaultBackend: 'agy',
      routing: { strategy: 'fixed', allowedBackends: ['agy'] },
      allowedChecks: ['node -e "process.exit(0)"'],
    });

    // 1. Sync review refuses > 1,800,000 ms naming the limit; async accepts up to 14,400,000 ms and refuses larger.
    await assert.rejects(
      handleReview('review', { mode: 'sync', timeout_ms: 1_800_001 }, repo),
      err => err.code === 'INPUT_LIMIT' && err.message.includes('1800000'),
    );
    await assert.rejects(
      handleReview('review', { mode: 'async', timeout_ms: 14_400_001 }, repo),
      err => err.code === 'INPUT_LIMIT' && err.message.includes('14400000'),
    );

    // 2. Async review returns a task handle immediately while running, then stores result + server verdict.
    holdExecute = {};
    const started = await handleReview(
      'review',
      { mode: 'async', checks: ['node -e "process.exit(0)"'], timeout_ms: 7_200_000 },
      repo,
      null,
      null,
      { clientName: 'claude-code' },
    );
    const { taskHandle, sessionHandle, wakeup, waitArgv, timeoutMs, timeoutBound } = started.structuredContent;
    assert.match(taskHandle, /^task_[a-f0-9]{32}$/);
    assert.match(sessionHandle, /^syn_sess_/);
    assert.equal(wakeup, 'background_wait');
    assert.equal(timeoutMs, 7_200_000);
    assert.equal(timeoutBound, 'timeout_ms');
    assert.equal(waitArgv[2], 'wait');
    assert.equal(readTask(taskHandle).state, 'running');
    assert.ok(recordedTimeouts.at(-1) > 7_000_000 && recordedTimeouts.at(-1) <= 7_200_000);

    holdExecute.resolve();
    holdExecute = null;
    const finished = await waitTask(taskHandle);
    assert.equal(finished.state, 'completed');
    assert.equal(finished.review?.verdict, 'READY');
    assert.match(finished.result.text, /Verdict: READY/);
    assert.match(finished.result.text, /Budget: 7200000 ms \(timeout_ms\)/);

    const taskRead = await handleSession({ action: 'task', task_handle: taskHandle }, repo);
    assert.equal(taskRead.structuredContent.state, 'completed');
    assert.equal(taskRead.structuredContent.review?.verdict, 'READY');
    assert.match(taskRead.content[0].text, /Verdict: READY/);

    const chunks = [];
    const exitCode = await runWaitCli([taskHandle], { write: c => chunks.push(String(c)) }, { write: () => {} });
    assert.equal(exitCode, 0);
    assert.match(chunks.join(''), /Verdict: READY/);

    // 3. Snapshot verification in async mode blocks READY if workspace mutates during the turn.
    fs.writeFileSync(path.join(repo, 'a.ts'), 'export const a = 3;\n');
    mutateDuringTurn = true;
    const mutatedStart = await handleReview('review', { mode: 'async' }, repo);
    mutateDuringTurn = false;
    assert.equal(mutatedStart.structuredContent.timeoutMs, 3_600_000);
    assert.equal(mutatedStart.structuredContent.timeoutBound, 'async_default');
    const mutatedDone = await waitTask(mutatedStart.structuredContent.taskHandle);
    assert.equal(mutatedDone.state, 'completed');
    assert.equal(mutatedDone.review?.verdict, 'BLOCKED');
    assert.match(mutatedDone.result.text, /Verdict: BLOCKED/);
    assert.match(mutatedDone.result.text, /Review workspace or input changed during the turn/i);

    // 4. Async review can be cancelled cleanly via session_handle.
    fs.writeFileSync(path.join(repo, 'a.ts'), 'export const a = 4;\n');
    holdExecute = {};
    const cancelStart = await handleReview('review', { mode: 'async' }, repo);
    await handleCancelSession({ session_handle: cancelStart.structuredContent.sessionHandle, workspace_path: repo });
    holdExecute = null;
    const cancelDone = await waitTask(cancelStart.structuredContent.taskHandle);
    assert.equal(cancelDone.state, 'cancelled');
    assert.equal(cancelDone.review?.verdict, 'NOT_RUN');
    assert.match(cancelDone.result.text, /Verdict: NOT_RUN \(cancelled\)/);
  } finally {
    await stopActiveDelegations();
    adapterRegistry.agy = original;
  }
});

test('review mode: async fails closed on failed server check and invalid State Envelope (#246)', async () => {
  const { stopActiveDelegations } = require('../../../src/execution/delegation.ts');
  const { readTask } = require('../../../src/sessions/tasks.ts');
  const { setTimeout: delay } = require('node:timers/promises');

  const repo = path.join(tempDir, 'repo-review-async-gates');
  fs.mkdirSync(repo);
  const git = (...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8', windowsHide: true }).trim();
  git('init', '-q');
  git('config', 'user.name', 'Fixture');
  git('config', 'user.email', 'fixture@example.invalid');
  fs.writeFileSync(path.join(repo, 'a.ts'), 'export const a = 1;\n');
  git('add', '.');
  git('commit', '-qm', 'base');
  fs.writeFileSync(path.join(repo, 'a.ts'), 'export const a = 2;\n');

  const original = adapterRegistry.agy;
  let invalidEnvelope = false;
  adapterRegistry.agy = {
    id: 'agy',
    name: 'fixture',
    probe: async () => ({ id: 'agy', installed: true, executionSupported: true, config: { defaultModel: 'fixture-model' } }),
    execute: async prompt => {
      return {
        status: 'completed',
        isError: false,
        truncated: false,
        continuationAvailable: true,
        nativeSessionId: `gate-${invalidEnvelope ? 'invalid' : 'check'}`,
        model: 'fixture-model',
        output: invalidEnvelope
          ? 'Looks good to me! VERDICT: READY'
          : ['REVIEW: 1', 'COVERAGE: COMPLETE', 'VERDICT: READY', `Reviewed: a.ts`, 'CHECKS: typecheck=PASS; tests=PASS'].join('\n'),
      };
    },
  };

  const waitTask = async taskHandle => {
    const deadline = Date.now() + 15_000;
    for (;;) {
      const task = readTask(taskHandle);
      if (task && task.state !== 'running') return task;
      assert.ok(Date.now() < deadline, 'async review finished in time');
      await delay(25);
    }
  };

  try {
    await saveConfig({
      defaultBackend: 'agy',
      routing: { strategy: 'fixed', allowedBackends: ['agy'] },
      allowedChecks: ['node -e "process.exit(1)"'],
    });

    // 1. A failing server check prevents READY in async mode even when the model claims READY and PASS.
    const failedCheckStart = await handleReview(
      'review',
      { mode: 'async', checks: ['node -e "process.exit(1)"'], task: 'Check gate failure' },
      repo,
    );
    const failedCheckDone = await waitTask(failedCheckStart.structuredContent.taskHandle);
    assert.equal(failedCheckDone.state, 'completed');
    assert.equal(failedCheckDone.review?.verdict, 'BLOCKED');
    assert.match(failedCheckDone.result.text, /Verdict: BLOCKED/);

    // 2. An invalid State Envelope prevents READY in async mode.
    invalidEnvelope = true;
    const invalidEnvStart = await handleReview('review', { mode: 'async', task: 'Envelope gate failure' }, repo);
    const invalidEnvDone = await waitTask(invalidEnvStart.structuredContent.taskHandle);
    assert.equal(invalidEnvDone.state, 'completed');
    assert.equal(invalidEnvDone.review?.verdict, 'BLOCKED');
    assert.match(invalidEnvDone.result.text, /Verdict: BLOCKED/);
  } finally {
    await stopActiveDelegations();
    adapterRegistry.agy = original;
  }
});

test('a large async review runs in one turn, is charged once, continues in its session and cancels cleanly (#246, #282)', async () => {
  const { handleCancelSession } = require('../../../src/mcp/tools/session.tool.ts');
  const { stopActiveDelegations } = require('../../../src/execution/delegation.ts');
  const { readTask } = require('../../../src/sessions/tasks.ts');
  const { readRoot } = require('../../../src/sessions/roots.ts');
  const { randomUUID } = require('node:crypto');
  const { setTimeout: delay } = require('node:timers/promises');

  const repo = path.join(tempDir, 'repo-review-large-async');
  fs.mkdirSync(repo);
  const git = (...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8', windowsHide: true }).trim();
  git('init', '-q');
  git('config', 'user.name', 'Fixture');
  git('config', 'user.email', 'fixture@example.invalid');
  fs.writeFileSync(path.join(repo, 'part1.ts'), 'export const base1 = 1;\n');
  fs.writeFileSync(path.join(repo, 'part2.ts'), 'export const base2 = 1;\n');
  git('add', '.');
  git('commit', '-qm', 'base');

  const makeLargeContent = prefix =>
    Array.from({ length: 1800 }, (_, i) => `export const ${prefix}_${i} = "${prefix}-${i}-padding-text-to-split-parts";`).join('\n') + '\n';
  fs.writeFileSync(path.join(repo, 'part1.ts'), makeLargeContent('p1'));
  fs.writeFileSync(path.join(repo, 'part2.ts'), makeLargeContent('p2'));

  const original = adapterRegistry.agy;
  let executeCalls = 0;
  let holdOnTurn = null;
  let heldEnteredResolve = null;
  let releaseHeldTurn = null;

  adapterRegistry.agy = {
    id: 'agy',
    name: 'fixture',
    probe: async () => ({ id: 'agy', installed: true, executionSupported: true, config: { defaultModel: 'fixture-model' } }),
    execute: async (prompt, options) => {
      const callIndex = ++executeCalls;
      if (holdOnTurn === callIndex) {
        heldEnteredResolve?.();
        const aborted = await new Promise(resolve => {
          releaseHeldTurn = () => resolve(false);
          options.abortSignal?.addEventListener('abort', () => resolve(true), { once: true });
        });
        if (aborted) {
          return {
            status: 'cancelled',
            isError: true,
            truncated: false,
            continuationAvailable: false,
            error: { code: 'ABORTED', message: 'cancelled', retryable: false },
            output: '',
          };
        }
      }
      return {
        status: 'completed',
        isError: false,
        truncated: false,
        continuationAvailable: true,
        nativeSessionId: options.nativeSessionId || randomUUID(),
        model: 'fixture-model',
        output: [
          'REVIEW: 1',
          'COVERAGE: COMPLETE',
          'VERDICT: READY',
          'Reviewed: part1.ts and part2.ts',
          'CHECKS: typecheck=PASS; tests=PASS',
        ].join('\n'),
      };
    },
  };

  const waitTask = async (taskHandle, signal) => {
    const deadline = Date.now() + 20_000;
    for (;;) {
      const task = readTask(taskHandle);
      if (task && task.state !== 'running') return task;
      assert.ok(Date.now() < deadline, 'async review finished in time');
      await delay(25, undefined, { signal });
    }
  };

  try {
    await saveConfig({
      defaultBackend: 'agy',
      routing: { strategy: 'fixed', allowedBackends: ['agy'] },
      governance: { models: { allow: ['fixture-model'] } },
      rootLimits: { maxMinutes: 10, graceMinutes: 5 },
    });

    // 1. A change of more than 200,000 diff characters is one turn in one session, charged once.
    const started = await handleReview('review', { mode: 'async', task: 'Full review' }, repo);
    const finished = await waitTask(started.structuredContent.taskHandle);
    assert.equal(finished.state, 'completed');
    assert.equal(finished.review?.verdict, 'READY', finished.result.text);
    assert.equal(executeCalls, 1, 'one turn, however large the change');
    assert.equal(finished.sessionHandle, started.structuredContent.sessionHandle, 'the review stays in the session it started');

    const root = readRoot(finished.rootHandle);
    assert.equal(root.calls, 1, 'one turn is charged to the root');
    assert.equal(root.tasks[0].sessionHandle, started.structuredContent.sessionHandle);

    // 2. Continuing the completed review in its session stays on the original root and uses grace.
    const at = minutesAgo => new Date(Date.now() - minutesAgo * 60_000).toISOString();
    const seeded = readRoot(finished.rootHandle);
    seeded.tasks[0].startedAt = at(20);
    seeded.tasks[0].endedAt = at(9); // 11m running time -> past 10m maxMinutes, 4m left in 5m grace
    storeRecord(finished.rootHandle, seeded);

    const continued = await handleReview(
      'review',
      { mode: 'async', session_handle: finished.sessionHandle, task: 'Follow-up after fix' },
      repo,
    );
    assert.equal(continued.structuredContent.rootHandle, finished.rootHandle, 'must stay on original root');
    assert.equal(continued.structuredContent.timeoutBound, 'root_grace', 'must retain continuation classification');
    assert.ok(continued.structuredContent.timeoutMs <= 240_000 && continued.structuredContent.timeoutMs > 200_000);
    const continuedDone = await waitTask(continued.structuredContent.taskHandle);
    assert.equal(continuedDone.state, 'completed');
    const updatedRoot = readRoot(finished.rootHandle);
    assert.equal(updatedRoot.tasks.at(-1).continuation, true);
    assert.equal(updatedRoot.calls, 2, 'the continued review charges its turn on the same root');

    // Reset root running time so fresh runs can start on new roots.
    await saveConfig({
      defaultBackend: 'agy',
      routing: { strategy: 'fixed', allowedBackends: ['agy'] },
      governance: { models: { allow: ['fixture-model'] } },
    });

    // 3. Cancelling a running async review via its returned session_handle stops its turn.
    executeCalls = 0;
    holdOnTurn = 1;
    const turnEnteredA = new Promise(resolve => {
      heldEnteredResolve = resolve;
    });
    const cancelBySessionStart = await handleReview('review', { mode: 'async', task: 'Cancel via session_handle' }, repo);
    const watchA = new AbortController();
    try {
      await awaitBeforeCallSettles(
        turnEnteredA,
        waitTask(cancelBySessionStart.structuredContent.taskHandle, watchA.signal),
        'review execute',
      );
    } finally {
      watchA.abort();
    }
    const cancelBySessionRes = await handleCancelSession({
      session_handle: cancelBySessionStart.structuredContent.sessionHandle,
      workspace_path: repo,
    });
    assert.equal(cancelBySessionRes.structuredContent.cancelled, true);
    const cancelBySessionDone = await waitTask(cancelBySessionStart.structuredContent.taskHandle);
    assert.equal(cancelBySessionDone.state, 'cancelled');
    assert.equal(executeCalls, 1, 'no further turn after the cancel');
    assert.equal(cancelBySessionDone.review?.verdict, 'NOT_RUN');
    assert.match(cancelBySessionDone.result.text, /Verdict: NOT_RUN \(cancelled\)/);

    // 4. Cancelling a running async review via task_handle stops the entire background task.
    executeCalls = 0;
    holdOnTurn = 1;
    const turnEnteredB = new Promise(resolve => {
      heldEnteredResolve = resolve;
    });
    const cancelByTaskStart = await handleReview('review', { mode: 'async', task: 'Cancel via task_handle' }, repo);
    const watchB = new AbortController();
    try {
      await awaitBeforeCallSettles(turnEnteredB, waitTask(cancelByTaskStart.structuredContent.taskHandle, watchB.signal), 'review execute');
    } finally {
      watchB.abort();
    }
    const cancelByTaskRes = await handleCancelSession({
      task_handle: cancelByTaskStart.structuredContent.taskHandle,
      workspace_path: repo,
    });
    assert.equal(cancelByTaskRes.structuredContent.cancelled, true);
    const cancelByTaskDone = await waitTask(cancelByTaskStart.structuredContent.taskHandle);
    assert.equal(cancelByTaskDone.state, 'cancelled');
    assert.equal(executeCalls, 1, 'no further turn after the task_handle cancel');
    assert.equal(cancelByTaskDone.review?.verdict, 'NOT_RUN');
    assert.match(cancelByTaskDone.result.text, /Verdict: NOT_RUN \(cancelled\)/);
  } finally {
    releaseHeldTurn?.();
    await stopActiveDelegations();
    adapterRegistry.agy = original;
  }
});

test('MCP server deducts pre-launch setup and consent time from async deadline and transfers cancellation ownership (#246)', async () => {
  const { createServer } = require('../../../src/mcp/server.ts');
  const { getConfigFile } = require('../../../src/config.ts');
  const { stopActiveDelegations } = require('../../../src/execution/delegation.ts');
  const { readTask } = require('../../../src/sessions/tasks.ts');
  const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
  const { InMemoryTransport } = require('@modelcontextprotocol/sdk/inMemory.js');
  const { ElicitRequestSchema, ListRootsRequestSchema } = require('@modelcontextprotocol/sdk/types.js');
  const { pathToFileURL } = require('node:url');
  const { randomUUID } = require('node:crypto');
  const { setTimeout: delay } = require('node:timers/promises');

  const repo = path.join(tempDir, 'repo-review-mcp-prelaunch-budget');
  fs.mkdirSync(repo);
  const git = (...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8', windowsHide: true }).trim();
  git('init', '-q');
  git('config', 'user.name', 'Fixture');
  git('config', 'user.email', 'fixture@example.invalid');
  fs.writeFileSync(path.join(repo, 'a.ts'), 'export const a = 1;\n');
  git('add', '.');
  git('commit', '-qm', 'base');
  fs.writeFileSync(path.join(repo, 'a.ts'), 'export const a = 2;\n');

  let now = 10_000;
  const clock = () => now;
  let rootsAdvanceMs = 1_000;
  let elicitAdvanceMs = 5_000;
  let holdExecute = null;
  const recordedTimeouts = [];
  let executeCalls = 0;

  const original = adapterRegistry.agy;
  adapterRegistry.agy = {
    id: 'agy',
    name: 'fixture',
    probe: async () => ({ id: 'agy', installed: true, executionSupported: true, config: { defaultModel: 'fixture-model' } }),
    execute: async (prompt, options) => {
      executeCalls++;
      recordedTimeouts.push(options.timeoutMs);
      if (holdExecute) {
        const aborted = await new Promise(resolve => {
          holdExecute.resolve = () => resolve(false);
          options.abortSignal?.addEventListener('abort', () => resolve(true), { once: true });
        });
        if (aborted) {
          return {
            status: 'cancelled',
            isError: true,
            truncated: false,
            continuationAvailable: false,
            error: { code: 'ABORTED', message: 'cancelled', retryable: false },
            output: '',
          };
        }
      }
      return {
        status: 'completed',
        isError: false,
        truncated: false,
        continuationAvailable: true,
        nativeSessionId: randomUUID(),
        model: 'fixture-model',
        output: ['REVIEW: 1', 'COVERAGE: COMPLETE', 'VERDICT: READY', 'Reviewed: a.ts', 'CHECKS: typecheck=PASS; tests=PASS'].join('\n'),
      };
    },
  };

  const waitTask = async taskHandle => {
    const deadline = Date.now() + 15_000;
    for (;;) {
      const task = readTask(taskHandle);
      if (task && task.state !== 'running') return task;
      assert.ok(Date.now() < deadline, 'async review finished in time');
      await delay(25);
    }
  };

  const previousHostConsentEnv = process.env.COAGENT8_HOST_EXECUTION;
  delete process.env.COAGENT8_HOST_EXECUTION;

  const server = createServer({ clock });
  const client = new Client({ name: 'claude-code', version: '1' }, { capabilities: { roots: {}, elicitation: { form: {} } } });
  let onElicit = async () => {
    now += elicitAdvanceMs;
    return { action: 'accept', content: { approve: true } };
  };
  client.setRequestHandler(ListRootsRequestSchema, async () => {
    now += rootsAdvanceMs;
    return { roots: [{ uri: pathToFileURL(repo).href }] };
  });
  client.setRequestHandler(ElicitRequestSchema, async req => onElicit(req));

  const resetConfig = async () => {
    fs.rmSync(getConfigFile(), { force: true });
    await saveConfig({
      defaultBackend: 'agy',
      routing: { strategy: 'fixed', allowedBackends: ['agy'] },
      governance: { models: { allow: ['fixture-model'] } },
    });
  };

  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  try {
    await server.connect(serverTransport);
    await client.connect(clientTransport);

    // 1. Pre-launch time (roots/list + host consent) is deducted from the async task deadline,
    //    and aborting the caller's request signal after launch does not cancel the background task.
    await resetConfig();
    holdExecute = {};
    const requestAbort = new AbortController();
    const started = await client.callTool(
      {
        name: 'review',
        arguments: { mode: 'async', timeout_ms: 30_000, task: 'Pre-launch deduction check' },
      },
      undefined,
      { signal: requestAbort.signal },
    );
    assert.equal(started.structuredContent.timeoutMs, 24_000, '6000 ms spent before launch must be deducted from 30000 ms');
    assert.ok(
      recordedTimeouts[0] > 0 && recordedTimeouts[0] <= 24_000,
      `adapter must receive remaining budget <= 24000 ms, got ${recordedTimeouts[0]}`,
    );

    requestAbort.abort();
    await delay(100);
    assert.equal(readTask(started.structuredContent.taskHandle).state, 'running', 'abort after start must not cancel task');
    holdExecute.resolve();
    holdExecute = null;
    const finished = await waitTask(started.structuredContent.taskHandle);
    assert.equal(finished.state, 'completed');

    // 2. Aborting before the turn starts cancels the start and starts no model turn.
    await resetConfig();
    const callsBeforeAbort = executeCalls;
    const earlyAbort = new AbortController();
    onElicit = async () => {
      earlyAbort.abort();
      await delay(50);
      return { action: 'accept', content: { approve: true } };
    };
    const abortedRes = await client
      .callTool(
        {
          name: 'review',
          arguments: { mode: 'async', timeout_ms: 30_000, task: 'Early abort check' },
        },
        undefined,
        { signal: earlyAbort.signal },
      )
      .catch(err => err);
    assert.equal(executeCalls, callsBeforeAbort, 'no model turn may start when cancelled before launch');
    assert.ok(abortedRes instanceof Error || abortedRes?.isError === true);

    // 3. Exhausting the budget during host consent fails with TIMEOUT before any model turn starts.
    await resetConfig();
    const callsBeforeTimeout = executeCalls;
    onElicit = async () => {
      now += 35_000;
      return { action: 'accept', content: { approve: true } };
    };
    const timedOutRes = await client.callTool({
      name: 'review',
      arguments: { mode: 'async', timeout_ms: 30_000, task: 'Pre-launch timeout check' },
    });
    assert.equal(timedOutRes.isError, true);
    assert.equal(readResult(timedOutRes).error?.code, 'TIMEOUT');
    assert.equal(executeCalls, callsBeforeTimeout, 'no model turn may start when pre-launch budget expires');

    // 4. Direct handleReview call with a pre-elapsed caller budget deducts setup time and detaches requestSignal on turn start.
    await saveConfig({ hostExecution: 'accepted' });
    fs.writeFileSync(path.join(repo, 'a.ts'), 'export const a = 3;\n');
    const { createExecutionBudget } = require('../../../src/execution/runtime/budget.ts');
    const directAbort = new AbortController();
    const directBudget = createExecutionBudget({ totalBudgetMs: 20_000, parentSignal: directAbort.signal, clock });
    now += 4_000;
    holdExecute = {};
    try {
      const directStarted = await handleReview(
        'review',
        { mode: 'async', timeout_ms: 20_000, task: 'Direct pre-launch budget deduction' },
        repo,
        directAbort.signal,
        null,
        { budget: directBudget, clock },
      );
      assert.equal(directStarted.structuredContent.timeoutMs, 16_000);
      assert.ok(recordedTimeouts.at(-1) > 0 && recordedTimeouts.at(-1) <= 16_000);
      directAbort.abort();
      await delay(50);
      assert.equal(readTask(directStarted.structuredContent.taskHandle).state, 'running');
      holdExecute.resolve();
      holdExecute = null;
      const directDone = await waitTask(directStarted.structuredContent.taskHandle);
      assert.equal(directDone.state, 'completed');
    } finally {
      directBudget.dispose();
    }
  } finally {
    holdExecute?.resolve?.();
    await stopActiveDelegations();
    await client.close().catch(() => {});
    await server.close().catch(() => {});
    adapterRegistry.agy = original;
    if (previousHostConsentEnv === undefined) delete process.env.COAGENT8_HOST_EXECUTION;
    else process.env.COAGENT8_HOST_EXECUTION = previousHostConsentEnv;
  }
});

test('#284: refusal before the turn, failed turn, timeout, cancellation and rate limit report NOT_RUN in sync, async, task and wait', async () => {
  const { createServer } = require('../../../src/mcp/server.ts');
  const { handleSession } = require('../../../src/mcp/tools/session.tool.ts');
  const { stopActiveDelegations } = require('../../../src/execution/delegation.ts');
  const { readTask } = require('../../../src/sessions/tasks.ts');
  const { runWaitCli } = require('../../../src/sessions/wait-cli.ts');
  const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
  const { InMemoryTransport } = require('@modelcontextprotocol/sdk/inMemory.js');
  const { ListRootsRequestSchema } = require('@modelcontextprotocol/sdk/types.js');
  const { pathToFileURL } = require('node:url');
  const { setTimeout: delay } = require('node:timers/promises');

  const repo = path.join(tempDir, 'repo-review-not-run-cases');
  fs.mkdirSync(repo);
  const git = (...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8', windowsHide: true }).trim();
  git('init', '-q');
  git('config', 'user.name', 'Fixture');
  git('config', 'user.email', 'fixture@example.invalid');
  fs.writeFileSync(path.join(repo, 'a.ts'), 'export const a = 1;\n');
  git('add', '.');
  git('commit', '-qm', 'base');
  fs.writeFileSync(path.join(repo, 'a.ts'), 'export const a = 2;\n');
  git('add', 'a.ts');
  git('commit', '-qm', 'head');
  // Uncommitted drift causes POLICY_DENIED before any turn when reviewing HEAD~1.

  let turnOutcome = null;
  const original = adapterRegistry.agy;
  adapterRegistry.agy = {
    id: 'agy',
    name: 'fixture',
    probe: async () => ({ id: 'agy', installed: true, executionSupported: true, config: { defaultModel: 'fixture-model' } }),
    execute: async () => turnOutcome,
  };

  const server = createServer();
  const client = new Client({ name: 'claude-code', version: '1' }, { capabilities: { roots: {} } });
  client.setRequestHandler(ListRootsRequestSchema, async () => ({ roots: [{ uri: pathToFileURL(repo).href }] }));
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

  const waitTask = async taskHandle => {
    const deadline = Date.now() + 15_000;
    for (;;) {
      const task = readTask(taskHandle);
      if (task && task.state !== 'running') return task;
      assert.ok(Date.now() < deadline, 'async review finished in time');
      await delay(25);
    }
  };

  const previousHostConsentEnv = process.env.COAGENT8_HOST_EXECUTION;
  process.env.COAGENT8_HOST_EXECUTION = 'accepted';

  try {
    await saveConfig({
      hostExecution: 'accepted',
      defaultBackend: 'agy',
      routing: { strategy: 'fixed', allowedBackends: ['agy'] },
      governance: { models: { allow: ['fixture-model'] } },
    });
    await server.connect(serverTransport);
    await client.connect(clientTransport);

    // 1. POLICY_DENIED refusal before any turn (via MCP tools/call, sync and async) reports Verdict: NOT_RUN (policy denied).
    for (const mode of ['sync', 'async']) {
      const refused = await client.callTool({
        name: 'review',
        arguments: { target: 'HEAD~1', checks: ['node -e 0'], mode, workspace_path: repo },
      });
      assert.equal(refused.isError, true, mode);
      const parsed = readResult(refused);
      assert.equal(parsed.error?.code, 'POLICY_DENIED', mode);
      assert.equal(parsed.verdict, 'NOT_RUN', mode);
      assert.equal(parsed.reason, 'policy denied', mode);
    }

    // 2. Failed, timed-out, cancelled and rate-limited turns report NOT_RUN in sync and async (task record, session task, wait).
    const cases = [
      [
        'failed',
        {
          status: 'failed',
          isError: true,
          output: '',
          truncated: false,
          continuationAvailable: false,
          error: { code: 'PROCESS_ERROR', message: 'boom', retryable: false },
        },
        'failed',
        'process error',
      ],
      [
        'timed_out',
        {
          status: 'timed_out',
          isError: true,
          output: '',
          truncated: false,
          continuationAvailable: false,
          error: { code: 'TIMEOUT', message: 'deadline', retryable: false },
        },
        'timed_out',
        'timed out',
      ],
      [
        'cancelled',
        {
          status: 'cancelled',
          isError: true,
          output: '',
          truncated: false,
          continuationAvailable: false,
          error: { code: 'ABORTED', message: 'stopped', retryable: false },
        },
        'cancelled',
        'cancelled',
      ],
      [
        'rate_limited',
        {
          status: 'failed',
          isError: true,
          output: '',
          truncated: false,
          continuationAvailable: false,
          error: { code: 'RATE_LIMITED', message: 'quota exhausted', retryable: true },
        },
        'rate_limited',
        'rate limited',
      ],
    ];

    for (const [idx, [label, res, expectedState, expectedReason]] of cases.entries()) {
      turnOutcome = res;
      const sync = readResult(await handleReview('review', { mode: 'sync', target: 'HEAD', task: `sync-${label}-${idx}` }, repo));
      assert.equal(sync.verdict, 'NOT_RUN', `sync ${label}`);
      assert.equal(sync.reason, expectedReason, `sync ${label}`);

      const started = await handleReview('review', { mode: 'async', target: 'HEAD', task: `async-${label}-${idx}` }, repo);
      const taskHandle = started.structuredContent.taskHandle;
      const finished = await waitTask(taskHandle);
      assert.equal(finished.state, expectedState, `async ${label}`);
      assert.equal(finished.review?.verdict, 'NOT_RUN', `async task review ${label}`);
      assert.equal(finished.review?.reason, expectedReason, `async task reason ${label}`);
      assert.match(finished.result.text, new RegExp(`Verdict: NOT_RUN \\(${expectedReason}\\)`), `async result ${label}`);

      const taskRead = await handleSession({ action: 'task', task_handle: taskHandle }, repo);
      assert.equal(taskRead.structuredContent.review?.verdict, 'NOT_RUN', `session task ${label}`);
      assert.match(taskRead.content[0].text, new RegExp(`Verdict: NOT_RUN \\(${expectedReason}\\)`), `session text ${label}`);

      const chunks = [];
      const exitCode = await runWaitCli([taskHandle], { write: c => chunks.push(String(c)) }, { write: () => {} });
      assert.equal(exitCode, 1, `wait exit ${label}`);
      assert.match(chunks.join(''), new RegExp(`Verdict: NOT_RUN \\(${expectedReason}\\)`), `wait output ${label}`);
    }
  } finally {
    await stopActiveDelegations();
    await client.close().catch(() => {});
    await server.close().catch(() => {});
    adapterRegistry.agy = original;
    if (previousHostConsentEnv === undefined) delete process.env.COAGENT8_HOST_EXECUTION;
    else process.env.COAGENT8_HOST_EXECUTION = previousHostConsentEnv;
  }
});

test('reviewer_checks parameter and review.reviewerChecks config control reviewer check instructions and gate (#296)', async () => {
  const repo = path.join(tempDir, 'repo-reviewer-checks');
  fs.mkdirSync(repo);
  const git = (...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8', windowsHide: true }).trim();
  git('init', '-q');
  git('config', 'user.name', 'Fixture');
  git('config', 'user.email', 'fixture@example.invalid');
  fs.writeFileSync(path.join(repo, 'a.ts'), 'export const a = 1;\n');
  git('add', '.');
  git('commit', '-qm', 'base');
  fs.writeFileSync(path.join(repo, 'a.ts'), 'export const a = 2;\n');

  const original = adapterRegistry.agy;
  let lastPrompt = '';
  let checksReply = 'not run by the reviewer';
  adapterRegistry.agy = {
    id: 'agy',
    name: 'fixture',
    probe: async () => ({ installed: true, executionSupported: true, config: { defaultModel: 'fixture-model' } }),
    execute: async received => {
      lastPrompt = received;
      return {
        status: 'completed',
        isError: false,
        truncated: false,
        continuationAvailable: true,
        nativeSessionId: '11111111-2222-3333-4444-555555555599',
        model: 'fixture-model',
        output: ['REVIEW: 1', 'COVERAGE: COMPLETE', 'VERDICT: READY', 'Reviewed: a.ts', `CHECKS: ${checksReply}`].join('\n'),
      };
    },
  };

  try {
    // 1. Default (config unset, param unset) -> 'none'
    await saveConfig({
      defaultBackend: 'agy',
      routing: { strategy: 'fixed', allowedBackends: ['agy'] },
      allowedChecks: ['node -e "process.exit(0)"'],
      review: undefined,
    });
    checksReply = 'not run by the reviewer';
    const defaultResult = readResult(await handleReview('review', { mode: 'sync', task: 'case-default' }, repo));
    assert.equal(defaultResult.verdict, 'READY');
    assert.equal(defaultResult.reason, 'typecheck and tests not run');
    assert.match(lastPrompt, /Read the change with Git, files and searches only/);
    assert.match(lastPrompt, /Do not run typecheck, tests, builds or other project commands/);
    assert.match(lastPrompt, /rely on the server checks when given/);
    assert.ok(!lastPrompt.includes('run commands (git, tests, builds)'), 'none prompt omits HOST_TOOL_GUIDANCE tests/builds wording');
    assert.match(lastPrompt, /You can read files, run git and search commands, and use the network to check what you need\./);
    assert.match(lastPrompt, /Leave the workspace as you found it/);
    assert.ok(lastPrompt.endsWith('CHECKS: not run by the reviewer'));

    // 2. Explicit reviewer_checks: 'run' overrides default 'none'
    checksReply = 'typecheck=PASS; tests=PASS';
    const runResult = readResult(await handleReview('review', { mode: 'sync', reviewer_checks: 'run', task: 'case-explicit-run' }, repo));
    assert.equal(runResult.verdict, 'READY');
    assert.doesNotMatch(lastPrompt, /Do not run typecheck, tests, builds or other project commands/);
    assert.ok(lastPrompt.includes('run commands (git, tests, builds)'), 'run prompt keeps HOST_TOOL_GUIDANCE');
    assert.ok(lastPrompt.endsWith('CHECKS: typecheck=<PASS|FAIL|NOT_RUN>; tests=<PASS|FAIL|NOT_RUN>'));

    // 3. Configured review.reviewerChecks: 'run' applies when param is omitted
    await saveConfig({
      defaultBackend: 'agy',
      routing: { strategy: 'fixed', allowedBackends: ['agy'] },
      allowedChecks: ['node -e "process.exit(0)"'],
      review: { reviewerChecks: 'run' },
    });
    const configRunResult = readResult(await handleReview('review', { mode: 'sync', task: 'case-config-run' }, repo));
    assert.equal(configRunResult.verdict, 'READY');
    assert.doesNotMatch(lastPrompt, /Do not run typecheck, tests, builds or other project commands/);
    assert.ok(lastPrompt.includes('run commands (git, tests, builds)'), 'configured run prompt keeps HOST_TOOL_GUIDANCE');
    assert.ok(lastPrompt.endsWith('CHECKS: typecheck=<PASS|FAIL|NOT_RUN>; tests=<PASS|FAIL|NOT_RUN>'));

    // 4. Explicit reviewer_checks: 'none' overrides configured review.reviewerChecks: 'run'
    checksReply = 'not run by the reviewer';
    const overrideNoneResult = readResult(
      await handleReview('review', { mode: 'sync', reviewer_checks: 'none', task: 'case-override-none' }, repo),
    );
    assert.equal(overrideNoneResult.verdict, 'READY');
    assert.equal(overrideNoneResult.reason, 'typecheck and tests not run');
    assert.match(lastPrompt, /Read the change with Git, files and searches only/);
    assert.match(lastPrompt, /Do not run typecheck, tests, builds or other project commands/);
    assert.ok(!lastPrompt.includes('run commands (git, tests, builds)'));
    assert.ok(lastPrompt.endsWith('CHECKS: not run by the reviewer'));

    // 5. reviewer_checks: 'none' with server checks still requests CHECKS: not run by the reviewer
    const withServerChecks = readResult(
      await handleReview(
        'review',
        { mode: 'sync', reviewer_checks: 'none', checks: ['node -e "process.exit(0)"'], task: 'case-none-with-server-checks' },
        repo,
      ),
    );
    assert.equal(withServerChecks.verdict, 'READY');
    assert.match(lastPrompt, /Read the change with Git, files and searches only/);
    assert.match(
      lastPrompt,
      /Do not run typecheck, tests, builds or other project commands; rely on the server checks when given, and report `CHECKS: not run by the reviewer`\./,
    );
    assert.doesNotMatch(lastPrompt, /map them to PASS or FAIL in the CHECKS line/);
    assert.ok(!lastPrompt.includes('run commands (git, tests, builds)'));
    assert.match(
      lastPrompt,
      /The server ran these checks on exactly this change; they are the CHECKS evidence, and the server applies their outcomes\./,
    );
    assert.ok(lastPrompt.endsWith('CHECKS: not run by the reviewer'));

    // 6. Invalid reviewer_checks value is rejected with INPUT_LIMIT
    await assert.rejects(
      handleReview('review', { mode: 'sync', reviewer_checks: 'always', task: 'case-invalid' }, repo),
      err => err instanceof ToolError && err.code === 'INPUT_LIMIT' && /reviewer_checks must be none or run/.test(err.message),
    );
  } finally {
    await saveConfig({ defaultBackend: 'agy', routing: { strategy: 'fixed', allowedBackends: ['agy'] }, review: undefined });
    adapterRegistry.agy = original;
  }
});

test('review warns without blocking when instructions reference files absent from the snapshot (#333)', async () => {
  const repo = path.join(tempDir, 'repo-instruction-paths');
  fs.mkdirSync(repo);
  const git = (...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8', windowsHide: true }).trim();
  git('init', '-q');
  git('config', 'user.name', 'Fixture');
  git('config', 'user.email', 'fixture@example.invalid');
  fs.writeFileSync(path.join(repo, '.gitignore'), '.task/\n');
  fs.writeFileSync(path.join(repo, 'a.ts'), 'export const a = 1;\n');
  git('add', '.');
  git('commit', '-qm', 'base');
  fs.writeFileSync(path.join(repo, 'a.ts'), 'export const a = 2;\n');
  git('commit', '-qam', 'update');

  // Create a Git-ignored note file and an untracked file in the workspace.
  fs.mkdirSync(path.join(repo, '.task'), { recursive: true });
  fs.writeFileSync(path.join(repo, '.task', 'review-instructions.md'), 'Acceptance criteria\n');
  fs.writeFileSync(path.join(repo, 'untracked-spec.md'), 'Spec text\n');
  // Uncommitted change so uncommitted scope also has changes.
  fs.writeFileSync(path.join(repo, 'a.ts'), 'export const a = 3;\n');

  const original = adapterRegistry.agy;
  let runs = 0;
  adapterRegistry.agy = {
    id: 'agy',
    name: 'fixture',
    probe: async () => ({ installed: true, executionSupported: true, config: { defaultModel: 'fixture-model' } }),
    execute: async () => {
      runs++;
      return {
        status: 'completed',
        isError: false,
        truncated: false,
        continuationAvailable: true,
        nativeSessionId: '11111111-2222-3333-4444-555555555588',
        model: 'fixture-model',
        output: ['REVIEW: 1', 'COVERAGE: COMPLETE', 'VERDICT: READY', 'Reviewed: a.ts', 'CHECKS: not run by the reviewer'].join('\n'),
      };
    },
  };

  try {
    await saveConfig({
      defaultBackend: 'agy',
      routing: { strategy: 'fixed', allowedBackends: ['agy'] },
      governance: { models: { allow: ['fixture-model'] } },
    });

    // 1. Uncommitted scope referencing an ignored note file warns while the review still runs and finishes READY.
    const ignoredRes = readResult(
      await handleReview('review', { mode: 'sync', task: 'Read `.task/review-instructions.md:12` before judging.' }, repo),
    );
    assert.equal(runs, 1, 'review still runs when instructions reference a missing file');
    assert.equal(ignoredRes.verdict, 'READY');
    assert.ok(
      ignoredRes.warnings.some(
        w => w.includes('.task/review-instructions.md') && /if the reviewer needs its content, pass the text inline/i.test(w),
      ),
      `expected instruction-path warning in: ${JSON.stringify(ignoredRes.warnings)}`,
    );

    // 2. Commit scope referencing an untracked file warns while still running.
    const commitRes = readResult(
      await handleReview('review', { mode: 'sync', target: 'HEAD', task: 'Check untracked-spec.md and a.ts.' }, repo),
    );
    assert.equal(runs, 2);
    assert.equal(commitRes.verdict, 'READY');
    assert.ok(
      commitRes.warnings.some(
        w => w.includes('untracked-spec.md') && !w.includes('a.ts') && /if the reviewer needs its content, pass the text inline/i.test(w),
      ),
      `expected untracked-file warning under commit scope: ${JSON.stringify(commitRes.warnings)}`,
    );

    // 3. Instructions referencing only tracked files or .env files produce no instruction-path warning.
    fs.writeFileSync(path.join(repo, '.env.local'), 'TOKEN=dummy\n');
    const cleanRes = readResult(await handleReview('review', { mode: 'sync', task: 'Check error handling in a.ts and .env.local.' }, repo));
    assert.equal(runs, 3);
    assert.equal(cleanRes.verdict, 'READY');
    assert.ok(
      !cleanRes.warnings.some(w => /pass the text inline/i.test(w)),
      `unexpected instruction-path warning: ${JSON.stringify(cleanRes.warnings)}`,
    );
  } finally {
    adapterRegistry.agy = original;
  }
});

test('a review of one small file starts Git a bounded number of times (#492)', async t => {
  const repo = path.join(tempDir, 'repo-git-starts');
  fs.mkdirSync(repo);
  const git = (...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8', windowsHide: true }).trim();
  git('init', '-q');
  git('config', 'user.name', 'Fixture');
  git('config', 'user.email', 'fixture@example.invalid');
  fs.writeFileSync(path.join(repo, 'a.ts'), 'export const a = 1;\n');
  git('add', '.');
  git('commit', '-qm', 'base');
  fs.writeFileSync(path.join(repo, 'a.ts'), 'export const a = 2;\n');
  git('commit', '-qam', 'change');
  fs.writeFileSync(path.join(repo, 'a.ts'), 'export const a = 3;\n');
  git('add', '.');

  const original = adapterRegistry.agy;
  adapterRegistry.agy = {
    id: 'agy',
    name: 'fixture',
    probe: async () => ({ installed: true, executionSupported: true, config: { defaultModel: 'gemini-test' } }),
    execute: async () => ({
      status: 'completed',
      isError: false,
      output: 'REVIEW: 1\nCOVERAGE: COMPLETE\nVERDICT: READY\nReviewed: a.ts\nCHECKS: typecheck=PASS; tests=PASS\nEND_REVIEW',
      nativeSessionId: '11111111-2222-3333-4444-555555555555',
      model: 'gemini-test',
      truncated: false,
      continuationAvailable: true,
    }),
  };
  let starts = 0;
  const spawn = childProcess.spawn;
  const spawnMock = t.mock.method(childProcess, 'spawn', (command, args, options) => {
    // A wrapper that ends the process with its server can start it, so the program may be an argument.
    if ([command, ...args].some(part => /^git(\.exe)?$/i.test(path.basename(part)))) starts++;
    return spawn(command, args, options);
  });
  try {
    await saveConfig({
      defaultBackend: 'agy',
      routing: { strategy: 'fixed', allowedBackends: ['agy'] },
      governance: { models: { allow: ['gemini-test'] } },
    });
    // Before #492: 75, 90 and 41. A new start costs every review 32 to 230 ms on Windows.
    for (const [target, most] of [
      ['uncommitted', 51],
      ['staged', 52],
      ['HEAD', 31],
    ]) {
      starts = 0;
      const result = readResult(await handleReview('review', { mode: 'sync', target }, repo));
      await whenStaleCleanupIdle();
      assert.equal(result.verdict, 'READY', result.text);
      assert.ok(starts > 0, 'the starts are counted');
      assert.ok(starts <= most, `${target}: ${starts} starts of Git, at most ${most} expected`);
    }
  } finally {
    spawnMock.mock.restore();
    adapterRegistry.agy = original;
  }
});
