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
/** Number and times of a run; runs with successive numbers do not overlap. */
const at = number => ({ number, startedAt: `2026-12-23T0${number}:00:00Z`, updatedAt: `2026-12-23T0${number}:30:00Z` });
const prRun = {
  id: 70,
  ...at(5),
  attempt: 1,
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
  const repeated = answers({ runs: () => [{ ...prRun, id: 69, ...at(4), conclusion: 'failure' }, prRun] });
  assert.equal(decideMatrix(push, repeated).skip, true, 'the newest run of the head decides');
  const contained = { ...pullRequest, number: 8, head: sha('9') };
  const stacked = answers({ pullRequests: id => (id === PUSHED ? [pullRequest] : [contained, pullRequest]) });
  assert.equal(decideMatrix(push, stacked).skip, true, 'a pull request that only contains the head has another head');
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
    [
      'a second pull request with the same head into another branch',
      {
        pullRequests: id => (id === PUSHED ? [pullRequest] : [pullRequest, { ...pullRequest, number: 8, merged_at: null, base: '1.0.x' }]),
      },
      /#7 is not the only one/,
    ],
    ['a head that GitHub lists under no pull request', { pullRequests: id => (id === PUSHED ? [pullRequest] : []) }, /#7 is not the only/],
    ['no run', { runs: () => [] }, /has no CI run/],
    ['only a manual run on the head', { runs: () => [{ ...prRun, event: 'workflow_dispatch' }] }, /has no CI run/],
    ['an unfinished run', { runs: () => [{ ...prRun, status: 'in_progress', conclusion: null }] }, /unfinished/],
    ['a red run', { runs: () => [{ ...prRun, conclusion: 'failure' }] }, /not green/],
    ['a cancelled run', { runs: () => [{ ...prRun, conclusion: 'cancelled' }] }, /not green/],
    ['a red run after a green one', { runs: () => [prRun, { ...prRun, ...at(6), conclusion: 'failure' }] }, /not green/],
    ...['pullRequests', 'commit', 'behindBy', 'runs'].map(call => [`an API error in ${call}`, { [call]: fail }, /failed: HTTP 502/]),
  ];
  for (const [label, overrides, reason] of cases) {
    const decision = decideMatrix(push, answers(overrides));
    assert.equal(decision.skip, false, label);
    assert.equal(decision.red, false, label);
    assert.match(decision.reason, reason, label);
  }
});

test('another run of the pull request head that is red or unfinished keeps the matrix running', async t => {
  const { decideMatrix } = await load();
  const manual = { ...prRun, id: 71, ...at(6), event: 'workflow_dispatch' };
  const cases = [
    ['a later red manual run', { ...manual, conclusion: 'failure' }, /not green: .*\/runs\/71$/],
    ['a later unfinished manual run', { ...manual, status: 'in_progress', conclusion: null }, /unfinished: .*\/runs\/71$/],
    ['a later green manual run', manual],
    ['a later cancelled manual run', { ...manual, conclusion: 'cancelled' }],
    ['an earlier red manual run', { ...manual, ...at(4), conclusion: 'failure' }],
    [
      'an earlier manual run that ended red after the pull request run started',
      { ...manual, ...at(4), updatedAt: prRun.updatedAt, conclusion: 'failure' },
      /not green: .*\/runs\/71$/,
    ],
    [
      'an earlier manual run that a re-run turned red',
      { ...manual, ...at(6), number: 4, attempt: 2, conclusion: 'failure' },
      /not green: .*\/runs\/71$/,
    ],
    ['an earlier unfinished manual run', { ...manual, ...at(4), status: 'in_progress', conclusion: null }, /unfinished: .*\/runs\/71$/],
  ];
  for (const [label, other, blocked] of cases) {
    await t.test(label, () => {
      // The order of the answer does not matter.
      for (const runs of [
        [prRun, other],
        [other, prRun],
      ]) {
        const decision = decideMatrix(push, answers({ runs: () => runs }));
        assert.equal(decision.skip, !blocked, decision.reason);
        assert.match(decision.reason, blocked ?? /tested green by .*\/runs\/70$/);
      }
    });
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

test('the daily run skips the tests only after a finished full run, and is red when that run was not green', async () => {
  const { decideMatrix, TEST_JOB_PREFIX } = await load();
  const run = { ...prRun, id: 80, event: 'push', head_sha: PUSHED, head_branch: 'develop' };
  const tests =
    (...conclusions) =>
    () => [
      { name: 'Decide whether the tests run', conclusion: 'success' },
      ...conclusions.map((conclusion, i) => ({ name: `${TEST_JOB_PREFIX}os-${i}`, conclusion })),
    ];
  const cases = [
    ['a green full run', { runs: () => [run], jobs: tests('success', 'success') }, 'skip'],
    ['a red full run', { runs: () => [{ ...run, conclusion: 'failure' }], jobs: tests('success', 'failure') }, 'red'],
    ['a full run that timed out', { runs: () => [{ ...run, conclusion: 'timed_out' }], jobs: tests('timed_out') }, 'red'],
    ['a manual full run', { runs: () => [{ ...run, event: 'workflow_dispatch' }], jobs: tests('success') }, 'skip'],
    ['a run that skipped the matrix', { runs: () => [run], jobs: tests('skipped') }, 'matrix'],
    ['a run without test jobs', { runs: () => [run], jobs: tests() }, 'matrix'],
    ['no run', { runs: () => [] }, 'matrix'],
    ['an unfinished run', { runs: () => [{ ...run, status: 'in_progress', conclusion: null }] }, 'matrix'],
    ['a cancelled run', { runs: () => [{ ...run, conclusion: 'cancelled' }] }, 'matrix'],
    ['a pull request run', { runs: () => [{ ...run, event: 'pull_request' }] }, 'matrix'],
    ['a run of another branch', { runs: () => [{ ...run, head_branch: '1.0.x' }] }, 'matrix'],
    ['an API error in runs', { runs: fail }, 'matrix'],
    ['an API error in jobs', { runs: () => [run] }, 'matrix'],
  ];
  const outcome = ({ skip, red }) => (red ? (skip ? 'red' : 'red without skip') : skip ? 'skip' : 'matrix');
  for (const [label, overrides, expected] of cases) {
    const decision = decideMatrix(daily, answers(overrides));
    assert.equal(outcome(decision), expected, `${label}: ${decision.reason}`);
  }

  // Each history is given in both orders: the order of the answer does not matter.
  const green = { ...run, id: 81, ...at(6) };
  const red = { ...run, id: 82, ...at(7), conclusion: 'failure' };
  const histories = [
    ['red after green', [green, red], { 81: ['success'], 82: ['failure'] }, 'red', 82],
    ['green after red', [{ ...red, ...at(5) }, green], { 81: ['success'], 82: ['failure'] }, 'skip', 81],
    [
      'a red daily run that skipped the tests of a red one',
      [red, { ...red, id: 83, ...at(8) }],
      { 82: ['failure'], 83: ['skipped'] },
      'red',
      82,
    ],
    [
      'an older green run that ends after a newer red one',
      [{ ...green, updatedAt: '2026-12-23T07:45:00Z' }, red],
      { 81: ['success'], 82: ['failure'] },
      'red',
      82,
    ],
    [
      'an older run that ends red after a newer green one started',
      [{ ...red, ...at(5), updatedAt: '2026-12-23T06:10:00Z' }, green],
      { 81: ['success'], 82: ['failure'] },
      'red',
      82,
    ],
    ['a green re-run of a red run', [{ ...green, attempt: 2 }], { 81: ['success'] }, 'skip', 81],
    ['a cancelled re-run', [green, { ...red, attempt: 2, conclusion: 'cancelled' }], { 81: ['success'], 82: ['cancelled'] }, 'red', 82],
    ['a failed run with a cancelled job after green', [green, red], { 81: ['success'], 82: ['failure', 'cancelled'] }, 'red', 82],
  ];
  for (const [label, runs, conclusions, expected, id] of histories) {
    for (const order of [runs, [...runs].reverse()]) {
      const decision = decideMatrix(daily, answers({ runs: () => order, jobs: runId => tests(...conclusions[runId])() }));
      assert.equal(outcome(decision), expected, label);
      assert.ok(decision.reason.endsWith(`/actions/runs/${id}`), `${label}: ${decision.reason}`);
    }
  }
});

/**
 * Runs the script as GitHub Actions does, with a PATH that has no `gh`. With `answers`,
 * a preload starts a Node process in place of `gh` that answers each API path from them.
 */
function runScript(event, answers) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent8-ci-matrix-'));
  try {
    const output = path.join(dir, 'output');
    const summary = path.join(dir, 'summary');
    const preload = [];
    if (answers) {
      const fakeGh = path.join(dir, 'gh.cjs');
      fs.writeFileSync(
        fakeGh,
        `const answer = ${JSON.stringify(answers)}[process.argv[3].split('?')[0].replace(/^repos\\/[^/]+\\/[^/]+\\//, '')];
if (process.argv[2] !== 'api' || !answer) throw new Error('unexpected call: ' + process.argv.slice(2));
process.stdout.write(JSON.stringify(answer));`,
      );
      const file = path.join(dir, 'preload.cjs');
      fs.writeFileSync(
        file,
        `const childProcess = require('node:child_process');
const original = childProcess.execFileSync;
childProcess.execFileSync = (command, args, options) =>
  command === 'gh' ? original(process.execPath, [${JSON.stringify(fakeGh)}, ...args], options) : original(command, args, options);
require('node:module').syncBuiltinESMExports();`,
      );
      preload.push('--require', file);
    }
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => key.toLowerCase() !== 'path'));
    const result = spawnSync(process.execPath, [...preload, SCRIPT], {
      env: {
        ...env,
        PATH: dir,
        GITHUB_EVENT_NAME: event,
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
    return { ...result, output: fs.readFileSync(output, 'utf8'), summary: fs.readFileSync(summary, 'utf8') };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('the script writes skip=false and exits 0 when gh cannot start', () => {
  for (const event of ['push', 'schedule']) {
    const result = runScript(event);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.output, 'skip=false\n');
    assert.match(result.summary, /^Full test matrix: the comparison failed/);
  }
});

test('the script of a daily run exits 1 after a red full run, with its decision written, and 0 after a green one', () => {
  const answersFor = conclusion => ({
    'actions/workflows/ci.yml/runs': [{ ...prRun, id: 80, event: 'push', head_sha: PUSHED, head_branch: 'develop', conclusion }],
    'actions/runs/80/jobs': [{ name: 'Test on ubuntu-latest (Node 24.x)', conclusion }],
  });
  const red = runScript('schedule', answersFor('failure'));
  assert.equal(red.status, 1, red.stderr);
  assert.equal(red.output, 'skip=true\n');
  assert.match(red.summary, /^Red, tests not repeated: .* failure: .*\/actions\/runs\/80\n$/);
  assert.equal(red.stdout, red.summary);

  const green = runScript('schedule', answersFor('success'));
  assert.equal(green.status, 0, green.stderr);
  assert.equal(green.output, 'skip=true\n');
  assert.match(green.summary, /^Tests skipped: .*\/actions\/runs\/80\n$/);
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
