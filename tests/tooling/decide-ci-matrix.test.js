'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const SCRIPT = path.join(REPO_ROOT, 'tooling', 'scripts', 'decide-ci-matrix.mjs');
const load = () => import('../../tooling/scripts/decide-ci-matrix.mjs');

const sha = id => id.padEnd(40, '0');
const PUSHED = sha('a');
const HEAD = sha('b');
const PARENT = sha('c');
const TREE = sha('d');

const pullRequest = { number: 7, merged_at: '2026-12-23T00:00:00Z', merge_commit_sha: PUSHED, base: 'develop', head: HEAD };
const prRun = {
  id: 70,
  run_number: 5,
  event: 'pull_request',
  head_sha: HEAD,
  head_branch: 'fix/x',
  status: 'completed',
  conclusion: 'success',
};
const push = { event: 'push', sha: PUSHED, branch: 'develop', attempt: '1' };
const daily = { ...push, event: 'schedule' };
const fail = () => {
  throw new Error('HTTP 502');
};

/** Fixed API answers for a merged pull request with a green run on an identical tree. */
const answers = overrides => ({
  pullRequests: () => [pullRequest],
  commit: id => ({ tree: TREE, parents: [id === PUSHED ? PARENT : sha('e')] }),
  behindBy: () => 0,
  runs: () => [prRun],
  jobs: fail,
  ...overrides,
});

test('a push whose content its pull request tested green skips the matrix and names that run', async () => {
  const { decideMatrix } = await load();
  const asked = [];
  const decision = decideMatrix(push, answers({ behindBy: (...args) => (asked.push(args), 0) }));
  assert.equal(decision.skip, true, decision.reason);
  assert.match(decision.reason, /#7\b.*\/actions\/runs\/70$/);
  assert.deepEqual(asked, [[PARENT, HEAD]], 'compares the target before the merge with the head');

  const line = { ...push, branch: '1.0.x' };
  assert.equal(decideMatrix(line, answers({ pullRequests: () => [{ ...pullRequest, base: '1.0.x' }] })).skip, true, 'release line');
  const repeated = answers({ runs: () => [{ ...prRun, id: 69, run_number: 4, conclusion: 'failure' }, prRun] });
  assert.equal(decideMatrix(push, repeated).skip, true, 'the newest run of the head decides');
});

test('every other push runs the matrix', async () => {
  const { decideMatrix } = await load();
  const cases = [
    ['another tree', { commit: id => ({ tree: id === PUSHED ? TREE : sha('f'), parents: [PARENT] }) }, /content differs/],
    ['no readable tree', { commit: () => ({ tree: null, parents: [PARENT] }) }, /content differs/],
    ['head behind its target', { behindBy: () => 1 }, /not up to date/],
    ['no pull request', { pullRequests: () => [] }, /^0 merged/],
    ['an open pull request', { pullRequests: () => [{ ...pullRequest, merged_at: null }] }, /^0 merged/],
    ['a pull request merged as another commit', { pullRequests: () => [{ ...pullRequest, merge_commit_sha: sha('9') }] }, /^0 merged/],
    ['a pull request into another branch', { pullRequests: () => [{ ...pullRequest, base: '1.0.x' }] }, /^0 merged/],
    ['no run', { runs: () => [] }, /has no CI run/],
    ['only a manual run on the head', { runs: () => [{ ...prRun, event: 'workflow_dispatch' }] }, /has no CI run/],
    ['an unfinished run', { runs: () => [{ ...prRun, status: 'in_progress', conclusion: null }] }, /unfinished/],
    ['a red run', { runs: () => [{ ...prRun, conclusion: 'failure' }] }, /not green/],
    ['a cancelled run', { runs: () => [{ ...prRun, conclusion: 'cancelled' }] }, /not green/],
    ['a red run after a green one', { runs: () => [prRun, { ...prRun, run_number: 6, conclusion: 'failure' }] }, /not green/],
    ...['pullRequests', 'commit', 'behindBy', 'runs'].map(call => [`an API error in ${call}`, { [call]: fail }, /failed: HTTP 502/]),
  ];
  for (const [label, overrides, reason] of cases) {
    const decision = decideMatrix(push, answers(overrides));
    assert.equal(decision.skip, false, label);
    assert.match(decision.reason, reason, label);
  }
});

test('other events, later attempts and an incomplete context run the matrix without asking GitHub', async () => {
  const { decideMatrix } = await load();
  const silent = { pullRequests: fail, commit: fail, behindBy: fail, runs: fail, jobs: fail };
  const contexts = [
    { ...push, event: 'pull_request' },
    { ...push, event: 'workflow_dispatch' },
    { ...push, event: undefined },
    { ...push, attempt: '2' },
    { ...daily, attempt: '2' },
    { ...push, attempt: undefined },
    { ...push, sha: 'develop' },
    { ...push, branch: undefined },
  ];
  for (const context of contexts) {
    const decision = decideMatrix(context, silent);
    assert.equal(decision.skip, false, JSON.stringify(context));
    assert.doesNotMatch(decision.reason, /HTTP 502/, JSON.stringify(context));
  }
});

test('the daily run is skipped only when the head already had a finished full run', async () => {
  const { decideMatrix, TEST_JOB_PREFIX } = await load();
  const run = { ...prRun, id: 80, event: 'push', head_sha: PUSHED, head_branch: 'develop' };
  const tests =
    (...conclusions) =>
    () => [
      { name: 'Decide whether the tests run', conclusion: 'success' },
      ...conclusions.map((conclusion, i) => ({ name: `${TEST_JOB_PREFIX}os-${i}`, conclusion })),
    ];
  const cases = [
    ['a green full run', { runs: () => [run], jobs: tests('success', 'success') }, true],
    ['a red full run', { runs: () => [{ ...run, conclusion: 'failure' }], jobs: tests('success', 'failure') }, true],
    ['a manual full run', { runs: () => [{ ...run, event: 'workflow_dispatch' }], jobs: tests('success') }, true],
    ['a run that skipped the matrix', { runs: () => [run], jobs: tests('skipped') }, false],
    ['a run without test jobs', { runs: () => [run], jobs: tests() }, false],
    ['no run', { runs: () => [] }, false],
    ['an unfinished run', { runs: () => [{ ...run, status: 'in_progress', conclusion: null }] }, false],
    ['a cancelled run', { runs: () => [{ ...run, conclusion: 'cancelled' }] }, false],
    ['a pull request run', { runs: () => [{ ...run, event: 'pull_request' }] }, false],
    ['a run of another branch', { runs: () => [{ ...run, head_branch: '1.0.x' }] }, false],
    ['an API error in runs', { runs: fail }, false],
    ['an API error in jobs', { runs: () => [run] }, false],
  ];
  for (const [label, overrides, expected] of cases) {
    const decision = decideMatrix(daily, answers(overrides));
    assert.equal(decision.skip, expected, `${label}: ${decision.reason}`);
  }

  const skippedThenFull = {
    runs: () => [run, { ...run, id: 81, conclusion: 'failure' }],
    jobs: id => tests(id === 80 ? 'skipped' : 'failure')(),
  };
  assert.match(decideMatrix(daily, answers(skippedThenFull)).reason, /ended in failure: .*\/runs\/81$/, 'looks past a skipped run');
});

test('the script writes skip=false and exits 0 when gh cannot start', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent8-ci-matrix-'));
  try {
    const output = path.join(dir, 'output');
    const summary = path.join(dir, 'summary');
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => key.toLowerCase() !== 'path'));
    const result = spawnSync(process.execPath, [SCRIPT], {
      env: {
        ...env,
        PATH: dir,
        GITHUB_EVENT_NAME: 'push',
        GITHUB_SHA: PUSHED,
        GITHUB_REF_NAME: 'develop',
        GITHUB_RUN_ATTEMPT: '1',
        GITHUB_OUTPUT: output,
        GITHUB_STEP_SUMMARY: summary,
      },
      encoding: 'utf8',
      timeout: 15000,
      windowsHide: true,
    });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(fs.readFileSync(output, 'utf8'), 'skip=false\n');
    assert.match(fs.readFileSync(summary, 'utf8'), /^Full test matrix: the comparison failed/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('ci.yml keeps the required check names and runs the tests unless the script answered skip', async () => {
  const { TEST_JOB_PREFIX } = await load();
  const workflow = fs.readFileSync(path.join(REPO_ROOT, '.github', 'workflows', 'ci.yml'), 'utf8').replaceAll('\r\n', '\n');
  const [decide, tests] = workflow.split('\njobs:\n')[1].split('\n  test:\n');

  assert.ok(tests.startsWith(`    name: ${TEST_JOB_PREFIX}\${{ matrix.os }} (Node \${{ matrix.node-version }})\n`));
  assert.match(tests, /^ {8}os: \[ubuntu-latest, macos-latest, windows-latest\]\n {8}node-version: \[24\.x, 26\.x\]$/m);
  assert.match(tests, /^ {4}needs: decide$/m);
  assert.ok(
    tests.includes("\n    if: ${{ !cancelled() && (github.event_name == 'pull_request' || needs.decide.outputs.skip != 'true') }}\n"),
    'a failed or skipped first job leaves the tests running',
  );
  assert.match(decide, /^ {4}if: github\.event_name == 'push' \|\| github\.event_name == 'schedule'$/m);
  assert.match(decide, /^ {4}permissions:\n {6}actions: read\n {6}contents: read\n {6}pull-requests: read\n {4}\w/m);
  const commands = [...decide.matchAll(/^ {8}run: (.*)$/gm)].map(match => match[1]);
  assert.deepEqual(commands, ['node tooling/scripts/decide-ci-matrix.mjs'], 'no expression reaches a shell');
});
