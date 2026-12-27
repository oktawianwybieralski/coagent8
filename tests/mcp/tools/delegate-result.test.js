'use strict';

require('../../helpers/open-state.cjs');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { setTimeout: delay } = require('node:timers/promises');

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent8-delegate-result-'));
process.env.coagent8_DIR = path.join(tempDir, 'data');
process.env.coagent8_END_NOTES_DIR = path.join(tempDir, 'notes');

const { handleDelegate, delegatePrompt, extractResultSection } = require('../../../src/mcp/tools/delegate.tool.ts');
const { formatExecutionResult } = require('../../../src/mcp/result.ts');
const { saveConfig } = require('../../../src/config.ts');
const { adapterRegistry } = require('../../../src/backends/registry.ts');
const { readTask } = require('../../../src/sessions/tasks.ts');
const { stopActiveDelegations } = require('../../../src/execution/delegation.ts');

test.after(async () => {
  await stopActiveDelegations();
  fs.rmSync(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

const approve = { askConsent: async () => ({ approved: true, remember: false }) };
const MODEL = 'gpt-6.1-sol';
const text = result => result.content.map(part => part.text).join('\n');

let repos = 0;
function fixtureRepo() {
  const repo = path.join(tempDir, `repo-${++repos}`);
  fs.mkdirSync(repo);
  const git = (...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8', windowsHide: true }).trim();
  git('init', '-q');
  git('config', 'user.name', 'Fixture');
  git('config', 'user.email', 'fixture@example.invalid');
  fs.writeFileSync(path.join(repo, 'a.ts'), 'export const a = 1;\n');
  git('add', '.');
  git('commit', '-qm', 'base');
  return repo;
}

test('delegatePrompt keeps the short-report line when resultSection is off and asks for RESULT when on (#288)', () => {
  const offDefault = delegatePrompt('Do it', ['a.ts'], ['npm test']);
  const offExplicit = delegatePrompt('Do it', ['a.ts'], ['npm test'], false, false);
  assert.equal(offDefault, offExplicit);
  assert.match(
    offDefault,
    /End with a short report: the files you changed and why, each check with PASS, FAIL or NOT_RUN, and anything left undone\./,
  );
  assert.doesNotMatch(offDefault, /^RESULT$/m);

  const on = delegatePrompt('Do it', ['a.ts'], ['npm test'], false, true);
  assert.doesNotMatch(on, /End with a short report:/);
  assert.match(
    on,
    /End your answer with this exact section after any other text:\nRESULT\nChanged: <path> - <why>   \(one line per file, or "Changed: none"\)\nCheck: <command>: PASS \| FAIL \| NOT_RUN   \(one line per check, or "Check: none"\)\nUndone: <what is left undone, or none>/,
  );
});

test('extractResultSection extracts complete sections and flags missing or incomplete ones (#288)', () => {
  assert.deepEqual(extractResultSection('Done.\nRESULT\nChanged: a.ts - edit\nCheck: npm test: PASS\nUndone: none'), {
    output: 'Done.',
    resultSection: 'RESULT\nChanged: a.ts - edit\nCheck: npm test: PASS\nUndone: none',
  });

  assert.deepEqual(
    extractResultSection('Step 1.\n\nRESULT\nChanged: a.ts - edit\nCheck: npm test: PASS\nUndone: none\n\nExtra note after the section.'),
    {
      output: 'Step 1.\n\nExtra note after the section.',
      resultSection: 'RESULT\nChanged: a.ts - edit\nCheck: npm test: PASS\nUndone: none',
    },
  );

  assert.deepEqual(extractResultSection('First mention RESULT\nRESULT\nChanged: none\nCheck: none\nUndone: none\nTrailing line.'), {
    output: 'First mention RESULT\n\nTrailing line.',
    resultSection: 'RESULT\nChanged: none\nCheck: none\nUndone: none',
  });

  assert.deepEqual(extractResultSection('RESULT\nChanged: none\nCheck: none\nUndone: none'), {
    output: '',
    resultSection: 'RESULT\nChanged: none\nCheck: none\nUndone: none',
  });

  assert.deepEqual(extractResultSection('Done.\n\nRESULT'), {
    output: 'Done.\n\nRESULT',
    warning: "The worker's RESULT section is incomplete: missing Changed, Check or Undone.",
  });

  assert.deepEqual(extractResultSection('Done.\n\nRESULT\nChanged: a.ts - edit'), {
    output: 'Done.\n\nRESULT\nChanged: a.ts - edit',
    warning: "The worker's RESULT section is incomplete: missing Check or Undone.",
  });

  assert.deepEqual(extractResultSection('Done.\n\nRESULT\nChanged: a.ts - edit\nCheck: npm test: PASS'), {
    output: 'Done.\n\nRESULT\nChanged: a.ts - edit\nCheck: npm test: PASS',
    warning: "The worker's RESULT section is incomplete: missing Undone.",
  });

  assert.deepEqual(extractResultSection('Completed the change without a section.'), {
    output: 'Completed the change without a section.',
    warning: "The worker's answer has no RESULT section.",
  });
});

test('extractResultSection ignores fenced RESULT examples, rejects empty fields, and handles ANSI codes (#288)', () => {
  const fencedOnly = ['Example:', '```text', 'RESULT', 'Changed: a.ts - demo', 'Check: none', 'Undone: none', '```'].join('\n');
  assert.deepEqual(extractResultSection(fencedOnly), {
    output: fencedOnly,
    warning: "The worker's answer has no RESULT section.",
  });

  const tildeThenReal = [
    'Template:',
    '~~~',
    'RESULT',
    'Changed: a.ts - demo',
    'Check: none',
    'Undone: none',
    '~~~',
    '',
    'Done.',
    '',
    'RESULT',
    'Changed: real.ts - actual',
    'Check: npm test: PASS',
    'Undone: none',
  ].join('\n');
  assert.deepEqual(extractResultSection(tildeThenReal), {
    output: ['Template:', '~~~', 'RESULT', 'Changed: a.ts - demo', 'Check: none', 'Undone: none', '~~~', '', 'Done.'].join('\n'),
    resultSection: 'RESULT\nChanged: real.ts - actual\nCheck: npm test: PASS\nUndone: none',
  });

  const emptyField = 'Done.\n\nRESULT\nChanged:\nCheck:   \t\nUndone: none';
  assert.deepEqual(extractResultSection(emptyField), {
    output: emptyField,
    warning: "The worker's RESULT section is incomplete: missing Changed or Check.",
  });

  const ansiWrapped =
    '\x1b[32mDone editing.\x1b[0m\n\n\x1b[1mRESULT\x1b[0m\n\x1b[36mChanged:\x1b[0m a.ts - edit\nCheck: npm test: PASS\nUndone: none\n\n\x1b[33mTrailing note.\x1b[0m';
  assert.deepEqual(extractResultSection(ansiWrapped), {
    output: '\x1b[32mDone editing.\x1b[0m\n\n\x1b[33mTrailing note.\x1b[0m',
    resultSection: 'RESULT\nChanged: a.ts - edit\nCheck: npm test: PASS\nUndone: none',
  });
});

test('formatExecutionResult places resultSection after observed changes and loop report before footer (#288)', () => {
  const formatted = formatExecutionResult({
    isError: false,
    provider: 'codex',
    result: {
      status: 'completed',
      isError: false,
      output: 'Done.',
      model: MODEL,
      truncated: false,
      continuationAvailable: true,
    },
    sessionHandle: 'syn_sess_1',
    meta: { turn: 1, toolCount: 0, durationMs: 100, historyAvailable: true },
    warnings: [],
    changes: { changed: [], outsideScope: [], dirtyBefore: [], truncated: false },
    loop: { outcome: 'passed', fixRounds: 0, checks: [] },
    resultSection: 'RESULT\nChanged: none\nCheck: none\nUndone: none',
  });
  const body = formatted.content[0].text;
  const answerIdx = body.indexOf('Done.');
  const observedIdx = body.indexOf('Observed by CoAgent8');
  const loopIdx = body.indexOf('Loop by CoAgent8');
  const resultIdx = body.indexOf('RESULT\nChanged: none');
  const footerIdx = body.indexOf('CoAgent8: codex');
  assert.ok(answerIdx >= 0 && observedIdx > answerIdx && loopIdx > observedIdx && resultIdx > loopIdx && footerIdx > resultIdx, body);
});

test('delegate with delegate.resultSection on prints RESULT last and warns on missing, incomplete, or partial error outputs (#288)', async () => {
  const originalCodex = adapterRegistry.codex;
  const responses = [
    {
      status: 'completed',
      isError: false,
      output: 'Made the edit.\n\nRESULT\nChanged: a.ts - updated\nCheck: none\nUndone: none\n\nLet me know if you want more.',
    },
    {
      status: 'completed',
      isError: false,
      output: 'Partial block.\n\nRESULT\nChanged: a.ts - updated',
    },
    {
      status: 'completed',
      isError: false,
      output: 'Finished without a result block.',
    },
    {
      status: 'failed',
      isError: true,
      output: 'Started editing a.ts before failing.',
      error: { code: 'PROCESS_ERROR', message: 'worker exited early', retryable: false },
    },
    {
      status: 'failed',
      isError: true,
      output: '',
      error: { code: 'PROCESS_ERROR', message: 'worker exited with no output', retryable: false },
    },
    {
      status: 'completed',
      isError: false,
      output: 'Async edit.\n\nRESULT\nChanged: a.ts - async\nCheck: none\nUndone: none\n\nTrailing async note.',
    },
    {
      status: 'completed',
      isError: false,
      output: 'Async finished without a result block.',
    },
  ];
  const prompts = [];

  adapterRegistry.codex = {
    id: 'codex',
    name: 'fixture',
    probe: async () => ({ id: 'codex', installed: true, executionSupported: true, config: { defaultModel: MODEL } }),
    execute: async prompt => {
      prompts.push(prompt);
      const next = responses.shift();
      return {
        ...next,
        nativeSessionId: `thread-${prompts.length}`,
        model: MODEL,
        truncated: false,
        continuationAvailable: !next.isError,
      };
    },
  };

  try {
    const repo = fixtureRepo();
    await saveConfig({
      defaultBackend: 'codex',
      routing: { strategy: 'fixed', allowedBackends: ['codex'] },
      delegate: { resultSection: true },
    });

    // 1. Complete section is placed after Observed by CoAgent8 and before the CoAgent8 footer.
    const withSection = await handleDelegate(
      { task: 'Update a.ts', backend: 'codex', model: MODEL, mode: 'sync' },
      repo,
      null,
      null,
      approve,
    );
    assert.equal(withSection.isError, false, text(withSection));
    const withSectionText = text(withSection);
    assert.match(prompts[0], /^RESULT$/m);
    const proseIdx = withSectionText.indexOf('Made the edit.\n\nLet me know if you want more.');
    const observedIdx = withSectionText.indexOf('Observed by CoAgent8');
    const resultIdx = withSectionText.indexOf('RESULT\nChanged: a.ts - updated\nCheck: none\nUndone: none');
    const footerIdx = withSectionText.indexOf('CoAgent8: codex');
    assert.ok(proseIdx >= 0 && observedIdx > proseIdx && resultIdx > observedIdx && footerIdx > resultIdx, withSectionText);
    assert.doesNotMatch(withSectionText, /Warning: The worker's/);

    // 2. Incomplete section stays where it is (before Observed by CoAgent8) and adds an incomplete warning.
    const incompleteSync = await handleDelegate(
      { task: 'Update a.ts', backend: 'codex', model: MODEL, mode: 'sync' },
      repo,
      null,
      null,
      approve,
    );
    assert.equal(incompleteSync.isError, false, text(incompleteSync));
    const incompleteText = text(incompleteSync);
    assert.ok(incompleteText.indexOf('Partial block.\n\nRESULT\nChanged: a.ts - updated') < incompleteText.indexOf('Observed by CoAgent8'));
    assert.match(incompleteText, /Warning: The worker's RESULT section is incomplete: missing Check or Undone\./);

    // 3. Missing section on normal completion warns.
    const missingSync = await handleDelegate(
      { task: 'Update a.ts', backend: 'codex', model: MODEL, mode: 'sync' },
      repo,
      null,
      null,
      approve,
    );
    assert.equal(missingSync.isError, false, text(missingSync));
    assert.match(text(missingSync), /Warning: The worker's answer has no RESULT section\./);

    // 4. Error outcome with partial output warns.
    const errorWithOutput = await handleDelegate(
      { task: 'Update a.ts', backend: 'codex', model: MODEL, mode: 'sync' },
      repo,
      null,
      null,
      approve,
    );
    assert.equal(errorWithOutput.isError, true, text(errorWithOutput));
    assert.match(text(errorWithOutput), /Partial response:/);
    assert.match(text(errorWithOutput), /Warning: The worker's answer has no RESULT section\./);

    // 5. Error outcome with no output at all adds no RESULT warning.
    const errorNoOutput = await handleDelegate(
      { task: 'Update a.ts', backend: 'codex', model: MODEL, mode: 'sync' },
      repo,
      null,
      null,
      approve,
    );
    assert.equal(errorNoOutput.isError, true, text(errorNoOutput));
    assert.doesNotMatch(text(errorNoOutput), /RESULT section/);

    const waitTask = async taskHandle => {
      const deadline = Date.now() + 15_000;
      for (;;) {
        const task = readTask(taskHandle);
        if (task && task.state !== 'running') return task;
        assert.ok(Date.now() < deadline, 'async task finished in time');
        await delay(25);
      }
    };

    // 6. Async path places complete RESULT last (after Observed by CoAgent8) before the footer.
    const asyncCompleteStarted = await handleDelegate(
      { task: 'Update a.ts', backend: 'codex', model: MODEL, mode: 'async' },
      repo,
      null,
      null,
      approve,
    );
    const asyncCompleteTask = await waitTask(asyncCompleteStarted.structuredContent.taskHandle);
    assert.equal(asyncCompleteTask.state, 'completed');
    const asyncText = asyncCompleteTask.result.text;
    assert.ok(
      asyncText.indexOf('Async edit.\n\nTrailing async note.') < asyncText.indexOf('Observed by CoAgent8') &&
        asyncText.indexOf('Observed by CoAgent8') < asyncText.indexOf('RESULT\nChanged: a.ts - async\nCheck: none\nUndone: none') &&
        asyncText.indexOf('RESULT\nChanged: a.ts - async\nCheck: none\nUndone: none') < asyncText.indexOf('CoAgent8: codex'),
      asyncText,
    );
    assert.doesNotMatch(asyncText, /Warning: The worker's/);

    // 7. Async path warns when missing.
    const asyncMissingStarted = await handleDelegate(
      { task: 'Update a.ts', backend: 'codex', model: MODEL, mode: 'async' },
      repo,
      null,
      null,
      approve,
    );
    const asyncMissingTask = await waitTask(asyncMissingStarted.structuredContent.taskHandle);
    assert.equal(asyncMissingTask.state, 'completed');
    assert.match(asyncMissingTask.result.text, /Warning: The worker's answer has no RESULT section\./);
  } finally {
    adapterRegistry.codex = originalCodex;
  }
});
