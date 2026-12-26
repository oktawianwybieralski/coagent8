'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const assert = require('node:assert/strict');
const { runGit, readGitBlobs, probeGitCommonDir } = require('../../src/workspace/git.ts');
const { activeProcesses } = require('../../src/execution/process.ts');
const { createExecutionBudget } = require('../../src/execution/runtime/budget.ts');
const { ToolError } = require('../../src/contracts/error.ts');
const { awaitBeforeCallSettles, until } = require('../helpers/wait.cjs');

const BUDGET_MS = 600_000;

/** Puts a `git` that never ends first on PATH; `started` appears when it runs. */
function hangingGit(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent8-hanging-git-'));
  const started = path.join(root, 'started');
  const script = path.join(root, 'git-fake.cjs');
  fs.writeFileSync(script, `require('node:fs').writeFileSync(${JSON.stringify(started)}, '1');\nsetInterval(() => {}, 1000);\n`);
  if (process.platform === 'win32') {
    fs.writeFileSync(path.join(root, 'git.cmd'), '@echo off\r\nnode "%~dp0git-fake.cjs" %*\r\n');
  } else {
    const sh = path.join(root, 'git');
    fs.writeFileSync(sh, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(script)} "$@"\n`);
    fs.chmodSync(sh, 0o755);
  }
  const pathKey = Object.keys(process.env).find(key => key.toLowerCase() === 'path') || 'PATH';
  const savedPath = process.env[pathKey];
  process.env[pathKey] = `${root}${path.delimiter}${savedPath || ''}`;
  t.after(() => {
    process.env[pathKey] = savedPath;
    fs.rmSync(root, { recursive: true, force: true });
  });
  return { root, started };
}

/** Starts a read, stops it once Git runs, and returns the settled call. */
async function stopDuringRead(t, read, stopper) {
  const initialActive = activeProcesses.size;
  const { root, started } = hangingGit(t);
  let now = 0;
  const budget = createExecutionBudget({ totalBudgetMs: BUDGET_MS, teardownAllowanceMs: 1000, clock: () => now });
  const caller = new AbortController();
  t.after(() => {
    caller.abort();
    budget.dispose();
  });
  const call = read({ root, budget, caller, stopper });
  const settled = call.then(
    value => ({ value }),
    error => ({ error }),
  );
  await awaitBeforeCallSettles(
    until(
      () => fs.existsSync(started),
      60_000,
      () => 'the start of Git',
    ),
    call,
    'the start of Git',
  );
  if (stopper === 'caller') {
    caller.abort();
  } else {
    now = BUDGET_MS;
    // Reading the clock aborts the signal at once, without waiting for the timer.
    assert.equal(budget.remainingExecutionMs(), 0);
  }
  const outcome = await settled;
  assert.equal(activeProcesses.size, initialActive);
  return outcome;
}

function assertToolError(outcome, code) {
  assert.ok(outcome.error instanceof ToolError, `Expected ToolError, got ${outcome.error}`);
  assert.equal(outcome.error.code, code, outcome.error.message);
}

const reads = {
  runGit: ({ root, budget, caller, stopper }) =>
    runGit(['status'], root, stopper === 'caller' ? caller.signal : budget.executionSignal, 120_000),
  readGitBlobs: ({ root, budget, caller }) => readGitBlobs(['0'.repeat(40)], root, { abortSignal: caller.signal, budget }),
};

for (const [name, read] of Object.entries(reads)) {
  test(`${name} reports a budget that ends during the read as TIMEOUT`, async t => {
    const outcome = await stopDuringRead(t, read, 'budget');
    assertToolError(outcome, 'TIMEOUT');
  });

  test(`${name} reports a cancellation by the caller during the read as ABORTED`, async t => {
    const outcome = await stopDuringRead(t, read, 'caller');
    assertToolError(outcome, 'ABORTED');
  });
}

test('runGit reports an ended budget signal without its budget as TIMEOUT before launch', async () => {
  const controller = new AbortController();
  controller.abort(new ToolError('TIMEOUT', 'Execution deadline exceeded (1 ms).'));
  await assert.rejects(runGit(['status'], process.cwd(), controller.signal), err => {
    assertToolError({ error: err }, 'TIMEOUT');
    return true;
  });
});

const probe = ({ root, budget, caller }) => probeGitCommonDir(root, { abortSignal: caller.signal, budget });

test('probeGitCommonDir returns a failed result when the budget ends during the read', async t => {
  const outcome = await stopDuringRead(t, probe, 'budget');
  assert.equal(outcome.error, undefined);
  assert.equal(outcome.value.ok, false);
  assert.equal(outcome.value.notAGitRepo, false);
  assert.match(outcome.value.reason, /Execution deadline exceeded/);
});

test('probeGitCommonDir reports a cancellation by the caller during the read as ABORTED', async t => {
  const outcome = await stopDuringRead(t, probe, 'caller');
  assertToolError(outcome, 'ABORTED');
});
