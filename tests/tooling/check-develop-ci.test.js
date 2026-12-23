'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const SCRIPT = path.join(REPO_ROOT, 'tooling', 'agents', 'check-develop-ci.mjs');

const sha = id => id.padEnd(40, '0');
const run = (status, conclusion, id) => ({
  status,
  conclusion,
  headSha: sha(id),
  url: `https://example.invalid/${id}`,
});

/** Gives runs listed newest first a number and times, one after the other, where a case sets none. */
const inTurn = runs =>
  runs.map((entry, index) => {
    const number = runs.length - index;
    return { number, attempt: 1, startedAt: `2026-12-23T0${number}:00:00Z`, updatedAt: `2026-12-23T0${number}:30:00Z`, ...entry };
  });

test('check-develop-ci decides state from runs one after the other', async () => {
  const { decide: decideRuns } = await import('../../tooling/agents/check-develop-ci.mjs');
  const decide = (runs, head) => decideRuns(inTurn(runs), head);
  const cases = [
    ['in-progress run does not decide', [run('in_progress', '', 'b'), run('completed', 'failure', 'a')], 'red'],
    ['cancelled run does not decide', [run('completed', 'cancelled', 'b'), run('completed', 'success', 'a')], 'green'],
    ['green after red is green', [run('completed', 'success', 'b'), run('completed', 'failure', 'a')], 'green'],
    ['timed_out run is red', [run('completed', 'timed_out', 'a')], 'red'],
    ['only pending or cancelled runs are unknown', [run('queued', '', 'b'), run('completed', 'cancelled', 'a')], 'unknown'],
    ['empty run list is unknown', [], 'unknown'],
  ];
  for (const [label, runs, expected] of cases) {
    assert.equal(decide(runs, runs[0]?.headSha ?? sha('z')).state, expected, label);
  }

  assert.match(
    decide([run('in_progress', '', 'b'), run('completed', 'success', 'a')], sha('b')).detail,
    /newest merge b000000 is in_progress/,
  );
  assert.match(decide([run('completed', 'success', 'a')], sha('c')).detail, /newest merge c000000 has no CI run yet/);
  assert.doesNotMatch(decide([run('completed', 'success', 'a')], sha('a')).detail, /newest merge/);
});

test('check-develop-ci counts daily and manual runs, and a later green one clears a red one', async () => {
  const { decide: decideRuns } = await import('../../tooling/agents/check-develop-ci.mjs');
  const decide = (runs, head) => decideRuns(inTurn(runs), head);
  const on = (event, conclusion, id) => ({ ...run('completed', conclusion, id), event });
  const cases = [
    ['a red daily run after a green push', [on('schedule', 'failure', 'a'), on('push', 'success', 'a')], 'red'],
    ['a red manual run after a green push', [on('workflow_dispatch', 'failure', 'a'), on('push', 'success', 'a')], 'red'],
    ['a red daily run after a red push', [on('schedule', 'failure', 'a'), on('push', 'failure', 'a')], 'red'],
    ['a green daily run after a green push', [on('schedule', 'success', 'a'), on('push', 'success', 'a')], 'green'],
    ['a green manual run after a red push', [on('workflow_dispatch', 'success', 'a'), on('push', 'failure', 'a')], 'green'],
    ['a green daily run of a newer commit', [on('schedule', 'success', 'b'), on('push', 'failure', 'a')], 'green'],
    ['a green daily run after a cancelled push', [on('schedule', 'success', 'a'), on('push', 'cancelled', 'a')], 'green'],
    ['a newer push whose content was tested green', [on('push', 'success', 'b'), on('schedule', 'failure', 'a')], 'green'],
    ['a pull request run of a fork branch named develop', [on('pull_request', 'success', 'b'), on('push', 'failure', 'a')], 'red'],
  ];
  for (const [label, runs, expected] of cases) {
    assert.equal(decide(runs, runs[0].headSha).state, expected, label);
  }
});

test('check-develop-ci judges overlapping runs and re-runs of develop', async t => {
  const { decide } = await import('../../tooling/agents/check-develop-ci.mjs');
  const at = (number, event, conclusion, id, start, end, attempt = 1) => ({
    ...run(conclusion ? 'completed' : 'in_progress', conclusion, id),
    number,
    event,
    attempt,
    startedAt: `2026-12-23T${start}:00Z`,
    updatedAt: `2026-12-23T${end}:00Z`,
  });
  const redPush = at(1, 'push', 'failure', 'a', '03:00', '03:20');
  const cases = [
    [
      'a daily full run that ends red after the short run of a newer merge',
      [at(2, 'push', 'success', 'b', '03:10', '03:11'), at(1, 'schedule', 'failure', 'a', '03:00', '03:20')],
      'red',
      1,
    ],
    [
      'a slow older green run that ends after a newer red one',
      [at(2, 'push', 'failure', 'b', '03:10', '03:20'), at(1, 'workflow_dispatch', 'success', 'a', '03:00', '03:40')],
      'red',
      2,
    ],
    [
      'the next merge after an overlap',
      [at(3, 'push', 'success', 'c', '03:30', '03:31'), at(2, 'push', 'success', 'b', '03:10', '03:11'), redPush],
      'green',
      3,
    ],
    ['a green re-run of the red run', [at(1, 'push', 'success', 'a', '04:00', '04:20', 2)], 'green', 1],
    [
      'a green re-run of an older run does not clear a newer red one',
      [at(2, 'push', 'failure', 'b', '03:30', '03:50'), at(1, 'push', 'success', 'a', '04:00', '04:20', 2)],
      'red',
      2,
    ],
    [
      'an older run that a re-run turned red after a newer green one',
      [at(2, 'push', 'success', 'b', '03:30', '03:50'), at(1, 'push', 'failure', 'a', '04:00', '04:20', 2)],
      'red',
      1,
    ],
    [
      'an unfinished re-run does not hide the result it replaced',
      [at(2, 'push', '', 'b', '04:00', '04:01', 2), at(1, 'push', 'success', 'a', '03:00', '03:20')],
      'red',
      2,
    ],
    [
      'a cancelled re-run does not hide the result it replaced',
      [at(2, 'push', 'cancelled', 'b', '04:00', '04:01', 2), at(1, 'push', 'success', 'a', '03:00', '03:20')],
      'red',
      2,
    ],
  ];
  for (const [label, runs, expected, number] of cases) {
    await t.test(label, () => {
      const { state, detail } = decide(runs, runs[0].headSha);
      assert.equal(state, expected, detail);
      const decided = runs.find(entry => entry.number === number);
      assert.ok(detail.includes(`commit ${decided.headSha.slice(0, 7)}, ${decided.url}`), detail);
    });
  }
});

test('check-develop-ci formats SessionStart JSON and rejects stop hook', async () => {
  const { hookOutput } = await import('../../tooling/agents/check-develop-ci.mjs');

  const red = JSON.parse(hookOutput('session-start', { state: 'red', detail: 'CI of develop is failure' }));
  assert.equal(red.hookSpecificOutput.hookEventName, 'SessionStart');
  assert.match(red.hookSpecificOutput.additionalContext, /Rule 16 "Red develop"/);

  const green = JSON.parse(hookOutput('session-start', { state: 'green', detail: 'CI of develop is green' }));
  assert.equal(green.hookSpecificOutput.additionalContext, 'CI of develop is green');

  const unknown = JSON.parse(hookOutput('session-start', { state: 'unknown', detail: 'gh missing' }));
  assert.equal(unknown.hookSpecificOutput.additionalContext.includes('\n'), false, 'unknown SessionStart context is one short line');
  assert.match(unknown.hookSpecificOutput.additionalContext, /Develop CI not checked/);

  assert.throws(() => hookOutput('stop', { state: 'red', detail: 'red' }), /unknown hook: stop/);
});

test('check-develop-ci CLI exits 0 with one short line on session-start without gh, 2 standalone, and rejects --hook stop', () => {
  // Restrict PATH to an empty temporary folder so `gh` is unreachable on every OS.
  const emptyBin = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent8-empty-path-'));
  try {
    const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => k.toLowerCase() !== 'path'));
    env.PATH = emptyBin;
    if (process.platform === 'win32') env.Path = emptyBin;

    const hook = spawnSync(process.execPath, [SCRIPT, '--hook', 'session-start'], {
      env,
      encoding: 'utf8',
      timeout: 15000,
      windowsHide: true,
    });
    assert.equal(hook.status, 0, hook.stderr);
    assert.equal(hook.stdout.trim().split(/\r?\n/).length, 1);
    const parsed = JSON.parse(hook.stdout);
    assert.equal(parsed.hookSpecificOutput.hookEventName, 'SessionStart');
    assert.match(parsed.hookSpecificOutput.additionalContext, /Develop CI not checked/);

    const standalone = spawnSync(process.execPath, [SCRIPT], {
      env,
      encoding: 'utf8',
      timeout: 15000,
      windowsHide: true,
    });
    assert.equal(standalone.status, 2);

    const stop = spawnSync(process.execPath, [SCRIPT, '--hook', 'stop'], {
      env,
      encoding: 'utf8',
      timeout: 15000,
      windowsHide: true,
    });
    assert.equal(stop.status, 2);
    assert.match(stop.stderr, /unknown hook: stop/);
  } finally {
    fs.rmSync(emptyBin, { recursive: true, force: true });
  }
});
