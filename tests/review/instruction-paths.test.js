const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const {
  MAX_INSTRUCTION_PATH_CANDIDATES,
  MAX_INSTRUCTION_PATH_LENGTH,
  MAX_WARNED_INSTRUCTION_PATHS,
  extractInstructionPathCandidates,
  findMissingInstructionPaths,
  formatMissingInstructionPathsWarning,
  isSafeProbePath,
  resolveSafeCandidatePaths,
  warnMissingInstructionPaths,
} = require('../../src/review/instruction-paths.ts');
const { collectGitScope } = require('../../src/workspace/git.ts');
const { ownProcessIdentity, isRecordedProcessAlive } = require('../../src/sessions/activity.ts');
const { withReviewSnapshot: withSnapshot } = require('../../src/review/snapshot.ts');

const PROCESSES = { ownProcessIdentity, isRecordedProcessAlive };
const withReviewSnapshot = (info, workspace, context, fn) => withSnapshot(info, workspace, context, PROCESSES, fn);

function makeTempDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function initRepo(dir) {
  const git = (...args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8', windowsHide: true }).trim();
  git('init', '-q');
  git('config', 'user.name', 'Fixture');
  git('config', 'user.email', 'fixture@example.invalid');
  return git;
}

test('warns for an ignored workspace file missing from snapshot, and never warns for tracked files, directories, env files or reviewed deletions', async t => {
  const root = makeTempDir(t, 'coagent8-instr-paths-');
  const workspace = path.join(root, 'workspace');
  const snapshot = path.join(root, 'snapshot');
  fs.mkdirSync(path.join(workspace, '.task'), { recursive: true });
  fs.mkdirSync(path.join(workspace, 'src'), { recursive: true });
  fs.mkdirSync(path.join(snapshot, 'src'), { recursive: true });

  fs.writeFileSync(path.join(workspace, 'src', 'app.ts'), 'export const a = 1;\n');
  fs.writeFileSync(path.join(snapshot, 'src', 'app.ts'), 'export const a = 1;\n');
  fs.writeFileSync(path.join(workspace, 'src', 'deleted.ts'), 'export const gone = 1;\n');
  fs.writeFileSync(path.join(workspace, '.task', 'review.md'), 'Acceptance criteria\n');
  fs.writeFileSync(path.join(workspace, '.env'), 'SECRET=1\n');
  fs.writeFileSync(path.join(workspace, '.env.local'), 'SECRET=2\n');
  fs.writeFileSync(path.join(workspace, '.task', '.env.production'), 'SECRET=3\n');

  assert.equal(
    await warnMissingInstructionPaths('Check src/app.ts, .task/ directory, .env, .env.local and .task/.env.production.', workspace, {
      snapshotRoot: snapshot,
      repoRoot: workspace,
    }),
    undefined,
  );

  // A file listed in the reviewed diff (for example deleted by the change) does not warn.
  assert.equal(
    await warnMissingInstructionPaths('Verify deleting src/deleted.ts left no broken imports.', workspace, {
      snapshotRoot: snapshot,
      repoRoot: workspace,
      reviewedPaths: ['src/deleted.ts'],
    }),
    undefined,
  );

  const warning = await warnMissingInstructionPaths('Follow .task/review.md and src/app.ts.', workspace, {
    snapshotRoot: snapshot,
    repoRoot: workspace,
  });
  assert.ok(warning, 'expected warning for ignored file missing from snapshot');
  assert.match(warning, /\.task\/review\.md/);
  assert.doesNotMatch(warning, /src\/app\.ts/);
  assert.match(warning, /if the reviewer needs its content, pass the text in instructions/i);
});

test('maps subdirectory workspace paths against repository root in snapshots and against workspace without a snapshot', async t => {
  const root = makeTempDir(t, 'coagent8-instr-subdir-');
  const repo = path.join(root, 'repo');
  const subWorkspace = path.join(repo, 'packages', 'app');
  fs.mkdirSync(path.join(repo, 'shared'), { recursive: true });
  fs.mkdirSync(subWorkspace, { recursive: true });
  const git = initRepo(repo);

  fs.writeFileSync(path.join(repo, '.gitignore'), 'shared/ignored.md\npackages/app/.task/\n');
  fs.writeFileSync(path.join(repo, 'shared', 'a.ts'), 'export const shared = 1;\n');
  fs.writeFileSync(path.join(subWorkspace, 'index.ts'), 'export const app = 1;\n');
  git('add', '.');
  git('commit', '-qm', 'base');

  fs.writeFileSync(path.join(subWorkspace, 'index.ts'), 'export const app = 2;\n');
  fs.writeFileSync(path.join(repo, 'shared', 'ignored.md'), 'ignored sibling\n');
  fs.mkdirSync(path.join(subWorkspace, '.task'), { recursive: true });
  fs.writeFileSync(path.join(subWorkspace, '.task', 'local.md'), 'local ignored\n');
  const outsideFile = path.join(root, 'outside.md');
  fs.writeFileSync(outsideFile, 'outside\n');

  const sharedAbs = path.join(repo, 'shared', 'a.ts');
  const info = await collectGitScope('uncommitted', subWorkspace);
  await withReviewSnapshot(info, subWorkspace, undefined, async snap => {
    assert.ok(snap, 'subdirectory workspace builds a snapshot');
    assert.ok(snap.sourceRoot, 'snapshot records source repository top level');

    // Tracked sibling file via relative or absolute path exists in the snapshot copy: no warning.
    assert.deepEqual(
      await findMissingInstructionPaths(`Compare ../../shared/a.ts and ${sharedAbs} with index.ts.`, subWorkspace, {
        snapshotRoot: snap.path,
        repoRoot: snap.sourceRoot,
      }),
      [],
    );

    // Ignored sibling file and file outside the repository still warn using caller-written paths.
    assert.deepEqual(
      await findMissingInstructionPaths('See ../../shared/ignored.md and ../../../outside.md.', subWorkspace, {
        snapshotRoot: snap.path,
        repoRoot: snap.sourceRoot,
      }),
      ['../../shared/ignored.md', '../../../outside.md'],
    );
  });

  // Without a snapshot, compare with the directory the reviewer runs in (subWorkspace):
  // files inside subWorkspace do not warn, while paths outside subWorkspace still warn.
  assert.deepEqual(await findMissingInstructionPaths('Check .task/local.md and ../../shared/a.ts.', subWorkspace), ['../../shared/a.ts']);
});

test('warns for an untracked file under commit, staged, branch and range scopes, and handles uncommitted and no-snapshot fallback', async t => {
  const root = makeTempDir(t, 'coagent8-instr-scopes-');
  const repo = path.join(root, 'repo');
  fs.mkdirSync(repo);
  const git = initRepo(repo);

  fs.writeFileSync(path.join(repo, '.gitignore'), '.task/\n');
  fs.writeFileSync(path.join(repo, 'tracked.ts'), 'export const x = 1;\n');
  git('add', '.');
  git('commit', '-qm', 'base');
  const baseSha = git('rev-parse', 'HEAD');
  const baseBranch = git('rev-parse', '--abbrev-ref', 'HEAD');

  git('checkout', '-qb', 'feature');
  fs.writeFileSync(path.join(repo, 'tracked.ts'), 'export const x = 2;\n');
  git('commit', '-qam', 'change');

  fs.mkdirSync(path.join(repo, '.task'), { recursive: true });
  fs.writeFileSync(path.join(repo, '.task', 'notes.md'), 'ignored note\n');
  fs.writeFileSync(path.join(repo, 'untracked-note.md'), 'untracked note\n');
  const outsideFile = path.join(root, 'outside-spec.md');
  fs.writeFileSync(outsideFile, 'outside spec\n');

  const commitInfo = await collectGitScope('HEAD', repo);
  await withReviewSnapshot(commitInfo, repo, undefined, async snap => {
    assert.ok(snap);
    assert.deepEqual(
      await findMissingInstructionPaths('Check tracked.ts, untracked-note.md and .task/notes.md.', repo, {
        snapshotRoot: snap.path,
        repoRoot: snap.sourceRoot,
      }),
      ['untracked-note.md', '.task/notes.md'],
    );
  });

  const branchInfo = await collectGitScope(baseBranch, repo);
  await withReviewSnapshot(branchInfo, repo, undefined, async snap => {
    assert.ok(snap);
    assert.deepEqual(
      await findMissingInstructionPaths('Read untracked-note.md and tracked.ts.', repo, {
        snapshotRoot: snap.path,
        repoRoot: snap.sourceRoot,
      }),
      ['untracked-note.md'],
    );
  });

  const rangeInfo = await collectGitScope(`${baseSha}..HEAD`, repo);
  await withReviewSnapshot(rangeInfo, repo, undefined, async snap => {
    assert.ok(snap);
    assert.deepEqual(
      await findMissingInstructionPaths('Read untracked-note.md and tracked.ts.', repo, {
        snapshotRoot: snap.path,
        repoRoot: snap.sourceRoot,
      }),
      ['untracked-note.md'],
    );
  });

  fs.writeFileSync(path.join(repo, 'staged-file.ts'), 'export const s = 1;\n');
  git('add', 'staged-file.ts');
  const stagedInfo = await collectGitScope('staged', repo);
  await withReviewSnapshot(stagedInfo, repo, undefined, async snap => {
    assert.ok(snap);
    assert.deepEqual(
      await findMissingInstructionPaths('Read staged-file.ts, untracked-note.md and .task/notes.md.', repo, {
        snapshotRoot: snap.path,
        repoRoot: snap.sourceRoot,
      }),
      ['untracked-note.md', '.task/notes.md'],
    );
  });

  const uncommittedInfo = await collectGitScope('uncommitted', repo);
  await withReviewSnapshot(uncommittedInfo, repo, undefined, async snap => {
    assert.ok(snap);
    assert.deepEqual(
      await findMissingInstructionPaths('Read tracked.ts, untracked-note.md and .task/notes.md.', repo, {
        snapshotRoot: snap.path,
        repoRoot: snap.sourceRoot,
      }),
      ['.task/notes.md'],
    );
  });

  // Without a snapshot: workspace files do not warn, outside files warn as written and deduplicate.
  assert.deepEqual(await findMissingInstructionPaths('Read tracked.ts, untracked-note.md and .task/notes.md.', repo), []);
  const outsideMissing = await findMissingInstructionPaths(`Read ../outside-spec.md and ${outsideFile}.`, repo);
  assert.deepEqual(outsideMissing, ['../outside-spec.md']);
});

test('shows caller-written path with home directory redacted and handles ~/ paths', async t => {
  const home = os.homedir();
  const homeNoteDir = fs.mkdtempSync(path.join(home, 'coagent8-instr-home-'));
  t.after(() => fs.rmSync(homeNoteDir, { recursive: true, force: true }));
  const homeNote = path.join(homeNoteDir, 'spec.md');
  fs.writeFileSync(homeNote, 'spec\n');

  const workspace = makeTempDir(t, 'coagent8-instr-ws-');
  const relFromHome = path.relative(home, homeNote).replace(/\\/g, '/');

  const fromAbs = await findMissingInstructionPaths(`See ${homeNote}`, workspace);
  assert.equal(fromAbs.length, 1);
  assert.ok(fromAbs[0].startsWith('~'), `expected home redaction, got: ${fromAbs[0]}`);
  assert.ok(!fromAbs[0].includes(home), `raw home path must not appear: ${fromAbs[0]}`);

  const fromTilde = await findMissingInstructionPaths(`See ~/${relFromHome}`, workspace);
  assert.deepEqual(fromTilde, [`~/${relFromHome}`]);
});

test('rejects Windows UNC, device paths and unallowed drives after resolution without touching the network', () => {
  const context = {
    workspaceCwd: 'C:\\work\\repo',
    homeDir: 'C:\\Users\\Alice',
    allowedDrives: new Set(['c']),
    platform: 'win32',
  };

  for (const blocked of [
    '/\\server\\share\\a.md',
    '\\/server/share/a.md',
    '\\\\server\\share\\a.md',
    '//server/share/a.md',
    '~/\\\\server\\share\\a.md',
    '\\\\.\\pipe\\foo',
    '\\\\?\\C:\\work\\a.md',
    'Z:\\notes.md',
    'Z:/notes.md',
    'Z:notes.md',
    '~\\Z:\\notes.md',
  ]) {
    assert.deepEqual(resolveSafeCandidatePaths(blocked, context), [], `must reject before stat: ${blocked}`);
  }

  assert.deepEqual(resolveSafeCandidatePaths('sub/a.md', context), ['C:\\work\\repo\\sub\\a.md']);
  assert.deepEqual(resolveSafeCandidatePaths('C:\\Users\\Alice\\notes.md', context), ['C:\\Users\\Alice\\notes.md']);
  assert.deepEqual(resolveSafeCandidatePaths('~/notes.md', context), ['C:\\Users\\Alice\\notes.md']);
  assert.equal(isSafeProbePath('\\\\server\\share\\a.md', new Set(['c']), 'win32'), false);
  assert.equal(isSafeProbePath('D:\\notes.md', new Set(['c', 'd']), 'win32'), true);
  assert.equal(isSafeProbePath('Z:\\notes.md', new Set(['c', 'd']), 'win32'), false);
});

test('commit review snapshot succeeds in a bare repository without --show-toplevel and leaves sourceRoot undefined', async t => {
  const root = makeTempDir(t, 'coagent8-instr-bare-');
  const seed = path.join(root, 'seed');
  const bare = path.join(root, 'bare.git');
  fs.mkdirSync(seed);
  fs.mkdirSync(bare);
  const gitSeed = initRepo(seed);
  fs.writeFileSync(path.join(seed, 'a.ts'), 'export const a = 1;\n');
  gitSeed('add', '.');
  gitSeed('commit', '-qm', 'base');
  fs.writeFileSync(path.join(seed, 'a.ts'), 'export const a = 2;\n');
  gitSeed('commit', '-qam', 'change');
  const sha = gitSeed('rev-parse', 'HEAD');

  execFileSync('git', ['init', '--bare', '-q'], { cwd: bare, encoding: 'utf8', windowsHide: true });
  gitSeed('push', '-q', bare, 'HEAD:refs/heads/main');

  const outsideFile = path.join(root, 'outside-note.md');
  fs.writeFileSync(outsideFile, 'outside\n');

  const info = await collectGitScope(sha, bare);
  await withReviewSnapshot(info, bare, undefined, async snap => {
    assert.ok(snap, 'bare repository commit scope materializes a snapshot');
    assert.equal(snap.sourceRoot, undefined, 'bare repository has no work-tree top level');
    assert.equal(fs.existsSync(path.join(snap.path, 'a.ts')), true);
    const missing = await findMissingInstructionPaths(`Check a.ts and ${outsideFile}.`, bare, {
      snapshotRoot: snap.path,
      repoRoot: snap.sourceRoot,
    });
    assert.equal(missing.length, 1);
    assert.match(missing[0], /outside-note\.md$/);
  });
});

test('on Windows skips junctions via lstat without calling stat or realpath on host or snapshot targets', async t => {
  if (process.platform !== 'win32') {
    t.skip('Windows-only lstat junction guard');
    return;
  }
  const root = makeTempDir(t, 'coagent8-instr-junc-');
  const workspace = path.join(root, 'ws');
  const snapshot = path.join(root, 'snap');
  const external = path.join(root, 'external');
  fs.mkdirSync(path.join(workspace, 'snaplink'), { recursive: true });
  fs.mkdirSync(snapshot, { recursive: true });
  fs.mkdirSync(external, { recursive: true });
  fs.writeFileSync(path.join(external, 'secret.md'), 'secret\n');
  fs.writeFileSync(path.join(workspace, 'snaplink', 'file.md'), 'file\n');

  fs.symlinkSync(external, path.join(workspace, 'hostlink'), 'junction');
  fs.symlinkSync(external, path.join(snapshot, 'snaplink'), 'junction');

  const statCalls = [];
  const realpathCalls = [];
  const probe = {
    async stat(targetPath) {
      statCalls.push(targetPath);
      try {
        return await fs.promises.stat(targetPath);
      } catch (err) {
        if (err.code === 'ENOENT' || err.code === 'ENOTDIR') return null;
        throw err;
      }
    },
    async lstat(targetPath) {
      try {
        return await fs.promises.lstat(targetPath);
      } catch (err) {
        if (err.code === 'ENOENT' || err.code === 'ENOTDIR') return null;
        throw err;
      }
    },
    async realpath(targetPath) {
      realpathCalls.push(targetPath);
      return fs.promises.realpath(targetPath);
    },
  };

  const missing = await findMissingInstructionPaths('Read hostlink/secret.md and snaplink/file.md.', workspace, {
    snapshotRoot: snapshot,
    repoRoot: workspace,
    probe,
  });

  assert.deepEqual(missing, []);
  assert.equal(
    statCalls.some(p => /hostlink/i.test(p) || (p.toLowerCase().startsWith(snapshot.toLowerCase()) && /snaplink/i.test(p))),
    false,
    `stat must not follow junctions: ${JSON.stringify(statCalls)}`,
  );
  assert.equal(
    realpathCalls.some(p => /hostlink/i.test(p) || (p.toLowerCase().startsWith(snapshot.toLowerCase()) && /snaplink/i.test(p))),
    false,
    `realpath must not follow junctions: ${JSON.stringify(realpathCalls)}`,
  );
});

test('enforces overall async deadline and returns no warning for unchecked candidates', async t => {
  const root = makeTempDir(t, 'coagent8-instr-timeout-');
  const workspace = path.join(root, 'ws');
  const snapshot = path.join(root, 'snap');
  fs.mkdirSync(workspace);
  fs.mkdirSync(snapshot);

  const neverResolving = new Promise(() => {});
  let hangStarts = 0;
  const probe = {
    async stat(targetPath) {
      if (targetPath.endsWith('slow.md')) {
        hangStarts++;
        return neverResolving;
      }
      if (targetPath.startsWith(workspace) && targetPath.endsWith('fast.md')) {
        return { isFile: () => true };
      }
      return null;
    },
    async lstat(targetPath) {
      if (targetPath.startsWith(snapshot) && targetPath.endsWith('fast.md')) return null;
      return { isSymbolicLink: () => false };
    },
    async realpath(targetPath) {
      return targetPath;
    },
  };

  const startedAt = Date.now();
  const missing = await findMissingInstructionPaths('See fast.md, slow.md and after.md.', workspace, {
    snapshotRoot: snapshot,
    repoRoot: workspace,
    timeoutMs: 40,
    probe,
  });
  const elapsedMs = Date.now() - startedAt;

  assert.equal(hangStarts, 1);
  assert.ok(elapsedMs < 500, `deadline must stop waiting promptly, took ${elapsedMs}ms`);
  assert.deepEqual(missing, ['fast.md']);
});

test('missing files, identifiers, version numbers and URLs never warn', async t => {
  const root = makeTempDir(t, 'coagent8-instr-clean-');
  const workspace = path.join(root, 'ws');
  const snapshot = path.join(root, 'snap');
  fs.mkdirSync(workspace);
  fs.mkdirSync(snapshot);
  const existingOutside = path.join(root, 'existing.md');
  fs.writeFileSync(existingOutside, 'exists\n');

  const fileUrl = `file:///${existingOutside.replace(/\\/g, '/').replace(/^\/+/, '')}`;
  const instructions = [
    'Review v0.8.2 changes for review.maxDiffLines and foo.bar.',
    'New file src/does-not-exist.ts and .task/missing.md should be added.',
    `See https://example.com/org/repo/blob/main/file.md and http://localhost:8080/a/b.ts and ${fileUrl} and mailto:dev@example.com.`,
  ].join(' ');

  assert.equal(await warnMissingInstructionPaths(instructions, workspace, { snapshotRoot: snapshot, repoRoot: workspace }), undefined);
  for (const candidate of extractInstructionPathCandidates(instructions)) {
    assert.ok(!/^(?:https?|file|mailto):/i.test(candidate), `URL leaked into candidates: ${candidate}`);
  }
});

test('handles quotes, backticks, brackets, trailing punctuation, Markdown links, :line forms, and Windows/POSIX separators', async t => {
  const root = makeTempDir(t, 'coagent8-instr-forms-');
  const workspace = path.join(root, 'ws');
  const snapshot = path.join(root, 'snap');
  fs.mkdirSync(path.join(workspace, '.task', 'sub'), { recursive: true });
  fs.mkdirSync(snapshot, { recursive: true });

  fs.writeFileSync(path.join(workspace, '.task', 'sub', 'a.md'), 'a\n');
  fs.writeFileSync(path.join(workspace, '.task', 'sub', 'b.md'), 'b\n');
  fs.writeFileSync(path.join(workspace, '.task', 'sub', 'c.md'), 'c\n');

  const variants = [
    '".task/sub/a.md"',
    "'.task/sub/a.md',",
    '`.task/sub/a.md:42`.',
    '(.task/sub/a.md:10:5)',
    '[.task/sub/a.md:10-20];',
    '<.task/sub/a.md:L12>',
    '{.task/sub/a.md}:',
    '(see .task/sub/a.md).',
    '[notes](.task/sub/a.md)!',
    '.task\\sub\\b.md:15',
    '`.task\\sub\\b.md`?',
    './.task/sub/c.md:1-9',
  ];

  const missing = await findMissingInstructionPaths(variants.join(' '), workspace, { snapshotRoot: snapshot, repoRoot: workspace });
  assert.deepEqual(missing, ['.task/sub/a.md', '.task\\sub\\b.md', './.task/sub/c.md']);
});

test('enforces candidate count, candidate length, long-word linear time, warning path cap, no file reads and FS error safety', async t => {
  const root = makeTempDir(t, 'coagent8-instr-bounds-');
  const workspace = path.join(root, 'ws');
  const snapshot = path.join(root, 'snap');
  fs.mkdirSync(path.join(workspace, '.task'), { recursive: true });
  fs.mkdirSync(snapshot, { recursive: true });

  // 1. Candidate count bound (at most 50) and lazy scan on large text.
  fs.writeFileSync(path.join(workspace, '.task', 'after-cap.md'), 'secret\n');
  const filler = Array.from({ length: MAX_INSTRUCTION_PATH_CANDIDATES }, (_, i) => `missing/path-${i}.md`);
  const candidates = extractInstructionPathCandidates([...filler, '.task/after-cap.md', 'word '.repeat(50_000)].join(' '));
  assert.equal(candidates.length, MAX_INSTRUCTION_PATH_CANDIDATES);
  assert.equal(
    await warnMissingInstructionPaths([...filler, '.task/after-cap.md'].join(' '), workspace, {
      snapshotRoot: snapshot,
      repoRoot: workspace,
    }),
    undefined,
  );

  // 2. Huge 60,001-char wrapped word is skipped before normalization without quadratic stalling.
  const hugeWrapped = `${'('.repeat(30_000)}a${')'.repeat(30_000)}`;
  const startedAt = Date.now();
  const extracted = extractInstructionPathCandidates(`${hugeWrapped} .task/after-cap.md`);
  const elapsedMs = Date.now() - startedAt;
  assert.deepEqual(extracted, ['.task/after-cap.md']);
  assert.ok(elapsedMs < 200, `huge word should be skipped quickly, took ${elapsedMs}ms`);

  // Text after the first 64 KiB is not read, and emphasis around a path is removed.
  assert.deepEqual(extractInstructionPathCandidates(`${'x '.repeat(32 * 1024)}.task/late.md`), []);
  assert.deepEqual(extractInstructionPathCandidates('see **.task/review.md**.'), ['.task/review.md']);

  // 3. Candidate length bound (at most 512 chars): oversized tokens are skipped.
  const tooLong = `${'a/'.repeat(Math.ceil((MAX_INSTRUCTION_PATH_LENGTH + 10) / 2))}file.md`;
  assert.ok(tooLong.length > MAX_INSTRUCTION_PATH_LENGTH);
  assert.deepEqual(extractInstructionPathCandidates(`${tooLong} .task/after-cap.md`), ['.task/after-cap.md']);

  // 4. Warning names at most 3 paths and summarizes the rest.
  const files = [];
  for (let i = 1; i <= 5; i++) {
    const rel = `.task/note-${i}.md`;
    fs.writeFileSync(path.join(workspace, rel), `note ${i}\n`);
    files.push(rel);
  }
  const warning = await warnMissingInstructionPaths(files.join(' '), workspace, { snapshotRoot: snapshot, repoRoot: workspace });
  assert.ok(warning);
  assert.equal(MAX_WARNED_INSTRUCTION_PATHS, 3);
  assert.match(warning, /\.task\/note-1\.md, \.task\/note-2\.md, \.task\/note-3\.md \(and 2 more\)/);
  assert.doesNotMatch(warning, /note-4\.md|note-5\.md/);
  assert.equal(formatMissingInstructionPathsWarning([]), undefined);

  // 5. Never reads file contents.
  const originalReadFileSync = fs.readFileSync;
  const originalReadFile = fs.promises.readFile;
  let readCalls = 0;
  fs.readFileSync = (...args) => {
    readCalls++;
    return originalReadFileSync.apply(fs, args);
  };
  fs.promises.readFile = (...args) => {
    readCalls++;
    return originalReadFile.apply(fs.promises, args);
  };
  try {
    assert.ok(await warnMissingInstructionPaths('.task/note-1.md', workspace, { snapshotRoot: snapshot, repoRoot: workspace }));
    assert.equal(readCalls, 0, 'detection must inspect metadata only and never read file contents');
  } finally {
    fs.readFileSync = originalReadFileSync;
    fs.promises.readFile = originalReadFile;
  }

  // 6. Filesystem errors (missing workspace or snapshot) return no warning and never throw.
  assert.equal(await warnMissingInstructionPaths('.task/note-1.md', path.join(root, 'no-such-ws'), { snapshotRoot: snapshot }), undefined);
  assert.equal(
    await warnMissingInstructionPaths('.task/note-1.md', workspace, { snapshotRoot: path.join(root, 'no-such-snap') }),
    undefined,
  );
});
