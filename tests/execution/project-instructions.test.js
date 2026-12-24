'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const {
  planProjectInstructions,
  sessionInstructionHashUpdate,
  UNKNOWN_INSTRUCTIONS_HASH,
} = require('../../src/execution/project-instructions.ts');

const sha256 = text => createHash('sha256').update(text, 'utf8').digest('hex');
const CLEARED_LINE = '[PROJECT INSTRUCTIONS] The earlier project instructions of this session no longer apply.';

test('planProjectInstructions and sessionInstructionHashUpdate enforce the held/wanted invariant across all combinations', () => {
  const textA = 'Rule A';
  const textB = 'Rule B';
  const hashA = sha256(textA);
  const hashB = sha256(textB);

  // 1. Fresh native thread, with or without a leftover hash from an earlier thread:
  //    held is undefined; wanted === held adds nothing and clears on success or failure.
  for (const delivery of ['native', 'prompt']) {
    for (const storedInstructionsHash of [undefined, hashA]) {
      const emptyPlan = planProjectInstructions({
        isFreshNativeThread: true,
        storedInstructionsHash,
        instructionsText: '',
        delivery,
      });
      assert.equal(emptyPlan.wantedHash, undefined);
      assert.equal(emptyPlan.promptPrefix, undefined);
      assert.deepEqual(sessionInstructionHashUpdate(emptyPlan, true, true), { projectInstructionsHash: undefined });
      assert.deepEqual(sessionInstructionHashUpdate(emptyPlan, true, false), { projectInstructionsHash: undefined });

      const withPlan = planProjectInstructions({
        isFreshNativeThread: true,
        storedInstructionsHash,
        instructionsText: textA,
        delivery,
      });
      assert.equal(withPlan.wantedHash, hashA);
      if (delivery === 'native') {
        assert.equal(withPlan.promptPrefix, undefined);
      } else {
        assert.match(
          withPlan.promptPrefix,
          /^\[PROJECT INSTRUCTIONS\]\nThese instructions replace any earlier project instructions of the session\.\nRule A\n\[END PROJECT INSTRUCTIONS\]$/,
        );
      }
      assert.deepEqual(sessionInstructionHashUpdate(withPlan, true, true), { projectInstructionsHash: hashA });
      assert.deepEqual(sessionInstructionHashUpdate(withPlan, true, false), { projectInstructionsHash: undefined });
    }
  }

  const unknown = { projectInstructionsHash: UNKNOWN_INSTRUCTIONS_HASH };

  // 2. Resumed native thread across all (stored, wanted, delivery) combinations:
  for (const delivery of ['native', 'prompt']) {
    const noneToNone = planProjectInstructions({
      isFreshNativeThread: false,
      storedInstructionsHash: undefined,
      instructionsText: undefined,
      delivery,
    });
    assert.equal(noneToNone.promptPrefix, undefined);
    assert.deepEqual(sessionInstructionHashUpdate(noneToNone, false, true), { projectInstructionsHash: undefined });
    assert.deepEqual(sessionInstructionHashUpdate(noneToNone, false, false), {});

    const noneToA = planProjectInstructions({
      isFreshNativeThread: false,
      storedInstructionsHash: undefined,
      instructionsText: textA,
      delivery,
    });
    assert.match(noneToA.promptPrefix, /Rule A/);
    assert.deepEqual(sessionInstructionHashUpdate(noneToA, false, true), { projectInstructionsHash: hashA });
    assert.deepEqual(sessionInstructionHashUpdate(noneToA, false, false), unknown);

    const aToA = planProjectInstructions({
      isFreshNativeThread: false,
      storedInstructionsHash: hashA,
      instructionsText: textA,
      delivery,
    });
    assert.equal(aToA.promptPrefix, undefined);
    assert.deepEqual(sessionInstructionHashUpdate(aToA, false, true), { projectInstructionsHash: hashA });
    assert.deepEqual(sessionInstructionHashUpdate(aToA, false, false), {});

    const aToB = planProjectInstructions({
      isFreshNativeThread: false,
      storedInstructionsHash: hashA,
      instructionsText: textB,
      delivery,
    });
    assert.match(aToB.promptPrefix, /replace any earlier project instructions[\s\S]*Rule B/);
    assert.deepEqual(sessionInstructionHashUpdate(aToB, false, true), { projectInstructionsHash: hashB });
    assert.deepEqual(sessionInstructionHashUpdate(aToB, false, false), unknown);

    const aToNone = planProjectInstructions({
      isFreshNativeThread: false,
      storedInstructionsHash: hashA,
      instructionsText: '',
      delivery,
    });
    assert.equal(aToNone.wantedHash, undefined);
    assert.equal(aToNone.promptPrefix, CLEARED_LINE);
    assert.deepEqual(sessionInstructionHashUpdate(aToNone, false, true), { projectInstructionsHash: undefined });
    assert.deepEqual(sessionInstructionHashUpdate(aToNone, false, false), unknown);

    for (const [instructionsText, prefix, hash] of [
      [textA, /Rule A/, hashA],
      ['', /no longer apply/, undefined],
    ]) {
      const fromUnknown = planProjectInstructions({
        isFreshNativeThread: false,
        storedInstructionsHash: UNKNOWN_INSTRUCTIONS_HASH,
        instructionsText,
        delivery,
      });
      assert.match(fromUnknown.promptPrefix, prefix);
      assert.deepEqual(sessionInstructionHashUpdate(fromUnknown, false, true), { projectInstructionsHash: hash });
      assert.deepEqual(sessionInstructionHashUpdate(fromUnknown, false, false), unknown);
    }
  }
});
