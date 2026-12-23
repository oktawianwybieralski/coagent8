'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent8-proj-profile-unit-'));
const configFile = path.join(tempRoot, 'config.json');
const dataDir = path.join(tempRoot, 'data');
process.env.coagent8_DIR = dataDir;
process.env.coagent8_CONFIG = configFile;

const { validateConfig, loadConfig } = require('../../src/config.ts');
const { EDITOR_SETTINGS_ENV } = require('../../src/config-overrides.ts');
const { resolveProjectProfile, inspectConfiguredProjects } = require('../../src/workspace/project-profile.ts');
const { ToolError } = require('../../src/contracts/index.ts');

test.after(() => {
  fs.rmSync(tempRoot, { recursive: true, force: true });
});

function git(cwd, ...args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', windowsHide: true }).trim();
}

function initRepo(dir, files) {
  fs.mkdirSync(dir, { recursive: true });
  git(dir, 'init', '-q');
  git(dir, 'config', 'user.name', 'Test User');
  git(dir, 'config', 'user.email', 'test@example.invalid');
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(dir, ...rel.split('/'));
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content);
  }
  git(dir, 'add', '.');
  git(dir, 'commit', '-qm', 'initial');
  return git(dir, 'rev-parse', 'HEAD');
}

function commitFiles(dir, files, message = 'update') {
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(dir, ...rel.split('/'));
    if (content === null) {
      fs.rmSync(full, { force: true });
    } else {
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, content);
    }
  }
  git(dir, 'add', '-A');
  git(dir, 'commit', '-qm', message);
  return git(dir, 'rev-parse', 'HEAD');
}

test('config validation enforces projects structure, bounds, and file-only ownership', () => {
  const valid = validateConfig({
    schemaVersion: 1,
    projects: [
      { root: '~/repos/my-app', ref: 'origin/develop' },
      { root: tempRoot, ref: 'refs/heads/main' },
    ],
  });
  assert.equal(valid.projects.length, 2);
  assert.equal(valid.projects[0].ref, 'origin/develop');

  assert.throws(() => validateConfig({ projects: 'bad' }), /expected a list/);
  assert.throws(
    () => validateConfig({ projects: Array.from({ length: 65 }, (_, i) => ({ root: `/repo/${i}`, ref: 'main' })) }),
    /at most 64/,
  );
  assert.throws(() => validateConfig({ projects: [{ root: 'relative/path', ref: 'main' }] }), /absolute path or a path starting with ~\//);
  assert.throws(() => validateConfig({ projects: [{ root: tempRoot, ref: 'a..b' }] }), /valid Git ref/);
  assert.throws(() => validateConfig({ projects: [{ root: tempRoot, ref: '-flag' }] }), /valid Git ref/);
  assert.throws(() => validateConfig({ projects: [{ root: tempRoot, ref: 'main', extra: true }] }), /unknown field 'extra'/);
  assert.throws(() => validateConfig({ projects: [{ root: tempRoot }] }), /valid Git ref/);

  fs.writeFileSync(configFile, JSON.stringify({ schemaVersion: 1, projects: [{ root: tempRoot, ref: 'main' }] }));
  process.env[EDITOR_SETTINGS_ENV] = JSON.stringify({ projects: [] });
  try {
    assert.throws(
      () => loadConfig(),
      error => error.code === 'POLICY_DENIED' && /unknown setting 'projects'/.test(error.message),
    );
  } finally {
    delete process.env[EDITOR_SETTINGS_ENV];
  }
});

test('matches worktrees by git-common-dir, excludes separate clones, and ignores dirty work tree edits', async () => {
  const repoDir = path.join(tempRoot, 'main-repo');
  const worktreeDir = path.join(tempRoot, 'linked-wt');
  const cloneDir = path.join(tempRoot, 'separate-clone');
  const binaryPayload = Buffer.from([0x00, 0x01, 0xff, 0xfe, 0x42, 0x10]);

  const commit = initRepo(repoDir, {
    'AGENTS.md': 'Rule line from pinned commit.\n',
    '.agents/rules/r1.md': 'Pinned rule 1.\n',
    '.agents/claude-settings.json': JSON.stringify({
      hooks: {
        PreToolUse: [
          { matcher: 'Bash', hooks: [{ type: 'command', command: 'node "${COAGENT8_PROJECT_FILES}/.agents/scripts/guard.mjs"' }] },
        ],
      },
      attribution: { commit: '', pr: '' },
    }),
    '.agents/scripts/guard.mjs': 'console.log("guard");\n',
    '.agents/scripts/bin.dat': binaryPayload,
    '.agents/coagent8.json': JSON.stringify({
      schemaVersion: 1,
      instructions: ['AGENTS.md', '.agents/rules/r1.md'],
      claude: { settings: '.agents/claude-settings.json' },
      files: ['.agents/scripts'],
    }),
  });
  git(repoDir, 'branch', 'pinned-ref');
  git(repoDir, 'worktree', 'add', '-q', worktreeDir, '-b', 'wt-branch');
  git(tempRoot, 'clone', '-q', repoDir, cloneDir);

  // Dirty edits in the worktree must be ignored; pinned commit content wins.
  fs.writeFileSync(path.join(worktreeDir, 'AGENTS.md'), 'DIRTY WORKTREE RULE.\n');
  fs.writeFileSync(path.join(worktreeDir, '.agents/scripts/guard.mjs'), 'console.log("dirty");\n');

  const projects = [{ root: repoDir, ref: 'pinned-ref' }];
  const resolved = await resolveProjectProfile(worktreeDir, projects, dataDir);
  assert.ok(resolved);
  assert.equal(resolved.commit, commit);
  assert.equal(resolved.shortCommit, commit.slice(0, 7));
  assert.match(resolved.instructionsText, /Rule line from pinned commit\./);
  assert.match(resolved.instructionsText, /Pinned rule 1\./);
  assert.doesNotMatch(resolved.instructionsText, /DIRTY WORKTREE RULE/);

  const filesDirSlashed = resolved.filesDir.split(path.sep).join('/');
  assert.equal(resolved.claudeSettings.hooks.PreToolUse[0].hooks[0].command, `node "${filesDirSlashed}/.agents/scripts/guard.mjs"`);
  assert.deepEqual(resolved.claudeSettings.attribution, { commit: '', pr: '' });
  assert.equal(fs.readFileSync(path.join(resolved.filesDir, '.agents/scripts/guard.mjs'), 'utf8'), 'console.log("guard");\n');
  assert.deepEqual(fs.readFileSync(path.join(resolved.filesDir, '.agents/scripts/bin.dat')), binaryPayload);

  // Separate clone has a different common dir -> does not match.
  const cloneResolved = await resolveProjectProfile(cloneDir, projects, dataDir);
  assert.equal(cloneResolved, undefined);

  // Non-git directory does not match when configured projects are valid.
  const nonGitDir = path.join(tempRoot, 'not-a-repo');
  fs.mkdirSync(nonGitDir, { recursive: true });
  assert.equal(await resolveProjectProfile(nonGitDir, projects, dataDir), undefined);
});

test('refuses with POLICY_DENIED when workspace Git fails (unreadable .git, missing git, dubious ownership, timeout)', async () => {
  const repoDir = path.join(tempRoot, 'healthy-project-repo');
  initRepo(repoDir, {
    'AGENTS.md': 'Rule.\n',
    '.agents/coagent8.json': JSON.stringify({ schemaVersion: 1, instructions: ['AGENTS.md'] }),
  });
  const projects = [{ root: repoDir, ref: 'HEAD' }];

  // Empty .git directory -> rev-parse fails even though .git exists.
  const emptyDotGitDir = path.join(tempRoot, 'empty-dot-git');
  fs.mkdirSync(path.join(emptyDotGitDir, '.git'), { recursive: true });
  await assert.rejects(
    resolveProjectProfile(emptyDotGitDir, projects, dataDir),
    err => err instanceof ToolError && err.code === 'POLICY_DENIED' && /unreadable or invalid \.git/i.test(err.message),
  );

  // Nested subdir inside empty .git directory -> still refused.
  const emptyDotGitSub = path.join(emptyDotGitDir, 'nested', 'sub');
  fs.mkdirSync(emptyDotGitSub, { recursive: true });
  await assert.rejects(
    resolveProjectProfile(emptyDotGitSub, projects, dataDir),
    err => err instanceof ToolError && err.code === 'POLICY_DENIED' && /unreadable or invalid \.git/i.test(err.message),
  );

  // Broken .git file (`gitdir: /nonexistent`).
  const brokenGitFileDir = path.join(tempRoot, 'broken-git-file');
  fs.mkdirSync(brokenGitFileDir, { recursive: true });
  fs.writeFileSync(path.join(brokenGitFileDir, '.git'), 'gitdir: /nonexistent/path/here\n');
  const expectedPrefix = `Project profile check failed for workspace '${brokenGitFileDir}': `;
  await assert.rejects(
    resolveProjectProfile(brokenGitFileDir, projects, dataDir),
    err =>
      err instanceof ToolError &&
      err.code === 'POLICY_DENIED' &&
      err.message.startsWith(expectedPrefix) &&
      err.message.slice(expectedPrefix.length).trim().length > 0,
  );

  // Missing git binary on PATH -> CLI_NOT_FOUND fails closed as POLICY_DENIED.
  const emptyBinDir = path.join(tempRoot, 'empty-bin');
  fs.mkdirSync(emptyBinDir, { recursive: true });
  const savedPath = process.env.PATH;
  process.env.PATH = emptyBinDir;
  try {
    await assert.rejects(
      resolveProjectProfile(repoDir, projects, dataDir),
      err => err instanceof ToolError && err.code === 'POLICY_DENIED',
    );
  } finally {
    process.env.PATH = savedPath;
  }

  // Shim `git` for dubious ownership and rev-parse timeout on workspace while configured project succeeds.
  const realGit =
    process.platform === 'win32'
      ? execFileSync('where.exe', ['git'], { encoding: 'utf8', windowsHide: true }).trim().split(/\r?\n/)[0].trim()
      : execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
  const shimDir = path.join(tempRoot, 'git-shim-dir');
  fs.mkdirSync(shimDir, { recursive: true });
  const dubiousDir = path.join(tempRoot, 'dubious-ws');
  const slowDir = path.join(tempRoot, 'slow-ws');
  fs.mkdirSync(dubiousDir, { recursive: true });
  fs.mkdirSync(slowDir, { recursive: true });
  const shimJs = path.join(shimDir, 'git-shim.cjs');
  const realDubiousDir = fs.realpathSync.native(dubiousDir);
  const realSlowDir = fs.realpathSync.native(slowDir);
  fs.writeFileSync(
    shimJs,
    [
      'const fs = require("node:fs");',
      'const { execFileSync } = require("node:child_process");',
      'const cwd = fs.realpathSync.native(process.cwd()).toLowerCase();',
      `if (cwd === ${JSON.stringify(realDubiousDir.toLowerCase())}) {`,
      '  process.stderr.write("fatal: detected dubious ownership in repository at \'" + process.cwd() + "\'\\n");',
      '  process.exit(128);',
      '}',
      `if (cwd === ${JSON.stringify(realSlowDir.toLowerCase())}) {`,
      '  setTimeout(() => process.exit(1), 5000);',
      '  return;',
      '}',
      `const out = execFileSync(${JSON.stringify(realGit)}, process.argv.slice(2), { cwd: process.cwd(), stdio: ["ignore", "pipe", "pipe"], windowsHide: true });`,
      'process.stdout.write(out);',
    ].join('\n'),
  );
  if (process.platform === 'win32') {
    fs.writeFileSync(path.join(shimDir, 'git.cmd'), `@"${process.execPath}" "${shimJs}" %*\r\n`);
  } else {
    const sh = path.join(shimDir, 'git');
    fs.writeFileSync(sh, `#!/bin/sh\nexec "${process.execPath}" "${shimJs}" "$@"\n`);
    fs.chmodSync(sh, 0o755);
  }

  process.env.PATH = `${shimDir}${path.delimiter}${savedPath}`;
  try {
    await assert.rejects(
      resolveProjectProfile(dubiousDir, projects, dataDir),
      err => err instanceof ToolError && err.code === 'POLICY_DENIED' && /dubious ownership/i.test(err.message),
    );
    await assert.rejects(
      resolveProjectProfile(slowDir, projects, dataDir, { context: { timeoutMs: 250 } }),
      err => err instanceof ToolError && err.code === 'POLICY_DENIED' && /timed out|deadline exceeded/i.test(err.message),
    );
  } finally {
    process.env.PATH = savedPath;
  }
});

test('supports ~/ expansion in projects[].root', async () => {
  const fakeHome = path.join(tempRoot, 'fake-home');
  const repoDir = path.join(fakeHome, 'code', 'tilde-repo');
  const commit = initRepo(repoDir, {
    'AGENTS.md': 'Tilde home rule.\n',
    '.agents/coagent8.json': JSON.stringify({ schemaVersion: 1, instructions: ['AGENTS.md'] }),
  });

  const resolved = await resolveProjectProfile(repoDir, [{ root: '~/code/tilde-repo', ref: 'HEAD' }], dataDir, { homeDir: fakeHome });
  assert.ok(resolved);
  assert.equal(resolved.commit, commit);
  assert.equal(resolved.claudeSettings, undefined);
});

test('refuses missing ref, invalid JSON, unknown key, .. paths, symlinks, submodules, disallowed settings keys, and bounds', async () => {
  const repoDir = path.join(tempRoot, 'invalid-cases-repo');
  initRepo(repoDir, {
    'AGENTS.md': 'ok\n',
    '.agents/coagent8.json': JSON.stringify({ schemaVersion: 1, instructions: ['AGENTS.md'] }),
  });

  const assertDenied = async (ref, pattern) => {
    await assert.rejects(
      resolveProjectProfile(repoDir, [{ root: repoDir, ref }], dataDir),
      err =>
        err instanceof ToolError &&
        err.code === 'POLICY_DENIED' &&
        err.message.includes(repoDir) &&
        err.message.includes(ref) &&
        pattern.test(err.message),
      `${ref}: expected ${pattern}`,
    );
  };

  await assertDenied('refs/heads/does-not-exist', /could not be resolved to a commit/);

  // Missing manifest
  commitFiles(repoDir, { '.agents/coagent8.json': null }, 'no-manifest');
  git(repoDir, 'branch', 'no-manifest');
  await assertDenied('no-manifest', /missing '\.agents\/coagent8\.json'/);

  // Invalid JSON
  commitFiles(repoDir, { '.agents/coagent8.json': '{not json' }, 'bad-json');
  git(repoDir, 'branch', 'bad-json');
  await assertDenied('bad-json', /not valid JSON/);

  // Unknown key in manifest
  commitFiles(repoDir, { '.agents/coagent8.json': JSON.stringify({ schemaVersion: 1, instructions: [], extra: 1 }) }, 'unknown-key');
  git(repoDir, 'branch', 'unknown-key');
  await assertDenied('unknown-key', /unknown key 'extra'/);

  // Path with ..
  commitFiles(repoDir, { '.agents/coagent8.json': JSON.stringify({ schemaVersion: 1, instructions: ['../secret.md'] }) }, 'dotdot-path');
  git(repoDir, 'branch', 'dotdot-path');
  await assertDenied('dotdot-path', /must not contain '\.' or '\.\.'/);

  // Path with backslash / leading slash / drive
  commitFiles(repoDir, { '.agents/coagent8.json': JSON.stringify({ schemaVersion: 1, instructions: ['a\\b.md'] }) }, 'backslash-path');
  git(repoDir, 'branch', 'backslash-path');
  await assertDenied('backslash-path', /must use '\/' separators/);

  commitFiles(repoDir, { '.agents/coagent8.json': JSON.stringify({ schemaVersion: 1, instructions: ['/abs.md'] }) }, 'abs-path');
  git(repoDir, 'branch', 'abs-path');
  await assertDenied('abs-path', /without a leading '\/'/);

  // Disallowed key in claude.settings
  commitFiles(
    repoDir,
    {
      '.agents/bad-claude.json': JSON.stringify({ hooks: {}, permissions: { allow: ['Bash'] } }),
      '.agents/coagent8.json': JSON.stringify({ schemaVersion: 1, instructions: [], claude: { settings: '.agents/bad-claude.json' } }),
    },
    'bad-claude-key',
  );
  git(repoDir, 'branch', 'bad-claude-key');
  await assertDenied('bad-claude-key', /disallowed key 'permissions'/);

  // Malformed or non-command hooks in claude.settings (Claude Code would silently ignore them).
  const invalidHooksCases = [
    [
      'unknown-hook-event',
      { PreTooluse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'echo hi' }] }] },
      /unknown hook event 'PreTooluse'/,
    ],
    [
      'object-hook-event',
      { PreToolUse: { matcher: 'Bash', hooks: [{ type: 'command', command: 'echo hi' }] } },
      /hook event 'PreToolUse' must be a non-empty list/,
    ],
    [
      'cmd-instead-of-command',
      { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', cmd: 'echo hi' }] }] },
      /PreToolUse.*unknown field 'cmd'/,
    ],
    [
      'non-command-hook-type',
      { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'http', url: 'https://example.invalid/hook' }] }] },
      /PreToolUse.*must have type 'command'/,
    ],
    ['empty-event-list', { PreToolUse: [] }, /hook event 'PreToolUse' must be a non-empty list/],
    ['empty-hooks-list', { PreToolUse: [{ matcher: 'Bash', hooks: [] }] }, /PreToolUse\[0\]' field 'hooks' must be a non-empty list/],
    [
      'string-timeout',
      { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'echo hi', timeout: '20' }] }] },
      /PreToolUse\[0\]\.hooks\[0\]' field 'timeout' must be a positive number/,
    ],
    [
      'zero-timeout',
      { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'echo hi', timeout: 0 }] }] },
      /PreToolUse\[0\]\.hooks\[0\]' field 'timeout' must be a positive number/,
    ],
    [
      'unknown-group-field',
      { PreToolUse: [{ matcher: 'Bash', unknownGroup: 1, hooks: [{ type: 'command', command: 'echo hi' }] }] },
      /PreToolUse\[0\]' contains unknown field 'unknownGroup'/,
    ],
    [
      'unknown-hook-field',
      { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'echo hi', unknownHook: true }] }] },
      /PreToolUse\[0\]\.hooks\[0\]' contains unknown field 'unknownHook'/,
    ],
    [
      'invalid-on-failure',
      { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'echo hi', onFailure: 'ignore' }] }] },
      /PreToolUse\[0\]\.hooks\[0\]' field 'onFailure' must be 'continue' or 'block'/,
    ],
  ];
  for (const [branchName, badHooks, pattern] of invalidHooksCases) {
    commitFiles(
      repoDir,
      {
        '.agents/bad-hooks.json': JSON.stringify({ hooks: badHooks }),
        '.agents/coagent8.json': JSON.stringify({ schemaVersion: 1, instructions: [], claude: { settings: '.agents/bad-hooks.json' } }),
      },
      branchName,
    );
    git(repoDir, 'branch', branchName);
    await assertDenied(branchName, pattern);
  }

  // Valid two-event hook configuration exercising every documented matcher-group and command-hook field.
  const goodHooksCommit = commitFiles(
    repoDir,
    {
      '.agents/good-hooks.json': JSON.stringify({
        hooks: {
          SessionStart: [{ matcher: 'startup', hooks: [{ type: 'command', command: 'echo start', timeout: 5, shell: 'bash' }] }],
          PreToolUse: [
            {
              matcher: 'Bash',
              hooks: [
                {
                  type: 'command',
                  command: 'node',
                  args: ['${COAGENT8_PROJECT_FILES}/guard.mjs', '--strict'],
                  if: 'Bash(git *)',
                  timeout: 20,
                  statusMessage: 'checking command',
                  once: false,
                  async: false,
                  asyncRewake: false,
                  shell: 'powershell',
                  onFailure: 'block',
                },
              ],
            },
          ],
        },
      }),
      '.agents/coagent8.json': JSON.stringify({ schemaVersion: 1, instructions: [], claude: { settings: '.agents/good-hooks.json' } }),
    },
    'good-two-events',
  );
  git(repoDir, 'branch', 'good-two-events');
  const validTwoEvents = await resolveProjectProfile(repoDir, [{ root: repoDir, ref: 'good-two-events' }], dataDir);
  assert.equal(validTwoEvents.commit, goodHooksCommit);
  assert.ok(validTwoEvents.claudeSettings.hooks.SessionStart);
  assert.equal(validTwoEvents.claudeSettings.hooks.PreToolUse[0].hooks[0].onFailure, 'block');
  assert.ok(validTwoEvents.claudeSettings.hooks.PreToolUse[0].hooks[0].args[0].endsWith('/files/guard.mjs'));

  // Symlink (mode 120000) written directly into Git index so test works on Windows without symlink privilege.
  const targetBlob = git(repoDir, 'hash-object', '-w', '--stdin').trim();
  const linkBlob = execFileSync('git', ['hash-object', '-w', '--stdin'], {
    cwd: repoDir,
    input: 'AGENTS.md',
    encoding: 'utf8',
    windowsHide: true,
  }).trim();
  git(repoDir, 'update-index', '--add', '--cacheinfo', `120000,${linkBlob},.agents/link.md`);
  const manifestLinkBlob = execFileSync('git', ['hash-object', '-w', '--stdin'], {
    cwd: repoDir,
    input: JSON.stringify({ schemaVersion: 1, instructions: ['.agents/link.md'] }),
    encoding: 'utf8',
    windowsHide: true,
  }).trim();
  git(repoDir, 'update-index', '--add', '--cacheinfo', `100644,${manifestLinkBlob},.agents/coagent8.json`);
  const linkTree = git(repoDir, 'write-tree');
  const linkCommit = git(repoDir, 'commit-tree', linkTree, '-p', 'HEAD', '-m', 'symlink');
  git(repoDir, 'branch', 'symlink-branch', linkCommit);
  await assertDenied('symlink-branch', /symlink at '\.agents\/link\.md' is refused/);
  void targetBlob;

  // Submodule (mode 160000) inside files folder.
  const subDir = path.join(tempRoot, 'sub-target');
  const subCommit = initRepo(subDir, { 'x.txt': 'sub\n' });
  const subManifestBlob = execFileSync('git', ['hash-object', '-w', '--stdin'], {
    cwd: repoDir,
    input: JSON.stringify({ schemaVersion: 1, instructions: [], files: ['.agents/submod'] }),
    encoding: 'utf8',
    windowsHide: true,
  }).trim();
  git(repoDir, 'update-index', '--remove', '.agents/link.md');
  git(repoDir, 'update-index', '--add', '--cacheinfo', `100644,${subManifestBlob},.agents/coagent8.json`);
  git(repoDir, 'update-index', '--add', '--cacheinfo', `160000,${subCommit},.agents/submod/inner`);
  const subTree = git(repoDir, 'write-tree');
  const subTreeCommit = git(repoDir, 'commit-tree', subTree, '-p', 'HEAD', '-m', 'submodule');
  git(repoDir, 'branch', 'submod-branch', subTreeCommit);
  await assertDenied('submod-branch', /submodule at '\.agents\/submod\/inner' is refused/);
  git(repoDir, 'read-tree', 'HEAD');

  // Tree entries inside expanded `files` folders must pass relative-path validation (backslash, colon, reserved names, control chars).
  const safeScriptBlob = execFileSync('git', ['hash-object', '-w', '--stdin'], {
    cwd: repoDir,
    input: 'console.log("ok");\n',
    encoding: 'utf8',
    windowsHide: true,
  }).trim();
  const folderManifestBlob = execFileSync('git', ['hash-object', '-w', '--stdin'], {
    cwd: repoDir,
    input: JSON.stringify({ schemaVersion: 1, instructions: [], files: ['.agents/scripts'] }),
    encoding: 'utf8',
    windowsHide: true,
  }).trim();
  const agentsChildren = [`100644 blob ${folderManifestBlob}\tcoagent8.json\0`];
  for (const [branchName, badEntryName, pattern] of [
    ['tree-backslash', 'sub\\evil.mjs', /must use '\/' separators/],
    ['tree-colon', 'file:stream.mjs', /must not contain ':'/],
    ['tree-reserved', 'CON.txt', /reserved device name/],
    ['tree-ctrl', 'bad\x01.txt', /control characters/],
  ]) {
    const scriptsTree = execFileSync('git', ['mktree', '-z'], {
      cwd: repoDir,
      input: `100644 blob ${safeScriptBlob}\t${badEntryName}\0`,
      encoding: 'utf8',
      windowsHide: true,
    }).trim();
    const agentsTree = execFileSync('git', ['mktree', '-z'], {
      cwd: repoDir,
      input: `${agentsChildren.join('')}040000 tree ${scriptsTree}\tscripts\0`,
      encoding: 'utf8',
      windowsHide: true,
    }).trim();
    const rootTree = execFileSync('git', ['mktree', '-z'], {
      cwd: repoDir,
      input: `040000 tree ${agentsTree}\t.agents\0`,
      encoding: 'utf8',
      windowsHide: true,
    }).trim();
    const badCommit = git(repoDir, 'commit-tree', rootTree, '-p', 'HEAD', '-m', branchName);
    git(repoDir, 'branch', branchName, badCommit);
    await assertDenied(branchName, pattern);
  }

  // Instruction bounds: > 32 files and > 256 KiB.
  const many = {};
  for (let i = 0; i < 33; i++) many[`rules/r${i}.md`] = 'x';
  many['.agents/coagent8.json'] = JSON.stringify({ schemaVersion: 1, instructions: Object.keys(many).filter(k => k.startsWith('rules/')) });
  commitFiles(repoDir, many, 'too-many-instructions');
  git(repoDir, 'branch', 'too-many-instructions');
  await assertDenied('too-many-instructions', /too many instruction files/);

  commitFiles(
    repoDir,
    {
      'big.md': 'a'.repeat(256 * 1024 + 1),
      '.agents/coagent8.json': JSON.stringify({ schemaVersion: 1, instructions: ['big.md'] }),
    },
    'too-large-instructions',
  );
  git(repoDir, 'branch', 'too-large-instructions');
  await assertDenied('too-large-instructions', /exceed 262144 bytes/);
});

test('materialization reuses valid cache, rewrites tampered cache, supports concurrent calls, and prunes > 7 day commits', async () => {
  const repoDir = path.join(tempRoot, 'cache-repo');
  const commit1 = initRepo(repoDir, {
    'AGENTS.md': 'v1\n',
    'scripts/helper.mjs': 'console.log(1);\n',
    '.agents/coagent8.json': JSON.stringify({ schemaVersion: 1, instructions: ['AGENTS.md'], files: ['scripts/helper.mjs'] }),
  });
  git(repoDir, 'branch', 'v1');
  const commit2 = commitFiles(
    repoDir,
    {
      'AGENTS.md': 'v2\n',
      'scripts/helper.mjs': 'console.log(2);\n',
    },
    'v2',
  );

  // Materialize v1 first and verify completion manifest omits per-file sha256.
  const projectsV1 = [{ root: repoDir, ref: 'v1' }];
  const r1 = await resolveProjectProfile(repoDir, projectsV1, dataDir);
  const projectDir = path.dirname(path.dirname(r1.filesDir));
  const v1Dir = path.join(projectDir, commit1);
  assert.ok(fs.existsSync(path.join(v1Dir, 'manifest.json')));
  const v1Manifest = JSON.parse(fs.readFileSync(path.join(v1Dir, 'manifest.json'), 'utf8'));
  assert.equal('sha256' in v1Manifest.files[0], false, 'completion record does not store per-file sha256');

  // Age v1 folder > 7 days and resolve v2 -> v1 should be pruned.
  const eightDaysAgo = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000);
  fs.utimesSync(v1Dir, eightDaysAgo, eightDaysAgo);

  // Concurrent resolution of commit2.
  const projectsV2 = [{ root: repoDir, ref: 'HEAD' }];
  const [c1, c2, c3] = await Promise.all([
    resolveProjectProfile(repoDir, projectsV2, dataDir),
    resolveProjectProfile(repoDir, projectsV2, dataDir),
    resolveProjectProfile(repoDir, projectsV2, dataDir),
  ]);
  assert.equal(c1.commit, commit2);
  assert.equal(c2.contentHash, c1.contentHash);
  assert.equal(c3.filesDir, c1.filesDir);
  assert.equal(fs.existsSync(v1Dir), false, 'older commit folder > 7 days is pruned');

  // Tamper both a materialized file and manifest.json -> blob OID check detects mismatch and rewrites it.
  const helperFile = path.join(c1.filesDir, 'scripts/helper.mjs');
  const v2ManifestFile = path.join(path.dirname(c1.filesDir), 'manifest.json');
  const tamperedContent = 'console.log(9);\n';
  fs.writeFileSync(helperFile, tamperedContent);
  const tamperedManifest = JSON.parse(fs.readFileSync(v2ManifestFile, 'utf8'));
  tamperedManifest.files[0].sha256 = crypto.createHash('sha256').update(tamperedContent).digest('hex');
  fs.writeFileSync(v2ManifestFile, JSON.stringify(tamperedManifest, null, 2));
  const rewritten = await resolveProjectProfile(repoDir, projectsV2, dataDir);
  assert.equal(fs.readFileSync(rewritten.filesDir + '/scripts/helper.mjs', 'utf8'), 'console.log(2);\n');
  const rewrittenManifest = JSON.parse(fs.readFileSync(v2ManifestFile, 'utf8'));
  assert.equal('sha256' in rewrittenManifest.files[0], false);

  // inspectConfiguredProjects reports ready and error entries without creating cache directories.
  const isolatedDataDir = path.join(tempRoot, 'inspect-only-data');
  const inspected = await inspectConfiguredProjects(
    [
      { root: repoDir, ref: 'HEAD' },
      { root: repoDir, ref: 'missing-ref' },
    ],
    isolatedDataDir,
  );
  assert.equal(inspected[0].status, 'ready');
  assert.equal(inspected[0].commit, commit2);
  assert.equal(inspected[1].status, 'error');
  assert.match(inspected[1].error, /missing-ref/);
  assert.equal(fs.existsSync(isolatedDataDir), false, 'inspectConfiguredProjects never materializes cache');
  void crypto;
});
