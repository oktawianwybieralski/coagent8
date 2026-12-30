'use strict';

/**
 * #213, #286, #287, #290, #292: the reviewed state in its own lightweight shared clone.
 *
 * Verifies, on a real Git repository:
 * - uncommitted: staged, unstaged and untracked content, without touching the user's index;
 * - staged: the index only, not unstaged edits;
 * - commit, branch and range: the target revision;
 * - `git diff <base> HEAD` in the copy shows the change for committed and uncommitted scopes;
 * - the copy is not in `git worktree list`, uses alternates, copies checkout settings, and creates
 *   empty template, hooks, and `core.attributesFile` inside its allocation directory;
 * - pin refs (`refs/coagent8/review/<rootHash8>/<name>/head` and `/base`) exist during and are gone after;
 * - two concurrent reviews of one workspace run in their own snapshots;
 * - stale cleanup removes dead-owner allocations, >24h unowned snapshot-like dirs, and orphaned
 *   pin refs while leaving live and unmarked dirs untouched;
 * - untracked files over bounds, filter attributes, submodules/gitlinks, and missing subdirectory refusals/fallbacks;
 * - cancelled and teardown-bounded cleanup, including background removal returning before slow rm finishes;
 * - untracked output does not block, tracked change and attribute tampering (including case variants,
 *   oversized files, and non-ENOENT errors) block (#292);
 * - reviewer backend turn environment strips repository-local Git routing variables and sets `GIT_NO_REPLACE_OBJECTS=1`;
 * - follow-up review runs a fresh native session in a new snapshot directory, atomically persisting
 *   `threadId` and `snapshotName` on success and leaving the session unchanged on failure.
 */

const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const childProcess = require('node:child_process');
const { execFileSync, spawn } = childProcess;

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent8-snapshot-'));
process.env.coagent8_DIR = path.join(tempDir, 'data');

const { collectGitScope, REPOSITORY_LOCAL_GIT_ENV_VARS } = require('../../src/workspace/git.ts');
const { commitLargeIndex } = require('../helpers/large-index.cjs');
const { deadPid } = require('../helpers/dead-pid.cjs');
const { canonicalPath } = require('../../src/workspace/identity.ts');
const { ToolError } = require('../../src/contracts/error.ts');
const { turnEnvironment } = require('../../src/execution/nested-turn.ts');
const { ownProcessIdentity, processIdentity, isRecordedProcessAlive } = require('../../src/sessions/activity.ts');
const {
  withReviewSnapshot: withSnapshot,
  snapshotChanged,
  snapshotPath,
  snapshotRoot,
  snapshotRootKey,
  whenStaleCleanupIdle,
  SNAPSHOT_MAX_UNTRACKED_FILE_BYTES,
  SNAPSHOT_OWNER_FILE,
} = require('../../src/review/snapshot.ts');

test.after(() => fs.rmSync(tempDir, { recursive: true, force: true }));

const PROCESSES = { ownProcessIdentity, isRecordedProcessAlive };
const withReviewSnapshot = (info, workspace, context, fn) => withSnapshot(info, workspace, context, PROCESSES, fn);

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
  let createdAllocDir;
  let createdSnapshotName;
  const seen = await withReviewSnapshot(await collectGitScope(scope, workspace), workspace, context, async (snapshot, skipped) => {
    createdAllocDir = snapshot ? path.dirname(snapshot.path) : undefined;
    createdSnapshotName = snapshot?.name;
    return fn(snapshot, skipped);
  });
  if (createdAllocDir) {
    assert.equal(fs.existsSync(createdAllocDir), false, 'the allocation directory is removed');
  }
  const worktrees = execFileSync('git', ['worktree', 'list', '--porcelain'], { cwd: dir, encoding: 'utf8' });
  assert.equal((worktrees.match(/^worktree /gm) ?? []).length, 1, 'only the main work tree remains');
  if (createdSnapshotName) {
    const refPrefix = `refs/coagent8/review/${snapshotRootKey()}/${createdSnapshotName}/`;
    assert.equal(
      execFileSync('git', ['for-each-ref', `${refPrefix}head`, `${refPrefix}base`], { cwd: dir, encoding: 'utf8' }).trim(),
      '',
      'pin refs are removed',
    );
  }
  return seen;
}

const read = (snapshot, file) => fs.readFileSync(path.join(snapshot.cwd, file), 'utf8');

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

function makeGitWrapper(wrapperDir, scriptBody) {
  fs.mkdirSync(wrapperDir, { recursive: true });
  const extensions = process.platform === 'win32' ? ['.exe'] : [''];
  let realGit;
  for (const d of (process.env.PATH || '').split(path.delimiter).filter(Boolean)) {
    for (const ext of extensions) {
      const candidate = path.join(d, `git${ext}`);
      if (fs.statSync(candidate, { throwIfNoEntry: false })?.isFile()) {
        realGit = candidate;
        break;
      }
    }
    if (realGit) break;
  }
  if (!realGit) throw new Error('git executable not found on PATH');
  const wrapperJs = path.join(wrapperDir, 'git-wrapper.cjs');
  fs.writeFileSync(wrapperJs, scriptBody(realGit));
  if (process.platform === 'win32') {
    fs.writeFileSync(path.join(wrapperDir, 'git.cmd'), '@echo off\r\nnode "%~dp0git-wrapper.cjs" %*\r\n');
  } else {
    const sh = path.join(wrapperDir, 'git');
    fs.writeFileSync(sh, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(wrapperJs)} "$@"\n`);
    fs.chmodSync(sh, 0o755);
  }
}

function isCaseInsensitiveFs(dir) {
  const probe = path.join(dir, 'case-probe-file');
  fs.writeFileSync(probe, 'x');
  try {
    return fs.existsSync(path.join(dir, 'CASE-PROBE-FILE'));
  } finally {
    fs.rmSync(probe, { force: true });
  }
}

test('uncommitted: staged, unstaged and untracked content, git diff <base> HEAD works, and the user index stays as it was', async () => {
  const { dir, git } = repo();
  const base = git('rev-parse', 'HEAD');
  fs.writeFileSync(path.join(dir, 'a.txt'), 'staged\n');
  git('add', 'a.txt');
  fs.writeFileSync(path.join(dir, 'a.txt'), 'worked\n');
  fs.writeFileSync(path.join(dir, 'new.txt'), 'untracked\n');
  const indexBefore = git('ls-files', '-s');
  await inSnapshot(dir, 'uncommitted', async (snapshot, skipped) => {
    assert.ok(snapshot, skipped);
    assert.equal(read(snapshot, 'a.txt'), 'worked\n');
    assert.equal(read(snapshot, 'new.txt'), 'untracked\n');
    // Not a registered worktree of the user's repository.
    const worktrees = git('worktree', 'list', '--porcelain');
    assert.equal((worktrees.match(/^worktree /gm) ?? []).length, 1, 'copy is not in git worktree list');
    // `git diff <base> HEAD` in the copy shows the uncommitted changes.
    const diff = execFileSync('git', ['diff', '--no-ext-diff', '--no-textconv', base, 'HEAD', '--', '.'], {
      cwd: snapshot.cwd,
      encoding: 'utf8',
    });
    assert.match(diff, /\+worked/);
    assert.match(diff, /\+untracked/);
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

test('commit and range: the target revision and git diff <base> HEAD in the copy', async () => {
  const { dir, git } = repo();
  const base = git('rev-parse', 'HEAD');
  fs.writeFileSync(path.join(dir, 'a.txt'), 'two\n');
  git('commit', '-qam', 'two');
  const two = git('rev-parse', 'HEAD');
  fs.writeFileSync(path.join(dir, 'a.txt'), 'three\n');
  git('commit', '-qam', 'three');
  for (const scope of [two, `${base}..${two}`, `${base}...${two}`]) {
    const info = await collectGitScope(scope, dir);
    const seen = await withReviewSnapshot(info, dir, undefined, async snapshot => {
      assert.ok(snapshot);
      const diff = execFileSync('git', ['diff', '--no-ext-diff', '--no-textconv', info.base, 'HEAD', '--', '.'], {
        cwd: snapshot.cwd,
        encoding: 'utf8',
      });
      return { content: read(snapshot, 'a.txt'), diff };
    });
    assert.equal(seen.content, 'two\n', scope);
    assert.match(seen.diff, /-one\n\+two/, scope);
  }
  assert.equal(git('for-each-ref', 'refs/coagent8'), '');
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

test('a cancelled call still removes its snapshot and pin refs', async () => {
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
    probe: async () => ({ installed: true, executionSupported: true, config: { defaultModel: 'fixture-model' } }),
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
    const allocDir = path.dirname(seenCwd);
    assert.equal(path.dirname(allocDir), snapshotRoot());
    assert.equal(seenContent, 'changed\n');
    assert.equal(fs.existsSync(allocDir), false);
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
  const headSha = git('rev-parse', 'HEAD');
  const allocDir = snapshotPath(dir);
  const name = path.basename(allocDir);
  const rootKey = snapshotRootKey();
  const wsKey = crypto.createHash('sha256').update(canonicalPath(dir)).digest('hex').slice(0, 12);
  fs.mkdirSync(allocDir, { recursive: true });
  fs.writeFileSync(
    path.join(allocDir, SNAPSHOT_OWNER_FILE),
    JSON.stringify({
      pid: deadPid(),
      serverId: 'dead-server-1',
      startedAt: new Date().toISOString(),
      workspaceKey: wsKey,
      headRef: `refs/coagent8/review/${rootKey}/${name}/head`,
      headSha,
      baseRef: `refs/coagent8/review/${rootKey}/${name}/base`,
      baseSha: headSha,
    }),
  );
  git('update-ref', `refs/coagent8/review/${rootKey}/${name}/head`, headSha);
  git('update-ref', `refs/coagent8/review/${rootKey}/${name}/base`, headSha);
  execFileSync('git', ['clone', '--shared', '--no-checkout', dir, path.join(allocDir, 'repo')], {
    cwd: allocDir,
    windowsHide: true,
  });
  fs.writeFileSync(path.join(dir, 'big.bin'), Buffer.alloc(SNAPSHOT_MAX_UNTRACKED_FILE_BYTES + 1));
  await inSnapshot(dir, 'uncommitted', async snapshot => assert.equal(snapshot, undefined));
  await whenStaleCleanupIdle();
  assert.equal(fs.existsSync(allocDir), false, 'leftover allocation directory removed');
  assert.equal(git('for-each-ref', `refs/coagent8/review/${rootKey}/${name}`), '', 'leftover pin refs removed');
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

test('a historical range in a repo with a checkout filter is refused instead of falling back', async () => {
  const { dir, git } = repo();
  const base = git('rev-parse', 'HEAD');
  fs.writeFileSync(path.join(dir, '.gitattributes'), '*.txt filter=fixture\n');
  fs.writeFileSync(path.join(dir, 'a.txt'), 'two\n');
  git('add', '.');
  git('commit', '-qm', 'two');
  const two = git('rev-parse', 'HEAD');
  fs.writeFileSync(path.join(dir, 'a.txt'), 'three\n');
  git('commit', '-qam', 'three');

  let entered = false;
  await assert.rejects(
    inSnapshot(dir, `${base}..${two}`, async () => {
      entered = true;
    }),
    err => err instanceof ToolError && err.code === 'POLICY_DENIED' && /checkout filter/.test(err.message),
  );
  assert.equal(entered, false);

  fs.writeFileSync(path.join(dir, 'a.txt'), 'uncommitted-edit\n');
  const uncommittedWhy = await inSnapshot(dir, 'uncommitted', async (snapshot, skipped) => {
    assert.equal(snapshot, undefined);
    return skipped;
  });
  assert.match(uncommittedWhy, /checkout filter/);

  const { dir: filterDir, git: filterGit } = repo();
  fs.writeFileSync(path.join(filterDir, '.gitattributes'), '*.txt filter=fixture\n');
  filterGit('add', '.gitattributes');
  filterGit('commit', '-qm', 'filter');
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

test('snapshot is a shared clone with owner record, empty template/hooks/attributes inside allocation, and pin refs (#287)', async () => {
  const { dir, git } = repo();
  const rootCommit = git('rev-parse', 'HEAD');
  fs.writeFileSync(path.join(dir, 'a.txt'), 'shared-clone\n');

  await inSnapshot(dir, 'uncommitted', async snapshot => {
    assert.ok(snapshot);
    const allocDir = path.dirname(snapshot.path);
    const name = snapshot.name;
    assert.equal(path.basename(allocDir), name);
    assert.equal((git('worktree', 'list', '--porcelain').match(/^worktree /gm) ?? []).length, 1, 'not in git worktree list');
    assert.equal(fs.statSync(path.join(snapshot.path, '.git')).isDirectory(), true, 'snapshot is its own repository');
    assert.equal(
      fs.existsSync(path.join(snapshot.path, '.git', 'objects', 'info', 'alternates')),
      true,
      'borrows objects through alternates',
    );
    assert.equal(fs.statSync(path.join(allocDir, 'tpl')).isDirectory(), true, 'empty template dir inside allocation');
    assert.equal(fs.readdirSync(path.join(allocDir, 'tpl')).length, 0);
    assert.equal(fs.statSync(path.join(allocDir, 'hooks')).isDirectory(), true, 'empty hooks dir inside allocation');
    assert.equal(fs.readdirSync(path.join(allocDir, 'hooks')).length, 0);
    assert.equal(fs.statSync(path.join(allocDir, 'attrs')).isFile(), true, 'snapshot attributes file inside allocation');
    assert.equal(
      canonicalPath(execFileSync('git', ['config', '--get', 'core.attributesfile'], { cwd: snapshot.path, encoding: 'utf8' }).trim()),
      canonicalPath(path.join(allocDir, 'attrs')),
    );
    const owner = JSON.parse(fs.readFileSync(path.join(allocDir, SNAPSHOT_OWNER_FILE), 'utf8'));
    assert.equal(owner.pid, process.pid);
    assert.equal(typeof owner.serverId, 'string');
    assert.equal(owner.pidIdentity, ownProcessIdentity());
    assert.equal(typeof owner.startedAt, 'string');
    assert.equal(typeof owner.workspaceKey, 'string');
    const rootKey = snapshotRootKey();
    assert.equal(owner.headRef, `refs/coagent8/review/${rootKey}/${name}/head`);
    assert.equal(owner.headSha, snapshot.commit);
    assert.equal(owner.baseRef, `refs/coagent8/review/${rootKey}/${name}/base`);
    assert.equal(owner.baseSha, rootCommit);
    assert.equal(git('rev-parse', '--verify', `refs/coagent8/review/${rootKey}/${name}/head`), snapshot.commit);
    assert.equal(git('rev-parse', '--verify', `refs/coagent8/review/${rootKey}/${name}/base`), rootCommit);
  });

  // Root commit scope has no base: only the head pin ref is created.
  await inSnapshot(dir, rootCommit, async snapshot => {
    assert.ok(snapshot);
    const rootKey = snapshotRootKey();
    assert.equal(git('rev-parse', '--verify', `refs/coagent8/review/${rootKey}/${snapshot.name}/head`), rootCommit);
    assert.equal(git('for-each-ref', `refs/coagent8/review/${rootKey}/${snapshot.name}/base`), '');
  });
});

test('two concurrent reviews of one workspace run in their own snapshots without appearing in git worktree list (#290)', async () => {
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
      assert.equal((git('worktree', 'list', '--porcelain').match(/^worktree /gm) ?? []).length, 1);
      return { allocDir: path.dirname(snapshot.path), text: read(snapshot, 'a.txt') };
    }),
    withReviewSnapshot(scopeB, dir, undefined, async snapshot => {
      assert.ok(snapshot);
      insideBoth++;
      if (insideBoth === 2) notifyBoth();
      await bothReady;
      return { allocDir: path.dirname(snapshot.path), text: read(snapshot, 'a.txt') };
    }),
  ]);
  assert.notEqual(resA.allocDir, resB.allocDir);
  assert.equal(resA.text, 'two\n');
  assert.equal(resB.text, 'three\n');
  assert.equal(fs.existsSync(resA.allocDir), false);
  assert.equal(fs.existsSync(resB.allocDir), false);
  assert.equal((git('worktree', 'list', '--porcelain').match(/^worktree /gm) ?? []).length, 1);
  assert.equal(git('for-each-ref', 'refs/coagent8'), '');
});

test('stale cleanup removes dead-owner dirs, >24h empty dirs, and orphaned pins while leaving live and unmarked dirs untouched (#290)', async () => {
  const { dir, git } = repo();
  const headSha = git('rev-parse', 'HEAD');
  const deadOwnerPid = deadPid();
  const sibling = spawnLiveSibling();

  const key = crypto.createHash('sha256').update(canonicalPath(dir)).digest('hex').slice(0, 12);
  const rootKey = snapshotRootKey();
  const deadName = `${key}-dead0001`;
  const liveName = `${key}-live0003`;
  const unmarkedName = `${key}-keep0004`;
  const oldEmptyName = `${key}-oldempty`;
  const oldUserName = `${key}-olduser1`;
  const oldInvalidName = `${key}-oldinv01`;
  const orphanPinName = `${key}-orphan01`;

  const deadDir = path.join(snapshotRoot(), deadName);
  const liveDir = path.join(snapshotRoot(), liveName);
  const unmarkedDir = path.join(snapshotRoot(), unmarkedName);
  const oldEmptyDir = path.join(snapshotRoot(), oldEmptyName);
  const oldUserDir = path.join(snapshotRoot(), oldUserName);
  const oldInvalidDir = path.join(snapshotRoot(), oldInvalidName);

  fs.mkdirSync(snapshotRoot(), { recursive: true });
  try {
    for (const [name, allocDir, owner] of [
      [
        deadName,
        deadDir,
        {
          pid: deadOwnerPid,
          serverId: 'dead-srv',
          startedAt: new Date().toISOString(),
          workspaceKey: key,
          headRef: `refs/coagent8/review/${rootKey}/${deadName}/head`,
          headSha,
          baseRef: `refs/coagent8/review/${rootKey}/${deadName}/base`,
          baseSha: headSha,
        },
      ],
      [
        liveName,
        liveDir,
        {
          pid: sibling.pid,
          serverId: 'live-srv',
          startedAt: new Date().toISOString(),
          workspaceKey: key,
          headRef: `refs/coagent8/review/${rootKey}/${liveName}/head`,
          headSha,
          baseRef: `refs/coagent8/review/${rootKey}/${liveName}/base`,
          baseSha: headSha,
        },
      ],
    ]) {
      fs.mkdirSync(allocDir, { recursive: true });
      fs.writeFileSync(path.join(allocDir, SNAPSHOT_OWNER_FILE), JSON.stringify(owner));
      git('update-ref', `refs/coagent8/review/${rootKey}/${name}/head`, headSha);
      git('update-ref', `refs/coagent8/review/${rootKey}/${name}/base`, headSha);
      execFileSync('git', ['clone', '--shared', '--no-checkout', dir, path.join(allocDir, 'repo')], {
        cwd: allocDir,
        windowsHide: true,
      });
    }

    fs.mkdirSync(unmarkedDir, { recursive: true });
    fs.writeFileSync(path.join(unmarkedDir, 'keep.txt'), 'unmarked');
    git('update-ref', `refs/coagent8/review/${rootKey}/${unmarkedName}/head`, headSha);

    // Old (>24h) empty directory looks like an interrupted allocation and is cleaned up.
    fs.mkdirSync(oldEmptyDir, { recursive: true });
    const twoDaysAgo = new Date(Date.now() - 48 * 60 * 60 * 1000);
    fs.utimesSync(oldEmptyDir, twoDaysAgo, twoDaysAgo);

    // Old (>24h) directory with unrelated user files is NOT deleted.
    fs.mkdirSync(oldUserDir, { recursive: true });
    fs.writeFileSync(path.join(oldUserDir, 'notes.txt'), 'keep me');
    fs.utimesSync(oldUserDir, twoDaysAgo, twoDaysAgo);

    // Old (>24h) directory with an invalid owner record and other content is NOT deleted.
    fs.mkdirSync(oldInvalidDir, { recursive: true });
    fs.writeFileSync(path.join(oldInvalidDir, SNAPSHOT_OWNER_FILE), '{not-valid-json');
    fs.writeFileSync(path.join(oldInvalidDir, 'notes.txt'), 'keep invalid owner dir');
    fs.utimesSync(oldInvalidDir, twoDaysAgo, twoDaysAgo);

    // Orphaned pin ref whose directory does not exist under snapshotRoot() is swept.
    git('update-ref', `refs/coagent8/review/${rootKey}/${orphanPinName}/head`, headSha);

    fs.writeFileSync(path.join(dir, 'a.txt'), 'current\n');
    await withReviewSnapshot(await collectGitScope('uncommitted', dir), dir, undefined, async snapshot => {
      assert.ok(snapshot);
      await whenStaleCleanupIdle();
      assert.equal(fs.existsSync(deadDir), false, 'dead-pid leftover directory removed');
      assert.equal(git('for-each-ref', `refs/coagent8/review/${rootKey}/${deadName}`), '', 'dead-pid leftover pin refs removed');
      assert.equal(fs.existsSync(oldEmptyDir), false, '>24h empty directory removed');
      assert.equal(git('for-each-ref', `refs/coagent8/review/${rootKey}/${orphanPinName}`), '', 'orphaned pin ref swept');
      assert.equal(fs.existsSync(liveDir), true, 'another live process snapshot untouched');
      assert.ok(git('for-each-ref', `refs/coagent8/review/${rootKey}/${liveName}`).includes('head'), 'another live process ref untouched');
      assert.equal(fs.existsSync(unmarkedDir), true, 'unmarked directory untouched');
      assert.ok(git('for-each-ref', `refs/coagent8/review/${rootKey}/${unmarkedName}`).includes('head'), 'unmarked ref untouched');
      assert.equal(fs.existsSync(oldUserDir), true, '>24h directory with user files untouched');
      assert.equal(fs.existsSync(oldInvalidDir), true, '>24h directory with invalid owner record and content untouched');
    });
  } finally {
    sibling.stop();
    fs.rmSync(liveDir, { recursive: true, force: true });
    fs.rmSync(unmarkedDir, { recursive: true, force: true });
    fs.rmSync(oldEmptyDir, { recursive: true, force: true });
    fs.rmSync(oldUserDir, { recursive: true, force: true });
    fs.rmSync(oldInvalidDir, { recursive: true, force: true });
    for (const ref of [
      `refs/coagent8/review/${rootKey}/${liveName}/head`,
      `refs/coagent8/review/${rootKey}/${liveName}/base`,
      `refs/coagent8/review/${rootKey}/${unmarkedName}/head`,
      `refs/coagent8/review/${rootKey}/${orphanPinName}/head`,
    ]) {
      try {
        git('update-ref', '-d', ref);
      } catch {
        /* ignore */
      }
    }
  }
});

test('stale cleanup judges an owner by its process identity, not by its PID alone (#415)', async () => {
  const { dir, git } = repo();
  const headSha = git('rev-parse', 'HEAD');
  const sibling = spawnLiveSibling();
  const key = crypto.createHash('sha256').update(canonicalPath(dir)).digest('hex').slice(0, 12);
  const rootKey = snapshotRootKey();
  const records = {};
  try {
    const siblingIdentity = processIdentity(sibling.pid);
    assert.ok(siblingIdentity, 'the system tells the identity of a live process');
    for (const [label, owner] of Object.entries({
      reused: { pid: sibling.pid, pidIdentity: 'another-process' },
      ownReused: { pid: process.pid, pidIdentity: 'another-process' },
      same: { pid: sibling.pid, pidIdentity: siblingIdentity },
      earlier: { pid: sibling.pid },
      malformed: { pid: sibling.pid, pidIdentity: 7 },
      malformedDead: { pid: deadPid(), pidIdentity: 7 },
    })) {
      const allocDir = snapshotPath(dir);
      const name = path.basename(allocDir);
      const ref = `refs/coagent8/review/${rootKey}/${name}/head`;
      records[label] = { allocDir, ref };
      fs.mkdirSync(allocDir, { recursive: true });
      fs.writeFileSync(
        path.join(allocDir, SNAPSHOT_OWNER_FILE),
        JSON.stringify({
          ...owner,
          serverId: 'other-server',
          startedAt: new Date().toISOString(),
          workspaceKey: key,
          headRef: ref,
          headSha,
        }),
      );
      git('update-ref', ref, headSha);
    }
    fs.writeFileSync(path.join(dir, 'a.txt'), 'current\n');
    await inSnapshot(dir, 'uncommitted', async snapshot => assert.ok(snapshot));
    await whenStaleCleanupIdle();
    for (const label of ['reused', 'ownReused', 'malformedDead']) {
      assert.equal(fs.existsSync(records[label].allocDir), false, `${label}: directory removed`);
      assert.equal(git('for-each-ref', records[label].ref), '', `${label}: pin ref removed`);
    }
    for (const label of ['same', 'earlier', 'malformed']) {
      assert.equal(fs.existsSync(records[label].allocDir), true, `${label}: directory stays`);
      assert.ok(git('for-each-ref', records[label].ref).includes('head'), `${label}: pin ref stays`);
    }
  } finally {
    sibling.stop();
    for (const { allocDir } of Object.values(records)) fs.rmSync(allocDir, { recursive: true, force: true });
  }
});

test('orphan pin sweep is scoped to this snapshot root and leaves other roots pins alone', async () => {
  const { dir, git } = repo();
  const headSha = git('rev-parse', 'HEAD');
  fs.writeFileSync(path.join(dir, 'a.txt'), 'two-roots\n');

  const tmpA = path.join(tempDir, 'root-a');
  const tmpB = path.join(tempDir, 'root-b');
  fs.mkdirSync(tmpA, { recursive: true });
  fs.mkdirSync(tmpB, { recursive: true });

  const savedEnv = { TEMP: process.env.TEMP, TMP: process.env.TMP, TMPDIR: process.env.TMPDIR };
  const setTmp = value => {
    for (const key of ['TEMP', 'TMP', 'TMPDIR']) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  };
  const restoreTmp = () => {
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  };

  let nameA = '';
  let rootKeyA = '';
  try {
    setTmp(tmpA);
    rootKeyA = snapshotRootKey();
    await withReviewSnapshot(await collectGitScope('uncommitted', dir), dir, undefined, async snapshotA => {
      assert.ok(snapshotA);
      nameA = snapshotA.name;
      assert.ok(git('for-each-ref', `refs/coagent8/review/${rootKeyA}/${nameA}`).includes('head'), 'root A pin ref exists');

      setTmp(tmpB);
      const rootKeyB = snapshotRootKey();
      assert.notEqual(rootKeyB, rootKeyA);
      const orphanB = `refs/coagent8/review/${rootKeyB}/orphan-root-b/head`;
      git('update-ref', orphanB, headSha);

      try {
        await withReviewSnapshot(await collectGitScope('uncommitted', dir), dir, undefined, async snapshotB => {
          assert.ok(snapshotB);
          await whenStaleCleanupIdle();
          assert.equal(git('for-each-ref', orphanB), '', 'orphan pin under root B is swept');
          assert.ok(
            git('for-each-ref', `refs/coagent8/review/${rootKeyA}/${nameA}`).includes('head'),
            'live pin under root A is untouched by root B sweep',
          );
        });
      } finally {
        setTmp(tmpA);
      }
    });
    assert.equal(git('for-each-ref', `refs/coagent8/review/${rootKeyA}/${nameA}`), '', 'root A pin ref deleted on cleanup');
  } finally {
    restoreTmp();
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
    const blockedOutcome = await executeReview({ backend: 'agy', task: 'recheck' }, dir);
    assert.equal(blockedOutcome.review.verdict, 'BLOCKED');
    assert.match(blockedOutcome.review.reason, /changed files in the snapshot/i);
  } finally {
    adapterRegistry.agy = original;
  }
});

test('follow-up review allocates a fresh snapshot directory, runs a fresh native session, and updates threadId+snapshotName atomically on success', async () => {
  const { dir } = repo();
  fs.writeFileSync(path.join(dir, 'a.txt'), 'first\n');
  const { adapterRegistry } = require('../../src/backends/registry.ts');
  const { saveConfig } = require('../../src/config.ts');
  const { executeReview } = require('../../src/mcp/tools/review.tool.ts');
  const { getSession } = require('../../src/sessions/session.ts');
  const original = adapterRegistry.agy;
  const seen = [];
  let mode = 'ok-first';
  adapterRegistry.agy = {
    id: 'agy',
    name: 'fixture',
    nativeSessionBoundToCwd: true,
    probe: async () => ({ installed: true, executionSupported: true, config: { defaultModel: 'fixture-model' } }),
    execute: async (_prompt, options) => {
      seen.push({ cwd: options.cwd, nativeSessionId: options.nativeSessionId ?? null, threadId: options.threadId ?? null });
      if (mode === 'fail-followup') {
        return {
          status: 'failed',
          isError: true,
          error: { code: 'PROCESS_ERROR', message: 'simulated fresh turn failure', retryable: false },
          output: '',
          nativeSessionId: '22222222-2222-3333-4444-555555555522',
          model: 'fixture-model',
          truncated: false,
          continuationAvailable: false,
        };
      }
      if (mode === 'partial-then-complete') {
        mode = 'complete-continuation';
        return {
          status: 'completed',
          isError: false,
          output: ['REVIEW: 1', 'COVERAGE: PARTIAL', 'VERDICT: READY', 'Reviewed: a.txt', 'CHECKS: typecheck=PASS; tests=PASS'].join('\n'),
          nativeSessionId: '33333333-2222-3333-4444-555555555533',
          model: 'fixture-model',
          truncated: false,
          continuationAvailable: true,
        };
      }
      const id = mode === 'ok-first' ? '11111111-2222-3333-4444-555555555511' : '33333333-2222-3333-4444-555555555533';
      return {
        status: 'completed',
        isError: false,
        output: ['REVIEW: 1', 'COVERAGE: COMPLETE', 'VERDICT: READY', 'Reviewed: a.txt', 'CHECKS: typecheck=PASS; tests=PASS'].join('\n'),
        nativeSessionId: id,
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
    const firstAllocName = path.basename(path.dirname(seen[0].cwd));
    const sess1 = getSession(first.sessionHandle);
    assert.equal(sess1.threadId, '11111111-2222-3333-4444-555555555511');
    assert.equal(sess1.snapshotName, firstAllocName);

    // Failed follow-up runs in a new snapshot directory as a FRESH native session and leaves the session unchanged.
    mode = 'fail-followup';
    fs.writeFileSync(path.join(dir, 'a.txt'), 'second-fail\n');
    const failed = await executeReview({ backend: 'agy', session_handle: first.sessionHandle, task: 'fail follow-up' }, dir);
    assert.equal(failed.isError, true);
    assert.notEqual(seen[1].cwd, seen[0].cwd, 'follow-up allocates a fresh snapshot directory');
    assert.equal(seen[1].nativeSessionId, null, 'follow-up in new snapshot does not pass earlier nativeSessionId');
    assert.equal(seen[1].threadId, null, 'follow-up in new snapshot does not pass earlier threadId');
    const sessAfterFail = getSession(first.sessionHandle);
    assert.equal(sessAfterFail.threadId, '11111111-2222-3333-4444-555555555511', 'failed fresh turn keeps earlier threadId');
    assert.equal(sessAfterFail.snapshotName, firstAllocName, 'failed fresh turn keeps earlier snapshotName');

    // Successful follow-up starts fresh, persists new threadId + snapshotName together, and resumes on COVERAGE: PARTIAL in the same snapshot.
    mode = 'partial-then-complete';
    fs.writeFileSync(path.join(dir, 'a.txt'), 'third-ok\n');
    const ok = await executeReview({ backend: 'agy', session_handle: first.sessionHandle, task: 'ok follow-up' }, dir);
    assert.equal(ok.isError, false);
    assert.equal(ok.review.verdict, 'READY');
    assert.equal(seen.length, 4, 'ran initial turn plus one COVERAGE: PARTIAL continuation');
    assert.equal(seen[2].nativeSessionId, null, 'first turn in new snapshot starts fresh');
    assert.equal(seen[3].cwd, seen[2].cwd, 'in-call continuation stays in the same snapshot');
    assert.equal(seen[3].nativeSessionId, '33333333-2222-3333-4444-555555555533', 'in-call continuation resumes the new native session');
    const sessAfterOk = getSession(first.sessionHandle);
    assert.equal(sessAfterOk.threadId, '33333333-2222-3333-4444-555555555533');
    assert.equal(sessAfterOk.snapshotName, path.basename(path.dirname(seen[2].cwd)));
  } finally {
    adapterRegistry.agy = original;
  }
});

test('cleanup Git commands are bounded by remaining teardown allowance and stop when no time is left', async () => {
  const { dir } = repo();
  const { createExecutionBudget } = require('../../src/execution/runtime/budget.ts');
  const scope = await collectGitScope('uncommitted', dir);

  // 1. When teardown allowance is exhausted before cleanup begins, no Git cleanup runs and a later review removes it.
  let now = 0;
  const expiredTeardown = createExecutionBudget({ totalBudgetMs: 60_000, teardownAllowanceMs: 200, clock: () => now });
  let leftAllocDir;
  try {
    leftAllocDir = await withReviewSnapshot(scope, dir, { budget: expiredTeardown }, async snapshot => {
      assert.ok(snapshot);
      now = 60_100; // Past total deadline: 0 ms teardown remaining.
      return path.dirname(snapshot.path);
    });
    assert.equal(fs.existsSync(leftAllocDir), true, 'snapshot left for stale cleanup when 0 ms teardown time remained');
  } finally {
    expiredTeardown.dispose();
  }
  await whenStaleCleanupIdle();
  await inSnapshot(dir, 'uncommitted', async snapshot => {
    assert.ok(snapshot);
  });
  await whenStaleCleanupIdle();
  assert.equal(fs.existsSync(leftAllocDir), false, 'later review cleaned up inactive snapshot left after expired teardown');

  // 2. A slow cleanup Git command (update-ref -d) is cut at the remaining teardown allowance instead of hanging past it.
  const binDir = path.join(tempDir, 'slow-cleanup-bin');
  makeGitWrapper(binDir, realGit =>
    [
      "const { spawn } = require('node:child_process');",
      `const realGit = ${JSON.stringify(realGit)};`,
      'const args = process.argv.slice(2);',
      'const run = () => {',
      "  const child = spawn(realGit, args, { stdio: 'inherit', windowsHide: true });",
      "  child.on('exit', (code, signal) => { if (signal) process.kill(process.pid, signal); else process.exit(code ?? 1); });",
      '};',
      "if (args[0] === 'update-ref' && args.includes('-d')) setTimeout(run, 5000); else run();",
    ].join('\n'),
  );

  const pathKey = Object.keys(process.env).find(k => k.toLowerCase() === 'path') || 'PATH';
  const savedPath = process.env[pathKey];
  const shortTeardown = createExecutionBudget({ totalBudgetMs: 15_000, teardownAllowanceMs: 400 });
  let slowLeftAllocDir;
  try {
    process.env[pathKey] = `${binDir}${path.delimiter}${savedPath || ''}`;
    const cleanupStart = await withReviewSnapshot(scope, dir, { budget: shortTeardown }, async snapshot => {
      assert.ok(snapshot);
      slowLeftAllocDir = path.dirname(snapshot.path);
      return performance.now();
    });
    const cleanupElapsed = performance.now() - cleanupStart;
    assert.ok(cleanupElapsed < 2_500, `expected cleanup Git command cut at ~400ms teardown, took ${Math.round(cleanupElapsed)}ms`);
    assert.equal(fs.existsSync(slowLeftAllocDir), true, 'snapshot directory kept when ref deletion exceeded teardown allowance');
  } finally {
    process.env[pathKey] = savedPath;
    shortTeardown.dispose();
  }
  await whenStaleCleanupIdle();
  await inSnapshot(dir, 'uncommitted', async snapshot => {
    assert.ok(snapshot);
  });
  await whenStaleCleanupIdle();
  assert.equal(fs.existsSync(slowLeftAllocDir), false, 'later review cleaned up snapshot after slow teardown cutoff');
});

test('cleanup deadline uses monotonic time even when Date.now rolls back or caller cancels', async () => {
  const { dir } = repo();
  const { createExecutionBudget } = require('../../src/execution/runtime/budget.ts');
  const scope = await collectGitScope('uncommitted', dir);

  const binDir = path.join(tempDir, 'monotonic-cleanup-bin');
  const deleteMarker = path.join(binDir, 'ref-deleted.txt');
  makeGitWrapper(binDir, realGit =>
    [
      "const { spawn } = require('node:child_process');",
      "const fs = require('node:fs');",
      `const realGit = ${JSON.stringify(realGit)};`,
      `const deleteMarker = ${JSON.stringify(deleteMarker)};`,
      'const args = process.argv.slice(2);',
      'const run = () => {',
      "  const child = spawn(realGit, args, { stdio: 'inherit', windowsHide: true });",
      "  child.on('exit', (code, signal) => {",
      "    if (!signal && code === 0 && args[0] === 'update-ref' && args.includes('-d')) fs.writeFileSync(deleteMarker, '1');",
      '    if (signal) process.kill(process.pid, signal); else process.exit(code ?? 1);',
      '  });',
      '};',
      "if (args[0] === 'update-ref' && args.includes('-d')) setTimeout(run, 4000); else run();",
    ].join('\n'),
  );

  const pathKey = Object.keys(process.env).find(k => k.toLowerCase() === 'path') || 'PATH';
  const savedPath = process.env[pathKey];

  // 1. Date.now() stepped backward during cleanup cannot extend the monotonic deadline.
  const originalDateNow = Date.now;
  let clockOffsetMs = 0;
  Date.now = () => originalDateNow() + clockOffsetMs;
  const rollbackBudget = createExecutionBudget({ totalBudgetMs: 15_000, teardownAllowanceMs: 300 });
  let rollbackLeftAllocDir;
  try {
    process.env[pathKey] = `${binDir}${path.delimiter}${savedPath || ''}`;
    let cleanupStartedPerf;
    rollbackLeftAllocDir = await withReviewSnapshot(scope, dir, { budget: rollbackBudget }, async snapshot => {
      assert.ok(snapshot);
      clockOffsetMs = -60_000;
      cleanupStartedPerf = performance.now();
      return path.dirname(snapshot.path);
    });
    const elapsedMs = performance.now() - cleanupStartedPerf;
    assert.ok(elapsedMs < 2_500, `monotonic cleanup stopped despite Date.now rollback (took ${Math.round(elapsedMs)}ms)`);
    assert.equal(fs.existsSync(deleteMarker), false);
    assert.equal(fs.existsSync(rollbackLeftAllocDir), true);
  } finally {
    Date.now = originalDateNow;
    process.env[pathKey] = savedPath;
    rollbackBudget.dispose();
  }
  await whenStaleCleanupIdle();
  await inSnapshot(dir, 'uncommitted', async snapshot => {
    assert.ok(snapshot);
  });
  await whenStaleCleanupIdle();
  assert.equal(fs.existsSync(rollbackLeftAllocDir), false, 'later review cleaned up rolled-back snapshot');

  // 2. After caller cancellation, cleanup still honors the budget's monotonic clock.
  let fakeNow = 0;
  const controller = new AbortController();
  const cancelBudget = createExecutionBudget({
    totalBudgetMs: 15_000,
    teardownAllowanceMs: 400,
    clock: () => fakeNow,
    parentSignal: controller.signal,
  });
  let cancelLeftAllocDir;
  try {
    process.env[pathKey] = `${binDir}${path.delimiter}${savedPath || ''}`;
    cancelLeftAllocDir = await withReviewSnapshot(scope, dir, { abortSignal: controller.signal, budget: cancelBudget }, async snapshot => {
      assert.ok(snapshot);
      controller.abort();
      fakeNow = 15_100;
      return path.dirname(snapshot.path);
    });
    assert.equal(fs.existsSync(deleteMarker), false, 'caller-aborted cleanup stopped when budget clock expired');
    assert.equal(fs.existsSync(cancelLeftAllocDir), true, 'snapshot left for later stale cleanup when post-cancel budget expired');
  } finally {
    process.env[pathKey] = savedPath;
    cancelBudget.dispose();
  }
  await whenStaleCleanupIdle();
  await inSnapshot(dir, 'uncommitted', async snapshot => {
    assert.ok(snapshot);
  });
  await whenStaleCleanupIdle();
  assert.equal(fs.existsSync(cancelLeftAllocDir), false, 'later review cleaned up post-cancel snapshot');
});

test('slow directory removal returns at teardown deadline before removal finishes, and failed background removal is cleaned later', async () => {
  const { dir, git } = repo();
  const { createExecutionBudget } = require('../../src/execution/runtime/budget.ts');
  const scope = await collectGitScope('uncommitted', dir);

  let trackedAllocDir;
  let mode = 'slow';
  let slowRmCalls = 0;
  let slowRmFinished = false;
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
    if (trackedAllocDir && path.resolve(String(targetPath)) === path.resolve(trackedAllocDir)) {
      slowRmCalls += 1;
      if (mode === 'slow') {
        await slowRmGate;
        const result = await originalPromisesRm(targetPath, options);
        slowRmFinished = true;
        return result;
      }
    }
    return originalPromisesRm(targetPath, options);
  };

  const budget1 = createExecutionBudget({ totalBudgetMs: 15_000, teardownAllowanceMs: 1_500 });
  let slowAllocDir;
  let failAllocDir;
  try {
    // 1. Slow background removal returns before the mocked gate resolves, starting timing at callback return.
    let cleanupStarted;
    slowAllocDir = await withReviewSnapshot(scope, dir, { budget: budget1 }, async snapshot => {
      assert.ok(snapshot);
      trackedAllocDir = path.dirname(snapshot.path);
      cleanupStarted = performance.now();
      return trackedAllocDir;
    });
    const cleanupElapsed = performance.now() - cleanupStarted;
    assert.equal(slowRmFinished, false, 'cleanup returned before mocked directory removal finished');
    assert.ok(cleanupElapsed < 4_000, `cleanup returned near teardown deadline (took ${Math.round(cleanupElapsed)}ms)`);
    assert.equal(slowRmCalls, 1);
    assert.equal(
      git('for-each-ref', `refs/coagent8/review/${snapshotRootKey()}/${path.basename(slowAllocDir)}`),
      '',
      'pin refs already deleted',
    );

    // Concurrent review gets a brand new directory and does not double-remove while background deletion runs.
    const secondAllocDir = await withReviewSnapshot(scope, dir, undefined, async second => {
      assert.ok(second);
      assert.notEqual(path.dirname(second.path), slowAllocDir);
      assert.equal(slowRmCalls, 1, 'later review does not remove allocation while background deletion runs');
      return path.dirname(second.path);
    });
    assert.equal(fs.existsSync(secondAllocDir), false);

    releaseSlowRm();
    const waitDeadline = Date.now() + 5_000;
    while (!slowRmFinished && Date.now() < waitDeadline) {
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    assert.equal(slowRmFinished, true, 'background rm finished after gate released');
    assert.equal(fs.existsSync(slowAllocDir), false, 'background rm finished deleting directory');

    // 2. When background removal fails after deadline, next review's stale cleanup removes the leftover directory.
    let releaseFailGate;
    const failGate = new Promise(resolve => {
      releaseFailGate = resolve;
    });
    const budget2 = createExecutionBudget({ totalBudgetMs: 15_000, teardownAllowanceMs: 1_500 });
    fs.promises.rm = async (targetPath, options) => {
      if (trackedAllocDir && path.resolve(String(targetPath)) === path.resolve(trackedAllocDir) && mode === 'reject-after-wait') {
        await failGate;
        mode = 'pass';
        setTimeout(notifyRejected, 20);
        throw new Error('simulated async rm failure');
      }
      return originalPromisesRm(targetPath, options);
    };
    try {
      failAllocDir = await withReviewSnapshot(scope, dir, { budget: budget2 }, async snapshot => {
        assert.ok(snapshot);
        trackedAllocDir = path.dirname(snapshot.path);
        mode = 'reject-after-wait';
        return trackedAllocDir;
      });
    } finally {
      budget2.dispose();
    }
    releaseFailGate();
    await rejectedDone;
    assert.equal(fs.existsSync(failAllocDir), true);

    await withReviewSnapshot(scope, dir, undefined, async snapshot => {
      assert.ok(snapshot);
      await whenStaleCleanupIdle();
      assert.equal(fs.existsSync(failAllocDir), false, 'later review cleans up leftover after background removal failed');
    });
  } finally {
    releaseSlowRm?.();
    fs.promises.rm = originalPromisesRm;
    budget1.dispose();
    if (slowAllocDir) fs.rmSync(slowAllocDir, { recursive: true, force: true });
    if (failAllocDir) fs.rmSync(failAllocDir, { recursive: true, force: true });
  }
});

test('[P1] repository-local Git routing env vars (GIT_DIR, GIT_INDEX_FILE) do not redirect snapshot commands to the source repository', async () => {
  const { dir, git } = repo();
  const { countSnapshotLines } = require('../../src/workspace/git.ts');
  const headBefore = git('rev-parse', 'HEAD');
  const headSymbolicBefore = git('symbolic-ref', 'HEAD');
  fs.writeFileSync(path.join(dir, 'a.txt'), 'env-isolation\n');
  const indexBefore = git('ls-files', '-s');

  const saved = {
    GIT_DIR: process.env.GIT_DIR,
    GIT_WORK_TREE: process.env.GIT_WORK_TREE,
    GIT_INDEX_FILE: process.env.GIT_INDEX_FILE,
  };
  process.env.GIT_DIR = path.join(dir, '.git');
  process.env.GIT_WORK_TREE = dir;
  process.env.GIT_INDEX_FILE = path.join(dir, '.git', 'index');
  try {
    const scope = await collectGitScope('uncommitted', dir);
    await withReviewSnapshot(scope, dir, undefined, async snapshot => {
      assert.ok(snapshot);
      assert.equal(git('symbolic-ref', 'HEAD'), headSymbolicBefore, 'source HEAD stayed attached to its branch');
      assert.equal(git('rev-parse', 'HEAD'), headBefore, 'source HEAD commit unchanged');
      assert.equal(git('ls-files', '-s'), indexBefore, 'source index was not rewritten by snapshot checkout');
      assert.equal(await snapshotChanged(snapshot), undefined, 'snapshotChanged inspects the copy, not the source');
      assert.equal(await countSnapshotLines(scope.base, snapshot.cwd), 2, 'countSnapshotLines inspects the copy, not the source');
    });
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
});

test('reviewer backend turn inside a snapshot copy strips repository-local Git env vars and sets GIT_NO_REPLACE_OBJECTS=1', async () => {
  // 1. Direct unit check on turnEnvironment with isolateGitCopy.
  const baseEnv = { ...process.env, CUSTOM_KEEP: 'ok' };
  for (const key of REPOSITORY_LOCAL_GIT_ENV_VARS) {
    baseEnv[key] = '/should/be/stripped';
  }
  const isolated = turnEnvironment(baseEnv, { isolateGitCopy: true });
  for (const key of REPOSITORY_LOCAL_GIT_ENV_VARS) {
    if (key === 'GIT_NO_REPLACE_OBJECTS') assert.equal(isolated[key], '1');
    else assert.equal(isolated[key], undefined, `${key} stripped`);
  }
  assert.equal(isolated.CUSTOM_KEEP, 'ok');

  // 2. End-to-end check through executeReview: adapter calling turnEnvironment() receives the isolated Git env.
  const { dir } = repo();
  fs.writeFileSync(path.join(dir, 'a.txt'), 'reviewer-env\n');
  const { adapterRegistry } = require('../../src/backends/registry.ts');
  const { saveConfig } = require('../../src/config.ts');
  const { executeReview } = require('../../src/mcp/tools/review.tool.ts');
  const original = adapterRegistry.agy;
  const saved = {
    GIT_DIR: process.env.GIT_DIR,
    GIT_WORK_TREE: process.env.GIT_WORK_TREE,
    GIT_INDEX_FILE: process.env.GIT_INDEX_FILE,
    GIT_NO_REPLACE_OBJECTS: process.env.GIT_NO_REPLACE_OBJECTS,
  };
  process.env.GIT_DIR = path.join(dir, '.git');
  process.env.GIT_WORK_TREE = dir;
  process.env.GIT_INDEX_FILE = path.join(dir, '.git', 'index');
  delete process.env.GIT_NO_REPLACE_OBJECTS;

  let seenEnv;
  adapterRegistry.agy = {
    id: 'agy',
    name: 'fixture',
    probe: async () => ({ installed: true, executionSupported: true, config: { defaultModel: 'fixture-model' } }),
    execute: async () => {
      seenEnv = turnEnvironment();
      return {
        status: 'completed',
        isError: false,
        output: ['REVIEW: 1', 'COVERAGE: COMPLETE', 'VERDICT: READY', 'Reviewed: a.txt', 'CHECKS: typecheck=NOT_RUN; tests=NOT_RUN'].join(
          '\n',
        ),
        nativeSessionId: '11111111-2222-3333-4444-5555555555ee',
        model: 'fixture-model',
        truncated: false,
        continuationAvailable: true,
      };
    },
  };
  try {
    await saveConfig({ defaultBackend: 'agy', routing: { strategy: 'fixed', allowedBackends: ['agy'] } });
    const outcome = await executeReview({ backend: 'agy' }, dir);
    assert.equal(outcome.review.verdict, 'READY');
    assert.ok(seenEnv);
    assert.equal(seenEnv.GIT_DIR, undefined);
    assert.equal(seenEnv.GIT_WORK_TREE, undefined);
    assert.equal(seenEnv.GIT_INDEX_FILE, undefined);
    assert.equal(seenEnv.GIT_NO_REPLACE_OBJECTS, '1');
  } finally {
    adapterRegistry.agy = original;
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
});

test('[P1] pin cleanup deletes only expected SHA and leaves a ref moved by another actor untouched', async () => {
  const { dir, git } = repo();
  const firstSha = git('rev-parse', 'HEAD');
  fs.writeFileSync(path.join(dir, 'a.txt'), 'second\n');
  git('commit', '-qam', 'second');
  const secondSha = git('rev-parse', 'HEAD');

  const deadOwnerPid = deadPid();
  const key = crypto.createHash('sha256').update(canonicalPath(dir)).digest('hex').slice(0, 12);
  const movedName = `${key}-moved001`;
  const movedDir = path.join(snapshotRoot(), movedName);
  const movedRef = `refs/coagent8/review/${snapshotRootKey()}/${movedName}/head`;
  fs.mkdirSync(movedDir, { recursive: true });
  fs.writeFileSync(
    path.join(movedDir, SNAPSHOT_OWNER_FILE),
    JSON.stringify({
      pid: deadOwnerPid,
      serverId: 'dead-moved',
      startedAt: new Date().toISOString(),
      workspaceKey: key,
      headRef: movedRef,
      headSha: firstSha,
    }),
  );
  // External actor moved the ref to secondSha.
  git('update-ref', movedRef, secondSha);
  execFileSync('git', ['clone', '--shared', '--no-checkout', dir, path.join(movedDir, 'repo')], {
    cwd: movedDir,
    windowsHide: true,
  });

  try {
    fs.writeFileSync(path.join(dir, 'a.txt'), 'pin-check\n');
    await withReviewSnapshot(await collectGitScope('uncommitted', dir), dir, undefined, async snapshot => {
      assert.ok(snapshot);
    });
    assert.equal(git('rev-parse', '--verify', movedRef), secondSha, 'ref pointing to another SHA was not deleted');
  } finally {
    fs.rmSync(movedDir, { recursive: true, force: true });
    try {
      git('update-ref', '-d', movedRef);
    } catch {
      /* ignore */
    }
  }
});

test('[P1] clone sets core.attributesFile to an empty file inside the allocation, copies source info/attributes, and checks filters before checkout', async () => {
  const { dir, git } = repo();
  const attrFile = path.join(tempDir, 'local-filter-attrs.txt');
  fs.writeFileSync(attrFile, '*.txt filter=fixture\n');
  git('config', 'filter.fixture.smudge', 'false');
  git('config', 'filter.fixture.required', 'true');
  git('config', 'core.attributesFile', attrFile);
  fs.writeFileSync(path.join(dir, 'a.txt'), 'attr-check\n');

  // 1. Committed scope is refused before checkout ever runs the smudge filter.
  let entered = false;
  await assert.rejects(
    inSnapshot(dir, 'HEAD', async () => {
      entered = true;
    }),
    err => err instanceof ToolError && err.code === 'POLICY_DENIED' && /checkout filter/.test(err.message),
  );
  assert.equal(entered, false);

  // 2. Non-filter core.attributesFile in source is copied into snapshot-owned attrs (not pointed to externally); source info/attributes IS copied.
  const { dir: plainDir, git: plainGit } = repo();
  const plainExternalAttrs = path.join(tempDir, 'plain-external-attrs.txt');
  fs.writeFileSync(plainExternalAttrs, '*.lock -diff\n');
  plainGit('config', 'core.attributesFile', plainExternalAttrs);
  const infoAttrRel = plainGit('rev-parse', '--git-path', 'info/attributes');
  const infoAttrPath = path.resolve(plainDir, infoAttrRel);
  fs.mkdirSync(path.dirname(infoAttrPath), { recursive: true });
  fs.writeFileSync(infoAttrPath, '*.dat diff\n');
  fs.writeFileSync(path.join(plainDir, 'a.txt'), 'copy-info-attrs\n');
  await inSnapshot(plainDir, 'uncommitted', async snapshot => {
    assert.ok(snapshot);
    const allocDir = path.dirname(snapshot.path);
    const cloneAttrFile = execFileSync('git', ['config', '--get', 'core.attributesFile'], {
      cwd: snapshot.path,
      encoding: 'utf8',
    }).trim();
    assert.equal(canonicalPath(cloneAttrFile), canonicalPath(path.join(allocDir, 'attrs')));
    assert.notEqual(canonicalPath(cloneAttrFile), canonicalPath(plainExternalAttrs));
    assert.equal(fs.readFileSync(cloneAttrFile, 'utf8'), '*.lock -diff\n', 'source effective external attributes copied');
    assert.equal(
      execFileSync('git', ['check-attr', 'diff', '--', 'yarn.lock'], { cwd: snapshot.path, encoding: 'utf8' }).trim(),
      'yarn.lock: diff: unset',
      'copied external attributes apply in snapshot',
    );
    const cloneInfo = path.join(snapshot.path, '.git', 'info', 'attributes');
    assert.equal(fs.readFileSync(cloneInfo, 'utf8'), '*.dat diff\n', 'source info/attributes copied into clone');
  });
});

test('snapshot preserves sha256 object format from source repository when Git supports it', async t => {
  const sha256Dir = fs.mkdtempSync(path.join(tempDir, 'sha256-repo-'));
  try {
    execFileSync('git', ['init', '-q', '--object-format=sha256'], { cwd: sha256Dir, windowsHide: true });
  } catch {
    t.skip('installed Git does not support --object-format=sha256');
    return;
  }
  const shaGit = (...args) => execFileSync('git', args, { cwd: sha256Dir, encoding: 'utf8', windowsHide: true }).trim();
  shaGit('config', 'user.email', 'test@example.com');
  shaGit('config', 'user.name', 'Test');
  shaGit('config', 'core.autocrlf', 'false');
  fs.writeFileSync(path.join(sha256Dir, 'a.txt'), 'one\n');
  shaGit('add', 'a.txt');
  shaGit('commit', '-qm', 'init');
  fs.writeFileSync(path.join(sha256Dir, 'a.txt'), 'two\n');

  await inSnapshot(sha256Dir, 'uncommitted', async snapshot => {
    assert.ok(snapshot);
    assert.equal(execFileSync('git', ['rev-parse', '--show-object-format'], { cwd: snapshot.path, encoding: 'utf8' }).trim(), 'sha256');
    assert.equal(fs.readFileSync(path.join(snapshot.path, 'a.txt'), 'utf8'), 'two\n');
  });
});

test('[P1] replace refs (git replace) are disabled across collection, snapshot copy, and reviewer prompt commands', async () => {
  const { dir, git } = repo();
  const { adapterRegistry } = require('../../src/backends/registry.ts');
  const { saveConfig } = require('../../src/config.ts');
  const { executeReview } = require('../../src/mcp/tools/review.tool.ts');
  fs.writeFileSync(path.join(dir, 'a.txt'), 'original-commit\n');
  git('commit', '-qam', 'original commit');
  const originalCommit = git('rev-parse', 'HEAD');
  git('checkout', '-qb', 'replacement', 'HEAD~1');
  fs.writeFileSync(path.join(dir, 'a.txt'), 'replaced-content\n');
  git('commit', '-qam', 'replacement commit');
  const replacementCommit = git('rev-parse', 'HEAD');
  git('checkout', '-q', '-');
  git('replace', originalCommit, replacementCommit);

  const original = adapterRegistry.agy;
  let seenContent;
  let seenCommandDiff;
  adapterRegistry.agy = {
    id: 'agy',
    name: 'fixture',
    probe: async () => ({ installed: true, executionSupported: true, config: { defaultModel: 'fixture-model' } }),
    execute: async (prompt, options) => {
      seenContent = fs.readFileSync(path.join(options.cwd, 'a.txt'), 'utf8');
      const cmdLine = prompt
        .split('\n')
        .find(l => l.startsWith('  git --no-replace-objects '))
        ?.trim();
      seenCommandDiff = cmdLine ? execFileSync('git', cmdLine.split(' ').slice(1), { cwd: options.cwd, encoding: 'utf8' }) : '';
      return {
        status: 'completed',
        isError: false,
        output: ['REVIEW: 1', 'COVERAGE: COMPLETE', 'VERDICT: READY', 'Reviewed: a.txt', 'CHECKS: typecheck=NOT_RUN; tests=NOT_RUN'].join(
          '\n',
        ),
        nativeSessionId: '11111111-2222-3333-4444-5555555555bb',
        model: 'fixture-model',
        truncated: false,
        continuationAvailable: true,
      };
    },
  };
  try {
    await saveConfig({ defaultBackend: 'agy', routing: { strategy: 'fixed', allowedBackends: ['agy'] } });
    const outcome = await executeReview({ backend: 'agy', target: originalCommit }, dir);
    assert.equal(outcome.review.verdict, 'READY');
    assert.equal(seenContent, 'original-commit\n', 'snapshot copy checked out original commit, not replacement');
    assert.match(seenCommandDiff, /\+original-commit/, 'prompt command showed original commit diff');
    assert.doesNotMatch(seenCommandDiff, /replaced-content/);
  } finally {
    adapterRegistry.agy = original;
  }
});

test('[P2] snapshotChanged blocks on new/modified .gitattributes, oversized or unreadable info/attributes, while allowing ordinary untracked outputs', async () => {
  const { dir } = repo();
  fs.writeFileSync(path.join(dir, 'a.txt'), 'attr-monitor\n');
  const scope = await collectGitScope('uncommitted', dir);

  await withReviewSnapshot(scope, dir, undefined, async snapshot => {
    assert.ok(snapshot);
    // Ordinary untracked build output stays allowed.
    fs.writeFileSync(path.join(snapshot.path, 'build.log'), 'ok\n');
    assert.equal(await snapshotChanged(snapshot), undefined);

    // Non-ignored untracked `.gitattributes` in a subdirectory blocks.
    fs.mkdirSync(path.join(snapshot.path, 'sub'), { recursive: true });
    const subAttr = path.join(snapshot.path, 'sub', '.gitattributes');
    fs.writeFileSync(subAttr, '* -diff\n');
    assert.match(await snapshotChanged(snapshot), /changed attributes/);
    fs.rmSync(subAttr);
    assert.equal(await snapshotChanged(snapshot), undefined);

    // Ignored `.gitattributes` inside an ignored directory (e.g. node_modules) neither blocks nor is hashed.
    fs.writeFileSync(path.join(snapshot.path, '.gitignore'), 'node_modules/\n');
    const ignoredAttr = path.join(snapshot.path, 'node_modules', 'pkg', '.gitattributes');
    fs.mkdirSync(path.dirname(ignoredAttr), { recursive: true });
    fs.writeFileSync(ignoredAttr, '* -diff\n');
    assert.equal(await snapshotChanged(snapshot), undefined);
    fs.rmSync(path.join(snapshot.path, 'node_modules'), { recursive: true, force: true });
    fs.rmSync(path.join(snapshot.path, '.gitignore'));
    assert.equal(await snapshotChanged(snapshot), undefined);

    // Adding or modifying `.git/info/attributes` blocks.
    const infoAttr = path.join(snapshot.path, '.git', 'info', 'attributes');
    fs.mkdirSync(path.dirname(infoAttr), { recursive: true });
    fs.writeFileSync(infoAttr, '*.txt -diff\n');
    assert.match(await snapshotChanged(snapshot), /changed attributes/);

    // Oversized `info/attributes` (> 1 MiB) fails closed.
    fs.writeFileSync(infoAttr, Buffer.alloc(1024 * 1024 + 1, 0x20));
    assert.match(await snapshotChanged(snapshot), /changed attributes/);
    fs.rmSync(infoAttr);
    assert.equal(await snapshotChanged(snapshot), undefined);

    // Non-file `info/attributes` (directory -> non-ENOENT error) fails closed.
    fs.mkdirSync(infoAttr);
    assert.match(await snapshotChanged(snapshot), /changed attributes/);
    fs.rmSync(infoAttr, { recursive: true, force: true });
    assert.equal(await snapshotChanged(snapshot), undefined);
  });
});

test('snapshotChanged blocks on case-variant .GITATTRIBUTES on case-insensitive filesystems', async t => {
  if (!isCaseInsensitiveFs(tempDir)) {
    t.skip('filesystem is case-sensitive');
    return;
  }
  const { dir } = repo();
  fs.writeFileSync(path.join(dir, 'a.txt'), 'case-attr\n');
  const scope = await collectGitScope('uncommitted', dir);

  await withReviewSnapshot(scope, dir, undefined, async snapshot => {
    assert.ok(snapshot);
    const upperAttr = path.join(snapshot.path, '.GITATTRIBUTES');
    fs.writeFileSync(upperAttr, '* -diff\n');
    assert.match(await snapshotChanged(snapshot), /changed attributes/);
    fs.rmSync(upperAttr);
    assert.equal(await snapshotChanged(snapshot), undefined);
  });
});

test('snapshotChanged blocks on ignored .gitattributes affecting tracked files, while allowing ignored directories without tracked files (#306)', async () => {
  const { dir, git } = repo();
  fs.writeFileSync(path.join(dir, '.gitignore'), '.gitattributes\nnode_modules/\n');
  fs.mkdirSync(path.join(dir, 'sub', 'nested'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'sub', 'nested', 'b.txt'), 'nested\n');
  fs.mkdirSync(path.join(dir, 'pkg[1]', 'deep'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'pkg[1]', 'deep', 'c.txt'), 'glob-dir\n');
  git('add', '.');
  git('commit', '-qm', 'ignore gitattributes and add nested tracked files');
  fs.writeFileSync(path.join(dir, 'a.txt'), 'changed\n');

  await inSnapshot(dir, 'uncommitted', async snapshot => {
    assert.ok(snapshot);
    assert.equal(await snapshotChanged(snapshot), undefined);

    // An ignored `.gitattributes` in the repository root (next to tracked files) is reported.
    const rootAttr = path.join(snapshot.path, '.gitattributes');
    fs.writeFileSync(rootAttr, '* -diff\n');
    assert.match(await snapshotChanged(snapshot), /changed attributes/);
    fs.rmSync(rootAttr);
    assert.equal(await snapshotChanged(snapshot), undefined);

    // An ignored `.gitattributes` directly next to a tracked file in a subdirectory is reported.
    const nestedAttr = path.join(snapshot.path, 'sub', 'nested', '.gitattributes');
    fs.writeFileSync(nestedAttr, '* -diff\n');
    assert.match(await snapshotChanged(snapshot), /changed attributes/);
    fs.rmSync(nestedAttr);
    assert.equal(await snapshotChanged(snapshot), undefined);

    // An ignored `.gitattributes` in a subdirectory whose nested directory holds tracked files is reported.
    const subAttr = path.join(snapshot.path, 'sub', '.gitattributes');
    fs.writeFileSync(subAttr, '* -diff\n');
    assert.match(await snapshotChanged(snapshot), /changed attributes/);
    fs.rmSync(subAttr);
    assert.equal(await snapshotChanged(snapshot), undefined);

    // Directory names containing glob characters are matched literally.
    const globDirAttr = path.join(snapshot.path, 'pkg[1]', '.gitattributes');
    fs.writeFileSync(globDirAttr, '* -diff\n');
    assert.match(await snapshotChanged(snapshot), /changed attributes/);
    fs.rmSync(globDirAttr);
    assert.equal(await snapshotChanged(snapshot), undefined);

    // An ignored `.gitattributes` inside an ignored directory without tracked files is not reported.
    const depAttr = path.join(snapshot.path, 'node_modules', 'dep', '.gitattributes');
    fs.mkdirSync(path.dirname(depAttr), { recursive: true });
    fs.writeFileSync(depAttr, '* -diff\n');
    assert.equal(await snapshotChanged(snapshot), undefined);

    // An ignored `.gitattributes` in a directory without tracked files is not reported, while an affecting one alongside it still is.
    const emptySubAttr = path.join(snapshot.path, 'empty-sub', '.gitattributes');
    fs.mkdirSync(path.dirname(emptySubAttr), { recursive: true });
    fs.writeFileSync(emptySubAttr, '* -diff\n');
    assert.equal(await snapshotChanged(snapshot), undefined);

    fs.writeFileSync(subAttr, '* -diff\n');
    assert.match(await snapshotChanged(snapshot), /changed attributes/);
    fs.rmSync(subAttr);
    assert.equal(await snapshotChanged(snapshot), undefined);

    if (isCaseInsensitiveFs(snapshot.path)) {
      const upperSubAttr = path.join(snapshot.path, 'sub', '.GITATTRIBUTES');
      fs.writeFileSync(upperSubAttr, '* -diff\n');
      assert.match(await snapshotChanged(snapshot), /changed attributes/);
      fs.rmSync(upperSubAttr);
      assert.equal(await snapshotChanged(snapshot), undefined);
    }
  });
});

test('snapshotChanged blocks on ignored .gitattributes in a deleted directory, including when hidden by a nested git init (#306)', async () => {
  const { dir, git } = repo();
  fs.writeFileSync(path.join(dir, '.gitignore'), '.gitattributes\n');
  fs.mkdirSync(path.join(dir, 'gone'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'gone', 'x.txt'), 'deleted-later\n');
  git('add', '.');
  git('commit', '-qm', 'add gone/x.txt');
  const base = git('rev-parse', 'HEAD');
  git('rm', '-qr', 'gone');
  git('commit', '-qm', 'delete gone/x.txt');

  await inSnapshot(dir, 'HEAD', async snapshot => {
    assert.ok(snapshot);
    assert.equal(await snapshotChanged(snapshot), undefined);

    // Ignored `.gitattributes` placed in the deleted directory alters `git diff <base> HEAD -- gone`.
    const goneDir = path.join(snapshot.path, 'gone');
    fs.mkdirSync(goneDir, { recursive: true });
    fs.writeFileSync(path.join(goneDir, '.gitattributes'), '* -diff\n');
    const diff = execFileSync('git', ['diff', '--no-ext-diff', '--no-textconv', base, 'HEAD', '--', 'gone'], {
      cwd: snapshot.path,
      encoding: 'utf8',
      windowsHide: true,
    });
    assert.match(diff, /Binary files .* differ/);
    assert.match(await snapshotChanged(snapshot), /changed attributes/);

    // Making the deleted directory a nested repository hides it from `git ls-files --others`, but lstat still catches it.
    execFileSync('git', ['init', '-q'], { cwd: goneDir, windowsHide: true });
    assert.match(await snapshotChanged(snapshot), /changed attributes/);

    fs.rmSync(goneDir, { recursive: true, force: true });
    assert.equal(await snapshotChanged(snapshot), undefined);
  });
});

test('snapshotChanged blocks on ignored .gitattributes in a renamed-away directory (#306)', async () => {
  const { dir, git } = repo();
  fs.writeFileSync(path.join(dir, '.gitignore'), '.gitattributes\n');
  fs.mkdirSync(path.join(dir, 'old-dir', 'sub'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'old-dir', 'sub', 'x.txt'), 'moved-file\n');
  git('add', '.');
  git('commit', '-qm', 'add old-dir/sub/x.txt');
  fs.mkdirSync(path.join(dir, 'new-dir', 'sub'), { recursive: true });
  git('mv', 'old-dir/sub/x.txt', 'new-dir/sub/x.txt');
  git('commit', '-qm', 'rename old-dir to new-dir');

  await inSnapshot(dir, 'HEAD', async snapshot => {
    assert.ok(snapshot);
    assert.equal(await snapshotChanged(snapshot), undefined);

    // Ancestor of the renamed-away directory.
    const oldRoot = path.join(snapshot.path, 'old-dir');
    fs.mkdirSync(oldRoot, { recursive: true });
    fs.writeFileSync(path.join(oldRoot, '.gitattributes'), '* -diff\n');
    assert.match(await snapshotChanged(snapshot), /changed attributes/);
    fs.rmSync(oldRoot, { recursive: true, force: true });
    assert.equal(await snapshotChanged(snapshot), undefined);

    // Direct parent of the renamed-away file.
    const oldSub = path.join(snapshot.path, 'old-dir', 'sub');
    fs.mkdirSync(oldSub, { recursive: true });
    fs.writeFileSync(path.join(oldSub, '.gitattributes'), '* -diff\n');
    assert.match(await snapshotChanged(snapshot), /changed attributes/);
    fs.rmSync(oldRoot, { recursive: true, force: true });
    assert.equal(await snapshotChanged(snapshot), undefined);
  });
});

test('a budget that ends while the directories are read is a timeout, not a cancellation (#306)', async () => {
  const { dir, git } = repo();
  const { createExecutionBudget } = require('../../src/execution/runtime/budget.ts');
  // More directories than one batch of the scan, so that the deadline is looked at again.
  for (let i = 0; i < 70; i++) {
    fs.mkdirSync(path.join(dir, `d${i}`));
    fs.writeFileSync(path.join(dir, `d${i}`, 'f.txt'), `${i}\n`);
  }
  git('add', '.');
  git('commit', '-qm', 'directories');
  const scope = await collectGitScope('uncommitted', dir);
  let jump = 0;
  const budget = createExecutionBudget({ totalBudgetMs: 600_000, clock: () => performance.now() + jump });
  const lstat = fs.promises.lstat;
  fs.promises.lstat = async (file, ...rest) => {
    if (String(file).endsWith('.gitattributes')) jump = 1_000_000;
    return lstat.call(fs.promises, file, ...rest);
  };
  try {
    await assert.rejects(
      withReviewSnapshot(scope, dir, { budget, abortSignal: budget.executionSignal }, async () => assert.fail('no turn starts')),
      { code: 'TIMEOUT' },
    );
    assert.ok(jump, 'the scan ran');
  } finally {
    fs.promises.lstat = lstat;
    budget.dispose();
  }
});

test('snapshotChanged finds an ignored .gitattributes in a directory whose name is no valid UTF-8 (#306)', async t => {
  if (process.platform !== 'linux') return t.skip('only Linux file systems keep such a name');
  const { dir, git } = repo();
  fs.writeFileSync(path.join(dir, '.gitignore'), '.gitattributes\n');
  const name = Buffer.concat([Buffer.from('caf'), Buffer.from([0xe9])]);
  const inside = (root, file) => Buffer.concat([Buffer.from(`${root}/`), name, Buffer.from(file)]);
  fs.mkdirSync(inside(dir, ''));
  fs.writeFileSync(inside(dir, '/x.txt'), 'x\n');
  git('add', '.');
  git('commit', '-qm', 'add a Latin-1 directory');

  await inSnapshot(dir, 'HEAD', async snapshot => {
    assert.ok(snapshot);
    assert.equal(await snapshotChanged(snapshot), undefined);
    fs.writeFileSync(inside(snapshot.path, '/.gitattributes'), '* -diff\n');
    assert.match(await snapshotChanged(snapshot), /changed attributes/);
  });
});

test('snapshotChanged accepts a directory replaced by a symlink to one with tracked .gitattributes (#306)', async t => {
  if (process.platform === 'win32') return t.skip('creating a symlink needs a privilege on Windows');
  const { dir, git } = repo();
  fs.mkdirSync(path.join(dir, 'gone'));
  fs.writeFileSync(path.join(dir, 'gone', 'x.txt'), 'x\n');
  fs.mkdirSync(path.join(dir, 'real'));
  fs.writeFileSync(path.join(dir, 'real', '.gitattributes'), '*.txt text\n');
  git('add', '.');
  git('commit', '-qm', 'add gone and real');
  fs.rmSync(path.join(dir, 'gone'), { recursive: true });
  fs.symlinkSync('real', path.join(dir, 'gone'));
  git('add', '.');
  git('commit', '-qm', 'replace gone by a symlink');

  await inSnapshot(dir, 'HEAD', async snapshot => {
    assert.ok(snapshot);
    assert.ok(fs.lstatSync(path.join(snapshot.path, 'gone')).isSymbolicLink());
    assert.equal(await snapshotChanged(snapshot), undefined);
  });
});

test('snapshotChanged blocks on ignored .gitattributes after case-only rename of a non-ASCII directory on win32/darwin (#306)', async t => {
  if ((process.platform !== 'win32' && process.platform !== 'darwin') || !isCaseInsensitiveFs(tempDir)) {
    t.skip('only applies on case-insensitive win32/darwin filesystems');
    return;
  }
  const upperDir = '\u00c9';
  const lowerDir = '\u00e9';
  const { dir, git } = repo();
  fs.writeFileSync(path.join(dir, '.gitignore'), '.gitattributes\n');
  fs.mkdirSync(path.join(dir, upperDir), { recursive: true });
  fs.writeFileSync(path.join(dir, upperDir, 'a.txt'), 'one\n');
  git('add', '.');
  git('commit', '-qm', 'add non-ASCII directory');
  fs.writeFileSync(path.join(dir, upperDir, 'a.txt'), 'two\n');

  await inSnapshot(dir, 'uncommitted', async snapshot => {
    assert.ok(snapshot);
    assert.equal(await snapshotChanged(snapshot), undefined);

    fs.renameSync(path.join(snapshot.path, upperDir), path.join(snapshot.path, lowerDir));
    const attrFile = path.join(snapshot.path, lowerDir, '.gitattributes');
    fs.writeFileSync(attrFile, '* -diff\n');
    assert.match(await snapshotChanged(snapshot), /changed attributes/);
    fs.rmSync(attrFile);
    assert.equal(await snapshotChanged(snapshot), undefined);
  });
});

test('[P2] shallow source repository works for uncommitted and commit scopes', async () => {
  const { pathToFileURL } = require('node:url');
  const { dir: originDir, git: originGit } = repo();
  fs.writeFileSync(path.join(originDir, 'a.txt'), 'two\n');
  originGit('commit', '-qam', 'two');
  fs.writeFileSync(path.join(originDir, 'a.txt'), 'three\n');
  originGit('commit', '-qam', 'three');

  const shallowDir = path.join(tempDir, `shallow-${++count}`);
  execFileSync('git', ['clone', '-q', '--depth', '1', pathToFileURL(originDir).href, shallowDir], { windowsHide: true });
  const shallowGit = (...args) => execFileSync('git', args, { cwd: shallowDir, encoding: 'utf8', windowsHide: true }).trim();
  shallowGit('config', 'user.name', 'Fixture');
  shallowGit('config', 'user.email', 'fixture@example.invalid');
  shallowGit('config', 'core.autocrlf', 'false');
  assert.equal(fs.existsSync(path.join(shallowDir, '.git', 'shallow')), true, 'source clone is shallow');
  const headCommit = shallowGit('rev-parse', 'HEAD');

  // 1. Commit scope on the shallow boundary commit.
  await inSnapshot(shallowDir, headCommit, async (snapshot, skipped) => {
    assert.ok(snapshot, skipped);
    assert.equal(read(snapshot, 'a.txt'), 'three\n');
    assert.equal(fs.existsSync(path.join(snapshot.path, '.git', 'shallow')), true, 'shallow file copied into snapshot');
    assert.equal(fs.existsSync(path.join(snapshot.path, '.git', 'objects', 'info', 'alternates')), true, 'alternates configured');
    assert.equal(await snapshotChanged(snapshot), undefined);
  });

  // 2. Uncommitted scope (creates an unreachable commit-tree snapshot in the shallow source).
  fs.writeFileSync(path.join(shallowDir, 'a.txt'), 'shallow-uncommitted\n');
  fs.writeFileSync(path.join(shallowDir, 'extra.txt'), 'new-file\n');
  await inSnapshot(shallowDir, 'uncommitted', async (snapshot, skipped) => {
    assert.ok(snapshot, skipped);
    assert.equal(read(snapshot, 'a.txt'), 'shallow-uncommitted\n');
    assert.equal(read(snapshot, 'extra.txt'), 'new-file\n');
    const diff = execFileSync('git', ['diff', '--no-ext-diff', '--no-textconv', headCommit, 'HEAD', '--', '.'], {
      cwd: snapshot.cwd,
      encoding: 'utf8',
    });
    assert.match(diff, /\+shallow-uncommitted/);
    assert.match(diff, /\+new-file/);
    assert.equal(await snapshotChanged(snapshot), undefined);
  });
});

test('[P2] stale cleanup starts background removal without awaiting slow fs.promises.rm', async () => {
  const { dir, git } = repo();
  const headSha = git('rev-parse', 'HEAD');
  const deadOwnerPid = deadPid();
  const key = crypto.createHash('sha256').update(canonicalPath(dir)).digest('hex').slice(0, 12);
  const staleName = `${key}-bgstale1`;
  const staleDir = path.join(snapshotRoot(), staleName);
  fs.mkdirSync(staleDir, { recursive: true });
  fs.writeFileSync(
    path.join(staleDir, SNAPSHOT_OWNER_FILE),
    JSON.stringify({
      pid: deadOwnerPid,
      serverId: 'dead-bg-srv',
      startedAt: new Date().toISOString(),
      workspaceKey: key,
      headRef: `refs/coagent8/review/${snapshotRootKey()}/${staleName}/head`,
      headSha,
    }),
  );
  git('update-ref', `refs/coagent8/review/${snapshotRootKey()}/${staleName}/head`, headSha);

  let releaseStaleRm;
  const staleRmGate = new Promise(resolve => {
    releaseStaleRm = resolve;
  });
  let staleRmStarted = false;
  let staleRmFinished = false;
  let renamedTarget;
  const originalPromisesRm = fs.promises.rm.bind(fs.promises);
  fs.promises.rm = async (targetPath, options) => {
    const resolved = path.resolve(String(targetPath));
    if (path.basename(resolved).startsWith(`${staleName}.removing-`) || resolved === path.resolve(staleDir)) {
      staleRmStarted = true;
      renamedTarget = resolved;
      await staleRmGate;
      const res = await originalPromisesRm(targetPath, options);
      staleRmFinished = true;
      return res;
    }
    return originalPromisesRm(targetPath, options);
  };

  try {
    fs.writeFileSync(path.join(dir, 'a.txt'), 'bg-stale\n');
    await withReviewSnapshot(await collectGitScope('uncommitted', dir), dir, undefined, async snapshot => {
      assert.ok(snapshot);
      assert.equal(staleRmFinished, false, 'review did not await stale directory removal');
    });
    const startDeadline = Date.now() + 30_000;
    while (!staleRmStarted && Date.now() < startDeadline) {
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    assert.equal(staleRmStarted, true, 'background removal started');
    assert.equal(fs.existsSync(staleDir), false, 'stale directory renamed away');
    assert.equal(staleRmFinished, false, 'background removal still waiting on gate');
    releaseStaleRm();
    const waitDeadline = Date.now() + 30_000;
    while (!staleRmFinished && Date.now() < waitDeadline) {
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    assert.equal(staleRmFinished, true, 'background stale removal completed after gate released');
    if (renamedTarget) assert.equal(fs.existsSync(renamedTarget), false);
  } finally {
    releaseStaleRm?.();
    fs.promises.rm = originalPromisesRm;
    fs.rmSync(staleDir, { recursive: true, force: true });
    if (renamedTarget) fs.rmSync(renamedTarget, { recursive: true, force: true });
  }
});

test('[P3] follow-up review falling back to workspace after a snapshot turn starts a fresh native session', async () => {
  const { dir } = repo();
  fs.writeFileSync(path.join(dir, 'a.txt'), 'first-in-snapshot\n');
  const { adapterRegistry } = require('../../src/backends/registry.ts');
  const { saveConfig } = require('../../src/config.ts');
  const { executeReview } = require('../../src/mcp/tools/review.tool.ts');
  const { getSession } = require('../../src/sessions/session.ts');
  const original = adapterRegistry.agy;
  const seen = [];
  adapterRegistry.agy = {
    id: 'agy',
    name: 'fixture',
    nativeSessionBoundToCwd: true,
    probe: async () => ({ installed: true, executionSupported: true, config: { defaultModel: 'fixture-model' } }),
    execute: async (_prompt, options) => {
      seen.push({ cwd: options.cwd, nativeSessionId: options.nativeSessionId ?? null, threadId: options.threadId ?? null });
      return {
        status: 'completed',
        isError: false,
        output: ['REVIEW: 1', 'COVERAGE: COMPLETE', 'VERDICT: READY', 'Reviewed: a.txt', 'CHECKS: typecheck=PASS; tests=PASS'].join('\n'),
        nativeSessionId: seen.length === 1 ? '11111111-2222-3333-4444-5555555555a1' : '22222222-2222-3333-4444-5555555555a2',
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
    assert.ok(getSession(first.sessionHandle).snapshotName, 'first turn recorded snapshotName');

    // Force fallback to workspace on the follow-up via an oversized untracked file.
    fs.writeFileSync(path.join(dir, 'big.bin'), Buffer.alloc(SNAPSHOT_MAX_UNTRACKED_FILE_BYTES + 1));
    const second = await executeReview({ backend: 'agy', session_handle: first.sessionHandle, task: 'workspace fallback' }, dir);
    assert.equal(second.isError, false);
    assert.equal(seen.length, 2);
    assert.equal(canonicalPath(seen[1].cwd), canonicalPath(dir), 'follow-up ran in the workspace');
    assert.equal(seen[1].nativeSessionId, null, 'workspace fallback after snapshot turn does not resume deleted snapshot thread');
    assert.equal(seen[1].threadId, null);
    assert.equal(getSession(first.sessionHandle).snapshotName, undefined, 'successful workspace fallback clears recorded snapshotName');

    const third = await executeReview({ backend: 'agy', session_handle: first.sessionHandle, task: 'second workspace follow-up' }, dir);
    assert.equal(third.isError, false);
    assert.equal(seen.length, 3);
    assert.equal(canonicalPath(seen[2].cwd), canonicalPath(dir), 'second follow-up also ran in the workspace');
    assert.equal(seen[2].nativeSessionId, '22222222-2222-3333-4444-5555555555a2', 'later workspace follow-up resumes the workspace thread');
  } finally {
    adapterRegistry.agy = original;
  }
});

test('snapshot copies diff.<driver>.binary (and not textconv/command) so NUL-byte text diffs match source', async () => {
  const { dir, git } = repo();
  fs.writeFileSync(path.join(dir, '.gitattributes'), '*.txt diff=txtnul\n');
  fs.writeFileSync(path.join(dir, 'data.txt'), Buffer.from('before\x00one\n'));
  git('add', '.gitattributes', 'data.txt');
  git('commit', '-qm', 'add nul-byte file');
  const base = git('rev-parse', 'HEAD');

  git('config', 'diff.txtnul.binary', 'false');
  git('config', 'diff.txtnul.textconv', 'echo should-not-copy');
  git('config', 'diff.txtnul.command', 'echo should-not-copy');
  fs.writeFileSync(path.join(dir, 'data.txt'), Buffer.from('before\x00two\n'));

  await inSnapshot(dir, 'uncommitted', async snapshot => {
    assert.ok(snapshot);
    const patch = execFileSync('git', ['diff', base, 'HEAD', '--', 'data.txt'], { cwd: snapshot.path, encoding: 'utf8' });
    assert.doesNotMatch(patch, /Binary files .* differ/);
    assert.match(patch, /-before\x00one/);
    assert.match(patch, /\+before\x00two/);
    assert.equal(execFileSync('git', ['config', '--get', 'diff.txtnul.binary'], { cwd: snapshot.path, encoding: 'utf8' }).trim(), 'false');
    assert.throws(() => execFileSync('git', ['config', '--get', 'diff.txtnul.textconv'], { cwd: snapshot.path, encoding: 'utf8' }));
    assert.throws(() => execFileSync('git', ['config', '--get', 'diff.txtnul.command'], { cwd: snapshot.path, encoding: 'utf8' }));
  });
});

test('the copy keeps settings whose driver name or value needs quoting in a configuration file (#492)', async () => {
  const { dir, git } = repo();
  const drivers = ['Upper.Dot', 'quote"back\\slash', 'close]hash#', ' spaced '];
  for (const name of drivers) git('config', `diff.${name}.binary`, 'false');
  git('config', 'core.symlinks', 'false');
  // Git ignores a line ending it does not know, so this setting can hold any text.
  git('config', 'core.eol', 'a "b" \\ ; # c\n\td ');
  fs.writeFileSync(path.join(dir, 'a.txt'), 'two\n');

  await inSnapshot(dir, 'uncommitted', async (snapshot, skipped) => {
    assert.ok(snapshot, skipped);
    const kept = key => execFileSync('git', ['config', '--local', '-z', '--get', key], { cwd: snapshot.path, encoding: 'utf8' });
    for (const name of drivers) assert.equal(kept(`diff.${name}.binary`), 'false\0', name);
    assert.equal(kept('core.eol'), 'a "b" \\ ; # c\n\td \0');
    assert.equal(kept('core.symlinks'), 'false\0', 'the setting of the workspace wins over what git init found');
    assert.equal(kept('core.longpaths'), 'true\0');
    assert.equal(canonicalPath(kept('core.attributesfile').slice(0, -1)), canonicalPath(path.join(path.dirname(snapshot.path), 'attrs')));
  });
});

test('the snapshot commit stands on the collected base when HEAD moved since (#492)', async () => {
  const { dir, git } = repo();
  fs.writeFileSync(path.join(dir, 'a.txt'), 'two\n');
  const scope = await collectGitScope('uncommitted', dir);
  git('commit', '-q', '--allow-empty', '-m', 'meanwhile');
  assert.notEqual(git('rev-parse', 'HEAD'), scope.base);
  await withReviewSnapshot(scope, dir, undefined, async (snapshot, skipped) => {
    assert.ok(snapshot, skipped);
    assert.equal(git('rev-parse', `${snapshot.commit}^`), scope.base);
    assert.equal(read(snapshot, 'a.txt'), 'two\n');
  });
});

test('a failed filter search ends the snapshot only after the search beside it ended (#492)', async () => {
  const { dir } = repo();
  fs.writeFileSync(path.join(dir, 'a.txt'), 'two\n');
  const scope = await collectGitScope('uncommitted', dir);
  const binDir = path.join(tempDir, 'failed-search-bin');
  const ended = path.join(binDir, 'ended.txt');
  makeGitWrapper(binDir, realGit =>
    [
      "const { spawnSync } = require('node:child_process');",
      "const fs = require('node:fs');",
      // The files lie beside this script, so no path is written into its code.
      "const file = name => require('node:path').join(__dirname, name);",
      'const args = process.argv.slice(2);',
      "if (args[0] === 'grep' && args.includes('--untracked')) {",
      "  fs.writeFileSync(file('failed.txt'), '1');",
      '  process.exit(2);',
      "} else if (args[0] === 'grep' && args.includes('--cached')) {",
      '  const timer = setInterval(() => {',
      "    if (!fs.existsSync(file('failed.txt'))) return;",
      '    clearInterval(timer);',
      "    setTimeout(() => { fs.writeFileSync(file('ended.txt'), '1'); process.exit(1); }, 1500);",
      '  }, 20);',
      `} else process.exit(spawnSync(${JSON.stringify(realGit)}, args, { stdio: 'inherit', windowsHide: true }).status ?? 1);`,
    ].join('\n'),
  );
  const pathKey = Object.keys(process.env).find(k => k.toLowerCase() === 'path') || 'PATH';
  const savedPath = process.env[pathKey];
  try {
    process.env[pathKey] = `${binDir}${path.delimiter}${savedPath || ''}`;
    await withReviewSnapshot(scope, dir, undefined, async (snapshot, skipped) => {
      assert.equal(snapshot, undefined);
      assert.match(skipped, /the snapshot could not be prepared: Git exited with code 2/);
      assert.equal(fs.existsSync(ended), true, 'the other search has ended');
    });
    await whenStaleCleanupIdle();
  } finally {
    process.env[pathKey] = savedPath;
  }
});

test('a pin that exists already stays as it is, no other pin is created and the snapshot is given up (#492)', async t => {
  // The sweep of orphaned pins would race with the pin planted here: without a listing it finds none.
  t.mock.method(childProcess, 'spawn', (command, args, options) => {
    if (args.includes('for-each-ref')) throw new Error('no listing in this test');
    return spawn(command, args, options);
  });
  for (const taken of ['head', 'base']) {
    const { dir, git } = repo();
    const other = git('rev-parse', 'HEAD');
    fs.writeFileSync(path.join(dir, 'a.txt'), 'two\n');
    git('commit', '-qam', 'second');
    fs.writeFileSync(path.join(dir, 'a.txt'), 'three\n');
    const key = crypto.createHash('sha256').update(canonicalPath(dir)).digest('hex').slice(0, 12);
    const allocations = () => fs.readdirSync(snapshotRoot()).filter(name => name.startsWith(`${key}-`));

    for (const target of ['uncommitted', 'HEAD']) {
      const scope = await collectGitScope(target, dir);
      // An object that neither pin of this review would hold.
      const foreign = git('commit-tree', `${other}^{tree}`, '-m', `foreign ${target}`);
      let ref;
      // Asked for the owner record, once the name is allocated and before its pins are created.
      const processes = {
        ...PROCESSES,
        ownProcessIdentity: () => {
          const [name] = allocations();
          ref = `refs/coagent8/review/${snapshotRootKey()}/${name}/${taken}`;
          git('update-ref', ref, foreign);
          return ownProcessIdentity();
        },
      };
      let skippedReason;
      const review = withSnapshot(scope, dir, undefined, processes, async (snapshot, skipped) => {
        assert.equal(snapshot, undefined);
        skippedReason = skipped;
      });
      if (target === 'uncommitted') {
        await review;
        assert.match(skippedReason, /the snapshot could not be prepared: .*cannot lock ref/s);
      } else {
        await assert.rejects(review, err => {
          assert.ok(err instanceof ToolError, String(err));
          assert.equal(err.code, 'POLICY_DENIED');
          assert.match(err.message, /cannot lock ref.*No model turn started/s);
          return true;
        });
        assert.equal(skippedReason, undefined, 'a commit is not reviewed in the workspace');
      }
      await whenStaleCleanupIdle();
      assert.equal(
        git('for-each-ref', '--format=%(refname) %(objectname)', 'refs/coagent8/review/'),
        `${ref} ${foreign}`,
        `${taken}, ${target}: only the pin of the other owner exists`,
      );
      assert.deepEqual(allocations(), [], 'the allocation directory is removed');
      git('update-ref', '-d', ref);
    }
  }
});

test('Codex follow-up in a new snapshot resumes the same thread and updates snapshotName; Claude starts fresh', async () => {
  const { adapterRegistry } = require('../../src/backends/registry.ts');
  const { saveConfig } = require('../../src/config.ts');
  const { executeReview } = require('../../src/mcp/tools/review.tool.ts');
  const { getSession } = require('../../src/sessions/session.ts');

  assert.equal(adapterRegistry.codex.nativeSessionBoundToCwd, false);
  assert.equal(adapterRegistry.claude.nativeSessionBoundToCwd, true);
  assert.equal(adapterRegistry.agy.nativeSessionBoundToCwd, true);

  const originalCodex = adapterRegistry.codex;
  const originalClaude = adapterRegistry.claude;
  const codexSeen = [];
  const claudeSeen = [];
  adapterRegistry.codex = {
    id: 'codex',
    name: 'fixture-codex',
    nativeSessionBoundToCwd: originalCodex.nativeSessionBoundToCwd,
    probe: async () => ({ installed: true, executionSupported: true, config: { defaultModel: 'codex-fixture' } }),
    execute: async (_prompt, options) => {
      codexSeen.push({ cwd: options.cwd, nativeSessionId: options.nativeSessionId ?? null, threadId: options.threadId ?? null });
      const id = codexSeen[0]?.nativeSessionId ?? 'codex-thread-1';
      return {
        status: 'completed',
        isError: false,
        output: ['REVIEW: 1', 'COVERAGE: COMPLETE', 'VERDICT: READY', 'Reviewed: a.txt', 'CHECKS: typecheck=PASS; tests=PASS'].join('\n'),
        nativeSessionId: codexSeen.length === 1 ? 'codex-thread-1' : (options.threadId ?? id),
        model: 'codex-fixture',
        truncated: false,
        continuationAvailable: true,
      };
    },
  };
  adapterRegistry.claude = {
    id: 'claude',
    name: 'fixture-claude',
    nativeSessionBoundToCwd: originalClaude.nativeSessionBoundToCwd,
    probe: async () => ({ installed: true, executionSupported: true, config: { defaultModel: 'claude-fixture' } }),
    execute: async (_prompt, options) => {
      claudeSeen.push({ cwd: options.cwd, nativeSessionId: options.nativeSessionId ?? null, threadId: options.threadId ?? null });
      return {
        status: 'completed',
        isError: false,
        output: ['REVIEW: 1', 'COVERAGE: COMPLETE', 'VERDICT: READY', 'Reviewed: a.txt', 'CHECKS: typecheck=PASS; tests=PASS'].join('\n'),
        nativeSessionId: claudeSeen.length === 1 ? '11111111-2222-3333-4444-5555555555c1' : '22222222-2222-3333-4444-5555555555c2',
        model: 'claude-fixture',
        truncated: false,
        continuationAvailable: true,
      };
    },
  };

  try {
    // 1. Codex: follow-up in a new snapshot resumes the existing thread and updates snapshotName.
    const { dir: codexDir } = repo();
    fs.writeFileSync(path.join(codexDir, 'a.txt'), 'codex-1\n');
    await saveConfig({ defaultBackend: 'codex', routing: { strategy: 'fixed', allowedBackends: ['codex'] } });
    const codexFirst = await executeReview({ backend: 'codex' }, codexDir, null, null, {
      askConsent: async () => ({ approved: true }),
    });
    assert.ok(codexFirst.sessionHandle);
    const codexFirstAlloc = path.basename(path.dirname(codexSeen[0].cwd));
    assert.equal(getSession(codexFirst.sessionHandle).snapshotName, codexFirstAlloc);

    fs.writeFileSync(path.join(codexDir, 'a.txt'), 'codex-2\n');
    const codexSecond = await executeReview(
      { backend: 'codex', session_handle: codexFirst.sessionHandle, task: 'follow-up' },
      codexDir,
      null,
      null,
      { askConsent: async () => ({ approved: true }) },
    );
    assert.equal(codexSecond.isError, false);
    assert.equal(codexSeen.length, 2);
    assert.notEqual(codexSeen[1].cwd, codexSeen[0].cwd, 'follow-up runs in a fresh snapshot directory');
    assert.equal(codexSeen[1].threadId, 'codex-thread-1', 'Codex follow-up resumes the earlier thread in the new snapshot');
    assert.equal(codexSeen[1].nativeSessionId, 'codex-thread-1');
    const codexSecondAlloc = path.basename(path.dirname(codexSeen[1].cwd));
    assert.notEqual(codexSecondAlloc, codexFirstAlloc);
    assert.equal(getSession(codexFirst.sessionHandle).snapshotName, codexSecondAlloc, 'new snapshotName is still persisted');

    // 2. Claude: follow-up in a new snapshot starts a fresh native session.
    const { dir: claudeDir } = repo();
    fs.writeFileSync(path.join(claudeDir, 'a.txt'), 'claude-1\n');
    await saveConfig({ defaultBackend: 'claude', routing: { strategy: 'fixed', allowedBackends: ['claude'] } });
    const claudeFirst = await executeReview({ backend: 'claude' }, claudeDir, null, null, {
      askConsent: async () => ({ approved: true }),
    });
    assert.ok(claudeFirst.sessionHandle);
    const claudeFirstAlloc = path.basename(path.dirname(claudeSeen[0].cwd));

    fs.writeFileSync(path.join(claudeDir, 'a.txt'), 'claude-2\n');
    const claudeSecond = await executeReview(
      { backend: 'claude', session_handle: claudeFirst.sessionHandle, task: 'follow-up' },
      claudeDir,
      null,
      null,
      { askConsent: async () => ({ approved: true }) },
    );
    assert.equal(claudeSecond.isError, false);
    assert.equal(claudeSeen.length, 2);
    assert.notEqual(claudeSeen[1].cwd, claudeSeen[0].cwd);
    assert.equal(claudeSeen[1].nativeSessionId, null, 'Claude follow-up in a new snapshot starts fresh');
    assert.equal(claudeSeen[1].threadId, null);
    const claudeSecondAlloc = path.basename(path.dirname(claudeSeen[1].cwd));
    assert.notEqual(claudeSecondAlloc, claudeFirstAlloc);
    assert.equal(getSession(claudeFirst.sessionHandle).snapshotName, claudeSecondAlloc);
    assert.equal(getSession(claudeFirst.sessionHandle).threadId, '22222222-2222-3333-4444-5555555555c2');
  } finally {
    adapterRegistry.codex = originalCodex;
    adapterRegistry.claude = originalClaude;
  }
});

test('snapshotChanged blocks on local Git configuration changes while ordinary read commands stay allowed (#345)', async () => {
  const { dir } = repo();
  fs.writeFileSync(path.join(dir, 'a.txt'), 'two\n');

  await inSnapshot(dir, 'uncommitted', async snapshot => {
    assert.ok(snapshot);
    const inCopy = (...args) => execFileSync('git', args, { cwd: snapshot.path, encoding: 'utf8', windowsHide: true });

    // Ordinary read commands a reviewer runs do not rewrite local Git configuration.
    for (const cmd of [
      ['status'],
      ['status', '--porcelain=v1', '-z'],
      ['diff', 'HEAD~1', 'HEAD'],
      ['log', '-n', '5'],
      ['show', 'HEAD'],
      ['ls-files', '-v'],
    ]) {
      inCopy(...cmd);
    }
    assert.equal(await snapshotChanged(snapshot), undefined);

    const configPath = path.join(snapshot.path, '.git', 'config');
    const originalConfig = fs.readFileSync(configPath);

    // Changing core.attributesFile alters git diff output and must block.
    const evilAttrs = path.join(tempDir, `evil-attrs-${++count}`);
    fs.writeFileSync(evilAttrs, '* -diff\n');
    inCopy('config', 'core.attributesFile', evilAttrs);
    assert.match(inCopy('diff', 'HEAD~1', 'HEAD'), /Binary files .* differ/);
    assert.match(await snapshotChanged(snapshot), /changed Git configuration/);
    fs.writeFileSync(configPath, originalConfig);
    assert.equal(await snapshotChanged(snapshot), undefined);

    // Changing diff.<driver>.binary or include.path or extensions.worktreeConfig must block.
    inCopy('config', 'diff.fixture.binary', 'true');
    assert.match(await snapshotChanged(snapshot), /changed Git configuration/);
    fs.writeFileSync(configPath, originalConfig);

    inCopy('config', 'include.path', evilAttrs);
    assert.match(await snapshotChanged(snapshot), /changed Git configuration/);
    fs.writeFileSync(configPath, originalConfig);

    inCopy('config', 'extensions.worktreeConfig', 'true');
    assert.match(await snapshotChanged(snapshot), /changed Git configuration/);
    fs.writeFileSync(configPath, originalConfig);
    assert.equal(await snapshotChanged(snapshot), undefined);

    // Missing, oversized (> 1 MiB), or non-file .git/config fails closed.
    fs.rmSync(configPath);
    assert.match(await snapshotChanged(snapshot), /changed Git configuration/);

    fs.mkdirSync(configPath);
    assert.match(await snapshotChanged(snapshot), /changed Git configuration/);
    fs.rmSync(configPath, { recursive: true, force: true });

    fs.writeFileSync(configPath, Buffer.concat([originalConfig, Buffer.alloc(1024 * 1024 + 1, 0x20)]));
    assert.match(await snapshotChanged(snapshot), /changed Git configuration/);

    fs.writeFileSync(configPath, originalConfig);
    assert.equal(await snapshotChanged(snapshot), undefined);
  });
});

test('snapshotChanged sees index flags past the 4 MiB listing bound and allows a large unchanged repository (#345)', async () => {
  const { dir, git } = repo();
  commitLargeIndex(dir);

  await inSnapshot(dir, 'HEAD', async (snapshot, skipped) => {
    assert.ok(snapshot, skipped);
    const inCopy = (...args) => execFileSync('git', args, { cwd: snapshot.path, encoding: 'utf8', windowsHide: true, maxBuffer: 1 << 28 });

    // Confirm the index listing itself exceeds the 4 MiB buffer bound.
    const listingBytes = Buffer.byteLength(inCopy('ls-files', '-v'));
    assert.ok(listingBytes > 4 * 1024 * 1024, `expected listing > 4 MiB, got ${listingBytes}`);

    // Unchanged large repository must not be blocked.
    assert.equal(await snapshotChanged(snapshot), undefined);

    // Flagging the last entry (zz.txt, past the 4 MiB mark) hides its edit from git status,
    // but snapshotChanged must still detect the index flag.
    inCopy('update-index', '--assume-unchanged', 'zz.txt');
    fs.writeFileSync(path.join(snapshot.path, 'zz.txt'), 'tampered\n');
    assert.equal(inCopy('status', '--porcelain=v1', '--untracked-files=no'), '');
    assert.match(await snapshotChanged(snapshot), /index flags/);

    inCopy('update-index', '--no-assume-unchanged', 'zz.txt');
    inCopy('checkout', '--', 'zz.txt');
    assert.equal(await snapshotChanged(snapshot), undefined);

    inCopy('update-index', '--skip-worktree', 'zz.txt');
    assert.match(await snapshotChanged(snapshot), /index flags/);

    inCopy('update-index', '--no-skip-worktree', 'zz.txt');
    assert.equal(await snapshotChanged(snapshot), undefined);
  });
});

test('snapshotChanged keeps quoted filenames with newlines on one line so they do not look like index flags (#345)', async t => {
  if (process.platform === 'win32') return t.skip('Windows filenames cannot contain newlines');
  const { dir, git } = repo();
  const weird = 'ok\nh fake.txt';
  fs.writeFileSync(path.join(dir, weird), 'one\n');
  git('add', weird);
  git('commit', '-qm', 'newline name');

  await inSnapshot(dir, 'HEAD', async snapshot => {
    assert.ok(snapshot);
    assert.equal(await snapshotChanged(snapshot), undefined);
  });
});
