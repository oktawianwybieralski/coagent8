'use strict';

/**
 * #282: the reviewer gets the change the way a person would ask for it in a chat. The prompt holds
 * no diff text and no diff file: it names the Git command that shows the change where the reviewer
 * runs, and the changed files. These tests run that command in the reviewer's directory for every
 * scope and check that it shows exactly the change, in one turn however large it is.
 */

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent8-command-'));
process.env.coagent8_DIR = path.join(tempDir, 'data');

const { executeReview, reviewCommands } = require('../../src/mcp/tools/review.tool.ts');
const { assertReviewWorkspace, collectGitScope, countChangedLines, countStagedDrift } = require('../../src/workspace/git.ts');
const { adapterRegistry } = require('../../src/backends/registry.ts');
const { saveConfig } = require('../../src/config.ts');

test.after(() => fs.rmSync(tempDir, { recursive: true, force: true }));

function repo() {
  const dir = fs.mkdtempSync(path.join(tempDir, 'repo-'));
  const git = (...args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8', windowsHide: true }).trim();
  git('init', '-q');
  git('config', 'user.name', 'Fixture');
  git('config', 'user.email', 'fixture@example.invalid');
  git('config', 'core.autocrlf', 'false');
  fs.writeFileSync(path.join(dir, 'a.txt'), 'one\n');
  fs.writeFileSync(path.join(dir, 'b.txt'), 'one\n');
  git('add', '.');
  git('commit', '-qm', 'base');
  return { dir, git };
}

/** The commands of a prompt, run where the reviewer runs, joined: what the reviewer sees. */
function shownBy(prompt, cwd) {
  const commands = prompt
    .split('\n')
    .filter(line => line.startsWith('  git '))
    .map(line => line.trim());
  assert.ok(commands.length > 0, `the prompt names a command: ${prompt.slice(0, 600)}`);
  return commands
    .map(command => {
      const args = command
        .split(' ')
        .slice(1)
        .map(arg => arg.replace(/^'(.*)'$/, '$1'));
      return execFileSync('git', args, { cwd, encoding: 'utf8', windowsHide: true });
    })
    .join('\n');
}

function fixture() {
  const seen = [];
  const original = adapterRegistry.agy;
  adapterRegistry.agy = {
    id: 'agy',
    name: 'fixture',
    probe: async () => ({ installed: true, executionSupported: true, config: { defaultModel: 'fixture-model' } }),
    execute: async (prompt, options) => {
      seen.push({ prompt, cwd: options.cwd, shown: shownBy(prompt, options.cwd) });
      const text = [
        'REVIEW: 1',
        'COVERAGE: COMPLETE',
        'VERDICT: READY',
        'Reviewed: the change',
        'CHECKS: typecheck=NOT_RUN; tests=NOT_RUN',
      ].join('\n');
      options.onEvent({ type: 'assistant_message', messageId: 'm', text });
      return {
        status: 'completed',
        isError: false,
        output: text,
        nativeSessionId: `11111111-2222-3333-4444-55555555555${seen.length % 10}`,
        model: 'fixture-model',
        truncated: false,
        continuationAvailable: true,
      };
    },
  };
  return { seen, restore: () => (adapterRegistry.agy = original) };
}

async function reviewOnce(dir, scope) {
  const f = fixture();
  try {
    const outcome = await executeReview({ backend: 'agy', ...(scope ? { scope } : {}) }, dir);
    assert.equal(f.seen.length, 1, `${scope}: one turn`);
    return { outcome, ...f.seen[0] };
  } finally {
    f.restore();
  }
}

test('every scope names a command that shows exactly its change where the reviewer runs, and no diff text', async () => {
  await saveConfig({ defaultBackend: 'agy', routing: { strategy: 'fixed', allowedBackends: ['agy'] } });
  const { dir, git } = repo();
  const baseBranch = git('rev-parse', '--abbrev-ref', 'HEAD');
  const base = git('rev-parse', 'HEAD');
  git('checkout', '-qb', 'feature');
  fs.writeFileSync(path.join(dir, 'a.txt'), 'feature-change\n');
  git('commit', '-qam', 'feature change');
  const commit = git('rev-parse', 'HEAD');
  // The base branch moves on: a branch or three-dot review still shows only the feature's change.
  git('checkout', '-q', baseBranch);
  fs.writeFileSync(path.join(dir, 'b.txt'), 'base-moved-on\n');
  git('commit', '-qam', 'base moves on');
  git('checkout', '-q', 'feature');

  for (const scope of [commit, baseBranch, `${base}..${commit}`, `${baseBranch}...${commit}`]) {
    const { outcome, prompt, cwd, shown } = await reviewOnce(dir, scope);
    assert.ok(!prompt.includes('+feature-change'), `${scope}: no diff text in the prompt`);
    assert.ok(!/DIFF:|END OF DIFF/.test(prompt), `${scope}: no diff file`);
    assert.match(prompt, /^Changed files \(1\):\n- a\.txt$/m, scope);
    assert.ok(shown.includes('+feature-change'), `${scope}: ${shown}`);
    assert.ok(!shown.includes('base-moved-on'), `${scope}: only the change`);
    assert.ok(!cwd.startsWith(dir), `${scope}: the reviewer runs in the snapshot`);
    assert.equal(outcome.review.verdict, 'READY', scope);
  }

  // Staged changes, with the work tree matching the index.
  fs.writeFileSync(path.join(dir, 'a.txt'), 'staged-change\n');
  git('add', 'a.txt');
  const staged = await reviewOnce(dir, 'staged');
  assert.ok(staged.shown.includes('+staged-change'), staged.shown);
  assert.ok(!staged.prompt.includes('+staged-change'));
  git('commit', '-qm', 'staged');

  // Uncommitted changes: modified and untracked files, in the snapshot's HEAD commit.
  fs.writeFileSync(path.join(dir, 'b.txt'), 'uncommitted-change\n');
  fs.writeFileSync(path.join(dir, 'new.txt'), 'untracked-file\n');
  const uncommitted = await reviewOnce(dir);
  assert.ok(uncommitted.shown.includes('+uncommitted-change'), uncommitted.shown);
  assert.ok(uncommitted.shown.includes('+untracked-file'), 'untracked files are part of the shown change');
  assert.match(uncommitted.prompt, /^Changed files \(2\):\n- b\.txt\n- new\.txt$/m);

  // Generated files are in the command's output like every changed file, and named as generated.
  fs.writeFileSync(path.join(dir, 'package-lock.json'), '{}\n');
  const generated = await reviewOnce(dir);
  assert.match(generated.prompt, /^These changed files are generated .*: package-lock\.json\.$/m);
  assert.ok(generated.shown.includes('package-lock.json'), 'the reviewer sees the whole change');
  // Editing the generated file changes the review: no earlier verdict is reused for it.
  fs.writeFileSync(path.join(dir, 'package-lock.json'), '{"edited": true}\n');
  await reviewOnce(dir);
});

test('a merge commit shows what it brought onto its first parent, and a root commit shows all its files', async () => {
  await saveConfig({ defaultBackend: 'agy', routing: { strategy: 'fixed', allowedBackends: ['agy'] } });
  const { dir, git } = repo();
  const main = git('rev-parse', '--abbrev-ref', 'HEAD');
  const root = git('rev-parse', 'HEAD');
  git('checkout', '-qb', 'side');
  fs.writeFileSync(path.join(dir, 'b.txt'), 'side-change\n');
  git('commit', '-qam', 'side');
  git('checkout', '-q', main);
  fs.writeFileSync(path.join(dir, 'a.txt'), 'main-change\n');
  git('commit', '-qam', 'main');
  git('merge', '-q', '--no-edit', 'side');
  const merge = git('rev-parse', 'HEAD');
  // Git's combined diff of a clean merge is empty; the first-parent comparison is not.
  assert.equal(git('show', '--format=', merge), '');
  const merged = await reviewOnce(dir, merge);
  assert.ok(merged.shown.includes('+side-change'), merged.shown);
  assert.ok(!merged.shown.includes('main-change'), 'only what the merge brought onto its first parent');

  const first = await reviewOnce(dir, root);
  assert.match(first.prompt, /^ {2}git --no-replace-objects show --no-ext-diff --no-textconv --format= HEAD -- \./m);
  assert.ok(first.shown.includes('+one'), first.shown);
});

test('a change far above 200,000 diff characters is one turn with complete input (#282)', async () => {
  await saveConfig({ defaultBackend: 'agy', routing: { strategy: 'fixed', allowedBackends: ['agy'] } });
  const { dir, git } = repo();
  const line = 'x'.repeat(100) + '\n';
  for (let i = 0; i < 8; i++) fs.writeFileSync(path.join(dir, `big-${i}.txt`), line.repeat(1000));
  git('add', '.');
  git('commit', '-qm', 'big');
  const info = await collectGitScope('HEAD', dir);
  assert.equal(info.inputComplete, true);
  assert.equal(info.diff, '', 'a committed scope collects no diff text');
  const { outcome, prompt, shown } = await reviewOnce(dir, 'HEAD');
  assert.ok(shown.length > 800_000, `the command shows the whole change: ${shown.length}`);
  assert.ok(prompt.length < 10_000, 'the prompt stays small');
  assert.equal(outcome.review.verdict, 'READY');
});

test('without a snapshot, working changes name the workspace commands, which show the change', async () => {
  await saveConfig({ defaultBackend: 'agy', routing: { strategy: 'fixed', allowedBackends: ['agy'] } });
  const { dir, git } = repo();
  // A checkout filter keeps the review in the workspace.
  git('config', 'filter.fixture.clean', 'cat');
  fs.writeFileSync(path.join(dir, '.gitattributes'), '*.md filter=fixture\n');
  git('add', '.');
  git('commit', '-qm', 'attributes');
  fs.writeFileSync(path.join(dir, 'a.txt'), 'workspace-change\n');
  fs.writeFileSync(path.join(dir, 'c.txt'), 'untracked\n');
  const { prompt, cwd, outcome } = await reviewOnce(dir);
  assert.equal(path.resolve(cwd), path.resolve(dir));
  assert.match(prompt, /^ {2}git --no-replace-objects diff --no-ext-diff --no-textconv HEAD -- \./m);
  assert.match(prompt, /^ {2}git ls-files --others --exclude-standard -- \./m);
  assert.ok(shownBy(prompt, cwd).includes('+workspace-change'));
  assert.ok((outcome.warnings ?? []).some(warning => /ran in the workspace/.test(warning)));
  assert.deepEqual(reviewCommands({ type: 'staged', base: 'abc' }, false), [
    'git --no-replace-objects diff --no-ext-diff --no-textconv --cached -- .',
  ]);
});

test('countChangedLines counts added and removed lines of committed and working changes', async () => {
  const { dir, git } = repo();
  fs.writeFileSync(path.join(dir, 'a.txt'), 'two\nthree\n');
  git('commit', '-qam', 'edit');
  // One line removed, two added.
  fs.writeFileSync(path.join(dir, 'package-lock.json'), '{}\n');
  assert.equal(await countChangedLines(await collectGitScope('HEAD', dir), dir), 3);
  fs.writeFileSync(path.join(dir, 'b.txt'), 'changed\n');
  fs.writeFileSync(path.join(dir, 'new.txt'), 'n1\nn2\n');
  // Two lines of b.txt, two of new.txt and the generated lockfile's one: the reviewer sees all of them.
  assert.equal(await countChangedLines(await collectGitScope('uncommitted', dir), dir), 5);
  // Every line of an untracked file counts, blank ones and ones that look like diff headers too.
  fs.writeFileSync(path.join(dir, 'blank.txt'), '\n\n--- a ---\n+++ b\n');
  assert.equal(await countChangedLines(await collectGitScope('uncommitted', dir), dir), 9);
  git('add', '-A');
  assert.equal(await countChangedLines(await collectGitScope('staged', dir), dir), 9);
  // A rename counts what the command shows: no added or removed lines.
  git('commit', '-qm', 'all');
  git('mv', 'new.txt', 'renamed.txt');
  git('commit', '-qm', 'rename');
  assert.equal(await countChangedLines(await collectGitScope('HEAD', dir), dir), 0);
});

test('executeReview refuses a historical range in a repo with a checkout filter while uncommitted keeps working', async () => {
  await saveConfig({ defaultBackend: 'agy', routing: { strategy: 'fixed', allowedBackends: ['agy'] } });
  const { dir, git } = repo();
  git('config', 'filter.fixture.clean', 'cat');
  fs.writeFileSync(path.join(dir, '.gitattributes'), '*.txt filter=fixture\n');
  fs.mkdirSync(path.join(dir, 'pkg'));
  fs.writeFileSync(path.join(dir, 'pkg', 'sub.txt'), 'same\n');
  git('add', '.');
  git('commit', '-qm', 'base');
  const base = git('rev-parse', 'HEAD');
  fs.writeFileSync(path.join(dir, 'a.txt'), 'two\n');
  git('commit', '-qam', 'two');
  const two = git('rev-parse', 'HEAD');
  fs.writeFileSync(path.join(dir, 'a.txt'), 'three\n');
  git('commit', '-qam', 'three');

  const f = fixture();
  try {
    await assert.rejects(
      executeReview({ backend: 'agy', scope: `${base}..${two}` }, path.join(dir, 'pkg')),
      err => err.code === 'POLICY_DENIED' && /checkout filter/.test(err.message),
    );
    assert.equal(f.seen.length, 0, 'no model turn started for refused historical range');
    fs.writeFileSync(path.join(dir, 'pkg', 'sub.txt'), 'edited\n');
    const uncommittedOutcome = await executeReview({ backend: 'agy', scope: 'uncommitted' }, path.join(dir, 'pkg'));
    assert.equal(uncommittedOutcome.review.verdict, 'READY');
    assert.equal(f.seen.length, 1);
  } finally {
    f.restore();
  }
});

test('a generated file in a subdirectory workspace binds its contents, untracked or tracked', async () => {
  const { collectReviewInput } = require('../../src/review/input.ts');
  const { dir, git } = repo();
  const sub = path.join(dir, 'app');
  fs.mkdirSync(sub);
  fs.writeFileSync(path.join(sub, 'package-lock.json'), '{"v": 1}\n');
  const identity = async () => (await collectReviewInput('uncommitted', sub, null)).context.expectedSnapshot;
  const untracked = await collectGitScope('uncommitted', sub);
  assert.deepEqual(untracked.generatedPaths, ['app/package-lock.json'], 'paths are relative to the repository root');
  const first = await identity();
  fs.writeFileSync(path.join(sub, 'package-lock.json'), '{"v": 2}\n');
  assert.notEqual(await identity(), first, 'editing an untracked generated file changes the identity');
  git('add', 'app/package-lock.json');
  const staged = await identity();
  fs.writeFileSync(path.join(sub, 'package-lock.json'), '{"v": 3}\n');
  assert.notEqual(await identity(), staged, 'editing a staged generated file changes the identity');
});

test('a committed gitlink, added or removed, makes the input incomplete: its contents are no part of the commits', async () => {
  const { dir, git } = repo();
  const target = git('rev-parse', 'HEAD');
  git('update-index', '--add', '--cacheinfo', `160000,${target},module`);
  git('commit', '-qm', 'add a gitlink');
  const added = await collectGitScope('HEAD', dir);
  assert.equal(added.inputComplete, false);
  assert.ok(added.omissions.includes('Submodule contents were omitted.'));
  git('rm', '-q', '--cached', 'module');
  git('commit', '-qm', 'remove the gitlink');
  const removed = await collectGitScope('HEAD', dir);
  assert.equal(removed.inputComplete, false, 'a removed gitlink is reported too');
});

test('an untracked file with a NUL byte after Git binary probe counts its lines, as Git shows them', async () => {
  const { dir } = repo();
  fs.writeFileSync(
    path.join(dir, 'late-nul.txt'),
    Buffer.concat([Buffer.from('line\n'.repeat(2000)), Buffer.from([0]), Buffer.from('\nend\n')]),
  );
  fs.writeFileSync(path.join(dir, 'early-nul.bin'), Buffer.from([0, 1, 2, 10]));
  assert.equal(await countChangedLines(await collectGitScope('uncommitted', dir), dir), 2002);
});

test('review.maxDiffLines counts in the snapshot, so live attributes cannot hide committed lines', async () => {
  const { dir, git } = repo();
  fs.writeFileSync(path.join(dir, 'big.txt'), 'line\n'.repeat(101));
  git('add', 'big.txt');
  git('commit', '-qm', 'big');
  // The work tree beside the commit calls .txt binary; the reviewed commit does not.
  fs.writeFileSync(path.join(dir, '.gitattributes'), '*.txt -diff\n');
  await saveConfig({ defaultBackend: 'agy', routing: { strategy: 'fixed', allowedBackends: ['agy'] }, review: { maxDiffLines: 50 } });
  const f = fixture();
  try {
    await assert.rejects(
      executeReview({ backend: 'agy', scope: 'HEAD' }, dir),
      err => err.code === 'INPUT_LIMIT' && /This change has 101 added and removed lines/.test(err.message),
    );
    assert.equal(f.seen.length, 0, 'no model turn');
  } finally {
    f.restore();
    await saveConfig({ defaultBackend: 'agy', routing: { strategy: 'fixed', allowedBackends: ['agy'] }, review: undefined });
  }
});

test('untracked bytes bind the identity exactly, even when they do not decode as UTF-8', async () => {
  const { collectReviewInput } = require('../../src/review/input.ts');
  const { dir } = repo();
  const identity = async () => (await collectReviewInput('uncommitted', dir, null)).context.expectedSnapshot;
  fs.writeFileSync(path.join(dir, 'odd.txt'), Buffer.from([0xff, 0x61, 0x0a]));
  const first = await identity();
  // Another invalid byte decodes to the same replacement character.
  fs.writeFileSync(path.join(dir, 'odd.txt'), Buffer.from([0xfe, 0x61, 0x0a]));
  assert.notEqual(await identity(), first);
});

test('a committed change is binary or text by the reviewed commit, not by attributes in the work tree', async () => {
  const { dir, git } = repo();
  fs.writeFileSync(path.join(dir, 'a.txt'), 'changed\n');
  git('commit', '-qam', 'text change');
  fs.writeFileSync(path.join(dir, '.gitattributes'), '*.txt -diff\n');
  const info = await collectGitScope('HEAD', dir);
  assert.deepEqual(info.binaryFiles, [], 'the commit shows a.txt as text');
});

test('the workspace fallback counts untracked lines by the effective diff attribute', async () => {
  const { dir, git } = repo();
  fs.writeFileSync(path.join(dir, '.gitattributes'), '*.dat diff\n*.raw -diff\n');
  git('add', '.gitattributes');
  git('commit', '-qm', 'attributes');
  // An early NUL: binary by Git's probe, text by the attribute.
  fs.writeFileSync(path.join(dir, 'forced.dat'), Buffer.concat([Buffer.from([0]), Buffer.from('\nline\nline\n')]));
  fs.writeFileSync(path.join(dir, 'never.raw'), 'one\ntwo\n');
  assert.equal(await countChangedLines(await collectGitScope('uncommitted', dir), dir), 3);
});

test('untracked files are text or binary by their diff attribute and named driver, in the prompt and the count', async () => {
  const { dir, git } = repo();
  git('config', 'diff.plain.binary', 'false');
  fs.writeFileSync(path.join(dir, '.gitattributes'), '*.dat diff\n*.drv diff=plain\n');
  git('add', '.gitattributes');
  git('commit', '-qm', 'attributes');
  const nulText = Buffer.concat([Buffer.from([0]), Buffer.from('\nline\nline\n')]);
  fs.writeFileSync(path.join(dir, 'forced.dat'), nulText);
  fs.writeFileSync(path.join(dir, 'driver.drv'), nulText);
  fs.writeFileSync(path.join(dir, 'plain.bin'), nulText);
  const info = await collectGitScope('uncommitted', dir);
  assert.deepEqual(
    info.binaryFiles.map(file => file.path),
    ['plain.bin'],
    'only the file without a text attribute is binary',
  );
  assert.equal(await countChangedLines(info, dir), 6);
});

test('the binary probe reads the file bytes, and a driver name may hold any printable character', async () => {
  const { dir, git } = repo();
  // 3,000 invalid UTF-8 bytes would grow when decoded; the NUL is within Git's first 8,000 bytes.
  fs.writeFileSync(path.join(dir, 'grows.bin'), Buffer.concat([Buffer.alloc(3000, 0xff), Buffer.from([0]), Buffer.from('\n')]));
  git('config', 'diff.foo/bar.binary', 'false');
  fs.writeFileSync(path.join(dir, '.gitattributes'), '*.drv diff=foo/bar\n');
  git('add', '.gitattributes');
  git('commit', '-qm', 'attributes');
  fs.writeFileSync(path.join(dir, 'slashed.drv'), Buffer.concat([Buffer.from([0]), Buffer.from('\nline\n')]));
  const info = await collectGitScope('uncommitted', dir);
  assert.deepEqual(
    info.binaryFiles.map(file => file.path),
    ['grows.bin'],
  );
  assert.equal(await countChangedLines(info, dir), 2);
});

/** A reviewer that answers PARTIAL until `completeAt`, in one native session; `same` repeats its Reviewed line. */
function partialReviewer({ completeAt, same = false }) {
  const seen = [];
  const original = adapterRegistry.agy;
  adapterRegistry.agy = {
    id: 'agy',
    name: 'fixture',
    probe: async () => ({ installed: true, executionSupported: true, config: { defaultModel: 'fixture-model' } }),
    execute: async (prompt, options) => {
      seen.push({ prompt, nativeSessionId: options.nativeSessionId ?? null });
      const turn = seen.length;
      const complete = turn >= completeAt;
      const text = [
        'REVIEW: 1',
        `COVERAGE: ${complete ? 'COMPLETE' : 'PARTIAL'}`,
        `VERDICT: ${complete ? 'READY' : 'BLOCKED'}`,
        `Reviewed: ${same ? 'some files' : `files of round ${turn}`}`,
        ...(complete ? [] : ['Blocked: Not every changed file was read.']),
        'CHECKS: typecheck=NOT_RUN; tests=NOT_RUN',
      ].join('\n');
      options.onEvent({ type: 'assistant_message', messageId: `m${turn}`, text });
      return {
        status: 'completed',
        isError: false,
        output: text,
        nativeSessionId: '11111111-2222-3333-4444-555555555555',
        model: 'fixture-model',
        truncated: false,
        continuationAvailable: true,
      };
    },
  };
  return { seen, restore: () => (adapterRegistry.agy = original) };
}

test('a review that ends PARTIAL continues in its session until COMPLETE, stops after review.maxContinuations, and can be turned off', async () => {
  const config = review => saveConfig({ defaultBackend: 'agy', routing: { strategy: 'fixed', allowedBackends: ['agy'] }, review });
  const { dir, git } = repo();
  fs.writeFileSync(path.join(dir, 'a.txt'), 'changed\n');
  git('commit', '-qam', 'change');

  await config(undefined);
  let f = partialReviewer({ completeAt: 3 });
  try {
    const outcome = await executeReview({ backend: 'agy', scope: 'HEAD' }, dir);
    assert.equal(f.seen.length, 3, 'two continuations');
    assert.match(f.seen[1].prompt, /Continue this review: your previous answer reported COVERAGE: PARTIAL/);
    assert.equal(f.seen[1].nativeSessionId, '11111111-2222-3333-4444-555555555555', 'the same session');
    assert.equal(outcome.review.verdict, 'READY');
    assert.ok(outcome.warnings.some(w => /continued 2 times in its session/.test(w)));
  } finally {
    f.restore();
  }

  fs.writeFileSync(path.join(dir, 'a.txt'), 'changed again\n');
  git('commit', '-qam', 'again');
  f = partialReviewer({ completeAt: 99, same: true });
  try {
    const outcome = await executeReview({ backend: 'agy', scope: 'HEAD' }, dir);
    assert.equal(f.seen.length, 4, 'at most three continuations by default');
    assert.equal(outcome.review.verdict, 'BLOCKED');
  } finally {
    f.restore();
  }

  fs.writeFileSync(path.join(dir, 'a.txt'), 'changed a third time\n');
  git('commit', '-qam', 'third');
  await config({ maxContinuations: 0 });
  f = partialReviewer({ completeAt: 2 });
  try {
    await executeReview({ backend: 'agy', scope: 'HEAD' }, dir);
    assert.equal(f.seen.length, 1, 'continuations off');
  } finally {
    f.restore();
    await config(undefined);
  }
});

test('an uncommitted review with staged changes tells the reviewer how to see what a commit would record', async () => {
  await saveConfig({ defaultBackend: 'agy', routing: { strategy: 'fixed', allowedBackends: ['agy'] } });
  const { dir, git } = repo();
  fs.writeFileSync(path.join(dir, 'a.txt'), 'staged\n');
  git('add', 'a.txt');
  fs.writeFileSync(path.join(dir, 'a.txt'), 'one\n');
  const { prompt } = await reviewOnce(dir);
  assert.ok(prompt.includes('Some changes are staged.'), prompt.slice(0, 800));
  assert.ok(
    prompt.includes(
      'run `git --no-replace-objects diff --no-ext-diff --no-textconv --cached -- .` in the workspace, whose path is this JSON string: ' +
        JSON.stringify(dir) +
        '.',
    ),
  );
  assert.ok(!prompt.includes('git -C'), 'the path is never part of a command');
});

test('a continuation that fails keeps the earlier turn findings, and a staged generated file counts as staged', async () => {
  await saveConfig({ defaultBackend: 'agy', routing: { strategy: 'fixed', allowedBackends: ['agy'] } });
  const { dir, git } = repo();
  fs.writeFileSync(path.join(dir, 'a.txt'), 'changed\n');
  git('commit', '-qam', 'change');
  const original = adapterRegistry.agy;
  let calls = 0;
  adapterRegistry.agy = {
    id: 'agy',
    name: 'fixture',
    probe: async () => ({ installed: true, executionSupported: true, config: { defaultModel: 'fixture-model' } }),
    execute: async (prompt, options) => {
      calls++;
      if (calls > 1) {
        return {
          status: 'failed',
          isError: true,
          output: '',
          model: 'fixture-model',
          truncated: false,
          continuationAvailable: true,
          error: { code: 'RATE_LIMITED', message: 'usage limit', retryable: true },
        };
      }
      const text = [
        'REVIEW: 1',
        'COVERAGE: PARTIAL',
        'VERDICT: BLOCKED',
        'Reviewed: part of a.txt',
        '[P2] a.txt:1',
        'Problem: The early finding.',
        'Evidence: a.txt:1 says so.',
        'Fix: Change it.',
        'CHECKS: typecheck=NOT_RUN; tests=NOT_RUN',
      ].join('\n');
      options.onEvent({ type: 'assistant_message', messageId: 'm1', text });
      return {
        status: 'completed',
        isError: false,
        output: text,
        nativeSessionId: '11111111-2222-3333-4444-555555555555',
        model: 'fixture-model',
        truncated: false,
        continuationAvailable: true,
      };
    },
  };
  try {
    const outcome = await executeReview({ backend: 'agy', scope: 'HEAD' }, dir);
    assert.equal(calls, 2);
    assert.equal(outcome.review.verdict, 'BLOCKED', 'earlier judged turn keeps BLOCKED when continuation fails');
    assert.match(outcome.result.output, /The early finding/);
    assert.ok(outcome.warnings.some(w => /A continuation of the review failed \(RATE_LIMITED/.test(w)));
  } finally {
    adapterRegistry.agy = original;
  }

  fs.writeFileSync(path.join(dir, 'package-lock.json'), '{"staged": true}\n');
  git('add', 'package-lock.json');
  fs.writeFileSync(path.join(dir, 'package-lock.json'), '{"staged": false}\n');
  const { prompt } = await reviewOnce(dir);
  assert.ok(prompt.includes('Some changes are staged.'), 'a staged generated file is named as staged');
});

test('a continuation that runs out of time ends the call as timed out, with the earlier findings as its partial answer', async () => {
  await saveConfig({ defaultBackend: 'agy', routing: { strategy: 'fixed', allowedBackends: ['agy'] } });
  const { dir, git } = repo();
  fs.writeFileSync(path.join(dir, 'a.txt'), 'late\n');
  git('commit', '-qam', 'late');
  const original = adapterRegistry.agy;
  let calls = 0;
  adapterRegistry.agy = {
    id: 'agy',
    name: 'fixture',
    probe: async () => ({ installed: true, executionSupported: true, config: { defaultModel: 'fixture-model' } }),
    execute: async (prompt, options) => {
      calls++;
      if (calls > 1) {
        return {
          status: 'timed_out',
          isError: true,
          output: '',
          model: 'fixture-model',
          truncated: false,
          continuationAvailable: false,
          error: { code: 'TIMEOUT', message: 'turn deadline', retryable: false },
        };
      }
      const text = [
        'REVIEW: 1',
        'COVERAGE: PARTIAL',
        'VERDICT: BLOCKED',
        'Reviewed: half of a.txt',
        '[P2] a.txt:1',
        'Problem: The finding before the timeout.',
        'Evidence: a.txt:1.',
        'Fix: Change it.',
        'CHECKS: typecheck=NOT_RUN; tests=NOT_RUN',
      ].join('\n');
      options.onEvent({ type: 'assistant_message', messageId: 'm1', text });
      return {
        status: 'completed',
        isError: false,
        output: text,
        nativeSessionId: '11111111-2222-3333-4444-555555555555',
        model: 'fixture-model',
        truncated: false,
        continuationAvailable: true,
      };
    },
  };
  try {
    const outcome = await executeReview({ backend: 'agy', scope: 'HEAD' }, dir);
    assert.equal(outcome.result.status, 'timed_out');
    assert.equal(outcome.isError, true);
    assert.equal(outcome.review.verdict, 'BLOCKED', 'earlier judged turn keeps BLOCKED when continuation times out');
    assert.match(outcome.result.output, /The finding before the timeout/);
  } finally {
    adapterRegistry.agy = original;
  }
});

test('a continuation without a usable envelope keeps the earlier findings', async () => {
  await saveConfig({ defaultBackend: 'agy', routing: { strategy: 'fixed', allowedBackends: ['agy'] } });
  const { dir, git } = repo();
  fs.writeFileSync(path.join(dir, 'a.txt'), 'unusable\n');
  git('commit', '-qam', 'unusable');
  const original = adapterRegistry.agy;
  let calls = 0;
  adapterRegistry.agy = {
    id: 'agy',
    name: 'fixture',
    probe: async () => ({ installed: true, executionSupported: true, config: { defaultModel: 'fixture-model' } }),
    execute: async (prompt, options) => {
      calls++;
      const text =
        calls > 1
          ? 'I looked at more files but ran out of room.'
          : [
              'REVIEW: 1',
              'COVERAGE: PARTIAL',
              'VERDICT: BLOCKED',
              'Reviewed: half of a.txt',
              '[P2] a.txt:1',
              'Problem: The finding to keep.',
              'Evidence: a.txt:1.',
              'Fix: Change it.',
              'CHECKS: typecheck=NOT_RUN; tests=NOT_RUN',
            ].join('\n');
      options.onEvent({ type: 'assistant_message', messageId: `m${calls}`, text });
      return {
        status: 'completed',
        isError: false,
        output: text,
        nativeSessionId: '11111111-2222-3333-4444-555555555555',
        model: 'fixture-model',
        truncated: false,
        continuationAvailable: true,
      };
    },
  };
  try {
    const outcome = await executeReview({ backend: 'agy', scope: 'HEAD' }, dir);
    assert.equal(calls, 2);
    assert.match(outcome.result.output, /The finding to keep/);
    assert.ok(outcome.warnings.some(w => /no usable review envelope/.test(w)));
  } finally {
    adapterRegistry.agy = original;
  }
});

test('a reviewer that changes its snapshot cannot get READY', async () => {
  await saveConfig({ defaultBackend: 'agy', routing: { strategy: 'fixed', allowedBackends: ['agy'] } });
  const { dir, git } = repo();
  fs.writeFileSync(path.join(dir, 'a.txt'), 'reviewed\n');
  git('commit', '-qam', 'reviewed');
  const original = adapterRegistry.agy;
  adapterRegistry.agy = {
    id: 'agy',
    name: 'fixture',
    probe: async () => ({ installed: true, executionSupported: true, config: { defaultModel: 'fixture-model' } }),
    execute: async (prompt, options) => {
      fs.writeFileSync(path.join(options.cwd, 'a.txt'), 'edited by the reviewer\n');
      const text = [
        'REVIEW: 1',
        'COVERAGE: COMPLETE',
        'VERDICT: READY',
        'Reviewed: a.txt',
        'CHECKS: typecheck=NOT_RUN; tests=NOT_RUN',
      ].join('\n');
      options.onEvent({ type: 'assistant_message', messageId: 'm', text });
      return {
        status: 'completed',
        isError: false,
        output: text,
        nativeSessionId: '11111111-2222-3333-4444-555555555555',
        model: 'fixture-model',
        truncated: false,
        continuationAvailable: true,
      };
    },
  };
  try {
    const outcome = await executeReview({ backend: 'agy', scope: 'HEAD' }, dir);
    assert.equal(outcome.review.verdict, 'BLOCKED');
    assert.match(outcome.review.reason, /changed files in the snapshot/);
  } finally {
    adapterRegistry.agy = original;
  }
});

test('a staged change whose final state matches is counted once against review.maxDiffLines', async () => {
  const { dir, git } = repo();
  fs.writeFileSync(path.join(dir, 'staged.txt'), 'line\n'.repeat(100));
  git('add', 'staged.txt');
  await saveConfig({ defaultBackend: 'agy', routing: { strategy: 'fixed', allowedBackends: ['agy'] }, review: { maxDiffLines: 100 } });
  try {
    const { outcome } = await reviewOnce(dir);
    assert.equal(outcome.review.verdict, 'READY', 'counted as 100, not 200');
  } finally {
    await saveConfig({ defaultBackend: 'agy', routing: { strategy: 'fixed', allowedBackends: ['agy'] }, review: undefined });
  }
});

test('a staged deletion recreated as an untracked file counts its deleted lines', async () => {
  const { dir, git } = repo();
  fs.writeFileSync(path.join(dir, 'gone.txt'), 'line\n'.repeat(30));
  git('add', 'gone.txt');
  git('commit', '-qm', 'gone');
  git('rm', '-q', '--cached', 'gone.txt');
  assert.equal(await countStagedDrift(dir), 30);
});

test('a committed review with server checks is invalidated when the checked work tree changes during the turn', async () => {
  const { dir, git } = repo();
  fs.writeFileSync(path.join(dir, 'a.txt'), 'checked\n');
  git('commit', '-qam', 'checked');
  await saveConfig({ defaultBackend: 'agy', routing: { strategy: 'fixed', allowedBackends: ['agy'] }, allowedChecks: ['node -e 0'] });
  const original = adapterRegistry.agy;
  adapterRegistry.agy = {
    id: 'agy',
    name: 'fixture',
    probe: async () => ({ installed: true, executionSupported: true, config: { defaultModel: 'fixture-model' } }),
    execute: async (prompt, options) => {
      fs.writeFileSync(path.join(dir, 'a.txt'), 'edited in the work tree during the turn\n');
      const text = ['REVIEW: 1', 'COVERAGE: COMPLETE', 'VERDICT: READY', 'Reviewed: a.txt', 'CHECKS: typecheck=NOT_RUN; tests=PASS'].join(
        '\n',
      );
      options.onEvent({ type: 'assistant_message', messageId: 'm', text });
      return {
        status: 'completed',
        isError: false,
        output: text,
        nativeSessionId: '11111111-2222-3333-4444-555555555555',
        model: 'fixture-model',
        truncated: false,
        continuationAvailable: true,
      };
    },
  };
  try {
    const outcome = await executeReview({ backend: 'agy', scope: 'HEAD', checks: ['node -e 0'] }, dir);
    assert.equal(outcome.review.verdict, 'BLOCKED');
    assert.match(outcome.review.reason, /work tree where the server checks ran changed/);
  } finally {
    adapterRegistry.agy = original;
    await saveConfig({ defaultBackend: 'agy', routing: { strategy: 'fixed', allowedBackends: ['agy'] }, allowedChecks: undefined });
  }
});

test('a change of generated files only is no prose and names a binary generated file', async () => {
  const { collectReviewInput } = require('../../src/review/input.ts');
  const { dir, git } = repo();
  fs.writeFileSync(path.join(dir, '.gitattributes'), 'package-lock.json -diff\n');
  git('add', '.gitattributes');
  git('commit', '-qm', 'attributes');
  fs.writeFileSync(path.join(dir, 'package-lock.json'), '{"v": 1}\n');
  git('add', 'package-lock.json');
  git('commit', '-qm', 'lockfile');
  const input = await collectReviewInput('HEAD', dir, null);
  assert.deepEqual(input.context.requiredChecks, ['typecheck', 'tests'], 'a lockfile alone is no prose');
  assert.deepEqual(
    input.info.binaryFiles.map(file => file.path),
    ['package-lock.json'],
  );
});

test('staged content replaced in the work tree counts what both commands show, once each', async () => {
  const { dir, git } = repo();
  fs.writeFileSync(path.join(dir, 'new.txt'), 'staged\n'.repeat(100));
  git('add', 'new.txt');
  fs.writeFileSync(path.join(dir, 'new.txt'), 'final\n'.repeat(100));
  assert.equal(await countStagedDrift(dir), 100, 'the staged command shows 100 added lines');
});

test('an untracked generated binary file is named binary', async () => {
  const { dir } = repo();
  fs.writeFileSync(path.join(dir, 'package-lock.json'), Buffer.from([0, 1, 2, 10]));
  const info = await collectGitScope('uncommitted', dir);
  assert.deepEqual(
    info.binaryFiles.map(file => file.path),
    ['package-lock.json'],
  );
});

test('the executable bit of an untracked file binds the identity', { skip: process.platform === 'win32' }, async () => {
  const { collectReviewInput } = require('../../src/review/input.ts');
  const { dir } = repo();
  fs.writeFileSync(path.join(dir, 'tool.sh'), 'echo hi\n');
  const before = (await collectReviewInput('uncommitted', dir, null)).context.expectedSnapshot;
  fs.chmodSync(path.join(dir, 'tool.sh'), 0o755);
  assert.notEqual((await collectReviewInput('uncommitted', dir, null)).context.expectedSnapshot, before);
});

test('a staged rename with an unstaged edit counts as the staged command shows it', async () => {
  const { dir, git } = repo();
  fs.writeFileSync(path.join(dir, 'old.txt'), 'line\n'.repeat(100));
  git('add', 'old.txt');
  git('commit', '-qm', 'old');
  git('mv', 'old.txt', 'new.txt');
  fs.appendFileSync(path.join(dir, 'new.txt'), 'one more\n');
  assert.equal(await countStagedDrift(dir), 0, 'a pure rename shows no changed lines');
});

test('a staged rename whose source is recreated untracked counts its staged lines', async () => {
  const { dir, git } = repo();
  fs.writeFileSync(path.join(dir, 'src.txt'), 'line\n'.repeat(50));
  git('add', 'src.txt');
  git('commit', '-qm', 'src');
  git('mv', 'src.txt', 'dst.txt');
  fs.appendFileSync(path.join(dir, 'dst.txt'), 'edited\n');
  git('add', 'dst.txt');
  fs.writeFileSync(path.join(dir, 'src.txt'), 'line\n'.repeat(50));
  assert.ok((await countStagedDrift(dir)) > 0, 'the staged rename with its edit is counted');
});

test('READY says binary files may not all be listed when the file listing was cut', () => {
  const { evaluateStateEnvelopeGate } = require('../../src/review/gate.ts');
  const envelope = [
    'REVIEW: 1',
    'SNAPSHOT: s',
    'COVERAGE: COMPLETE',
    'VERDICT: READY',
    'Reviewed: all',
    'CHECKS: typecheck=PASS; tests=PASS',
  ].join('\n');
  const result = evaluateStateEnvelopeGate(
    envelope,
    false,
    true,
    { expectedSnapshot: 's', inputComplete: true, binaryListCut: true },
    { completed: true },
  );
  assert.equal(result.verdict, 'READY');
  assert.match(result.reason, /binary files of this change may not all be listed/);
});

test('index flags set in the snapshot count as a change, and an ignored recreated file is no staged drift', async () => {
  const { snapshotChanged } = require('../../src/review/snapshot.ts');
  const { dir, git } = repo();
  const commit = git('rev-parse', 'HEAD');
  git('update-index', '--assume-unchanged', 'a.txt');
  assert.match(await snapshotChanged({ path: dir, cwd: dir, commit, attributeFreeDirs: [''] }), /index flags/);
  git('update-index', '--no-assume-unchanged', 'a.txt');
  assert.equal(await snapshotChanged({ path: dir, cwd: dir, commit, attributeFreeDirs: [''] }), undefined);

  fs.writeFileSync(path.join(dir, '.gitignore'), 'b.txt\n');
  git('add', '.gitignore');
  git('commit', '-qm', 'ignore');
  git('rm', '-q', '--cached', 'b.txt');
  assert.equal(await countStagedDrift(dir), 0, 'the ignored file is not in the final state, which shows the deletion');
});

test('an ignored file at a staged-deleted generated path does not bind the identity', async () => {
  const { collectReviewInput } = require('../../src/review/input.ts');
  const { dir, git } = repo();
  fs.writeFileSync(path.join(dir, 'package-lock.json'), '{"v": 1}\n');
  git('add', 'package-lock.json');
  git('commit', '-qm', 'lockfile');
  fs.writeFileSync(path.join(dir, '.gitignore'), 'package-lock.json\n');
  git('add', '.gitignore');
  git('rm', '-q', '--cached', 'package-lock.json');
  const identity = async () => (await collectReviewInput('uncommitted', dir, null)).context.expectedSnapshot;
  const before = await identity();
  fs.writeFileSync(path.join(dir, 'package-lock.json'), '{"v": 2}\n');
  assert.equal(await identity(), before);
});

test('whitespace at the end of a working diff binds the identity', async () => {
  const { collectReviewInput } = require('../../src/review/input.ts');
  const { dir } = repo();
  const identity = async () => (await collectReviewInput('uncommitted', dir, null)).context.expectedSnapshot;
  fs.writeFileSync(path.join(dir, 'a.txt'), 'value \n');
  const one = await identity();
  fs.writeFileSync(path.join(dir, 'a.txt'), 'value  \n');
  assert.notEqual(await identity(), one);
});

test('a snapshot is not made inside the workspace it copies', async () => {
  await saveConfig({ defaultBackend: 'agy', routing: { strategy: 'fixed', allowedBackends: ['agy'] } });
  const { dir, git } = repo();
  fs.writeFileSync(path.join(dir, 'a.txt'), 'inside\n');
  git('commit', '-qam', 'inside');
  const saved = { TEMP: process.env.TEMP, TMP: process.env.TMP, TMPDIR: process.env.TMPDIR };
  const inside = path.join(dir, 'tmp');
  fs.mkdirSync(inside);
  process.env.TEMP = process.env.TMP = process.env.TMPDIR = inside;
  const f = fixture();
  try {
    await assert.rejects(
      executeReview({ backend: 'agy', scope: 'HEAD' }, dir),
      err => err.code === 'POLICY_DENIED' && /inside the workspace/.test(err.message),
    );
    assert.equal(f.seen.length, 0, 'no model turn');
    assert.deepEqual(fs.readdirSync(inside), [], 'nothing, not even a lock, was made inside the workspace');
  } finally {
    f.restore();
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

test('whitespace at the end of a staged part binds the identity too', async () => {
  const { collectReviewInput } = require('../../src/review/input.ts');
  const { dir, git } = repo();
  const identity = async () => (await collectReviewInput('uncommitted', dir, null)).context.expectedSnapshot;
  fs.writeFileSync(path.join(dir, 'a.txt'), 'value \n');
  git('add', 'a.txt');
  fs.writeFileSync(path.join(dir, 'b.txt'), 'other\n');
  const one = await identity();
  fs.writeFileSync(path.join(dir, 'a.txt'), 'value  \n');
  git('add', 'a.txt');
  assert.notEqual(await identity(), one);
});

test('snapshotChanged allows new untracked files and blocks tracked changes or moved HEAD (#292)', async () => {
  const { snapshotChanged } = require('../../src/review/snapshot.ts');
  const { dir, git } = repo();
  const commit = git('rev-parse', 'HEAD');
  const snapshot = { path: dir, cwd: dir, commit, attributeFreeDirs: [''] };

  // Untracked output left by a test or build command does not block.
  fs.writeFileSync(path.join(dir, 'test-output.log'), 'passed\n');
  assert.equal(await snapshotChanged(snapshot), undefined);

  // Staged new file blocks.
  git('add', 'test-output.log');
  assert.match(await snapshotChanged(snapshot), /changed files in the snapshot/);
  git('reset', '-q', 'HEAD', '--', 'test-output.log');
  fs.rmSync(path.join(dir, 'test-output.log'));
  assert.equal(await snapshotChanged(snapshot), undefined);

  // Modified tracked file blocks.
  fs.writeFileSync(path.join(dir, 'a.txt'), 'edited\n');
  assert.match(await snapshotChanged(snapshot), /changed files in the snapshot/);
  git('checkout', '--', 'a.txt');

  // Deleted tracked file blocks.
  fs.rmSync(path.join(dir, 'a.txt'));
  assert.match(await snapshotChanged(snapshot), /changed files in the snapshot/);
  git('checkout', '--', 'a.txt');

  // Moved HEAD blocks.
  fs.writeFileSync(path.join(dir, 'a.txt'), 'committed\n');
  git('commit', '-qam', 'moved');
  assert.match(await snapshotChanged(snapshot), /moved the snapshot/);
});

test('working-tree reviews handle an index listing past 4 MiB and detect flags, gitlinks and unmerged entries past the bound (#375)', async () => {
  await saveConfig({ defaultBackend: 'agy', routing: { strategy: 'fixed', allowedBackends: ['agy'] } });
  const { dir, git } = repo();
  git('config', 'core.longpaths', 'true');
  fs.writeFileSync(path.join(dir, 'zz.txt'), 'one\n');
  git('add', 'zz.txt');
  git('commit', '-qm', 'add zz');
  const blob = git('hash-object', '-w', 'zz.txt');

  // Nested 180-byte segments keep each component under NAME_MAX (255) and full paths under
  // macOS PATH_MAX (1024) while pushing both ls-files -v and ls-files --stage past 4 MiB.
  const seg = 'a'.repeat(180);
  const prefix = `${seg}/${seg}/${seg}/`;
  const lines = [];
  for (let i = 0; i < 6200; i++) {
    lines.push(`100644 ${blob}\t${prefix}f${String(i).padStart(5, '0')}${'x'.repeat(140)}`);
  }
  execFileSync('git', ['update-index', '--index-info'], {
    cwd: dir,
    input: `${lines.join('\n')}\n`,
    windowsHide: true,
  });
  git('commit', '-qm', 'many');
  git('checkout', '-f', 'HEAD');

  const verboseListing = execFileSync('git', ['ls-files', '-v'], {
    cwd: dir,
    encoding: 'utf8',
    windowsHide: true,
    maxBuffer: 1 << 28,
  });
  const stageListing = execFileSync('git', ['ls-files', '--stage'], {
    cwd: dir,
    encoding: 'utf8',
    windowsHide: true,
    maxBuffer: 1 << 28,
  });
  const zzVerboseOffset = Buffer.byteLength(verboseListing.slice(0, verboseListing.lastIndexOf('zz.txt')));
  const zzStageOffset = Buffer.byteLength(stageListing.slice(0, stageListing.lastIndexOf('zz.txt')));
  assert.ok(zzVerboseOffset > 4 * 1024 * 1024, `expected zz.txt past 4 MiB in ls-files -v, got ${zzVerboseOffset}`);
  assert.ok(zzStageOffset > 4 * 1024 * 1024, `expected zz.txt past 4 MiB in ls-files --stage, got ${zzStageOffset}`);

  // 1. Uncommitted and staged input without flags is complete, and the uncommitted review ends READY.
  fs.writeFileSync(path.join(dir, 'zz.txt'), 'two\n');
  const uncommittedInfo = await collectGitScope('uncommitted', dir);
  assert.equal(uncommittedInfo.inputComplete, true, JSON.stringify(uncommittedInfo.omissions));
  assert.deepEqual(uncommittedInfo.omissions, []);
  const uncommittedReview = await reviewOnce(dir, 'uncommitted');
  assert.equal(uncommittedReview.outcome.review.verdict, 'READY', uncommittedReview.outcome.review.reason ?? '');

  git('add', 'zz.txt');
  const stagedInfo = await collectGitScope('staged', dir);
  assert.equal(stagedInfo.inputComplete, true, JSON.stringify(stagedInfo.omissions));
  assert.deepEqual(stagedInfo.omissions, []);

  // 2. Index flags past the 4 MiB mark make working-tree input incomplete and assertReviewWorkspace refuses them.
  git('reset', '-q', 'HEAD', '--', 'zz.txt');
  fs.writeFileSync(path.join(dir, 'zz.txt'), 'two\n');
  for (const flag of ['assume-unchanged', 'skip-worktree']) {
    git('update-index', `--${flag}`, 'zz.txt');
    const flaggedInfo = await collectGitScope('uncommitted', dir);
    assert.equal(flaggedInfo.inputComplete, false, flag);
    assert.ok(
      flaggedInfo.omissions.includes('Index flags hide working-file changes (assume-unchanged or skip-worktree).'),
      `${flag}: ${JSON.stringify(flaggedInfo.omissions)}`,
    );
    assert.ok(!flaggedInfo.omissions.includes('Git command output exceeded its byte budget.'), flag);
    await assert.rejects(
      assertReviewWorkspace(flaggedInfo, dir),
      err => err.code === 'POLICY_DENIED' && /Index flags hide working-file changes/.test(err.message),
      flag,
    );
    if (flag === 'assume-unchanged') {
      const f = fixture();
      try {
        await assert.rejects(
          executeReview({ backend: 'agy', scope: 'uncommitted' }, dir),
          err => err.code === 'POLICY_DENIED' && /Index flags hide working-file changes/.test(err.message),
        );
        assert.equal(f.seen.length, 0, 'no model turn started when index flag is past 4 MiB');
      } finally {
        f.restore();
      }
    }
    git('update-index', `--no-${flag}`, 'zz.txt');
  }

  // 3. A gitlink and an unmerged entry past the 4 MiB mark are both seen without a byte-budget omission.
  const headCommit = git('rev-parse', 'HEAD');
  git('update-index', '--add', '--cacheinfo', `160000,${headCommit},zz-sub`);
  const submoduleInfo = await collectGitScope('staged', dir);
  assert.equal(submoduleInfo.inputComplete, false);
  assert.ok(
    submoduleInfo.omissions.includes('Workspace contains submodules whose contents are not collected.'),
    JSON.stringify(submoduleInfo.omissions),
  );
  assert.ok(!submoduleInfo.omissions.includes('Git command output exceeded its byte budget.'));
  git('update-index', '--force-remove', 'zz-sub');

  execFileSync('git', ['update-index', '--index-info'], {
    cwd: dir,
    input: `100644 ${blob} 1\tzz-conflict\n100644 ${blob} 2\tzz-conflict\n100644 ${blob} 3\tzz-conflict\n`,
    windowsHide: true,
  });
  const unmergedInfo = await collectGitScope('uncommitted', dir);
  assert.equal(unmergedInfo.inputComplete, false);
  assert.ok(unmergedInfo.omissions.includes('Unmerged index entries prevent a complete snapshot.'), JSON.stringify(unmergedInfo.omissions));
  assert.ok(!unmergedInfo.omissions.includes('Git command output exceeded its byte budget.'));
  git('update-index', '--force-remove', 'zz-conflict');
});

test(
  'quoted filenames with newlines do not falsely trigger index flags, submodules or unmerged entries (#375)',
  { skip: process.platform === 'win32' },
  async () => {
    const { dir, git } = repo();
    const fakeStage = 'ok\n160000 0123456789abcdef0123456789abcdef01234567 2\tfake.txt';
    const fakeFlag = 'ok\nh fake.txt';
    fs.writeFileSync(path.join(dir, fakeStage), 'one\n');
    fs.writeFileSync(path.join(dir, fakeFlag), 'one\n');
    git('add', fakeStage, fakeFlag);
    git('commit', '-qm', 'newline names');
    fs.writeFileSync(path.join(dir, 'a.txt'), 'two\n');

    const info = await collectGitScope('uncommitted', dir);
    assert.equal(info.inputComplete, true, JSON.stringify(info.omissions));
    assert.deepEqual(info.omissions, []);
    await assertReviewWorkspace(info, dir);
  },
);
