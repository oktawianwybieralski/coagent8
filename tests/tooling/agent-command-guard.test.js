'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const SCRIPT = path.join(REPO_ROOT, 'tooling', 'agents', 'agent-command-guard.mjs');
const OWN = 'oktawianwybieralski/coagent8';
const MAIN = path.resolve('/work/coagent8');
const WORKTREE = path.resolve('/work/coagent8-worktrees/feat-x');
const OUTSIDE = path.resolve('/work/other');

function makeRepo(branch = 'feat/x', upstream = '', { isMain = false, tags = [] } = {}) {
  return {
    pushBranches: () => [branch, upstream].filter(Boolean),
    hasBranch: (_dir, name) => ['feat/x', 'develop', '1.0.x', 'release/v0.9.0'].includes(name),
    hasTag: (_dir, name) => tags.includes(name),
    mainCheckout: () => MAIN,
    isMainCheckout: () => isMain,
    detaches: (_dir, name) => /^[0-9a-f]{7,40}$/.test(name),
  };
}

test('command guard refuses protected pushes, tag pushes, unsafe force pushes and v* tag creation', async () => {
  const { inspectCommand } = await import('../../tooling/agents/agent-command-guard.mjs');
  const inspect = (cmd, opts = {}) =>
    inspectCommand(cmd, opts.cwd ?? WORKTREE, opts.isOwn ?? (() => true), opts.repo ?? makeRepo(), opts.shell ?? 'bash');

  const denied = [
    // Protected branches (develop and X.Y.x release lines) and bulk pushes
    'git push origin develop',
    'git push origin refs/heads/develop',
    'git push origin feat/x:develop',
    'git push origin :develop',
    'git push origin --delete develop',
    'git push --delete origin develop',
    'git push origin -d develop',
    'git push origin 1.0.x',
    'git push origin refs/heads/1.0.x',
    'git push origin feat/x:1.0.x',
    'git push origin 2.13.x',
    'git push origin "refs/heads/*:refs/heads/*"',
    'git push --all origin',
    'git push --mirror',
    'git push --branches origin',
    'git push --tags origin',
    // v* tag pushes and deletions, and --prune on tags
    'git push origin v0.9.0',
    'git push origin v1.0.0',
    'git push origin refs/tags/v0.9.0',
    'git push origin HEAD:refs/tags/v0.9.0',
    'git push origin tag v0.9.0',
    'git push origin "refs/tags/*:refs/tags/*"',
    'git push origin "refs/tags/v0.*:refs/tags/v0.*"',
    'git push origin --delete v0.8.3',
    'git push origin --delete v0.9.0',
    'git push origin --delete refs/tags/v0.9.0',
    'git push origin :refs/tags/v0.9.0',
    'git push --prune origin "refs/tags/*:refs/tags/*"',
    'git push --prune origin "refs/tags/v*:refs/tags/v*"',
    'git push --prune origin "refs/tags/beta-*:refs/tags/beta-*"',
    // Unsafe force pushes
    'git push --force origin feat/x',
    'git push -f origin feat/x',
    'git push -uf origin feat/x',
    'git push origin +feat/x',
    'git push origin +HEAD:feat/x',
    'git push --force-with-lease origin feat/x',
    'git push --force-with-lease=feat/x origin feat/x',
    'git push --force-with-lease=feat/x: origin feat/x',
    'git push --force-with-lease="$branch:" origin feat/x',
    'git push --force-with-lease=feat/x:origin/feat/x origin feat/x',
    // Creating v* tags (various option orders)
    'git tag v0.9.0',
    'git tag -f v1.0.0',
    'git tag -a v0.9.0 -m "CoAgent8 v0.9.0"',
    'git tag -a -m "x" v1.0.0',
    'git tag -a v0.9.0 abcdef1 -m "CoAgent8 v0.9.0"',
    'git tag -am "x" v1.0.0',
    'git tag -s v1.0.0 abcdef1',
    'git tag -s v1.0.0 -m "msg"',
    'git tag -f v0.9.0',
    // Shell wrappers, compound commands and a push to a URL
    'bash -c "git push origin develop"',
    "sh -c 'git tag -a v0.9.0 -m x'",
    "pwsh -c 'git push --force origin feat/x'",
    'cmd /c "git push origin v0.9.0"',
    'timeout 30 git push origin develop',
    'env A=1 git push origin 1.0.x',
    'if true; then git push --tags; fi',
    'git switch develop && git push',
    'git checkout 1.0.x; git push origin HEAD',
    `git push https://github.com/${OWN}.git develop`,
  ];
  for (const cmd of denied) {
    assert.equal(inspect(cmd).kind, 'deny', `expected deny: ${cmd}`);
  }

  // Current branch or upstream on develop or 1.0.x
  for (const repo of [
    makeRepo('develop'),
    makeRepo('1.0.x'),
    makeRepo('topic', 'refs/heads/develop'),
    makeRepo('topic', 'refs/heads/1.0.x'),
  ]) {
    assert.equal(inspect('git push', { repo }).kind, 'deny');
    assert.equal(inspect('git push origin', { repo }).kind, 'deny');
  }
  assert.equal(inspect('git push origin HEAD', { repo: makeRepo('develop') }).kind, 'deny');
  assert.equal(inspect('git push origin HEAD', { repo: makeRepo('1.0.x') }).kind, 'deny');

  const allowed = [
    'git push origin feat/x',
    'git push -u origin HEAD',
    'git push -u origin release/v0.9.0',
    'git push origin develop:feat/y',
    'git push --force-with-lease=feat/x:abcdef1 --force-if-includes origin feat/x',
    'git push --force-with-lease=feat/x:abcdef1234567890abcdef1234567890abcdef12 origin feat/x',
    'git push --force-with-lease="feat/x:$sha" --force-if-includes origin feat/x',
    'git push --force-with-lease="$branch:$sha" --force-if-includes origin feat/x',
    'git push --force-with-lease="feat/x:$(git rev-parse origin/feat/x)" --force-if-includes origin feat/x',
    'git push origin --delete feat/x',
    'git push --prune origin "refs/heads/feat/*:refs/heads/feat/*"',
    'git push --help',
    'git tag',
    'git tag -l "v*"',
    'git tag --list',
    'git tag -n',
    'git tag -n "v*"',
    'git tag --sort=-v:refname',
    'git tag -v v0.8.3',
    'git tag --verify v0.8.3',
    'git tag --contains HEAD',
    'git tag --contains abcdef1',
    'git tag scratch-note',
    'git switch -c feat/y && git push -u origin HEAD',
    'echo "git push origin develop"',
    "git commit -m 'docs: never git push origin develop'",
  ];
  for (const cmd of allowed) {
    assert.equal(inspect(cmd).kind, 'allow', `expected allow: ${cmd}`);
  }
  assert.equal(
    inspect('git push --force-with-lease="feat/x:$sha" --force-if-includes origin feat/x', { shell: 'powershell' }).kind,
    'allow',
  );
  assert.equal(inspect('git switch -c feat/y && git push -u origin HEAD', { repo: makeRepo('develop') }).kind, 'allow');
});

test('command guard enforces owner-only gh and npm release steps while keeping agent release steps allowed', async () => {
  const { inspectCommand } = await import('../../tooling/agents/agent-command-guard.mjs');
  const inspect = (cmd, opts = {}) =>
    inspectCommand(cmd, opts.cwd ?? WORKTREE, opts.isOwn ?? (() => true), opts.repo ?? makeRepo(), opts.shell ?? 'bash');

  const denied = [
    'gh release create v0.9.0 --notes "x"',
    'gh release delete v0.9.0 --yes',
    'gh release edit v0.9.0 --draft=false',
    'gh release edit v0.9.0 --draft false',
    'gh release edit v0.9.0 --draft=0',
    'gh workflow run npm-publish.yml -f version=0.8.3 -f tag=latest',
    'gh workflow run .github/workflows/npm-publish.yml -f version=0.8.3 -f tag=next',
    'gh workflow run "npm publish" -f version=0.8.3 -f tag=latest',
    'gh workflow run npm-publish',
    'npm publish',
    'npm publish ./coagent8-0.9.0.tgz --tag latest',
    'npm publish --dry-run=false',
    'npm.cmd publish',
    'npm dist-tag add coagent8@0.9.0 next',
    'npm dist-tag rm coagent8 next',
    'npm dist-tag remove coagent8 next',
    'npm dist-tags add coagent8@0.9.0 latest',
    'npm deprecate coagent8@0.8.0 "old"',
  ];
  for (const cmd of denied) {
    assert.equal(inspect(cmd).kind, 'deny', `expected deny: ${cmd}`);
  }

  // Rule 12 steps given to agents and normal PR workflow commands stay allowed.
  const allowed = [
    'gh pr merge 42 --squash',
    'gh pr create --title "chore(release): v0.9.0"',
    'gh release view v0.8.3',
    'gh release download v0.8.3 -D empty',
    'gh release list',
    'gh release edit v0.9.0 --notes "Updated draft notes"',
    'gh release edit v0.9.0 --notes-file notes.md --draft=true',
    'gh workflow run marketplace-publish.yml -f tag=v0.8.3',
    'gh workflow run openvsx-publish.yml -f tag=v0.8.3',
    'gh workflow run mcp-registry-publish.yml -f tag=v0.8.3',
    'gh workflow run verify-published.yml -f tag=v0.8.3',
    'gh workflow run npm-publish.yml --help',
    'npm publish --dry-run',
    'npm publish ./release/coagent8-0.9.0.tgz --tag latest --dry-run',
    'npm dist-tag ls coagent8',
    'npm version 0.9.0 --no-git-tag-version',
    'npm pack --dry-run',
    'npm run changelog -- --tag v0.9.0',
    'npm run changelog:check',
    'node tooling/scripts/publish-npm.cjs --dry-run',
    'node tooling/scripts/verify-published.cjs --tag v0.8.3 --dir out',
  ];
  for (const cmd of allowed) {
    assert.equal(inspect(cmd).kind, 'allow', `expected allow: ${cmd}`);
  }
});

test('command guard enforces worktree placement, branch requirement and main checkout on develop', async () => {
  const { inspectCommand } = await import('../../tooling/agents/agent-command-guard.mjs');
  const inspectMain = cmd => inspectCommand(cmd, MAIN, () => true, makeRepo('develop', '', { isMain: true }), 'bash');
  const inspectWt = cmd => inspectCommand(cmd, WORKTREE, () => true, makeRepo('feat/x', '', { isMain: false }), 'bash');

  // Allowed: a worktree on a branch inside ../coagent8-worktrees/, and list, remove and prune
  for (const cmd of [
    'git worktree add --no-track -b feat/new ../coagent8-worktrees/feat-new origin/develop',
    'git worktree add -b test/ci-check ../coagent8-worktrees/test-ci-check origin/develop',
    'git worktree add -B fix/bug ../coagent8-worktrees/fix-bug origin/develop',
    'git worktree add ../coagent8-worktrees/feat-x feat/x',
    'git worktree list',
    'git worktree remove ../coagent8-worktrees/feat-x',
    'git worktree prune',
  ]) {
    assert.equal(inspectMain(cmd).kind, 'allow', `expected allow: ${cmd}`);
  }

  // Denied worktree creations
  for (const cmd of [
    'git worktree add -b feat/new ../outside/feat-new origin/develop',
    'git worktree add --detach ../coagent8-worktrees/det HEAD',
    'git worktree add -d ../coagent8-worktrees/det HEAD',
    'git worktree add ../coagent8-worktrees/no-branch',
    'git worktree add ../coagent8-worktrees/head HEAD',
    'git worktree add ../coagent8-worktrees/origin-ref origin/develop',
    'git worktree add ../coagent8-worktrees/missing no/such-branch',
  ]) {
    assert.equal(inspectMain(cmd).kind, 'deny', `expected deny: ${cmd}`);
  }

  // Main checkout must stay on develop
  for (const cmd of [
    'git switch feat/x',
    'git switch -c feat/new',
    'git switch --detach',
    'git checkout feat/x',
    'git checkout -b feat/new',
    'git checkout abcdef1',
    'gh pr checkout 42',
  ]) {
    assert.equal(inspectMain(cmd).kind, 'deny', `main checkout deny: ${cmd}`);
    assert.equal(inspectWt(cmd).kind, 'allow', `linked worktree allow: ${cmd}`);
  }
  for (const cmd of ['git switch develop', 'git checkout develop', 'git checkout -- AGENTS.md', 'git checkout -p']) {
    assert.equal(inspectMain(cmd).kind, 'allow', `main checkout allow: ${cmd}`);
  }
});

test('command guard leaves other repositories and unreadable commands alone', async () => {
  const { inspectCommand } = await import('../../tooling/agents/agent-command-guard.mjs');
  const other = () => false;

  // Commands in another repo or targeting another repo
  for (const cmd of [
    'git push --force origin develop',
    'git tag -a v1.0.0 -m release',
    'gh release create v1.0.0',
    'gh workflow run npm-publish.yml',
    'npm publish',
    'git worktree add ../elsewhere',
    'git switch feat/x',
  ]) {
    assert.equal(inspectCommand(cmd, OUTSIDE, other, makeRepo('develop', '', { isMain: true })).kind, 'allow', cmd);
  }

  // Explicitly targeting another repo from inside coagent8
  for (const cmd of [
    'git push https://github.com/other/repo.git develop',
    'gh release create v1.0.0 --repo other/repo',
    'gh release delete v1.0.0 -R other/repo',
    'gh workflow run npm-publish.yml --repo other/repo',
    'GH_REPO=other/repo gh release create v1.0.0',
  ]) {
    assert.equal(inspectCommand(cmd, WORKTREE, () => true, makeRepo()).kind, 'allow', cmd);
  }

  // Explicitly targeting coagent8 from outside coagent8 is still denied
  for (const cmd of [
    `gh release create v0.9.0 -R ${OWN}`,
    `GH_REPO=${OWN} gh workflow run npm-publish.yml`,
    `git push https://github.com/${OWN}.git develop`,
  ]) {
    assert.equal(inspectCommand(cmd, OUTSIDE, other, makeRepo()).kind, 'deny', cmd);
  }

  // Unreadable folder (unknown place) allows commands unless they explicitly name coagent8.
  for (const [afterUnknown, direct] of [
    ['D=$(mktemp -d); git -C "$D" init; git -C "$D" tag v1.0.0', 'git tag v1.0.0'],
    ['D=$(mktemp -d); git -C "$D" push origin develop', 'git push origin develop'],
    ['D=$(mktemp -d); cd "$D" && npm publish', 'npm publish'],
    ['D=$(mktemp -d); npm --prefix "$D" publish', 'npm publish'],
    ['D=$(mktemp -d); cd "$D" && gh release create v1.0.0', 'gh release create v1.0.0'],
    ['D=$(mktemp -d); git -C "$D" worktree add ../elsewhere', 'git worktree add ../elsewhere'],
  ]) {
    assert.equal(inspectCommand(afterUnknown, WORKTREE, () => true, makeRepo()).kind, 'allow', afterUnknown);
    assert.equal(inspectCommand(direct, WORKTREE, () => true, makeRepo()).kind, 'deny', direct);
  }
  for (const cmd of [
    `D=$(mktemp -d); git -C "$D" push https://github.com/${OWN}.git develop`,
    `D=$(mktemp -d); cd "$D" && gh release create v1.0.0 -R ${OWN}`,
  ]) {
    assert.equal(inspectCommand(cmd, WORKTREE, () => true, makeRepo()).kind, 'deny', cmd);
  }

  // Commands in which the guard reads no forbidden call are allowed (it stops mistakes and is no sandbox)
  for (const cmd of [
    'git push origin "unclosed',
    'x=$(git push origin feat/x',
    'echo feat/x | xargs git push origin',
    '((((git push origin develop))))',
  ]) {
    assert.equal(inspectCommand(cmd, WORKTREE, () => true, makeRepo()).kind, 'allow', cmd);
  }

  // PowerShell backtick is an escape, not command substitution
  assert.equal(inspectCommand('Write-Output `git push origin develop`', WORKTREE, () => true, makeRepo(), 'powershell').kind, 'allow');
  assert.equal(inspectCommand('Write-Output "$(git push origin develop)"', WORKTREE, () => true, makeRepo(), 'powershell').kind, 'deny');
});

test('command guard resolves named remotes, real Git reader, symlink entry and hook contracts', async () => {
  const { gitRepository, hookAnswer, inspectCommand, ownRepository } = await import('../../tooling/agents/agent-command-guard.mjs');
  const { isMainModule } = await import('../../tooling/agents/is-main.mjs');
  const scratch = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'coagent8-guard-git-')));
  try {
    const main = path.join(scratch, 'coagent8');
    const git = (...args) => execFileSync('git', ['-C', main, ...args], { stdio: 'ignore', timeout: 10000, windowsHide: true });
    execFileSync('git', ['init', '-q', '-b', 'develop', main], { stdio: 'ignore', timeout: 10000, windowsHide: true });
    git(
      '-c',
      'user.name=Test',
      '-c',
      'user.email=test@example.invalid',
      '-c',
      'commit.gpgsign=false',
      'commit',
      '-q',
      '--allow-empty',
      '-m',
      'init',
    );
    git('remote', 'add', 'origin', `https://github.com/${OWN}.git`);
    git('remote', 'add', 'fork', 'https://github.com/other/coagent8-fork.git');

    const other = path.join(scratch, 'other-repo');
    const otherGit = (...args) => execFileSync('git', ['-C', other, ...args], { stdio: 'ignore', timeout: 10000, windowsHide: true });
    execFileSync('git', ['init', '-q', '-b', 'develop', other], { stdio: 'ignore', timeout: 10000, windowsHide: true });
    otherGit(
      '-c',
      'user.name=Test',
      '-c',
      'user.email=test@example.invalid',
      '-c',
      'commit.gpgsign=false',
      'commit',
      '-q',
      '--allow-empty',
      '-m',
      'init',
    );
    otherGit('remote', 'add', 'origin', 'https://github.com/other/coagent8-fork.git');
    otherGit('remote', 'add', 'upstream', `https://github.com/${OWN}.git`);

    assert.equal(ownRepository(main), true);
    assert.equal(ownRepository(other), false);
    assert.deepEqual(gitRepository.pushBranches(main), ['develop']);
    assert.equal(gitRepository.isMainCheckout(main), true);
    assert.equal(inspectCommand('git push', main).kind, 'deny');
    assert.equal(inspectCommand('git push fork develop', main).kind, 'allow');
    assert.equal(inspectCommand('git push origin develop', other).kind, 'allow');
    assert.equal(inspectCommand('git push upstream develop', other).kind, 'deny');
    otherGit('config', 'branch.develop.pushRemote', 'upstream');
    assert.equal(inspectCommand('git push', other).kind, 'deny');
    git('config', 'branch.develop.pushRemote', 'fork');
    assert.equal(inspectCommand('git push', main).kind, 'allow');
    git('config', '--unset', 'branch.develop.pushRemote');
    assert.equal(inspectCommand('git switch -c feat/x', main).kind, 'deny');

    // Entry-point check resolves junctions/symlinks so the guard still runs.
    assert.equal(isMainModule(require('node:url').pathToFileURL(SCRIPT).href, ''), false);
    assert.equal(isMainModule(require('node:url').pathToFileURL(SCRIPT).href, path.join(scratch, 'missing.mjs')), false);
    const linkedAgents = path.join(scratch, 'linked-agents');
    fs.symlinkSync(path.dirname(SCRIPT), linkedAgents, 'junction');
    const viaJunction = spawnSync(process.execPath, [path.join(linkedAgents, 'agent-command-guard.mjs'), '--hook', 'pre-tool-use'], {
      cwd: other,
      input: JSON.stringify({ cwd: main, tool_name: 'Bash', tool_input: { command: 'npm publish' } }),
      encoding: 'utf8',
      timeout: 15000,
      windowsHide: true,
    });
    assert.equal(viaJunction.status, 0, viaJunction.stderr);
    assert.equal(JSON.parse(viaJunction.stdout).hookSpecificOutput.permissionDecision, 'deny');

    const wt = path.join(scratch, 'coagent8-worktrees', 'feat-y');
    git('worktree', 'add', '-q', '-b', 'feat/y', wt);
    assert.equal(gitRepository.isMainCheckout(wt), false);
    assert.equal(path.relative(gitRepository.mainCheckout(wt) ?? '', main), '');
    assert.equal(inspectCommand('git push', wt).kind, 'allow');
    assert.equal(inspectCommand('git switch -c feat/z', wt).kind, 'allow');

    // Hook inputs for Claude, Codex (with workdir) and Antigravity
    const claudeDeny = JSON.parse(
      hookAnswer(['--hook', 'pre-tool-use'], JSON.stringify({ cwd: main, tool_name: 'Bash', tool_input: { command: 'npm publish' } }))
        .stdout,
    );
    assert.equal(claudeDeny.hookSpecificOutput.permissionDecision, 'deny');
    assert.equal(
      hookAnswer(['--hook', 'pre-tool-use'], JSON.stringify({ cwd: other, tool_name: 'Bash', tool_input: { command: 'npm publish' } }))
        .stdout,
      '',
    );

    const codexDeny = JSON.parse(
      hookAnswer(
        ['--tool', 'codex'],
        JSON.stringify({ cwd: other, tool_name: 'Bash', tool_input: { command: 'npm publish', workdir: main } }),
      ).stdout,
    );
    assert.equal(codexDeny.hookSpecificOutput.permissionDecision, 'deny');

    const agyDeny = JSON.parse(
      hookAnswer(
        ['--tool', 'antigravity'],
        JSON.stringify({ cwd: main, toolCall: { name: 'run_command', args: { CommandLine: 'git tag -a v0.9.0 -m x' } } }),
      ).stdout,
    );
    assert.equal(agyDeny.decision, 'deny');
    const agyAllow = JSON.parse(
      hookAnswer(
        ['--tool', 'antigravity'],
        JSON.stringify({ cwd: other, toolCall: { name: 'run_command', args: { CommandLine: 'git tag -a v0.9.0 -m x' } } }),
      ).stdout,
    );
    assert.deepEqual(agyAllow, { decision: 'allow' });

    // CLI process invocation and unknown tool exit code 2
    const proc = spawnSync(process.execPath, [SCRIPT, '--hook', 'pre-tool-use'], {
      cwd: other,
      input: JSON.stringify({ cwd: main, tool_name: 'Bash', tool_input: { command: 'git push origin develop' } }),
      encoding: 'utf8',
      timeout: 15000,
      windowsHide: true,
    });
    assert.equal(proc.status, 0, proc.stderr);
    assert.equal(JSON.parse(proc.stdout).hookSpecificOutput.permissionDecision, 'deny');

    const badTool = spawnSync(process.execPath, [SCRIPT, '--tool', 'unknown'], {
      input: '{}',
      encoding: 'utf8',
      timeout: 15000,
      windowsHide: true,
    });
    assert.equal(badTool.status, 2);
    assert.match(badTool.stderr, /unknown --tool unknown/);
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
});
