'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { createTestEnvironment, resolveGitDir } = require('./helpers/environment.cjs');

test('the test environment drops every CoAgent8 path override it inherits (#232)', () => {
  const inherited = {
    PATH: process.env.PATH,
    coagent8_CONFIG: 'C:\\Users\\someone\\.coagent8\\config.json',
    COAGENT8_SESSIONS_DIR: 'C:\\Users\\someone\\.coagent8\\sessions',
    coagent8_HISTORY: '/home/someone/.coagent8/history',
    KEEP_ME: 'yes',
  };
  const { env, root } = createTestEnvironment(inherited);
  try {
    assert.equal(env.coagent8_CONFIG, undefined, 'a test must never write the user config');
    assert.equal(env.COAGENT8_SESSIONS_DIR, undefined);
    assert.equal(env.coagent8_HISTORY, undefined);
    assert.ok(env.coagent8_DIR.startsWith(root), 'the data directory is the suite own');
    assert.equal(env.KEEP_ME, 'yes');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Git for Windows subsystem bin directories resolve to sibling cmd without adding usr/bin (#308)', () => {
  const layout = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent8-git-layout-'));
  try {
    const gitRoot = path.join(layout, 'Git');
    const cmdDir = path.join(gitRoot, 'cmd');
    const usrBin = path.join(gitRoot, 'usr', 'bin');
    fs.mkdirSync(cmdDir, { recursive: true });
    fs.mkdirSync(usrBin, { recursive: true });
    fs.writeFileSync(path.join(cmdDir, 'git.exe'), '');
    fs.writeFileSync(path.join(usrBin, 'sh.exe'), '');

    for (const sub of ['mingw64', 'clangarm64', 'mingw32']) {
      const subBin = path.join(gitRoot, sub, 'bin');
      fs.mkdirSync(subBin, { recursive: true });
      fs.writeFileSync(path.join(subBin, 'git.exe'), '');
      assert.equal(resolveGitDir(subBin, 'win32'), cmdDir, `${sub}/bin resolves to cmd on win32`);
      assert.equal(resolveGitDir(subBin + path.sep, 'win32'), cmdDir, `${sub}/bin with trailing separator resolves to cmd on win32`);
      assert.equal(resolveGitDir(subBin, 'linux'), subBin, `${sub}/bin is unchanged off win32`);
    }

    // Without a sibling cmd/git.exe, keep the found directory unchanged.
    const noCmdBin = path.join(layout, 'NoCmd', 'mingw64', 'bin');
    fs.mkdirSync(noCmdBin, { recursive: true });
    fs.writeFileSync(path.join(noCmdBin, 'git.exe'), '');
    assert.equal(resolveGitDir(noCmdBin, 'win32'), noCmdBin);

    // Non-subsystem directories (such as usr/bin or cmd itself) are left alone.
    assert.equal(resolveGitDir(usrBin, 'win32'), usrBin);
    assert.equal(resolveGitDir(cmdDir, 'win32'), cmdDir);
    assert.equal(resolveGitDir(null, 'win32'), null);

    // Full createTestEnvironment wiring with a Git Bash style PATH keeps PATH hermetic (no usr/bin).
    const mingw64Bin = path.join(gitRoot, 'mingw64', 'bin');
    if (process.platform !== 'win32') fs.writeFileSync(path.join(mingw64Bin, 'git'), '');
    const { env, root } = createTestEnvironment({
      PATH: [mingw64Bin, usrBin, cmdDir].join(path.delimiter),
    });
    try {
      const entries = env.PATH.split(path.delimiter);
      if (process.platform === 'win32') {
        assert.ok(entries.includes(cmdDir), 'hermetic PATH uses Git cmd on Windows');
        assert.ok(!entries.includes(mingw64Bin), 'hermetic PATH drops mingw64/bin on Windows');
      } else {
        assert.ok(entries.includes(mingw64Bin), 'hermetic PATH keeps found git dir off Windows');
      }
      assert.ok(!entries.includes(usrBin), 'hermetic PATH never adds usr/bin');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(layout, { recursive: true, force: true });
  }
});

test('a source file has one V8 coverage script whatever the working directory of the process (#496)', () => {
  const repository = path.resolve(__dirname, '..');
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent8-coverage-'));
  // The suite's own value is left out of the base, so only createTestEnvironment can supply it.
  const base = { ...process.env };
  delete base.TSX_TSCONFIG_PATH;
  const { env, root } = createTestEnvironment(base);
  try {
    const outside = path.join(scratch, 'outside');
    fs.mkdirSync(outside);
    const scriptEnd = (cwd, name) => {
      const coverage = path.join(scratch, name);
      const run = spawnSync(
        process.execPath,
        ['--require', require.resolve('tsx/cjs'), '-e', 'require(process.argv[1])', path.join(repository, 'src', 'brand.ts')],
        { cwd, env: { ...env, NODE_V8_COVERAGE: coverage }, encoding: 'utf8', windowsHide: true, timeout: 60_000 },
      );
      assert.equal(run.status, 0, run.error?.message ?? run.stderr);
      const scripts = fs
        .readdirSync(coverage)
        .flatMap(file => JSON.parse(fs.readFileSync(path.join(coverage, file), 'utf8')).result)
        .filter(script => script.url.endsWith('/src/brand.ts'));
      assert.equal(scripts.length, 1, `one coverage entry for src/brand.ts from ${cwd}`);
      return Math.max(...scripts[0].functions.flatMap(fn => fn.ranges.map(range => range.endOffset)));
    };
    assert.equal(scriptEnd(outside, 'from-outside'), scriptEnd(repository, 'from-repository'));
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
    fs.rmSync(root, { recursive: true, force: true });
  }
});
