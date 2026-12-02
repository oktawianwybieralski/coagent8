const { test } = require('node:test');
const assert = require('node:assert/strict');

const { evaluateStateEnvelopeGate } = require('../../src/review/gate.ts');
/** Server verdict for a review answer. */
const verdictOf = (output, truncated, requireEnvelope = false) => evaluateStateEnvelopeGate(output, truncated, requireEnvelope).verdict;
const { readResult } = require('../helpers/result.cjs');

test('CUR-001 rejects incomplete input, invalid and failed checks, while ignoring model SNAPSHOT (#285)', () => {
  const context = { expectedSnapshot: 'fixture#digest', inputComplete: true, requiredChecks: ['typecheck', 'tests'] };
  const envelope = (snapshot, checks) =>
    `REVIEW: 1\nSNAPSHOT: ${snapshot}\nCOVERAGE: COMPLETE\nVERDICT: READY\nCHECKS: ${checks}\nEND_REVIEW`;
  for (const [snapshot, checks, binding] of [
    ['fixture#digest', 'typecheck=PASS; tests=PASS', { ...context, inputComplete: false }],
    ['fixture#digest', 'typecheck=FAIL; tests=PASS', context],
    ['fixture#digest', 'typecheck=PASS; tests=FAIL', context],
    ['fixture#digest', 'all good', context],
  ])
    assert.equal(evaluateStateEnvelopeGate(envelope(snapshot, checks), false, true, binding).verdict, 'BLOCKED');
  assert.equal(
    evaluateStateEnvelopeGate(envelope('wrong', 'typecheck=PASS; tests=PASS'), false, true, context).verdict,
    'READY',
    'a miscopied model SNAPSHOT does not block when the review is otherwise clean (#285)',
  );
  assert.equal(
    evaluateStateEnvelopeGate(envelope('fixture#digest', 'typecheck=NOT_RUN; tests=NOT_RUN'), false, true, {
      ...context,
      requiredChecks: [],
    }).verdict,
    'READY',
    'prose checks remain honestly NOT_RUN',
  );
});

test('a blocked verdict names every cause, the unrun checks and the reviewer reason', () => {
  const context = { expectedSnapshot: 'fixture#digest', inputComplete: true, requiredChecks: ['typecheck', 'tests'] };
  const envelope = (...extra) =>
    [
      'REVIEW: 1',
      'SNAPSHOT: fixture#digest',
      'COVERAGE: COMPLETE',
      'VERDICT: BLOCKED',
      ...extra,
      'CHECKS: typecheck=PASS; tests=NOT_RUN',
      'END_REVIEW',
    ].join('\n');
  assert.equal(
    evaluateStateEnvelopeGate(envelope(), true, true, context).reason,
    'Output was truncated; Reviewer reported BLOCKED without a [P1/P2] finding or a Blocked reason',
  );
  assert.equal(
    evaluateStateEnvelopeGate(envelope('Blocked: The diff omits src/review/gate.ts.'), false, true, context).reason,
    'Reviewer reported BLOCKED: The diff omits src/review/gate.ts.',
  );
  const failed = evaluateStateEnvelopeGate(
    envelope().replace('typecheck=PASS', 'typecheck=FAIL').replace('VERDICT: BLOCKED', 'VERDICT: READY'),
    false,
    true,
    context,
  );
  assert.equal(failed.reason, 'A reported check failed (typecheck=FAIL); the reviewer answered READY');
  assert.equal(evaluateStateEnvelopeGate('', false, true, context).reason, 'Reviewer returned no answer');
  assert.equal(evaluateStateEnvelopeGate('Looks fine to me.', false, true, context).reason, 'Answer has no State Envelope');
});

test('the review answer is shown verbatim in a code block; the server verdict and its override are in the footer', () => {
  const { formatExecutionResult } = require('../../src/mcp/result.ts');
  const answer = [
    'REVIEW: 1',
    'SNAPSHOT: fixture#digest',
    'COVERAGE: COMPLETE',
    'VERDICT: READY',
    'Reviewed: src/review/gate.ts verdict reasons.',
    'Example: ```ts',
    'CHECKS: typecheck=NOT_RUN; tests=NOT_RUN',
    'END_REVIEW',
  ].join('\n');
  const formatted = formatExecutionResult(
    'codex',
    { status: 'completed', isError: false, output: answer, truncated: false, continuationAvailable: false },
    '',
    null,
    { turn: 1, toolCount: 0, durationMs: 10, historyAvailable: false },
    {
      requireEnvelope: true,
      reviewContext: { expectedSnapshot: 'fixture#digest', inputComplete: true, requiredChecks: ['typecheck', 'tests'] },
    },
  );
  const text = formatted.content[0].text;
  assert.ok(text.startsWith('````plaintext\n' + answer + '\n````\n'), "verbatim, fenced longer than the answer's own fence");
  assert.equal(readResult(formatted).answer, answer, 'the caller reads the answer unchanged inside the frame');
  assert.ok(!text.includes('VERDICT: BLOCKED'), 'the reviewer text is not rewritten');
  const { verdict, reason } = readResult(formatted);
  assert.equal(verdict, 'READY');
  assert.equal(reason, 'typecheck and tests not run');
  assert.ok(text.includes('\nVerdict: READY (typecheck and tests not run)'), 'the footer names the unrun checks');
});

test('unrun checks of a read-only reviewer do not block READY; they are named, and failures and findings still block', () => {
  const context = { expectedSnapshot: 'fixture#digest', inputComplete: true, requiredChecks: ['typecheck', 'tests'] };
  const envelope = (verdict, checks, ...extra) =>
    [
      'REVIEW: 1',
      'SNAPSHOT: fixture#digest',
      'COVERAGE: COMPLETE',
      `VERDICT: ${verdict}`,
      ...extra,
      `CHECKS: ${checks}`,
      'END_REVIEW',
    ].join('\n');
  assert.deepEqual(evaluateStateEnvelopeGate(envelope('READY', 'typecheck=NOT_RUN; tests=NOT_RUN'), false, true, context), {
    verdict: 'READY',
    judged: true,
    coverage: 'COMPLETE',
    reason: 'typecheck and tests not run',
  });
  assert.deepEqual(evaluateStateEnvelopeGate(envelope('READY', 'typecheck=PASS; tests=NOT_RUN'), false, true, context), {
    verdict: 'READY',
    judged: true,
    coverage: 'COMPLETE',
    reason: 'tests not run',
  });
  assert.deepEqual(evaluateStateEnvelopeGate(envelope('READY', 'typecheck=PASS; tests=PASS'), false, true, context), {
    verdict: 'READY',
    judged: true,
    coverage: 'COMPLETE',
  });
  const withFinding = evaluateStateEnvelopeGate(
    envelope('READY', 'typecheck=NOT_RUN; tests=NOT_RUN', '[P2] src/review/gate.ts:1'),
    false,
    true,
    context,
  );
  assert.equal(withFinding.verdict, 'BLOCKED');
  assert.equal(withFinding.reason, 'Blocker issue [P1/P2] reported; the reviewer answered READY');
  const reviewerBlocked = evaluateStateEnvelopeGate(
    envelope('BLOCKED', 'typecheck=NOT_RUN; tests=NOT_RUN', 'Blocked: tests are missing.'),
    false,
    true,
    context,
  );
  assert.equal(reviewerBlocked.reason, 'Reviewer reported BLOCKED: tests are missing.');
  const failed = evaluateStateEnvelopeGate(envelope('READY', 'typecheck=NOT_RUN; tests=FAIL'), false, true, context);
  assert.equal(failed.reason, 'A reported check failed (tests=FAIL); the reviewer answered READY');
  const otherCause = evaluateStateEnvelopeGate(envelope('READY', 'typecheck=NOT_RUN; tests=NOT_RUN'), false, true, {
    ...context,
    inputComplete: false,
  });
  assert.equal(otherCause.reason, 'Review input is incomplete; the reviewer answered READY');
});

test('a P1/P2 finding header without brackets blocks; prose, P3 and P20 do not', () => {
  const context = { expectedSnapshot: 'fixture#digest', inputComplete: true, requiredChecks: [] };
  const envelope = (verdict, ...extra) =>
    [
      'REVIEW: 1',
      'SNAPSHOT: fixture#digest',
      'COVERAGE: COMPLETE',
      `VERDICT: ${verdict}`,
      ...extra,
      'CHECKS: typecheck=NOT_RUN; tests=NOT_RUN',
      'END_REVIEW',
    ].join('\r\n');
  // Antigravity wrote this header in native 0.7.0 acceptance; its BLOCKED named no finding.
  for (const header of [
    'P2 sum.js:4',
    '  p1 src/auth.ts:42  ',
    '- **P2** src/a.ts:10-12',
    '1. P1: src/b.ts:3',
    '**P2 sum.js:4**',
    '- **P1 src/a.ts:10-12**',
    '+ P2 sum.js:4',
    '**P1:** src/a.ts:10',
    '* __P2__: src/a.ts:3',
    '### P1 src/a.ts:7',
    'P2 `src/a.ts:10`',
    'P2 src/a.ts:10: missing validation',
    '> P1 src/a.ts:2',
    '`P2` C:\\repo\\a.ts:5',
  ]) {
    const blocked = evaluateStateEnvelopeGate(envelope('BLOCKED', header, 'Problem: off by one.'), false, true, context);
    assert.equal(blocked.reason, 'Blocker issue [P1/P2] reported', header);
    const ready = evaluateStateEnvelopeGate(envelope('READY', header), false, true, context);
    assert.equal(ready.verdict, 'BLOCKED', `${header} overrides READY`);
    assert.equal(ready.reason, 'Blocker issue [P1/P2] reported; the reviewer answered READY');
  }
  for (const line of [
    'P3 sum.js:4',
    'P20 sum.js:4',
    'Reviewed: no P2 sum.js:4 issue remains.',
    'P2 findings: none',
    'P2 sum.js',
    '**P3 sum.js:4**',
    '**P2** findings: none',
    '+ P3 sum.js:4',
    '**P1:** none',
    '### P2 findings',
    'P2: none at 10:30',
    'P1P2 sum.js:4',
  ]) {
    assert.equal(evaluateStateEnvelopeGate(envelope('READY', line), false, true, context).verdict, 'READY', line);
  }
});

test('the server blocks a READY answer if a P1 issue is reported', () => {
  const reviewOutput = [
    'REVIEW: 1',
    'SNAPSHOT: 7f8a9b',
    'COVERAGE: COMPLETE',
    'VERDICT: READY',
    '',
    '[P1] src/auth.ts:42',
    'Problem: Secret key is logged to stdout without masking.',
    'Evidence: console.log(apiKey) on line 42.',
    'Fix: Replace with redactSecrets(apiKey).',
    '',
    'CHECKS: typecheck=PASS; tests=PASS',
    'END_REVIEW',
  ].join('\n');

  assert.equal(verdictOf(reviewOutput, false), 'BLOCKED', 'P1 defect must block');
  assert.match(
    evaluateStateEnvelopeGate(reviewOutput, false).reason,
    /the reviewer answered READY/,
    'the override of the visible READY is named',
  );
});

test('the server blocks a READY answer if a P2 issue is reported', () => {
  const reviewOutput = [
    'REVIEW: 1',
    'SNAPSHOT: 7f8a9b',
    'COVERAGE: COMPLETE',
    'VERDICT: READY',
    '',
    '[P2] src/cache.ts:18',
    'Problem: Cache entries never expire under high memory pressure.',
    'Evidence: No TTL set on Map entries.',
    'Fix: Implement LRU eviction policy.',
    '',
    'CHECKS: typecheck=PASS; tests=PASS',
    'END_REVIEW',
  ].join('\n');

  assert.equal(verdictOf(reviewOutput, false), 'BLOCKED', 'P2 defect must block');
});

test('the server blocks a READY answer if the response was truncated', () => {
  const truncatedOutput = [
    'REVIEW: 1',
    'SNAPSHOT: 7f8a9b',
    'COVERAGE: PARTIAL',
    'VERDICT: READY',
    '',
    '[P3] src/index.ts:5',
    'Problem: Missing JSDoc comment.',
    'Fix: Add comment.',
  ].join('\n');

  assert.equal(verdictOf(truncatedOutput, true), 'BLOCKED', 'Truncated response must block');
});

test('the server keeps READY when only P3 (nit) is reported and not truncated', () => {
  const cleanReview = [
    'REVIEW: 1',
    'SNAPSHOT: 7f8a9b',
    'COVERAGE: COMPLETE',
    'VERDICT: READY',
    '',
    '[P3] src/index.ts:5',
    'Problem: Variable naming convention preference.',
    'Evidence: const x = 1;',
    'Fix: Rename to const count = 1;',
    '',
    'CHECKS: typecheck=PASS; tests=PASS',
    'END_REVIEW',
  ].join('\n');

  assert.equal(verdictOf(cleanReview, false), 'READY', 'P3-only review should stay READY');
});

test('the server verdict handles case variations, partial coverage, and missing verdicts', () => {
  // Case-insensitive verdict with P1
  const caseInsensitiveOutput = 'REVIEW: 1\nverdict: READY\n[P1] security defect\nEND_REVIEW';
  assert.equal(verdictOf(caseInsensitiveOutput, false), 'BLOCKED');

  // Partial coverage overrides READY
  const partialCoverageOutput = 'REVIEW: 1\nCOVERAGE: PARTIAL\nVERDICT: READY\nEND_REVIEW';
  assert.equal(verdictOf(partialCoverageOutput, false), 'BLOCKED');

  // Truncated envelope missing VERDICT is blocked
  const truncatedNoVerdict = 'REVIEW: 1\nSNAPSHOT: abc123\nCOVERAGE: COMPLETE\n';
  assert.equal(verdictOf(truncatedNoVerdict, true), 'BLOCKED');

  // Enveloped review without verdict is blocked
  const malformedNoVerdict = 'REVIEW: 1\nSNAPSHOT: abc123\nCHECKS: typecheck=PASS; tests=PASS\nEND_REVIEW';
  assert.equal(verdictOf(malformedNoVerdict, false), 'BLOCKED');

  // Incomplete envelope with VERDICT: READY alone is forced to BLOCKED
  assert.equal(verdictOf('VERDICT: READY', false), 'BLOCKED', 'VERDICT: READY alone must be BLOCKED due to missing envelope fields');

  // Bogus verdict value is forced to BLOCKED
  assert.equal(verdictOf('VERDICT: READY_BOGUS', false), 'BLOCKED', 'VERDICT: READY_BOGUS must be BLOCKED');

  // Truncated plain output with requireEnvelope is blocked
  assert.equal(verdictOf('Plain text truncated unexpectedly', true, true), 'BLOCKED', 'Truncated response with requireEnvelope must block');

  // Empty header values are forced to BLOCKED
  const emptyHeaderEnvelope = ['REVIEW:', 'SNAPSHOT:', 'COVERAGE: COMPLETE', 'VERDICT: READY', 'CHECKS:', 'END_REVIEW'].join('\n');
  assert.equal(verdictOf(emptyHeaderEnvelope, false), 'BLOCKED', 'Empty header fields must block');

  // Multi-token verdict line is forced to BLOCKED
  const multiTokenVerdict = [
    'REVIEW: 1',
    'SNAPSHOT: abc123',
    'COVERAGE: COMPLETE',
    'VERDICT: READY BLOCKED',
    'CHECKS: typecheck=PASS; tests=PASS',
    'END_REVIEW',
  ].join('\n');
  assert.equal(verdictOf(multiTokenVerdict, false), 'BLOCKED', 'Multi-token verdict line must block');

  // END_REVIEW before other content is forced to BLOCKED
  const prematureEndReview = [
    'END_REVIEW',
    'REVIEW: 1',
    'SNAPSHOT: abc123',
    'COVERAGE: COMPLETE',
    'VERDICT: READY',
    'CHECKS: typecheck=PASS; tests=PASS',
  ].join('\n');
  assert.equal(verdictOf(prematureEndReview, false), 'BLOCKED', 'Premature END_REVIEW must block');

  // Non-enveloped plain output without requireEnvelope is not a review
  assert.equal(verdictOf('All systems nominal and operational.', false, false), 'NOT_APPLICABLE');
});

test('CONSULT-001 & REVIEW: READY envelope with prose containing "VERDICT: BLOCKED" evaluates to structured verdict READY', async () => {
  const { evaluateStateEnvelopeGate } = require('../../src/review/gate.ts');
  const { formatExecutionResult } = require('../../src/mcp/result.ts');
  const reviewOutput = [
    'REVIEW: 1',
    'SNAPSHOT: sha1234567890',
    'COVERAGE: COMPLETE',
    'VERDICT: READY',
    '',
    '[P3] docs/README.md:10',
    'Problem: Documentation typo regarding VERDICT: BLOCKED state',
    'Evidence: Mentioning "VERDICT: BLOCKED" in documentation prose should not confuse header parsing',
    'Fix: Correct grammar',
    '',
    'CHECKS: typecheck=PASS; tests=PASS',
    'END_REVIEW',
  ].join('\n');

  const evalResult = evaluateStateEnvelopeGate(reviewOutput, false, true);
  assert.equal(evalResult.verdict, 'READY', 'Quoted verdict in prose must not override header VERDICT: READY');

  const formatted = await formatExecutionResult(
    'agy',
    {
      status: 'completed',
      isError: false,
      output: reviewOutput,
      truncated: false,
      continuationAvailable: false,
    },
    '',
    null,
    { turn: 1, toolCount: 0, durationMs: 10, historyAvailable: false },
    { requireEnvelope: true },
  );

  const { verdict, reason } = readResult(formatted);
  assert.equal(verdict, 'READY');
  assert.equal(reason, null);
});

test('FEEDBACK-061e: returned envelope carries server turn number, ignoring model-written value', async () => {
  const { formatExecutionResult } = require('../../src/mcp/result.ts');
  const reviewOutput = [
    'REVIEW: 1',
    'SNAPSHOT: sha1234567890',
    'COVERAGE: COMPLETE',
    'VERDICT: READY',
    'CHECKS: typecheck=PASS; tests=PASS',
    'END_REVIEW',
  ].join('\n');

  // Turn 2 execution where model returned REVIEW: 1
  const formatted = await formatExecutionResult(
    'codex',
    {
      status: 'completed',
      isError: false,
      output: reviewOutput,
      truncated: false,
      continuationAvailable: false,
    },
    '',
    'syn_sess_test',
    { turn: 2, toolCount: 0, durationMs: 10, historyAvailable: false },
    { requireEnvelope: true },
  );

  const { answer } = readResult(formatted);
  assert.match(answer, /^REVIEW: 2\r?\n/, 'envelope must carry server turn number 2');
  assert.doesNotMatch(answer, /^REVIEW: 1\r?\n/, 'model-written turn 1 must be replaced');

  // Also verify alignEnvelopeReviewTurn directly with case-insensitivity and whitespace
  const { alignEnvelopeReviewTurn } = require('../../src/review/gate.ts');
  assert.equal(alignEnvelopeReviewTurn('review: 999\nSNAPSHOT: x', 3), 'review: 3\nSNAPSHOT: x');
  assert.equal(alignEnvelopeReviewTurn('  REVIEW:  old-counter  \nSNAPSHOT: x', 4), '  REVIEW: 4\nSNAPSHOT: x');
  assert.equal(alignEnvelopeReviewTurn('plain output without envelope', 2), 'plain output without envelope');
});

test('ENVELOPE-001: the server owns END_REVIEW and accepts an envelope without it only on completion evidence', () => {
  const context = { expectedSnapshot: 'fixture#digest', inputComplete: true, requiredChecks: [] };
  const lines = (verdict, ...findings) => [
    'REVIEW: 1',
    'SNAPSHOT: fixture#digest',
    'COVERAGE: COMPLETE',
    `VERDICT: ${verdict}`,
    'Reviewed: notes.md.',
    ...findings,
    'CHECKS: typecheck=NOT_RUN; tests=NOT_RUN',
  ];
  const ready = lines('READY').join('\n');
  const completed = { completed: true };
  // A complete answer without the terminator: judged, and the formatter appends it.
  const accepted = evaluateStateEnvelopeGate(ready, false, true, context, completed);
  assert.deepEqual(
    { verdict: accepted.verdict, judged: accepted.judged, appendTerminator: accepted.appendTerminator },
    { verdict: 'READY', judged: true, appendTerminator: true },
  );
  const blocked = evaluateStateEnvelopeGate(
    lines('BLOCKED', '[P2] notes.md:5', 'Problem: Contradicts line 3.').join('\n'),
    false,
    true,
    context,
    completed,
  );
  assert.deepEqual(
    { verdict: blocked.verdict, judged: blocked.judged, appendTerminator: blocked.appendTerminator },
    { verdict: 'BLOCKED', judged: true, appendTerminator: true },
    'a complete BLOCKED review is judged too',
  );
  // Without completion evidence, or with the turn not completed, only a model-written terminator ends it.
  for (const [completion, label] of [
    [undefined, 'no evidence'],
    [{ completed: false }, 'not completed'],
  ]) {
    const result = evaluateStateEnvelopeGate(ready, false, true, context, completion);
    assert.deepEqual(
      { verdict: result.verdict, judged: result.judged, appendTerminator: result.appendTerminator },
      { verdict: 'BLOCKED', judged: false, appendTerminator: undefined },
      label,
    );
    assert.match(result.reason, /Incomplete State Envelope/, label);
  }
  // Text after CHECKS, or CHECKS before a finding, is not a complete envelope.
  assert.equal(evaluateStateEnvelopeGate(`${ready}\nLet me know if you need more.`, false, true, context, completed).verdict, 'BLOCKED');
  assert.equal(
    evaluateStateEnvelopeGate([...lines('READY'), '[P3] notes.md:1'].join('\n'), false, true, context, completed).verdict,
    'BLOCKED',
  );
  // Truncation or an observed length stop blocks and stays retryable, with or without a model terminator.
  for (const answer of [ready, `${ready}\nEND_REVIEW`]) {
    const truncated = evaluateStateEnvelopeGate(answer, true, true, context, completed);
    assert.equal(truncated.judged, false);
    const limited = evaluateStateEnvelopeGate(answer, false, true, context, { completed: true, lengthLimited: true });
    assert.deepEqual(
      { verdict: limited.verdict, judged: limited.judged, appendTerminator: limited.appendTerminator },
      { verdict: 'BLOCKED', judged: false, appendTerminator: undefined },
    );
    assert.match(limited.reason, /stopped at its output length limit/);
  }
  // A model-written terminator is still accepted, once and last, and nothing is appended to it.
  const modelTerminated = evaluateStateEnvelopeGate(`${ready}\nEND_REVIEW`, false, true, context, completed);
  assert.deepEqual(
    { verdict: modelTerminated.verdict, appendTerminator: modelTerminated.appendTerminator },
    { verdict: 'READY', appendTerminator: undefined },
  );
  assert.equal(
    evaluateStateEnvelopeGate(`${ready}\nEND_REVIEW\nEND_REVIEW`, false, true, context, completed).verdict,
    'BLOCKED',
    'duplicate terminator',
  );
  assert.equal(
    evaluateStateEnvelopeGate(`${ready}\nEND_REVIEW\nMore text.`, false, true, context, completed).verdict,
    'BLOCKED',
    'misplaced terminator',
  );
});

test('ENVELOPE-001: the returned envelope ends with the server terminator; a failed or incomplete one gets none', () => {
  const { formatExecutionResult } = require('../../src/mcp/result.ts');
  const answer = [
    'REVIEW: 1',
    'SNAPSHOT: fixture#digest',
    'COVERAGE: COMPLETE',
    'VERDICT: READY',
    'Reviewed: notes.md.',
    'CHECKS: typecheck=NOT_RUN; tests=NOT_RUN',
  ].join('\n');
  const format = res =>
    formatExecutionResult(
      'claude',
      { isError: false, truncated: false, continuationAvailable: false, ...res },
      '',
      null,
      { turn: 1, toolCount: 0, durationMs: 10, historyAvailable: false },
      { requireEnvelope: true, reviewContext: { expectedSnapshot: 'fixture#digest', inputComplete: true, requiredChecks: [] } },
    ).content[0].text;
  const completed = format({ status: 'completed', output: answer });
  assert.match(completed, /CHECKS: typecheck=NOT_RUN; tests=NOT_RUN\nEND_REVIEW\n/);
  assert.match(completed, /^Verdict: READY$/m);
  const limited = format({ status: 'completed', output: answer, lengthLimited: true });
  assert.ok(!limited.includes('END_REVIEW'), 'a length-limited answer is not terminated by the server');
  assert.match(limited, /^Verdict: BLOCKED \(.*stopped at its output length limit/m);
});

test('#285: server owns SNAPSHOT in the gate and formatted envelope', () => {
  const { alignEnvelopeSnapshot, notRunReason } = require('../../src/review/gate.ts');
  const { formatExecutionResult } = require('../../src/mcp/result.ts');
  const context = { expectedSnapshot: 'head123+uncommitted#abc', inputComplete: true, requiredChecks: [] };
  const completed = { completed: true };

  // Envelope without SNAPSHOT is complete and READY when clean.
  const withoutSnapshot = [
    'REVIEW: 1',
    'COVERAGE: COMPLETE',
    'VERDICT: READY',
    'Reviewed: a.ts.',
    'CHECKS: typecheck=NOT_RUN; tests=NOT_RUN',
  ].join('\n');
  const evalMissing = evaluateStateEnvelopeGate(withoutSnapshot, false, true, context, completed);
  assert.deepEqual(evalMissing, {
    verdict: 'READY',
    judged: true,
    coverage: 'COMPLETE',
    appendTerminator: true,
  });

  // Envelope with a miscopied or empty SNAPSHOT is also complete and READY when clean.
  const wrongSnapshot = [
    'REVIEW: 1',
    'SNAPSHOT: wrong-hash',
    'COVERAGE: COMPLETE',
    'VERDICT: READY',
    'Reviewed: a.ts.',
    'CHECKS: typecheck=NOT_RUN; tests=NOT_RUN',
    'END_REVIEW',
  ].join('\n');
  const evalWrong = evaluateStateEnvelopeGate(wrongSnapshot, false, true, context, completed);
  assert.deepEqual(evalWrong, {
    verdict: 'READY',
    judged: true,
    coverage: 'COMPLETE',
  });

  // Server invalidation / partial / findings still block even without SNAPSHOT.
  assert.equal(
    evaluateStateEnvelopeGate(withoutSnapshot, false, true, { ...context, invalidatedReason: 'Review workspace changed' }, completed)
      .verdict,
    'BLOCKED',
  );

  // alignEnvelopeSnapshot unit behavior: inserts after REVIEW or replaces existing SNAPSHOT.
  assert.equal(alignEnvelopeSnapshot('REVIEW: 1\nCOVERAGE: COMPLETE', 'srv#1'), 'REVIEW: 1\nSNAPSHOT: srv#1\nCOVERAGE: COMPLETE');
  assert.equal(alignEnvelopeSnapshot('REVIEW: 1\r\nCOVERAGE: COMPLETE', 'srv#1'), 'REVIEW: 1\r\nSNAPSHOT: srv#1\r\nCOVERAGE: COMPLETE');
  assert.equal(
    alignEnvelopeSnapshot('REVIEW: 1\n  snapshot: stale-$&\nCOVERAGE: COMPLETE', 'srv#$1'),
    'REVIEW: 1\n  SNAPSHOT: srv#$1\nCOVERAGE: COMPLETE',
  );
  assert.equal(alignEnvelopeSnapshot('plain text', 'srv#1'), 'plain text');
  assert.equal(alignEnvelopeSnapshot(withoutSnapshot, undefined), withoutSnapshot);

  // formatExecutionResult inserts SNAPSHOT when missing and replaces when wrong.
  const formattedMissing = formatExecutionResult(
    'codex',
    { status: 'completed', isError: false, output: withoutSnapshot, truncated: false, continuationAvailable: false },
    '',
    null,
    { turn: 2, toolCount: 0, durationMs: 10, historyAvailable: false },
    { requireEnvelope: true, reviewContext: context },
  );
  const parsedMissing = readResult(formattedMissing);
  assert.equal(parsedMissing.verdict, 'READY');
  assert.equal(
    parsedMissing.answer,
    [
      'REVIEW: 2',
      'SNAPSHOT: head123+uncommitted#abc',
      'COVERAGE: COMPLETE',
      'VERDICT: READY',
      'Reviewed: a.ts.',
      'CHECKS: typecheck=NOT_RUN; tests=NOT_RUN',
      'END_REVIEW',
    ].join('\n'),
  );

  const formattedWrong = formatExecutionResult(
    'codex',
    { status: 'completed', isError: false, output: wrongSnapshot, truncated: false, continuationAvailable: false },
    '',
    null,
    { turn: 1, toolCount: 0, durationMs: 10, historyAvailable: false },
    { requireEnvelope: true, reviewContext: context },
  );
  const parsedWrong = readResult(formattedWrong);
  assert.equal(parsedWrong.verdict, 'READY');
  assert.match(parsedWrong.answer, /^SNAPSHOT: head123\+uncommitted#abc$/m);
  assert.doesNotMatch(parsedWrong.answer, /wrong-hash/);

  assert.equal(notRunReason('cancelled'), 'cancelled');
  assert.equal(notRunReason('timed_out'), 'timed out');
  assert.equal(notRunReason('failed', { code: 'RATE_LIMITED' }), 'rate limited');
  assert.equal(notRunReason('failed', { code: 'POLICY_DENIED' }), 'policy denied');
});

test('alignEnvelopeSnapshot writes the server snapshot in the header only, never into a finding (#285)', () => {
  const { alignEnvelopeSnapshot } = require('../../src/review/gate.ts');
  const answer = [
    'REVIEW: 1',
    'COVERAGE: COMPLETE',
    'VERDICT: BLOCKED',
    '[P2] config.yml:3',
    'Problem: The key is wrong.',
    'SNAPSHOT: quoted from config.yml',
    'CHECKS: typecheck=PASS; tests=PASS',
  ].join('\n');
  const aligned = alignEnvelopeSnapshot(answer, 'server#1');
  assert.match(aligned, /^REVIEW: 1\nSNAPSHOT: server#1\nCOVERAGE: COMPLETE/);
  assert.ok(aligned.includes('SNAPSHOT: quoted from config.yml'), 'the finding keeps its text');
  assert.equal(
    alignEnvelopeSnapshot('REVIEW: 1\nSNAPSHOT: wrong\nCOVERAGE: COMPLETE', 'server#2'),
    'REVIEW: 1\nSNAPSHOT: server#2\nCOVERAGE: COMPLETE',
  );
});

test('gate accepts CHECKS: not run by the reviewer without turning READY into NOT_RUN or BLOCKED (#296)', () => {
  const context = { expectedSnapshot: 'fixture#digest', inputComplete: true, requiredChecks: ['typecheck', 'tests'] };
  const envelope = (checksLine, ...extra) =>
    ['REVIEW: 1', 'COVERAGE: COMPLETE', 'VERDICT: READY', 'Reviewed: src/a.ts', ...extra, `CHECKS: ${checksLine}`].join('\n');

  for (const line of ['not run by the reviewer', 'Not run by the reviewer.', 'not run by reviewer']) {
    assert.deepEqual(evaluateStateEnvelopeGate(envelope(line), false, true, context, { completed: true }), {
      verdict: 'READY',
      judged: true,
      coverage: 'COMPLETE',
      appendTerminator: true,
      reason: 'typecheck and tests not run',
    });
  }

  assert.deepEqual(
    evaluateStateEnvelopeGate(envelope('not run by the reviewer'), false, true, { ...context, requiredChecks: [] }, { completed: true }),
    {
      verdict: 'READY',
      judged: true,
      coverage: 'COMPLETE',
      appendTerminator: true,
    },
  );

  // Server checks still govern pass/fail when present alongside CHECKS: not run by the reviewer,
  // and the READY caveat omits "not run" for kinds the server ran.
  assert.deepEqual(
    evaluateStateEnvelopeGate(
      envelope('not run by the reviewer'),
      false,
      true,
      {
        ...context,
        serverChecks: [
          { command: 'npm run typecheck', status: 'passed' },
          { command: 'npm test', status: 'passed' },
        ],
      },
      { completed: true },
    ),
    {
      verdict: 'READY',
      judged: true,
      coverage: 'COMPLETE',
      appendTerminator: true,
      reason: '2 checks passed on the server',
    },
  );
  assert.deepEqual(
    evaluateStateEnvelopeGate(
      envelope('not run by the reviewer'),
      false,
      true,
      { ...context, serverChecks: [{ command: 'npm test', status: 'passed' }] },
      { completed: true },
    ),
    {
      verdict: 'READY',
      judged: true,
      coverage: 'COMPLETE',
      appendTerminator: true,
      reason: 'typecheck not run; 1 check passed on the server',
    },
  );
  assert.deepEqual(
    evaluateStateEnvelopeGate(
      envelope('not run by the reviewer'),
      false,
      true,
      { ...context, serverChecks: [{ command: 'tsc --noEmit', status: 'passed' }] },
      { completed: true },
    ),
    {
      verdict: 'READY',
      judged: true,
      coverage: 'COMPLETE',
      appendTerminator: true,
      reason: 'tests not run; 1 check passed on the server',
    },
  );
  assert.deepEqual(
    evaluateStateEnvelopeGate(
      envelope('not run by the reviewer'),
      false,
      true,
      { ...context, serverChecks: [{ command: 'node -e "process.exit(0)"', status: 'passed' }] },
      { completed: true },
    ),
    {
      verdict: 'READY',
      judged: true,
      coverage: 'COMPLETE',
      appendTerminator: true,
      reason: 'typecheck and tests not run; 1 check passed on the server',
    },
  );
  assert.equal(
    evaluateStateEnvelopeGate(
      envelope('not run by the reviewer'),
      false,
      true,
      { ...context, serverChecks: [{ command: 'npm test', status: 'failed' }] },
      { completed: true },
    ).verdict,
    'BLOCKED',
  );

  // Findings still block; invalid CHECKS lines still block.
  assert.equal(
    evaluateStateEnvelopeGate(envelope('not run by the reviewer', '[P2] src/a.ts:1'), false, true, context, { completed: true }).verdict,
    'BLOCKED',
  );
  const invalid = evaluateStateEnvelopeGate(envelope('skipped'), false, true, context, { completed: true });
  assert.equal(invalid.verdict, 'BLOCKED');
  assert.match(invalid.reason, /Invalid CHECKS outcomes/);
});
