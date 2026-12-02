'use strict';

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

const { handleDelegate, delegatePrompt, placeResultSection } = require('../../../src/mcp/tools/delegate.tool.ts');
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

test('placeResultSection places RESULT last, moves trailing text before it, and flags missing sections (#288)', () => {
  assert.deepEqual(placeResultSection('Done.\nRESULT\nChanged: a.ts - edit\nCheck: npm test: PASS\nUndone: none'), {
    output: 'Done.\n\nRESULT\nChanged: a.ts - edit\nCheck: npm test: PASS\nUndone: none',
    missing: false,
  });

  assert.deepEqual(
    placeResultSection('Step 1.\n\nRESULT\nChanged: a.ts - edit\nCheck: npm test: PASS\nUndone: none\n\nExtra note after the section.'),
    {
      output: 'Step 1.\n\nExtra note after the section.\n\nRESULT\nChanged: a.ts - edit\nCheck: npm test: PASS\nUndone: none',
      missing: false,
    },
  );

  assert.deepEqual(placeResultSection('First mention RESULT\nRESULT\nChanged: none\nCheck: none\nUndone: none\nTrailing line.'), {
    output: 'First mention RESULT\n\nTrailing line.\n\nRESULT\nChanged: none\nCheck: none\nUndone: none',
    missing: false,
  });

  assert.deepEqual(placeResultSection('Completed the change without a section.'), {
    output: 'Completed the change without a section.',
    missing: true,
  });
});

test('delegate with delegate.resultSection on moves trailing text before RESULT and warns when missing (#288)', async () => {
  const originalCodex = adapterRegistry.codex;
  const outputs = [
    'Made the edit.\n\nRESULT\nChanged: a.ts - updated\nCheck: none\nUndone: none\n\nLet me know if you want more.',
    'Finished without a result block.',
    'Async finished without a result block.',
  ];
  const prompts = [];

  adapterRegistry.codex = {
    id: 'codex',
    name: 'fixture',
    probe: async () => ({ id: 'codex', installed: true, executionSupported: true, config: { defaultModel: MODEL } }),
    execute: async prompt => {
      prompts.push(prompt);
      return {
        status: 'completed',
        isError: false,
        output: outputs.shift(),
        nativeSessionId: `thread-${prompts.length}`,
        model: MODEL,
        truncated: false,
        continuationAvailable: true,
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
    assert.match(
      withSectionText,
      /Made the edit\.\n\nLet me know if you want more\.\n\nRESULT\nChanged: a\.ts - updated\nCheck: none\nUndone: none/,
    );
    assert.doesNotMatch(withSectionText, /The worker's answer has no RESULT section\./);

    const missingSync = await handleDelegate(
      { task: 'Update a.ts', backend: 'codex', model: MODEL, mode: 'sync' },
      repo,
      null,
      null,
      approve,
    );
    assert.equal(missingSync.isError, false, text(missingSync));
    assert.match(text(missingSync), /Warning: The worker's answer has no RESULT section\./);

    const startedAsync = await handleDelegate(
      { task: 'Update a.ts', backend: 'codex', model: MODEL, mode: 'async' },
      repo,
      null,
      null,
      approve,
    );
    const { taskHandle } = startedAsync.structuredContent;
    const deadline = Date.now() + 15_000;
    let task;
    for (;;) {
      task = readTask(taskHandle);
      if (task && task.state !== 'running') break;
      assert.ok(Date.now() < deadline, 'async task finished in time');
      await delay(25);
    }
    assert.equal(task.state, 'completed');
    assert.match(task.result.text, /Warning: The worker's answer has no RESULT section\./);
  } finally {
    adapterRegistry.codex = originalCodex;
  }
});
