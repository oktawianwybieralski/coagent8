'use strict';

/**
 * #213, #286, #287, #290, #292: the reviewed state in its own lightweight shared clone.
 *
 * Verifies, on a real Git repository:
 * - uncommitted: staged, unstaged and untracked content, without touching the user's index;
 * - staged: the index only, not unstaged edits;
 * - commit, branch and range: the target revision;
 * - `git diff <base> HEAD` in the copy shows the change for committed and uncommitted scopes;
 * - the copy is not in `git worktree list`, uses alternates, copies checkout settings, and disables hooks;
 * - pin refs (`refs/coagent8/review/<name>/head` and `/base`) exist during and are gone after;
 * - two concurrent reviews of one workspace run in their own snapshots;
 * - leftovers with a dead PID or inactive own-PID token are removed, live/unmarked ones untouched;
 * - legacy registered worktree (`<root>/<key>`) and its ref are removed once without pruning user worktrees;
 * - untracked files over bounds, filter attributes, submodules/gitlinks, and missing subdirectory refusals/fallbacks;
 * - cancelled and teardown-bounded cleanup, including background removal keeping token & marker until done;
 * - untracked output does not block, tracked change does (#292);
 * - session follow-up reuses its snapshot directory, falling back with a warning when busy.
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
  if (createdPath) {
    assert.equal(fs.existsSync(createdPath), false, 'the clone directory is removed');
    assert.equal(fs.existsSync(`${createdPath}.owner`), false, 'the ownership marker is removed');
  }
  const worktrees = execFileSync('git', ['worktree', 'list', '--porcelain'], { cwd: dir, encoding: 'utf8' });
  assert.equal((worktrees.match(/^worktree /gm) ?? []).length, 1, 'only the main work tree remains');
  assert.equal(execFileSync('git', ['for-each-ref', 'refs/coagent8'], { cwd: dir, encoding: 'utf8' }).trim(), '', 'pin refs are removed');
  return seen;
}

const read = (snapshot, file) => fs.readFileSync(path.join(snapshot.cwd, file), 'utf8');

function findDeadPid() {
  const dead = spawnSync(process.execPath, ['-e', 'process.exit(0)'], { windowsHide: true });
  const pid = dead.pid;
  assert.ok(Number.isSafeInteger(pid) && pid > 0);
  return pid;
}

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

test('a cancelled call still removes its snapshot, pin refs, and owner marker', async () => {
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
    assert.equal(path.dirname(seenCwd), snapshotRoot());
    assert.equal(seenContent, 'changed\n');
    assert.equal(fs.existsSync(seenCwd), false);
    assert.equal(fs.existsSync(`${seenCwd}.owner`), false);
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
  const name = path.basename(target);
  const wsKey = crypto.createHash('sha256').update(canonicalPath(dir)).digest('hex').slice(0, 12);
  fs.mkdirSync(snapshotRoot(), { recursive: true });
  fs.writeFileSync(`${target}.owner`, JSON.stringify({ pid: findDeadPid(), token: 'dead0000', workspaceKey: wsKey }));
  git('update-ref', `refs/coagent8/review/${name}/head`, 'HEAD');
  git('update-ref', `refs/coagent8/review/${name}/base`, 'HEAD');
  execFileSync('git', ['clone', '--shared', '--no-checkout', dir, target], { cwd: snapshotRoot(), windowsHide: true });
  fs.writeFileSync(path.join(dir, 'big.bin'), Buffer.alloc(SNAPSHOT_MAX_UNTRACKED_FILE_BYTES + 1));
  await inSnapshot(dir, 'uncommitted', async snapshot => assert.equal(snapshot, undefined));
  assert.equal(fs.existsSync(target), false, 'leftover directory removed');
  assert.equal(fs.existsSync(`${target}.owner`), false, 'leftover ownership marker removed');
  assert.equal(git('for-each-ref', `refs/coagent8/review/${name}`), '', 'leftover pin refs removed');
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

test('snapshot is a shared clone (not in git worktree list), has owner marker and pin refs during the review, and removes them after (#287)', async () => {
  const { dir, git } = repo();
  const rootCommit = git('rev-parse', 'HEAD');
  fs.writeFileSync(path.join(dir, 'a.txt'), 'shared-clone\n');

  // 1. Uncommitted review creates both head and base pin refs, owner marker, and alternates, without adding a worktree.
  await inSnapshot(dir, 'uncommitted', async snapshot => {
    assert.ok(snapshot);
    const name = path.basename(snapshot.path);
    assert.equal((git('worktree', 'list', '--porcelain').match(/^worktree /gm) ?? []).length, 1, 'not in git worktree list');
    assert.equal(fs.statSync(path.join(snapshot.path, '.git')).isDirectory(), true, 'snapshot is its own repository');
    assert.equal(
      fs.existsSync(path.join(snapshot.path, '.git', 'objects', 'info', 'alternates')),
      true,
      'borrows objects through alternates',
    );
    assert.equal(execFileSync('git', ['config', '--get', 'core.longpaths'], { cwd: snapshot.path, encoding: 'utf8' }).trim(), 'true');
    assert.equal(execFileSync('git', ['config', '--get', 'core.autocrlf'], { cwd: snapshot.path, encoding: 'utf8' }).trim(), 'false');
    const marker = JSON.parse(fs.readFileSync(`${snapshot.path}.owner`, 'utf8'));
    assert.equal(marker.pid, process.pid);
    assert.equal(typeof marker.token, 'string');
    assert.equal(typeof marker.workspaceKey, 'string');
    assert.equal(typeof marker.createdAt, 'string');
    const headPin = git('rev-parse', '--verify', `refs/coagent8/review/${name}/head`);
    const basePin = git('rev-parse', '--verify', `refs/coagent8/review/${name}/base`);
    assert.equal(headPin, snapshot.commit);
    assert.equal(basePin, rootCommit);
  });

  // 2. Root commit scope has no base: only the head pin ref is created.
  await inSnapshot(dir, rootCommit, async snapshot => {
    assert.ok(snapshot);
    const name = path.basename(snapshot.path);
    assert.equal(git('rev-parse', '--verify', `refs/coagent8/review/${name}/head`), rootCommit);
    assert.equal(git('for-each-ref', `refs/coagent8/review/${name}/base`), '');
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

test('crashed server leftover with dead pid or inactive own-pid token is cleaned while live pid or unmarked dir is untouched (#290)', async () => {
  const { dir, git } = repo();
  const deadPid = findDeadPid();
  const sibling = spawnLiveSibling();

  const key = crypto.createHash('sha256').update(canonicalPath(dir)).digest('hex').slice(0, 12);
  const deadName = `${key}-dead0001`;
  const staleOwnName = `${key}-own00002`;
  const liveName = `${key}-live0003`;
  const unmarkedName = `${key}-keep0004`;
  const deadTarget = path.join(snapshotRoot(), deadName);
  const staleOwnTarget = path.join(snapshotRoot(), staleOwnName);
  const liveTarget = path.join(snapshotRoot(), liveName);
  const unmarkedTarget = path.join(snapshotRoot(), unmarkedName);

  fs.mkdirSync(snapshotRoot(), { recursive: true });
  for (const [name, target, owner] of [
    [deadName, deadTarget, { pid: deadPid, token: 'dead1111', workspaceKey: key }],
    [staleOwnName, staleOwnTarget, { pid: process.pid, token: 'stale2222', workspaceKey: key }],
    [liveName, liveTarget, { pid: sibling.pid, token: 'other3333', workspaceKey: key }],
  ]) {
    fs.writeFileSync(`${target}.owner`, JSON.stringify(owner));
    git('update-ref', `refs/coagent8/review/${name}/head`, 'HEAD');
    git('update-ref', `refs/coagent8/review/${name}/base`, 'HEAD');
    execFileSync('git', ['clone', '--shared', '--no-checkout', dir, target], { cwd: snapshotRoot(), windowsHide: true });
  }
  fs.mkdirSync(unmarkedTarget, { recursive: true });
  fs.writeFileSync(path.join(unmarkedTarget, 'keep.txt'), 'unmarked');
  git('update-ref', `refs/coagent8/review/${unmarkedName}/head`, 'HEAD');

  try {
    fs.writeFileSync(path.join(dir, 'a.txt'), 'current\n');
    await withReviewSnapshot(await collectGitScope('uncommitted', dir), dir, undefined, async snapshot => {
      assert.ok(snapshot);
      assert.equal(fs.existsSync(deadTarget), false, 'dead-pid leftover directory removed');
      assert.equal(fs.existsSync(`${deadTarget}.owner`), false, 'dead-pid leftover marker removed');
      assert.equal(git('for-each-ref', `refs/coagent8/review/${deadName}`), '', 'dead-pid leftover pin refs removed');
      assert.equal(fs.existsSync(staleOwnTarget), false, 'inactive same-pid token leftover directory removed');
      assert.equal(fs.existsSync(`${staleOwnTarget}.owner`), false, 'inactive same-pid token leftover marker removed');
      assert.equal(git('for-each-ref', `refs/coagent8/review/${staleOwnName}`), '', 'inactive same-pid token leftover pin refs removed');
      assert.equal(fs.existsSync(liveTarget), true, 'another live process snapshot untouched');
      assert.equal(fs.existsSync(`${liveTarget}.owner`), true, 'another live process marker untouched');
      assert.ok(git('for-each-ref', `refs/coagent8/review/${liveName}`).includes('head'), 'another live process ref untouched');
      assert.equal(fs.existsSync(unmarkedTarget), true, 'unmarked directory untouched');
      assert.ok(git('for-each-ref', `refs/coagent8/review/${unmarkedName}`).includes('head'), 'unmarked ref untouched');
    });
  } finally {
    sibling.stop();
    fs.rmSync(`${liveTarget}.owner`, { force: true });
    fs.rmSync(liveTarget, { recursive: true, force: true });
    fs.rmSync(unmarkedTarget, { recursive: true, force: true });
    for (const ref of [
      `refs/coagent8/review/${liveName}/head`,
      `refs/coagent8/review/${liveName}/base`,
      `refs/coagent8/review/${unmarkedName}/head`,
    ]) {
      try {
        git('update-ref', '-d', ref);
      } catch {
        /* ignore */
      }
    }
  }
});

test('legacy registered worktree at <root>/<workspaceKey> is removed once along with its ref without pruning other worktrees', async () => {
  const { dir, git } = repo();
  const gitCommonDir = path.resolve(dir, git('rev-parse', '--git-common-dir'));
  const key = crypto.createHash('sha256').update(canonicalPath(dir)).digest('hex').slice(0, 12);
  const legacyDir = path.join(snapshotRoot(), key);
  const legacyRef = `refs/coagent8/review/${key}`;

  // Create an unrelated offline user worktree so any `git worktree prune` would delete its admin dir.
  const userWt = path.join(tempDir, 'offline-user-worktree');
  const userAdmin = path.join(gitCommonDir, 'worktrees', path.basename(userWt));
  git('worktree', 'add', '--detach', userWt, 'HEAD');
  fs.rmSync(userWt, { recursive: true, force: true });
  assert.equal(fs.existsSync(userAdmin), true, 'unrelated offline user worktree admin exists beforehand');

  // Create the legacy registered worktree + ref from develop.
  fs.mkdirSync(snapshotRoot(), { recursive: true });
  git('update-ref', legacyRef, 'HEAD');
  git('worktree', 'add', '--detach', legacyDir, 'HEAD');

  try {
    fs.writeFileSync(path.join(dir, 'a.txt'), 'legacy cleanup\n');
    const scope = await collectGitScope('uncommitted', dir);
    await withReviewSnapshot(scope, dir, undefined, async snapshot => {
      assert.ok(snapshot);
      assert.equal(fs.existsSync(legacyDir), false, 'legacy registered worktree directory removed');
      assert.equal(git('for-each-ref', legacyRef), '', 'legacy ref removed');
      assert.equal(fs.existsSync(userAdmin), true, 'unrelated offline user worktree preserved (no git worktree prune)');
      const list = git('worktree', 'list', '--porcelain');
      assert.equal(list.includes(legacyDir), false, 'legacy worktree unregistered');
      assert.equal(list.includes(snapshot.path), false, 'new snapshot clone is not registered as a worktree');
    });
  } finally {
    fs.rmSync(userAdmin, { recursive: true, force: true });
    try {
      git('worktree', 'remove', '--force', '--force', legacyDir);
    } catch {
      fs.rmSync(legacyDir, { recursive: true, force: true });
    }
    try {
      git('update-ref', '-d', legacyRef);
    } catch {
      /* ignore */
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
    const key = crypto.createHash('sha256').update(canonicalPath(dir)).digest('hex').slice(0, 12);
    const firstName = path.basename(firstCwd);
    fs.writeFileSync(`${firstCwd}.owner`, JSON.stringify({ pid: sibling.pid, token: 'busy0001', workspaceKey: key }));
    git('update-ref', `refs/coagent8/review/${firstName}/head`, 'HEAD');
    execFileSync('git', ['clone', '--shared', '--no-checkout', dir, firstCwd], { cwd: snapshotRoot(), windowsHide: true });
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
      fs.rmSync(`${firstCwd}.owner`, { force: true });
      fs.rmSync(firstCwd, { recursive: true, force: true });
      try {
        git('update-ref', '-d', `refs/coagent8/review/${firstName}/head`);
      } catch {
        /* ignore */
      }
    }
  } finally {
    adapterRegistry.agy = original;
  }
});

test('legacy review session without snapshotName removes legacy worktree and reuses bare workspace key, falling back if busy', async () => {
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
    // Pre-existing registered legacy worktree at <root>/<key> is cleaned up so the legacy session can reuse <root>/<key> as a clone.
    fs.mkdirSync(snapshotRoot(), { recursive: true });
    git('update-ref', legacyRef, 'HEAD');
    git('worktree', 'add', '--detach', legacyDir, 'HEAD');

    const legacySess = createSession('agy', dir, '11111111-2222-3333-4444-555555555599');
    assert.equal(legacySess.snapshotName, undefined);

    await executeReview({ backend: 'agy', session_handle: legacySess.sessionHandle, instructions: 'legacy follow-up' }, dir);
    assert.equal(seenCwds[0], legacyDir, 'legacy session without snapshotName reuses bare workspace key');
    assert.equal(getSession(legacySess.sessionHandle).snapshotName, key);
    assert.equal((git('worktree', 'list', '--porcelain').match(/^worktree /gm) ?? []).length, 1);

    // If a legacy session without snapshotName finds the bare workspace key directory busy, it falls back with warning.
    const busyLegacy = createSession('agy', dir, '11111111-2222-3333-4444-555555555599');
    const sibling = spawnLiveSibling();
    fs.writeFileSync(path.join(dir, 'a.txt'), 'legacy-busy\n');
    fs.writeFileSync(`${legacyDir}.owner`, JSON.stringify({ pid: sibling.pid, token: 'busy0002', workspaceKey: key }));
    git('update-ref', `refs/coagent8/review/${key}/head`, 'HEAD');
    execFileSync('git', ['clone', '--shared', '--no-checkout', dir, legacyDir], { cwd: snapshotRoot(), windowsHide: true });
    try {
      const busy = await executeReview({ backend: 'agy', session_handle: busyLegacy.sessionHandle, instructions: 'busy legacy' }, dir);
      assert.notEqual(seenCwds[1], legacyDir);
      assert.ok((busy.warnings ?? []).some(w => /native session resume may start fresh/i.test(w)));
    } finally {
      sibling.stop();
      fs.rmSync(`${legacyDir}.owner`, { force: true });
      fs.rmSync(legacyDir, { recursive: true, force: true });
      try {
        git('update-ref', '-d', `refs/coagent8/review/${key}/head`);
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
    execute: async (_prompt, options) => {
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
    const key = crypto.createHash('sha256').update(canonicalPath(dir)).digest('hex').slice(0, 12);
    fs.writeFileSync(`${seenCwds[0]}.owner`, JSON.stringify({ pid: sibling.pid, token: 'busy0003', workspaceKey: key }));
    git('update-ref', `refs/coagent8/review/${originalName}/head`, 'HEAD');
    execFileSync('git', ['clone', '--shared', '--no-checkout', dir, seenCwds[0]], { cwd: snapshotRoot(), windowsHide: true });
    failTurn = true;
    fs.writeFileSync(path.join(dir, 'a.txt'), 'changed-before-fail\n');
    try {
      const failed = await executeReview({ backend: 'agy', session_handle: first.sessionHandle, instructions: 'failed follow-up' }, dir);
      assert.notEqual(seenCwds[1], seenCwds[0], 'ran in a fallback directory');
      assert.equal(failed.isError, true);
      assert.equal(getSession(first.sessionHandle).snapshotName, originalName, 'failed follow-up kept original snapshotName');
    } finally {
      sibling.stop();
      fs.rmSync(`${seenCwds[0]}.owner`, { force: true });
      fs.rmSync(seenCwds[0], { recursive: true, force: true });
      try {
        git('update-ref', '-d', `refs/coagent8/review/${originalName}/head`);
      } catch {
        /* ignore */
      }
    }
  } finally {
    adapterRegistry.agy = original;
  }
});

test('failed snapshot allocation cleans up without deleting a concurrent review at preferredName', async () => {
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

test('cleanup Git commands are bounded by remaining teardown allowance and stop when no time is left', async () => {
  const { dir } = repo();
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
    assert.equal(fs.existsSync(leftPath), true, 'snapshot left for leftover cleanup when 0 ms teardown time remained');
    assert.equal(fs.existsSync(`${leftPath}.owner`), true);
  } finally {
    expiredTeardown.dispose();
  }
  await inSnapshot(dir, 'uncommitted', async snapshot => {
    assert.ok(snapshot);
    assert.equal(fs.existsSync(leftPath), false, 'later review reclaimed inactive snapshot left after expired teardown');
    assert.equal(fs.existsSync(`${leftPath}.owner`), false);
  });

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
    assert.equal(fs.existsSync(slowLeftPath), true, 'snapshot directory kept when ref deletion exceeded teardown allowance');
    assert.equal(fs.existsSync(`${slowLeftPath}.owner`), true);
  } finally {
    process.env[pathKey] = savedPath;
    shortTeardown.dispose();
  }
  await inSnapshot(dir, 'uncommitted', async snapshot => {
    assert.ok(snapshot);
    assert.equal(fs.existsSync(slowLeftPath), false, 'later review reclaimed snapshot after slow teardown cutoff');
  });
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
    assert.equal(fs.existsSync(deleteMarker), false);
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
    assert.equal(fs.existsSync(deleteMarker), false, 'caller-aborted cleanup stopped when budget clock expired');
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

test('leftover removal propagates cancellation before deleting directories', async () => {
  const { dir, git } = repo();
  const deadPid = findDeadPid();
  const key = crypto.createHash('sha256').update(canonicalPath(dir)).digest('hex').slice(0, 12);
  const deadName = `${key}-deadcanc`;
  const deadDir = path.join(snapshotRoot(), deadName);
  const deadHeadRef = `refs/coagent8/review/${deadName}/head`;
  fs.mkdirSync(snapshotRoot(), { recursive: true });
  fs.writeFileSync(`${deadDir}.owner`, JSON.stringify({ pid: deadPid, token: 'deadcanc', workspaceKey: key }));
  git('update-ref', deadHeadRef, 'HEAD');
  execFileSync('git', ['clone', '--shared', '--no-checkout', dir, deadDir], { cwd: snapshotRoot(), windowsHide: true });

  const binDir = path.join(tempDir, 'cancel-leftover-bin');
  const deleteStarted = path.join(binDir, 'delete-started.txt');
  makeGitWrapper(binDir, realGit =>
    [
      "const { spawn } = require('node:child_process');",
      "const fs = require('node:fs');",
      `const realGit = ${JSON.stringify(realGit)};`,
      `const deleteStarted = ${JSON.stringify(deleteStarted)};`,
      'const args = process.argv.slice(2);',
      'const run = () => {',
      "  const child = spawn(realGit, args, { stdio: 'inherit', windowsHide: true });",
      "  child.on('exit', (code, signal) => { if (signal) process.kill(process.pid, signal); else process.exit(code ?? 1); });",
      '};',
      "if (args[0] === 'update-ref' && args.includes('-d')) { fs.writeFileSync(deleteStarted, '1'); setTimeout(run, 5000); } else run();",
    ].join('\n'),
  );

  const scope = await collectGitScope('uncommitted', dir);
  const controller = new AbortController();
  const pathKey = Object.keys(process.env).find(k => k.toLowerCase() === 'path') || 'PATH';
  const savedPath = process.env[pathKey];
  const hasReclaim = () => fs.readdirSync(snapshotRoot()).some(f => f.startsWith(`${deadName}.reclaim-`));
  try {
    process.env[pathKey] = `${binDir}${path.delimiter}${savedPath || ''}`;
    const call = withReviewSnapshot(scope, dir, { abortSignal: controller.signal }, async () => {});
    const deadline = Date.now() + 10_000;
    while (!fs.existsSync(deleteStarted) && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    assert.equal(fs.existsSync(deleteStarted), true, 'leftover ref delete started before abort');
    controller.abort();
    await assert.rejects(call, err => err instanceof ToolError && err.code === 'ABORTED');
    assert.equal(fs.existsSync(deadDir), true, 'snapshot directory was not deleted after cancellation');
    assert.equal(hasReclaim(), true, 'reclaim claim file kept when leftover removal cancelled');
  } finally {
    process.env[pathKey] = savedPath;
    for (const f of fs.readdirSync(snapshotRoot())) {
      if (f.startsWith(`${deadName}.owner`) || f.startsWith(`${deadName}.reclaim-`)) {
        fs.rmSync(path.join(snapshotRoot(), f), { force: true });
      }
    }
    fs.rmSync(deadDir, { recursive: true, force: true });
    try {
      git('update-ref', '-d', deadHeadRef);
    } catch {
      /* ignore */
    }
  }
});

test('slow directory removal continues in background and keeps active token and marker until done, even after failure', async () => {
  const { dir, git } = repo();
  const { createExecutionBudget } = require('../../src/execution/runtime/budget.ts');
  const scope = await collectGitScope('uncommitted', dir);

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
      } else if (mode === 'reject-after-wait') {
        await releaseSlowRm;
      }
    }
    return originalPromisesRm(targetPath, options);
  };

  const budget1 = createExecutionBudget({ totalBudgetMs: 15_000, teardownAllowanceMs: 1_000 });
  let slowPath;
  let failPath;
  try {
    // 1. Slow background removal returns at deadline and keeps token + .owner active until rm finishes.
    const started = performance.now();
    slowPath = await withReviewSnapshot(scope, dir, { budget: budget1 }, async snapshot => {
      assert.ok(snapshot);
      trackedTarget = snapshot.path;
      return snapshot.path;
    });
    assert.ok(performance.now() - started < 2_500, 'cleanup returned at teardown deadline without awaiting slow rm');
    assert.equal(slowRmCalls, 1);
    assert.equal(fs.existsSync(`${slowPath}.owner`), true, 'marker retained while background rm runs');
    assert.equal(git('for-each-ref', `refs/coagent8/review/${path.basename(slowPath)}`), '', 'pin refs already deleted');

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
    assert.equal(fs.existsSync(slowPath), false, 'background rm finished deleting directory');
    assert.equal(fs.existsSync(`${slowPath}.owner`), false, 'marker deleted once directory was gone');

    // 2. When background removal fails after deadline, token is released on failure and next review reclaims it.
    let releaseFailGate;
    const failGate = new Promise(resolve => {
      releaseFailGate = resolve;
    });
    const budget2 = createExecutionBudget({ totalBudgetMs: 15_000, teardownAllowanceMs: 1_000 });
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
    budget1.dispose();
    if (slowPath) {
      fs.rmSync(`${slowPath}.owner`, { force: true });
      fs.rmSync(slowPath, { recursive: true, force: true });
    }
    if (failPath) {
      fs.rmSync(`${failPath}.owner`, { force: true });
      fs.rmSync(failPath, { recursive: true, force: true });
    }
  }
});

test('reclaiming a leftover deletes its directory in background within remaining time and reserves ownership', async () => {
  const { dir, git } = repo();
  const deadPid = findDeadPid();
  const key = crypto.createHash('sha256').update(canonicalPath(dir)).digest('hex').slice(0, 12);
  const deadName = `${key}-slowleft`;
  const deadDir = path.join(snapshotRoot(), deadName);
  const deadHeadRef = `refs/coagent8/review/${deadName}/head`;
  fs.mkdirSync(snapshotRoot(), { recursive: true });
  fs.writeFileSync(`${deadDir}.owner`, JSON.stringify({ pid: deadPid, token: 'slowleft', workspaceKey: key }));
  git('update-ref', deadHeadRef, 'HEAD');
  execFileSync('git', ['clone', '--shared', '--no-checkout', dir, deadDir], { cwd: snapshotRoot(), windowsHide: true });

  let deadRmCalls = 0;
  let releaseDeadRm;
  const deadRmGate = new Promise(resolve => {
    releaseDeadRm = resolve;
  });
  const originalPromisesRm = fs.promises.rm.bind(fs.promises);
  fs.promises.rm = async (targetPath, options) => {
    if (path.resolve(String(targetPath)) === path.resolve(deadDir)) {
      deadRmCalls += 1;
      await deadRmGate;
    }
    return originalPromisesRm(targetPath, options);
  };

  const hasReclaim = () => fs.readdirSync(snapshotRoot()).some(f => f.startsWith(`${deadName}.reclaim-`));
  try {
    fs.writeFileSync(path.join(dir, 'a.txt'), 'leftover bg\n');
    const scope = await collectGitScope('uncommitted', dir);
    await withReviewSnapshot(scope, dir, { timeoutMs: 400 }, async snapshot => {
      assert.ok(snapshot);
      assert.equal(deadRmCalls, 1, 'leftover deletion started in background');
      assert.equal(git('for-each-ref', deadHeadRef), '', 'leftover pin ref already removed');
      assert.equal(hasReclaim(), true, 'reclaim claim retained while background rm runs');

      // Concurrent review must not reclaim deadDir a second time while background removal holds its reservation.
      await withReviewSnapshot(scope, dir, undefined, async nested => {
        assert.ok(nested);
        assert.equal(deadRmCalls, 1, 'reserved leftover not reclaimed twice');
      });
    });

    releaseDeadRm();
    const waitDeadline = Date.now() + 5_000;
    while (hasReclaim() && Date.now() < waitDeadline) {
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    assert.equal(fs.existsSync(deadDir), false, 'background leftover rm completed');
    assert.equal(hasReclaim(), false, 'reclaim claim deleted once directory was gone');
  } finally {
    releaseDeadRm?.();
    fs.promises.rm = originalPromisesRm;
    for (const f of fs.readdirSync(snapshotRoot())) {
      if (f.startsWith(`${deadName}.owner`) || f.startsWith(`${deadName}.reclaim-`)) {
        fs.rmSync(path.join(snapshotRoot(), f), { force: true });
      }
    }
    fs.rmSync(deadDir, { recursive: true, force: true });
  }
});

test('[P1] repository-local Git routing env vars (GIT_DIR, GIT_INDEX_FILE) do not redirect snapshot commands to the source repository', async () => {
  const { dir, git } = repo();
  const { snapshotChanged } = require('../../src/review/snapshot.ts');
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
      // Verify the source repo stayed on its branch and kept its original index intact.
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

test('[P1] legacy registered worktree is left untouched when on a branch, dirty, or missing/mismatched legacy ref', async () => {
  const { dir, git } = repo();
  const key = crypto.createHash('sha256').update(canonicalPath(dir)).digest('hex').slice(0, 12);
  const legacyDir = path.join(snapshotRoot(), key);
  const legacyRef = `refs/coagent8/review/${key}`;
  fs.mkdirSync(snapshotRoot(), { recursive: true });

  // 1. User worktree on a branch at <root>/<key> (even with matching ref) must NOT be deleted.
  git('branch', 'user-branch');
  git('update-ref', legacyRef, 'HEAD');
  git('worktree', 'add', legacyDir, 'user-branch');
  try {
    fs.writeFileSync(path.join(dir, 'a.txt'), 'check-branch\n');
    await withReviewSnapshot(await collectGitScope('uncommitted', dir), dir, undefined, async snapshot => {
      assert.ok(snapshot);
      assert.notEqual(snapshot.path, legacyDir);
      assert.equal(fs.existsSync(legacyDir), true, 'branched user worktree preserved');
    });
  } finally {
    git('worktree', 'remove', '--force', '--force', legacyDir);
    git('branch', '-D', 'user-branch');
    git('update-ref', '-d', legacyRef);
  }

  // 2. Detached worktree with dirty/untracked user files at <root>/<key> must NOT be deleted.
  git('update-ref', legacyRef, 'HEAD');
  git('worktree', 'add', '--detach', legacyDir, 'HEAD');
  fs.writeFileSync(path.join(legacyDir, 'user-note.txt'), 'important\n');
  try {
    fs.writeFileSync(path.join(dir, 'a.txt'), 'check-dirty\n');
    await withReviewSnapshot(await collectGitScope('uncommitted', dir), dir, undefined, async snapshot => {
      assert.ok(snapshot);
      assert.equal(fs.existsSync(path.join(legacyDir, 'user-note.txt')), true, 'dirty detached worktree preserved');
    });
  } finally {
    git('worktree', 'remove', '--force', '--force', legacyDir);
    git('update-ref', '-d', legacyRef);
  }

  // 3. Detached clean worktree without matching legacy ref must NOT be deleted.
  git('worktree', 'add', '--detach', legacyDir, 'HEAD');
  try {
    fs.writeFileSync(path.join(dir, 'a.txt'), 'check-no-ref\n');
    await withReviewSnapshot(await collectGitScope('uncommitted', dir), dir, undefined, async snapshot => {
      assert.ok(snapshot);
      assert.equal(fs.existsSync(legacyDir), true, 'detached worktree without legacy ref preserved');
    });
  } finally {
    git('worktree', 'remove', '--force', '--force', legacyDir);
  }
});

test('[P1] atomic reclamation via rename prevents concurrent servers from racing and cleans abandoned reclaim files', async () => {
  const { dir, git } = repo();
  const deadPid = findDeadPid();
  const key = crypto.createHash('sha256').update(canonicalPath(dir)).digest('hex').slice(0, 12);
  const deadName = `${key}-atomic01`;
  const deadDir = path.join(snapshotRoot(), deadName);
  const headSha = git('rev-parse', 'HEAD');
  fs.mkdirSync(snapshotRoot(), { recursive: true });
  fs.writeFileSync(`${deadDir}.owner`, JSON.stringify({ pid: deadPid, token: 'tok1', workspaceKey: key, headSha }));
  git('update-ref', `refs/coagent8/review/${deadName}/head`, headSha);
  execFileSync('git', ['clone', '--shared', '--no-checkout', dir, deadDir], { cwd: snapshotRoot(), windowsHide: true });

  // Also seed an abandoned `.reclaim-<deadPid>-<tok>` left by a crashed reclaimer.
  const abandonedName = `${key}-reclm02`;
  const abandonedDir = path.join(snapshotRoot(), abandonedName);
  fs.writeFileSync(
    path.join(snapshotRoot(), `${abandonedName}.reclaim-${deadPid}-01dc1a13`),
    JSON.stringify({ pid: deadPid, token: 'tok2', workspaceKey: key, headSha }),
  );
  git('update-ref', `refs/coagent8/review/${abandonedName}/head`, headSha);
  execFileSync('git', ['clone', '--shared', '--no-checkout', dir, abandonedDir], { cwd: snapshotRoot(), windowsHide: true });

  try {
    fs.writeFileSync(path.join(dir, 'a.txt'), 'atomic-reclaim\n');
    const scope = await collectGitScope('uncommitted', dir);
    // Launch two concurrent cleanups/reviews at the exact same time.
    await Promise.all([
      withReviewSnapshot(scope, dir, undefined, async s => assert.ok(s)),
      withReviewSnapshot(scope, dir, undefined, async s => assert.ok(s)),
    ]);
    assert.equal(fs.existsSync(deadDir), false, 'stale allocation removed');
    assert.equal(fs.existsSync(`${deadDir}.owner`), false, 'stale marker removed');
    assert.equal(fs.existsSync(abandonedDir), false, 'abandoned reclaim directory removed');
    assert.equal(
      fs.readdirSync(snapshotRoot()).some(f => f.startsWith(`${abandonedName}.reclaim-`)),
      false,
      'abandoned reclaim file removed',
    );
  } finally {
    for (const f of fs.readdirSync(snapshotRoot())) {
      if (f.startsWith(`${deadName}.`) || f.startsWith(`${abandonedName}.`)) {
        fs.rmSync(path.join(snapshotRoot(), f), { force: true });
      }
    }
    fs.rmSync(deadDir, { recursive: true, force: true });
    fs.rmSync(abandonedDir, { recursive: true, force: true });
  }
});

test('[P1] pre-existing unmarked directory at preferredName is never deleted on allocation or failure', async () => {
  const { dir } = repo();
  const key = crypto.createHash('sha256').update(canonicalPath(dir)).digest('hex').slice(0, 12);
  const preferredName = `${key}-preexist`;
  const preExistingDir = path.join(snapshotRoot(), preferredName);
  const userFile = path.join(preExistingDir, 'important.txt');
  fs.mkdirSync(preExistingDir, { recursive: true });
  fs.writeFileSync(userFile, 'do not delete\n');

  try {
    fs.writeFileSync(path.join(dir, 'a.txt'), 'preexist-check\n');
    const scope = await collectGitScope('uncommitted', dir);
    await withReviewSnapshot(
      scope,
      dir,
      undefined,
      async snapshot => {
        assert.ok(snapshot);
        assert.notEqual(snapshot.path, preExistingDir, 'did not adopt pre-existing directory');
        assert.ok(snapshot.fallbackWarning, 'warned about fallback');
      },
      { preferredName },
    );
    assert.equal(fs.existsSync(userFile), true, 'pre-existing directory and its contents were never deleted');
    assert.equal(fs.existsSync(`${preExistingDir}.owner`), false, 'no stray marker left on pre-existing directory');
  } finally {
    fs.rmSync(preExistingDir, { recursive: true, force: true });
  }
});

test('[P1] pin cleanup deletes only expected SHA and leaves a ref moved by another actor untouched', async () => {
  const { dir, git } = repo();
  const firstSha = git('rev-parse', 'HEAD');
  fs.writeFileSync(path.join(dir, 'a.txt'), 'second\n');
  git('commit', '-qam', 'second');
  const secondSha = git('rev-parse', 'HEAD');

  const deadPid = findDeadPid();
  const key = crypto.createHash('sha256').update(canonicalPath(dir)).digest('hex').slice(0, 12);
  const movedName = `${key}-moved001`;
  const movedDir = path.join(snapshotRoot(), movedName);
  const movedRef = `refs/coagent8/review/${movedName}/head`;
  fs.mkdirSync(snapshotRoot(), { recursive: true });
  fs.writeFileSync(`${movedDir}.owner`, JSON.stringify({ pid: deadPid, token: 'moved1', workspaceKey: key, headSha: firstSha }));
  // External actor moved the ref to secondSha.
  git('update-ref', movedRef, secondSha);
  execFileSync('git', ['clone', '--shared', '--no-checkout', dir, movedDir], { cwd: snapshotRoot(), windowsHide: true });

  try {
    fs.writeFileSync(path.join(dir, 'a.txt'), 'pin-check\n');
    await withReviewSnapshot(await collectGitScope('uncommitted', dir), dir, undefined, async snapshot => {
      assert.ok(snapshot);
    });
    assert.equal(git('rev-parse', '--verify', movedRef), secondSha, 'ref pointing to another SHA was not deleted');
  } finally {
    fs.rmSync(`${movedDir}.owner`, { force: true });
    fs.rmSync(movedDir, { recursive: true, force: true });
    try {
      git('update-ref', '-d', movedRef);
    } catch {
      /* ignore */
    }
  }
});

test('[P1] clone receives source info/attributes and local core.attributesFile and checks filters in the clone before checkout', async () => {
  const { dir, git } = repo();
  const attrFile = path.join(tempDir, 'local-filter-attrs.txt');
  fs.writeFileSync(attrFile, '*.txt filter=fixture\n');
  git('config', 'filter.fixture.smudge', 'false');
  git('config', 'filter.fixture.required', 'true');
  git('config', 'core.attributesFile', attrFile);
  fs.writeFileSync(path.join(dir, 'a.txt'), 'attr-check\n');

  // 1. Committed scope is refused in clone preflight without checkout ever running the smudge filter.
  let entered = false;
  await assert.rejects(
    inSnapshot(dir, 'HEAD', async () => {
      entered = true;
    }),
    err => err instanceof ToolError && err.code === 'POLICY_DENIED' && /checkout filter/.test(err.message),
  );
  assert.equal(entered, false);

  // 2. Non-filter info/attributes in source is copied into the clone.
  const { dir: plainDir, git: plainGit } = repo();
  const infoAttrRel = plainGit('rev-parse', '--git-path', 'info/attributes');
  const infoAttrPath = path.resolve(plainDir, infoAttrRel);
  fs.mkdirSync(path.dirname(infoAttrPath), { recursive: true });
  fs.writeFileSync(infoAttrPath, '*.dat diff\n');
  fs.writeFileSync(path.join(plainDir, 'a.txt'), 'copy-info-attrs\n');
  await inSnapshot(plainDir, 'uncommitted', async snapshot => {
    assert.ok(snapshot);
    const cloneInfo = path.join(snapshot.path, '.git', 'info', 'attributes');
    assert.equal(fs.readFileSync(cloneInfo, 'utf8'), '*.dat diff\n', 'source info/attributes copied into clone');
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
  // Create a replacement commit with different content and point `git replace` at originalCommit.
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
    const outcome = await executeReview({ backend: 'agy', scope: originalCommit }, dir);
    assert.equal(outcome.review.verdict, 'READY');
    assert.equal(seenContent, 'original-commit\n', 'snapshot copy checked out original commit, not replacement');
    assert.match(seenCommandDiff, /\+original-commit/, 'prompt command showed original commit diff');
    assert.doesNotMatch(seenCommandDiff, /replaced-content/);
  } finally {
    adapterRegistry.agy = original;
  }
});

test('[P2] snapshotChanged blocks on new or modified .gitattributes or info/attributes while allowing ordinary untracked outputs', async () => {
  const { dir } = repo();
  const { snapshotChanged } = require('../../src/review/snapshot.ts');
  fs.writeFileSync(path.join(dir, 'a.txt'), 'attr-monitor\n');
  const scope = await collectGitScope('uncommitted', dir);

  await withReviewSnapshot(scope, dir, undefined, async snapshot => {
    assert.ok(snapshot);
    // Ordinary untracked build output stays allowed.
    fs.writeFileSync(path.join(snapshot.path, 'build.log'), 'ok\n');
    assert.equal(await snapshotChanged(snapshot), undefined);

    // Ignored untracked `.gitattributes` in a subdirectory blocks.
    fs.writeFileSync(path.join(snapshot.path, '.gitignore'), '.gitattributes\n');
    fs.mkdirSync(path.join(snapshot.path, 'sub'), { recursive: true });
    const subAttr = path.join(snapshot.path, 'sub', '.gitattributes');
    fs.writeFileSync(subAttr, '* -diff\n');
    assert.match(await snapshotChanged(snapshot), /changed attributes/);
    fs.rmSync(subAttr);
    fs.rmSync(path.join(snapshot.path, '.gitignore'));
    assert.equal(await snapshotChanged(snapshot), undefined);

    // Adding or modifying `.git/info/attributes` blocks.
    const infoAttr = path.join(snapshot.path, '.git', 'info', 'attributes');
    fs.mkdirSync(path.dirname(infoAttr), { recursive: true });
    fs.writeFileSync(infoAttr, '*.txt -diff\n');
    assert.match(await snapshotChanged(snapshot), /changed attributes/);
  });
});

test('[P2] lone unreferenced legacy ref refs/coagent8/review/<key> is removed before legacy follow-up pinning', async () => {
  const { dir, git } = repo();
  const { adapterRegistry } = require('../../src/backends/registry.ts');
  const { saveConfig } = require('../../src/config.ts');
  const { executeReview } = require('../../src/mcp/tools/review.tool.ts');
  const { createSession } = require('../../src/sessions/session.ts');

  // Create a dangling synthetic commit not checked out in any worktree and pin it with the legacy ref.
  fs.writeFileSync(path.join(dir, 'a.txt'), 'dangling-legacy\n');
  git('add', 'a.txt');
  const tree = git('write-tree');
  const dangling = git('commit-tree', tree, '-p', 'HEAD', '-m', 'dangling');
  git('reset', '-q', 'HEAD', '--', 'a.txt');
  const key = crypto.createHash('sha256').update(canonicalPath(dir)).digest('hex').slice(0, 12);
  const legacyRef = `refs/coagent8/review/${key}`;
  git('update-ref', legacyRef, dangling);

  fs.writeFileSync(path.join(dir, 'a.txt'), 'follow-up-edit\n');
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
        nativeSessionId: '11111111-2222-3333-4444-5555555555cc',
        model: 'fixture-model',
        truncated: false,
        continuationAvailable: true,
      };
    },
  };
  try {
    await saveConfig({ defaultBackend: 'agy', routing: { strategy: 'fixed', allowedBackends: ['agy'] } });
    const legacySess = createSession('agy', dir, '11111111-2222-3333-4444-5555555555cc');
    const outcome = await executeReview({ backend: 'agy', session_handle: legacySess.sessionHandle, instructions: 'after lone ref' }, dir);
    assert.equal(outcome.review.verdict, 'READY');
    assert.equal(seenCwds[0], path.join(snapshotRoot(), key), 'lone legacy ref removed so <key>/head succeeded');
    assert.equal(git('for-each-ref', 'refs/coagent8'), '');
  } finally {
    adapterRegistry.agy = original;
    try {
      git('update-ref', '-d', legacyRef);
    } catch {
      /* ignore */
    }
  }
});

test('[P2] failed follow-up in a fallback directory does not overwrite threadId with a new native session id', async () => {
  const { dir, git } = repo();
  fs.writeFileSync(path.join(dir, 'a.txt'), 'first\n');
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
    execute: async (_prompt, options) => {
      seenCwds.push(options.cwd);
      if (failTurn) {
        return {
          status: 'failed',
          isError: true,
          error: { code: 'PROCESS_ERROR', message: 'fallback failed', retryable: false },
          output: '',
          nativeSessionId: '22222222-2222-3333-4444-555555555522',
          model: 'fixture-model',
          truncated: false,
          continuationAvailable: false,
        };
      }
      return {
        status: 'completed',
        isError: false,
        output: ['REVIEW: 1', 'COVERAGE: COMPLETE', 'VERDICT: READY', 'Reviewed: a.txt', 'CHECKS: typecheck=PASS; tests=PASS'].join('\n'),
        nativeSessionId: '11111111-2222-3333-4444-555555555511',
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
    assert.equal(getSession(first.sessionHandle).threadId, '11111111-2222-3333-4444-555555555511');
    assert.equal(getSession(first.sessionHandle).snapshotName, originalName);

    const sibling = spawnLiveSibling();
    const key = crypto.createHash('sha256').update(canonicalPath(dir)).digest('hex').slice(0, 12);
    fs.writeFileSync(`${seenCwds[0]}.owner`, JSON.stringify({ pid: sibling.pid, token: 'busy0004', workspaceKey: key }));
    git('update-ref', `refs/coagent8/review/${originalName}/head`, 'HEAD');
    execFileSync('git', ['clone', '--shared', '--no-checkout', dir, seenCwds[0]], { cwd: snapshotRoot(), windowsHide: true });
    failTurn = true;
    fs.writeFileSync(path.join(dir, 'a.txt'), 'fallback-fail\n');
    try {
      const failed = await executeReview({ backend: 'agy', session_handle: first.sessionHandle, instructions: 'fallback fail' }, dir);
      assert.equal(failed.isError, true);
      assert.notEqual(seenCwds[1], seenCwds[0], 'ran in fallback directory');
      const sessAfter = getSession(first.sessionHandle);
      assert.equal(sessAfter.snapshotName, originalName, 'kept original snapshotName');
      assert.equal(
        sessAfter.threadId,
        '11111111-2222-3333-4444-555555555511',
        'kept original native threadId paired with original snapshotName',
      );
    } finally {
      sibling.stop();
      fs.rmSync(`${seenCwds[0]}.owner`, { force: true });
      fs.rmSync(seenCwds[0], { recursive: true, force: true });
      try {
        git('update-ref', '-d', `refs/coagent8/review/${originalName}/head`);
      } catch {
        /* ignore */
      }
    }
  } finally {
    adapterRegistry.agy = original;
  }
});
