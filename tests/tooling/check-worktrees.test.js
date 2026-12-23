'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const SCRIPT = path.join(REPO_ROOT, 'tooling', 'agents', 'check-worktrees.mjs');

const parent = path.resolve('/work/repos');
const mainRoot = path.join(parent, 'coagent8');

function tree(where, branch, extra = {}) {
  return {
    path: where,
    branch,
    head: 'a1',
    prunable: false,
    dirty: 0,
    ignoredWork: 0,
    envFiles: 0,
    unpushed: 0,
    ...extra,
  };
}

function makeState(overrides = {}) {
  return {
    mainRoot,
    worktrees: [],
    upstreamTrack: {},
    mergedHeads: new Map(),
    siblings: [
      { name: 'coagent8', packageName: 'coagent8' },
      { name: 'agent-standards', packageName: 'agent-standards' },
    ],
    worktreeFolderEntries: [],
    ...overrides,
  };
}

test('check-worktrees-decisions classifies leftovers and protects work from deletion', async () => {
  const { audit, WORKTREE_FOLDER } = await import('../../tooling/agents/check-worktrees-decisions.mjs');
  const inFolder = name => path.join(parent, WORKTREE_FOLDER, name);
  const findings = overrides => audit(makeState(overrides));
  const problems = overrides => findings(overrides).map(f => f.problem);
  const fix = overrides => findings(overrides)[0].fix;
  const gone = (extra = {}) => ({
    worktrees: [tree(inFolder('fix-1-a'), 'fix/1-a', extra)],
    upstreamTrack: { 'fix/1-a': '[gone]' },
    worktreeFolderEntries: ['fix-1-a'],
  });

  assert.deepEqual(problems({}), []);
  assert.deepEqual(
    problems({
      worktrees: [tree(inFolder('fix-1-a'), 'fix/1-a', { unpushed: 1 })],
      upstreamTrack: { 'fix/1-a': '' },
      worktreeFolderEntries: ['fix-1-a'],
    }),
    [],
  );
  assert.deepEqual(problems({ worktrees: [tree(path.join(parent, 'other-wt'), 'fix/1-a')] }), [`worktree outside ../${WORKTREE_FOLDER}/`]);
  assert.deepEqual(problems({ worktrees: [tree(inFolder('det'), null)], worktreeFolderEntries: ['det'] }), ['detached HEAD']);
  assert.deepEqual(problems(gone()), ['branch fix/1-a was deleted on GitHub']);
  assert.deepEqual(problems({ worktrees: [tree(inFolder('x'), 'fix/1-a', { prunable: true })] }), ['worktree folder is missing']);
  assert.deepEqual(problems({ worktreeFolderEntries: ['unknown-dir'] }), ['folder git does not know (a failed removal or a copy)']);
  assert.deepEqual(
    problems({
      siblings: [
        { name: 'coagent8-copy', packageName: 'coagent8' },
        { name: 'unlinked', worktreeLink: true },
        { name: 'other-project', packageName: 'other-project' },
        { name: 'unreadable', packageName: null },
      ],
    }),
    ['copy of the repository that is not a worktree', 'copy of the repository that is not a worktree'],
  );

  const merged = new Map([['fix/1-a', new Set(['a1'])]]);
  const removal = /^once no session still uses it: git worktree (remove|prune)/;
  const mergedRemoval = /^once the squash commit's CI run on develop is green and no session still uses it: git worktree remove/;
  const owner = /^ask the owner/;

  assert.match(fix(gone()), removal);
  assert.doesNotMatch(fix(gone()), /--force/);
  assert.match(fix(gone()), /git branch -D 'fix\/1-a'( \})?$/);
  assert.match(fix({ ...gone({ unpushed: 1 }), mergedHeads: merged }), mergedRemoval);
  assert.doesNotMatch(fix({ ...gone({ unpushed: 1 }), mergedHeads: merged }), /--force/);
  assert.match(
    fix({
      worktrees: [tree(inFolder('fix-1-a'), 'fix/1-a-local', { unpushed: 1 })],
      upstreamTrack: { 'fix/1-a-local': '[gone]' },
      worktreeFolderEntries: ['fix-1-a'],
      mergedHeads: merged,
    }),
    mergedRemoval,
  );
  assert.match(fix({ ...gone({ unpushed: 1, head: 'b2' }), mergedHeads: merged }), owner);
  assert.match(fix(gone({ unpushed: 1 })), owner);
  assert.match(fix({ ...gone({ unpushed: null }), mergedHeads: null }), owner);
  assert.match(fix(gone({ dirty: 2 })), owner);
  assert.match(fix(gone({ dirty: null })), owner);
  assert.match(fix(gone({ ignoredWork: 1 })), owner);
  assert.match(fix(gone({ ignoredWork: null })), owner);
  assert.match(fix(gone({ envFiles: 1 })), owner);
  assert.match(fix({ worktrees: [tree(path.join(parent, 'outside-wt'), null, { envFiles: 1 })] }), owner);
  assert.match(fix({ worktreeFolderEntries: ['unknown-dir'] }), owner);
  assert.match(fix({ worktrees: [tree(inFolder('x'), null, { prunable: true })] }), /^once no session still uses it: git worktree prune$/);
  assert.match(
    fix({
      worktrees: [tree(inFolder('x'), null, { prunable: true }), tree(inFolder('y'), null, { prunable: true, unpushed: 1 })],
    }),
    /^ask the owner: git worktree prune would drop all 2 missing worktrees/,
  );
});

test('check-worktrees-decisions handles shell quoting, regenerable paths, .task/ notes and SessionStart output', async () => {
  const { andThen, countIgnored, hookOutput, isEnvFile, isRegenerable, quote, SYSTEM_MESSAGE_LIMIT, TASK_NOTES, WORKTREE_FOLDER } =
    await import('../../tooling/agents/check-worktrees-decisions.mjs');

  assert.equal(quote("a'b $x", 'win32'), "'a''b $x'");
  assert.equal(quote("a'b $x", 'linux'), "'a'\\''b $x'");
  assert.equal(andThen('a', 'b', 'win32'), 'a; if ($?) { b }');
  assert.equal(andThen('a', 'b', 'linux'), 'a && b');

  for (const [rel, expected] of [
    ['node_modules/', true],
    ['tooling/documentation/node_modules/', true],
    ['tooling/vscode/node_modules/', true],
    ['extensions/vscode/dist/', true],
    ['native/coagent8-job/target/', true],
    ['.artifacts/', true],
    ['dist/', true],
    ['coverage/', true],
    ['tsconfig.tsbuildinfo', true],
    ['notes/', false],
    ['docs/.local/', false],
    ['.env', false],
  ]) {
    assert.equal(isRegenerable(rel), expected, rel);
  }

  for (const [rel, expected] of [
    ['.env', true],
    ['.env.local', true],
    ['src/.env', false],
    ['notes.env.md', false],
  ]) {
    assert.equal(isEnvFile(rel), expected, rel);
  }

  assert.deepEqual(countIgnored(['node_modules/', 'dist/', TASK_NOTES], true), { ignoredWork: 0, envFiles: 0 });
  assert.deepEqual(countIgnored(['node_modules/', TASK_NOTES], false), { ignoredWork: 1, envFiles: 0 });
  assert.deepEqual(countIgnored(['notes/', '.env']), { ignoredWork: 1, envFiles: 1 });
  assert.deepEqual(countIgnored(null), { ignoredWork: null, envFiles: null });

  assert.equal(hookOutput('session-start', { findings: [] }), '');
  const noteOnly = JSON.parse(
    hookOutput('session-start', { findings: [], note: '2 sibling folder(s) beside the repository were not checked (time limit reached).' }),
  );
  assert.equal(
    noteOnly.hookSpecificOutput.additionalContext,
    '2 sibling folder(s) beside the repository were not checked (time limit reached).',
  );
  const errOut = JSON.parse(hookOutput('session-start', { error: 'gh failed' }));
  assert.equal(errOut.hookSpecificOutput.hookEventName, 'SessionStart');
  assert.equal(errOut.hookSpecificOutput.additionalContext.includes('\n'), false);
  assert.match(errOut.hookSpecificOutput.additionalContext, /Worktree check skipped/);

  const many = {
    findings: Array.from({ length: 80 }, (_, i) => ({
      path: path.join(parent, WORKTREE_FOLDER, `fix-${i}-long-branch-name`),
      problem: 'branch fix/x was merged',
      fix: "once the squash commit's CI run on develop is green and no session still uses it: git worktree remove x",
    })),
  };
  const cut = JSON.parse(hookOutput('session-start', many)).hookSpecificOutput.additionalContext;
  assert.ok(cut.length <= SYSTEM_MESSAGE_LIMIT);
  assert.match(cut, /cut to fit; the full list: node tooling\/agents\/check-worktrees\.mjs\n/);
  assert.match(cut, /Rule 14 "Worktrees and local files"/);

  assert.throws(() => hookOutput('stop', { findings: [] }), /unknown hook: stop/);
});

test('holdsOnlyNotes accepts plain .task/ folders and rejects nested .git, links and >2000 entries', async () => {
  const { holdsOnlyNotes } = await import('../../tooling/agents/check-worktrees.mjs');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent8-notes-'));
  try {
    const notes = path.join(root, 'plain', '.task');
    fs.mkdirSync(path.join(notes, 'reviews'), { recursive: true });
    fs.writeFileSync(path.join(notes, 'handoff.md'), 'next\n');
    fs.writeFileSync(path.join(notes, 'reviews', 'review.md'), 'READY\n');
    assert.equal(holdsOnlyNotes(notes), true);
    assert.equal(holdsOnlyNotes(path.join(root, 'missing')), false);

    const filePath = path.join(root, 'file');
    fs.writeFileSync(filePath, '');
    assert.equal(holdsOnlyNotes(filePath), false);

    const repo = path.join(root, 'repo', '.task');
    fs.mkdirSync(path.join(repo, 'clone', '.git'), { recursive: true });
    assert.equal(holdsOnlyNotes(repo), false);

    const upper = path.join(root, 'upper', '.task');
    fs.mkdirSync(path.join(upper, 'clone', '.GIT'), { recursive: true });
    assert.equal(holdsOnlyNotes(upper), false);

    const full = path.join(root, 'full', '.task');
    fs.mkdirSync(full, { recursive: true });
    for (let i = 0; i < 2000; i += 1) fs.writeFileSync(path.join(full, `${i}`), '');
    assert.equal(holdsOnlyNotes(full), true);
    fs.writeFileSync(path.join(full, 'over'), '');
    assert.equal(holdsOnlyNotes(full), false);

    const linked = path.join(root, 'linked', '.task');
    fs.mkdirSync(linked, { recursive: true });
    fs.symlinkSync(path.join(root, 'plain'), path.join(linked, 'out'), 'junction');
    assert.equal(holdsOnlyNotes(linked), false);

    fs.symlinkSync(notes, path.join(root, 'link-task'), 'junction');
    assert.equal(holdsOnlyNotes(path.join(root, 'link-task')), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('check-worktrees CLI exits 0 with one short line on session-start without gh and rejects --hook stop', () => {
  // Run inside an empty disposable directory so the test never queries origin over the network.
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent8-wt-cli-'));
  try {
    const hook = spawnSync(process.execPath, [SCRIPT, '--hook', 'session-start'], {
      cwd: scratch,
      encoding: 'utf8',
      timeout: 20000,
      windowsHide: true,
    });
    assert.equal(hook.status, 0, hook.stderr);
    assert.equal(hook.stdout.trim().split(/\r?\n/).length, 1);
    const parsed = JSON.parse(hook.stdout);
    assert.equal(parsed.hookSpecificOutput.hookEventName, 'SessionStart');
    assert.match(parsed.hookSpecificOutput.additionalContext, /Worktree check skipped/);

    const stop = spawnSync(process.execPath, [SCRIPT, '--hook', 'stop'], {
      cwd: scratch,
      encoding: 'utf8',
      timeout: 15000,
      windowsHide: true,
    });
    assert.equal(stop.status, 2);
    assert.match(stop.stderr, /unknown hook: stop/);
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
});

test('check-worktrees --offline ignores loose files, unrelated folders and broken links beside a clone', async () => {
  const { clonesRepository } = await import('../../tooling/agents/check-worktrees.mjs');
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent8-wt-siblings-'));
  try {
    const main = path.join(scratch, 'coagent8');
    fs.mkdirSync(main, { recursive: true });
    fs.writeFileSync(path.join(main, 'package.json'), JSON.stringify({ name: 'coagent8' }));
    execFileSync('git', ['init', '-q', '-b', 'develop', main], { stdio: 'ignore', timeout: 10000, windowsHide: true });
    execFileSync(
      'git',
      ['-C', main, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', 'add', 'package.json'],
      { stdio: 'ignore', timeout: 10000, windowsHide: true },
    );
    execFileSync(
      'git',
      [
        '-C',
        main,
        '-c',
        'user.name=Test',
        '-c',
        'user.email=test@example.invalid',
        '-c',
        'commit.gpgsign=false',
        'commit',
        '-q',
        '-m',
        'init',
      ],
      { stdio: 'ignore', timeout: 10000, windowsHide: true },
    );
    const rootCommit = execFileSync('git', ['-C', main, 'rev-list', '--max-parents=0', 'HEAD'], {
      encoding: 'utf8',
      timeout: 10000,
      windowsHide: true,
    }).trim();

    // Unrelated entries beside the clone must not be reported.
    fs.writeFileSync(path.join(scratch, 'notes.txt'), 'mine\n');
    const otherApp = path.join(scratch, 'other-app');
    fs.mkdirSync(otherApp, { recursive: true });
    fs.writeFileSync(path.join(otherApp, 'package.json'), '{not-json');
    execFileSync('git', ['init', '-q', '-b', 'main', otherApp], { stdio: 'ignore', timeout: 10000, windowsHide: true });
    execFileSync(
      'git',
      [
        '-C',
        otherApp,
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
        'unrelated',
      ],
      { stdio: 'ignore', timeout: 10000, windowsHide: true },
    );
    fs.symlinkSync(path.join(scratch, 'missing-target'), path.join(scratch, 'broken-link'), 'junction');

    // A clone detected via root-commit object check (even without matching package.json name).
    const clone = path.join(scratch, 'coagent8-clone');
    execFileSync('git', ['clone', '-q', main, clone], { stdio: 'ignore', timeout: 10000, windowsHide: true });
    fs.writeFileSync(path.join(clone, 'package.json'), JSON.stringify({ name: 'renamed' }));

    assert.equal(clonesRepository(clone, [rootCommit]), true);
    assert.equal(clonesRepository(otherApp, [rootCommit]), false);
    assert.equal(clonesRepository(path.join(scratch, 'missing'), [rootCommit]), false);

    // Only the clone is reported.
    const res = spawnSync(process.execPath, [SCRIPT, '--offline'], {
      cwd: main,
      encoding: 'utf8',
      timeout: 15000,
      windowsHide: true,
    });
    assert.equal(res.status, 1, res.stderr);
    assert.match(res.stdout, /coagent8-clone: copy of the repository that is not a worktree/);
    assert.doesNotMatch(res.stdout, /notes\.txt|other-app|broken-link/);
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
});
