'use strict';

/**
 * #213: the reviewed state in its own work tree.
 *
 * Verifies, on a real Git repository:
 * - uncommitted: staged, unstaged and untracked content, without touching the user's index;
 * - staged: the index only, not unstaged edits;
 * - commit and range: the target revision;
 * - a later review of the same state sees the same content; afterwards the work tree and its ref are gone;
 * - a second review of the workspace runs in the workspace while the first holds the snapshot;
 * - untracked files over the review bounds, and any filter attribute, keep the review in the workspace;
 * - a workspace in a subdirectory runs in the same subdirectory, and a historical revision without it is refused;
 * - commit, branch and range scopes are refused when snapshot materialization fails, without running any clean filter;
 * - a cancelled call still removes its snapshot;
 * - a review turn runs in the snapshot.
 */

const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent8-snapshot-'));
process.env.coagent8_DIR = path.join(tempDir, 'data');

const { collectGitScope } = require('../../src/workspace/git.ts');
const { canonicalPath } = require('../../src/workspace/identity.ts');
const { ToolError } = require('../../src/contracts/error.ts');
const { withReviewSnapshot, snapshotPath, snapshotRoot, SNAPSHOT_MAX_UNTRACKED_FILE_BYTES } = require('../../src/review/snapshot.ts');
const { readResult } = require('../helpers/result.cjs');

test.after(() => fs.rmSync(tempDir, { recursive: true, force: true }));

let count = 0;
function repo() {
  const dir = path.join(tempDir, `repo-${++count}`);
  fs.mkdirSync(dir);
  const git = (...args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8', windowsHide: true }).trim();
  git('init', '-q');
  git('config', 'user.name', 'Fixture');
  git('config', 'user.email', 'fixture@example.invalid');
  git('config', 'core.autocrlf', 'false');
  fs.writeFileSync(path.join(dir, 'a.txt'), 'one\n');
  git('add', '.');
  git('commit', '-qm', 'base');
  return { dir, git };
}

/** Runs `fn` in the snapshot of a scope and returns what it saw, then checks that nothing stayed behind. */
async function inSnapshot(dir, scope, fn, workspace = dir, context) {
  let createdPath;
  const seen = await withReviewSnapshot(await collectGitScope(scope, workspace), workspace, context, async (snapshot, skipped) => {
    createdPath = snapshot?.path;
    return fn(snapshot, skipped);
  });
  if (createdPath) assert.equal(fs.existsSync(createdPath), false, 'the work tree is removed');
  const worktrees = execFileSync('git', ['worktree', 'list', '--porcelain'], { cwd: dir, encoding: 'utf8' });
  assert.equal((worktrees.match(/^worktree /gm) ?? []).length, 1, 'only the main work tree remains');
  assert.equal(execFileSync('git', ['for-each-ref', 'refs/coagent8'], { cwd: dir, encoding: 'utf8' }).trim(), '', 'the ref is removed');
  return seen;
}

const read = (snapshot, file) => fs.readFileSync(path.join(snapshot.cwd, file), 'utf8');

test('uncommitted: staged, unstaged and untracked content, and the user index stays as it was', async () => {
  const { dir, git } = repo();
  fs.writeFileSync(path.join(dir, 'a.txt'), 'staged\n');
  git('add', 'a.txt');
  fs.writeFileSync(path.join(dir, 'a.txt'), 'worked\n');
  fs.writeFileSync(path.join(dir, 'new.txt'), 'untracked\n');
  const indexBefore = git('ls-files', '-s');
  await inSnapshot(dir, 'uncommitted', async (snapshot, skipped) => {
    assert.ok(snapshot, skipped);
    assert.equal(read(snapshot, 'a.txt'), 'worked\n');
    assert.equal(read(snapshot, 'new.txt'), 'untracked\n');
    // A second review of the same workspace gets its own snapshot and runs concurrently (#290).
    const nested = await withReviewSnapshot(await collectGitScope('uncommitted', dir), dir, undefined, async (inner, why) => ({
      inner,
      why,
    }));
    assert.ok(nested.inner, nested.why);
    assert.notEqual(nested.inner.path, snapshot.path);
  });
  assert.equal(git('ls-files', '-s'), indexBefore, 'the user index is unchanged');
  const again = await inSnapshot(dir, 'uncommitted', async snapshot => [read(snapshot, 'a.txt'), read(snapshot, 'new.txt')]);
  assert.deepEqual(again, ['worked\n', 'untracked\n'], 'a later review sees the same content');
});

test('staged: the index only', async () => {
  const { dir, git } = repo();
  fs.writeFileSync(path.join(dir, 'a.txt'), 'staged\n');
  git('add', 'a.txt');
  fs.writeFileSync(path.join(dir, 'a.txt'), 'unstaged\n');
  assert.equal(await inSnapshot(dir, 'staged', async snapshot => read(snapshot, 'a.txt')), 'staged\n');
});

test('commit and range: the target revision', async () => {
  const { dir, git } = repo();
  const base = git('rev-parse', 'HEAD');
  fs.writeFileSync(path.join(dir, 'a.txt'), 'two\n');
  git('commit', '-qam', 'two');
  const two = git('rev-parse', 'HEAD');
  fs.writeFileSync(path.join(dir, 'a.txt'), 'three\n');
  git('commit', '-qam', 'three');
  for (const scope of [two, `${base}..${two}`, `${base}...${two}`]) {
    assert.equal(await inSnapshot(dir, scope, async snapshot => read(snapshot, 'a.txt')), 'two\n', scope);
  }
});

test('untracked files over the review bounds keep the review in the workspace', async () => {
  const { dir } = repo();
  fs.writeFileSync(path.join(dir, 'big.bin'), Buffer.alloc(SNAPSHOT_MAX_UNTRACKED_FILE_BYTES + 1));
  const why = await inSnapshot(dir, 'uncommitted', async (snapshot, skipped) => (assert.equal(snapshot, undefined), skipped));
  assert.match(why, /larger than the review bounds/);
});

test('a filter attribute anywhere keeps the review in the workspace, before any filter runs', async () => {
  const { dir, git } = repo();
  // A filter that would fail loudly if Git ran it.
  git('config', 'filter.fixture.clean', 'false');
  git('config', 'filter.fixture.required', 'true');
  fs.writeFileSync(path.join(dir, '.gitattributes'), '*.bin filter=fixture\n');
  fs.writeFileSync(path.join(dir, 'x.bin'), 'content\n');
  const why = await inSnapshot(dir, 'uncommitted', async (snapshot, skipped) => (assert.equal(snapshot, undefined), skipped));
  assert.match(why, /checkout filter/);
  const { dir: other, git: otherGit } = repo();
  const infoAttributes = otherGit('rev-parse', '--git-path', 'info/attributes');
  fs.mkdirSync(path.dirname(path.resolve(other, infoAttributes)), { recursive: true });
  fs.writeFileSync(path.resolve(other, infoAttributes), '*.txt filter=fixture\n');
  fs.writeFileSync(path.join(other, 'a.txt'), 'changed\n');
  const whyInfo = await inSnapshot(other, 'uncommitted', async (snapshot, skipped) => (assert.equal(snapshot, undefined), skipped));
  assert.match(whyInfo, /checkout filter/, 'info/attributes counts too');
});

test('a workspace in a subdirectory runs in the same subdirectory; a historical revision without it is refused', async () => {
  const { dir, git } = repo();
  const base = git('rev-parse', 'HEAD');
  fs.mkdirSync(path.join(dir, 'pkg'));
  fs.writeFileSync(path.join(dir, 'pkg', 'b.txt'), 'sub\n');
  git('add', '.');
  git('commit', '-qm', 'sub');
  fs.writeFileSync(path.join(dir, 'pkg', 'b.txt'), 'changed\n');
  const workspace = path.join(dir, 'pkg');
  const seen = await inSnapshot(
    dir,
    'uncommitted',
    async snapshot => ({ cwd: snapshot.cwd, root: snapshot.path, content: read(snapshot, 'b.txt') }),
    workspace,
  );
  assert.equal(seen.cwd, path.join(seen.root, 'pkg'));
  assert.equal(seen.content, 'changed\n');
  let called = false;
  await assert.rejects(
    inSnapshot(
      dir,
      base,
      async () => {
        called = true;
      },
      workspace,
    ),
    err => err instanceof ToolError && err.code === 'POLICY_DENIED' && /no such subdirectory/.test(err.message),
  );
  assert.equal(called, false, 'historical target must not fall back to workspace');
  assert.equal((git('worktree', 'list', '--porcelain').match(/^worktree /gm) ?? []).length, 1, 'no snapshot work tree remains');
  assert.equal(git('for-each-ref', 'refs/coagent8'), '', 'no snapshot ref remains');
});

test('a cancelled call still removes its snapshot', async () => {
  const { dir } = repo();
  fs.writeFileSync(path.join(dir, 'a.txt'), 'changed\n');
  const controller = new AbortController();
  await inSnapshot(
    dir,
    'uncommitted',
    async snapshot => {
      assert.ok(snapshot);
      controller.abort();
    },
    dir,
    { abortSignal: controller.signal },
  );
});

test('a review turn runs in the snapshot', async () => {
  const { dir } = repo();
  fs.writeFileSync(path.join(dir, 'a.txt'), 'changed\n');
  const { adapterRegistry } = require('../../src/backends/registry.ts');
  const { saveConfig } = require('../../src/config.ts');
  const { executeReview } = require('../../src/mcp/tools/review.tool.ts');
  const original = adapterRegistry.agy;
  let seenCwd;
  let seenContent;
  adapterRegistry.agy = {
    id: 'agy',
    name: 'fixture',
    probe: async () => ({ installed: true, version: 'fixture', config: { defaultModel: 'fixture-model' } }),
    execute: async (_prompt, options) => {
      seenCwd = options.cwd;
      seenContent = fs.readFileSync(path.join(options.cwd, 'a.txt'), 'utf8');
      options.onEvent({ type: 'assistant_message', messageId: 'm', text: 'x' });
      return {
        status: 'completed',
        isError: false,
        output: 'x',
        nativeSessionId: '11111111-2222-3333-4444-555555555555',
        model: 'fixture-model',
        truncated: false,
        continuationAvailable: true,
      };
    },
  };
  try {
    await saveConfig({ defaultBackend: 'agy', routing: { strategy: 'fixed', allowedBackends: ['agy'] } });
    await executeReview({ backend: 'agy' }, dir);
    assert.equal(path.dirname(seenCwd), snapshotRoot());
    assert.equal(seenContent, 'changed\n');
    assert.equal(fs.existsSync(seenCwd), false);
  } finally {
    adapterRegistry.agy = original;
  }
});

test('in a subdirectory workspace, untracked files elsewhere in the repository count against the bounds', async () => {
  const { dir } = repo();
  fs.mkdirSync(path.join(dir, 'pkg'));
  fs.writeFileSync(path.join(dir, 'pkg', 'b.txt'), 'sub\n');
  fs.writeFileSync(path.join(dir, 'big.bin'), Buffer.alloc(SNAPSHOT_MAX_UNTRACKED_FILE_BYTES + 1));
  const workspace = path.join(dir, 'pkg');
  const why = await inSnapshot(dir, 'uncommitted', async (snapshot, skipped) => (assert.equal(snapshot, undefined), skipped), workspace);
  assert.match(why, /larger than the review bounds/);
});

test('a skipped snapshot still removes what a crashed review left', async () => {
  const { dir, git } = repo();
  const target = snapshotPath(dir);
  const key = path.basename(target);
  git('update-ref', `refs/coagent8/review/${key}`, 'HEAD');
  git('worktree', 'add', '--detach', target, 'HEAD');
  git('worktree', 'lock', '--reason', 'CoAgent8 review snapshot, pid 999999', target);
  fs.writeFileSync(path.join(dir, 'big.bin'), Buffer.alloc(SNAPSHOT_MAX_UNTRACKED_FILE_BYTES + 1));
  await inSnapshot(dir, 'uncommitted', async snapshot => assert.equal(snapshot, undefined));
});

test('a nested repository added without .gitmodules keeps the review in the workspace', async () => {
  const { dir, git } = repo();
  const nested = path.join(dir, 'nested');
  fs.mkdirSync(nested);
  execFileSync('git', ['init', '-q'], { cwd: nested, windowsHide: true });
  execFileSync('git', ['-c', 'user.name=x', '-c', 'user.email=x@x.invalid', 'commit', '-q', '--allow-empty', '-m', 'n'], {
    cwd: nested,
    windowsHide: true,
  });
  git('add', 'nested');
  git('commit', '-qm', 'gitlink');
  fs.writeFileSync(path.join(dir, 'a.txt'), 'changed\n');
  assert.equal(fs.existsSync(path.join(dir, '.gitmodules')), false);
  const why = await inSnapshot(dir, 'uncommitted', async (snapshot, skipped) => (assert.equal(snapshot, undefined), skipped));
  assert.match(why, /nested repositories/);
});

test('an attribute file deleted from the working tree still counts from the index', async () => {
  const { dir, git } = repo();
  git('config', 'filter.fixture.clean', 'false');
  git('config', 'filter.fixture.required', 'true');
  fs.writeFileSync(path.join(dir, '.gitattributes'), '*.bin filter=fixture\n');
  execFileSync('git', ['-c', 'filter.fixture.clean=cat', 'add', '.gitattributes'], { cwd: dir, windowsHide: true });
  fs.rmSync(path.join(dir, '.gitattributes'));
  fs.writeFileSync(path.join(dir, 'a.txt'), 'changed\n');
  const why = await inSnapshot(dir, 'uncommitted', async (snapshot, skipped) => (assert.equal(snapshot, undefined), skipped));
  assert.match(why, /checkout filter/);
});

test('a historical range in a repo with a checkout filter or lock contention is refused instead of falling back', async () => {
  const { dir, git } = repo();
  const base = git('rev-parse', 'HEAD');
  // The attribute alone stops materialization; the driver needs no configuration.
  fs.writeFileSync(path.join(dir, '.gitattributes'), '*.txt filter=fixture\n');
  fs.writeFileSync(path.join(dir, 'a.txt'), 'two\n');
  git('add', '.');
  git('commit', '-qm', 'two');
  const two = git('rev-parse', 'HEAD');
  fs.writeFileSync(path.join(dir, 'a.txt'), 'three\n');
  git('commit', '-qam', 'three');

  // Historical range whose end differs from working tree is refused on checkout filter.
  let entered = false;
  await assert.rejects(
    inSnapshot(dir, `${base}..${two}`, async () => {
      entered = true;
    }),
    err => err instanceof ToolError && err.code === 'POLICY_DENIED' && /checkout filter/.test(err.message),
  );
  assert.equal(entered, false);

  // An uncommitted review in the same repo still falls back to the workspace and works.
  fs.writeFileSync(path.join(dir, 'a.txt'), 'uncommitted-edit\n');
  const uncommittedWhy = await inSnapshot(dir, 'uncommitted', async (snapshot, skipped) => {
    assert.equal(snapshot, undefined);
    return skipped;
  });
  assert.match(uncommittedWhy, /checkout filter/);

  // Even when a commit/branch/range target ends at HEAD (matching the clean working tree),
  // snapshot failure still refuses without running any working-tree clean filter.
  const { dir: filterDir, git: filterGit } = repo();
  fs.writeFileSync(path.join(filterDir, '.gitattributes'), '*.txt filter=fixture\n');
  filterGit('add', '.gitattributes');
  filterGit('commit', '-qm', 'filter');
  // Configured only after the commit: a clean filter that always fails proves none runs.
  filterGit('config', 'filter.fixture.clean', 'false');
  filterGit('config', 'filter.fixture.required', 'true');
  const filterHead = filterGit('rev-parse', 'HEAD');
  for (const scope of ['HEAD', `HEAD~1..${filterHead}`]) {
    let headEntered = false;
    await assert.rejects(
      inSnapshot(filterDir, scope, async () => {
        headEntered = true;
      }),
      err => err instanceof ToolError && err.code === 'POLICY_DENIED' && /checkout filter/.test(err.message),
      scope,
    );
    assert.equal(headEntered, false, scope);
  }
  const stagedWhy = await inSnapshot(filterDir, 'staged', async (snapshot, skipped) => {
    assert.equal(snapshot, undefined);
    return skipped;
  });
  assert.match(stagedWhy, /checkout filter/, 'staged still falls back without running clean filter');
});

test('active snapshot worktree is locked with CoAgent8 pid reason, skipped by prune, and removed on completion or cancellation (#287)', async () => {
  const { dir, git } = repo();
  fs.writeFileSync(path.join(dir, 'a.txt'), 'locked\n');
  await inSnapshot(dir, 'uncommitted', async snapshot => {
    assert.ok(snapshot);
    const list = git('worktree', 'list', '--porcelain');
    const escapedTarget = canonicalPath(snapshot.path).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    assert.match(
      list,
      new RegExp(`worktree ${escapedTarget.replace(/\\\\/g, '[\\\\/]')}[\\s\\S]*?locked CoAgent8 review snapshot, pid ${process.pid}`, 'i'),
    );
    // Locked worktrees are skipped by git worktree prune even if directory were missing.
    git('worktree', 'prune');
    assert.ok(fs.existsSync(snapshot.path), 'locked snapshot remains after prune');
  });

  // Also removed cleanly when cancelled while active.
  const controller = new AbortController();
  await inSnapshot(
    dir,
    'uncommitted',
    async snapshot => {
      assert.ok(snapshot);
      controller.abort();
    },
    dir,
    { abortSignal: controller.signal },
  );
});

test('two concurrent reviews of one workspace with committed scopes run in their own snapshots (#290)', async () => {
  const { dir, git } = repo();
  const base = git('rev-parse', 'HEAD');
  fs.writeFileSync(path.join(dir, 'a.txt'), 'two\n');
  git('commit', '-qam', 'two');
  const two = git('rev-parse', 'HEAD');
  fs.writeFileSync(path.join(dir, 'a.txt'), 'three\n');
  git('commit', '-qam', 'three');
  const three = git('rev-parse', 'HEAD');

  let insideBoth = 0;
  let notifyBoth;
  const bothReady = new Promise(resolve => {
    notifyBoth = resolve;
  });
  const [scopeA, scopeB] = await Promise.all([collectGitScope(`${base}..${two}`, dir), collectGitScope(`${two}..${three}`, dir)]);
  const [resA, resB] = await Promise.all([
    withReviewSnapshot(scopeA, dir, undefined, async snapshot => {
      assert.ok(snapshot);
      insideBoth++;
      if (insideBoth === 2) notifyBoth();
      await bothReady;
      return { path: snapshot.path, text: read(snapshot, 'a.txt') };
    }),
    withReviewSnapshot(scopeB, dir, undefined, async snapshot => {
      assert.ok(snapshot);
      insideBoth++;
      if (insideBoth === 2) notifyBoth();
      await bothReady;
      return { path: snapshot.path, text: read(snapshot, 'a.txt') };
    }),
  ]);
  assert.notEqual(resA.path, resB.path);
  assert.equal(resA.text, 'two\n');
  assert.equal(resB.text, 'three\n');
  assert.equal(fs.existsSync(resA.path), false);
  assert.equal(fs.existsSync(resB.path), false);
  assert.equal((git('worktree', 'list', '--porcelain').match(/^worktree /gm) ?? []).length, 1);
  assert.equal(git('for-each-ref', 'refs/coagent8'), '');
});

test('crashed server leftover with dead pid is cleaned while a live pid snapshot is untouched (#290)', async () => {
  const { dir, git } = repo();
  // Obtain a guaranteed dead PID by spawning a short-lived child process that has exited.
  const dead = spawnSync(process.execPath, ['-e', 'process.exit(0)'], { windowsHide: true });
  const deadPid = dead.pid;
  assert.ok(Number.isSafeInteger(deadPid) && deadPid > 0);

  const key = crypto.createHash('sha256').update(canonicalPath(dir)).digest('hex').slice(0, 12);
  const deadTarget = path.join(snapshotRoot(), `${key}-dead0001`);
  const liveTarget = path.join(snapshotRoot(), `${key}-live0002`);
  const deadRef = `refs/coagent8/review/${key}-dead0001`;
  const liveRef = `refs/coagent8/review/${key}-live0002`;

  git('update-ref', deadRef, 'HEAD');
  git('worktree', 'add', '--detach', deadTarget, 'HEAD');
  git('worktree', 'lock', '--reason', `CoAgent8 review snapshot, pid ${deadPid}`, deadTarget);

  git('update-ref', liveRef, 'HEAD');
  git('worktree', 'add', '--detach', liveTarget, 'HEAD');
  git('worktree', 'lock', '--reason', `CoAgent8 review snapshot, pid ${process.pid}`, liveTarget);

  try {
    fs.writeFileSync(path.join(dir, 'a.txt'), 'current\n');
    await withReviewSnapshot(await collectGitScope('uncommitted', dir), dir, undefined, async snapshot => {
      assert.ok(snapshot);
      assert.equal(fs.existsSync(deadTarget), false, 'dead-pid leftover worktree removed');
      assert.equal(git('for-each-ref', deadRef), '', 'dead-pid leftover ref removed');
      assert.equal(fs.existsSync(liveTarget), true, 'live-pid snapshot untouched');
      assert.ok(git('for-each-ref', liveRef).includes(liveRef), 'live-pid ref untouched');
    });
  } finally {
    try {
      git('worktree', 'unlock', liveTarget);
    } catch {
      /* already unlocked */
    }
    try {
      git('worktree', 'remove', '--force', liveTarget);
    } catch {
      fs.rmSync(liveTarget, { recursive: true, force: true });
      git('worktree', 'prune');
    }
    try {
      git('update-ref', '-d', liveRef);
    } catch {
      /* already deleted */
    }
  }
});

test('a review turn that leaves an untracked file in the snapshot stays READY, while a tracked change blocks (#292)', async () => {
  const { dir } = repo();
  fs.writeFileSync(path.join(dir, 'a.txt'), 'changed\n');
  const { adapterRegistry } = require('../../src/backends/registry.ts');
  const { saveConfig } = require('../../src/config.ts');
  const { executeReview } = require('../../src/mcp/tools/review.tool.ts');
  const original = adapterRegistry.agy;
  let mutateTracked = false;
  adapterRegistry.agy = {
    id: 'agy',
    name: 'fixture',
    probe: async () => ({ installed: true, executionSupported: true, config: { defaultModel: 'fixture-model' } }),
    execute: async (prompt, options) => {
      fs.writeFileSync(path.join(options.cwd, 'build-output.log'), 'tests passed\n');
      if (mutateTracked) fs.writeFileSync(path.join(options.cwd, 'a.txt'), 'tampered\n');
      const snapshot = prompt.match(/^SNAPSHOT: (.+)$/m)[1];
      return {
        status: 'completed',
        isError: false,
        output: [
          'REVIEW: 1',
          `SNAPSHOT: ${snapshot}`,
          'COVERAGE: COMPLETE',
          'VERDICT: READY',
          'Reviewed: a.txt',
          'CHECKS: typecheck=PASS; tests=PASS',
        ].join('\n'),
        nativeSessionId: '11111111-2222-3333-4444-555555555577',
        model: 'fixture-model',
        truncated: false,
        continuationAvailable: true,
      };
    },
  };
  try {
    await saveConfig({ defaultBackend: 'agy', routing: { strategy: 'fixed', allowedBackends: ['agy'] } });
    const readyOutcome = await executeReview({ backend: 'agy' }, dir);
    assert.equal(readyOutcome.review.verdict, 'READY');

    mutateTracked = true;
    const blockedOutcome = await executeReview({ backend: 'agy', instructions: 'recheck' }, dir);
    assert.equal(blockedOutcome.review.verdict, 'BLOCKED');
    assert.match(blockedOutcome.review.reason, /changed files in the snapshot/i);
  } finally {
    adapterRegistry.agy = original;
  }
});
