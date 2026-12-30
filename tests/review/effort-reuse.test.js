'use strict';

require('../helpers/open-state.cjs');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

// #307: review verdict reuse tracks Claude's inherited CLAUDE_CODE_EFFORT_LEVEL and keeps agy's
// effort-suffixed model variants unified under one identity.

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent8-review-effort-reuse-'));
process.env.coagent8_DIR = path.join(tempDir, 'data');

const { adapterRegistry } = require('../../src/backends/registry.ts');
const { handleReview } = require('../../src/mcp/tools/review.tool.ts');
const { saveConfig } = require('../../src/config.ts');
const { getSession } = require('../../src/sessions/session.ts');
const { CLAUDE_EFFORT_ENV, effectiveClaudeEffort } = require('../../src/backends/claude/adapter.ts');
const { readResult } = require('../helpers/result.cjs');

const original = { agy: adapterRegistry.agy, claude: adapterRegistry.claude };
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
  return { repo };
}

function readyEnvelope(prompt) {
  return [
    'REVIEW: 1',
    `SNAPSHOT: ${prompt.match(/^SNAPSHOT: (.+)$/m)?.[1] ?? 'server-owned'}`,
    'COVERAGE: COMPLETE',
    'VERDICT: READY',
    'Reviewed: a.ts',
    'CHECKS: typecheck=NOT_RUN; tests=NOT_RUN',
    'END_REVIEW',
  ].join('\n');
}

test('Claude review reuse tracks inherited CLAUDE_CODE_EFFORT_LEVEL and matches equal explicit effort (#307)', async () => {
  const { repo } = fixtureRepo('claude-inherited-effort');
  const previousEnv = process.env[CLAUDE_EFFORT_ENV];
  let claudeTurns = 0;

  adapterRegistry.claude = {
    id: 'claude',
    name: 'fixture',
    probe: async () => ({
      installed: true,
      executionSupported: true,
      version: '307.0.0',
      config: { defaultModel: 'claude-sonnet' },
    }),
    listModels: async () => ({
      source: 'fixture',
      models: [{ id: 'claude-sonnet', efforts: ['low', 'medium', 'high'], isDefault: true }],
    }),
    execute: async (prompt, options) => {
      claudeTurns++;
      return {
        status: 'completed',
        isError: false,
        truncated: false,
        continuationAvailable: true,
        nativeSessionId: `11111111-2222-3333-4444-66666666666${claudeTurns}`,
        model: options.model,
        output: readyEnvelope(prompt),
      };
    },
  };

  try {
    await saveConfig({
      defaultBackend: 'claude',
      routing: { strategy: 'fixed', allowedBackends: ['claude'] },
      backends: { claude: {} },
    });

    process.env[CLAUDE_EFFORT_ENV] = 'low';
    const first = readResult(await handleReview('review', { mode: 'sync' }, repo, null, null, approve));
    assert.equal(claudeTurns, 1, 'initial review with inherited CLAUDE_CODE_EFFORT_LEVEL=low runs a turn');
    assert.equal(first.verdict, 'READY');
    assert.equal(getSession(first.sessionHandle, { workspace: repo })?.lastReview?.reasoningEffort, 'low');

    // Same inherited value reuses without a model turn.
    const sameInherited = readResult(await handleReview('review', { mode: 'sync' }, repo, null, null, approve));
    assert.equal(claudeTurns, 1, 'repeat with same inherited CLAUDE_CODE_EFFORT_LEVEL starts no model turn');
    assert.equal(sameInherited.sessionHandle, first.sessionHandle);
    assert.match(sameInherited.answer, /^No model turn/);

    // Explicit effort equal to the inherited value reuses without a model turn.
    const matchingExplicit = readResult(await handleReview('review', { mode: 'sync', reasoning_effort: 'low' }, repo, null, null, approve));
    assert.equal(claudeTurns, 1, 'explicit reasoning_effort equal to inherited value starts no model turn');
    assert.equal(matchingExplicit.sessionHandle, first.sessionHandle);
    assert.match(matchingExplicit.answer, /^No model turn/);

    // Changing inherited CLAUDE_CODE_EFFORT_LEVEL starts a new model turn.
    process.env[CLAUDE_EFFORT_ENV] = 'high';
    const changedInherited = readResult(await handleReview('review', { mode: 'sync' }, repo, null, null, approve));
    assert.equal(claudeTurns, 2, 'changed inherited CLAUDE_CODE_EFFORT_LEVEL starts a new model turn');
    assert.equal(changedInherited.verdict, 'READY');
    assert.equal(getSession(changedInherited.sessionHandle, { workspace: repo })?.lastReview?.reasoningEffort, 'high');

    // Same new inherited value reuses without a turn.
    const sameChangedInherited = readResult(await handleReview('review', { mode: 'sync' }, repo, null, null, approve));
    assert.equal(claudeTurns, 2, 'repeat with unchanged inherited high starts no model turn');
    assert.equal(sameChangedInherited.sessionHandle, changedInherited.sessionHandle);

    // Clearing inherited CLAUDE_CODE_EFFORT_LEVEL starts a new turn and records null.
    delete process.env[CLAUDE_EFFORT_ENV];
    const clearedInherited = readResult(await handleReview('review', { mode: 'sync' }, repo, null, null, approve));
    assert.equal(claudeTurns, 3, 'clearing inherited CLAUDE_CODE_EFFORT_LEVEL starts a new model turn');
    assert.equal(getSession(clearedInherited.sessionHandle, { workspace: repo })?.lastReview?.reasoningEffort, null);
  } finally {
    if (previousEnv === undefined) delete process.env[CLAUDE_EFFORT_ENV];
    else process.env[CLAUDE_EFFORT_ENV] = previousEnv;
  }
});

test('an effort Claude Code does not know leaves the inherited one in force (#307)', () => {
  const previousEnv = process.env[CLAUDE_EFFORT_ENV];
  try {
    process.env[CLAUDE_EFFORT_ENV] = 'HIGH';
    assert.equal(effectiveClaudeEffort('Low', 'medium'), 'low');
    assert.equal(effectiveClaudeEffort(undefined, 'medium'), 'medium');
    assert.equal(effectiveClaudeEffort('minimal', 'medium'), 'high');
    assert.equal(effectiveClaudeEffort(), 'high');
    delete process.env[CLAUDE_EFFORT_ENV];
    assert.equal(effectiveClaudeEffort('none'), undefined);
  } finally {
    if (previousEnv === undefined) delete process.env[CLAUDE_EFFORT_ENV];
    else process.env[CLAUDE_EFFORT_ENV] = previousEnv;
  }
});

test('agy effort-suffixed model variants reuse across X-high and X + reasoning_effort=high, and re-run on another effort (#307)', async () => {
  const { repo } = fixtureRepo('agy-effort-suffix-reuse');
  let agyTurns = 0;

  adapterRegistry.agy = {
    id: 'agy',
    name: 'fixture',
    effortReplacesModelSuffix: true,
    probe: async () => ({
      installed: true,
      executionSupported: true,
      version: '307.0.0',
      config: { defaultModel: 'gemini-3.8-flash-high' },
    }),
    listModels: async () => ({
      source: 'fixture',
      models: [{ id: 'gemini-3.8-flash', efforts: ['low', 'medium', 'high'], effortRequired: true, isDefault: true }],
    }),
    execute: async (prompt, options) => {
      agyTurns++;
      return {
        status: 'completed',
        isError: false,
        truncated: false,
        continuationAvailable: true,
        nativeSessionId: `11111111-2222-3333-4444-88888888888${agyTurns}`,
        model: options.model,
        output: readyEnvelope(prompt),
      };
    },
  };

  await saveConfig({
    defaultBackend: 'agy',
    routing: { strategy: 'fixed', allowedBackends: ['agy'] },
    backends: { agy: {} },
  });

  // 1. Suffixed model without reasoning_effort runs a turn and stores model='gemini-3.8-flash-high', reasoningEffort=null.
  const suffixed = readResult(await handleReview('review', { mode: 'sync', model: 'gemini-3.8-flash-high' }, repo, null, null, approve));
  assert.equal(agyTurns, 1, 'initial suffixed agy review runs a turn');
  assert.equal(suffixed.verdict, 'READY');
  const firstReview = getSession(suffixed.sessionHandle, { workspace: repo })?.lastReview;
  assert.equal(firstReview?.model, 'gemini-3.8-flash-high');
  assert.equal(firstReview?.reasoningEffort, null);

  // 2. Base model + reasoning_effort='high' resolves to the same variant and reuses without a turn.
  const basePlusHigh = readResult(
    await handleReview('review', { mode: 'sync', model: 'gemini-3.8-flash', reasoning_effort: 'high' }, repo, null, null, approve),
  );
  assert.equal(agyTurns, 1, 'X + reasoning_effort=high reuses the X-high verdict without a model turn');
  assert.equal(basePlusHigh.sessionHandle, suffixed.sessionHandle);
  assert.match(basePlusHigh.answer, /^No model turn/);

  // 3. Suffixed model + same reasoning_effort='high' also reuses without a turn.
  const suffixedPlusHigh = readResult(
    await handleReview('review', { mode: 'sync', model: 'gemini-3.8-flash-high', reasoning_effort: 'high' }, repo, null, null, approve),
  );
  assert.equal(agyTurns, 1, 'X-high + reasoning_effort=high reuses the X-high verdict without a model turn');
  assert.equal(suffixedPlusHigh.sessionHandle, suffixed.sessionHandle);

  // 4. Another effort (different variant X-low) starts a new model turn.
  const lowVariant = readResult(
    await handleReview('review', { mode: 'sync', model: 'gemini-3.8-flash', reasoning_effort: 'low' }, repo, null, null, approve),
  );
  assert.equal(agyTurns, 2, 'another effort variant starts a new model turn');
  assert.equal(lowVariant.verdict, 'READY');
  const secondReview = getSession(lowVariant.sessionHandle, { workspace: repo })?.lastReview;
  assert.equal(secondReview?.model, 'gemini-3.8-flash-low');
  assert.equal(secondReview?.reasoningEffort, null);

  // 5. Suffixed X-low reuses the X + reasoning_effort=low verdict without a turn.
  const suffixedLow = readResult(await handleReview('review', { mode: 'sync', model: 'gemini-3.8-flash-low' }, repo, null, null, approve));
  assert.equal(agyTurns, 2, 'X-low reuses X + reasoning_effort=low without a model turn');
  assert.equal(suffixedLow.sessionHandle, lowVariant.sessionHandle);
});
