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

test('check-develop-ci decides state from newest finished non-cancelled run', async () => {
  const { decide } = await import('../../tooling/agents/check-develop-ci.mjs');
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

test('check-develop-ci counts daily and manual runs, and a skipped daily run does not hide a red one', async () => {
  const { decide } = await import('../../tooling/agents/check-develop-ci.mjs');
  const on = (event, conclusion, id) => ({ ...run('completed', conclusion, id), event });
  const cases = [
    ['a red daily run after a green push', [on('schedule', 'failure', 'a'), on('push', 'success', 'a')], 'red'],
    ['a red manual run after a green push', [on('workflow_dispatch', 'failure', 'a'), on('push', 'success', 'a')], 'red'],
    [
      'green daily runs that skipped a commit with a red full run',
      [on('schedule', 'success', 'a'), on('schedule', 'success', 'a'), on('push', 'failure', 'a')],
      'red',
    ],
    [
      'a green daily run after a red daily run of the same commit',
      [on('schedule', 'success', 'a'), on('schedule', 'failure', 'a'), on('push', 'success', 'a')],
      'red',
    ],
    ['a green manual run after a red push', [on('workflow_dispatch', 'success', 'a'), on('push', 'failure', 'a')], 'green'],
    ['a green daily run of a newer commit', [on('schedule', 'success', 'b'), on('push', 'failure', 'a')], 'green'],
    ['a green daily run after a cancelled push', [on('schedule', 'success', 'a'), on('push', 'cancelled', 'a')], 'green'],
    ['a newer push whose content was tested green', [on('push', 'success', 'b'), on('schedule', 'failure', 'a')], 'green'],
    ['a pull request run of a fork branch named develop', [on('pull_request', 'success', 'b'), on('push', 'failure', 'a')], 'red'],
  ];
  for (const [label, runs, expected] of cases) {
    assert.equal(decide(runs, runs[0].headSha).state, expected, label);
  }

  const { detail } = decide(
    [on('schedule', 'success', 'a'), { ...on('push', 'failure', 'a'), url: 'https://example.invalid/red' }],
    sha('a'),
  );
  assert.match(detail, /is failure: commit a000000, https:\/\/example\.invalid\/red$/, 'names the red run, not the skipped one');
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
