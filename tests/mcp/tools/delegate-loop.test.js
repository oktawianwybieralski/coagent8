require('../../helpers/open-state.cjs');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { fixtureRepo } = require('../../helpers/fixture-repo.cjs');

// DELEGATE-001f2: the server-owned loop. Checks run for real; the turns and the review are stubbed
// where the loop is tested alone, and go through the Codex fixture end to end.

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent8-loop-'));
process.env.coagent8_DIR = path.join(tempDir, 'data');
process.env.CODEX_PATH = path.resolve(__dirname, '../../fixtures/codex-cli/codex.cjs');
process.env.CODEX_CONFIG_PATH = path.join(tempDir, 'config.toml');
const { parseCheckCommand, approveChecks, runCheck } = require('../../../src/execution/checks.ts');
const { superviseChange, reviewOnAnotherBackend, LOOP_FIX_ROUNDS } = require('../../../src/execution/loop.ts');
const { orderReviewers } = require('../../../src/models/reviewer-order.ts');
const { handleDelegate, getCanonicalDelegateToolDefinition } = require('../../../src/mcp/tools/delegate.tool.ts');
const { executeDelegation } = require('../../../src/execution/delegation.ts');
const { executeTask } = require('../../../src/execution/controller.ts');
const { createHistoryWriter } = require('../../../src/sessions/history/index.ts');
const { createExecutionBudget } = require('../../../src/execution/runtime/budget.ts');
const { ToolError } = require('../../../src/contracts/error.ts');
const { adapterRegistry } = require('../../../src/backends/registry.ts');
const { createTaskMessages } = require('../../../src/execution/message-queue.ts');
const { until } = require('../../helpers/wait.cjs');
const { withEnvironment } = require('../../helpers/task-case.cjs');
const { loadConfig, saveConfig } = require('../../../src/config.ts');
const { setCallerProvider } = require('../../../src/execution/routing.ts');

const node = JSON.stringify(process.execPath);
const PASS = `${node} -e "process.exit(0)"`;
const FAIL = `${node} -e "console.error('it broke');process.exitCode=3"`;

const workerResult = (status = 'completed') => ({
  isError: status !== 'completed',
  provider: 'codex',
  result: { status, isError: status !== 'completed', output: 'done', model: 'm' },
  sessionHandle: 'worker',
  meta: {},
  warnings: [],
});
const reviewResult = (verdict, output = '') => ({
  ...workerResult(),
  provider: 'claude',
  sessionHandle: 'reviewer',
  result: { status: 'completed', isError: false, output, model: 'r' },
  review: { verdict },
});
const FINDING = 'VERDICT: BLOCKED\n[P1] a.ts:1\nProblem: wrong\nEvidence: a.ts:1\nFix: do it\nCHECKS: typecheck=NOT_RUN; tests=NOT_RUN';

function steps(overrides = {}) {
  const calls = { fix: [], review: 0 };
  return {
    calls,
    steps: {
      checks: [],
      cwd: tempDir,
      signal: null,
      remainingMs: () => 60000,
      fix: async (prompt, _last, onStart) => {
        onStart();
        calls.fix.push(prompt);
        return workerResult();
      },
      review: async () => {
        calls.review++;
        return reviewResult('READY');
      },
      ...overrides,
    },
  };
}

test('a check is a command with arguments that no shell parses', () => {
  assert.deepEqual(parseCheckCommand('npm test'), ['npm', 'test']);
  assert.deepEqual(parseCheckCommand(`node -e "a b" 'c d' e""`), ['node', '-e', 'a b', 'c d', 'e']);
  assert.deepEqual(parseCheckCommand('a "|" b'), ['a', '|', 'b'], 'a quoted operator is an argument');
  for (const bad of ['a && b', 'a | b', 'a; b', 'a > f', 'echo $HOME', 'echo `x`', 'a (b)', '"open', '   ']) {
    assert.throws(
      () => parseCheckCommand(bad),
      err => err.code === 'INPUT_LIMIT',
      bad,
    );
  }
});

test('only the user allows a check: the exact configured entry or the form', async () => {
  await approveChecks(['npm test'], ['npm test'], undefined, null);
  await assert.rejects(approveChecks(['npm test --x'], ['npm test'], undefined, null), err => {
    assert.equal(err.code, 'POLICY_DENIED');
    assert.match(err.message, /allowedChecks/);
    return true;
  });
  await assert.rejects(
    approveChecks(['npm test'], [], async () => 'unchecked', null),
    err => err.code === 'POLICY_DENIED' && /The user left 'Run these commands' unchecked/.test(err.message),
  );
  const asked = [];
  await approveChecks(
    ['a', 'b'],
    ['a'],
    async checks => {
      asked.push(...checks);
      return 'approved';
    },
    null,
  );
  assert.deepEqual(asked, ['b'], 'the form lists only what is not allowed yet');
});

test('a check reports its exit, the end of its output, and a start that failed', async () => {
  const passed = await runCheck(PASS, tempDir, null, 60000);
  assert.equal(passed.status, 'passed');
  assert.equal(passed.exitCode, 0);
  const failed = await runCheck(FAIL, tempDir, null, 60000);
  assert.equal(failed.status, 'failed');
  assert.equal(failed.exitCode, 3);
  assert.match(failed.tail, /it broke/);
  const long = await runCheck(`${node} -e "for(let i=0;i<5000;i++)console.log('line '+i)"`, tempDir, null, 60000);
  assert.match(long.tail, /line 4999/, 'the tail, not the head');
  assert.doesNotMatch(long.tail, /line 0\n/);
  const missing = await runCheck('coagent8-no-such-command-x', tempDir, null, 60000);
  assert.notEqual(missing.status, 'passed');
});

test('the output of a check is redacted before it is cut', async () => {
  const script = [
    "console.log('-----BEGIN RSA PRIVATE KEY-----');",
    "for (let i = 0; i < 3000; i++) console.log('c2VjcmV0'.repeat(9));",
    "console.log('-----END RSA PRIVATE KEY-----');",
    "console.log('after the key');",
    'process.exitCode = 1;',
  ].join('');
  const file = path.join(tempDir, 'leaky.js');
  fs.writeFileSync(file, script);
  const leaky = await runCheck(`${node} ${JSON.stringify(file)}`, tempDir, null, 60000);
  assert.equal(leaky.status, 'failed');
  assert.doesNotMatch(leaky.tail, /c2VjcmV0/);
  assert.match(leaky.tail, /after the key/);
});

test('a private key in the output of a check is hidden also when its header and end are colored (#526)', async () => {
  const file = path.join(tempDir, 'colored-key.js');
  const marker = kind => `-----${kind} RSA PRI\\x1b[31mVATE KEY-----`;
  fs.writeFileSync(
    file,
    `console.log('${marker('BEGIN')}');console.log('c2VjcmV0');console.log('${marker('END')}');console.log('after the key');process.exitCode = 1;`,
  );
  const leaky = await runCheck(`${node} ${JSON.stringify(file)}`, tempDir, null, 60000);
  assert.doesNotMatch(leaky.tail, /c2VjcmV0/);
  assert.match(leaky.tail, /after the key/);
});

test('the end of a very long output line stays', async () => {
  const file = path.join(tempDir, 'long-line.js');
  fs.writeFileSync(file, "console.log('x'.repeat(20000) + ' the real failure');process.exitCode = 1;");
  const long = await runCheck(`${node} ${JSON.stringify(file)}`, tempDir, null, 60000);
  assert.match(long.tail, /the real failure/);
});

test('a check that dies from a signal failed; it did start', { skip: process.platform === 'win32' ? 'POSIX signals' : false }, async () => {
  const killed = await runCheck(`${node} -e "process.kill(process.pid, 'SIGKILL')"`, tempDir, null, 60000);
  assert.equal(killed.status, 'failed');
  assert.match(killed.tail, /SIGKILL/);
  const file = path.join(tempDir, 'prints-then-dies.js');
  fs.writeFileSync(file, "require('fs').writeSync(1, 'before the end\\n');process.kill(process.pid, 'SIGKILL');");
  const printed = await runCheck(`${node} ${JSON.stringify(file)}`, tempDir, null, 60000);
  assert.match(printed.tail, /before the end/);
  assert.match(printed.tail, /SIGKILL/);
});

test('a spent budget is a timeout before the check starts', async () => {
  const spent = await runCheck(PASS, tempDir, null, 0);
  assert.equal(spent.status, 'timed_out');
  assert.equal(spent.durationMs, 0);
});

test('a check that outlives its budget is timed out', async () => {
  const slow = await runCheck(`${node} -e "setTimeout(()=>{},30000)"`, tempDir, null, 300);
  assert.equal(slow.status, 'timed_out');
});

test('passing checks and a READY review end the loop without a fix round', async () => {
  const { calls, steps: s } = steps({ checks: [PASS, PASS] });
  const result = await superviseChange(workerResult(), s);
  assert.equal(result.loop.outcome, 'passed');
  assert.equal(result.loop.fixRounds, 0);
  assert.equal(result.loop.checks.length, 2);
  assert.equal(result.loop.review.verdict, 'READY');
  assert.equal(result.loop.review.sessionHandle, 'reviewer');
  assert.equal(calls.review, 1);
  assert.equal(calls.fix.length, 0);
});

test('a failed check goes back to the worker, stops later checks, and runs again after the fix', async () => {
  const marker = path.join(tempDir, 'fixed');
  const flaky = `${node} -e "process.exit(require('fs').existsSync(${JSON.stringify(marker).replaceAll('"', "'")})?0:3)"`;
  const { calls, steps: s } = steps({
    checks: [flaky, PASS],
    fix: async (prompt, _last, onStart) => {
      onStart();
      calls.fix.push(prompt);
      fs.writeFileSync(marker, '');
      return workerResult();
    },
  });
  const calledFix = s.fix;
  const result = await superviseChange(workerResult(), { ...s, fix: calledFix });
  assert.equal(result.loop.outcome, 'passed');
  assert.equal(result.loop.fixRounds, 1);
  assert.equal(result.loop.checks.length, 2, 'the evidence is of the last round');
  assert.match(calls.fix[0], /FIX ROUND 1/);
  assert.match(calls.fix[0], /exit 3/);
  assert.equal(calls.review, 1, 'no review of a change whose checks fail');
});

test('the fix rounds are bounded and the failure is the outcome', async () => {
  const { calls, steps: s } = steps({ checks: [FAIL] });
  const result = await superviseChange(workerResult(), s);
  assert.equal(result.loop.outcome, 'checks_failed');
  assert.equal(calls.fix.length, LOOP_FIX_ROUNDS);
  assert.equal(calls.review, 0);
  assert.match(result.loop.checks[0].tail, /it broke/);
});

test('review findings go back to the worker, and checks and review run again', async () => {
  let reviews = 0;
  const { calls, steps: s } = steps({
    review: async () => (++reviews === 1 ? reviewResult('BLOCKED', FINDING) : reviewResult('READY')),
  });
  const result = await superviseChange(workerResult(), s);
  assert.equal(result.loop.outcome, 'passed');
  assert.equal(result.loop.fixRounds, 1);
  assert.match(calls.fix[0], /\[P1\] a\.ts:1/);
  assert.ok(calls.fix[0].includes(FINDING), 'the whole answer');
  assert.equal(reviews, 2);
});

for (const [name, answer] of [
  ['numbered findings', 'VERDICT: BLOCKED\n1. [P1] a.ts:1\nProblem: wrong\nCHECKS: not run by the reviewer'],
  ['CHECKS before a finding', 'VERDICT: BLOCKED\nCHECKS: not run by the reviewer\n[P1] a.ts:1\nProblem: wrong\nEND_REVIEW'],
]) {
  test(`a review with ${name} leads to a fix round`, async () => {
    let reviews = 0;
    const { calls, steps: s } = steps({
      review: async () => (++reviews === 1 ? reviewResult('BLOCKED', answer) : reviewResult('READY')),
    });
    const result = await superviseChange(workerResult(), s);
    assert.equal(result.loop.outcome, 'passed');
    assert.equal(result.loop.fixRounds, 1);
    assert.ok(calls.fix[0].includes(answer));
  });
}

test('a review answer above the bound is cut for the worker, who learns it like the caller', async () => {
  let reviews = 0;
  const { calls, steps: s } = steps({
    review: async () => (++reviews === 1 ? reviewResult('BLOCKED', `${FINDING}\n${'x'.repeat(300 * 1024)}`) : reviewResult('READY')),
  });
  const result = await superviseChange(workerResult(), s);
  assert.equal(result.loop.fixRounds, 1);
  assert.ok(Buffer.byteLength(calls.fix[0]) < 130 * 1024);
  assert.match(calls.fix[0], /cut here.*action "messages", session_handle=reviewer/);
  assert.match(result.warnings.join('\n'), /cut.*session_handle=reviewer/);
});

test('the report holds only the evidence of the last round', async () => {
  let runs = 0;
  const marker = path.join(tempDir, 'broken');
  const check = `${node} -e "process.exit(require('fs').existsSync(${JSON.stringify(marker).replaceAll('"', "'")})?3:0)"`;
  const { steps: s } = steps({
    checks: [check],
    review: async () => {
      runs++;
      return reviewResult('BLOCKED', FINDING);
    },
    fix: async (_prompt, _last, onStart) => {
      onStart();
      fs.writeFileSync(marker, '');
      return workerResult();
    },
  });
  const result = await superviseChange(workerResult(), s);
  assert.equal(runs, 1);
  assert.equal(result.loop.outcome, 'checks_failed');
  assert.equal(result.loop.review, undefined, 'the earlier verdict is of a change that is gone');
});

test('a review block without a finding ends the loop, since the worker has nothing to fix', async () => {
  const { calls, steps: s } = steps({ review: async () => reviewResult('BLOCKED', 'VERDICT: BLOCKED\nBlocked: partial coverage') });
  const result = await superviseChange(workerResult(), s);
  assert.equal(result.loop.outcome, 'review_blocked');
  assert.equal(calls.fix.length, 0);
});

test('a model that needs approval ends the loop as needs_input and keeps the last result', async () => {
  const denied = async () => {
    throw new ToolError('POLICY_DENIED', 'needs approval');
  };
  let result = await superviseChange(workerResult(), steps({ review: denied }).steps);
  assert.equal(result.loop.outcome, 'needs_input');
  assert.equal(result.result.status, 'completed');
  result = await superviseChange(workerResult(), steps({ checks: [FAIL], fix: denied }).steps);
  assert.equal(result.loop.outcome, 'needs_input');
  assert.match(result.loop.detail, /needs approval/);
});

test('a review that returns a price refusal ends the loop as needs_input with its reason (#564)', async () => {
  const { steps: s } = steps({
    review: async () => ({
      ...workerResult('failed'),
      provider: 'claude',
      result: { status: 'failed', isError: true, output: '', error: { code: 'PRICE_LIMIT', message: 'above the limit' } },
    }),
  });
  const result = await superviseChange(workerResult(), s);
  assert.equal(result.loop.outcome, 'needs_input');
  assert.match(result.loop.detail, /above the limit/);
  assert.equal(result.result.status, 'completed');
});

test('a stopped worker turn ends the loop the same way, and a failed fix turn leaves no old evidence', async () => {
  for (const status of ['cancelled', 'timed_out']) {
    const result = await superviseChange(workerResult(status), steps().steps);
    assert.equal(result.loop.outcome, status);
  }
  const { steps: s } = steps({
    checks: [FAIL],
    fix: async (_prompt, _last, onStart) => {
      onStart();
      return workerResult('failed');
    },
  });
  const result = await superviseChange(workerResult(), s);
  assert.equal(result.loop.outcome, 'worker_failed');
  assert.deepEqual(result.loop.checks, [], 'that check saw a change the failed turn may have altered');
});

test('a failed worker turn stops the loop, and so does a broken review', async () => {
  const { calls, steps: s } = steps({ checks: [PASS] });
  let result = await superviseChange(workerResult('failed'), s);
  assert.equal(result.loop.outcome, 'worker_failed');
  assert.equal(result.loop.checks.length, 0);
  assert.equal(calls.review, 0);
  result = await superviseChange(
    workerResult(),
    steps({
      review: async () => {
        throw new Error('no reviewer');
      },
    }).steps,
  );
  assert.equal(result.loop.outcome, 'review_failed');
});

test('a NOT_RUN review verdict is treated as review_failed in the loop (#284)', async () => {
  const { calls, steps: s } = steps({
    review: async () => ({
      isError: false,
      provider: 'codex',
      result: { status: 'completed', isError: false, output: '', truncated: false, continuationAvailable: false },
      sessionHandle: 'reviewer',
      meta: { turn: 0, toolCount: 0, durationMs: 1, historyAvailable: false },
      warnings: [],
      review: { verdict: 'NOT_RUN', reason: 'rate limited' },
    }),
  });
  const result = await superviseChange(workerResult(), s);
  assert.equal(result.loop.outcome, 'review_failed');
  assert.equal(result.loop.review.verdict, 'NOT_RUN');
  assert.equal(result.loop.detail, 'rate limited');
  assert.equal(calls.fix.length, 0);
});

test('a review moves on from a backend out of quota, never to the writer', async () => {
  const limited = { ...reviewResult('BLOCKED'), result: { status: 'failed', error: { code: 'RATE_LIMITED' } } };
  const order = ['agy', 'claude'];
  const seen = [];
  const pick = async excluded => {
    assert.ok(excluded.has('codex'), 'the writer does not review');
    const next = order.find(id => !excluded.has(id));
    if (!next) throw new ToolError('CLI_NOT_FOUND', 'none left');
    return next;
  };
  const reviewed = await reviewOnAnotherBackend('codex', pick, async backend => {
    seen.push(backend);
    return backend === 'agy' ? limited : reviewResult('READY');
  });
  assert.deepEqual(seen, ['agy', 'claude']);
  assert.equal(reviewed.review.verdict, 'READY');
  assert.equal(await reviewOnAnotherBackend('codex', pick, async () => limited), limited, 'with none left, the limit is the answer');
  await assert.rejects(
    reviewOnAnotherBackend(
      'codex',
      async () => {
        throw new ToolError('CLI_NOT_FOUND', 'no other CLI');
      },
      async () => limited,
    ),
    /no other CLI/,
  );
});

test("a review avoids the client's own CLI, and moves on from a sandbox refusal (#142)", async () => {
  const denied = { ...reviewResult('BLOCKED'), result: { status: 'failed', error: { code: 'POLICY_DENIED' } } };
  // No price is known, so only the client's CLI orders the backends.
  const pick = (ids, caller) => async excluded => {
    const candidates = ids.filter(id => !excluded.has(id)).map(id => ({ id, price: null }));
    const [next] = orderReviewers(null, candidates, caller).flat();
    if (!next) throw new ToolError('CLI_NOT_FOUND', 'none left');
    return next;
  };
  const seen = [];
  const reviewed = await reviewOnAnotherBackend('codex', pick(['agy', 'claude'], 'agy'), async backend => {
    seen.push(backend);
    return reviewResult('READY');
  });
  assert.deepEqual(seen, ['claude'], 'the client runs on agy, so claude reviews');
  assert.equal(reviewed.review.verdict, 'READY');

  seen.length = 0;
  await reviewOnAnotherBackend('codex', pick(['agy', 'claude'], 'agy'), async backend => {
    seen.push(backend);
    return backend === 'claude' ? denied : reviewResult('READY');
  });
  assert.deepEqual(seen, ['claude', 'agy'], "after a refusal the client's CLI is the last resort");

  seen.length = 0;
  const only = await reviewOnAnotherBackend('codex', pick(['agy'], 'agy'), async backend => {
    seen.push(backend);
    return reviewResult('READY');
  });
  assert.deepEqual(seen, ['agy'], "with no other backend, the client's CLI reviews");
  assert.equal(only.review.verdict, 'READY');
});

test('cancellation while choosing the next reviewer is not reported as a quota failure', async () => {
  const limited = { ...reviewResult('BLOCKED'), result: { status: 'failed', error: { code: 'RATE_LIMITED' } } };
  let picks = 0;
  await assert.rejects(
    reviewOnAnotherBackend(
      'codex',
      async () => {
        if (++picks > 1) throw new ToolError('ABORTED', 'stopped');
        return 'agy';
      },
      async () => limited,
    ),
    err => err.code === 'ABORTED',
  );
});

test('cancellation during a check ends the task as cancelled', async () => {
  const controller = new AbortController();
  const running = superviseChange(
    workerResult(),
    steps({ checks: [`${node} -e "setTimeout(()=>{},30000)"`], signal: controller.signal }).steps,
  );
  setTimeout(() => controller.abort(), 200);
  const result = await running;
  assert.equal(result.loop.outcome, 'cancelled');
  assert.equal(result.result.status, 'cancelled');
  assert.equal(result.isError, true);
});

const approve = { askConsent: async () => ({ approved: true, remember: false }) };
const MODEL = 'gpt-6.1-sol';
const AGY_MODEL = 'gemini-3.8-flash-high';

test('the tool refuses a check before any turn when the user cannot approve it', async () => {
  const repo = fixtureRepo(tempDir);
  await assert.rejects(
    handleDelegate(
      { task: 'Change it', backend: 'codex', model: MODEL, loop: true, checks: ['npm test'], mode: 'sync' },
      repo,
      null,
      null,
      approve,
    ),
    err => err.code === 'POLICY_DENIED' && /allowedChecks/.test(err.message),
  );
  await assert.rejects(
    handleDelegate({ task: 'Change it', backend: 'codex', model: MODEL, loop: true, checks: ['a && b'], mode: 'sync' }, repo, null, null, {
      ...approve,
      askChecks: async () => 'approved',
    }),
    err => err.code === 'INPUT_LIMIT',
  );
  assert.equal(fs.existsSync(path.join(repo, '.git', 'coagent8-writer.json')), false, 'no writer slot was taken');
});

test('the tool reports the loop apart from the worker, and a failed check is not a passed change', async () => {
  const repo = fixtureRepo(tempDir);
  const asked = [];
  const result = await handleDelegate(
    { task: 'Change it', backend: 'codex', model: MODEL, loop: true, checks: [FAIL], mode: 'sync' },
    repo,
    null,
    null,
    {
      ...approve,
      askChecks: async checks => {
        asked.push(...checks);
        return 'approved';
      },
    },
  );
  const text = result.content.map(part => part.text).join('\n');
  assert.deepEqual(asked, [FAIL]);
  assert.match(text, /Loop by CoAgent8: checks_failed, 2 fix round\(s\)\./);
  assert.match(text, /it broke/);
  assert.match(text, /Review: not run\./);
  assert.match(text, /Observed by CoAgent8/);
  assert.equal(fs.existsSync(path.join(repo, '.git', 'coagent8-writer.json')), false, 'the writer is released at the end');
});

test("the loop's review names the number of flagged test edits", async () => {
  const repo = fixtureRepo(tempDir);
  const variables = {
    // Spelled in parts, so that no line of this file reads as a disabled test.
    CODEX_FIXTURE_WRITES: JSON.stringify({ 'tests/a.test.js': `test.${'sk' + 'ip'}('adds', () => {});\n` }),
    CLAUDE_FIXTURE_MODE: 'acceptance',
    AGY_FIXTURE_MODE: 'acceptance',
  };
  const saved = Object.fromEntries(Object.keys(variables).map(name => [name, process.env[name]]));
  Object.assign(process.env, variables);
  try {
    const result = await handleDelegate(
      { task: 'Change it', backend: 'codex', model: MODEL, loop: true, checks: [PASS], mode: 'sync' },
      repo,
      null,
      null,
      { ...approve, askChecks: async () => 'approved' },
    );
    const text = result.content.map(part => part.text).join('\n');
    assert.match(text, /^Review: READY by /m);
    assert.match(text, /1 test edit flagged/);
  } finally {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
});

// #565: a reviewer that cannot run gives way. The fixture CLIs answer a review with READY in `acceptance`.
const ALL_READY = { CODEX_FIXTURE_MODE: 'acceptance', CLAUDE_FIXTURE_MODE: 'acceptance', AGY_FIXTURE_MODE: 'acceptance' };

/** A loop over a change that is there already, so that any fixture can be the worker; agy is the client's CLI and comes last among equals. */
async function loopWithFixtures(worker, variables, allowedBackends = ['codex', 'claude', 'agy']) {
  const repo = fixtureRepo(tempDir);
  fs.writeFileSync(path.join(repo, 'a.ts'), 'export const a = 2;\n');
  const { routing, governance } = loadConfig();
  await saveConfig({
    routing: { strategy: 'fixed', allowedBackends },
    governance: { models: { allow: [MODEL, AGY_MODEL, 'claude-sonnet-4-6'], ask: [], deny: [] } },
  });
  setCallerProvider('agy');
  try {
    return await withEnvironment({ ...ALL_READY, ...variables }, async () => {
      const result = await handleDelegate({ task: 'Change it', backend: worker, loop: true, mode: 'sync' }, repo, null, null, approve);
      return result.content.map(part => part.text).join('\n');
    });
  } finally {
    setCallerProvider(null);
    await saveConfig({ routing, governance });
  }
}

test('a CLI whose probe says it is signed out does not review while another can, and the result names it (#565)', async () => {
  // The Codex fixture has no credentials, so its probe says signed out, though its turn would answer.
  const text = await loopWithFixtures('claude', {});
  assert.match(text, /^Review: READY by agy/m);
  assert.match(text, /^Warning: codex: its sign-in check or the CLI itself says that it is not signed in/m);
});

for (const [name, scenario, warned] of [
  ['is not signed in', 'auth-failed', true],
  ['has no such model', 'model-not-found', false],
]) {
  test(`a reviewer whose turn says that it ${name} gives way to the next (#565)`, async () => {
    const text = await loopWithFixtures('codex', { CLAUDE_FIXTURE_SCENARIO: scenario });
    assert.match(text, /^Loop by CoAgent8: passed/m);
    assert.match(text, /^Review: READY by agy/m);
    assert.equal(/^Warning: claude: its sign-in check or the CLI itself says that it is not signed in/m.test(text), warned);
  });
}

test('when no reviewer can run, the loop ends with the reason of the first (#565)', async () => {
  const text = await loopWithFixtures('codex', { CLAUDE_FIXTURE_SCENARIO: 'auth-failed', AGY_FIXTURE_MODE: 'model' });
  assert.match(text, /^Loop by CoAgent8: review_failed/m);
  assert.match(text, /^Review: NOT_RUN by claude/m);
  // Named only once it had given way, so agy was asked too.
  assert.match(text, /^Warning: claude: its sign-in check or the CLI itself says that it is not signed in/m);
  assert.doesNotMatch(text, /Model not found/);
});

test('a signed-out CLI that is the only other one is still asked (#565)', async () => {
  const text = await loopWithFixtures('codex', { CLAUDE_FIXTURE_LOGGED_IN: '0' }, ['codex', 'claude']);
  assert.match(text, /^Review: READY by claude/m);
  assert.doesNotMatch(text, /its sign-in check/);
});

test('a later turn has its own time limit, also without a limit on the task', async () => {
  const repo = fixtureRepo(tempDir);
  let stopped;
  const started = Date.now();
  try {
    await executeDelegation('Change it', 'Change it', { backend: 'codex', model: MODEL }, repo, [], null, null, {
      ...approve,
      requireEnvelope: false,
      // Room for the work before a turn (consent, job helper, model selection) under load (#199).
      loopTurnMs: 4000,
      supervise: async (first, turn) => {
        process.env.CODEX_FIXTURE_MODE = 'interruptible';
        stopped = await turn.fix('Now hang', first, () => {});
        return stopped;
      },
    });
  } finally {
    delete process.env.CODEX_FIXTURE_MODE;
  }
  assert.equal(stopped.result.status, 'timed_out');
  assert.ok(Date.now() - started < 30000);
  assert.equal(fs.existsSync(path.join(repo, '.git', 'coagent8-writer.json')), false);
});

test('a task budget spent before a fix turn ends the task as timed out', async () => {
  const repo = fixtureRepo(tempDir);
  const budget = createExecutionBudget({ totalBudgetMs: 120000 });
  const context = { abortSignal: budget.executionSignal, budget, timeoutMs: budget.remainingExecutionMs() };
  try {
    const result = await executeDelegation('Change it', 'Change it', { backend: 'codex', model: MODEL }, repo, [], null, null, {
      ...approve,
      requireEnvelope: false,
      budget,
      context,
      supervise: (first, turn) => {
        // What the worker's first turn left: nothing.
        budget.remainingExecutionMs = () => 0;
        return superviseChange(first, {
          checks: [PASS],
          cwd: repo,
          signal: turn.signal,
          remainingMs: () => 60000,
          fix: turn.fix,
          review: async () => reviewResult('BLOCKED', FINDING),
        });
      },
    });
    assert.equal(result.loop.outcome, 'timed_out');
    assert.equal(result.result.status, 'timed_out');
    assert.equal(result.isError, true);
    assert.equal(result.loop.fixRounds, 0);
    assert.deepEqual(
      result.loop.checks.map(check => check.status),
      ['passed'],
    );
    assert.equal(result.loop.review.verdict, 'BLOCKED');
  } finally {
    budget.dispose();
  }
  assert.equal(fs.existsSync(path.join(repo, '.git', 'coagent8-writer.json')), false);
});

test('a fix turn whose time limit ends before its CLI starts ends the loop as timed out, without a round (#409)', async () => {
  const repo = fixtureRepo(tempDir);
  let now = 1000;
  const clock = () => now;
  const budget = createExecutionBudget({ totalBudgetMs: 120000, clock });
  const context = { abortSignal: budget.executionSignal, budget, timeoutMs: budget.remainingExecutionMs() };
  let turns = 0;
  try {
    const result = await executeDelegation('Change it', 'Change it', { backend: 'codex', model: MODEL }, repo, [], null, null, {
      ...approve,
      requireEnvelope: false,
      budget,
      context,
      clock,
      // Called after the session lock and before the CLI start.
      createHistoryWriter: (...args) => {
        if (++turns === 2) now += 240000;
        return createHistoryWriter(...args);
      },
      supervise: (first, turn) =>
        superviseChange(first, {
          checks: [FAIL],
          cwd: repo,
          signal: turn.signal,
          remainingMs: () => 60000,
          fix: turn.fix,
          review: async () => assert.fail('no review of a failing check'),
        }),
    });
    assert.equal(turns, 2, 'the fix turn reached its history writer');
    assert.equal(result.loop.outcome, 'timed_out');
    assert.equal(result.result.status, 'timed_out');
    assert.match(result.loop.detail, /Execution deadline exceeded/);
    assert.equal(result.result.error, undefined, "the answer is the worker's, not a partial one");
    assert.equal(result.isError, true);
    assert.equal(result.loop.fixRounds, 0);
    assert.deepEqual(
      result.loop.checks.map(check => check.status),
      ['failed'],
    );
    assert.match(result.result.output, /Final \*\*Markdown\*\*/, "the worker's answer stays");
  } finally {
    budget.dispose();
  }
});

test('an agy fix turn stopped before agy launches leaves the round, the evidence and the answer (#409)', async t => {
  const cases = [
    {
      name: 'cancelled',
      outcome: 'cancelled',
      reason: /Cancelled before launch/,
      stop: controller => controller.abort(),
    },
    {
      // The profile check of agy turns runs on Windows only (#224).
      name: 'profile with an MCP server',
      skip: process.platform !== 'win32',
      outcome: 'worker_failed',
      reason: /so the turn did not start/,
      stop: () => {
        process.env.coagent8_FIXTURE_AGY_MCP = JSON.stringify([['added', 'enabled']]);
      },
    },
  ];
  const saved = process.env.AGY_PATH;
  process.env.AGY_PATH = path.resolve(__dirname, '../../fixtures/agy-cli/agy.cjs');
  try {
    for (const { name, skip, outcome, reason, stop } of cases) {
      await t.test(name, { skip }, async () => {
        const controller = new AbortController();
        const repo = fixtureRepo(tempDir);
        const result = await executeDelegation(
          'Change it',
          'Change it',
          { backend: 'agy', model: AGY_MODEL },
          repo,
          [],
          controller.signal,
          null,
          {
            ...approve,
            requireEnvelope: false,
            // Runs after the fix turn is reported as started and before its adapter.
            beforeRound: async () => stop(controller),
            supervise: (first, turn) =>
              superviseChange(first, {
                checks: [PASS],
                cwd: repo,
                signal: null,
                remainingMs: () => 60000,
                fix: turn.fix,
                review: async () => reviewResult('BLOCKED', FINDING),
              }),
          },
        );
        assert.equal(result.loop.fixRounds, 0);
        assert.equal(result.loop.checks.length, 1);
        assert.equal(result.loop.review.verdict, 'BLOCKED');
        assert.match(result.result.output, /Final \*\*Markdown\*\*/);
        assert.equal(result.loop.outcome, outcome);
        assert.match(result.loop.detail, reason);
        assert.equal(result.result.error, undefined);
      });
    }
  } finally {
    delete process.env.coagent8_FIXTURE_AGY_MCP;
    if (saved === undefined) delete process.env.AGY_PATH;
    else process.env.AGY_PATH = saved;
  }
});

test('a message whose agy turn stops before agy launches is not delivered, and the answer stays (#439)', async t => {
  const cases = [
    { name: 'cancelled', status: 'cancelled', reason: /Cancelled before launch/, stop: controller => controller.abort() },
    {
      // The profile check of agy turns runs on Windows only (#224).
      name: 'profile with an MCP server',
      skip: process.platform !== 'win32',
      status: 'completed',
      reason: /so the turn did not start/,
      stop: () => {
        process.env.coagent8_FIXTURE_AGY_MCP = JSON.stringify([['added', 'enabled']]);
      },
    },
  ];
  const saved = process.env.AGY_PATH;
  process.env.AGY_PATH = path.resolve(__dirname, '../../fixtures/agy-cli/agy.cjs');
  try {
    for (const { name, skip, status, reason, stop } of cases) {
      await t.test(name, { skip }, async () => {
        const controller = new AbortController();
        const messages = createTaskMessages();
        const message = messages.push('One more thing');
        const marks = [];
        const budget = createExecutionBudget({ totalBudgetMs: 120000 });
        const context = { abortSignal: budget.executionSignal, budget, timeoutMs: budget.remainingExecutionMs() };
        try {
          const result = await executeDelegation(
            'Change it',
            'Change it',
            { backend: 'agy', model: AGY_MODEL },
            fixtureRepo(tempDir),
            [],
            controller.signal,
            null,
            {
              ...approve,
              requireEnvelope: false,
              budget,
              context,
              messages,
              messagePrompt: texts => texts.join('\n'),
              onMessagesDelivered: async () => {
                marks.push(message.delivered);
              },
              // Runs after the message is taken for its turn and before the adapter.
              beforeRound: async () => stop(controller),
            },
          );
          assert.deepEqual(marks, [true, false], 'the mark is stored, then taken back');
          assert.deepEqual(messages.waiting(), [message]);
          assert.match(messages.refusal, reason);
          assert.equal(result.result.status, status);
          assert.equal(result.result.error, undefined);
          assert.match(result.result.output, /Final \*\*Markdown\*\*/);
          assert.equal(result.earlierOutput, undefined);
        } finally {
          budget.dispose();
        }
      });
    }
  } finally {
    delete process.env.coagent8_FIXTURE_AGY_MCP;
    if (saved === undefined) delete process.env.AGY_PATH;
    else process.env.AGY_PATH = saved;
  }
});

test('a started fix turn that is cancelled counts and leaves no earlier evidence (#409)', async () => {
  const repo = fixtureRepo(tempDir);
  const script = path.join(repo, '.git', 'turns.json');
  const startedFile = path.join(repo, '.git', 'fix-started');
  fs.writeFileSync(script, JSON.stringify([{}, { mode: 'interruptible', writes: { 'a.ts': 'export const a = 2;\n' }, startedFile }]));
  process.env.CODEX_FIXTURE_TURN_SCRIPT = script;
  const controller = new AbortController();
  try {
    const running = executeDelegation('Change it', 'Change it', { backend: 'codex', model: MODEL }, repo, [], controller.signal, null, {
      ...approve,
      requireEnvelope: false,
      supervise: (first, turn) =>
        superviseChange(first, {
          checks: [PASS],
          cwd: repo,
          signal: turn.signal,
          remainingMs: () => 60000,
          fix: turn.fix,
          review: async () => reviewResult('BLOCKED', FINDING),
        }),
    });
    await Promise.race([
      until(
        () => fs.existsSync(startedFile),
        60_000,
        () => 'the fix turn starts',
      ),
      running.then(() => assert.fail('the task ended before the fix turn started')),
    ]);
    controller.abort();
    const result = await running;
    assert.equal(result.loop.outcome, 'cancelled');
    assert.equal(result.result.status, 'cancelled');
    assert.equal(result.loop.fixRounds, 1);
    assert.deepEqual(result.loop.checks, []);
    assert.equal(result.loop.review, undefined);
    assert.ok(result.changes.changed.some(change => change.path === 'a.ts'));
  } finally {
    delete process.env.CODEX_FIXTURE_TURN_SCRIPT;
  }
});

test('only a fix turn that started counts and drops the earlier evidence, however it ends (#409)', async () => {
  const failed = code => ({
    ...workerResult('failed'),
    result: {
      status: code === 'ABORTED' ? 'cancelled' : code === 'TIMEOUT' ? 'timed_out' : 'failed',
      isError: true,
      output: '',
      error: { code, message: `${code} here`, retryable: false },
    },
  });
  const throwing = new Set();
  const thrown = code => {
    const end = () => {
      throw new ToolError(code, `${code} here`);
    };
    throwing.add(end);
    return end;
  };
  const cases = [
    [() => failed('ABORTED'), 'cancelled', 'cancelled'],
    [() => failed('TIMEOUT'), 'timed_out', 'timed_out'],
    [() => failed('ROOT_LIMIT'), 'needs_input', 'completed'],
    [() => failed('SESSION_INVALID'), 'worker_failed', 'failed'],
    [thrown('ABORTED'), 'cancelled', 'cancelled'],
    [thrown('TIMEOUT'), 'timed_out', 'timed_out'],
    [thrown('ROOT_LIMIT'), 'needs_input', 'completed'],
    [thrown('POLICY_DENIED'), 'needs_input', 'completed'],
    [thrown('SESSION_BUSY'), 'worker_failed', 'completed'],
  ];
  for (const [started, notLaunched] of [
    [false, false],
    [true, true],
    [true, false],
  ]) {
    for (const [end, outcome, status] of cases) {
      // A thrown error carries no mark.
      if (notLaunched && throwing.has(end)) continue;
      const ran = started && !notLaunched;
      const { steps: s } = steps({
        checks: [PASS],
        review: async () => reviewResult('BLOCKED', FINDING),
        fix: async (_prompt, _last, onStart) => {
          if (started) onStart();
          const result = end();
          if (notLaunched) result.result.notLaunched = true;
          return result;
        },
      });
      const result = await superviseChange(workerResult(), s);
      const label = `started ${started}, notLaunched ${notLaunched}, ${outcome}`;
      assert.equal(result.loop.outcome, outcome, label);
      assert.equal(result.result.status, status, label);
      assert.equal(result.loop.fixRounds, ran ? 1 : 0, label);
      assert.equal(result.loop.checks.length, ran ? 0 : 1, label);
      assert.equal(result.loop.review?.verdict, ran ? undefined : 'BLOCKED', label);
    }
  }
});

test('the tool definition offers the loop', () => {
  assert.equal(getCanonicalDelegateToolDefinition().inputSchema.properties.loop.type, 'boolean');
});

/** A CLI that answers each turn with the next list of warnings, and of denials when given. */
async function withWarningTurns(turns, run, denials = []) {
  const original = adapterRegistry.agy;
  let turn = 0;
  adapterRegistry.agy = {
    id: 'agy',
    name: 'fixture',
    probe: async () => ({ installed: true, executionSupported: true, config: { defaultModel: AGY_MODEL } }),
    execute: async (_prompt, options) => {
      for (const message of turns[turn++]) options.onEvent({ type: 'warning', message });
      return {
        status: 'completed',
        isError: false,
        truncated: false,
        continuationAvailable: true,
        nativeSessionId: '11111111-2222-3333-4444-555555555555',
        model: AGY_MODEL,
        output: `Report ${turn}.`,
        denials: denials[turn - 1],
      };
    },
  };
  try {
    return await run();
  } finally {
    adapterRegistry.agy = original;
  }
}
const delegateOnAgy = (options, repo = fixtureRepo(tempDir)) =>
  executeDelegation('Change it', 'Change it', { backend: 'agy', model: AGY_MODEL }, repo, [], null, null, {
    ...approve,
    requireEnvelope: false,
    ...options,
  });
const failingLoop = (first, turn) =>
  superviseChange(first, { checks: [FAIL], cwd: tempDir, signal: null, remainingMs: () => 60000, fix: turn.fix, review: async () => null });

test('the loop keeps the denied actions of its first turn, marked as earlier (#407)', async () => {
  const repo = fixtureRepo(tempDir);
  const marker = path.join(repo, '.git', 'fixed');
  const check = `${node} -e "process.exit(require('fs').existsSync(${JSON.stringify(marker).replaceAll('"', "'")})?0:3)"`;
  const saved = { path: process.env.AGY_PATH, mode: process.env.coagent8_FIXTURE_MODE };
  process.env.AGY_PATH = path.resolve(__dirname, '../../fixtures/agy-cli/agy.cjs');
  process.env.coagent8_FIXTURE_MODE = 'step-rule';
  try {
    const result = await delegateOnAgy(
      {
        supervise: (first, turn) =>
          superviseChange(first, {
            checks: [check],
            cwd: repo,
            signal: null,
            remainingMs: () => 60000,
            fix: (prompt, last, onStart) => {
              process.env.coagent8_FIXTURE_MODE = 'ok';
              fs.writeFileSync(marker, '');
              return turn.fix(prompt, last, onStart);
            },
            review: async () => reviewResult('READY'),
          }),
      },
      repo,
    );
    assert.equal(result.loop.outcome, 'passed');
    assert.equal(result.loop.fixRounds, 1);
    const denied = result.warnings.filter(warning => warning.includes('run_command, write_file'));
    assert.equal(denied.length, 1, JSON.stringify(result.warnings));
    assert.match(denied[0], /^Earlier turn: agy denied actions/);
  } finally {
    for (const [name, value] of [
      ['AGY_PATH', saved.path],
      ['coagent8_FIXTURE_MODE', saved.mode],
    ]) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
});

test('over two fix rounds earlier warnings are marked once, not repeated, and capped (#407)', async () => {
  const turns = [
    ['A1', 'A2', 'A3', 'Same', 'Last'],
    ['B1', 'Same', 'B2'],
    ['Last', 'C1'],
  ];
  const result = await withWarningTurns(turns, () => delegateOnAgy({ supervise: failingLoop }));
  assert.equal(result.loop.fixRounds, 2);
  assert.deepEqual(result.warnings, [
    'Last',
    'C1',
    // The joint cap of five takes the oldest.
    'Earlier turn: B1',
    'Earlier turn: Same',
    'Earlier turn: B2',
    'Earlier turn: A1',
    'Earlier turn: A2',
  ]);
});

test('fix rounds keep the denied access of earlier turns, equal denials once (#407)', async () => {
  const read = { operation: 'read', path: '/outside/a.txt', reason: 'sandbox' };
  const write = { operation: 'write', path: '/outside/a.txt', reason: 'sandbox' };
  const result = await withWarningTurns([[], [], []], () => delegateOnAgy({ supervise: failingLoop }), [[read, write], [{ ...read }]]);
  assert.equal(result.loop.fixRounds, 2);
  assert.deepEqual(result.result.denials, [read, write]);
  assert.ok(result.warnings.includes('The worker was denied access and changed no file.'), JSON.stringify(result.warnings));
});

test('a fix turn refused before it starts leaves the warnings unmarked (#407)', async () => {
  const result = await withWarningTurns([['Still current']], () =>
    delegateOnAgy({
      supervise: failingLoop,
      beforeRound: async () => {
        throw new ToolError('ROOT_LIMIT', 'no calls left');
      },
    }),
  );
  assert.equal(result.loop.outcome, 'needs_input');
  assert.deepEqual(result.warnings, ['Still current']);
});

test('the turn of a delivered message keeps the earlier warning, marked (#407)', async () => {
  const messages = createTaskMessages();
  messages.push('One more thing');
  // The turn of a message runs within the task's budget.
  const budget = createExecutionBudget({ totalBudgetMs: 120000 });
  const context = { abortSignal: budget.executionSignal, budget, timeoutMs: budget.remainingExecutionMs() };
  let result;
  try {
    result = await withWarningTurns([['From the first turn'], ['From the message turn']], () =>
      delegateOnAgy({ budget, context, messages, messagePrompt: texts => texts.join('\n') }),
    );
  } finally {
    budget.dispose();
  }
  assert.equal(result.result.output, 'Report 2.');
  assert.deepEqual(result.warnings, ['From the message turn', 'Earlier turn: From the first turn']);
});

test(
  'a loop does not pass when a worker process tree was not confirmed ended (#211 review)',
  { skip: process.platform === 'win32' ? false : 'the job helper runs on Windows only' },
  async () => {
    const { requiredJobHelperObserver } = require('../../../src/execution/process.ts');
    const { UNCONFIRMED_WORKER_TREE } = require('../../../src/execution/delegation.ts');
    const repo = fixtureRepo(tempDir);
    const result = await executeDelegation('Change it', 'Change it', { backend: 'codex', model: MODEL }, repo, [], null, null, {
      ...approve,
      requireEnvelope: false,
      supervise: async first => {
        // What the helper reports when a worker's tree outlived its turn.
        requiredJobHelperObserver()?.();
        return { ...first, loop: { outcome: 'passed', fixRounds: 0, checks: [] } };
      },
    });
    assert.equal(result.loop.outcome, 'worker_failed');
    assert.equal(result.loop.detail, UNCONFIRMED_WORKER_TREE);
    assert.ok(fs.existsSync(path.join(repo, '.git', 'coagent8-writer.json')), 'the work tree stays reserved');
  },
);
