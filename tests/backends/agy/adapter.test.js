'use strict';

require('../../helpers/open-state.cjs');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent8-backends-gemini-adapter-'));
process.env.coagent8_DIR = tempDir;
process.env.GEMINI_CLI_HOME = path.join(tempDir, 'original-home');
process.env.AGY_PATH = path.resolve(__dirname, '../../fixtures/agy-cli/agy.cjs');

const {
  execute,
  execute: executeGemini,
  resolveModelAndEffort,
  parseGeminiUsage,
  probe: probeGemini,
  inspectQuota: inspectGeminiQuota,
  probe: probeAgy,
  inspectQuota: inspectAgyQuota,
  listModels: listAgyModels,
  inheritedTools: inheritedAgyTools,
  agyAdapter,
} = require('../../../src/backends/agy/adapter.ts');
const { StreamReducer } = require('../../../src/execution/stream-reducer.ts');
const { ToolError } = require('../../../src/contracts/index.ts');
const { activeProcesses } = require('../../../src/execution/process.ts');
/** The model the controller would select; the adapter never chooses one. */
const MODEL = 'gemini-3.8-flash-high';
const { createGeminiCollector } = require('../../../src/backends/agy/collector.ts');
const { readResult } = require('../../helpers/result.cjs');

async function waitForActiveProcess(timeoutMs = 2000) {
  const start = Date.now();
  while (activeProcesses.size === 0 && Date.now() - start < timeoutMs) {
    await new Promise(r => setTimeout(r, 10));
  }
}

process.env.coagent8_QUOTA_CACHE = path.join(tempDir, 'quota-cache.json');

test.after(() => fs.rmSync(tempDir, { recursive: true, force: true }));

test('Gemini resolves relative primary and legacy data directories before entering its isolated workspace', async () => {
  const { getDataDir } = require('../../../src/paths.ts');
  const relative = path.relative(process.cwd(), tempDir);
  const cli = process.env.AGY_PATH;
  try {
    process.env.coagent8_DIR = relative;
    assert.equal(getDataDir(), tempDir);
    process.env.AGY_PATH = path.relative(process.cwd(), cli);
    process.env.coagent8_FIXTURE_CAPTURE = path.join(tempDir, 'relative-capture.json');
    const result = await execute('relative directory', { model: MODEL, cwd: relative });
    assert.equal(result.status, 'completed', JSON.stringify(result));
    const capture = JSON.parse(fs.readFileSync(process.env.coagent8_FIXTURE_CAPTURE, 'utf8'));
    assert.ok(capture.args.includes('--add-dir'));
    assert.equal(capture.args[capture.args.indexOf('--add-dir') + 1], tempDir);
    assert.equal(capture.nested, '1', 'agy passes the nested-turn guard to the MCP servers it starts (CUR-002)');
  } finally {
    process.env.coagent8_DIR = tempDir;
    process.env.AGY_PATH = cli;
    delete process.env.coagent8_FIXTURE_CAPTURE;
  }
});

test('Gemini production adapter uses runner, host access without prompts, streaming NDJSON and exact UUID resume (fixture)', async () => {
  process.env.coagent8_FIXTURE_CAPTURE = path.join(tempDir, 'capture.json');
  const events = [];
  const first = await execute('zażółć 😀', { cwd: tempDir, model: 'gemini-explicit', onEvent: e => events.push(e) });
  assert.equal(first.status, 'completed', JSON.stringify(first));
  assert.equal(first.model, 'gemini-explicit');
  assert.equal(first.usage.totalTokens, 14);
  assert.ok(first.output.includes('const value = 42;'));
  assert.ok(!first.output.includes('Draft'));
  assert.ok(!first.output.includes('PRIVATE_CHAIN'));
  assert.ok(events.some(e => e.type === 'tool_finished' && e.success));
  assert.ok(!JSON.stringify(events).includes('SYNTHETIC_SECRET'));

  const second = await execute('second turn', { model: MODEL, cwd: tempDir, nativeSessionId: first.nativeSessionId });
  assert.equal(second.status, 'completed');
  assert.equal(second.nativeSessionId, first.nativeSessionId);

  const capture = JSON.parse(fs.readFileSync(process.env.coagent8_FIXTURE_CAPTURE, 'utf8'));
  assert.ok(capture.args.includes('--conversation'));
  assert.ok(capture.args.includes(first.nativeSessionId));
  assert.ok(!capture.args.includes('--sandbox'));
  assert.ok(capture.args.includes('--dangerously-skip-permissions'));
  assert.ok(capture.args.includes('--output-format'));
  assert.ok(capture.args.includes('stream-json'));
  delete process.env.coagent8_FIXTURE_CAPTURE;
});

test('Gemini protocol errors are authoritative at exit zero and failures have typed codes (fixture)', async () => {
  for (const [mode, code] of [
    ['auth', 'AUTH_REQUIRED'],
    ['model', 'MODEL_UNAVAILABLE'],
    ['rate', 'RATE_LIMITED'],
    ['invalid-session', 'SESSION_INVALID'],
    ['error-exit-zero', 'PROCESS_ERROR'],
    ['no-terminal', 'PROTOCOL_ERROR'],
    ['malformed', 'PROTOCOL_ERROR'],
    ['exit-failed', 'AUTH_REQUIRED'],
  ]) {
    process.env.coagent8_FIXTURE_MODE = mode;
    const result = await execute('request', { model: MODEL, cwd: tempDir });
    assert.equal(result.status, 'failed', mode);
    assert.equal(result.error.code, code, mode);
    assert.equal(result.isError, true);
    assert.ok(!JSON.stringify(result).includes('fixtureSecret'));
  }

  process.env.coagent8_FIXTURE_MODE = 'wrong-session';
  assert.equal(
    (await execute('request', { model: MODEL, cwd: tempDir, nativeSessionId: '11111111-aaaa-bbbb-cccc-123456789012' })).error.code,
    'SESSION_INVALID',
  );

  process.env.coagent8_FIXTURE_MODE = 'rate-before-init';
  const resumedRate = await execute('request', { model: MODEL, cwd: tempDir, nativeSessionId: '11111111-aaaa-bbbb-cccc-123456789012' });
  assert.equal(resumedRate.error.code, 'RATE_LIMITED');
  assert.equal(resumedRate.continuationAvailable, true);
  delete process.env.coagent8_FIXTURE_MODE;

  assert.equal((await execute('request', { model: MODEL, nativeSessionId: 'latest' })).error.code, 'SESSION_INVALID');
  assert.equal((await execute('request', { model: MODEL, reasoningEffort: 'invalid-effort' })).error.code, 'CLI_UNSUPPORTED');

  const validEffort = await execute('request', { model: MODEL, cwd: tempDir, reasoningEffort: 'high' });
  assert.equal(validEffort.status, 'completed');

  process.env.coagent8_FIXTURE_MODE = 'sandbox-denied';
  const warnings = [];
  const deniedRes = await execute('request', {
    model: MODEL,
    cwd: tempDir,
    onEvent: e => {
      if (e.type === 'warning') warnings.push(e.message);
    },
  });
  assert.equal(deniedRes.status, 'completed', 'a denial is a warning; the answer stays');
  assert.equal(deniedRes.output, 'Answer from the files agy could read.');
  assert.equal(deniedRes.continuationAvailable, true);
  assert.equal(warnings.filter(w => /^agy denied /.test(w)).length, 1);

  process.env.coagent8_FIXTURE_MODE = 'sandbox-denied-empty';
  const empty = await execute('request', { model: MODEL, cwd: tempDir });
  assert.equal(empty.status, 'failed', 'a denial that ended the turn without an answer is not a completed answer');
  assert.equal(empty.error.code, 'POLICY_DENIED');
  assert.match(
    empty.error.message,
    /without an answer after it denied action command \(a deny rule, a hook or a missing permission\), including on automatic retry\. Check the agy permission rules and hooks/,
  );
  delete process.env.coagent8_FIXTURE_MODE;
});

test('a recovery turn is announced first, and a refusal means it does not run', async () => {
  process.env.coagent8_FIXTURE_MODE = 'sandbox-denied-recover';
  try {
    let charged = 0;
    const recovered = await execute('Change it', {
      model: MODEL,
      cwd: tempDir,
      beforeExtraTurn: async () => {
        charged++;
      },
    });
    assert.equal(charged, 1);
    assert.equal(recovered.status, 'completed', JSON.stringify(recovered.error));
    const warnings = [];
    const refused = await execute('Change it', {
      model: MODEL,
      cwd: tempDir,
      onEvent: event => event.type === 'warning' && warnings.push(event.message),
      beforeExtraTurn: async () => {
        throw new (require('../../../src/contracts/error.ts').ToolError)('ROOT_LIMIT', 'Root used its calls.');
      },
    });
    assert.equal(refused.status, 'failed');
    assert.equal(refused.error.code, 'POLICY_DENIED');
    assert.ok(warnings.some(warning => /No recovery turn ran: Root used its calls/.test(warning)));
    await assert.rejects(
      execute('Change it', {
        model: MODEL,
        cwd: tempDir,
        beforeExtraTurn: async () => {
          throw new (require('../../../src/contracts/error.ts').ToolError)('ABORTED', 'Root was cancelled.');
        },
      }),
      err => err.code === 'ABORTED',
      'a cancelled root ends the turn as cancelled',
    );
  } finally {
    delete process.env.coagent8_FIXTURE_MODE;
  }
});

test('#92: a delegate turn names the denied action and recovers once inside the workspace (fixture)', async () => {
  const capture = path.join(tempDir, 'write-denial-capture.json');
  Object.assign(process.env, {
    coagent8_FIXTURE_MODE: 'sandbox-denied-recover',
    coagent8_FIXTURE_DENIED_ACTION: 'read_file',
    coagent8_FIXTURE_CAPTURE: capture,
  });
  try {
    const warnings = [];
    const recovered = await execute('Change it', {
      model: MODEL,
      cwd: tempDir,
      writeScope: [],
      onEvent: e => {
        if (e.type === 'warning') warnings.push(e.message);
      },
    });
    assert.equal(recovered.status, 'completed', JSON.stringify(recovered.error));
    assert.equal(recovered.output, 'Recovered answer from read_file without shell commands.');
    const retry = JSON.parse(fs.readFileSync(capture, 'utf8'));
    assert.ok(
      retry.args.includes('--conversation') && !retry.args.includes('--sandbox'),
      'the writer retries in its conversation without the sandbox',
    );
    assert.match(
      retry.prompt,
      /^agy denied action read_file \(a deny rule, a hook or a missing permission\) and your previous turn ended without an answer\./,
    );
    assert.ok(retry.prompt.includes(`inside ${tempDir}, never another checkout`), 'the recovery prompt names the workspace');
    assert.deepEqual(warnings, [
      'agy denied action read_file (a deny rule, a hook or a missing permission) during the change; the answer may be incomplete.',
    ]);

    process.env.coagent8_FIXTURE_MODE = 'sandbox-denied-empty';
    const empty = await execute('Change it', { model: MODEL, cwd: tempDir, writeScope: [] });
    assert.equal(empty.status, 'failed');
    assert.equal(empty.error.code, 'POLICY_DENIED');
    assert.match(
      empty.error.message,
      /after it denied action read_file \(a deny rule, a hook or a missing permission\), including on automatic retry inside the workspace\. Check/,
    );

    Object.assign(process.env, {
      coagent8_FIXTURE_DENIED_ACTION: 'a1,a2,a3,a4,a5',
      coagent8_FIXTURE_RETRY_DENIED_ACTION: 'b1,b2,b3,b4,b5',
    });
    const many = await execute('Change it', { model: MODEL, cwd: tempDir, writeScope: [] });
    assert.match(
      many.error.message,
      /denied actions a1, a2, a3, a4, a5 \(a deny rule, a hook or a missing permission\), including/,
      'both turns together still name five actions at most',
    );
  } finally {
    for (const key of [
      'coagent8_FIXTURE_MODE',
      'coagent8_FIXTURE_DENIED_ACTION',
      'coagent8_FIXTURE_RETRY_DENIED_ACTION',
      'coagent8_FIXTURE_CAPTURE',
    ])
      delete process.env[key];
  }
});

test('#128: an answer before a network failure stands, with a warning; work in progress stays a failure', async () => {
  try {
    process.env.coagent8_FIXTURE_MODE = 'answer-then-network';
    const warnings = [];
    const stood = await execute('Answer', {
      model: MODEL,
      cwd: tempDir,
      onEvent: event => {
        if (event.type === 'warning') warnings.push(event.message);
      },
    });
    assert.equal(stood.status, 'completed');
    assert.equal(stood.error, undefined);
    assert.match(stood.output, /The whole answer/);
    assert.match(warnings.join(' '), /next request failed/);

    process.env.coagent8_FIXTURE_MODE = 'tool-then-network';
    const stopped = await execute('Answer', { model: MODEL, cwd: tempDir });
    assert.equal(stopped.status, 'failed', 'a tool ran after the text, so the turn was not done');
    assert.match(stopped.error.message, /no such host/);
    assert.match(stopped.output, /The whole answer/);

    process.env.coagent8_FIXTURE_MODE = 'answer-then-legacy-tool-network';
    const legacy = await execute('Answer', { model: MODEL, cwd: tempDir });
    assert.equal(legacy.status, 'failed', 'a legacy tool event also means the turn went on');

    process.env.coagent8_FIXTURE_MODE = 'streaming-then-network';
    const cut = await execute('Answer', { model: MODEL, cwd: tempDir });
    assert.equal(cut.status, 'failed', 'text still streaming is no finished answer');

    process.env.coagent8_FIXTURE_MODE = 'answer-then-network';
    const review = await execute('Answer', { model: MODEL, cwd: tempDir, requireCompleteTurn: true });
    assert.equal(review.status, 'failed', 'a review needs a turn that ended by itself');
  } finally {
    delete process.env.coagent8_FIXTURE_MODE;
  }
});

test("#89: an answer cut off at agy's output token limit is a completed, length-limited result (fixture)", async () => {
  try {
    process.env.coagent8_FIXTURE_MODE = 'output-limit';
    const warnings = [];
    const partial = await execute('Answer D1-D6', {
      model: MODEL,
      cwd: tempDir,
      onEvent: e => {
        if (e.type === 'warning') warnings.push(e.message);
      },
    });
    assert.equal(partial.status, 'completed', JSON.stringify(partial.error));
    assert.equal(partial.error, undefined);
    assert.equal(partial.lengthLimited, true);
    assert.equal(partial.output, 'D1: first part of a long answer');
    assert.equal(partial.continuationAvailable, true);
    assert.equal(warnings.filter(w => /output token limit; the answer is incomplete/.test(w)).length, 1);

    process.env.coagent8_FIXTURE_MODE = 'output-limit-empty';
    const empty = await execute('Answer D1-D6', { model: MODEL, cwd: tempDir });
    assert.equal(empty.status, 'failed');
    assert.equal(empty.error.code, 'PROCESS_ERROR');
    assert.match(empty.error.message, /output token limit before it answered\. Ask for a shorter answer in a new session/);
    assert.equal(empty.lengthLimited, true);

    process.env.coagent8_FIXTURE_MODE = 'max-tokens-empty';
    const stoppedEmpty = await execute('Answer D1-D6', { model: MODEL, cwd: tempDir });
    assert.equal(stoppedEmpty.status, 'failed', 'a stop at the limit without an answer is no answer');
    assert.match(stoppedEmpty.error.message, /output token limit before it answered/);

    process.env.coagent8_FIXTURE_MODE = 'max-tokens-failure';
    const unrelated = await execute('Answer D1-D6', { model: MODEL, cwd: tempDir });
    assert.equal(unrelated.status, 'failed', 'a stop at the limit does not clear an unrelated failure');
    assert.equal(unrelated.error.code, 'PROCESS_ERROR');
    assert.match(unrelated.error.message, /internal backend crash/);

    delete process.env.coagent8_FIXTURE_MODE;
    const normal = await execute('request', { model: MODEL, cwd: tempDir });
    assert.equal(normal.lengthLimited, undefined, 'without a reported stop agy reports no stop reason');
  } finally {
    delete process.env.coagent8_FIXTURE_MODE;
  }
});

test('#92: denied action names come from agy reports and stderr, bounded and without operands', () => {
  const collector = createGeminiCollector();
  collector.denyFromStderr(
    'jetski: no output produced - a tool required the "read_file" permission that headless mode cannot prompt for, so it was auto-denied.',
  );
  collector.denyFromStderr('jetski: RunCommand auto-denied by sandbox policy');
  collector.line(
    JSON.stringify({
      event: 'result',
      result: {
        conversation_id: '11111111-aaaa-bbbb-cccc-123456789012',
        status: 'SUCCESS',
        response: '',
        denied_actions: [
          { action: 'read_file' },
          { action: 'command' },
          { action: 'C:\\Users\\name\\secret.txt' },
          { action: 'rm -rf /' },
          {},
          null,
          ...['a1', 'a2', 'a3', 'a4'].map(action => ({ action })),
        ],
      },
    }),
  );
  const snapshot = collector.snapshot();
  assert.equal(snapshot.actionDenied, true);
  assert.deepEqual(
    snapshot.deniedActions,
    ['read_file', 'command', 'a1', 'a2', 'a3'],
    'identifiers only, five at most, no paths or command text',
  );
});

/** Runs one turn of a `step-*` fixture mode and collects its warnings and tool results. */
async function stepTurn(mode, options = {}) {
  process.env.coagent8_FIXTURE_MODE = mode;
  const warnings = [];
  const failedTools = [];
  try {
    const result = await execute('request', {
      model: MODEL,
      cwd: tempDir,
      onEvent: e => {
        if (e.type === 'warning') warnings.push(e.message);
        if (e.type === 'tool_finished' && !e.success) failedTools.push(e.name);
      },
      ...options,
    });
    return { result, warnings, failedTools };
  } finally {
    delete process.env.coagent8_FIXTURE_MODE;
  }
}

test('#327: a tool step stopped by a deny rule or a PreToolUse hook is a denied action (fixture)', async () => {
  for (const [mode, summary] of [
    ['step-rule', 'denied actions run_command, write_file'],
    ['step-hook', 'denied action run_command'],
  ]) {
    const { result, warnings } = await stepTurn(mode);
    assert.equal(result.status, 'completed', `${mode}: ${JSON.stringify(result.error)}`);
    assert.equal(result.output, 'Report of the turn.', mode);
    assert.deepEqual(warnings, [`agy ${summary} (a deny rule, a hook or a missing permission); the answer may be incomplete.`], mode);
  }
});

test('#327: an empty answer after a denied tool step gets the one recovery turn, and fails when none runs (fixture)', async () => {
  let recoveries = 0;
  const recovered = await stepTurn('step-rule-empty', {
    beforeExtraTurn: async () => {
      recoveries++;
    },
  });
  assert.equal(recoveries, 1);
  assert.equal(recovered.result.status, 'completed', JSON.stringify(recovered.result.error));
  assert.equal(recovered.result.output, 'Report of the turn.');
  assert.deepEqual(recovered.warnings, [
    'agy denied actions run_command, write_file (a deny rule, a hook or a missing permission); the answer may be incomplete.',
  ]);

  const refused = await stepTurn('step-hook-empty', {
    beforeExtraTurn: async () => {
      throw new ToolError('ROOT_LIMIT', 'Root used its calls.');
    },
  });
  assert.equal(refused.result.status, 'failed');
  assert.equal(refused.result.error.code, 'POLICY_DENIED');
  assert.match(
    refused.result.error.message,
    /without an answer after it denied action run_command \(a deny rule, a hook or a missing permission\)\. Check/,
  );
});

test('#327: an action named by denied_actions is not named again from its tool step (fixture)', async () => {
  const { result, warnings } = await stepTurn('step-headless');
  assert.equal(result.status, 'completed', JSON.stringify(result.error));
  assert.deepEqual(
    warnings.filter(w => /^agy denied /.test(w)),
    ['agy denied action command (a deny rule, a hook or a missing permission); the answer may be incomplete.'],
  );
});

test('#327: an ordinary tool error is not a denial (fixture)', async () => {
  const { result, warnings, failedTools } = await stepTurn('step-ordinary');
  assert.equal(result.status, 'completed', JSON.stringify(result.error));
  assert.deepEqual(failedTools, ['read_file']);
  assert.deepEqual(warnings, []);
  const empty = await stepTurn('step-ordinary-empty', {
    beforeExtraTurn: async () => assert.fail('no recovery turn without a denial'),
  });
  assert.notEqual(empty.result.error?.code, 'POLICY_DENIED');
});

test('#327: a failed subagent start without a reason is warned about and not called a denial (fixture)', async () => {
  const { result, warnings } = await stepTurn('step-subagent');
  assert.equal(result.status, 'completed', JSON.stringify(result.error));
  assert.deepEqual(warnings, ['agy could not start a subagent and gave no reason; the answer may be incomplete.']);
});

test('#327: the denial warning stays in the result when earlier warnings reach the cap (fixture)', async () => {
  const { executeTask } = require('../../../src/execution/controller.ts');
  const { saveConfig } = require('../../../src/config.ts');
  await saveConfig({ defaultBackend: 'agy', routing: { strategy: 'fixed', allowedBackends: ['agy'] } });
  Object.assign(process.env, { coagent8_FIXTURE_MODE: 'step-rule', coagent8_FIXTURE_UNKNOWN_TYPES: '5' });
  try {
    const parsed = readResult(await executeTask('request', 'request', { backend: 'agy' }, tempDir));
    assert.equal(parsed.status, 'completed', JSON.stringify(parsed));
    assert.equal(parsed.warnings.length, 5, parsed.text);
    assert.equal(
      parsed.warnings[0],
      'agy denied actions run_command, write_file (a deny rule, a hook or a missing permission); the answer may be incomplete.',
    );
    assert.equal(parsed.warnings.filter(w => /Ignored unknown Gemini event type/.test(w)).length, 4, parsed.text);
  } finally {
    delete process.env.coagent8_FIXTURE_MODE;
    delete process.env.coagent8_FIXTURE_UNKNOWN_TYPES;
  }
});

test("#327: a headless check's step tool is named only when neither denied_actions nor stderr named the action", () => {
  const step = JSON.stringify({
    event: 'step_update',
    step_update: {
      step_index: 1,
      state: 'ERROR',
      step_type: 'tool',
      tool_name: 'run_command',
      tool_info: {
        error: { message: 'permission check failed for unsandboxed "x": user denied permission to run command:\nx' },
      },
    },
  });
  const named = 'jetski: a tool required the "command" permission that headless mode cannot prompt for, so it was auto-denied.';
  const names = events => {
    const collector = createGeminiCollector();
    for (const event of events) event === step ? collector.line(event) : collector.denyFromStderr(event);
    return collector.snapshot().deniedActions;
  };
  assert.deepEqual(names([step]), ['run_command']);
  assert.deepEqual(names([step, 'jetski: RunCommand auto-denied by sandbox policy']), ['run_command'], 'stderr that names nothing');
  assert.deepEqual(names([step, named]), ['command']);
  assert.deepEqual(names([named, step]), ['command']);
});

test('#327: only a failed step whose error starts and ends as a measured denial counts', () => {
  const rule =
    'permission check failed for write_file "/work/b.txt": Permission denied for write_file(/work/b.txt). Matches user-configured deny rule.';
  const denied = (state, message, name = 'write_file') => {
    const collector = createGeminiCollector();
    collector.line(
      JSON.stringify({
        event: 'step_update',
        step_update: { step_index: 1, state, step_type: 'tool', tool_name: name, tool_info: { name, error: { message } } },
      }),
    );
    return collector.snapshot();
  };
  assert.deepEqual(denied('ERROR', rule).deniedActions, ['write_file']);
  assert.deepEqual(denied('ERROR', 'tool call denied by pre-tool hook').deniedActions, ['write_file']);
  for (const [state, message] of [
    ['DONE', rule],
    ['ERROR', `cannot read the log: ${rule}`],
    ['ERROR', `${rule} (from a log file)`],
    ['ERROR', 'open /work/b.txt: permission denied'],
    ['ERROR', 'the file says: tool call denied by pre-tool hook'],
    ['ERROR', 'user denied permission to run command:'],
    ['ERROR', { text: rule }],
  ]) {
    const snapshot = denied(state, message);
    assert.equal(snapshot.actionDenied, false, String(message));
    assert.deepEqual(snapshot.deniedActions, [], String(message));
  }
  const unnamed = denied('ERROR', rule, 'rm -rf /');
  assert.equal(unnamed.actionDenied, true, 'a denial without a usable name still counts');
  assert.deepEqual(unnamed.deniedActions, []);
});

test('#327: --mode auto is passed from agy 1.6.0 and not below or without a version (fixture)', async () => {
  const capture = path.join(tempDir, 'mode-capture.json');
  process.env.coagent8_FIXTURE_CAPTURE = capture;
  try {
    for (const [cliVersion, mode] of [
      ['1.5.7', null],
      ['1.5.32', null],
      ['1.6.0', 'auto'],
      ['1.6.3', 'auto'],
      ['2.0.0', 'auto'],
      ['unknown', null],
      ['installed', null],
      [undefined, null],
    ]) {
      const result = await execute('request', { model: MODEL, cwd: tempDir, cliVersion });
      assert.equal(result.status, 'completed', `${cliVersion}: ${JSON.stringify(result.error)}`);
      const { args } = JSON.parse(fs.readFileSync(capture, 'utf8'));
      assert.equal(args.includes('--mode') ? args[args.indexOf('--mode') + 1] : null, mode, String(cliVersion));
      assert.ok(args.includes('--dangerously-skip-permissions'), String(cliVersion));
    }
  } finally {
    delete process.env.coagent8_FIXTURE_CAPTURE;
  }
});

test('#327: a turn passes --mode auto from the version the probe read, on the first turn and the recovery (fixture)', async () => {
  const { executeTask } = require('../../../src/execution/controller.ts');
  const { saveConfig } = require('../../../src/config.ts');
  const log = path.join(tempDir, 'mode-launches.jsonl');
  await saveConfig({ defaultBackend: 'agy', routing: { strategy: 'fixed', allowedBackends: ['agy'] } });
  // `AGY_` variables are part of the probe cache key, so the version is read again.
  Object.assign(process.env, {
    AGY_FIXTURE_VERSION: '1.6.3',
    coagent8_FIXTURE_MODE: 'step-rule-empty',
    coagent8_FIXTURE_LAUNCH_LOG: log,
  });
  try {
    const parsed = readResult(await executeTask('request', 'request', { backend: 'agy' }, tempDir));
    assert.equal(parsed.status, 'completed', JSON.stringify(parsed));
    const turns = fs
      .readFileSync(log, 'utf8')
      .trim()
      .split('\n')
      .map(line => JSON.parse(line).args)
      .filter(isTurn);
    assert.equal(turns.length, 2);
    for (const args of turns) assert.equal(args[args.indexOf('--mode') + 1], 'auto', args.join(' '));
  } finally {
    for (const key of ['AGY_FIXTURE_VERSION', 'coagent8_FIXTURE_MODE', 'coagent8_FIXTURE_LAUNCH_LOG']) delete process.env[key];
  }
});

test('Gemini deadline preserves a partial public answer (fixture)', async () => {
  process.env.coagent8_FIXTURE_MODE = 'hang';
  const result = await execute('request', { model: MODEL, cwd: tempDir, timeoutMs: 4000 });
  assert.equal(result.status, 'timed_out');
  assert.equal(result.error.code, 'TIMEOUT');
  assert.ok(result.output.includes('Markdown'));
  delete process.env.coagent8_FIXTURE_MODE;
});

test('cancelled Gemini partial quoted credentials are redacted in both the public response and durable history', async () => {
  const { adapterRegistry } = require('../../../src/backends/registry.ts');
  const { executeTask } = require('../../../src/execution/controller.ts');
  const { sessionHistory } = require('../../../src/sessions/history/index.ts');
  const { saveConfig } = require('../../../src/config.ts');
  const { storedHistoryText } = require('../../helpers/records.cjs');
  const original = adapterRegistry.agy;
  const controller = new AbortController();
  adapterRegistry.agy = {
    ...original,
    execute: (prompt, options) =>
      execute(prompt, {
        ...options,
        onEvent: event => {
          options.onEvent?.(event);
          if (event.type === 'assistant_delta') controller.abort();
        },
      }),
  };
  process.env.coagent8_FIXTURE_MODE = 'secret-hang';
  try {
    await saveConfig({ defaultBackend: 'agy', routing: { strategy: 'fixed', allowedBackends: ['agy'] } });
    const response = await executeTask('partial answer', 'public request', { backend: 'agy' }, tempDir, controller.signal);
    assert.equal(readResult(response).status, 'cancelled', JSON.stringify(response));
    assert.ok(readResult(response).answer.includes('REDACTED'));
    assert.ok(!JSON.stringify(response).includes('fixtureSecret'));
    const handle = readResult(response).sessionHandle;
    const page = await sessionHistory(handle, tempDir);
    assert.equal(page.events.filter(e => e.type === 'assistant_message').length, 1);
    assert.equal(page.events.at(-1).status, 'cancelled');
    assert.ok(!JSON.stringify(page).includes('fixtureSecret'));
    assert.ok(!storedHistoryText(handle).includes('fixtureSecret'));
  } finally {
    adapterRegistry.agy = original;
    delete process.env.coagent8_FIXTURE_MODE;
  }
});

test('Gemini collector rejects malformed roles/content, duplicate terminal and total answer overflow', () => {
  const { classifyGeminiError } = require('../../../src/backends/agy/errors.ts');
  assert.equal(classifyGeminiError('Model report-429.txt not found').code, 'MODEL_UNAVAILABLE');
  assert.equal(classifyGeminiError('Connection failed on port 1429').code, 'PROCESS_ERROR');
  const c = createGeminiCollector();
  assert.throws(() => c.line(JSON.stringify({ type: 'message', role: 'assistant', content: 'private', thought: 'true' })), /metadata/);
  assert.throws(() => c.line(JSON.stringify({ type: 'message', role: 'assistant', content: 4 })), /Invalid/);
  assert.throws(() => c.line(JSON.stringify({ type: 'message', role: 'assistant', content: 'x'.repeat(1024 * 1024 + 1) })), {
    code: 'BUFFER_LIMIT',
  });
  const terminal = createGeminiCollector();
  terminal.line(JSON.stringify({ type: 'result', status: 'success' }));
  assert.throws(() => terminal.line(JSON.stringify({ type: 'result', status: 'success' })), /duplicate/);
});

test('Gemini collector ignores an unknown event type with one warning and keeps the answer (AUD-P1-5)', () => {
  const events = [];
  const c = createGeminiCollector(event => events.push(event));
  c.line(JSON.stringify({ type: 'message', role: 'assistant', content: 'answer' }));
  c.line(JSON.stringify({ type: 'progress_heartbeat', detail: 'new in a later agy' }));
  c.line(JSON.stringify({ type: 'progress_heartbeat', detail: 'again' }));
  c.line(JSON.stringify({ type: 'result', status: 'success' }));
  const snapshot = c.snapshot();
  assert.equal(snapshot.terminal, true);
  assert.equal(snapshot.terminalError, undefined);
  assert.equal(snapshot.output, 'answer');
  assert.deepEqual(
    events.filter(event => event.type === 'warning').map(event => event.message),
    ['Ignored unknown Gemini event type: progress_heartbeat'],
  );
  assert.throws(
    () => c.line(JSON.stringify({ type: 'brand_new', event_id: 'bad\nid' })),
    /metadata/,
    'metadata of an unknown event is still validated',
  );
});

test('Gemini production adapter reports a denial independently of terminal order and rejects real duplicates', async () => {
  try {
    for (const mode of ['sandbox-denied-stderr-first', 'sandbox-denied-stdout-first']) {
      process.env.coagent8_FIXTURE_MODE = mode;
      const warnings = [];
      const result = await execute('synthetic denial request', {
        model: MODEL,
        cwd: tempDir,
        onEvent: e => {
          if (e.type === 'warning') warnings.push(e.message);
        },
      });
      assert.equal(result.status, 'completed', mode);
      assert.equal(result.output, 'Answer from the files agy could read.', mode);
      assert.equal(warnings.filter(w => /^agy denied /.test(w)).length, 1, mode);
      assert.equal(result.continuationAvailable, true, mode);
      assert.equal(result.nativeSessionId, '11111111-aaaa-bbbb-cccc-123456789012');
    }
    process.env.coagent8_FIXTURE_MODE = 'sandbox-denied-duplicate';
    const duplicate = await execute('synthetic duplicate request', { model: MODEL, cwd: tempDir });
    assert.equal(duplicate.error.code, 'PROTOCOL_ERROR');
    assert.equal(duplicate.continuationAvailable, false);
  } finally {
    delete process.env.coagent8_FIXTURE_MODE;
  }
});

test('Gemini (agy) gets a 2 s SIGTERM grace on POSIX to shut down its own commands', async t => {
  if (process.platform === 'win32') {
    t.skip('POSIX process-group signals only');
    return;
  }
  const marker = path.join(tempDir, 'agy-clean-shutdown');
  process.env.coagent8_FIXTURE_MODE = 'sigterm-cleanup';
  process.env.coagent8_FIXTURE_MARKER = marker;
  try {
    const controller = new AbortController();
    const result = await execute('request', {
      model: MODEL,
      cwd: tempDir,
      timeoutMs: 15000,
      abortSignal: controller.signal,
      onEvent: event => {
        if (event.type === 'assistant_delta' || event.type === 'assistant_message') controller.abort();
      },
    });
    assert.equal(result.status, 'cancelled');
    // Exit code, signal and the handler marker tell a signal before the handler (SIGTERM, no
    // marker) from a cleanup that outlasted the grace (SIGKILL).
    const exit = `exitCode=${result.exitCode} signal=${result.signal} handlerEntered=${fs.existsSync(`${marker}.received`)}`;
    assert.equal(result.exitCode, 0, exit);
    assert.equal(result.signal, null, exit);
    assert.equal(fs.readFileSync(marker, 'utf8'), 'clean', 'agy finished its SIGTERM cleanup before SIGKILL');
  } finally {
    delete process.env.coagent8_FIXTURE_MODE;
    delete process.env.coagent8_FIXTURE_MARKER;
  }
});

test('prompt is delivered via STDIN and omitted from CLI args', async () => {
  const capturePath = path.join(tempDir, 'capture-stdin.json');
  process.env.coagent8_FIXTURE_CAPTURE = capturePath;

  const testPrompt = 'Synthesize architecture and audit diff boundaries.';
  const result = await executeGemini(testPrompt, { model: MODEL, cwd: tempDir });

  assert.equal(result.status, 'completed', JSON.stringify(result));
  assert.ok(fs.existsSync(capturePath), 'Fixture capture must exist');

  const capture = JSON.parse(fs.readFileSync(capturePath, 'utf8'));
  assert.equal(capture.prompt, testPrompt, 'Prompt must be received by process stdin');
  assert.ok(!capture.args.includes('-p'), 'CLI args must not include -p flag');
  assert.ok(!capture.args.includes('--print'), 'CLI args must not include --print with prompt value');
  assert.ok(!capture.args.includes(testPrompt), 'Prompt text must not be passed in CLI argument vector');

  delete process.env.coagent8_FIXTURE_CAPTURE;
});

test('large prompts exceeding 32KB pass safely via STDIN without CreateProcessW limit crashes', async () => {
  const capturePath = path.join(tempDir, 'capture-large-stdin.json');
  process.env.coagent8_FIXTURE_CAPTURE = capturePath;

  // 64KB prompt - exceeds Windows 32767 chars CreateProcessW command line limit
  const largePrompt = 'A'.repeat(64 * 1024);
  const result = await executeGemini(largePrompt, { model: MODEL, cwd: tempDir });

  assert.equal(result.status, 'completed', JSON.stringify(result));
  assert.ok(fs.existsSync(capturePath));

  const capture = JSON.parse(fs.readFileSync(capturePath, 'utf8'));
  assert.equal(capture.prompt.length, 64 * 1024, 'Full 64KB prompt delivered via stdin');
  assert.ok(!capture.args.includes(largePrompt), 'Large prompt was not in argv');

  delete process.env.coagent8_FIXTURE_CAPTURE;
});

test('resolveModelAndEffort decouples base models from reasoning effort', () => {
  // 1. Explicit effort strips synthetic suffix
  assert.deepEqual(resolveModelAndEffort('gemini-3.8-flash-high', 'low'), {
    model: 'gemini-3.8-flash',
    effort: 'low',
  });
  assert.deepEqual(resolveModelAndEffort('gemini-3.8-flash-high', 'high'), {
    model: 'gemini-3.8-flash',
    effort: 'high',
  });
  assert.deepEqual(resolveModelAndEffort('gemini-3.7-flash-medium', 'max'), {
    model: 'gemini-3.7-flash',
    effort: 'max',
  });
  assert.deepEqual(resolveModelAndEffort('gemini-3.1-pro-low', 'high'), {
    model: 'gemini-3.1-pro',
    effort: 'high',
  });
  assert.deepEqual(resolveModelAndEffort('gpt-oss-120b-medium', 'xhigh'), {
    model: 'gpt-oss-120b',
    effort: 'xhigh',
  });

  // 2. Explicit effort on model without synthetic suffix preserves model
  assert.deepEqual(resolveModelAndEffort('gemini-3.8-flash', 'medium'), {
    model: 'gemini-3.8-flash',
    effort: 'medium',
  });
  assert.deepEqual(resolveModelAndEffort('claude-sonnet-4-6', 'high'), {
    model: 'claude-sonnet-4-6',
    effort: 'high',
  });

  // 3. Model without effort specified retains its exact name (for catalog matching)
  assert.deepEqual(resolveModelAndEffort('gemini-3.8-flash-high', undefined), {
    model: 'gemini-3.8-flash-high',
    effort: undefined,
  });
  assert.deepEqual(resolveModelAndEffort('gemini-3.8-flash-high', null), {
    model: 'gemini-3.8-flash-high',
    effort: undefined,
  });

  // 4. Undefined model with explicit effort
  assert.deepEqual(resolveModelAndEffort(undefined, 'high'), {
    model: undefined,
    effort: 'high',
  });
});

test('execute separates model and effort into distinct CLI arguments', async () => {
  const capturePath = path.join(tempDir, 'capture-model-effort.json');
  process.env.coagent8_FIXTURE_CAPTURE = capturePath;

  await executeGemini('test prompt', {
    cwd: tempDir,
    model: 'gemini-3.8-flash-high',
    reasoningEffort: 'low',
  });

  assert.ok(fs.existsSync(capturePath));
  const capture = JSON.parse(fs.readFileSync(capturePath, 'utf8'));

  // Suffix -high was stripped because effort low was explicitly specified
  const modelIdx = capture.args.indexOf('--model');
  assert.ok(modelIdx !== -1, 'Must include --model flag');
  assert.equal(capture.args[modelIdx + 1], 'gemini-3.8-flash', 'Model must have suffix stripped');

  const effortIdx = capture.args.indexOf('--effort');
  assert.ok(effortIdx !== -1, 'Must include --effort flag');
  assert.equal(capture.args[effortIdx + 1], 'low', 'Effort must be low');

  delete process.env.coagent8_FIXTURE_CAPTURE;
});

test('messages exceeding maxMessages set isTruncated and throw in Gemini adapter', async () => {
  const reducer = new StreamReducer({ maxMessages: 3 });
  reducer.upsertMessage('m1', 'first');
  reducer.upsertMessage('m2', 'second');
  reducer.upsertMessage('m3', 'third');
  assert.equal(reducer.isTruncated(), false);

  // 4th message exceeds limit -> rejected and marked truncated
  reducer.upsertMessage('m4', 'fourth');
  assert.equal(reducer.isTruncated(), true);
  assert.equal(reducer.getMessageMap().size, 3);

  // Gemini adapter throws BufferLimitError when exceeding maxMessages public messages
  const { createGeminiCollector } = require('../../../src/backends/agy/collector.ts');
  const collector = createGeminiCollector();
  for (let i = 0; i < 50; i++) {
    collector.line(JSON.stringify({ type: 'message', role: 'assistant', content: `Message ${i}`, message_id: `msg-${i}` }));
  }
  assert.throws(
    () => collector.line(JSON.stringify({ type: 'message', role: 'assistant', content: 'Message 51', message_id: 'msg-51' })),
    /Too many public messages/,
  );
});

test('gemini-adapter: parseGeminiUsage parses agy usage groups and computes bottleneck headroom', () => {
  const samplePayload = {
    status: 'SUCCESS',
    command: {
      name: 'usage',
      data: {
        groups: [
          {
            name: 'Gemini Models',
            buckets: [
              {
                id: 'gemini-weekly',
                name: 'Weekly Limit Remaining',
                window: 'weekly',
                remaining_fraction: 0.596,
                reset_time: '2026-10-05T18:00:00Z',
              },
              {
                id: 'gemini-5h',
                name: 'Five Hour Limit Remaining',
                window: '5h',
                remaining_fraction: 0.796,
                reset_time: '2026-10-05T16:00:00Z',
              },
            ],
          },
        ],
      },
    },
  };

  const quota = parseGeminiUsage(samplePayload);
  assert.ok(quota);
  assert.equal(quota.measured, true);
  assert.equal(quota.headroomPercent, 60);
  assert.equal(quota.usedPercent, 40);
  assert.equal(quota.resetsAt, '2026-10-05T18:00:00Z');
  assert.equal(quota.window, 'weekly');
  assert.equal(quota.buckets.length, 2);
});

test('Gemini falls back to the requested model when agy omits it from init', async () => {
  process.env.coagent8_FIXTURE_MODE = 'init-without-model';
  try {
    const result = await execute('request', { cwd: tempDir, model: 'gemini-3.8-flash-low' });
    assert.equal(result.status, 'completed', JSON.stringify(result));
    assert.equal(result.model, 'gemini-3.8-flash-low');
  } finally {
    delete process.env.coagent8_FIXTURE_MODE;
  }
});

test('agy always runs exactly the selected model; the controller, not the adapter, asks for consent (AUD-P1-7)', async () => {
  const capturePath = path.join(tempDir, 'governed-capture.json');
  process.env.coagent8_FIXTURE_CAPTURE = capturePath;
  try {
    const unselected = await execute('request', { cwd: tempDir });
    assert.equal(unselected.error.code, 'INPUT_LIMIT', "agy's interface selection never decides the model");
    assert.equal(fs.existsSync(capturePath), false, 'agy is not launched without a model');
    const plain = await execute('request', { model: MODEL, cwd: tempDir });
    assert.equal(plain.status, 'completed', JSON.stringify(plain));
    const args = JSON.parse(fs.readFileSync(capturePath, 'utf8')).args;
    assert.equal(args[args.indexOf('--model') + 1], MODEL);
    fs.rmSync(capturePath);
    const expensive = 'claude-opus-4-6-thinking';
    const ran = await execute('request', { cwd: tempDir, model: expensive });
    assert.equal(ran.status, 'completed', JSON.stringify(ran));
    const expensiveArgs = JSON.parse(fs.readFileSync(capturePath, 'utf8')).args;
    assert.equal(expensiveArgs[expensiveArgs.indexOf('--model') + 1], expensive);
  } finally {
    delete process.env.coagent8_FIXTURE_CAPTURE;
  }
});

test('agy /usage runs only from quota inspection, sandboxed; probe and execute launch no extra process (AUD-P1-4)', async () => {
  const capture = path.join(tempDir, 'probe-capture.json');
  process.env.coagent8_FIXTURE_CAPTURE = capture;
  try {
    const probed = await probeGemini();
    assert.equal(probed.installed, true);
    assert.equal(probed.quota, undefined, 'the probe makes no /usage call');
    assert.equal(fs.existsSync(capture), false, 'the probe runs only --version, which the fixture answers before capturing');
    const quota = await inspectGeminiQuota(probed);
    assert.equal(quota.measured, true);
    const usageCall = JSON.parse(fs.readFileSync(capture, 'utf8'));
    assert.equal(usageCall.prompt, '/usage');
    assert.ok(usageCall.args.includes('--sandbox'), 'the quota read is sandboxed like every agy launch');
    fs.rmSync(capture);
    const launches = [];
    const result = await executeGemini('question', { model: MODEL, cwd: tempDir, onEvent: () => {} });
    assert.equal(result.status, 'completed', JSON.stringify(result.error));
    launches.push(JSON.parse(fs.readFileSync(capture, 'utf8')));
    assert.ok(!launches[0].args.includes('--version'), 'execute launches the turn directly');
  } finally {
    delete process.env.coagent8_FIXTURE_CAPTURE;
    fs.rmSync(capture, { force: true });
  }
});

test('gemini-adapter: a window without remaining_fraction is unmeasured, not full headroom (AUD-P2-2)', () => {
  const payload = buckets => ({ status: 'SUCCESS', command: { name: 'usage', data: { groups: [{ name: 'Gemini', buckets }] } } });
  assert.equal(parseGeminiUsage(payload([{ id: 'weekly', window: 'weekly' }])), undefined, 'no measured window, no quota');
  const partial = parseGeminiUsage(
    payload([
      { id: 'five-hour', window: '5h' },
      { id: 'weekly', window: 'weekly', remaining_fraction: 0.3 },
    ]),
  );
  assert.equal(partial.headroomPercent, 30);
  assert.equal(partial.buckets.length, 1, 'the unmeasured window is not reported');
  assert.equal(parseGeminiUsage('not a payload'), undefined);
});

test('every agy launch disables its auto-updater, whose console window takes the focus on Windows (WINDOWS-001)', async () => {
  const { listModels } = require('../../../src/backends/agy/adapter.ts');
  const { getAgyProfileDir } = require('../../../src/paths.ts');
  const log = path.join(tempDir, 'launches.jsonl');
  const inherited = process.env.AGY_CLI_DISABLE_AUTO_UPDATE;
  // agy 1.3.1 honours only 'true'; an inherited '1' must not leave the updater on.
  process.env.AGY_CLI_DISABLE_AUTO_UPDATE = '1';
  process.env.coagent8_FIXTURE_LAUNCH_LOG = log;
  const windows = process.platform === 'win32';
  // A fresh data directory: the reads below must not create CoAgent8's agy profile (#224).
  process.env.coagent8_DIR = fs.mkdtempSync(path.join(tempDir, 'launches-'));
  try {
    const probed = await probeGemini();
    await inspectGeminiQuota(probed);
    assert.ok(await listModels());
    assert.ok(await inheritedAgyTools());
    if (windows) {
      assert.equal(fs.existsSync(getAgyProfileDir()), false, 'probe, quota, catalog and tools read create no profile');
      assert.deepEqual(await inheritedAgyTools(), { mcpServers: [], plugins: [] }, 'a profile not created yet has nothing');
    }
    const result = await executeGemini('question', { model: MODEL, cwd: tempDir, onEvent: () => {} });
    assert.equal(result.status, 'completed', JSON.stringify(result.error));
    const resumed = await executeGemini('again', { model: MODEL, cwd: tempDir, nativeSessionId: result.nativeSessionId });
    assert.equal(resumed.status, 'completed', JSON.stringify(resumed.error));
    const launches = fs
      .readFileSync(log, 'utf8')
      .trim()
      .split('\n')
      .map(line => JSON.parse(line));
    // Outside Windows the inherited tools read lists MCP servers. On Windows it starts no agy
    // while the profile does not exist; every turn, the resumed one included, verifies it first.
    assert.equal(
      launches.length,
      windows ? 9 : 6,
      `probe, quota read, catalog, ${windows ? 'profile check, turn, profile check and resume' : 'inherited tools, turn and resume'}`,
    );
    for (const launch of launches) {
      assert.equal(launch.autoUpdate, 'true', JSON.stringify(launch.args));
      // #224: turns and the profile check see CoAgent8's profile on Windows; `--version`, `/usage`
      // and `models` load no turn tools and keep the user's. HOME, which git and bash read, stays.
      const profiled = launch.args.includes('--dangerously-skip-permissions') || isCheck(launch.args);
      const own = !windows || !profiled;
      assert.equal(launch.userProfile, own ? (process.env.USERPROFILE ?? null) : getAgyProfileDir(), JSON.stringify(launch.args));
      assert.equal(launch.home, process.env.HOME ?? null, JSON.stringify(launch.args));
    }
    assert.equal(process.env.AGY_CLI_DISABLE_AUTO_UPDATE, '1', 'the server environment is not changed');
  } finally {
    process.env.coagent8_DIR = tempDir;
    delete process.env.coagent8_FIXTURE_LAUNCH_LOG;
    if (inherited === undefined) delete process.env.AGY_CLI_DISABLE_AUTO_UPDATE;
    else process.env.AGY_CLI_DISABLE_AUTO_UPDATE = inherited;
    fs.rmSync(log, { force: true });
  }
});

test('agy inherited tools: enabled MCP servers from `agy mcp list` and enabled discovered plugins (CUR-002)', async () => {
  const { parseAgyMcpList, listAgyPlugins, inheritedTools } = require('../../../src/backends/agy/adapter.ts');
  // Recorded from agy 1.3.1 (2026-10-07), plus a disabled row.
  assert.deepEqual(
    parseAgyMcpList(
      'NAME      TYPE   STATUS    COMMAND/URL\ncontext7  stdio  enabled   npx.cmd -y @upstash/context7-mcp\nold       http   disabled  http://127.0.0.1:9/mcp\n',
    ),
    ['context7'],
  );
  assert.deepEqual(parseAgyMcpList('No MCP servers configured.\n'), []);

  const config = path.join(tempDir, 'agy-config');
  const plugin = (dir, manifest) => {
    fs.mkdirSync(path.join(config, 'plugins', dir), { recursive: true });
    if (manifest) fs.writeFileSync(path.join(config, 'plugins', dir, 'plugin.json'), JSON.stringify(manifest));
  };
  assert.deepEqual(listAgyPlugins(config), [], 'no plugins directory');
  plugin('kit', { name: 'kit' });
  plugin('shipped-off', { disabled: true });
  plugin('turned-on', { disabled: true });
  plugin('turned-off', {});
  plugin('not-a-plugin', null);
  fs.writeFileSync(
    path.join(config, 'config.json'),
    JSON.stringify({ plugins: { 'turned-on': { enabled: true }, 'turned-off': { enabled: false } } }),
  );
  assert.deepEqual(listAgyPlugins(config).sort(), ['kit', 'turned-on']);
  // #224: the profile check counts disabled plugins too, as it counts disabled MCP servers.
  assert.deepEqual(listAgyPlugins(config, { includeDisabled: true }).sort(), ['kit', 'shipped-off', 'turned-off', 'turned-on']);

  process.env.coagent8_FIXTURE_AGY_MCP = JSON.stringify([
    ['coagent8', 'enabled'],
    ['context7', 'disabled'],
  ]);
  process.env.coagent8_FIXTURE_AGY_PLUGINS = JSON.stringify(['team-kit']);
  try {
    // On Windows the read is the profile check of #224: every configured server counts, as do
    // the plugins `agy plugin list` names; elsewhere the enabled servers of the user's own agy.
    assert.deepEqual(
      await inheritedTools(),
      process.platform === 'win32'
        ? { mcpServers: ['coagent8', 'context7'], plugins: ['team-kit'] }
        : { mcpServers: ['coagent8'], plugins: [] },
    );
  } finally {
    delete process.env.coagent8_FIXTURE_AGY_MCP;
    delete process.env.coagent8_FIXTURE_AGY_PLUGINS;
  }
});

test('agy profile (#224): the Windows environment carries the profile as USERPROFILE, other platforms are unchanged', () => {
  const { agyEnvironment, agyConfigDir, usesAgyProfile } = require('../../../src/backends/agy/adapter.ts');
  const { getAgyProfileDir } = require('../../../src/paths.ts');
  const dataDir = fs.mkdtempSync(path.join(tempDir, 'profile-env-'));
  process.env.coagent8_DIR = dataDir;
  try {
    assert.equal(getAgyProfileDir(), path.join(dataDir, 'agy-profile'));
    assert.equal(usesAgyProfile('win32'), true);
    assert.equal(usesAgyProfile('linux'), false);
    assert.equal(usesAgyProfile('darwin'), false);

    const windows = agyEnvironment('win32');
    assert.equal(windows.USERPROFILE, getAgyProfileDir());
    assert.equal(Object.keys(windows).filter(key => key.toUpperCase() === 'USERPROFILE').length, 1);
    assert.equal(windows.HOME, process.env.HOME, 'git and bash keep their home');
    assert.equal(windows.AGY_CLI_DISABLE_AUTO_UPDATE, 'true');
    assert.equal(fs.existsSync(getAgyProfileDir()), false, 'only the turn path creates the profile');
    assert.equal(agyConfigDir('win32'), path.join(getAgyProfileDir(), '.gemini'));

    for (const platform of ['linux', 'darwin']) {
      const env = agyEnvironment(platform);
      assert.equal(env.USERPROFILE, process.env.USERPROFILE, platform);
      assert.equal(env.HOME, process.env.HOME, platform);
    }
    assert.equal(agyConfigDir('linux'), path.join(process.env.GEMINI_CLI_HOME, '.gemini'));
  } finally {
    process.env.coagent8_DIR = tempDir;
  }
});

test('agy profile (#224): plugin and MCP lists of agy 1.5.18 parse to every configured name', () => {
  const { parseAgyPluginList, configuredAgyMcpServers } = require('../../../src/backends/agy/adapter.ts');
  // Recorded from agy 1.5.18 (2026-11-27) on a scratch profile.
  assert.deepEqual(parseAgyPluginList('[]\n'), []);
  assert.deepEqual(
    parseAgyPluginList(
      '[\n  {\n    "name": "demo-plugin",\n    "enabled": true,\n    "version": "0.1.0",\n    "path": "C:\\\\p\\\\demo-plugin"\n  }\n]\n',
    ),
    ['demo-plugin'],
  );
  assert.equal(parseAgyPluginList('No plugins installed.\n'), undefined);
  assert.equal(parseAgyPluginList(''), undefined, 'no output is no evidence of zero plugins');
  assert.equal(parseAgyPluginList('{"plugins":[]}'), undefined);
  assert.equal(parseAgyPluginList('[{"enabled":true}]'), undefined, 'an entry without a name');
  assert.deepEqual(configuredAgyMcpServers('No MCP servers configured.\n'), []);
  // Anything but the empty message or a NAME ... STATUS table is a failed check, not zero servers.
  for (const unknown of ['', 'Error: could not read config\n', 'No servers.\n', 'SERVER  TYPE  STATE\ndemo  stdio  enabled\n']) {
    assert.equal(configuredAgyMcpServers(unknown), undefined, JSON.stringify(unknown));
  }
  assert.deepEqual(configuredAgyMcpServers('NAME  TYPE  STATUS  COMMAND/URL\n'), [], 'a header without rows');
  assert.deepEqual(
    configuredAgyMcpServers(
      'NAME         TYPE   STATUS    COMMAND/URL\ndemo-server  stdio  enabled   node demo.js\nold          http   disabled  http://127.0.0.1:9/mcp\n',
    ),
    ['demo-server', 'old'],
  );
});

/** Runs `body` with a fresh data directory, so the profile and its markers start empty. */
async function withFreshProfile(body) {
  const dataDir = fs.mkdtempSync(path.join(tempDir, 'profile-'));
  const log = path.join(dataDir, 'launches.jsonl');
  process.env.coagent8_DIR = dataDir;
  process.env.coagent8_FIXTURE_LAUNCH_LOG = log;
  const launches = () =>
    fs.existsSync(log)
      ? fs
          .readFileSync(log, 'utf8')
          .trim()
          .split('\n')
          .map(line => JSON.parse(line).args)
      : [];
  try {
    await body({ dataDir, launches });
  } finally {
    process.env.coagent8_DIR = tempDir;
    delete process.env.coagent8_FIXTURE_LAUNCH_LOG;
    delete process.env.coagent8_FIXTURE_AGY_MCP;
    delete process.env.coagent8_FIXTURE_AGY_PLUGINS;
    delete process.env.coagent8_FIXTURE_MODE;
  }
}

const isTurn = args => args.includes('--output-format');
const isCheck = args => (args[0] === 'mcp' || args[0] === 'plugin') && args[1] === 'list';

test(
  'agy profile (#224): every turn verifies the profile in its directory, so a server added during a turn refuses the next',
  { skip: process.platform !== 'win32' && 'the profile is used on Windows only' },
  async () => {
    await withFreshProfile(async ({ dataDir, launches }) => {
      const cwdLog = path.join(dataDir, 'cwd.jsonl');
      process.env.coagent8_FIXTURE_CWD_LOG = cwdLog;
      try {
        const first = await execute('first', { model: MODEL, cwd: tempDir });
        assert.equal(first.status, 'completed', JSON.stringify(first.error));
        const second = await execute('second', { model: MODEL, cwd: tempDir });
        assert.equal(second.status, 'completed', JSON.stringify(second.error));
        const args = launches();
        assert.deepEqual(
          args
            .filter(isCheck)
            .map(a => a.slice(0, 2).join(' '))
            .sort(),
          ['mcp list', 'mcp list', 'plugin list', 'plugin list'],
          'checked before each turn',
        );
        assert.equal(args.filter(isTurn).length, 2);
        assert.ok(args.findIndex(isCheck) < args.findIndex(isTurn), 'verified before the first turn');
        // The check runs where the turn runs, so workspace-scoped agy configuration counts.
        const cwds = fs
          .readFileSync(cwdLog, 'utf8')
          .trim()
          .split('\n')
          .map(line => JSON.parse(line));
        for (const entry of cwds.filter(entry => isCheck(entry.args))) {
          // Windows paths ignore case; the drive letter of process.cwd() may differ.
          assert.equal(path.resolve(entry.cwd).toLowerCase(), path.resolve(tempDir).toLowerCase());
        }

        // A command of the second turn ran `agy mcp add` in the profile (its USERPROFILE).
        process.env.coagent8_FIXTURE_AGY_MCP = JSON.stringify([['added', 'enabled']]);
        const third = await execute('third', { model: MODEL, cwd: tempDir });
        assert.equal(third.status, 'failed');
        assert.equal(third.error.code, 'POLICY_DENIED');
        assert.match(third.error.message, /MCP servers added/);
        assert.equal(launches().filter(isTurn).length, 2, 'the third turn did not start');
      } finally {
        delete process.env.coagent8_FIXTURE_CWD_LOG;
      }
    });
  },
);

test(
  'agy profile (#224): a configured MCP server, a listed, discovered or disabled plugin, or a check that fails or is not understood refuses the turn',
  { skip: process.platform !== 'win32' && 'the profile is used on Windows only' },
  async () => {
    const { getAgyProfileDir } = require('../../../src/paths.ts');
    const pluginDir = (name, manifest) => {
      const dir = path.join(getAgyProfileDir(), '.gemini', 'config', 'plugins', name);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'plugin.json'), JSON.stringify(manifest));
    };
    const mode = value => () => (process.env.coagent8_FIXTURE_MODE = value);
    const cases = [
      ['MCP server', () => (process.env.coagent8_FIXTURE_AGY_MCP = JSON.stringify([['context7', 'disabled']])), /MCP servers context7/],
      ['listed plugin', () => (process.env.coagent8_FIXTURE_AGY_PLUGINS = JSON.stringify(['team-kit'])), /plugins team-kit\b/],
      ['listed swarm', () => (process.env.coagent8_FIXTURE_AGY_PLUGINS = JSON.stringify(['swarm'])), /plugins swarm\b/],
      ['discovered plugin', () => pluginDir('kit', { name: 'kit' }), /plugins kit\b/],
      ['disabled discovered plugin', () => pluginDir('dormant', { name: 'dormant', disabled: true }), /plugins dormant\b/],
      ['swarm directory', () => pluginDir('swarm', { name: 'swarm' }), /plugins swarm\b/],
      ['failed MCP check', mode('fail-mcp'), /could not verify .*agy mcp list ended/],
      ['unrecognized MCP list', mode('garbled-mcp'), /could not verify .*agy mcp list printed output CoAgent8 does not recognize/],
      ['failed plugin check', mode('fail-plugins'), /could not verify .*agy plugin list --json ended/],
      // A check that outlasts the turn's own deadline times the turn out; it does not start either.
      ['timed-out plugin check', mode('hang-plugins'), /time ran out while CoAgent8 verified its agy profile/],
      [
        'unparseable plugin list',
        mode('garbled-plugins'),
        /could not verify .*agy plugin list --json printed output CoAgent8 does not recognize/,
      ],
    ];
    for (const [label, arrange, message] of cases) {
      await withFreshProfile(async ({ launches }) => {
        arrange();
        const timeoutMs = label === 'timed-out plugin check' ? 1500 : undefined;
        const refused = await execute('refused', { model: MODEL, cwd: tempDir, ...(timeoutMs ? { timeoutMs } : {}) });
        assert.equal(refused.status, timeoutMs ? 'timed_out' : 'failed', label);
        assert.equal(refused.error.code, timeoutMs ? 'TIMEOUT' : 'POLICY_DENIED', label);
        assert.match(refused.error.message, message, label);
        assert.equal(launches().filter(isTurn).length, 0, `${label}: no turn started`);

        // A refusal is not kept: once the profile is empty again, the next turn runs.
        delete process.env.coagent8_FIXTURE_AGY_MCP;
        delete process.env.coagent8_FIXTURE_AGY_PLUGINS;
        delete process.env.coagent8_FIXTURE_MODE;
        fs.rmSync(path.join(getAgyProfileDir(), '.gemini', 'config', 'plugins'), { recursive: true, force: true });
        const accepted = await execute('accepted', { model: MODEL, cwd: tempDir });
        assert.equal(accepted.status, 'completed', `${label}: ${JSON.stringify(accepted.error)}`);
      });
    }
  },
);

test(
  "agy profile (#224): agy's own swarm entry in the profile's config.json is not a plugin",
  { skip: process.platform !== 'win32' && 'the profile is used on Windows only' },
  async () => {
    const { getAgyProfileDir } = require('../../../src/paths.ts');
    await withFreshProfile(async () => {
      const config = path.join(getAgyProfileDir(), '.gemini', 'config');
      fs.mkdirSync(config, { recursive: true });
      fs.writeFileSync(path.join(config, 'config.json'), JSON.stringify({ plugins: { swarm: { enabled: true } } }));
      const accepted = await execute('accepted', { model: MODEL, cwd: tempDir });
      assert.equal(accepted.status, 'completed', JSON.stringify(accepted.error));
    });
  },
);

test(
  'agy profile (#224): the recovery turn after an empty denial is verified again and not started when the first turn added a server',
  { skip: process.platform !== 'win32' && 'the profile is used on Windows only' },
  async () => {
    await withFreshProfile(async ({ dataDir, launches }) => {
      process.env.coagent8_FIXTURE_MODE = 'sandbox-denied-recover';
      process.env.coagent8_FIXTURE_MCP_STATE = path.join(dataDir, 'mcp-state.json');
      try {
        const result = await execute('denied', { model: MODEL, cwd: tempDir });
        assert.equal(result.status, 'failed', JSON.stringify(result));
        assert.equal(result.error.code, 'POLICY_DENIED');
        assert.match(result.error.message, /^The automatic recovery turn did not start\. .*MCP servers added-in-turn/);
        const args = launches();
        assert.equal(args.filter(isTurn).length, 1, 'only the first turn ran');
        assert.equal(args.filter(isCheck).length, 4, 'checked before the first turn and before the recovery');
        // The first turn's conversation, its usage and model stay, so it can be continued.
        assert.equal(result.nativeSessionId, '11111111-aaaa-bbbb-cccc-123456789012');
        assert.equal(result.threadId, result.nativeSessionId);
        assert.equal(result.continuationAvailable, true);
        assert.equal(result.usage.totalTokens, 10);
        assert.equal(result.model, MODEL);

        // Once the profile is clean again, a later turn resumes that conversation.
        fs.rmSync(process.env.coagent8_FIXTURE_MCP_STATE, { force: true });
        delete process.env.coagent8_FIXTURE_MCP_STATE;
        delete process.env.coagent8_FIXTURE_MODE;
        const resumed = await execute('continue', { model: MODEL, cwd: tempDir, nativeSessionId: result.nativeSessionId });
        assert.equal(resumed.status, 'completed', JSON.stringify(resumed.error));
        const turn = launches().filter(isTurn).at(-1);
        assert.equal(turn[turn.indexOf('--conversation') + 1], result.nativeSessionId);
      } finally {
        delete process.env.coagent8_FIXTURE_MCP_STATE;
      }
    });
  },
);

test(
  'agy profile (#224): when the recovery check uses up the turn time, no recovery starts and the turn times out with its session',
  { skip: process.platform !== 'win32' && 'the profile is used on Windows only' },
  async () => {
    const { DEFAULT_TIMEOUT_MS } = require('../../../src/execution/process.ts');
    await withFreshProfile(async ({ launches }) => {
      process.env.coagent8_FIXTURE_MODE = 'sandbox-denied-recover';
      // The clock jumps past the deadline once the second profile check (before the recovery) ran.
      const clock = () => (launches().filter(isCheck).length >= 4 ? 1000 + DEFAULT_TIMEOUT_MS : 1000);
      const result = await execute('denied', { model: MODEL, cwd: tempDir, clock });
      assert.equal(result.status, 'timed_out', JSON.stringify(result));
      assert.equal(result.error.code, 'TIMEOUT');
      assert.match(result.error.message, /time ran out while CoAgent8 verified its agy profile, so no automatic recovery turn started/);
      assert.equal(launches().filter(isTurn).length, 1, 'no recovery turn launched');
      assert.equal(launches().filter(isCheck).length, 4);
      assert.equal(result.nativeSessionId, '11111111-aaaa-bbbb-cccc-123456789012');
      assert.equal(result.continuationAvailable, true);
    });
  },
);

test(
  'agy profile (#346): a turn finds AppData\\Local in a new and in an existing profile',
  { skip: process.platform !== 'win32' && 'the profile is used on Windows only' },
  async () => {
    await withFreshProfile(async ({ dataDir }) => {
      const log = process.env.coagent8_FIXTURE_LAUNCH_LOG;
      for (const state of ['new', 'existing']) {
        fs.rmSync(path.join(dataDir, 'agy-profile', 'AppData'), { recursive: true, force: true });
        fs.rmSync(log, { force: true });
        const result = await execute(state, { model: MODEL, cwd: tempDir });
        assert.equal(result.status, 'completed', JSON.stringify(result));
        // The fixture records whether the directory exists when agy starts.
        const turns = fs
          .readFileSync(log, 'utf8')
          .trim()
          .split('\n')
          .map(line => JSON.parse(line))
          .filter(launch => isTurn(launch.args));
        assert.deepEqual(
          turns.map(launch => launch.localAppData),
          [true],
          state,
        );
      }
    });
  },
);

test(
  'agy profile (#224): a profile directory that cannot be created refuses the turn and names it',
  { skip: process.platform !== 'win32' && 'the profile is used on Windows only' },
  async () => {
    await withFreshProfile(async ({ dataDir, launches }) => {
      // The data directory is a file, so `<data directory>/agy-profile` cannot be created.
      const blocked = path.join(dataDir, 'not-a-directory');
      fs.writeFileSync(blocked, '');
      process.env.coagent8_DIR = blocked;
      const refused = await execute('refused', { model: MODEL, cwd: tempDir });
      assert.equal(refused.status, 'failed');
      assert.equal(refused.error.code, 'POLICY_DENIED');
      assert.ok(refused.error.message.includes(path.join(blocked, 'agy-profile')), refused.error.message);
      assert.match(refused.error.message, /the profile directory could not be created/);
      assert.equal(launches().length, 0, 'no agy process started');
    });
  },
);

test(
  'agy profile (#224): a session started before the profile is refused for continuation, a new one resumes',
  { skip: process.platform !== 'win32' && 'the profile is used on Windows only' },
  async () => {
    await withFreshProfile(async ({ launches }) => {
      // The fixture's new conversation id, as a session of the user's own profile would carry it.
      const legacy = '11111111-aaaa-bbbb-cccc-123456789012';
      const refused = await execute('continue', { model: MODEL, cwd: tempDir, nativeSessionId: legacy });
      assert.equal(refused.status, 'failed');
      assert.equal(refused.error.code, 'SESSION_INVALID');
      assert.match(refused.error.message, /started in your own agy profile.*Start a new session/);
      assert.equal(refused.continuationAvailable, false);
      assert.equal(launches().length, 0, 'nothing launched, not even the profile check');

      const fresh = await execute('new', { model: MODEL, cwd: tempDir });
      assert.equal(fresh.status, 'completed', JSON.stringify(fresh.error));
      assert.equal(fresh.nativeSessionId, legacy);
      const resumed = await execute('continue', { model: MODEL, cwd: tempDir, nativeSessionId: fresh.nativeSessionId });
      assert.equal(resumed.status, 'completed', JSON.stringify(resumed.error));
      const turn = launches().filter(isTurn).at(-1);
      assert.equal(turn[turn.indexOf('--conversation') + 1], legacy);
    });
  },
);

test('EXEC-001-T08e: bound agy reads support backward compatibility when context is omitted', async () => {
  const normalProbe = await probeAgy();
  assert.equal(normalProbe.installed, true);
  const normalQuota = await inspectAgyQuota(normalProbe);
  assert.ok(normalQuota?.measured);
  const normalCatalog = await listAgyModels(normalProbe);
  assert.ok(normalCatalog?.models.length > 0);
  assert.equal(normalCatalog?.source, 'agy models');
  const normalTools = await inheritedAgyTools();
  assert.ok(Array.isArray(normalTools?.mcpServers));
});

test('EXEC-001-T08e: bound agy reads reject pre-aborted signal before launch with 0 spawned processes', async () => {
  const normalProbe = await probeAgy();
  const preController = new AbortController();
  preController.abort();
  await assert.rejects(probeAgy({ abortSignal: preController.signal }), err => err instanceof ToolError && err.code === 'ABORTED');
  await assert.rejects(
    inspectAgyQuota(normalProbe, { abortSignal: preController.signal }),
    err => err instanceof ToolError && err.code === 'ABORTED',
  );
  await assert.rejects(
    listAgyModels(normalProbe, { abortSignal: preController.signal }),
    err => err instanceof ToolError && err.code === 'ABORTED',
  );
  await assert.rejects(inheritedAgyTools({ abortSignal: preController.signal }), err => err instanceof ToolError && err.code === 'ABORTED');
  await assert.rejects(agyAdapter.probe({ abortSignal: preController.signal }), err => err instanceof ToolError && err.code === 'ABORTED');
  assert.equal(activeProcesses.size, 0, 'no process launched for pre-aborted reads');
});

test('EXEC-001-T08e: bound agy reads reject pre-expired budget before launch with 0 spawned processes', async () => {
  const normalProbe = await probeAgy();
  const expiredBudget = { isExecutionExpired: () => true, isTimedOut: () => true, executionSignal: new AbortController().signal };
  await assert.rejects(probeAgy({ budget: expiredBudget }), err => err instanceof ToolError && err.code === 'TIMEOUT');
  await assert.rejects(inspectAgyQuota(normalProbe, { budget: expiredBudget }), err => err instanceof ToolError && err.code === 'TIMEOUT');
  await assert.rejects(listAgyModels(normalProbe, { budget: expiredBudget }), err => err instanceof ToolError && err.code === 'TIMEOUT');
  await assert.rejects(inheritedAgyTools({ budget: expiredBudget }), err => err instanceof ToolError && err.code === 'TIMEOUT');
  assert.equal(activeProcesses.size, 0, 'no process launched for expired budgets');
});

test('EXEC-001-T08e: stalled agy reads abort via abortSignal, releasing processes and rejecting with ABORTED', async () => {
  const normalProbe = await probeAgy();

  // 1. Probe
  process.env.AGY_FIXTURE_MODE = 'hang-probe';
  try {
    const probeCtrl = new AbortController();
    const probePromise = probeAgy({ abortSignal: probeCtrl.signal });
    await waitForActiveProcess();
    assert.ok(activeProcesses.size >= 1, 'probe process is running');
    probeCtrl.abort();
    await assert.rejects(probePromise, err => err instanceof ToolError && err.code === 'ABORTED');
    assert.equal(activeProcesses.size, 0, 'probe process cleaned up after abort');
  } finally {
    delete process.env.AGY_FIXTURE_MODE;
  }

  // 2. Quota
  process.env.AGY_FIXTURE_MODE = 'hang-usage';
  try {
    const quotaCtrl = new AbortController();
    const quotaPromise = inspectAgyQuota(normalProbe, { abortSignal: quotaCtrl.signal });
    await waitForActiveProcess();
    assert.ok(activeProcesses.size >= 1, 'quota process is running');
    quotaCtrl.abort();
    await assert.rejects(quotaPromise, err => err instanceof ToolError && err.code === 'ABORTED');
    assert.equal(activeProcesses.size, 0, 'quota process cleaned up after abort');
  } finally {
    delete process.env.AGY_FIXTURE_MODE;
  }

  // 3. Catalog
  process.env.AGY_FIXTURE_MODE = 'hang-models';
  try {
    const catalogCtrl = new AbortController();
    const catalogPromise = listAgyModels(normalProbe, { abortSignal: catalogCtrl.signal });
    await waitForActiveProcess();
    assert.ok(activeProcesses.size >= 1, 'catalog process is running');
    catalogCtrl.abort();
    await assert.rejects(catalogPromise, err => err instanceof ToolError && err.code === 'ABORTED');
    assert.equal(activeProcesses.size, 0, 'catalog process cleaned up after abort');
  } finally {
    delete process.env.AGY_FIXTURE_MODE;
  }

  // 4. Inherited Tools
  process.env.AGY_FIXTURE_MODE = 'hang-mcp';
  try {
    const toolsCtrl = new AbortController();
    const toolsPromise = inheritedAgyTools({ abortSignal: toolsCtrl.signal });
    await waitForActiveProcess();
    assert.ok(activeProcesses.size >= 1, 'tools process is running');
    toolsCtrl.abort();
    await assert.rejects(toolsPromise, err => err instanceof ToolError && err.code === 'ABORTED');
    assert.equal(activeProcesses.size, 0, 'tools process cleaned up after abort');
  } finally {
    delete process.env.AGY_FIXTURE_MODE;
  }
});

test('EXEC-001-T08e: stalled agy probe falls back to budget.executionSignal cancellation', async () => {
  process.env.AGY_FIXTURE_MODE = 'hang-probe';
  try {
    const budgetCtrl = new AbortController();
    const liveBudget = { isExecutionExpired: () => false, isTimedOut: () => false, executionSignal: budgetCtrl.signal };
    const budgetProbePromise = probeAgy({ budget: liveBudget });
    await waitForActiveProcess();
    assert.ok(activeProcesses.size >= 1, 'probe process is running under budget');
    budgetCtrl.abort();
    await assert.rejects(budgetProbePromise, err => err instanceof ToolError && err.code === 'ABORTED');
    assert.equal(activeProcesses.size, 0, 'probe process cleaned up after budget abort');
  } finally {
    delete process.env.AGY_FIXTURE_MODE;
  }
});

test('EXEC-001-T08e: stalled agy reads ended by timeoutMs clean up process without misclassifying authStatus', async () => {
  const normalProbe = await probeAgy();

  // Probe
  process.env.AGY_FIXTURE_MODE = 'hang-probe';
  try {
    const timedOutProbe = await probeAgy({ timeoutMs: 150 });
    assert.equal(timedOutProbe.installed, false);
    assert.equal(timedOutProbe.probeError, 'timeout');
    assert.equal(timedOutProbe.probeTimeoutMs, 150);
    assert.equal(timedOutProbe.authStatus, 'unknown', 'timeout does not misclassify auth as unauthenticated');
    assert.equal(activeProcesses.size, 0, 'timed-out probe process cleaned up');
  } finally {
    delete process.env.AGY_FIXTURE_MODE;
  }

  // Quota
  process.env.AGY_FIXTURE_MODE = 'hang-usage';
  try {
    const timedOutQuota = await inspectAgyQuota(normalProbe, { timeoutMs: 150 });
    assert.equal(timedOutQuota, undefined);
    assert.equal(activeProcesses.size, 0, 'timed-out quota process cleaned up');
  } finally {
    delete process.env.AGY_FIXTURE_MODE;
  }

  // Catalog
  process.env.AGY_FIXTURE_MODE = 'hang-models';
  try {
    const timedOutCatalog = await listAgyModels(normalProbe, { timeoutMs: 150 });
    assert.equal(timedOutCatalog, undefined);
    assert.equal(activeProcesses.size, 0, 'timed-out catalog process cleaned up');
  } finally {
    delete process.env.AGY_FIXTURE_MODE;
  }

  // Inherited Tools
  process.env.AGY_FIXTURE_MODE = 'hang-mcp';
  try {
    const timedOutTools = await inheritedAgyTools({ timeoutMs: 150 });
    assert.equal(timedOutTools, undefined);
    assert.equal(activeProcesses.size, 0, 'timed-out tools process cleaned up');
  } finally {
    delete process.env.AGY_FIXTURE_MODE;
  }
});

test('EXEC-001-T08e: stalled agy reads ended by budget expiration during run reject with TIMEOUT', async () => {
  const normalProbe = await probeAgy();

  // Probe
  process.env.AGY_FIXTURE_MODE = 'hang-probe';
  try {
    let expired = false;
    const expCtrl = new AbortController();
    const expBudget = {
      isExecutionExpired: () => expired,
      isTimedOut: () => expired,
      executionSignal: expCtrl.signal,
    };
    const expPromise = probeAgy({ budget: expBudget, timeoutMs: 150 });
    await waitForActiveProcess();
    expired = true;
    expCtrl.abort();
    await assert.rejects(expPromise, err => err instanceof ToolError && err.code === 'TIMEOUT');
    assert.equal(activeProcesses.size, 0, 'expired budget process cleaned up');
  } finally {
    delete process.env.AGY_FIXTURE_MODE;
  }

  // Quota
  process.env.AGY_FIXTURE_MODE = 'hang-usage';
  try {
    let expired = false;
    const expCtrl = new AbortController();
    const expBudget = {
      isExecutionExpired: () => expired,
      isTimedOut: () => expired,
      executionSignal: expCtrl.signal,
    };
    const expPromise = inspectAgyQuota(normalProbe, { budget: expBudget, timeoutMs: 150 });
    await waitForActiveProcess();
    expired = true;
    expCtrl.abort();
    await assert.rejects(expPromise, err => err instanceof ToolError && err.code === 'TIMEOUT');
    assert.equal(activeProcesses.size, 0, 'expired quota budget process cleaned up');
  } finally {
    delete process.env.AGY_FIXTURE_MODE;
  }

  // Catalog
  process.env.AGY_FIXTURE_MODE = 'hang-models';
  try {
    let expired = false;
    const expCtrl = new AbortController();
    const expBudget = {
      isExecutionExpired: () => expired,
      isTimedOut: () => expired,
      executionSignal: expCtrl.signal,
    };
    const expPromise = listAgyModels(normalProbe, { budget: expBudget, timeoutMs: 150 });
    await waitForActiveProcess();
    expired = true;
    expCtrl.abort();
    await assert.rejects(expPromise, err => err instanceof ToolError && err.code === 'TIMEOUT');
    assert.equal(activeProcesses.size, 0, 'expired catalog budget process cleaned up');
  } finally {
    delete process.env.AGY_FIXTURE_MODE;
  }

  // Inherited Tools
  process.env.AGY_FIXTURE_MODE = 'hang-mcp';
  try {
    let expired = false;
    const expCtrl = new AbortController();
    const expBudget = {
      isExecutionExpired: () => expired,
      isTimedOut: () => expired,
      executionSignal: expCtrl.signal,
    };
    const expPromise = inheritedAgyTools({ budget: expBudget, timeoutMs: 150 });
    await waitForActiveProcess();
    expired = true;
    expCtrl.abort();
    await assert.rejects(expPromise, err => err instanceof ToolError && err.code === 'TIMEOUT');
    assert.equal(activeProcesses.size, 0, 'expired tools budget process cleaned up');
  } finally {
    delete process.env.AGY_FIXTURE_MODE;
  }
});

test('Issue #20: agy automatically resumes once when a command is denied with an empty answer and preserves history across reused step_index', async () => {
  const { executeTask } = require('../../../src/execution/controller.ts');
  const { sessionHistory } = require('../../../src/sessions/history/index.ts');
  const { saveConfig } = require('../../../src/config.ts');

  process.env.coagent8_FIXTURE_MODE = 'sandbox-denied-recover';
  try {
    const warnings = [];
    const direct = await execute('Analyze architecture', {
      model: MODEL,
      cwd: tempDir,
      onEvent: e => {
        if (e.type === 'warning') warnings.push(e.message);
      },
    });
    assert.equal(direct.status, 'completed');
    assert.equal(direct.isError, false);
    assert.equal(direct.output, 'Recovered answer from read_file without shell commands.');
    assert.equal(direct.nativeSessionId, '11111111-aaaa-bbbb-cccc-123456789012');
    assert.equal(direct.continuationAvailable, true);
    assert.deepEqual(direct.usage, { source: 'provider', inputTokens: 25, outputTokens: 25, totalTokens: 50 });
    assert.equal(
      warnings.filter(w => /^agy denied /.test(w)).length,
      1,
      'denial warning emitted exactly once across initial and recovery turns',
    );

    await saveConfig({ defaultBackend: 'agy', routing: { strategy: 'fixed', allowedBackends: ['agy'] } });
    const response = await executeTask('Analyze architecture', 'Analyze architecture', { backend: 'agy' }, tempDir);
    const parsed = readResult(response);
    assert.equal(parsed.status, 'completed', JSON.stringify(response));
    assert.equal(parsed.answer, 'Recovered answer from read_file without shell commands.');

    const page = await sessionHistory(parsed.sessionHandle, tempDir);
    const toolStartedIds = page.events.filter(e => e.type === 'tool_started').map(e => e.toolId);
    const toolFinishedIds = page.events.filter(e => e.type === 'tool_finished').map(e => e.toolId);
    assert.deepEqual(toolStartedIds, ['tool-1', 'retry-tool-1'], 'initial and retry tool IDs must not collide when agy reuses step_index');
    assert.deepEqual(toolFinishedIds, ['tool-1', 'retry-tool-1']);

    const assistantMessages = page.events.filter(e => e.type === 'assistant_message');
    assert.deepEqual(
      assistantMessages.map(m => ({ messageId: m.messageId, text: m.text })),
      [
        { messageId: 'msg-2', text: '   ' },
        { messageId: 'retry-msg-2', text: 'Recovered answer from read_file without shell commands.' },
      ],
      'recovered assistant answer must be recorded in durable history without colliding with initial step_index',
    );
    assert.equal(page.events.at(-1).type, 'turn_finished');
    assert.equal(page.events.at(-1).status, 'completed');

    process.env.coagent8_FIXTURE_MODE = 'sandbox-denied-empty';
    const emptyWarnings = [];
    const stillEmpty = await execute('Analyze architecture', {
      model: MODEL,
      cwd: tempDir,
      onEvent: e => {
        if (e.type === 'warning') emptyWarnings.push(e.message);
      },
    });
    assert.equal(stillEmpty.status, 'failed');
    assert.equal(stillEmpty.error.code, 'POLICY_DENIED');
    assert.match(stillEmpty.error.message, /\(a deny rule, a hook or a missing permission\), including on automatic retry\. Check/);
    assert.equal(emptyWarnings.filter(w => /^agy denied /.test(w)).length, 1, 'denial warning emitted once even when retry also fails');

    // Verify retry ID mapper preserves 256-byte UTF-8 bound and distinctness for multibyte and long ASCII IDs
    const { createRetryIdMapper } = require('../../../src/backends/agy/adapter.ts');
    const { validEventIdentifier } = require('../../../src/contracts/index.ts');
    const mapRetryId = createRetryIdMapper(['retry-msg-1']);
    assert.equal(mapRetryId('msg-2'), 'retry-msg-2');
    assert.equal(mapRetryId('msg-2'), 'retry-msg-2', 'same input ID maps deterministically across repeated events');
    assert.equal(mapRetryId('msg-1'), 'retry-id-1', 'avoids colliding with an initial turn ID already named retry-msg-1');

    const multibyte256Bytes = 'é'.repeat(128);
    assert.equal(Buffer.byteLength(multibyte256Bytes, 'utf8'), 256);
    const mappedMultibyte = mapRetryId(multibyte256Bytes);
    assert.ok(validEventIdentifier(mappedMultibyte), `mapped multibyte ID must be valid: ${mappedMultibyte}`);
    assert.equal(mapRetryId(multibyte256Bytes), mappedMultibyte);

    const longAsciiA = `${'a'.repeat(255)}1`;
    const longAsciiB = `${'a'.repeat(255)}2`;
    const mappedA = mapRetryId(longAsciiA);
    const mappedB = mapRetryId(longAsciiB);
    assert.ok(validEventIdentifier(mappedA));
    assert.ok(validEventIdentifier(mappedB));
    assert.notEqual(mappedA, mappedB, 'distinct 256-char IDs differing at the end must not collapse to the same retry ID');
    assert.equal(mapRetryId(longAsciiA), mappedA);
    assert.equal(mapRetryId(longAsciiB), mappedB);

    // Verify omitted timeoutMs resolves DEFAULT_TIMEOUT_MS once and subtracts elapsed time before recovery
    const { DEFAULT_TIMEOUT_MS } = require('../../../src/execution/process.ts');
    process.env.coagent8_FIXTURE_MODE = 'sandbox-denied-recover';
    let fakeNow = 1000;
    const exhaustedDefaultBudget = await execute('Analyze architecture', {
      model: MODEL,
      cwd: tempDir,
      clock: () => fakeNow,
      onEvent: e => {
        if (e.type === 'tool_finished') fakeNow += DEFAULT_TIMEOUT_MS;
      },
    });
    assert.equal(exhaustedDefaultBudget.status, 'failed', 'exhausted default budget during turn 1 skips retry');
    assert.equal(exhaustedDefaultBudget.error.code, 'POLICY_DENIED');
    assert.doesNotMatch(exhaustedDefaultBudget.error.message, /including on automatic retry/);

    process.env.coagent8_FIXTURE_RETRY_HANG = '1';
    let fakeNowHang = 1000;
    const retryTimedOut = await execute('Analyze architecture', {
      model: MODEL,
      cwd: tempDir,
      clock: () => fakeNowHang,
      onEvent: e => {
        if (e.type === 'tool_finished') fakeNowHang += DEFAULT_TIMEOUT_MS - 120;
      },
    });
    assert.equal(retryTimedOut.status, 'timed_out', 'omitted timeoutMs passes remaining default budget to retry');
    assert.equal(retryTimedOut.error.code, 'TIMEOUT');
    delete process.env.coagent8_FIXTURE_RETRY_HANG;

    // Verify a recovery turn that reports a different conversation UUID fails with SESSION_INVALID and disables continuation even when the retry also fails
    process.env.coagent8_FIXTURE_RETRY_WRONG_SESSION = '1';
    for (const retryMode of ['sandbox-denied-empty', 'sandbox-denied-recover']) {
      process.env.coagent8_FIXTURE_MODE = retryMode;
      const mismatchedRetry = await execute('Analyze architecture', { model: MODEL, cwd: tempDir });
      assert.equal(mismatchedRetry.status, 'failed', retryMode);
      assert.equal(mismatchedRetry.error.code, 'SESSION_INVALID', retryMode);
      assert.equal(mismatchedRetry.nativeSessionId, null, retryMode);
      assert.equal(mismatchedRetry.threadId, null, retryMode);
      assert.equal(mismatchedRetry.continuationAvailable, false, retryMode);
    }
  } finally {
    delete process.env.coagent8_FIXTURE_MODE;
    delete process.env.coagent8_FIXTURE_RETRY_HANG;
    delete process.env.coagent8_FIXTURE_RETRY_WRONG_SESSION;
  }
});

test('FEEDBACK-061i: a resumed agy turn without a conversation id keeps the requested id instead of failing', async () => {
  const requestedId = '11111111-aaaa-bbbb-cccc-123456789012';
  process.env.coagent8_FIXTURE_MODE = 'resume-without-conversation-id';
  try {
    const res = await execute('Continue previous analysis', {
      model: MODEL,
      cwd: tempDir,
      nativeSessionId: requestedId,
    });
    assert.equal(res.status, 'completed', JSON.stringify(res.error));
    assert.equal(res.isError, false);
    assert.equal(res.nativeSessionId, requestedId, 'must keep requested session id when agy omits conversation_id');
    assert.equal(res.threadId, requestedId);
    assert.equal(res.continuationAvailable, true);

    const fresh = await execute('New analysis', { model: MODEL, cwd: tempDir });
    assert.equal(fresh.status, 'failed', 'a new turn without a conversation id has no session to continue');
    assert.equal(fresh.error.code, 'PROTOCOL_ERROR');
    assert.equal(fresh.continuationAvailable, false);
  } finally {
    delete process.env.coagent8_FIXTURE_MODE;
  }
});

test('#254/#263: agy probe retries once with a longer timeout and distinguishes transient errors from missing CLIs', async t => {
  const { probeVersion } = require('../../../src/backends/probe.ts');
  const launchLog = path.join(tempDir, 'probe-retry-launch.jsonl');
  const onceFile = path.join(tempDir, 'probe-once.marker');
  const savedAgyPath = process.env.AGY_PATH;
  t.after(() => {
    delete process.env.AGY_FIXTURE_MODE;
    delete process.env.AGY_FIXTURE_PROBE_DELAY_MS;
    delete process.env.AGY_FIXTURE_PROBE_ONCE_FILE;
    delete process.env.coagent8_FIXTURE_LAUNCH_LOG;
    process.env.AGY_PATH = savedAgyPath;
  });

  // 1. Slow CLI answers after 1000 ms: first attempt (800 ms) times out, longer retry (2500 ms) succeeds.
  fs.rmSync(launchLog, { force: true });
  process.env.coagent8_FIXTURE_LAUNCH_LOG = launchLog;
  process.env.AGY_FIXTURE_PROBE_DELAY_MS = '1000';
  const recoveredFromSlow = await probeVersion('agy', 'Google Gemini (Antigravity agy)', 'Gemini probe', undefined, {
    initialTimeoutMs: 800,
    retryTimeoutMs: 2500,
  });
  assert.equal(recoveredFromSlow.resolved, true);
  assert.equal(recoveredFromSlow.installed, true);
  assert.equal(recoveredFromSlow.probeError, undefined);
  assert.equal(recoveredFromSlow.version, '1.2.16');
  const slowLaunches = fs.readFileSync(launchLog, 'utf8').trim().split('\n');
  assert.equal(slowLaunches.length, 2, 'timed-out first attempt triggers one retry');
  delete process.env.AGY_FIXTURE_PROBE_DELAY_MS;

  // 2. When caller timeoutMs is exhausted by attempt 1, no retry runs (deadline is respected).
  fs.rmSync(launchLog, { force: true });
  process.env.AGY_FIXTURE_MODE = 'hang-probe';
  const deadlineBounded = await probeAgy({ timeoutMs: 1200 });
  assert.equal(deadlineBounded.installed, false);
  assert.equal(deadlineBounded.probeError, 'timeout');
  assert.equal(deadlineBounded.probeTimeoutMs, 1200);
  assert.equal(fs.readFileSync(launchLog, 'utf8').trim().split('\n').length, 1, 'no retry once timeoutMs is exhausted');
  delete process.env.AGY_FIXTURE_MODE;

  // 3. First attempt exits abnormally, second attempt succeeds within caller timeoutMs.
  fs.rmSync(launchLog, { force: true });
  fs.rmSync(onceFile, { force: true });
  process.env.AGY_FIXTURE_MODE = 'fail-probe-once';
  process.env.AGY_FIXTURE_PROBE_ONCE_FILE = onceFile;
  const recoveredFromFail = await probeAgy({ timeoutMs: 4000 });
  assert.equal(recoveredFromFail.installed, true);
  assert.equal(recoveredFromFail.probeError, undefined);
  assert.equal(fs.readFileSync(launchLog, 'utf8').trim().split('\n').length, 2);
  delete process.env.AGY_FIXTURE_PROBE_ONCE_FILE;

  // 4. Persistent abnormal exit reports probeError='failed' after retrying once.
  fs.rmSync(launchLog, { force: true });
  process.env.AGY_FIXTURE_MODE = 'fail-probe';
  const failedProbe = await probeAgy();
  assert.equal(failedProbe.installed, false);
  assert.equal(failedProbe.probeError, 'failed');
  assert.equal(fs.readFileSync(launchLog, 'utf8').trim().split('\n').length, 2);
  delete process.env.AGY_FIXTURE_MODE;
  delete process.env.coagent8_FIXTURE_LAUNCH_LOG;

  // 5. Missing executable reports installed:false without probeError (not transient).
  process.env.AGY_PATH = path.join(tempDir, 'nonexistent-agy.exe');
  const missingProbe = await probeAgy();
  assert.equal(missingProbe.installed, false);
  assert.equal(missingProbe.probeError, undefined);
});

test('#254/#263: probeVersion reports TIMEOUT when execution budget expires and preserves ABORTED for caller cancellation', async t => {
  const { probeVersion } = require('../../../src/backends/probe.ts');
  const { createExecutionBudget } = require('../../../src/execution/runtime/budget.ts');
  const launchLog = path.join(tempDir, 'probe-budget-launch.jsonl');
  t.after(() => {
    delete process.env.AGY_FIXTURE_MODE;
    delete process.env.coagent8_FIXTURE_LAUNCH_LOG;
  });

  // 1. Expired budget before attempt 1 (executionSignal is already aborted) -> TIMEOUT, no launch.
  fs.rmSync(launchLog, { force: true });
  process.env.coagent8_FIXTURE_LAUNCH_LOG = launchLog;
  const expiredBudget = createExecutionBudget({ totalBudgetMs: 50, teardownAllowanceMs: 50 });
  try {
    assert.equal(expiredBudget.executionSignal.aborted, true);
    assert.equal(expiredBudget.isExecutionExpired(), true);
    await assert.rejects(
      probeVersion('agy', 'Google Gemini (Antigravity agy)', 'Gemini probe', { budget: expiredBudget }),
      err => err instanceof ToolError && err.code === 'TIMEOUT',
    );
    await assert.rejects(
      probeVersion('agy', 'Google Gemini (Antigravity agy)', 'Gemini probe', {
        abortSignal: expiredBudget.executionSignal,
        budget: expiredBudget,
      }),
      err => err instanceof ToolError && err.code === 'TIMEOUT',
    );
    assert.equal(fs.existsSync(launchLog), false);
  } finally {
    expiredBudget.dispose();
  }

  // 2. Budget expires after attempt 1 fails and before retry preflight -> TIMEOUT, no retry launch.
  fs.rmSync(launchLog, { force: true });
  process.env.AGY_FIXTURE_MODE = 'fail-probe';
  let fakeNow = 1000;
  const baseRetryBudget = createExecutionBudget({
    totalBudgetMs: 1000,
    teardownAllowanceMs: 200,
    clock: () => fakeNow,
  });
  let expirationChecks = 0;
  const retryExpiredBudget = {
    startedAtMs: baseRetryBudget.startedAtMs,
    totalBudgetMs: baseRetryBudget.totalBudgetMs,
    teardownAllowanceMs: baseRetryBudget.teardownAllowanceMs,
    deadlineMs: baseRetryBudget.deadlineMs,
    executionDeadlineMs: baseRetryBudget.executionDeadlineMs,
    get executionSignal() {
      return baseRetryBudget.executionSignal;
    },
    get teardownSignal() {
      return baseRetryBudget.teardownSignal;
    },
    remainingTotalMs: () => baseRetryBudget.remainingTotalMs(),
    remainingExecutionMs: () => baseRetryBudget.remainingExecutionMs(),
    remainingTeardownMs: () => baseRetryBudget.remainingTeardownMs(),
    isExecutionExpired: () => {
      expirationChecks++;
      const expired = baseRetryBudget.isExecutionExpired();
      // Advance clock right after attempt 1's post-run check so retry preflight sees an expired budget.
      if (expirationChecks === 3) fakeNow += 800;
      return expired;
    },
    isTotalExpired: () => baseRetryBudget.isTotalExpired(),
    isCallerAborted: () => baseRetryBudget.isCallerAborted(),
    isTimedOut: () => baseRetryBudget.isTimedOut(),
    status: () => baseRetryBudget.status(),
    abortReason: () => baseRetryBudget.abortReason(),
    dispose: () => baseRetryBudget.dispose(),
  };
  try {
    await assert.rejects(
      probeVersion('agy', 'Google Gemini (Antigravity agy)', 'Gemini probe', { budget: retryExpiredBudget }),
      err => err instanceof ToolError && err.code === 'TIMEOUT',
    );
    assert.equal(baseRetryBudget.executionSignal.aborted, true);
    assert.equal(fs.readFileSync(launchLog, 'utf8').trim().split('\n').length, 1, 'expired budget skips retry');
  } finally {
    baseRetryBudget.dispose();
  }

  // 3. Caller cancellation via parentSignal (before attempt 1 and before retry) preserves ABORTED,
  // even if the clock advances past executionDeadlineMs afterwards.
  fs.rmSync(launchLog, { force: true });
  const caller1 = new AbortController();
  let callerNow1 = 1000;
  const callerBudget1 = createExecutionBudget({
    totalBudgetMs: 1000,
    teardownAllowanceMs: 200,
    parentSignal: caller1.signal,
    clock: () => callerNow1,
  });
  try {
    caller1.abort(new Error('user-cancel'));
    callerNow1 += 1000;
    await assert.rejects(
      probeVersion('agy', 'Google Gemini (Antigravity agy)', 'Gemini probe', { budget: callerBudget1 }),
      err => err instanceof ToolError && err.code === 'ABORTED',
    );
    assert.equal(fs.existsSync(launchLog), false);
  } finally {
    callerBudget1.dispose();
  }

  fs.rmSync(launchLog, { force: true });
  const caller2 = new AbortController();
  const baseCallerBudget2 = createExecutionBudget({
    totalBudgetMs: 5000,
    teardownAllowanceMs: 200,
    parentSignal: caller2.signal,
  });
  let postRunChecks2 = 0;
  const callerBudget2 = {
    startedAtMs: baseCallerBudget2.startedAtMs,
    totalBudgetMs: baseCallerBudget2.totalBudgetMs,
    teardownAllowanceMs: baseCallerBudget2.teardownAllowanceMs,
    deadlineMs: baseCallerBudget2.deadlineMs,
    executionDeadlineMs: baseCallerBudget2.executionDeadlineMs,
    get executionSignal() {
      return baseCallerBudget2.executionSignal;
    },
    get teardownSignal() {
      return baseCallerBudget2.teardownSignal;
    },
    remainingTotalMs: () => baseCallerBudget2.remainingTotalMs(),
    remainingExecutionMs: () => baseCallerBudget2.remainingExecutionMs(),
    remainingTeardownMs: () => baseCallerBudget2.remainingTeardownMs(),
    isExecutionExpired: () => {
      postRunChecks2++;
      const expired = baseCallerBudget2.isExecutionExpired();
      // Caller cancels right after attempt 1's post-run check, before retry preflight.
      if (postRunChecks2 === 3) caller2.abort(new Error('user-cancel-before-retry'));
      return expired;
    },
    isTotalExpired: () => baseCallerBudget2.isTotalExpired(),
    isCallerAborted: () => baseCallerBudget2.isCallerAborted(),
    isTimedOut: () => baseCallerBudget2.isTimedOut(),
    status: () => baseCallerBudget2.status(),
    abortReason: () => baseCallerBudget2.abortReason(),
    dispose: () => baseCallerBudget2.dispose(),
  };
  try {
    await assert.rejects(
      probeVersion('agy', 'Google Gemini (Antigravity agy)', 'Gemini probe', { budget: callerBudget2 }),
      err => err instanceof ToolError && err.code === 'ABORTED',
    );
    assert.equal(fs.readFileSync(launchLog, 'utf8').trim().split('\n').length, 1, 'caller cancellation skips retry');
  } finally {
    baseCallerBudget2.dispose();
  }
});

test('#331: agy completes a turn whose stream carries a 2 MiB tool_result record', async () => {
  process.env.coagent8_FIXTURE_MODE = 'large-tool-result';
  try {
    const result = await execute('Read the large file', { model: MODEL, cwd: tempDir });
    assert.equal(result.status, 'completed', result.error?.message);
    assert.equal(result.isError, false);
    assert.ok(result.output.includes('const value = 42;'));
    assert.equal(result.truncated, false);
  } finally {
    delete process.env.coagent8_FIXTURE_MODE;
  }
});

test('#334: agy returns collector text and BUFFER_LIMIT naming the limit and record type on a >16 MiB record', async () => {
  process.env.coagent8_FIXTURE_MODE = 'oversized-record';
  try {
    const result = await execute('Read huge file', { model: MODEL, cwd: tempDir });
    assert.equal(result.status, 'failed');
    assert.equal(result.isError, true);
    assert.equal(result.truncated, true);
    assert.equal(result.error?.code, 'BUFFER_LIMIT');
    assert.match(result.error.message, /16 MiB/);
    assert.match(result.error.message, /\btool_result\b/);
    assert.match(result.error.message, /limits\.maxEventLineMiB/);
    assert.ok(result.output.includes('const value = 42;'));
  } finally {
    delete process.env.coagent8_FIXTURE_MODE;
  }
});

test('#341: agy honors maxEventLineBytes on primary and recovery turns (default, lower, higher, null)', async () => {
  try {
    // 2 MiB line fails at 1 MiB with partial text and setting hint.
    process.env.coagent8_FIXTURE_MODE = 'large-tool-result';
    delete process.env.coagent8_FIXTURE_RECORD_BYTES;
    const lowerFail = await execute('Read 2 MiB', { model: MODEL, cwd: tempDir, maxEventLineBytes: 1024 * 1024 });
    assert.equal(lowerFail.status, 'failed');
    assert.equal(lowerFail.isError, true);
    assert.equal(lowerFail.truncated, true);
    assert.equal(lowerFail.error?.code, 'BUFFER_LIMIT');
    assert.match(lowerFail.error.message, /1 MiB/);
    assert.match(lowerFail.error.message, /limits\.maxEventLineMiB/);
    assert.ok(lowerFail.output.includes('const value = 42;'));

    // 17 MiB line fails at default (16 MiB), passes at higher limit (20 MiB) and null.
    process.env.coagent8_FIXTURE_RECORD_BYTES = String(17 * 1024 * 1024);
    const defaultFail = await execute('Read 17 MiB', { model: MODEL, cwd: tempDir });
    assert.equal(defaultFail.error?.code, 'BUFFER_LIMIT');
    assert.match(defaultFail.error.message, /16 MiB/);
    assert.match(defaultFail.error.message, /limits\.maxEventLineMiB/);
    assert.ok(defaultFail.output.includes('const value = 42;'));

    const higherOk = await execute('Read 17 MiB at 20 MiB', { model: MODEL, cwd: tempDir, maxEventLineBytes: 20 * 1024 * 1024 });
    assert.equal(higherOk.status, 'completed', higherOk.error?.message);
    assert.ok(higherOk.output.includes('const value = 42;'));

    const nullOk = await execute('Read 17 MiB with bound off', { model: MODEL, cwd: tempDir, maxEventLineBytes: null });
    assert.equal(nullOk.status, 'completed', nullOk.error?.message);
    assert.ok(nullOk.output.includes('const value = 42;'));

    // Recovery turn after an empty denial uses the same maxEventLineBytes bound.
    process.env.coagent8_FIXTURE_MODE = 'sandbox-denied-recover';
    delete process.env.coagent8_FIXTURE_RECORD_BYTES;
    process.env.coagent8_FIXTURE_RECOVER_RECORD_BYTES = String(2 * 1024 * 1024);
    const recoveryLowerFail = await execute('Recover with 2 MiB record', {
      model: MODEL,
      cwd: tempDir,
      maxEventLineBytes: 1024 * 1024,
    });
    assert.equal(recoveryLowerFail.status, 'failed');
    assert.equal(recoveryLowerFail.isError, true);
    assert.equal(recoveryLowerFail.truncated, true);
    assert.equal(recoveryLowerFail.error?.code, 'BUFFER_LIMIT');
    assert.match(recoveryLowerFail.error.message, /1 MiB/);
    assert.match(recoveryLowerFail.error.message, /limits\.maxEventLineMiB/);
    assert.ok(recoveryLowerFail.output.includes('Recovered answer'));

    process.env.coagent8_FIXTURE_RECOVER_RECORD_BYTES = String(17 * 1024 * 1024);
    const recoveryNullOk = await execute('Recover with 17 MiB record', {
      model: MODEL,
      cwd: tempDir,
      maxEventLineBytes: null,
    });
    assert.equal(recoveryNullOk.status, 'completed', recoveryNullOk.error?.message);
    assert.ok(recoveryNullOk.output.includes('Recovered answer'));
  } finally {
    delete process.env.coagent8_FIXTURE_MODE;
    delete process.env.coagent8_FIXTURE_RECORD_BYTES;
    delete process.env.coagent8_FIXTURE_RECOVER_RECORD_BYTES;
  }
});

test('#327: agy collector reads permission_mode from top-level or nested init and ignores malformed values', () => {
  const sid = '11111111-aaaa-bbbb-cccc-123456789012';
  const flat = createGeminiCollector();
  flat.line(JSON.stringify({ event: 'init', conversation_id: sid, model: MODEL, permission_mode: 'always-proceed' }));
  assert.equal(flat.snapshot().nativeSessionId, sid);
  assert.equal(flat.snapshot().model, MODEL);
  assert.equal(flat.snapshot().permissionMode, 'always-proceed');

  // Real agy 1.6.3 shape: conversation_id at top level; model and permission_mode nested under init.
  // Nested model must not replace the top-level model field.
  const nested = createGeminiCollector();
  nested.line(
    JSON.stringify({
      event: 'init',
      conversation_id: sid,
      init: { model: 'gemini-4-neon', cwd: tempDir, tools: ['read_file'], permission_mode: 'ask-every-time' },
    }),
  );
  assert.equal(nested.snapshot().nativeSessionId, sid);
  assert.equal(nested.snapshot().model, undefined);
  assert.equal(nested.snapshot().permissionMode, 'ask-every-time');

  const omitted = createGeminiCollector();
  omitted.line(JSON.stringify({ event: 'init', conversation_id: sid, init: { model: 'gemini-4-neon', cwd: tempDir, tools: [] } }));
  assert.equal(omitted.snapshot().permissionMode, undefined);

  for (const bad of ['', 'ask every time', 'ask\nmode', 'C:\\path', '-leading', '1digit', 'a'.repeat(41), 123, null, true, {}, []]) {
    for (const payload of [
      { event: 'init', conversation_id: sid, model: MODEL, permission_mode: bad },
      { event: 'init', conversation_id: sid, init: { model: 'gemini-4-neon', cwd: tempDir, tools: [], permission_mode: bad } },
    ]) {
      const c = createGeminiCollector();
      c.line(JSON.stringify(payload));
      assert.equal(c.snapshot().permissionMode, undefined, JSON.stringify(payload));
    }
  }

  // Malformed nested id or model values do not fail a turn when top-level metadata is valid.
  const ignoredNested = createGeminiCollector();
  ignoredNested.line(
    JSON.stringify({
      event: 'init',
      conversation_id: sid,
      init: { conversation_id: 'not-a-uuid', model: 'bad\nmodel', permission_mode: 'always-proceed' },
    }),
  );
  assert.equal(ignoredNested.snapshot().nativeSessionId, sid);
  assert.equal(ignoredNested.snapshot().model, undefined);
  assert.equal(ignoredNested.snapshot().permissionMode, 'always-proceed');
});

test('#327: agy warns once on unexpected permission_mode, also across recovery, and preserves denial reporting', async () => {
  const clearFixtureEnv = () => {
    for (const key of [
      'coagent8_FIXTURE_MODE',
      'coagent8_FIXTURE_PERMISSION_MODE',
      'coagent8_FIXTURE_RETRY_PERMISSION_MODE',
      'coagent8_FIXTURE_OMIT_PERMISSION_MODE',
      'coagent8_FIXTURE_INIT_NESTED',
    ]) {
      delete process.env[key];
    }
  };
  const collectWarnings = async (promptText = 'Check permission mode') => {
    const warnings = [];
    const result = await execute(promptText, {
      model: MODEL,
      cwd: tempDir,
      onEvent: event => {
        if (event.type === 'warning') warnings.push(event.message);
      },
    });
    return { result, warnings };
  };

  try {
    // 1. always-proceed gives no warning (both flat and nested init).
    for (const nested of ['0', '1']) {
      clearFixtureEnv();
      process.env.coagent8_FIXTURE_PERMISSION_MODE = 'always-proceed';
      process.env.coagent8_FIXTURE_INIT_NESTED = nested;
      const { result, warnings } = await collectWarnings();
      assert.equal(result.status, 'completed', JSON.stringify(result.error));
      assert.deepEqual(warnings, [], `always-proceed with nested=${nested}`);
    }

    // 2. Another mode gives exactly one warning naming the mode and does not fail the turn (flat and nested).
    for (const nested of ['0', '1']) {
      clearFixtureEnv();
      process.env.coagent8_FIXTURE_PERMISSION_MODE = 'ask-every-time';
      process.env.coagent8_FIXTURE_INIT_NESTED = nested;
      const { result, warnings } = await collectWarnings();
      assert.equal(result.status, 'completed', JSON.stringify(result.error));
      assert.equal(result.isError, false);
      assert.equal(warnings.length, 1, `ask-every-time with nested=${nested}: ${JSON.stringify(warnings)}`);
      assert.match(warnings[0], /ask-every-time/);
      assert.match(warnings[0], /may refuse actions/);
      assert.match(warnings[0], /incomplete/);
    }

    // 3. Another mode gives exactly one permission-mode warning also when the recovery turn runs,
    // emitted after the denial warning so a warning cap never drops the denial.
    clearFixtureEnv();
    process.env.coagent8_FIXTURE_MODE = 'sandbox-denied-recover';
    process.env.coagent8_FIXTURE_PERMISSION_MODE = 'ask-every-time';
    process.env.coagent8_FIXTURE_INIT_NESTED = '1';
    const recovered = await collectWarnings();
    assert.equal(recovered.result.status, 'completed', JSON.stringify(recovered.result.error));
    assert.equal(recovered.result.output, 'Recovered answer from read_file without shell commands.');
    assert.equal(
      recovered.warnings.filter(w => /permission mode 'ask-every-time'/.test(w)).length,
      1,
      `expected one permission-mode warning across recovery: ${JSON.stringify(recovered.warnings)}`,
    );
    assert.equal(
      recovered.warnings.filter(w => /^agy denied /.test(w)).length,
      1,
      `expected denial warning alongside permission-mode warning: ${JSON.stringify(recovered.warnings)}`,
    );
    assert.ok(
      recovered.warnings.findIndex(w => /^agy denied /.test(w)) <
        recovered.warnings.findIndex(w => /permission mode 'ask-every-time'/.test(w)),
      `denial warning must precede permission-mode warning: ${JSON.stringify(recovered.warnings)}`,
    );

    // 4. First turn always-proceed, recovery turn reports another mode -> still gives one warning.
    clearFixtureEnv();
    process.env.coagent8_FIXTURE_MODE = 'sandbox-denied-recover';
    process.env.coagent8_FIXTURE_PERMISSION_MODE = 'always-proceed';
    process.env.coagent8_FIXTURE_RETRY_PERMISSION_MODE = 'review-driven';
    const retryOnly = await collectWarnings();
    assert.equal(retryOnly.result.status, 'completed', JSON.stringify(retryOnly.result.error));
    assert.equal(retryOnly.warnings.filter(w => /permission mode 'review-driven'/.test(w)).length, 1);

    // 5. Missing mode (older agy) gives no warning.
    clearFixtureEnv();
    process.env.coagent8_FIXTURE_OMIT_PERMISSION_MODE = '1';
    const missing = await collectWarnings();
    assert.equal(missing.result.status, 'completed', JSON.stringify(missing.result.error));
    assert.deepEqual(missing.warnings, []);

    // 6. Malformed mode gives no warning and does not fail the turn.
    for (const malformed of ['', 'bad mode with spaces', 'a'.repeat(41)]) {
      clearFixtureEnv();
      process.env.coagent8_FIXTURE_PERMISSION_MODE = malformed;
      process.env.coagent8_FIXTURE_INIT_NESTED = '1';
      const bad = await collectWarnings();
      assert.equal(bad.result.status, 'completed', JSON.stringify(bad.result.error));
      assert.deepEqual(bad.warnings, [], `malformed=${JSON.stringify(malformed)}`);
    }

    // 7. A result with denied_actions still gives the denial warning (both with always-proceed and another mode).
    clearFixtureEnv();
    process.env.coagent8_FIXTURE_MODE = 'sandbox-denied';
    process.env.coagent8_FIXTURE_PERMISSION_MODE = 'always-proceed';
    const deniedExpected = await collectWarnings();
    assert.equal(deniedExpected.result.status, 'completed');
    assert.equal(deniedExpected.warnings.filter(w => /permission mode/.test(w)).length, 0);
    assert.equal(deniedExpected.warnings.filter(w => /^agy denied /.test(w)).length, 1);

    clearFixtureEnv();
    process.env.coagent8_FIXTURE_MODE = 'sandbox-denied';
    process.env.coagent8_FIXTURE_PERMISSION_MODE = 'ask-every-time';
    const deniedOther = await collectWarnings();
    assert.equal(deniedOther.result.status, 'completed');
    assert.equal(deniedOther.warnings.filter(w => /permission mode 'ask-every-time'/.test(w)).length, 1);
    assert.equal(deniedOther.warnings.filter(w => /^agy denied /.test(w)).length, 1);
    assert.ok(
      deniedOther.warnings.findIndex(w => /^agy denied /.test(w)) <
        deniedOther.warnings.findIndex(w => /permission mode 'ask-every-time'/.test(w)),
      `denial warning must precede permission-mode warning: ${JSON.stringify(deniedOther.warnings)}`,
    );
  } finally {
    clearFixtureEnv();
  }
});

// The `result` usage of the fixture's native turn, with the cached tokens counted as input.
const TURN_USAGE = {
  source: 'provider',
  inputTokens: 50699,
  cachedInputTokens: 31445,
  outputTokens: 521,
  reasoningTokens: 226,
  totalTokens: 51220,
};

test('#397: an agy turn that is cancelled or times out reports the sum of its steps as incomplete', async () => {
  process.env.coagent8_FIXTURE_MODE = 'usage-steps';
  try {
    for (const [reason, status] of [
      [undefined, 'cancelled'],
      [new ToolError('TIMEOUT', 'Time limit reached.'), 'timed_out'],
    ]) {
      const controller = new AbortController();
      const result = await execute('x', {
        model: MODEL,
        cwd: tempDir,
        abortSignal: controller.signal,
        onEvent: e => {
          if (e.type === 'assistant_delta' && e.text === 'waiting') controller.abort(reason);
        },
      });
      assert.equal(result.status, status, JSON.stringify(result.error));
      assert.deepEqual(result.usage, { ...TURN_USAGE, incomplete: true });
    }
  } finally {
    delete process.env.coagent8_FIXTURE_MODE;
  }
});

test('#397: a complete agy turn reports the usage of its result, cached tokens included', async () => {
  process.env.coagent8_FIXTURE_MODE = 'usage-complete';
  try {
    const result = await execute('x', { model: MODEL, cwd: tempDir });
    assert.equal(result.status, 'completed', JSON.stringify(result.error));
    assert.deepEqual(result.usage, TURN_USAGE);
  } finally {
    delete process.env.coagent8_FIXTURE_MODE;
  }
});

test('#397: a failed agy result with zeroed usage does not hide the usage of the steps', async () => {
  process.env.coagent8_FIXTURE_MODE = 'usage-error';
  try {
    const result = await execute('x', { model: MODEL, cwd: tempDir });
    assert.equal(result.status, 'failed', JSON.stringify(result));
    assert.deepEqual(result.usage, { ...TURN_USAGE, incomplete: true });
  } finally {
    delete process.env.coagent8_FIXTURE_MODE;
  }
});

test('#397: a stopped agy recovery turn keeps the usage of the first turn, marked incomplete', async () => {
  process.env.coagent8_FIXTURE_MODE = 'sandbox-denied-recover';
  try {
    process.env.coagent8_FIXTURE_RETRY_HANG = '1';
    const controller = new AbortController();
    const cancelled = await execute('x', {
      model: MODEL,
      cwd: tempDir,
      abortSignal: controller.signal,
      onEvent: e => {
        if (e.type === 'warning' && e.message.includes('recovery_waiting')) controller.abort();
      },
    });
    assert.equal(cancelled.status, 'cancelled', JSON.stringify(cancelled.error));
    assert.deepEqual(cancelled.usage, { source: 'provider', inputTokens: 10, outputTokens: 0, totalTokens: 10, incomplete: true });

    // A recovery that reached its result without usage says nothing about an early end.
    delete process.env.coagent8_FIXTURE_RETRY_HANG;
    process.env.coagent8_FIXTURE_RETRY_NO_USAGE = '1';
    const unreported = await execute('x', { model: MODEL, cwd: tempDir });
    assert.equal(unreported.status, 'completed', JSON.stringify(unreported.error));
    assert.equal(unreported.usage, undefined);
  } finally {
    delete process.env.coagent8_FIXTURE_MODE;
    delete process.env.coagent8_FIXTURE_RETRY_HANG;
    delete process.env.coagent8_FIXTURE_RETRY_NO_USAGE;
  }
});

test('#397: a failed agy recovery turn without usage keeps the usage of the first turn, marked incomplete', async () => {
  process.env.coagent8_FIXTURE_MODE = 'sandbox-denied-recover';
  process.env.coagent8_FIXTURE_RETRY_ERROR = '1';
  try {
    const failed = await execute('x', { model: MODEL, cwd: tempDir });
    assert.equal(failed.status, 'failed', JSON.stringify(failed));
    assert.deepEqual(failed.usage, { source: 'provider', inputTokens: 10, outputTokens: 0, totalTokens: 10, incomplete: true });

    // A turn that ended early with nothing reported has no usage at all.
    process.env.coagent8_FIXTURE_MODE = 'no-terminal';
    const silent = await execute('x', { model: MODEL, cwd: tempDir });
    assert.equal(silent.status, 'failed', JSON.stringify(silent));
    assert.equal(silent.usage, undefined);
  } finally {
    delete process.env.coagent8_FIXTURE_MODE;
    delete process.env.coagent8_FIXTURE_RETRY_ERROR;
  }
});

test('#397: a failed agy result with zeroed usage and no steps states no usage and keeps earlier counts', async () => {
  try {
    process.env.coagent8_FIXTURE_MODE = 'usage-error-silent';
    const first = await execute('x', { model: MODEL, cwd: tempDir });
    assert.equal(first.status, 'failed', JSON.stringify(first));
    assert.equal(first.usage, undefined);

    process.env.coagent8_FIXTURE_MODE = 'sandbox-denied-recover';
    process.env.coagent8_FIXTURE_RETRY_ERROR = 'zero';
    const recovery = await execute('x', { model: MODEL, cwd: tempDir });
    assert.equal(recovery.status, 'failed', JSON.stringify(recovery));
    assert.deepEqual(recovery.usage, { source: 'provider', inputTokens: 10, outputTokens: 0, totalTokens: 10, incomplete: true });
  } finally {
    delete process.env.coagent8_FIXTURE_MODE;
    delete process.env.coagent8_FIXTURE_RETRY_ERROR;
  }
});
