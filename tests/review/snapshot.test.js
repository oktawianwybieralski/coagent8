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
const { execFileSync, spawn, spawnSync } = require('node:child_process');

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
  const wsKey = crypto.createHash('sha256').update(canonicalPath(dir)).digest('hex').slice(0, 12);
  fs.writeFileSync(`${target}.owner`, JSON.stringify({ pid: 999999, token: 'dead0000', workspaceKey: wsKey }));
  git('update-ref', `refs/coagent8/review/${key}`, 'HEAD');
  git('worktree', 'add', '--detach', target, 'HEAD');
  git('worktree', 'lock', '--reason', 'CoAgent8 review snapshot, pid 999999', target);
  fs.writeFileSync(path.join(dir, 'big.bin'), Buffer.alloc(SNAPSHOT_MAX_UNTRACKED_FILE_BYTES + 1));
  await inSnapshot(dir, 'uncommitted', async snapshot => assert.equal(snapshot, undefined));
  assert.equal(fs.existsSync(`${target}.owner`), false, 'leftover ownership marker removed');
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

function spawnLiveSibling() {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { windowsHide: true });
  return {
    pid: child.pid,
    stop: () => {
      try {
        child.kill();
      } catch {
        /* already exited */
      }
    },
  };
}

test('crashed server leftover with dead pid or inactive own-pid token is cleaned while another live pid or foreign lock is untouched (#290)', async () => {
  const { dir, git } = repo();
  const dead = spawnSync(process.execPath, ['-e', 'process.exit(0)'], { windowsHide: true });
  const deadPid = dead.pid;
  assert.ok(Number.isSafeInteger(deadPid) && deadPid > 0);
  const sibling = spawnLiveSibling();

  const key = crypto.createHash('sha256').update(canonicalPath(dir)).digest('hex').slice(0, 12);
  const deadTarget = path.join(snapshotRoot(), `${key}-dead0001`);
  const staleOwnTarget = path.join(snapshotRoot(), `${key}-own00002`);
  const liveTarget = path.join(snapshotRoot(), `${key}-live0003`);
  const foreignTarget = path.join(snapshotRoot(), `${key}-user0004`);
  const deadRef = `refs/coagent8/review/${key}-dead0001`;
  const staleOwnRef = `refs/coagent8/review/${key}-own00002`;
  const liveRef = `refs/coagent8/review/${key}-live0003`;
  const foreignRef = `refs/coagent8/review/${key}-user0004`;

  fs.writeFileSync(`${deadTarget}.owner`, JSON.stringify({ pid: deadPid, token: 'dead1111', workspaceKey: key }));
  git('update-ref', deadRef, 'HEAD');
  git('worktree', 'add', '--detach', deadTarget, 'HEAD');
  git('worktree', 'lock', '--reason', `CoAgent8 review snapshot, pid ${deadPid}, token dead1111`, deadTarget);

  fs.writeFileSync(`${staleOwnTarget}.owner`, JSON.stringify({ pid: process.pid, token: 'stale2222', workspaceKey: key }));
  git('update-ref', staleOwnRef, 'HEAD');
  git('worktree', 'add', '--detach', staleOwnTarget, 'HEAD');
  git('worktree', 'lock', '--reason', `CoAgent8 review snapshot, pid ${process.pid}, token stale2222`, staleOwnTarget);

  fs.writeFileSync(`${liveTarget}.owner`, JSON.stringify({ pid: sibling.pid, token: 'other3333', workspaceKey: key }));
  git('update-ref', liveRef, 'HEAD');
  git('worktree', 'add', '--detach', liveTarget, 'HEAD');
  git('worktree', 'lock', '--reason', `CoAgent8 review snapshot, pid ${sibling.pid}, token other3333`, liveTarget);

  git('update-ref', foreignRef, 'HEAD');
  git('worktree', 'add', '--detach', foreignTarget, 'HEAD');
  git('worktree', 'lock', '--reason', `CoAgent8 review snapshot, pid ${deadPid}, token unmarked`, foreignTarget);

  const removeTempWorktree = (target, ref) => {
    try {
      git('worktree', 'unlock', target);
    } catch {
      /* already unlocked */
    }
    try {
      git('worktree', 'remove', '--force', target);
    } catch {
      fs.rmSync(target, { recursive: true, force: true });
      git('worktree', 'prune');
    }
    try {
      git('update-ref', '-d', ref);
    } catch {
      /* already deleted */
    }
  };

  try {
    fs.writeFileSync(path.join(dir, 'a.txt'), 'current\n');
    await withReviewSnapshot(await collectGitScope('uncommitted', dir), dir, undefined, async snapshot => {
      assert.ok(snapshot);
      assert.equal(fs.existsSync(deadTarget), false, 'dead-pid leftover worktree removed');
      assert.equal(fs.existsSync(`${deadTarget}.owner`), false, 'dead-pid leftover marker removed');
      assert.equal(git('for-each-ref', deadRef), '', 'dead-pid leftover ref removed');
      assert.equal(fs.existsSync(staleOwnTarget), false, 'inactive same-pid token leftover worktree removed');
      assert.equal(fs.existsSync(`${staleOwnTarget}.owner`), false, 'inactive same-pid token leftover marker removed');
      assert.equal(git('for-each-ref', staleOwnRef), '', 'inactive same-pid token leftover ref removed');
      assert.equal(fs.existsSync(liveTarget), true, 'another live process snapshot untouched');
      assert.equal(fs.existsSync(`${liveTarget}.owner`), true, 'another live process marker untouched');
      assert.ok(git('for-each-ref', liveRef).includes(liveRef), 'another live process ref untouched');
      assert.equal(fs.existsSync(foreignTarget), true, 'unmarked registry entry untouched regardless of lock reason');
      assert.ok(git('for-each-ref', foreignRef).includes(foreignRef), 'unmarked registry ref untouched');
    });
  } finally {
    sibling.stop();
    fs.rmSync(`${liveTarget}.owner`, { force: true });
    removeTempWorktree(liveTarget, liveRef);
    removeTempWorktree(foreignTarget, foreignRef);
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
    execute: async (_prompt, options) => {
      fs.writeFileSync(path.join(options.cwd, 'build-output.log'), 'tests passed\n');
      if (mutateTracked) fs.writeFileSync(path.join(options.cwd, 'a.txt'), 'tampered\n');
      return {
        status: 'completed',
        isError: false,
        output: ['REVIEW: 1', 'COVERAGE: COMPLETE', 'VERDICT: READY', 'Reviewed: a.txt', 'CHECKS: typecheck=PASS; tests=PASS'].join('\n'),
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

test('follow-up review via session_handle reuses the same snapshot directory, and falls back with warning if in use', async () => {
  const { dir, git } = repo();
  fs.writeFileSync(path.join(dir, 'a.txt'), 'first\n');
  const { adapterRegistry } = require('../../src/backends/registry.ts');
  const { saveConfig } = require('../../src/config.ts');
  const { executeReview } = require('../../src/mcp/tools/review.tool.ts');
  const { getSession } = require('../../src/sessions/session.ts');
  const original = adapterRegistry.agy;
  const seenCwds = [];
  adapterRegistry.agy = {
    id: 'agy',
    name: 'fixture',
    probe: async () => ({ installed: true, executionSupported: true, config: { defaultModel: 'fixture-model' } }),
    execute: async (_prompt, options) => {
      seenCwds.push(options.cwd);
      return {
        status: 'completed',
        isError: false,
        output: ['REVIEW: 1', 'COVERAGE: COMPLETE', 'VERDICT: READY', 'Reviewed: a.txt', 'CHECKS: typecheck=PASS; tests=PASS'].join('\n'),
        nativeSessionId: '11111111-2222-3333-4444-555555555588',
        model: 'fixture-model',
        truncated: false,
        continuationAvailable: true,
      };
    },
  };
  try {
    await saveConfig({ defaultBackend: 'agy', routing: { strategy: 'fixed', allowedBackends: ['agy'] } });
    const first = await executeReview({ backend: 'agy' }, dir);
    assert.ok(first.sessionHandle);
    const firstCwd = seenCwds[0];
    assert.equal(fs.existsSync(firstCwd), false, 'first snapshot is removed after review');
    assert.equal(getSession(first.sessionHandle).snapshotName, path.basename(firstCwd));

    // Follow-up on the same session_handle recreates the snapshot at the exact same directory path.
    fs.writeFileSync(path.join(dir, 'a.txt'), 'second\n');
    const second = await executeReview({ backend: 'agy', session_handle: first.sessionHandle, instructions: 'follow up' }, dir);
    assert.equal(seenCwds[1], firstCwd, 'follow-up reuses the session snapshot path');
    assert.equal(fs.existsSync(firstCwd), false, 'reused snapshot is removed after follow-up');
    assert.ok(!(second.warnings ?? []).some(w => /fresh snapshot directory/i.test(w)));

    // A brand new review without session_handle gets a fresh snapshot path.
    fs.writeFileSync(path.join(dir, 'a.txt'), 'third\n');
    const fresh = await executeReview({ backend: 'agy' }, dir);
    assert.notEqual(seenCwds[2], firstCwd, 'new session gets a fresh snapshot directory');
    assert.ok(fresh.sessionHandle);

    // If the session's snapshot directory is currently held by another live review, fall back to a fresh one with a warning.
    fs.writeFileSync(path.join(dir, 'a.txt'), 'fourth\n');
    const sibling = spawnLiveSibling();
    const liveRef = `refs/coagent8/review/${path.basename(firstCwd)}`;
    git('update-ref', liveRef, 'HEAD');
    git('worktree', 'add', '--detach', firstCwd, 'HEAD');
    git('worktree', 'lock', '--reason', `CoAgent8 review snapshot, pid ${sibling.pid}, token busy0001`, firstCwd);
    try {
      const busy = await executeReview({ backend: 'agy', session_handle: first.sessionHandle, instructions: 'while busy' }, dir);
      const fallbackCwd = seenCwds[3];
      assert.notEqual(fallbackCwd, firstCwd, 'busy preferred directory falls back to a fresh directory');
      assert.equal(fs.existsSync(fallbackCwd), false, 'fallback snapshot is cleaned up');
      assert.equal(fs.existsSync(firstCwd), true, 'live review snapshot at preferred path stays untouched');
      assert.ok(
        (busy.warnings ?? []).some(w => /native session resume may start fresh/i.test(w)),
        'warns that native resume may start fresh',
      );
    } finally {
      sibling.stop();
      try {
        git('worktree', 'unlock', firstCwd);
      } catch {
        /* ignore */
      }
      try {
        git('worktree', 'remove', '--force', firstCwd);
      } catch {
        fs.rmSync(firstCwd, { recursive: true, force: true });
        git('worktree', 'prune');
      }
      try {
        git('update-ref', '-d', liveRef);
      } catch {
        /* ignore */
      }
    }
  } finally {
    adapterRegistry.agy = original;
  }
});

test('per-repository worktree lock wait uses reviewGitTimeout (> 15 s) and respects cancellation and deadlines', async () => {
  const { dir, git } = repo();
  const { withFileLock } = require('../../src/storage/lock.ts');
  const { createExecutionBudget } = require('../../src/execution/runtime/budget.ts');
  const gitCommonDir = path.resolve(dir, git('rev-parse', '--git-common-dir'));
  const repoKey = crypto.createHash('sha256').update(canonicalPath(gitCommonDir)).digest('hex').slice(0, 12);
  const lockPath = path.join(snapshotRoot(), `${repoKey}.lock`);
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });

  const scope = await collectGitScope('uncommitted', dir);

  // 1. Cancellation stops the lock wait promptly.
  let releaseCancelLock;
  const cancelLockHeld = new Promise(resolve => {
    releaseCancelLock = resolve;
  });
  let lockAcquired;
  const lockReady = new Promise(resolve => {
    lockAcquired = resolve;
  });
  const holder = withFileLock(lockPath, async () => {
    lockAcquired();
    await cancelLockHeld;
  });
  await lockReady;
  const controller = new AbortController();
  const waitAbort = withReviewSnapshot(scope, dir, { abortSignal: controller.signal }, async () => {});
  controller.abort();
  await assert.rejects(waitAbort, err => err instanceof ToolError && err.code === 'ABORTED');
  releaseCancelLock();
  await holder;

  // 2. Expired execution budget rejects promptly with TIMEOUT.
  let now = 0;
  const expiredBudget = createExecutionBudget({ totalBudgetMs: 100, teardownAllowanceMs: 10, clock: () => now });
  now = 200;
  try {
    await assert.rejects(
      withReviewSnapshot(scope, dir, { budget: expiredBudget }, async () => {}),
      err => err instanceof ToolError && err.code === 'TIMEOUT',
    );
  } finally {
    expiredBudget.dispose();
  }

  // 3. A lock wait longer than 15 s completes within a larger budget instead of failing at 15 s.
  let releaseSlowLock;
  const slowLockReady = new Promise(resolve => {
    releaseSlowLock = resolve;
  });
  const slowHolder = withFileLock(
    lockPath,
    async () => {
      releaseSlowLock();
      await new Promise(resolve => setTimeout(resolve, 15_200));
    },
    { timeoutMs: 25_000 },
  );
  await slowLockReady;
  const largeBudget = createExecutionBudget({ totalBudgetMs: 45_000, teardownAllowanceMs: 5_000 });
  const started = Date.now();
  try {
    const snap = await withReviewSnapshot(scope, dir, { budget: largeBudget }, async s => {
      assert.ok(s, 'snapshot materialized after >15s lock wait');
      return s.path;
    });
    assert.ok(Date.now() - started >= 15_000, 'waited past 15s for the repository lock');
    assert.equal(fs.existsSync(snap), false);
  } finally {
    largeBudget.dispose();
    await slowHolder;
  }
});

test('inspects git worktree registry directly when git worktree list is truncated', async () => {
  const { dir, git } = repo();
  const binDir = path.join(tempDir, 'trunc-bin');
  fs.mkdirSync(binDir, { recursive: true });

  const findRealGit = () => {
    const extensions = process.platform === 'win32' ? ['.exe'] : [''];
    for (const d of (process.env.PATH || '').split(path.delimiter).filter(Boolean)) {
      for (const ext of extensions) {
        const candidate = path.join(d, `git${ext}`);
        if (fs.statSync(candidate, { throwIfNoEntry: false })?.isFile()) return candidate;
      }
    }
    throw new Error('git executable not found on PATH');
  };
  const realGit = findRealGit();
  const wrapperJs = path.join(binDir, 'git-wrapper.cjs');
  fs.writeFileSync(
    wrapperJs,
    [
      "const { spawn } = require('node:child_process');",
      `const realGit = ${JSON.stringify(realGit)};`,
      'const args = process.argv.slice(2);',
      "if (args[0] === 'worktree' && args[1] === 'list') {",
      "  const entry = 'worktree /tmp/fake-wt-' + 'x'.repeat(180) + '\\0HEAD 0123456789abcdef0123456789abcdef01234567\\0detached\\0\\0';",
      '  const repeats = Math.ceil((4 * 1024 * 1024 + 4096) / entry.length);',
      '  process.stdout.write(entry.repeat(repeats), () => process.exit(0));',
      '} else {',
      "  const child = spawn(realGit, args, { stdio: 'inherit', windowsHide: true });",
      "  child.on('exit', (code, signal) => { if (signal) process.kill(process.pid, signal); else process.exit(code ?? 1); });",
      '}',
    ].join('\n'),
  );
  if (process.platform === 'win32') {
    fs.writeFileSync(path.join(binDir, 'git.cmd'), '@echo off\r\nnode "%~dp0git-wrapper.cjs" %*\r\n');
  } else {
    const sh = path.join(binDir, 'git');
    fs.writeFileSync(sh, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(wrapperJs)} "$@"\n`);
    fs.chmodSync(sh, 0o755);
  }

  let deadPid = 999999;
  for (;;) {
    try {
      process.kill(deadPid, 0);
      deadPid += 1;
    } catch (err) {
      if (err.code === 'ESRCH') break;
      deadPid += 1;
    }
  }

  const key = crypto.createHash('sha256').update(canonicalPath(dir)).digest('hex').slice(0, 12);
  const deadName = `${key}-dead0001`;
  const deadDir = path.join(snapshotRoot(), deadName);
  const deadRef = `refs/coagent8/review/${deadName}`;
  fs.writeFileSync(`${deadDir}.owner`, JSON.stringify({ pid: deadPid, token: 'dead0001', workspaceKey: key }));
  git('update-ref', deadRef, 'HEAD');
  git('worktree', 'add', '--detach', deadDir, 'HEAD');
  git('worktree', 'lock', '--reason', `CoAgent8 review snapshot, pid ${deadPid}, token dead0001`, deadDir);

  const liveName = `${key}-live0001`;
  const freeName = `${key}-free0001`;
  const pathKey = Object.keys(process.env).find(k => k.toLowerCase() === 'path') || 'PATH';
  const savedPath = process.env[pathKey];
  try {
    process.env[pathKey] = `${binDir}${path.delimiter}${savedPath || ''}`;
    fs.writeFileSync(path.join(dir, 'a.txt'), 'truncation check\n');
    const scope = await collectGitScope('uncommitted', dir);
    const outerPath = await withReviewSnapshot(
      scope,
      dir,
      undefined,
      async outer => {
        assert.ok(outer);
        assert.equal(path.basename(outer.path), liveName, 'free preferred name reused without relying on git worktree list');
        assert.equal(outer.fallbackWarning, undefined);
        assert.equal(fs.existsSync(deadDir), false, 'dead-PID leftover snapshot directory reclaimed despite truncated worktree list');
        assert.equal(git('for-each-ref', deadRef), '', 'dead-PID leftover ref reclaimed despite truncated worktree list');

        // A nested follow-up targeting the active sibling must still see it in <gitCommonDir>/worktrees/ and fall back.
        const innerBusyPath = await withReviewSnapshot(
          scope,
          dir,
          undefined,
          async busy => {
            assert.ok(busy);
            assert.notEqual(busy.path, outer.path, 'active sibling detected in worktree registry without git worktree list');
            assert.ok(busy.fallbackWarning, 'fallback warning reported when preferred worktree is busy');
            return busy.path;
          },
          { preferredName: liveName },
        );
        assert.equal(fs.existsSync(innerBusyPath), false, 'fallback snapshot removed after its turn');

        // A follow-up with a free preferred name must not spuriously fall back when git worktree list overflows.
        const innerFreePath = await withReviewSnapshot(
          scope,
          dir,
          undefined,
          async free => {
            assert.ok(free);
            assert.equal(path.basename(free.path), freeName);
            assert.equal(free.fallbackWarning, undefined);
            return free.path;
          },
          { preferredName: freeName },
        );
        assert.equal(fs.existsSync(innerFreePath), false, 'free preferred snapshot removed after its turn');
        return outer.path;
      },
      { preferredName: liveName },
    );
    assert.equal(fs.existsSync(outerPath), false, 'outer snapshot directory removed despite truncated worktree list');
    assert.equal(
      git('for-each-ref', `refs/coagent8/review/${path.basename(outerPath)}`),
      '',
      'outer snapshot ref removed despite truncated worktree list',
    );
  } finally {
    process.env[pathKey] = savedPath;
    fs.rmSync(deadDir, { recursive: true, force: true });
    try {
      git('update-ref', '-d', deadRef);
    } catch {
      /* ignore */
    }
  }
});

test('legacy review session without snapshotName reuses bare workspace key and falls back with warning if busy', async () => {
  const { dir, git } = repo();
  fs.writeFileSync(path.join(dir, 'a.txt'), 'legacy\n');
  const { adapterRegistry } = require('../../src/backends/registry.ts');
  const { saveConfig } = require('../../src/config.ts');
  const { executeReview } = require('../../src/mcp/tools/review.tool.ts');
  const { createSession, getSession } = require('../../src/sessions/session.ts');
  const original = adapterRegistry.agy;
  const seenCwds = [];
  adapterRegistry.agy = {
    id: 'agy',
    name: 'fixture',
    probe: async () => ({ installed: true, executionSupported: true, config: { defaultModel: 'fixture-model' } }),
    execute: async (_prompt, options) => {
      seenCwds.push(options.cwd);
      return {
        status: 'completed',
        isError: false,
        output: ['REVIEW: 1', 'COVERAGE: COMPLETE', 'VERDICT: READY', 'Reviewed: a.txt', 'CHECKS: typecheck=PASS; tests=PASS'].join('\n'),
        nativeSessionId: '11111111-2222-3333-4444-555555555599',
        model: 'fixture-model',
        truncated: false,
        continuationAvailable: true,
      };
    },
  };
  const key = crypto.createHash('sha256').update(canonicalPath(dir)).digest('hex').slice(0, 12);
  const legacyDir = path.join(snapshotRoot(), key);
  const legacyRef = `refs/coagent8/review/${key}`;
  try {
    await saveConfig({ defaultBackend: 'agy', routing: { strategy: 'fixed', allowedBackends: ['agy'] } });
    const legacySess = createSession('agy', dir, '11111111-2222-3333-4444-555555555599');
    assert.equal(legacySess.snapshotName, undefined);

    await executeReview({ backend: 'agy', session_handle: legacySess.sessionHandle, instructions: 'legacy follow-up' }, dir);
    assert.equal(seenCwds[0], legacyDir, 'legacy session without snapshotName reuses bare workspace key');
    assert.equal(getSession(legacySess.sessionHandle).snapshotName, key);

    // If a legacy session without snapshotName finds the bare workspace key directory busy, it falls back with warning.
    const busyLegacy = createSession('agy', dir, '11111111-2222-3333-4444-555555555599');
    const sibling = spawnLiveSibling();
    fs.writeFileSync(path.join(dir, 'a.txt'), 'legacy-busy\n');
    git('update-ref', legacyRef, 'HEAD');
    git('worktree', 'add', '--detach', legacyDir, 'HEAD');
    git('worktree', 'lock', '--reason', `CoAgent8 review snapshot, pid ${sibling.pid}, token busy0002`, legacyDir);
    try {
      const busy = await executeReview({ backend: 'agy', session_handle: busyLegacy.sessionHandle, instructions: 'busy legacy' }, dir);
      assert.notEqual(seenCwds[1], legacyDir);
      assert.ok((busy.warnings ?? []).some(w => /native session resume may start fresh/i.test(w)));
    } finally {
      sibling.stop();
      try {
        git('worktree', 'unlock', legacyDir);
      } catch {
        /* ignore */
      }
      try {
        git('worktree', 'remove', '--force', legacyDir);
      } catch {
        fs.rmSync(legacyDir, { recursive: true, force: true });
        git('worktree', 'prune');
      }
      try {
        git('update-ref', '-d', legacyRef);
      } catch {
        /* ignore */
      }
    }
  } finally {
    adapterRegistry.agy = original;
  }
});

test('failed follow-up review does not overwrite recorded snapshotName with fallback directory', async () => {
  const { dir, git } = repo();
  fs.writeFileSync(path.join(dir, 'a.txt'), 'initial\n');
  const { adapterRegistry } = require('../../src/backends/registry.ts');
  const { saveConfig } = require('../../src/config.ts');
  const { executeReview } = require('../../src/mcp/tools/review.tool.ts');
  const { getSession } = require('../../src/sessions/session.ts');
  const original = adapterRegistry.agy;
  let failTurn = false;
  const seenCwds = [];
  adapterRegistry.agy = {
    id: 'agy',
    name: 'fixture',
    probe: async () => ({ installed: true, executionSupported: true, config: { defaultModel: 'fixture-model' } }),
    execute: async (prompt, options) => {
      seenCwds.push(options.cwd);
      if (failTurn) {
        return {
          status: 'failed',
          isError: true,
          error: { code: 'PROCESS_ERROR', message: 'simulated failure', retryable: false },
          output: '',
          nativeSessionId: '11111111-2222-3333-4444-5555555555aa',
          model: 'fixture-model',
          truncated: false,
          continuationAvailable: false,
        };
      }
      return {
        status: 'completed',
        isError: false,
        output: ['REVIEW: 1', 'COVERAGE: COMPLETE', 'VERDICT: READY', 'Reviewed: a.txt', 'CHECKS: typecheck=PASS; tests=PASS'].join('\n'),
        nativeSessionId: '11111111-2222-3333-4444-5555555555aa',
        model: 'fixture-model',
        truncated: false,
        continuationAvailable: true,
      };
    },
  };
  try {
    await saveConfig({ defaultBackend: 'agy', routing: { strategy: 'fixed', allowedBackends: ['agy'] } });
    const first = await executeReview({ backend: 'agy' }, dir);
    const originalName = path.basename(seenCwds[0]);
    assert.equal(getSession(first.sessionHandle).snapshotName, originalName);

    // Hold original snapshot path busy and fail the follow-up turn.
    const sibling = spawnLiveSibling();
    const liveRef = `refs/coagent8/review/${originalName}`;
    git('update-ref', liveRef, 'HEAD');
    git('worktree', 'add', '--detach', seenCwds[0], 'HEAD');
    git('worktree', 'lock', '--reason', `CoAgent8 review snapshot, pid ${sibling.pid}, token busy0003`, seenCwds[0]);
    failTurn = true;
    fs.writeFileSync(path.join(dir, 'a.txt'), 'changed-before-fail\n');
    try {
      const failed = await executeReview({ backend: 'agy', session_handle: first.sessionHandle, instructions: 'failed follow-up' }, dir);
      assert.notEqual(seenCwds[1], seenCwds[0], 'ran in a fallback directory');
      assert.equal(failed.isError, true);
      assert.equal(getSession(first.sessionHandle).snapshotName, originalName, 'failed follow-up kept original snapshotName');
    } finally {
      sibling.stop();
      try {
        git('worktree', 'unlock', seenCwds[0]);
      } catch {
        /* ignore */
      }
      try {
        git('worktree', 'remove', '--force', seenCwds[0]);
      } catch {
        fs.rmSync(seenCwds[0], { recursive: true, force: true });
        git('worktree', 'prune');
      }
      try {
        git('update-ref', '-d', liveRef);
      } catch {
        /* ignore */
      }
    }
  } finally {
    adapterRegistry.agy = original;
  }
});

test('failed snapshot allocation cleans up under creation lock without deleting a concurrent review at preferredName', async () => {
  const { dir, git } = repo();
  const base = git('rev-parse', 'HEAD');
  fs.mkdirSync(path.join(dir, 'pkg'));
  fs.writeFileSync(path.join(dir, 'pkg', 'b.txt'), 'sub\n');
  git('add', '.');
  git('commit', '-qm', 'sub');
  const workspace = path.join(dir, 'pkg');
  const key = crypto.createHash('sha256').update(canonicalPath(workspace)).digest('hex').slice(0, 12);
  const preferredName = `${key}-shared01`;

  const [badScope, goodScope] = await Promise.all([collectGitScope(base, workspace), collectGitScope('HEAD', workspace)]);
  const failRun = withReviewSnapshot(badScope, workspace, undefined, async () => {}, { preferredName });
  const goodRun = withReviewSnapshot(
    goodScope,
    workspace,
    undefined,
    async snapshot => {
      assert.ok(snapshot);
      // Give any competing error handler a moment to run if it were unguarded.
      await new Promise(resolve => setTimeout(resolve, 50));
      assert.equal(fs.existsSync(snapshot.path), true, 'good snapshot stays intact while active');
      assert.equal(fs.existsSync(path.join(snapshot.cwd, 'b.txt')), true);
      return snapshot.path;
    },
    { preferredName },
  );

  await assert.rejects(
    failRun,
    err => err instanceof ToolError && err.code === 'POLICY_DENIED' && /no such subdirectory/.test(err.message),
  );
  const goodPath = await goodRun;
  assert.equal(fs.existsSync(goodPath), false, 'good snapshot removed after its own turn');
});

test('cleanup lock wait is bounded by teardown allowance and leaves contested snapshot locked instead of blocking 15 s', async () => {
  const { dir, git } = repo();
  const { withFileLock } = require('../../src/storage/lock.ts');
  const { createExecutionBudget } = require('../../src/execution/runtime/budget.ts');
  const gitCommonDir = path.resolve(dir, git('rev-parse', '--git-common-dir'));
  const repoKey = crypto.createHash('sha256').update(canonicalPath(gitCommonDir)).digest('hex').slice(0, 12);
  const lockPath = path.join(snapshotRoot(), `${repoKey}.lock`);

  const budget = createExecutionBudget({ totalBudgetMs: 15_000, teardownAllowanceMs: 300 });
  const scope = await collectGitScope('uncommitted', dir);
  let releaseHolder;
  let cleanupDoneAt;
  let snapshotPathCreated;
  let holderPromise;
  try {
    const startCleanupTimer = await withReviewSnapshot(scope, dir, { budget }, async snapshot => {
      assert.ok(snapshot);
      snapshotPathCreated = snapshot.path;
      let lockedReady;
      const ready = new Promise(resolve => {
        lockedReady = resolve;
      });
      holderPromise = withFileLock(
        lockPath,
        async () => {
          lockedReady();
          await new Promise(resolve => {
            releaseHolder = resolve;
          });
        },
        { timeoutMs: 5_000 },
      );
      await ready;
      return Date.now();
    });
    cleanupDoneAt = Date.now();
    const cleanupElapsed = cleanupDoneAt - startCleanupTimer;
    assert.ok(cleanupElapsed < 2_500, `expected teardown-bounded cleanup wait < 2500ms, got ${cleanupElapsed}ms`);
    assert.equal(fs.existsSync(snapshotPathCreated), true, 'contested snapshot left locked for later leftover cleanup');

    // Release the lock and verify a later review in the same server process reclaims it and can reuse its preferred name.
    releaseHolder();
    releaseHolder = undefined;
    await holderPromise;
    holderPromise = undefined;
    const preferredName = path.basename(snapshotPathCreated);
    const reusedPath = await withReviewSnapshot(
      scope,
      dir,
      undefined,
      async snapshot => {
        assert.ok(snapshot);
        assert.equal(snapshot.fallbackWarning, undefined, 'inactive own-pid leftover reclaimed so preferred path is reused');
        return snapshot.path;
      },
      { preferredName },
    );
    assert.equal(reusedPath, snapshotPathCreated);
    assert.equal(fs.existsSync(snapshotPathCreated), false, 'reclaimed snapshot cleaned up after later review');
  } finally {
    budget.dispose();
    releaseHolder?.();
    await holderPromise;
  }
});

test('cleanup Git commands are bounded by remaining teardown allowance and stop when no time is left', async () => {
  const { dir, git } = repo();
  const { createExecutionBudget } = require('../../src/execution/runtime/budget.ts');
  const scope = await collectGitScope('uncommitted', dir);

  // 1. When teardown allowance is exhausted before cleanup begins, no Git cleanup runs and a later review reclaims it.
  let now = 0;
  const expiredTeardown = createExecutionBudget({ totalBudgetMs: 60_000, teardownAllowanceMs: 200, clock: () => now });
  let leftPath;
  try {
    leftPath = await withReviewSnapshot(scope, dir, { budget: expiredTeardown }, async snapshot => {
      assert.ok(snapshot);
      now = 60_100; // Past total deadline: 0 ms teardown remaining.
      return snapshot.path;
    });
    assert.equal(fs.existsSync(leftPath), true, 'snapshot left locked when 0 ms teardown time remained');
  } finally {
    expiredTeardown.dispose();
  }
  await inSnapshot(dir, 'uncommitted', async snapshot => {
    assert.ok(snapshot);
    assert.equal(fs.existsSync(leftPath), false, 'later review reclaimed inactive snapshot left after expired teardown');
  });

  // 2. A slow cleanup Git command (worktree unlock) is cut at the remaining teardown allowance instead of hanging past it.
  const binDir = path.join(tempDir, 'slow-cleanup-bin');
  fs.mkdirSync(binDir, { recursive: true });
  const findRealGit = () => {
    const extensions = process.platform === 'win32' ? ['.exe'] : [''];
    for (const d of (process.env.PATH || '').split(path.delimiter).filter(Boolean)) {
      for (const ext of extensions) {
        const candidate = path.join(d, `git${ext}`);
        if (fs.statSync(candidate, { throwIfNoEntry: false })?.isFile()) return candidate;
      }
    }
    throw new Error('git executable not found on PATH');
  };
  const realGit = findRealGit();
  const wrapperJs = path.join(binDir, 'git-wrapper.cjs');
  fs.writeFileSync(
    wrapperJs,
    [
      "const { spawn } = require('node:child_process');",
      `const realGit = ${JSON.stringify(realGit)};`,
      'const args = process.argv.slice(2);',
      'const run = () => {',
      "  const child = spawn(realGit, args, { stdio: 'inherit', windowsHide: true });",
      "  child.on('exit', (code, signal) => { if (signal) process.kill(process.pid, signal); else process.exit(code ?? 1); });",
      '};',
      "if (args[0] === 'worktree' && args[1] === 'unlock') setTimeout(run, 5000); else run();",
    ].join('\n'),
  );
  if (process.platform === 'win32') {
    fs.writeFileSync(path.join(binDir, 'git.cmd'), '@echo off\r\nnode "%~dp0git-wrapper.cjs" %*\r\n');
  } else {
    const sh = path.join(binDir, 'git');
    fs.writeFileSync(sh, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(wrapperJs)} "$@"\n`);
    fs.chmodSync(sh, 0o755);
  }

  const pathKey = Object.keys(process.env).find(k => k.toLowerCase() === 'path') || 'PATH';
  const savedPath = process.env[pathKey];
  const shortTeardown = createExecutionBudget({ totalBudgetMs: 15_000, teardownAllowanceMs: 400 });
  let slowLeftPath;
  try {
    process.env[pathKey] = `${binDir}${path.delimiter}${savedPath || ''}`;
    const cleanupStart = await withReviewSnapshot(scope, dir, { budget: shortTeardown }, async snapshot => {
      assert.ok(snapshot);
      slowLeftPath = snapshot.path;
      return Date.now();
    });
    const cleanupElapsed = Date.now() - cleanupStart;
    assert.ok(cleanupElapsed < 2_500, `expected cleanup Git command cut at ~400ms teardown, took ${cleanupElapsed}ms`);
    assert.equal(fs.existsSync(slowLeftPath), true, 'snapshot left locked when unlock exceeded teardown allowance');
  } finally {
    process.env[pathKey] = savedPath;
    shortTeardown.dispose();
  }
  await inSnapshot(dir, 'uncommitted', async snapshot => {
    assert.ok(snapshot);
    assert.equal(fs.existsSync(slowLeftPath), false, 'later review reclaimed snapshot after slow teardown cutoff');
  });
  assert.equal((git('worktree', 'list', '--porcelain').match(/^worktree /gm) ?? []).length, 1);
});

test('cleanup shares one wall-clock deadline across lock wait and Git commands even under a frozen clock', async () => {
  const { dir, git } = repo();
  const { withFileLock } = require('../../src/storage/lock.ts');
  const { createExecutionBudget } = require('../../src/execution/runtime/budget.ts');
  const gitCommonDir = path.resolve(dir, git('rev-parse', '--git-common-dir'));
  const repoKey = crypto.createHash('sha256').update(canonicalPath(gitCommonDir)).digest('hex').slice(0, 12);
  const lockPath = path.join(snapshotRoot(), `${repoKey}.lock`);

  const binDir = path.join(tempDir, 'single-deadline-bin');
  fs.mkdirSync(binDir, { recursive: true });
  const unlockMarker = path.join(binDir, 'unlocked.txt');
  const findRealGit = () => {
    const extensions = process.platform === 'win32' ? ['.exe'] : [''];
    for (const d of (process.env.PATH || '').split(path.delimiter).filter(Boolean)) {
      for (const ext of extensions) {
        const candidate = path.join(d, `git${ext}`);
        if (fs.statSync(candidate, { throwIfNoEntry: false })?.isFile()) return candidate;
      }
    }
    throw new Error('git executable not found on PATH');
  };
  const realGit = findRealGit();
  const wrapperJs = path.join(binDir, 'git-wrapper.cjs');
  fs.writeFileSync(
    wrapperJs,
    [
      "const { spawn } = require('node:child_process');",
      "const fs = require('node:fs');",
      `const realGit = ${JSON.stringify(realGit)};`,
      `const unlockMarker = ${JSON.stringify(unlockMarker)};`,
      'const args = process.argv.slice(2);',
      'const run = () => {',
      "  const child = spawn(realGit, args, { stdio: 'inherit', windowsHide: true });",
      "  child.on('exit', (code, signal) => {",
      "    if (!signal && code === 0 && args[0] === 'worktree' && args[1] === 'unlock') fs.writeFileSync(unlockMarker, '1');",
      '    if (signal) process.kill(process.pid, signal); else process.exit(code ?? 1);',
      '  });',
      '};',
      "if (args[0] === 'worktree' && args[1] === 'unlock') setTimeout(run, 1500); else run();",
    ].join('\n'),
  );
  if (process.platform === 'win32') {
    fs.writeFileSync(path.join(binDir, 'git.cmd'), '@echo off\r\nnode "%~dp0git-wrapper.cjs" %*\r\n');
  } else {
    const sh = path.join(binDir, 'git');
    fs.writeFileSync(sh, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(wrapperJs)} "$@"\n`);
    fs.chmodSync(sh, 0o755);
  }

  const scope = await collectGitScope('uncommitted', dir);
  const frozenBudget = createExecutionBudget({ totalBudgetMs: 15_000, teardownAllowanceMs: 1_000, clock: () => 0 });
  const pathKey = Object.keys(process.env).find(k => k.toLowerCase() === 'path') || 'PATH';
  const savedPath = process.env[pathKey];
  let holderPromise;
  let leftPath;
  try {
    process.env[pathKey] = `${binDir}${path.delimiter}${savedPath || ''}`;
    await withReviewSnapshot(scope, dir, { budget: frozenBudget }, async snapshot => {
      assert.ok(snapshot);
      leftPath = snapshot.path;
      let lockedReady;
      const ready = new Promise(resolve => {
        lockedReady = resolve;
      });
      holderPromise = withFileLock(
        lockPath,
        async () => {
          lockedReady();
          await new Promise(resolve => setTimeout(resolve, 700));
        },
        { timeoutMs: 5_000 },
      );
      await ready;
    });
    assert.equal(fs.existsSync(unlockMarker), false, 'unlock had only the ~300ms remaining after the 700ms lock wait');
    assert.equal(fs.existsSync(leftPath), true, 'snapshot stays locked when remaining teardown budget runs out');
  } finally {
    process.env[pathKey] = savedPath;
    frozenBudget.dispose();
    await holderPromise;
  }
  await inSnapshot(dir, 'uncommitted', async snapshot => {
    assert.ok(snapshot);
    assert.equal(fs.existsSync(leftPath), false, 'later review reclaims the left-locked snapshot');
  });
});

test('leftover removal propagates cancellation before deleting unregistered directories', async () => {
  const { dir, git } = repo();
  let deadPid = 999999;
  for (;;) {
    try {
      process.kill(deadPid, 0);
      deadPid += 1;
    } catch (err) {
      if (err.code === 'ESRCH') break;
      deadPid += 1;
    }
  }
  const key = crypto.createHash('sha256').update(canonicalPath(dir)).digest('hex').slice(0, 12);
  const deadName = `${key}-deadcanc`;
  const deadDir = path.join(snapshotRoot(), deadName);
  const deadRef = `refs/coagent8/review/${deadName}`;
  fs.writeFileSync(`${deadDir}.owner`, JSON.stringify({ pid: deadPid, token: 'deadcanc', workspaceKey: key }));
  git('update-ref', deadRef, 'HEAD');
  git('worktree', 'add', '--detach', deadDir, 'HEAD');
  git('worktree', 'lock', '--reason', `CoAgent8 review snapshot, pid ${deadPid}, token deadcanc`, deadDir);

  const binDir = path.join(tempDir, 'cancel-leftover-bin');
  fs.mkdirSync(binDir, { recursive: true });
  const unlockStarted = path.join(binDir, 'unlock-started.txt');
  const findRealGit = () => {
    const extensions = process.platform === 'win32' ? ['.exe'] : [''];
    for (const d of (process.env.PATH || '').split(path.delimiter).filter(Boolean)) {
      for (const ext of extensions) {
        const candidate = path.join(d, `git${ext}`);
        if (fs.statSync(candidate, { throwIfNoEntry: false })?.isFile()) return candidate;
      }
    }
    throw new Error('git executable not found on PATH');
  };
  const realGit = findRealGit();
  const wrapperJs = path.join(binDir, 'git-wrapper.cjs');
  fs.writeFileSync(
    wrapperJs,
    [
      "const { spawn } = require('node:child_process');",
      "const fs = require('node:fs');",
      `const realGit = ${JSON.stringify(realGit)};`,
      `const unlockStarted = ${JSON.stringify(unlockStarted)};`,
      'const args = process.argv.slice(2);',
      'const run = () => {',
      "  const child = spawn(realGit, args, { stdio: 'inherit', windowsHide: true });",
      "  child.on('exit', (code, signal) => { if (signal) process.kill(process.pid, signal); else process.exit(code ?? 1); });",
      '};',
      "if (args[0] === 'worktree' && args[1] === 'unlock') { fs.writeFileSync(unlockStarted, '1'); setTimeout(run, 5000); } else run();",
    ].join('\n'),
  );
  if (process.platform === 'win32') {
    fs.writeFileSync(path.join(binDir, 'git.cmd'), '@echo off\r\nnode "%~dp0git-wrapper.cjs" %*\r\n');
  } else {
    const sh = path.join(binDir, 'git');
    fs.writeFileSync(sh, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(wrapperJs)} "$@"\n`);
    fs.chmodSync(sh, 0o755);
  }

  const scope = await collectGitScope('uncommitted', dir);
  const controller = new AbortController();
  const pathKey = Object.keys(process.env).find(k => k.toLowerCase() === 'path') || 'PATH';
  const savedPath = process.env[pathKey];
  try {
    process.env[pathKey] = `${binDir}${path.delimiter}${savedPath || ''}`;
    const call = withReviewSnapshot(scope, dir, { abortSignal: controller.signal }, async () => {});
    const deadline = Date.now() + 10_000;
    while (!fs.existsSync(unlockStarted) && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    assert.equal(fs.existsSync(unlockStarted), true, 'leftover unlock started before abort');
    controller.abort();
    await assert.rejects(call, err => err instanceof ToolError && err.code === 'ABORTED');
    assert.equal(fs.existsSync(deadDir), true, 'snapshot directory was not deleted after cancellation');
    assert.equal(fs.existsSync(`${deadDir}.owner`), true, 'ownership marker kept when leftover removal cancelled');
  } finally {
    process.env[pathKey] = savedPath;
    fs.rmSync(`${deadDir}.owner`, { force: true });
    try {
      git('worktree', 'unlock', deadDir);
    } catch {
      /* ignore */
    }
    fs.rmSync(deadDir, { recursive: true, force: true });
    try {
      git('worktree', 'prune');
    } catch {
      /* ignore */
    }
    try {
      git('update-ref', '-d', deadRef);
    } catch {
      /* ignore */
    }
  }
});

test('incomplete foreign registry entry does not block marked leftover cleanup including interrupted registrations', async () => {
  const { dir, git } = repo();
  const dead = spawnSync(process.execPath, ['-e', 'process.exit(0)'], { windowsHide: true });
  const deadPid = dead.pid;
  assert.ok(Number.isSafeInteger(deadPid) && deadPid > 0);

  const gitCommonDir = path.resolve(dir, git('rev-parse', '--git-common-dir'));
  const key = crypto.createHash('sha256').update(canonicalPath(dir)).digest('hex').slice(0, 12);
  const unmarkedName = `${key}-keep0001`;
  const unmarkedDir = path.join(snapshotRoot(), unmarkedName);
  const unmarkedRef = `refs/coagent8/review/${unmarkedName}`;
  const brokenForeignAdmin = path.join(gitCommonDir, 'worktrees', 'broken-foreign');
  fs.mkdirSync(unmarkedDir, { recursive: true });
  fs.writeFileSync(path.join(unmarkedDir, 'marker.txt'), 'live');
  git('update-ref', unmarkedRef, 'HEAD');
  fs.mkdirSync(brokenForeignAdmin, { recursive: true });
  fs.writeFileSync(path.join(brokenForeignAdmin, 'gitdir'), '');

  // Marked interrupted registration: admin dir has `initializing` lock and no `gitdir` file.
  const initName = `${key}-init0001`;
  const initDir = path.join(snapshotRoot(), initName);
  const initRef = `refs/coagent8/review/${initName}`;
  const initAdmin = path.join(gitCommonDir, 'worktrees', initName);
  fs.writeFileSync(`${initDir}.owner`, JSON.stringify({ pid: deadPid, token: 'init0001', workspaceKey: key }));
  fs.mkdirSync(initDir, { recursive: true });
  fs.writeFileSync(path.join(initDir, 'partial.txt'), 'partial');
  fs.mkdirSync(initAdmin, { recursive: true });
  fs.writeFileSync(path.join(initAdmin, 'locked'), 'initializing\n');
  git('update-ref', initRef, 'HEAD');

  try {
    fs.writeFileSync(path.join(dir, 'a.txt'), 'marker cleanup check\n');
    const scope = await collectGitScope('uncommitted', dir);
    const ownPath = await withReviewSnapshot(scope, dir, undefined, async snapshot => {
      assert.ok(snapshot);
      assert.equal(fs.existsSync(brokenForeignAdmin), true, 'incomplete foreign registry entry untouched');
      assert.equal(fs.existsSync(unmarkedDir), true, 'unmarked directory untouched');
      assert.ok(git('for-each-ref', unmarkedRef).includes(unmarkedRef), 'unmarked ref untouched');
      assert.equal(fs.existsSync(initAdmin), false, 'marked interrupted admin directory removed');
      assert.equal(fs.existsSync(initDir), false, 'marked interrupted snapshot directory removed');
      assert.equal(fs.existsSync(`${initDir}.owner`), false, 'marked interrupted ownership marker removed last');
      assert.equal(git('for-each-ref', initRef), '', 'marked interrupted ref removed');
      return snapshot.path;
    });
    assert.equal(fs.existsSync(ownPath), false);
    assert.equal(fs.existsSync(`${ownPath}.owner`), false);
  } finally {
    fs.rmSync(brokenForeignAdmin, { recursive: true, force: true });
    fs.rmSync(initAdmin, { recursive: true, force: true });
    fs.rmSync(initDir, { recursive: true, force: true });
    fs.rmSync(`${initDir}.owner`, { force: true });
    fs.rmSync(unmarkedDir, { recursive: true, force: true });
    try {
      git('update-ref', '-d', initRef);
    } catch {
      /* ignore */
    }
    try {
      git('update-ref', '-d', unmarkedRef);
    } catch {
      /* ignore */
    }
  }
});

test('cancelled fallback checkout leaving initializing lock is reclaimed by the next review via ownership marker', async () => {
  const { dir, git } = repo();
  fs.writeFileSync(path.join(dir, 'a.txt'), 'fallback cancel\n');
  const gitCommonDir = path.resolve(dir, git('rev-parse', '--git-common-dir'));

  const binDir = path.join(tempDir, 'fallback-cancel-bin');
  fs.mkdirSync(binDir, { recursive: true });
  const initWrittenFlag = path.join(binDir, 'init-written.txt');
  const findRealGit = () => {
    const extensions = process.platform === 'win32' ? ['.exe'] : [''];
    for (const d of (process.env.PATH || '').split(path.delimiter).filter(Boolean)) {
      for (const ext of extensions) {
        const candidate = path.join(d, `git${ext}`);
        if (fs.statSync(candidate, { throwIfNoEntry: false })?.isFile()) return candidate;
      }
    }
    throw new Error('git executable not found on PATH');
  };
  const realGit = findRealGit();
  const wrapperJs = path.join(binDir, 'git-wrapper.cjs');
  fs.writeFileSync(
    wrapperJs,
    [
      "const { spawn } = require('node:child_process');",
      "const fs = require('node:fs');",
      "const path = require('node:path');",
      `const realGit = ${JSON.stringify(realGit)};`,
      `const gitCommonDir = ${JSON.stringify(gitCommonDir)};`,
      `const initWrittenFlag = ${JSON.stringify(initWrittenFlag)};`,
      'const args = process.argv.slice(2);',
      "if (args.includes('worktree') && args.includes('add') && args.includes('--reason')) {",
      '  process.stderr.write("error: unknown option `reason\'\\nusage: git worktree add [-f] [--detach] [--lock] <path> [<commit-ish>]\\n");',
      '  process.exit(129);',
      '}',
      "if (args.includes('worktree') && args.includes('add') && !args.includes('--reason')) {",
      '  const target = args[args.length - 2];',
      '  const admin = path.join(gitCommonDir, "worktrees", path.basename(target));',
      '  fs.mkdirSync(admin, { recursive: true });',
      '  fs.writeFileSync(path.join(admin, "locked"), "initializing\\n");',
      '  fs.mkdirSync(target, { recursive: true });',
      '  fs.writeFileSync(initWrittenFlag, target);',
      '  setTimeout(() => process.exit(1), 5000);',
      '} else {',
      "  const child = spawn(realGit, args, { stdio: 'inherit', windowsHide: true });",
      "  child.on('exit', (code, signal) => { if (signal) process.kill(process.pid, signal); else process.exit(code ?? 1); });",
      '}',
    ].join('\n'),
  );
  if (process.platform === 'win32') {
    fs.writeFileSync(path.join(binDir, 'git.cmd'), '@echo off\r\nnode "%~dp0git-wrapper.cjs" %*\r\n');
  } else {
    const sh = path.join(binDir, 'git');
    fs.writeFileSync(sh, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(wrapperJs)} "$@"\n`);
    fs.chmodSync(sh, 0o755);
  }

  const { createExecutionBudget } = require('../../src/execution/runtime/budget.ts');
  const scope = await collectGitScope('uncommitted', dir);
  const controller = new AbortController();
  const budget = createExecutionBudget({ totalBudgetMs: 15_000, teardownAllowanceMs: 0, parentSignal: controller.signal });
  const pathKey = Object.keys(process.env).find(k => k.toLowerCase() === 'path') || 'PATH';
  const savedPath = process.env[pathKey];
  let abortedTarget;
  try {
    process.env[pathKey] = `${binDir}${path.delimiter}${savedPath || ''}`;
    const call = withReviewSnapshot(scope, dir, { abortSignal: controller.signal, budget }, async () => {});
    const deadline = Date.now() + 10_000;
    while (!fs.existsSync(initWrittenFlag) && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    assert.equal(fs.existsSync(initWrittenFlag), true);
    abortedTarget = fs.readFileSync(initWrittenFlag, 'utf8');
    controller.abort();
    await assert.rejects(call, err => err instanceof ToolError && err.code === 'ABORTED');
    assert.equal(fs.existsSync(`${abortedTarget}.owner`), true, 'ownership marker kept for next review');
    assert.equal(
      fs.existsSync(path.join(gitCommonDir, 'worktrees', path.basename(abortedTarget), 'locked')),
      true,
      'Git initializing lock left behind on immediate abort',
    );
  } finally {
    process.env[pathKey] = savedPath;
    budget.dispose();
  }

  await inSnapshot(dir, 'uncommitted', async snapshot => {
    assert.ok(snapshot);
    assert.equal(fs.existsSync(abortedTarget), false, 'next review reclaimed aborted directory');
    assert.equal(fs.existsSync(`${abortedTarget}.owner`), false, 'next review removed ownership marker');
    assert.equal(
      fs.existsSync(path.join(gitCommonDir, 'worktrees', path.basename(abortedTarget))),
      false,
      'next review removed initializing admin directory',
    );
  });
});

test('creates snapshot already locked with reason and falls back only when --reason is unsupported', async () => {
  const { dir } = repo();
  fs.writeFileSync(path.join(dir, 'a.txt'), 'lock-on-add\n');

  const binDir = path.join(tempDir, 'add-lock-bin');
  fs.mkdirSync(binDir, { recursive: true });
  const logFile = path.join(binDir, 'git-calls.log');
  const rejectReasonFlag = path.join(binDir, 'reject-reason.flag');
  const findRealGit = () => {
    const extensions = process.platform === 'win32' ? ['.exe'] : [''];
    for (const d of (process.env.PATH || '').split(path.delimiter).filter(Boolean)) {
      for (const ext of extensions) {
        const candidate = path.join(d, `git${ext}`);
        if (fs.statSync(candidate, { throwIfNoEntry: false })?.isFile()) return candidate;
      }
    }
    throw new Error('git executable not found on PATH');
  };
  const realGit = findRealGit();
  const wrapperJs = path.join(binDir, 'git-wrapper.cjs');
  fs.writeFileSync(
    wrapperJs,
    [
      "const { spawn } = require('node:child_process');",
      "const fs = require('node:fs');",
      `const realGit = ${JSON.stringify(realGit)};`,
      `const logFile = ${JSON.stringify(logFile)};`,
      `const rejectReasonFlag = ${JSON.stringify(rejectReasonFlag)};`,
      'const args = process.argv.slice(2);',
      "fs.appendFileSync(logFile, JSON.stringify(args) + '\\n');",
      "if (fs.existsSync(rejectReasonFlag) && args.includes('worktree') && args.includes('add') && args.includes('--reason')) {",
      '  process.stderr.write("error: unknown option `reason\'\\nusage: git worktree add [-f] [--detach] [--lock] <path> [<commit-ish>]\\n");',
      '  process.exit(129);',
      '}',
      "const child = spawn(realGit, args, { stdio: 'inherit', windowsHide: true });",
      "child.on('exit', (code, signal) => { if (signal) process.kill(process.pid, signal); else process.exit(code ?? 1); });",
    ].join('\n'),
  );
  if (process.platform === 'win32') {
    fs.writeFileSync(path.join(binDir, 'git.cmd'), '@echo off\r\nnode "%~dp0git-wrapper.cjs" %*\r\n');
  } else {
    const sh = path.join(binDir, 'git');
    fs.writeFileSync(sh, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(wrapperJs)} "$@"\n`);
    fs.chmodSync(sh, 0o755);
  }

  const pathKey = Object.keys(process.env).find(k => k.toLowerCase() === 'path') || 'PATH';
  const savedPath = process.env[pathKey];
  try {
    process.env[pathKey] = `${binDir}${path.delimiter}${savedPath || ''}`;

    // 1. Modern Git creates and locks in one command with no separate worktree lock call.
    const firstPath = await inSnapshot(dir, 'uncommitted', async snapshot => {
      assert.ok(snapshot);
      return snapshot.path;
    });
    assert.equal(fs.existsSync(firstPath), false);
    const firstCalls = fs
      .readFileSync(logFile, 'utf8')
      .trim()
      .split(/\r?\n/)
      .map(line => JSON.parse(line));
    assert.ok(
      firstCalls.some(args => args.includes('worktree') && args.includes('add') && args.includes('--lock') && args.includes('--reason')),
      'worktree add passed --lock --reason directly',
    );
    assert.equal(
      firstCalls.some(args => args[0] === 'worktree' && args[1] === 'lock'),
      false,
      'no separate worktree lock call needed when worktree add accepts --reason',
    );

    // 2. When --reason is rejected by an older Git, falls back to add then lock.
    fs.writeFileSync(logFile, '');
    fs.writeFileSync(rejectReasonFlag, '1');
    const secondPath = await inSnapshot(dir, 'uncommitted', async snapshot => {
      assert.ok(snapshot);
      return snapshot.path;
    });
    assert.equal(fs.existsSync(secondPath), false);
    const secondCalls = fs
      .readFileSync(logFile, 'utf8')
      .trim()
      .split(/\r?\n/)
      .map(line => JSON.parse(line));
    assert.ok(
      secondCalls.some(args => args.includes('worktree') && args.includes('add') && !args.includes('--reason')),
      'retried worktree add without --reason after option rejection',
    );
    assert.ok(
      secondCalls.some(args => args[0] === 'worktree' && args[1] === 'lock' && args.includes('--reason')),
      'locked worktree separately after fallback worktree add',
    );
  } finally {
    process.env[pathKey] = savedPath;
  }
});

test('skips directory deletion after Git removal failure when cleanup allowance is exhausted', async () => {
  const { dir } = repo();
  const { createExecutionBudget } = require('../../src/execution/runtime/budget.ts');
  const scope = await collectGitScope('uncommitted', dir);

  const binDir = path.join(tempDir, 'slow-rm-bin');
  fs.mkdirSync(binDir, { recursive: true });
  const findRealGit = () => {
    const extensions = process.platform === 'win32' ? ['.exe'] : [''];
    for (const d of (process.env.PATH || '').split(path.delimiter).filter(Boolean)) {
      for (const ext of extensions) {
        const candidate = path.join(d, `git${ext}`);
        if (fs.statSync(candidate, { throwIfNoEntry: false })?.isFile()) return candidate;
      }
    }
    throw new Error('git executable not found on PATH');
  };
  const realGit = findRealGit();
  const wrapperJs = path.join(binDir, 'git-wrapper.cjs');
  fs.writeFileSync(
    wrapperJs,
    [
      "const { spawn } = require('node:child_process');",
      `const realGit = ${JSON.stringify(realGit)};`,
      'const args = process.argv.slice(2);',
      "if (args[0] === 'worktree' && args[1] === 'remove') {",
      "  setTimeout(() => { process.stderr.write('fatal: simulated removal failure\\n'); process.exit(1); }, 450);",
      '} else {',
      "  const child = spawn(realGit, args, { stdio: 'inherit', windowsHide: true });",
      "  child.on('exit', (code, signal) => { if (signal) process.kill(process.pid, signal); else process.exit(code ?? 1); });",
      '}',
    ].join('\n'),
  );
  if (process.platform === 'win32') {
    fs.writeFileSync(path.join(binDir, 'git.cmd'), '@echo off\r\nnode "%~dp0git-wrapper.cjs" %*\r\n');
  } else {
    const sh = path.join(binDir, 'git');
    fs.writeFileSync(sh, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(wrapperJs)} "$@"\n`);
    fs.chmodSync(sh, 0o755);
  }

  const pathKey = Object.keys(process.env).find(k => k.toLowerCase() === 'path') || 'PATH';
  const savedPath = process.env[pathKey];
  const budget = createExecutionBudget({ totalBudgetMs: 15_000, teardownAllowanceMs: 350 });
  let leftPath;
  try {
    process.env[pathKey] = `${binDir}${path.delimiter}${savedPath || ''}`;
    leftPath = await withReviewSnapshot(scope, dir, { budget }, async snapshot => {
      assert.ok(snapshot);
      return snapshot.path;
    });
    assert.equal(fs.existsSync(leftPath), true, 'directory deletion skipped once cleanup allowance ran out');
  } finally {
    process.env[pathKey] = savedPath;
    budget.dispose();
  }
  await inSnapshot(dir, 'uncommitted', async snapshot => {
    assert.ok(snapshot);
    assert.equal(fs.existsSync(leftPath), false, 'later review reclaimed leftover directory');
  });
});

test('cleanup deadline uses monotonic time even when Date.now rolls back or caller cancels', async () => {
  const { dir } = repo();
  const { createExecutionBudget } = require('../../src/execution/runtime/budget.ts');
  const scope = await collectGitScope('uncommitted', dir);

  const binDir = path.join(tempDir, 'monotonic-cleanup-bin');
  fs.mkdirSync(binDir, { recursive: true });
  const unlockMarker = path.join(binDir, 'unlocked.txt');
  const findRealGit = () => {
    const extensions = process.platform === 'win32' ? ['.exe'] : [''];
    for (const d of (process.env.PATH || '').split(path.delimiter).filter(Boolean)) {
      for (const ext of extensions) {
        const candidate = path.join(d, `git${ext}`);
        if (fs.statSync(candidate, { throwIfNoEntry: false })?.isFile()) return candidate;
      }
    }
    throw new Error('git executable not found on PATH');
  };
  const realGit = findRealGit();
  const wrapperJs = path.join(binDir, 'git-wrapper.cjs');
  fs.writeFileSync(
    wrapperJs,
    [
      "const { spawn } = require('node:child_process');",
      "const fs = require('node:fs');",
      `const realGit = ${JSON.stringify(realGit)};`,
      `const unlockMarker = ${JSON.stringify(unlockMarker)};`,
      'const args = process.argv.slice(2);',
      'const run = () => {',
      "  const child = spawn(realGit, args, { stdio: 'inherit', windowsHide: true });",
      "  child.on('exit', (code, signal) => {",
      "    if (!signal && code === 0 && args[0] === 'worktree' && args[1] === 'unlock') fs.writeFileSync(unlockMarker, '1');",
      '    if (signal) process.kill(process.pid, signal); else process.exit(code ?? 1);',
      '  });',
      '};',
      "if (args[0] === 'worktree' && args[1] === 'unlock') setTimeout(run, 4000); else run();",
    ].join('\n'),
  );
  if (process.platform === 'win32') {
    fs.writeFileSync(path.join(binDir, 'git.cmd'), '@echo off\r\nnode "%~dp0git-wrapper.cjs" %*\r\n');
  } else {
    const sh = path.join(binDir, 'git');
    fs.writeFileSync(sh, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(wrapperJs)} "$@"\n`);
    fs.chmodSync(sh, 0o755);
  }

  const pathKey = Object.keys(process.env).find(k => k.toLowerCase() === 'path') || 'PATH';
  const savedPath = process.env[pathKey];

  // 1. Date.now() stepped backward during cleanup cannot extend the monotonic deadline.
  const originalDateNow = Date.now;
  let clockOffsetMs = 0;
  Date.now = () => originalDateNow() + clockOffsetMs;
  const rollbackBudget = createExecutionBudget({ totalBudgetMs: 15_000, teardownAllowanceMs: 300 });
  let rollbackLeftPath;
  try {
    process.env[pathKey] = `${binDir}${path.delimiter}${savedPath || ''}`;
    let cleanupStartedPerf;
    rollbackLeftPath = await withReviewSnapshot(scope, dir, { budget: rollbackBudget }, async snapshot => {
      assert.ok(snapshot);
      clockOffsetMs = -60_000;
      cleanupStartedPerf = performance.now();
      return snapshot.path;
    });
    const elapsedMs = performance.now() - cleanupStartedPerf;
    assert.ok(elapsedMs < 2_500, `monotonic cleanup stopped despite Date.now rollback (took ${Math.round(elapsedMs)}ms)`);
    assert.equal(fs.existsSync(unlockMarker), false);
    assert.equal(fs.existsSync(rollbackLeftPath), true);
  } finally {
    Date.now = originalDateNow;
    process.env[pathKey] = savedPath;
    rollbackBudget.dispose();
  }
  await inSnapshot(dir, 'uncommitted', async snapshot => {
    assert.ok(snapshot);
    assert.equal(fs.existsSync(rollbackLeftPath), false, 'later review reclaimed rolled-back snapshot');
  });

  // 2. After caller cancellation, cleanup still honors the budget's monotonic clock.
  let fakeNow = 0;
  const controller = new AbortController();
  const cancelBudget = createExecutionBudget({
    totalBudgetMs: 15_000,
    teardownAllowanceMs: 400,
    clock: () => fakeNow,
    parentSignal: controller.signal,
  });
  let cancelLeftPath;
  try {
    process.env[pathKey] = `${binDir}${path.delimiter}${savedPath || ''}`;
    cancelLeftPath = await withReviewSnapshot(scope, dir, { abortSignal: controller.signal, budget: cancelBudget }, async snapshot => {
      assert.ok(snapshot);
      controller.abort();
      fakeNow = 15_100;
      return snapshot.path;
    });
    assert.equal(fs.existsSync(unlockMarker), false, 'caller-aborted cleanup stopped when budget clock expired');
    assert.equal(fs.existsSync(cancelLeftPath), true, 'snapshot left for later leftover cleanup when post-cancel budget expired');
  } finally {
    process.env[pathKey] = savedPath;
    cancelBudget.dispose();
  }
  await inSnapshot(dir, 'uncommitted', async snapshot => {
    assert.ok(snapshot);
    assert.equal(fs.existsSync(cancelLeftPath), false, 'later review reclaimed post-cancel snapshot');
  });
});

test('slow fallback directory removal runs off the repository lock and does not block cleanup deadline', async () => {
  const { dir, git } = repo();
  const { withFileLock } = require('../../src/storage/lock.ts');
  const { createExecutionBudget } = require('../../src/execution/runtime/budget.ts');
  const gitCommonDir = path.resolve(dir, git('rev-parse', '--git-common-dir'));
  const repoKey = crypto.createHash('sha256').update(canonicalPath(gitCommonDir)).digest('hex').slice(0, 12);
  const repoLockPath = path.join(snapshotRoot(), `${repoKey}.lock`);

  const binDir = path.join(tempDir, 'offlock-rm-bin');
  fs.mkdirSync(binDir, { recursive: true });
  const findRealGit = () => {
    const extensions = process.platform === 'win32' ? ['.exe'] : [''];
    for (const d of (process.env.PATH || '').split(path.delimiter).filter(Boolean)) {
      for (const ext of extensions) {
        const candidate = path.join(d, `git${ext}`);
        if (fs.statSync(candidate, { throwIfNoEntry: false })?.isFile()) return candidate;
      }
    }
    throw new Error('git executable not found on PATH');
  };
  const realGit = findRealGit();
  const wrapperJs = path.join(binDir, 'git-wrapper.cjs');
  fs.writeFileSync(
    wrapperJs,
    [
      "const { spawn } = require('node:child_process');",
      `const realGit = ${JSON.stringify(realGit)};`,
      'const args = process.argv.slice(2);',
      "if (args[0] === 'worktree' && args[1] === 'remove') {",
      "  process.stderr.write('fatal: simulated removal failure\\n');",
      '  process.exit(1);',
      '} else {',
      "  const child = spawn(realGit, args, { stdio: 'inherit', windowsHide: true });",
      "  child.on('exit', (code, signal) => { if (signal) process.kill(process.pid, signal); else process.exit(code ?? 1); });",
      '}',
    ].join('\n'),
  );
  if (process.platform === 'win32') {
    fs.writeFileSync(path.join(binDir, 'git.cmd'), '@echo off\r\nnode "%~dp0git-wrapper.cjs" %*\r\n');
  } else {
    const sh = path.join(binDir, 'git');
    fs.writeFileSync(sh, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(wrapperJs)} "$@"\n`);
    fs.chmodSync(sh, 0o755);
  }

  let slowTarget;
  let releaseSlowRm;
  const slowRmGate = new Promise(resolve => {
    releaseSlowRm = resolve;
  });
  let slowRmStarted = false;
  const originalPromisesRm = fs.promises.rm.bind(fs.promises);
  fs.promises.rm = async (targetPath, options) => {
    if (slowTarget && path.resolve(String(targetPath)) === path.resolve(slowTarget)) {
      slowRmStarted = true;
      await slowRmGate;
    }
    return originalPromisesRm(targetPath, options);
  };

  const controller = new AbortController();
  const budget = createExecutionBudget({ totalBudgetMs: 15_000, teardownAllowanceMs: 1_500, parentSignal: controller.signal });
  const scope = await collectGitScope('uncommitted', dir);
  const pathKey = Object.keys(process.env).find(k => k.toLowerCase() === 'path') || 'PATH';
  const savedPath = process.env[pathKey];
  try {
    process.env[pathKey] = `${binDir}${path.delimiter}${savedPath || ''}`;
    let cleanupStart;
    await withReviewSnapshot(scope, dir, { abortSignal: controller.signal, budget }, async snapshot => {
      assert.ok(snapshot);
      slowTarget = snapshot.path;
      controller.abort();
      cleanupStart = performance.now();
    });
    const cleanupElapsed = performance.now() - cleanupStart;
    assert.ok(
      cleanupElapsed < 4_000,
      `cancelled cleanup returned at deadline without awaiting slow rm (took ${Math.round(cleanupElapsed)}ms)`,
    );
    assert.equal(slowRmStarted, true, 'fallback directory removal started in the background');
    assert.equal(fs.existsSync(`${slowTarget}.owner`), true, 'ownership marker kept while background rm is pending');

    let repoLockFree = false;
    await withFileLock(
      repoLockPath,
      async () => {
        repoLockFree = true;
      },
      { timeoutMs: 500 },
    );
    assert.equal(repoLockFree, true, 'repository lock released before waiting on slow directory deletion');

    releaseSlowRm();
    const waitDeadline = Date.now() + 5_000;
    while (fs.existsSync(`${slowTarget}.owner`) && Date.now() < waitDeadline) {
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    assert.equal(fs.existsSync(slowTarget), false, 'background rm finished deleting the directory');
    assert.equal(fs.existsSync(`${slowTarget}.owner`), false, 'ownership marker removed after background directory deletion completed');
  } finally {
    releaseSlowRm?.();
    fs.promises.rm = originalPromisesRm;
    process.env[pathKey] = savedPath;
    budget.dispose();
  }
});

test('active token stays reserved until background removal and marker cleanup complete, even after error', async () => {
  const { dir, git } = repo();
  const { createExecutionBudget } = require('../../src/execution/runtime/budget.ts');
  const scope = await collectGitScope('uncommitted', dir);

  const binDir = path.join(tempDir, 'bg-token-bin');
  fs.mkdirSync(binDir, { recursive: true });
  const findRealGit = () => {
    const extensions = process.platform === 'win32' ? ['.exe'] : [''];
    for (const d of (process.env.PATH || '').split(path.delimiter).filter(Boolean)) {
      for (const ext of extensions) {
        const candidate = path.join(d, `git${ext}`);
        if (fs.statSync(candidate, { throwIfNoEntry: false })?.isFile()) return candidate;
      }
    }
    throw new Error('git executable not found on PATH');
  };
  const realGit = findRealGit();
  const wrapperJs = path.join(binDir, 'git-wrapper.cjs');
  fs.writeFileSync(
    wrapperJs,
    [
      "const { spawn } = require('node:child_process');",
      `const realGit = ${JSON.stringify(realGit)};`,
      'const args = process.argv.slice(2);',
      "if (args[0] === 'worktree' && args[1] === 'remove') {",
      "  process.stderr.write('fatal: simulated removal failure\\n');",
      '  process.exit(1);',
      '} else {',
      "  const child = spawn(realGit, args, { stdio: 'inherit', windowsHide: true });",
      "  child.on('exit', (code, signal) => { if (signal) process.kill(process.pid, signal); else process.exit(code ?? 1); });",
      '}',
    ].join('\n'),
  );
  if (process.platform === 'win32') {
    fs.writeFileSync(path.join(binDir, 'git.cmd'), '@echo off\r\nnode "%~dp0git-wrapper.cjs" %*\r\n');
  } else {
    const sh = path.join(binDir, 'git');
    fs.writeFileSync(sh, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(wrapperJs)} "$@"\n`);
    fs.chmodSync(sh, 0o755);
  }

  let trackedTarget;
  let mode = 'slow';
  let slowRmCalls = 0;
  let releaseSlowRm;
  const slowRmGate = new Promise(resolve => {
    releaseSlowRm = resolve;
  });
  let notifyRejected;
  const rejectedDone = new Promise(resolve => {
    notifyRejected = resolve;
  });
  const originalPromisesRm = fs.promises.rm.bind(fs.promises);
  fs.promises.rm = async (targetPath, options) => {
    if (trackedTarget && path.resolve(String(targetPath)) === path.resolve(trackedTarget)) {
      slowRmCalls += 1;
      if (mode === 'slow') {
        await slowRmGate;
      } else if (mode === 'reject') {
        mode = 'pass';
        setTimeout(notifyRejected, 20);
        throw new Error('simulated background rm failure');
      }
    }
    return originalPromisesRm(targetPath, options);
  };

  const pathKey = Object.keys(process.env).find(k => k.toLowerCase() === 'path') || 'PATH';
  const savedPath = process.env[pathKey];
  const budget1 = createExecutionBudget({ totalBudgetMs: 15_000, teardownAllowanceMs: 1_500 });
  let slowPath;
  let failPath;
  try {
    process.env[pathKey] = `${binDir}${path.delimiter}${savedPath || ''}`;

    // 1. Slow background removal keeps token active so another review neither reclaims nor reuses it yet.
    slowPath = await withReviewSnapshot(scope, dir, { budget: budget1 }, async snapshot => {
      assert.ok(snapshot);
      trackedTarget = snapshot.path;
      return snapshot.path;
    });
    assert.equal(slowRmCalls, 1);

    const secondPath = await withReviewSnapshot(
      scope,
      dir,
      undefined,
      async second => {
        assert.ok(second);
        assert.notEqual(second.path, slowPath, 'later review must not reuse path while background deletion runs');
        assert.ok(second.fallbackWarning);
        assert.equal(slowRmCalls, 1, 'later review must not reclaim allocation while background deletion runs');
        assert.equal(fs.existsSync(`${slowPath}.owner`), true);
        return second.path;
      },
      { preferredName: path.basename(slowPath) },
    );
    assert.equal(fs.existsSync(secondPath), false);

    releaseSlowRm();
    const waitDeadline = Date.now() + 5_000;
    while (fs.existsSync(`${slowPath}.owner`) && Date.now() < waitDeadline) {
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    assert.equal(fs.existsSync(slowPath), false);
    assert.equal(fs.existsSync(`${slowPath}.owner`), false);

    // 2. When background removal fails after deadline, token is released on failure and next review reclaims it.
    let releaseFailGate;
    const failGate = new Promise(resolve => {
      releaseFailGate = resolve;
    });
    const budget2 = createExecutionBudget({ totalBudgetMs: 15_000, teardownAllowanceMs: 1_500 });
    fs.promises.rm = async (targetPath, options) => {
      if (trackedTarget && path.resolve(String(targetPath)) === path.resolve(trackedTarget) && mode === 'reject-after-wait') {
        await failGate;
        mode = 'pass';
        setTimeout(notifyRejected, 20);
        throw new Error('simulated async rm failure');
      }
      return originalPromisesRm(targetPath, options);
    };
    try {
      failPath = await withReviewSnapshot(scope, dir, { budget: budget2 }, async snapshot => {
        assert.ok(snapshot);
        trackedTarget = snapshot.path;
        mode = 'reject-after-wait';
        return snapshot.path;
      });
    } finally {
      budget2.dispose();
    }
    assert.equal(fs.existsSync(`${failPath}.owner`), true);
    releaseFailGate();
    await rejectedDone;
    assert.equal(fs.existsSync(failPath), true);
    assert.equal(fs.existsSync(`${failPath}.owner`), true);

    await withReviewSnapshot(scope, dir, undefined, async snapshot => {
      assert.ok(snapshot);
      assert.equal(fs.existsSync(failPath), false, 'later review reclaims leftover after background removal failed');
      assert.equal(fs.existsSync(`${failPath}.owner`), false);
    });
  } finally {
    releaseSlowRm?.();
    fs.promises.rm = originalPromisesRm;
    process.env[pathKey] = savedPath;
    budget1.dispose();
    if (slowPath) fs.rmSync(`${slowPath}.owner`, { force: true });
    if (failPath) fs.rmSync(`${failPath}.owner`, { force: true });
    void git;
  }
});

test('reclaiming a leftover deletes its directory off the repository lock within remaining time and reserves ownership', async () => {
  const { dir, git } = repo();
  const { withFileLock } = require('../../src/storage/lock.ts');
  const dead = spawnSync(process.execPath, ['-e', 'process.exit(0)'], { windowsHide: true });
  const deadPid = dead.pid;
  assert.ok(Number.isSafeInteger(deadPid) && deadPid > 0);

  const gitCommonDir = path.resolve(dir, git('rev-parse', '--git-common-dir'));
  const repoKey = crypto.createHash('sha256').update(canonicalPath(gitCommonDir)).digest('hex').slice(0, 12);
  const repoLockPath = path.join(snapshotRoot(), `${repoKey}.lock`);

  const key = crypto.createHash('sha256').update(canonicalPath(dir)).digest('hex').slice(0, 12);
  const deadName = `${key}-slowleft`;
  const deadDir = path.join(snapshotRoot(), deadName);
  const deadRef = `refs/coagent8/review/${deadName}`;
  fs.writeFileSync(`${deadDir}.owner`, JSON.stringify({ pid: deadPid, token: 'slowleft', workspaceKey: key }));
  git('update-ref', deadRef, 'HEAD');
  git('worktree', 'add', '--detach', deadDir, 'HEAD');

  const binDir = path.join(tempDir, 'leftover-offlock-bin');
  fs.mkdirSync(binDir, { recursive: true });
  const findRealGit = () => {
    const extensions = process.platform === 'win32' ? ['.exe'] : [''];
    for (const d of (process.env.PATH || '').split(path.delimiter).filter(Boolean)) {
      for (const ext of extensions) {
        const candidate = path.join(d, `git${ext}`);
        if (fs.statSync(candidate, { throwIfNoEntry: false })?.isFile()) return candidate;
      }
    }
    throw new Error('git executable not found on PATH');
  };
  const realGit = findRealGit();
  const wrapperJs = path.join(binDir, 'git-wrapper.cjs');
  fs.writeFileSync(
    wrapperJs,
    [
      "const { spawn } = require('node:child_process');",
      `const realGit = ${JSON.stringify(realGit)};`,
      'const args = process.argv.slice(2);',
      "if (args[0] === 'worktree' && args[1] === 'remove') {",
      "  process.stderr.write('fatal: simulated removal failure\\n');",
      '  process.exit(1);',
      '} else {',
      "  const child = spawn(realGit, args, { stdio: 'inherit', windowsHide: true });",
      "  child.on('exit', (code, signal) => { if (signal) process.kill(process.pid, signal); else process.exit(code ?? 1); });",
      '}',
    ].join('\n'),
  );
  if (process.platform === 'win32') {
    fs.writeFileSync(path.join(binDir, 'git.cmd'), '@echo off\r\nnode "%~dp0git-wrapper.cjs" %*\r\n');
  } else {
    const sh = path.join(binDir, 'git');
    fs.writeFileSync(sh, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(wrapperJs)} "$@"\n`);
    fs.chmodSync(sh, 0o755);
  }

  let deadRmCalls = 0;
  let leasePresentDuringRm = true;
  let releaseDeadRm;
  const deadRmGate = new Promise(resolve => {
    releaseDeadRm = resolve;
  });
  const originalPromisesRm = fs.promises.rm.bind(fs.promises);
  fs.promises.rm = async (targetPath, options) => {
    if (path.resolve(String(targetPath)) === path.resolve(deadDir)) {
      deadRmCalls += 1;
      leasePresentDuringRm = fs.existsSync(`${repoLockPath}.lease`);
      await deadRmGate;
    }
    return originalPromisesRm(targetPath, options);
  };

  const pathKey = Object.keys(process.env).find(k => k.toLowerCase() === 'path') || 'PATH';
  const savedPath = process.env[pathKey];
  try {
    process.env[pathKey] = `${binDir}${path.delimiter}${savedPath || ''}`;
    fs.writeFileSync(path.join(dir, 'a.txt'), 'leftover off-lock\n');
    const scope = await collectGitScope('uncommitted', dir);
    await withReviewSnapshot(scope, dir, { timeoutMs: 2_500 }, async snapshot => {
      assert.ok(snapshot);
      assert.equal(deadRmCalls, 1, 'leftover deletion started in background');
      assert.equal(leasePresentDuringRm, false, 'repository lock released before leftover directory removal started');
      assert.equal(git('for-each-ref', deadRef), '', 'leftover ref already unregistered under lock');
      assert.equal(fs.existsSync(`${deadDir}.owner`), true, 'marker retained while background rm runs');

      let lockAcquired = false;
      await withFileLock(
        repoLockPath,
        async () => {
          lockAcquired = true;
        },
        { timeoutMs: 300 },
      );
      assert.equal(lockAcquired, true, 'repository lock free while leftover rm runs in background');

      // Concurrent review must not reclaim deadDir a second time while background removal holds its reservation.
      await withReviewSnapshot(scope, dir, undefined, async nested => {
        assert.ok(nested);
        assert.equal(deadRmCalls, 1, 'reserved leftover not reclaimed twice');
      });
    });

    releaseDeadRm();
    const waitDeadline = Date.now() + 5_000;
    while (fs.existsSync(`${deadDir}.owner`) && Date.now() < waitDeadline) {
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    assert.equal(fs.existsSync(deadDir), false, 'background leftover rm completed');
    assert.equal(fs.existsSync(`${deadDir}.owner`), false, 'marker deleted once directory was gone');
  } finally {
    releaseDeadRm?.();
    fs.promises.rm = originalPromisesRm;
    process.env[pathKey] = savedPath;
    fs.rmSync(`${deadDir}.owner`, { force: true });
    fs.rmSync(deadDir, { recursive: true, force: true });
  }
});

test('unregistering a snapshot whose worktree removal fails removes only its own admin dir without running git worktree prune', async () => {
  const { dir, git } = repo();
  fs.writeFileSync(path.join(dir, 'a.txt'), 'no prune check\n');
  const gitCommonDir = path.resolve(dir, git('rev-parse', '--git-common-dir'));

  // Create an unrelated user worktree whose directory is offline/missing so `git worktree prune` would delete it.
  const userWt = path.join(tempDir, 'offline-user-worktree');
  const userAdmin = path.join(gitCommonDir, 'worktrees', path.basename(userWt));
  git('worktree', 'add', '--detach', userWt, 'HEAD');
  fs.rmSync(userWt, { recursive: true, force: true });
  assert.equal(fs.existsSync(userAdmin), true, 'unrelated offline worktree admin dir exists beforehand');

  const binDir = path.join(tempDir, 'no-prune-bin');
  fs.mkdirSync(binDir, { recursive: true });
  const logFile = path.join(binDir, 'git-calls.log');
  const findRealGit = () => {
    const extensions = process.platform === 'win32' ? ['.exe'] : [''];
    for (const d of (process.env.PATH || '').split(path.delimiter).filter(Boolean)) {
      for (const ext of extensions) {
        const candidate = path.join(d, `git${ext}`);
        if (fs.statSync(candidate, { throwIfNoEntry: false })?.isFile()) return candidate;
      }
    }
    throw new Error('git executable not found on PATH');
  };
  const realGit = findRealGit();
  const wrapperJs = path.join(binDir, 'git-wrapper.cjs');
  fs.writeFileSync(
    wrapperJs,
    [
      "const { spawn } = require('node:child_process');",
      "const fs = require('node:fs');",
      `const realGit = ${JSON.stringify(realGit)};`,
      `const logFile = ${JSON.stringify(logFile)};`,
      'const args = process.argv.slice(2);',
      "fs.appendFileSync(logFile, JSON.stringify(args) + '\\n');",
      "if (args[0] === 'worktree' && args[1] === 'remove') {",
      "  process.stderr.write('fatal: simulated removal failure\\n');",
      '  process.exit(1);',
      '} else {',
      "  const child = spawn(realGit, args, { stdio: 'inherit', windowsHide: true });",
      "  child.on('exit', (code, signal) => { if (signal) process.kill(process.pid, signal); else process.exit(code ?? 1); });",
      '}',
    ].join('\n'),
  );
  if (process.platform === 'win32') {
    fs.writeFileSync(path.join(binDir, 'git.cmd'), '@echo off\r\nnode "%~dp0git-wrapper.cjs" %*\r\n');
  } else {
    const sh = path.join(binDir, 'git');
    fs.writeFileSync(sh, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(wrapperJs)} "$@"\n`);
    fs.chmodSync(sh, 0o755);
  }

  const pathKey = Object.keys(process.env).find(k => k.toLowerCase() === 'path') || 'PATH';
  const savedPath = process.env[pathKey];
  let ownPath;
  try {
    process.env[pathKey] = `${binDir}${path.delimiter}${savedPath || ''}`;
    const scope = await collectGitScope('uncommitted', dir);
    ownPath = await withReviewSnapshot(scope, dir, undefined, async snapshot => {
      assert.ok(snapshot);
      return snapshot.path;
    });
  } finally {
    process.env[pathKey] = savedPath;
  }

  const calls = fs
    .readFileSync(logFile, 'utf8')
    .trim()
    .split(/\r?\n/)
    .map(line => JSON.parse(line));
  assert.equal(
    calls.some(args => args[0] === 'worktree' && args[1] === 'prune'),
    false,
    'never invoked repository-wide git worktree prune',
  );
  assert.equal(fs.existsSync(userAdmin), true, 'unrelated offline worktree admin dir preserved');
  assert.equal(fs.existsSync(ownPath), false, 'own snapshot directory removed');
  assert.equal(fs.existsSync(`${ownPath}.owner`), false, 'own snapshot marker removed');
  assert.equal(fs.existsSync(path.join(gitCommonDir, 'worktrees', path.basename(ownPath))), false, 'own snapshot admin dir removed');
  assert.equal(git('for-each-ref', `refs/coagent8/review/${path.basename(ownPath)}`), '', 'own snapshot ref removed');
  fs.rmSync(userAdmin, { recursive: true, force: true });
});
