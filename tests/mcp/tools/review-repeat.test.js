require('../../helpers/open-state.cjs');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

// AX-007c: an unchanged repeat review (same snapshot, target, task, reviewer checks, backend, model,
// effort and project profile, in a live session of the same workspace, after complete coverage, without
// server checks and not for a message round) starts no model turn and refers to the earlier server verdict.

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent8-review-repeat-'));
process.env.coagent8_DIR = path.join(tempDir, 'data');
const { adapterRegistry } = require('../../../src/backends/registry.ts');
const { handleReview } = require('../../../src/mcp/tools/review.tool.ts');
const { handleSession, handleCancelSession } = require('../../../src/mcp/tools/session.tool.ts');
const { claimTaskContinuation, createTaskHandle, readTask, releaseTaskContinuation, writeTask } = require('../../../src/sessions/tasks.ts');
const { saveConfig } = require('../../../src/config.ts');
const { createSession, updateSession, getSession, acquireSessionTurn, releaseSessionTurn } = require('../../../src/sessions/session.ts');
const { ToolError } = require('../../../src/contracts/index.ts');
const { readResult } = require('../../helpers/result.cjs');
const { interceptLists } = require('../../helpers/records.cjs');
const original = { agy: adapterRegistry.agy, codex: adapterRegistry.codex };
test.after(() => {
  Object.assign(adapterRegistry, original);
  fs.rmSync(tempDir, { recursive: true, force: true });
});

const approve = { askConsent: async () => ({ approved: true, remember: false }) };
function fixtureRepo(name) {
  const repo = path.join(tempDir, name);
  fs.mkdirSync(repo);
  const git = (...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8', windowsHide: true }).trim();
  git('init', '-q');
  git('config', 'user.name', 'Fixture');
  git('config', 'user.email', 'fixture@example.invalid');
  fs.writeFileSync(path.join(repo, 'a.ts'), 'export const a = 1;\n');
  git('add', '.');
  git('commit', '-qm', 'base');
  fs.writeFileSync(path.join(repo, 'a.ts'), 'export const a = 2;\n');
  return { repo, git };
}

/** Fixture reviewers that count their turns; `answer` builds the reply from the prompt. */
function installReviewers(
  answer = snapshot =>
    [
      'REVIEW: 1',
      `SNAPSHOT: ${snapshot}`,
      'COVERAGE: COMPLETE',
      'VERDICT: READY',
      'Reviewed: a.ts',
      'CHECKS: typecheck=NOT_RUN; tests=NOT_RUN',
      'END_REVIEW',
    ].join('\n'),
) {
  const turns = { agy: 0, codex: 0 };
  for (const id of ['agy', 'codex']) {
    adapterRegistry[id] = {
      id,
      name: 'fixture',
      probe: async () => ({ installed: true, executionSupported: true, config: { defaultModel: 'fixture-model' } }),
      execute: async (prompt, options) => {
        turns[id]++;
        const nativeSessionId = id === 'agy' ? '11111111-2222-3333-4444-55555555555' + turns[id] : `codex-thread-${turns[id]}`;
        return {
          status: 'completed',
          isError: false,
          truncated: false,
          continuationAvailable: true,
          nativeSessionId,
          model: options.model,
          output: answer(prompt.match(/^SNAPSHOT: (.+)$/m)?.[1] ?? 'server-owned'),
        };
      },
    };
  }
  return turns;
}

test('an unchanged repeat review starts no model turn, refers to the earlier verdict and retains session_handle', async () => {
  const { repo } = fixtureRepo('unchanged');
  const turns = installReviewers();
  await saveConfig({ defaultBackend: 'agy', routing: { strategy: 'fixed', allowedBackends: ['agy', 'codex'] } });
  const first = readResult(await handleReview('review', { mode: 'sync' }, repo, null, null, approve));
  assert.equal(turns.agy, 1);
  assert.equal(first.verdict, 'READY');
  assert.equal(first.reason, 'typecheck and tests not run');
  assert.ok(first.sessionHandle);
  const second = await handleReview('review', { mode: 'sync' }, repo, null, null, approve);
  const repeat = readResult(second);
  assert.equal(turns.agy, 1, 'the second identical request costs no turn');
  assert.match(
    repeat.answer,
    new RegExp(
      `^No model turn: this request matches a completed review with complete coverage and input \\(same snapshot, target, task, reviewer checks, backend, model and reasoning effort\\) in session ${first.sessionHandle}, completed `,
    ),
  );
  assert.match(
    repeat.answer,
    /Change the code, the target, the task or the reasoning effort, or choose another backend or model, to review again/,
  );
  assert.equal(repeat.verdict, first.verdict, 'the earlier server verdict is reported');
  assert.equal(repeat.reason, first.reason);
  assert.equal(repeat.sessionHandle, first.sessionHandle, 'retains the workspace session_handle in the refusal footer (FEEDBACK-060f4)');
  assert.equal(repeat.continuationAvailable, true, 'retained session remains ready for continuation');
  assert.equal(repeat.historyAvailable, true, 'zero-turn refusal does not mark existing session history as missing');
  assert.ok(second.content[0].text.length < 2000, 'the reference is bounded');

  // Caller can read history directly with the retained handle without calling session action: list
  const hist = await handleSession({ action: 'history', session_handle: repeat.sessionHandle, workspace_path: repo });
  assert.ok(hist.structuredContent.events.length > 0);

  // If the caller explicitly passed another valid session_handle in the same workspace, that handle is retained
  const otherSameWorkspace = await createSession('agy', repo, '11111111-2222-3333-4444-555555555599');
  const repeatWithExplicit = readResult(
    await handleReview('review', { mode: 'sync', session_handle: otherSameWorkspace.sessionHandle }, repo, null, null, approve),
  );
  assert.equal(turns.agy, 1);
  assert.equal(repeatWithExplicit.sessionHandle, otherSameWorkspace.sessionHandle);
  assert.equal(repeatWithExplicit.continuationAvailable, true);

  // If the matched session has no native threadId or is busy running a turn, the handle is retained with (finished)
  await updateSession(first.sessionHandle, { threadId: null });
  const repeatFinished = readResult(await handleReview('review', { mode: 'sync' }, repo, null, null, approve));
  assert.equal(repeatFinished.sessionHandle, first.sessionHandle);
  assert.equal(repeatFinished.continuationAvailable, false);
  await updateSession(first.sessionHandle, { threadId: '11111111-2222-3333-4444-555555555551' });

  const busyTurn = await acquireSessionTurn(otherSameWorkspace.sessionHandle);
  assert.equal(busyTurn.ok, true);
  try {
    const repeatBusy = readResult(
      await handleReview('review', { mode: 'sync', session_handle: otherSameWorkspace.sessionHandle }, repo, null, null, approve),
    );
    assert.equal(repeatBusy.sessionHandle, otherSameWorkspace.sessionHandle);
    assert.equal(repeatBusy.continuationAvailable, false);
  } finally {
    await releaseSessionTurn(otherSameWorkspace.sessionHandle, busyTurn.data.token);
  }

  // If another turn acquires the explicit session_handle during async preparation, re-reading marks it (finished)
  const baseProbe = adapterRegistry.agy.probe;
  let acquiredDuringPrep = null;
  adapterRegistry.agy.probe = async (...probeArgs) => {
    acquiredDuringPrep = await acquireSessionTurn(otherSameWorkspace.sessionHandle);
    assert.equal(acquiredDuringPrep.ok, true);
    return baseProbe(...probeArgs);
  };
  try {
    const repeatBusyDuringPrep = readResult(
      await handleReview('review', { mode: 'sync', session_handle: otherSameWorkspace.sessionHandle }, repo, null, null, approve),
    );
    assert.equal(repeatBusyDuringPrep.sessionHandle, otherSameWorkspace.sessionHandle);
    assert.equal(repeatBusyDuringPrep.continuationAvailable, false);
  } finally {
    adapterRegistry.agy.probe = baseProbe;
    if (acquiredDuringPrep?.ok) {
      await releaseSessionTurn(otherSameWorkspace.sessionHandle, acquiredDuringPrep.data.token);
    }
  }

  // Caller can continue with the retained handle after changing the code
  fs.writeFileSync(path.join(repo, 'a.ts'), 'export const a = 4;\n');
  const continued = readResult(
    await handleReview('review', { mode: 'sync', session_handle: repeat.sessionHandle }, repo, null, null, approve),
  );
  assert.equal(turns.agy, 2);
  assert.equal(continued.sessionHandle, repeat.sessionHandle);
  assert.equal(continued.turn, 2);

  // Another workspace never matches or discloses the first workspace's session_handle
  const { repo: otherRepo } = fixtureRepo('unchanged-other-workspace');
  await assert.rejects(
    async () => handleReview('review', { mode: 'sync', session_handle: repeat.sessionHandle }, otherRepo, null, null, approve),
    /belongs to another workspace/,
  );
  assert.equal(turns.agy, 2, 'cross-workspace handle rejection starts no turn');
  const otherFirst = readResult(await handleReview('review', { mode: 'sync' }, otherRepo, null, null, approve));
  assert.equal(turns.agy, 3, 'identical diff in another workspace runs its own review');
  assert.notEqual(otherFirst.sessionHandle, repeat.sessionHandle);
  assert.ok(!otherFirst.text.includes(repeat.sessionHandle), 'never discloses another workspace handle');
});

test('a changed snapshot, target, model or backend proceeds', async () => {
  const { repo, git } = fixtureRepo('changes');
  const turns = installReviewers();
  await saveConfig({ defaultBackend: 'agy', routing: { strategy: 'fixed', allowedBackends: ['agy', 'codex'] } });
  await handleReview('review', { mode: 'sync' }, repo, null, null, approve);
  assert.equal(turns.agy, 1);
  fs.writeFileSync(path.join(repo, 'a.ts'), 'export const a = 3;\n');
  await handleReview('review', { mode: 'sync' }, repo, null, null, approve);
  assert.equal(turns.agy, 2, 'changed snapshot');
  git('add', '.');
  await handleReview('review', { mode: 'sync', target: 'staged' }, repo, null, null, approve);
  assert.equal(turns.agy, 3, 'changed target');
  await handleReview('review', { mode: 'sync', target: 'staged', model: 'fixture-model-b' }, repo, null, null, approve);
  assert.equal(turns.agy, 4, 'changed model');
  await handleReview('review', { mode: 'sync', target: 'staged', backend: 'codex' }, repo, null, null, approve);
  assert.equal(turns.codex, 1, 'changed backend');
  await handleReview('review', { mode: 'sync', target: 'staged', backend: 'codex' }, repo, null, null, approve);
  assert.equal(turns.codex, 1, 'and its own repeat is refused');
});

test('a turn without a complete envelope is not a judgement and may be repeated', async () => {
  const { repo } = fixtureRepo('unjudged');
  const turns = installReviewers(() => 'Looks fine to me.');
  await saveConfig({ defaultBackend: 'agy', routing: { strategy: 'fixed', allowedBackends: ['agy'] } });
  assert.equal(
    readResult(await handleReview('review', { mode: 'sync' }, repo, null, null, approve)).reason,
    'Answer has no State Envelope',
  );
  await handleReview('review', { mode: 'sync' }, repo, null, null, approve);
  assert.equal(turns.agy, 2);
});

test('sessions that cannot be read are reported and the review runs', async t => {
  const { repo } = fixtureRepo('unreadable');
  const turns = installReviewers();
  await saveConfig({ defaultBackend: 'agy', routing: { strategy: 'fixed', allowedBackends: ['agy'] } });
  await handleReview('review', { mode: 'sync' }, repo, null, null, approve);
  const endIntercept = interceptLists('sessions', () => {
    throw Object.assign(new Error('EACCES: simulated'), { code: 'EACCES' });
  });
  t.after(endIntercept);
  const result = readResult(await handleReview('review', { mode: 'sync' }, repo, null, null, approve));
  endIntercept();
  assert.equal(turns.agy, 2, 'never a silent pass: the review ran');
  assert.ok(
    result.warnings.some(warning => /^Repeat-review check unavailable, so this review ran: .*EACCES/.test(warning)),
    result.warnings.join('\n'),
  );
});

test('disabled history still refuses an unchanged repeat: the outcome lives in the session record', async t => {
  const previous = process.env.coagent8_HISTORY;
  process.env.coagent8_HISTORY = 'off';
  t.after(() => {
    if (previous === undefined) delete process.env.coagent8_HISTORY;
    else process.env.coagent8_HISTORY = previous;
  });
  const { repo } = fixtureRepo('history-off');
  const turns = installReviewers();
  await saveConfig({ defaultBackend: 'agy', routing: { strategy: 'fixed', allowedBackends: ['agy'] } });
  await handleReview('review', { mode: 'sync' }, repo, null, null, approve);
  const repeat = readResult(await handleReview('review', { mode: 'sync' }, repo, null, null, approve));
  assert.equal(turns.agy, 1);
  assert.match(repeat.answer, /^No model turn/);
});

test('a review ending with PARTIAL coverage and BLOCKED is retried without and with session_handle', async () => {
  const { repo } = fixtureRepo('partial-blocked-retry');
  let round = 0;
  const turns = installReviewers(snapshot => {
    round++;
    if (round === 1) {
      return [
        'REVIEW: 1',
        `SNAPSHOT: ${snapshot}`,
        'COVERAGE: PARTIAL',
        'VERDICT: BLOCKED',
        'Blocked: Read-only filesystem access was denied',
        'CHECKS: typecheck=NOT_RUN; tests=NOT_RUN',
        'END_REVIEW',
      ].join('\n');
    }
    return [
      'REVIEW: 2',
      `SNAPSHOT: ${snapshot}`,
      'COVERAGE: COMPLETE',
      'VERDICT: READY',
      'Reviewed: a.ts',
      'CHECKS: typecheck=NOT_RUN; tests=NOT_RUN',
      'END_REVIEW',
    ].join('\n');
  });
  // Manual retries are what this checks, so the server does not continue a partial review itself.
  await saveConfig({ defaultBackend: 'agy', routing: { strategy: 'fixed', allowedBackends: ['agy'] }, review: { maxContinuations: 0 } });

  const first = readResult(await handleReview('review', { mode: 'sync' }, repo, null, null, approve));
  assert.equal(turns.agy, 1);
  assert.equal(first.verdict, 'BLOCKED');
  assert.match(first.reason, /Review coverage is partial/);
  assert.ok(first.sessionHandle);

  // Retry without session_handle on the exact same snapshot
  const retryWithoutHandle = readResult(await handleReview('review', { mode: 'sync' }, repo, null, null, approve));
  assert.equal(turns.agy, 2, 'unchanged retry without session_handle starts a new model turn');
  assert.equal(retryWithoutHandle.verdict, 'READY');

  // Retry with session_handle on a separate partial review
  const { repo: repo2 } = fixtureRepo('partial-blocked-handle');
  round = 0;
  const turns2 = installReviewers(snapshot => {
    round++;
    return [
      `REVIEW: ${round}`,
      `SNAPSHOT: ${snapshot}`,
      round === 1 ? 'COVERAGE: PARTIAL' : 'COVERAGE: COMPLETE',
      round === 1 ? 'VERDICT: BLOCKED' : 'VERDICT: READY',
      ...(round === 1 ? ['Blocked: Read-only filesystem access was denied'] : ['Reviewed: a.ts']),
      'CHECKS: typecheck=NOT_RUN; tests=NOT_RUN',
      'END_REVIEW',
    ].join('\n');
  });
  const firstWithHandle = readResult(await handleReview('review', { mode: 'sync' }, repo2, null, null, approve));
  assert.equal(turns2.agy, 1);
  assert.equal(firstWithHandle.verdict, 'BLOCKED');

  const retryWithHandle = readResult(
    await handleReview('review', { mode: 'sync', session_handle: firstWithHandle.sessionHandle }, repo2, null, null, approve),
  );
  assert.equal(turns2.agy, 2, 'unchanged retry with session_handle starts a new model turn');
  assert.equal(retryWithHandle.sessionHandle, firstWithHandle.sessionHandle);
  assert.equal(retryWithHandle.verdict, 'READY');
  await saveConfig({ defaultBackend: 'agy', routing: { strategy: 'fixed', allowedBackends: ['agy'] }, review: undefined });
});

test('incomplete collected input is retried even if reviewer reported COVERAGE: COMPLETE', async () => {
  const { repo } = fixtureRepo('incomplete-input-retry');
  fs.writeFileSync(path.join(repo, 'too-large.txt'), 'x'.repeat(256 * 1024 + 1));
  const turns = installReviewers(snapshot =>
    [
      'REVIEW: 1',
      `SNAPSHOT: ${snapshot}`,
      'COVERAGE: COMPLETE',
      'VERDICT: READY',
      'Reviewed: image.png',
      'CHECKS: typecheck=NOT_RUN; tests=NOT_RUN',
      'END_REVIEW',
    ].join('\n'),
  );
  await saveConfig({ defaultBackend: 'agy', routing: { strategy: 'fixed', allowedBackends: ['agy'] } });

  const first = readResult(await handleReview('review', { mode: 'sync' }, repo, null, null, approve));
  assert.equal(turns.agy, 1);
  assert.equal(first.verdict, 'BLOCKED');
  assert.match(first.reason, /Review input is incomplete/);

  // Retrying the unchanged workspace starts another model turn because collected input is incomplete
  const second = readResult(await handleReview('review', { mode: 'sync' }, repo, null, null, approve));
  assert.equal(turns.agy, 2, 'incomplete collected input suppresses deduplication');
});

test('a READY with a binary change repeats only while the binary bytes are unchanged (FEEDBACK-070d)', async () => {
  const { repo } = fixtureRepo('binary-identity-repeat');
  fs.writeFileSync(path.join(repo, 'image.png'), Buffer.from([0x89, 0x50, 0, 1, 2, 3]));
  const turns = installReviewers(snapshot =>
    [
      'REVIEW: 1',
      `SNAPSHOT: ${snapshot}`,
      'COVERAGE: COMPLETE',
      'VERDICT: READY',
      'Reviewed: image.png',
      'CHECKS: typecheck=NOT_RUN; tests=NOT_RUN',
      'END_REVIEW',
    ].join('\n'),
  );
  await saveConfig({ defaultBackend: 'agy', routing: { strategy: 'fixed', allowedBackends: ['agy'] } });

  const first = readResult(await handleReview('review', { mode: 'sync' }, repo, null, null, approve));
  assert.equal(first.verdict, 'READY');
  assert.match(first.reason, /1 binary file not reviewed/);
  readResult(await handleReview('review', { mode: 'sync', session_handle: first.sessionHandle }, repo, null, null, approve));
  assert.equal(turns.agy, 1, 'an unchanged repeat costs no turn');
  fs.writeFileSync(path.join(repo, 'image.png'), Buffer.from([0x89, 0x50, 0, 9, 9, 9]));
  readResult(await handleReview('review', { mode: 'sync', session_handle: first.sessionHandle }, repo, null, null, approve));
  assert.equal(turns.agy, 2, 'other binary bytes are another snapshot');
});

test('a typed execution failure is retried and starts a new model turn', async () => {
  const { repo } = fixtureRepo('execution-failure-retry');
  let fail = true;
  let attempts = 0;
  adapterRegistry.agy = {
    id: 'agy',
    name: 'fixture',
    probe: async () => ({ installed: true, executionSupported: true, config: { defaultModel: 'fixture-model' } }),
    execute: async (prompt, options) => {
      attempts++;
      if (fail) {
        fail = false;
        throw new ToolError('EXECUTION_FAILED', 'Simulated execution error');
      }
      return {
        status: 'completed',
        isError: false,
        truncated: false,
        continuationAvailable: true,
        nativeSessionId: '11111111-2222-3333-4444-555555555551',
        model: options.model,
        output: [
          'REVIEW: 1',
          'COVERAGE: COMPLETE',
          'VERDICT: READY',
          'Reviewed: a.ts',
          'CHECKS: typecheck=NOT_RUN; tests=NOT_RUN',
          'END_REVIEW',
        ].join('\n'),
      };
    },
  };
  await saveConfig({ defaultBackend: 'agy', routing: { strategy: 'fixed', allowedBackends: ['agy'] } });

  const first = readResult(await handleReview('review', { mode: 'sync' }, repo, null, null, approve));
  assert.equal(attempts, 1);
  assert.ok(first.error);
  assert.equal(first.error.code, 'EXECUTION_FAILED');
  assert.equal(first.verdict, 'NOT_RUN');

  // Retry starts a new model turn and succeeds
  const second = readResult(await handleReview('review', { mode: 'sync' }, repo, null, null, approve));
  assert.equal(attempts, 2, 'retry starts a new execution attempt');
  assert.equal(second.verdict, 'READY');
});

test('a review that failed before a native thread existed is retried with its session_handle', async () => {
  const { repo } = fixtureRepo('execution-failure-handle-retry');
  let fail = true;
  const resumed = [];
  adapterRegistry.agy = {
    id: 'agy',
    name: 'fixture',
    probe: async () => ({ installed: true, executionSupported: true, config: { defaultModel: 'fixture-model' } }),
    execute: async (prompt, options) => {
      resumed.push(options.nativeSessionId ?? null);
      if (fail) {
        fail = false;
        throw new ToolError('EXECUTION_FAILED', 'Simulated execution error');
      }
      return {
        status: 'completed',
        isError: false,
        truncated: false,
        continuationAvailable: true,
        nativeSessionId: '11111111-2222-3333-4444-555555555552',
        model: options.model,
        output: [
          'REVIEW: 1',
          'COVERAGE: COMPLETE',
          'VERDICT: READY',
          'Reviewed: a.ts',
          'CHECKS: typecheck=NOT_RUN; tests=NOT_RUN',
          'END_REVIEW',
        ].join('\n'),
      };
    },
  };
  await saveConfig({ defaultBackend: 'agy', routing: { strategy: 'fixed', allowedBackends: ['agy'] } });

  const first = readResult(await handleReview('review', { mode: 'sync' }, repo, null, null, approve));
  assert.equal(first.error?.code, 'EXECUTION_FAILED');
  assert.equal(first.verdict, 'NOT_RUN');
  assert.ok(first.sessionHandle, 'the failed review returns its session_handle');
  assert.equal(getSession(first.sessionHandle).threadId, null);

  const second = readResult(await handleReview('review', { mode: 'sync', session_handle: first.sessionHandle }, repo, null, null, approve));
  assert.ok(!second.error, 'the retry is not refused');
  assert.equal(second.verdict, 'READY');
  assert.equal(second.sessionHandle, first.sessionHandle, 'the retry runs in the same session');
  assert.deepEqual(resumed, [null, null], 'the retry starts a fresh native thread');
  assert.equal(getSession(first.sessionHandle).threadId, '11111111-2222-3333-4444-555555555552');
});

test('a legacy session record without coverage is ignored and retried', async () => {
  const { repo } = fixtureRepo('legacy-record-retry');
  const turns = installReviewers();
  await saveConfig({ defaultBackend: 'agy', routing: { strategy: 'fixed', allowedBackends: ['agy'] } });

  const first = readResult(await handleReview('review', { mode: 'sync' }, repo, null, null, approve));
  assert.equal(turns.agy, 1);
  const s = getSession(first.sessionHandle);
  assert.ok(s && s.lastReview);
  const snapshot = s.lastReview.snapshot;

  // Clear first session's lastReview and create a legacy session record where lastReview has no coverage field
  await updateSession(first.sessionHandle, { lastReview: undefined });
  const legacySession = await createSession('agy', repo, '11111111-2222-3333-4444-555555555588');
  await updateSession(legacySession.sessionHandle, {
    lastReview: {
      snapshot,
      scope: 'Uncommitted working changes (staged, unstaged, untracked)',
      model: 'fixture-model',
      verdict: 'READY',
      completedAt: new Date().toISOString(),
    },
  });

  // Repeating should ignore the legacy record lacking coverage and start a new model turn
  const repeat = readResult(await handleReview('review', { mode: 'sync' }, repo, null, null, approve));
  assert.equal(turns.agy, 2, 'record without coverage is ignored so review runs again');
  assert.equal(repeat.verdict, 'READY');
});

test('an unchanged complete BLOCKED review with findings still deduplicates (AX-007c)', async () => {
  const { repo } = fixtureRepo('complete-blocked-dedup');
  const turns = installReviewers(snapshot =>
    [
      'REVIEW: 1',
      `SNAPSHOT: ${snapshot}`,
      'COVERAGE: COMPLETE',
      'VERDICT: BLOCKED',
      'Reviewed: a.ts',
      '[P1] a.ts:1',
      'Problem: Security flaw',
      'Evidence: a.ts:1',
      'Fix: Fix the flaw',
      'CHECKS: typecheck=PASS; tests=PASS',
      'END_REVIEW',
    ].join('\n'),
  );
  await saveConfig({ defaultBackend: 'agy', routing: { strategy: 'fixed', allowedBackends: ['agy'] } });

  const first = readResult(await handleReview('review', { mode: 'sync' }, repo, null, null, approve));
  assert.equal(turns.agy, 1);
  assert.equal(first.verdict, 'BLOCKED');
  assert.match(first.reason, /Blocker issue \[P1\/P2\] reported/);

  const repeat = readResult(await handleReview('review', { mode: 'sync' }, repo, null, null, approve));
  assert.equal(turns.agy, 1, 'complete BLOCKED review still deduplicates without a model turn');
  assert.match(repeat.answer, /^No model turn/);
  assert.equal(repeat.verdict, 'BLOCKED');
});

test('an unchanged repeat after a review blocked by filesystem denials starts a new model turn', async () => {
  const { repo } = fixtureRepo('denial-blocked-retry');
  let round = 0;
  adapterRegistry.codex = {
    id: 'codex',
    name: 'fixture',
    probe: async () => ({ installed: true, executionSupported: true, config: { defaultModel: 'fixture-model' } }),
    execute: async (_prompt, options) => {
      round++;
      if (round === 1) {
        return {
          status: 'completed',
          isError: false,
          truncated: false,
          continuationAvailable: true,
          nativeSessionId: 'codex-thread-1',
          model: options.model,
          output: [
            'REVIEW: 1',
            'COVERAGE: COMPLETE',
            'VERDICT: READY',
            'Reviewed: a.ts',
            'CHECKS: typecheck=PASS; tests=PASS',
            'END_REVIEW',
          ].join('\n'),
          denials: [{ path: 'a.ts', operation: 'read', reason: 'Permission denied' }],
        };
      }
      return {
        status: 'completed',
        isError: false,
        truncated: false,
        continuationAvailable: true,
        nativeSessionId: 'codex-thread-2',
        model: options.model,
        output: [
          'REVIEW: 2',
          'COVERAGE: COMPLETE',
          'VERDICT: READY',
          'Reviewed: a.ts',
          'CHECKS: typecheck=PASS; tests=PASS',
          'END_REVIEW',
        ].join('\n'),
      };
    },
  };
  await saveConfig({ defaultBackend: 'codex', routing: { strategy: 'fixed', allowedBackends: ['codex'] } });

  const first = readResult(await handleReview('review', { mode: 'sync' }, repo, null, null, approve));
  assert.equal(round, 1);
  assert.equal(first.verdict, 'BLOCKED');
  assert.match(first.reason, /Filesystem access to required review scope was denied: a\.ts/);
  assert.match(first.reason, /Review coverage is partial/);

  // Unchanged repeat: because round 1 was blocked by denials (forcing PARTIAL coverage and judged=false),
  // it must not be suppressed by findCompletedReview; it must start a new model turn.
  const second = readResult(await handleReview('review', { mode: 'sync' }, repo, null, null, approve));
  assert.equal(round, 2, 'unchanged repeat after denial-blocked review starts a new model turn');
  assert.equal(second.verdict, 'READY');

  // Retry with explicit session_handle also starts a new model turn
  const { repo: repo2 } = fixtureRepo('denial-blocked-handle');
  round = 0;
  const firstWithHandle = readResult(await handleReview('review', { mode: 'sync' }, repo2, null, null, approve));
  assert.equal(round, 1);
  assert.equal(firstWithHandle.verdict, 'BLOCKED');
  const retryWithHandle = readResult(
    await handleReview('review', { mode: 'sync', session_handle: firstWithHandle.sessionHandle }, repo2, null, null, approve),
  );
  assert.equal(round, 2, 'unchanged repeat with session_handle starts a new model turn');
  assert.equal(retryWithHandle.verdict, 'READY');
});

test('ENVELOPE-001: a server-terminated review is judged and deduplicated; a length-limited one stays retryable', async () => {
  await saveConfig({ defaultBackend: 'agy', routing: { strategy: 'fixed', allowedBackends: ['agy', 'codex'] } });
  // No END_REVIEW from the model: CHECKS is last and the turn completed.
  const { repo } = fixtureRepo('server-terminated');
  const turns = installReviewers(snapshot =>
    [
      'REVIEW: 1',
      `SNAPSHOT: ${snapshot}`,
      'COVERAGE: COMPLETE',
      'VERDICT: READY',
      'Reviewed: a.ts',
      'CHECKS: typecheck=NOT_RUN; tests=NOT_RUN',
    ].join('\n'),
  );
  const first = await handleReview('review', { mode: 'sync' }, repo, null, null, approve);
  assert.equal(readResult(first).verdict, 'READY');
  assert.match(first.content[0].text, /CHECKS: typecheck=NOT_RUN; tests=NOT_RUN\nEND_REVIEW\n/, 'the server appended the terminator');
  await handleReview('review', { mode: 'sync' }, repo, null, null, approve);
  assert.equal(turns.agy, 1, 'the judged review deduplicates an unchanged repeat');

  // The backend reports a stop at the length limit: blocked, not recorded, so a repeat runs again.
  const limited = fixtureRepo('length-limited');
  let limitedTurns = 0;
  adapterRegistry.agy = {
    id: 'agy',
    name: 'fixture',
    probe: async () => ({ installed: true, executionSupported: true, config: { defaultModel: 'fixture-model' } }),
    execute: async () => {
      limitedTurns++;
      return {
        status: 'completed',
        isError: false,
        truncated: false,
        lengthLimited: true,
        continuationAvailable: true,
        nativeSessionId: `11111111-2222-3333-4444-66666666666${limitedTurns}`,
        model: 'fixture-model',
        output: [
          'REVIEW: 1',
          'COVERAGE: COMPLETE',
          'VERDICT: READY',
          'Reviewed: a.ts',
          'CHECKS: typecheck=NOT_RUN; tests=NOT_RUN',
          'END_REVIEW',
        ].join('\n'),
      };
    },
  };
  const blocked = readResult(await handleReview('review', { mode: 'sync' }, limited.repo, null, null, approve));
  assert.equal(blocked.verdict, 'BLOCKED');
  assert.match(blocked.reason, /stopped at its output length limit/);
  await handleReview('review', { mode: 'sync' }, limited.repo, null, null, approve);
  assert.equal(limitedTurns, 2, 'a length-limited review is never recorded as judged');
});

test('changed instructions start a new model turn while same normalized instructions reuse (#268)', async () => {
  const { repo } = fixtureRepo('instructions-change');
  let round = 0;
  const turns = installReviewers(snapshot => {
    round++;
    if (round === 1) {
      return [
        'REVIEW: 1',
        `SNAPSHOT: ${snapshot}`,
        'COVERAGE: COMPLETE',
        'VERDICT: BLOCKED',
        'Reviewed: a.ts',
        '[P1] a.ts:1',
        'Problem: Out-of-scope finding',
        'Evidence: a.ts:1',
        'Fix: Address or defer',
        'CHECKS: typecheck=PASS; tests=PASS',
        'END_REVIEW',
      ].join('\n');
    }
    return [
      `REVIEW: ${round}`,
      `SNAPSHOT: ${snapshot}`,
      'COVERAGE: COMPLETE',
      'VERDICT: READY',
      'Reviewed: a.ts',
      'CHECKS: typecheck=PASS; tests=PASS',
      'END_REVIEW',
    ].join('\n');
  });
  await saveConfig({ defaultBackend: 'agy', routing: { strategy: 'fixed', allowedBackends: ['agy'] } });

  const first = readResult(await handleReview('review', { mode: 'sync', task: 'Check all changes' }, repo, null, null, approve));
  assert.equal(turns.agy, 1);
  assert.equal(first.verdict, 'BLOCKED');

  // Same instructions reuse the cached verdict
  const sameRepeat = readResult(await handleReview('review', { mode: 'sync', task: 'Check all changes' }, repo, null, null, approve));
  assert.equal(turns.agy, 1);
  assert.equal(sameRepeat.verdict, 'BLOCKED');
  assert.match(sameRepeat.answer, /^No model turn/);

  // Whitespace-only differences normalize to the same instructions and reuse
  const trimmedRepeat = readResult(
    await handleReview('review', { mode: 'sync', task: '  Check all changes \n' }, repo, null, null, approve),
  );
  assert.equal(turns.agy, 1);
  assert.equal(trimmedRepeat.verdict, 'BLOCKED');
  assert.match(trimmedRepeat.answer, /^No model turn/);

  // Changed instructions without session_handle start a new model turn (reproduces #268)
  const freshChanged = readResult(
    await handleReview('review', { mode: 'sync', task: 'Check all changes; deferred finding to #269' }, repo, null, null, approve),
  );
  assert.equal(turns.agy, 2, 'changed instructions without session_handle start a new turn');
  assert.equal(freshChanged.verdict, 'READY');

  // Same new instructions now reuse the new READY verdict
  const sameNewRepeat = readResult(
    await handleReview('review', { mode: 'sync', task: 'Check all changes; deferred finding to #269' }, repo, null, null, approve),
  );
  assert.equal(turns.agy, 2);
  assert.equal(sameNewRepeat.verdict, 'READY');

  // Changed instructions with explicit session_handle also start a new model turn
  const handleChanged = readResult(
    await handleReview(
      'review',
      { mode: 'sync', session_handle: first.sessionHandle, task: 'Focus on error handling' },
      repo,
      null,
      null,
      approve,
    ),
  );
  assert.equal(turns.agy, 3, 'changed instructions with session_handle start a new turn');
  assert.equal(handleChanged.sessionHandle, first.sessionHandle);
  assert.equal(handleChanged.verdict, 'READY');

  // Request with no instructions starts a new model turn when prior reviews all had instructions
  const absentInstructions = readResult(await handleReview('review', { mode: 'sync' }, repo, null, null, approve));
  assert.equal(turns.agy, 4, 'omitted instructions do not match a review with instructions');
  assert.equal(absentInstructions.verdict, 'READY');

  // Empty and whitespace-only instructions match absent instructions
  const emptyRepeat = readResult(await handleReview('review', { mode: 'sync', task: '' }, repo, null, null, approve));
  assert.equal(turns.agy, 4, 'empty instructions match omitted instructions');
  assert.match(emptyRepeat.answer, /^No model turn/);
  const blankRepeat = readResult(await handleReview('review', { mode: 'sync', task: '   \t\n ' }, repo, null, null, approve));
  assert.equal(turns.agy, 4, 'whitespace-only instructions match omitted instructions');
  assert.match(blankRepeat.answer, /^No model turn/);
});

test('a legacy session record without instructionsHash never matches and runs a new turn with or without instructions (#268)', async () => {
  const { repo } = fixtureRepo('legacy-instructions-hash');
  const turns = installReviewers();
  await saveConfig({ defaultBackend: 'agy', routing: { strategy: 'fixed', allowedBackends: ['agy'] } });

  const first = readResult(await handleReview('review', { mode: 'sync' }, repo, null, null, approve));
  assert.equal(turns.agy, 1);
  const s = getSession(first.sessionHandle);
  assert.ok(s && s.lastReview);
  const snapshot = s.lastReview.snapshot;

  // Replace with a legacy session record whose lastReview has coverage: COMPLETE but no instructionsHash field
  await updateSession(first.sessionHandle, { lastReview: undefined });
  const legacySession = await createSession('agy', repo, '11111111-2222-3333-4444-555555555577');
  await updateSession(legacySession.sessionHandle, {
    lastReview: {
      snapshot,
      scope: 'Uncommitted working changes (staged, unstaged, untracked)',
      model: 'fixture-model',
      verdict: 'READY',
      coverage: 'COMPLETE',
      completedAt: new Date().toISOString(),
    },
  });

  // Request with no instructions does not match the legacy record and runs a new turn once
  const noInstr = readResult(await handleReview('review', { mode: 'sync' }, repo, null, null, approve));
  assert.equal(turns.agy, 2, 'legacy record without instructionsHash does not match when no instructions are given');
  assert.notEqual(noInstr.sessionHandle, legacySession.sessionHandle);
  assert.equal(noInstr.verdict, 'READY');

  // Once the upgraded review is stored, a subsequent empty/whitespace request reuses it
  const repeatBlankAfterUpgrade = readResult(await handleReview('review', { mode: 'sync', task: '  ' }, repo, null, null, approve));
  assert.equal(turns.agy, 2, 'subsequent whitespace-only request reuses the upgraded review');
  assert.equal(repeatBlankAfterUpgrade.sessionHandle, noInstr.sessionHandle);
  assert.match(repeatBlankAfterUpgrade.answer, /^No model turn/);

  // Clear the upgraded review so only the legacy record remains, then verify whitespace-only instructions also run a new turn
  await updateSession(noInstr.sessionHandle, { lastReview: undefined });
  const blankInstr = readResult(await handleReview('review', { mode: 'sync', task: '  ' }, repo, null, null, approve));
  assert.equal(turns.agy, 3, 'legacy record without instructionsHash does not match whitespace-only instructions');
  assert.notEqual(blankInstr.sessionHandle, legacySession.sessionHandle);
  assert.equal(blankInstr.verdict, 'READY');

  // Request with non-empty instructions does not match the legacy record and runs a new turn
  await updateSession(blankInstr.sessionHandle, { lastReview: undefined });
  const withInstr = readResult(await handleReview('review', { mode: 'sync', task: 'Focus on edge cases' }, repo, null, null, approve));
  assert.equal(turns.agy, 4, 'legacy record without instructionsHash does not match a request with instructions');
  assert.notEqual(withInstr.sessionHandle, legacySession.sessionHandle);
  assert.equal(withInstr.verdict, 'READY');
});

test('NOT_RUN outcomes (timeout, cancel, rate limit) are never recorded or reused on repeat (#284)', async () => {
  await saveConfig({ defaultBackend: 'agy', routing: { strategy: 'fixed', allowedBackends: ['agy'] } });
  for (const [label, failure, expectedReason] of [
    ['timeout', { status: 'timed_out', error: { code: 'TIMEOUT', message: 'deadline hit', retryable: false } }, 'timed out'],
    ['cancel', { status: 'cancelled', error: { code: 'ABORTED', message: 'cancelled', retryable: false } }, 'cancelled'],
    ['rate-limit', { status: 'failed', error: { code: 'RATE_LIMITED', message: 'quota exhausted', retryable: true } }, 'rate limited'],
  ]) {
    const { repo } = fixtureRepo(`not-run-repeat-${label}`);
    let attempts = 0;
    adapterRegistry.agy = {
      id: 'agy',
      name: 'fixture',
      probe: async () => ({ installed: true, executionSupported: true, config: { defaultModel: 'fixture-model' } }),
      execute: async (_prompt, options) => {
        attempts++;
        if (attempts === 1) {
          return {
            ...failure,
            isError: true,
            output: '',
            truncated: false,
            continuationAvailable: false,
            model: options.model,
          };
        }
        return {
          status: 'completed',
          isError: false,
          truncated: false,
          continuationAvailable: true,
          nativeSessionId: `11111111-2222-3333-4444-77777777777${attempts}`,
          model: options.model,
          output: ['REVIEW: 1', 'COVERAGE: COMPLETE', 'VERDICT: READY', 'Reviewed: a.ts', 'CHECKS: typecheck=NOT_RUN; tests=NOT_RUN'].join(
            '\n',
          ),
        };
      },
    };
    const first = readResult(await handleReview('review', { mode: 'sync' }, repo, null, null, approve));
    assert.equal(first.verdict, 'NOT_RUN', label);
    assert.equal(first.reason, expectedReason, label);
    assert.equal(getSession(first.sessionHandle, { workspace: repo })?.lastReview, undefined, `${label}: NOT_RUN is not stored`);

    const second = readResult(await handleReview('review', { mode: 'sync' }, repo, null, null, approve));
    assert.equal(attempts, 2, `${label}: unchanged repeat starts a new turn`);
    assert.equal(second.verdict, 'READY', label);
  }
});

test('changing reviewer_checks (none -> run and run -> none) starts a new review turn (#296)', async () => {
  await saveConfig({ defaultBackend: 'agy', routing: { strategy: 'fixed', allowedBackends: ['agy'] }, review: undefined });

  const { repo: repo1 } = fixtureRepo('reviewer-checks-none-to-run');
  const turns1 = installReviewers();
  const firstNone = readResult(await handleReview('review', { mode: 'sync', reviewer_checks: 'none' }, repo1, null, null, approve));
  assert.equal(turns1.agy, 1);
  assert.equal(firstNone.verdict, 'READY');

  // Same reviewer_checks ('none', explicit or default) still deduplicates.
  const repeatNone = readResult(await handleReview('review', { mode: 'sync' }, repo1, null, null, approve));
  assert.equal(turns1.agy, 1, 'same reviewer_checks deduplicates');
  assert.equal(repeatNone.verdict, 'READY');

  // Switching none -> run starts a new model turn.
  const switchToRun = readResult(await handleReview('review', { mode: 'sync', reviewer_checks: 'run' }, repo1, null, null, approve));
  assert.equal(turns1.agy, 2, 'none -> run starts a new turn');
  assert.equal(switchToRun.verdict, 'READY');

  // Switching run -> none on a fresh repo also starts a new model turn.
  const { repo: repo2 } = fixtureRepo('reviewer-checks-run-to-none');
  const turns2 = installReviewers();
  const firstRun = readResult(await handleReview('review', { mode: 'sync', reviewer_checks: 'run' }, repo2, null, null, approve));
  assert.equal(turns2.agy, 1);
  assert.equal(firstRun.verdict, 'READY');

  const repeatRun = readResult(await handleReview('review', { mode: 'sync', reviewer_checks: 'run' }, repo2, null, null, approve));
  assert.equal(turns2.agy, 1, 'same reviewer_checks=run deduplicates');
  assert.equal(repeatRun.verdict, 'READY');

  const switchToNone = readResult(await handleReview('review', { mode: 'sync', reviewer_checks: 'none' }, repo2, null, null, approve));
  assert.equal(turns2.agy, 2, 'run -> none starts a new turn');
  assert.equal(switchToNone.verdict, 'READY');
});

test('pre-#296 lastReview without reviewerChecks never matches a new review request', async () => {
  await saveConfig({ defaultBackend: 'agy', routing: { strategy: 'fixed', allowedBackends: ['agy'] }, review: undefined });

  const { repo } = fixtureRepo('legacy-no-reviewer-checks');
  const turns = installReviewers();
  const initial = readResult(await handleReview('review', { mode: 'sync' }, repo, null, null, approve));
  assert.equal(turns.agy, 1);

  // Strip reviewerChecks from the stored record to simulate a pre-#296 session file.
  const recorded = getSession(initial.sessionHandle, { workspace: repo });
  assert.ok(recorded?.lastReview);
  const { reviewerChecks: _dropped, ...legacyReview } = recorded.lastReview;
  await updateSession(initial.sessionHandle, { lastReview: legacyReview });

  const afterUpgrade = readResult(await handleReview('review', { mode: 'sync', reviewer_checks: 'none' }, repo, null, null, approve));
  assert.equal(turns.agy, 2, 'legacy record without reviewerChecks must not satisfy a new none request');
  assert.equal(afterUpgrade.verdict, 'READY');
});

test('changing explicit reasoning_effort starts a new review turn; same effort reuses verdict (#307)', async () => {
  await saveConfig({ defaultBackend: 'codex', routing: { strategy: 'fixed', allowedBackends: ['codex'] }, backends: { codex: {} } });

  const { repo } = fixtureRepo('effort-explicit-change');
  const turns = installReviewers();
  const lowFirst = readResult(await handleReview('review', { mode: 'sync', reasoning_effort: 'low' }, repo, null, null, approve));
  assert.equal(turns.codex, 1, 'initial low effort review runs a turn');
  assert.equal(lowFirst.verdict, 'READY');
  assert.equal(getSession(lowFirst.sessionHandle, { workspace: repo })?.lastReview?.reasoningEffort, 'low');

  // Repeating with the same explicit effort reuses the earlier verdict without a turn.
  const lowRepeat = readResult(await handleReview('review', { mode: 'sync', reasoning_effort: 'low' }, repo, null, null, approve));
  assert.equal(turns.codex, 1, 'same explicit effort starts no model turn');
  assert.equal(lowRepeat.verdict, 'READY');
  assert.equal(lowRepeat.sessionHandle, lowFirst.sessionHandle);
  assert.match(lowRepeat.answer, /^No model turn/);

  // Continuing the same session without passing reasoning_effort keeps the session effort and reuses.
  const sessionRepeat = readResult(
    await handleReview('review', { mode: 'sync', session_handle: lowFirst.sessionHandle }, repo, null, null, approve),
  );
  assert.equal(turns.codex, 1, 'continuation keeping same session effort starts no model turn');
  assert.equal(sessionRepeat.verdict, 'READY');

  // Repeating with a higher explicit effort starts a new model turn.
  const highTurn = readResult(await handleReview('review', { mode: 'sync', reasoning_effort: 'high' }, repo, null, null, approve));
  assert.equal(turns.codex, 2, 'higher explicit reasoning_effort starts a new model turn');
  assert.equal(highTurn.verdict, 'READY');
  assert.equal(getSession(highTurn.sessionHandle, { workspace: repo })?.lastReview?.reasoningEffort, 'high');

  // Repeating with the same higher effort reuses without a turn.
  const highRepeat = readResult(await handleReview('review', { mode: 'sync', reasoning_effort: 'high' }, repo, null, null, approve));
  assert.equal(turns.codex, 2, 'repeating high effort starts no model turn');
  assert.equal(highRepeat.sessionHandle, highTurn.sessionHandle);
  assert.match(highRepeat.answer, /^No model turn/);

  // Repeating with no effort (null on this fixture probe) differs from low/high and starts a turn.
  const noneTurn = readResult(await handleReview('review', { mode: 'sync' }, repo, null, null, approve));
  assert.equal(turns.codex, 3, 'no effort differs from recorded low/high and starts a new model turn');
  assert.equal(getSession(noneTurn.sessionHandle, { workspace: repo })?.lastReview?.reasoningEffort, null);

  // Repeating with no effort reuses the null-effort verdict.
  const noneRepeat = readResult(await handleReview('review', { mode: 'sync' }, repo, null, null, approve));
  assert.equal(turns.codex, 3, 'repeating null effort starts no model turn');
  assert.equal(noneRepeat.sessionHandle, noneTurn.sessionHandle);
});

test('changing backends.<id>.defaultEffort or Codex config.toml effort starts a new review turn (#307)', async () => {
  const { repo } = fixtureRepo('effort-default-change');
  let codexTurns = 0;
  let probeDefaultEffort = 'low';
  const installCodexWithCatalog = () => {
    adapterRegistry.codex = {
      id: 'codex',
      name: 'fixture',
      probe: async () => ({
        installed: true,
        executionSupported: true,
        config: { defaultModel: 'fixture-model', defaultReasoningEffort: probeDefaultEffort },
      }),
      listModels: async () => ({
        source: 'fixture',
        models: [{ id: 'fixture-model', efforts: ['low', 'medium', 'high', 'xhigh'], isDefault: true }],
      }),
      execute: async (prompt, options) => {
        codexTurns++;
        return {
          status: 'completed',
          isError: false,
          truncated: false,
          continuationAvailable: true,
          nativeSessionId: `codex-effort-thread-${codexTurns}`,
          model: options.model,
          output: [
            'REVIEW: 1',
            `SNAPSHOT: ${prompt.match(/^SNAPSHOT: (.+)$/m)?.[1] ?? 'server-owned'}`,
            'COVERAGE: COMPLETE',
            'VERDICT: READY',
            'Reviewed: a.ts',
            'CHECKS: typecheck=NOT_RUN; tests=NOT_RUN',
            'END_REVIEW',
          ].join('\n'),
        };
      },
    };
  };

  installCodexWithCatalog();
  await saveConfig({
    defaultBackend: 'codex',
    routing: { strategy: 'fixed', allowedBackends: ['codex'] },
    backends: { codex: { defaultEffort: 'low' } },
  });

  const first = readResult(await handleReview('review', { mode: 'sync' }, repo, null, null, approve));
  assert.equal(codexTurns, 1, 'initial review with defaultEffort=low runs a turn');
  assert.equal(getSession(first.sessionHandle, { workspace: repo })?.lastReview?.reasoningEffort, 'low');

  // Same configured default reuses without a turn.
  const sameDefault = readResult(await handleReview('review', { mode: 'sync' }, repo, null, null, approve));
  assert.equal(codexTurns, 1, 'repeat with unchanged defaultEffort=low starts no model turn');
  assert.equal(sameDefault.sessionHandle, first.sessionHandle);

  // Explicit reasoning_effort matching the effective configured default reuses without a turn.
  const matchingExplicit = readResult(await handleReview('review', { mode: 'sync', reasoning_effort: 'low' }, repo, null, null, approve));
  assert.equal(codexTurns, 1, 'explicit reasoning_effort matching stored defaultEffort starts no model turn');
  assert.equal(matchingExplicit.sessionHandle, first.sessionHandle);

  // Changing backends.codex.defaultEffort from low to high starts a new model turn.
  await saveConfig({
    defaultBackend: 'codex',
    routing: { strategy: 'fixed', allowedBackends: ['codex'] },
    backends: { codex: { defaultEffort: 'high' } },
  });
  const afterDefaultChange = readResult(await handleReview('review', { mode: 'sync' }, repo, null, null, approve));
  assert.equal(codexTurns, 2, 'changing backends.codex.defaultEffort starts a new model turn');
  assert.equal(getSession(afterDefaultChange.sessionHandle, { workspace: repo })?.lastReview?.reasoningEffort, 'high');

  // Removing defaultEffort falls back to Codex config.toml effort (probeDefaultEffort = 'medium'), starting a new turn.
  probeDefaultEffort = 'medium';
  installCodexWithCatalog();
  await saveConfig({
    defaultBackend: 'codex',
    routing: { strategy: 'fixed', allowedBackends: ['codex'] },
    backends: { codex: {} },
  });
  const fromCodexConfig = readResult(await handleReview('review', { mode: 'sync' }, repo, null, null, approve));
  assert.equal(codexTurns, 3, 'falling back to Codex config.toml medium effort starts a new model turn');
  assert.equal(getSession(fromCodexConfig.sessionHandle, { workspace: repo })?.lastReview?.reasoningEffort, 'medium');

  // Explicit medium matches the Codex config.toml medium effort and reuses without a turn.
  const matchingCodexConfig = readResult(
    await handleReview('review', { mode: 'sync', reasoning_effort: 'medium' }, repo, null, null, approve),
  );
  assert.equal(codexTurns, 3, 'explicit effort matching Codex config.toml effort starts no model turn');
  assert.equal(matchingCodexConfig.sessionHandle, fromCodexConfig.sessionHandle);
});

test('pre-#307 lastReview without reasoningEffort never matches a new review request', async () => {
  await saveConfig({ defaultBackend: 'agy', routing: { strategy: 'fixed', allowedBackends: ['agy'] }, review: undefined });

  const { repo } = fixtureRepo('legacy-no-reasoning-effort');
  const turns = installReviewers();
  const initial = readResult(await handleReview('review', { mode: 'sync' }, repo, null, null, approve));
  assert.equal(turns.agy, 1);

  // Strip reasoningEffort from the stored record to simulate a pre-#307 session file.
  const recorded = getSession(initial.sessionHandle, { workspace: repo });
  assert.ok(recorded?.lastReview);
  assert.equal(recorded.lastReview.reasoningEffort, null);
  const { reasoningEffort: _dropped, ...legacyReview } = recorded.lastReview;
  await updateSession(initial.sessionHandle, { lastReview: legacyReview });

  const afterUpgrade = readResult(await handleReview('review', { mode: 'sync' }, repo, null, null, approve));
  assert.equal(turns.agy, 2, 'legacy record without reasoningEffort must not satisfy a new request');
  assert.equal(afterUpgrade.verdict, 'READY');
  assert.equal(getSession(afterUpgrade.sessionHandle, { workspace: repo })?.lastReview?.reasoningEffort, null);
});

/** A finished review task, which an unchanged repeat names. */
async function reviewTaskOf(repo) {
  const { taskHandle } = (await handleReview('review', { mode: 'async' }, repo, null, null, approve)).structuredContent;
  return finished(taskHandle);
}

async function finished(taskHandle) {
  const deadline = Date.now() + 30_000;
  while (readTask(taskHandle).state === 'running') {
    assert.ok(Date.now() < deadline, 'the task finished in time');
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  return readTask(taskHandle);
}

const repeatedAnswer = async repo => readResult(await handleReview('review', { mode: 'sync' }, repo, null, null, approve)).answer;
const namedIn = answer => /action "send", task_handle=(task_\w+)/.exec(answer)?.[1];

/** A repo with one finished review task, which an unchanged repeat names. */
async function namedReview(name) {
  const { repo } = fixtureRepo(name);
  installReviewers();
  await saveConfig({ defaultBackend: 'agy', rootLimits: {}, routing: { strategy: 'fixed', allowedBackends: ['agy'] } });
  const task = await reviewTaskOf(repo);
  assert.equal(namedIn(await repeatedAnswer(repo)), task.taskHandle);
  return { repo, task };
}

test('an unchanged repeat names the successor of a continued task, which takes the message', async () => {
  const { repo, task } = await namedReview('named-continued');
  // A successor that left the session's review as it was: a real round would be reviewed anew by the repeat.
  const successor = createTaskHandle();
  await writeTask({ ...task, taskHandle: successor, continues: task.taskHandle, review: undefined });
  await claimTaskContinuation(task.taskHandle, successor);
  const named = namedIn(await repeatedAnswer(repo));
  assert.equal(named, successor);
  const sent = await handleSession({ action: 'send', task_handle: named, message: 'Go on' }, repo, approve);
  await finished(sent.structuredContent.taskHandle);
});

test('an unchanged repeat names no task for a message once its root was cancelled', async () => {
  const { repo, task } = await namedReview('named-cancelled');
  await handleCancelSession({ root_handle: task.rootHandle });
  const answer = await repeatedAnswer(repo);
  assert.match(answer, /^No model turn/);
  assert.equal(namedIn(answer), undefined);
});

test('an unchanged repeat says that a task being continued takes the message only in a moment', async () => {
  const { repo, task } = await namedReview('named-claimed');
  const successor = createTaskHandle();
  await claimTaskContinuation(task.taskHandle, successor);
  const answer = await repeatedAnswer(repo);
  assert.ok(answer.includes(`task ${task.taskHandle} is being continued right now`), answer);
  assert.match(answer, /and a message in a moment/);
  assert.equal(namedIn(answer), task.taskHandle);
  // The start failed: the named message is then accepted.
  await releaseTaskContinuation(task.taskHandle, successor);
  const sent = await handleSession({ action: 'send', task_handle: task.taskHandle, message: 'Go on' }, repo, approve);
  await finished(sent.structuredContent.taskHandle);
});
