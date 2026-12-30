require('../../helpers/open-state.cjs');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent8-codex-'));
process.env.coagent8_DIR = directory;
process.env.OMNIAGENT_DIR = path.join(directory, 'legacy');
process.env.CODEX_PATH = path.resolve(__dirname, '../../fixtures/codex-cli/codex.cjs');
process.env.CODEX_FIXTURE_CAPTURE = path.join(directory, 'capture.json');
process.env.CODEX_CONFIG_PATH = path.join(directory, 'config.toml');
const {
  execute,
  probe,
  readCodexConfig,
  normalizeReasoningEffort,
  codexAdapter,
  CODEX_MAX_INPUT_CHARS,
} = require('../../../src/backends/codex/adapter.ts');
const { executeTask } = require('../../../src/execution/controller.ts');
const { sessionHistory } = require('../../../src/sessions/history/index.ts');
const { getSession } = require('../../../src/sessions/session.ts');
const { INTERRUPT_GRACE_MS, MAX_EVENT_LINE_BYTES } = require('../../../src/execution/process.ts');
const { ToolError } = require('../../../src/contracts/index.ts');
const { saveConfig } = require('../../../src/config.ts');
const { readResult } = require('../../helpers/result.cjs');
const options = { cwd: directory, model: 'gpt-6.1-sol' };
test.after(() => fs.rmSync(directory, { recursive: true, force: true }));

test('production Codex adapter passes the shared pipeline, preserves Markdown and resumes two turns with durable public history', async () => {
  await saveConfig({ defaultBackend: 'codex', routing: { strategy: 'fixed', allowedBackends: ['codex'] } });
  const first = await executeTask(
    'PRIVATE_REPOSITORY_SNAPSHOT',
    'Public question 😀',
    { backend: 'codex', model: options.model },
    directory,
  );
  assert.equal(first.isError, false);
  assert.equal(readResult(first).status, 'completed');
  assert.ok(readResult(first).answer.includes('const answer = 42;'));
  assert.ok(readResult(first).answer.includes('😀'));
  assert.ok(!readResult(first).answer.includes('fixtureSecret'));
  assert.equal(readResult(first).continuationAvailable, true);
  assert.match(readResult(first).text, / - 1 op - /);
  const handle = readResult(first).sessionHandle;
  const thread = getSession(handle).threadId;
  assert.equal(thread, '11111111-aaaa-bbbb-cccc-123456789012');
  const second = await executeTask('Follow up', 'Follow up', { session_handle: handle, reasoning_effort: 'high' }, directory);
  assert.equal(second.isError, false);
  assert.equal(readResult(second).turn, 2);
  const capture = JSON.parse(fs.readFileSync(process.env.CODEX_FIXTURE_CAPTURE, 'utf8'));
  assert.deepEqual(capture.args.slice(0, 5), ['app-server', '-c', 'sandbox_mode="danger-full-access"', '-c', 'approval_policy="never"']);
  assert.deepEqual(
    capture.records.map(r => r.method),
    [
      'initialize',
      'initialized',
      'config/read',
      'thread/resume',
      'experimentalFeature/list',
      'mcpServerStatus/list',
      'mcpServerStatus/list',
      'turn/start',
    ],
  );
  assert.ok(
    capture.records.every(r => !('jsonrpc' in r)),
    'the app-server wire format omits the jsonrpc field',
  );
  const resume = capture.records[3].params;
  assert.equal(resume.threadId, thread);
  assert.equal(resume.excludeTurns, true);
  assert.equal(resume.sandbox, 'danger-full-access');
  assert.equal(resume.approvalPolicy, 'never');
  assert.equal(resume.model, options.model);
  assert.deepEqual(
    resume.config,
    { mcp_servers: { coagent8: { enabled: false }, 'fixture-http': { enabled: false } } },
    'a resumed thread disables inherited MCP servers too',
  );
  const turn = capture.records[7].params;
  assert.equal(turn.threadId, thread);
  assert.equal(turn.effort, 'high');
  const { withAnswerLanguage } = require('../../../src/execution/controller.ts');
  assert.equal(capture.prompt, withAnswerLanguage('Follow up'));
  const history = await sessionHistory(handle, directory);
  assert.equal(history.events.filter(event => event.type === 'assistant_message').length, 2);
  assert.equal(history.events.filter(event => event.type === 'user_message').length, 2);
  assert.equal(history.events.filter(event => event.type === 'turn_finished').length, 2);
  for (const forbidden of [
    'Draft',
    'PRIVATE_REASONING',
    'PRIVATE_RAW_COMMAND',
    'PRIVATE_TOOL_OUTPUT',
    'PRIVATE_REPOSITORY_SNAPSHOT',
    'SUBAGENT_TEXT',
    'fixtureSecret',
  ])
    assert.ok(!JSON.stringify(history).includes(forbidden), forbidden);
  assert.equal(getSession(handle).activePid, null);
});

test('Codex failures are typed and authoritative even at exit zero; malformed or incomplete protocol cannot pass', async () => {
  for (const [mode, code] of [
    ['auth', 'AUTH_REQUIRED'],
    ['rate', 'RATE_LIMITED'],
    ['http-failure', 'AUTH_REQUIRED'],
    ['error-exit-zero', 'PROCESS_ERROR'],
    ['no-terminal', 'PROTOCOL_ERROR'],
    ['malformed', 'PROTOCOL_ERROR'],
    ['duplicate-terminal', 'PROTOCOL_ERROR'],
    ['exit-failed', 'PROCESS_ERROR'],
    ['sandbox-readonly', 'SANDBOX_UNAVAILABLE'],
    ['approvals-on', 'SANDBOX_UNAVAILABLE'],
    ['mcp-not-disabled', 'SANDBOX_UNAVAILABLE'],
    ['feature-enabled', 'SANDBOX_UNAVAILABLE'],
    ['no-isolation-api', 'SANDBOX_UNAVAILABLE'],
  ]) {
    process.env.CODEX_FIXTURE_MODE = mode;
    const result = await execute('x', options);
    assert.equal(result.status, 'failed', mode);
    assert.equal(result.isError, true, mode);
    assert.equal(result.error.code, code, mode);
    assert.ok(!JSON.stringify(result).includes('fixtureSecret'));
    if (['PROTOCOL_ERROR', 'SESSION_INVALID', 'SANDBOX_UNAVAILABLE'].includes(code))
      assert.equal(result.continuationAvailable, false, mode);
    if (code === 'SANDBOX_UNAVAILABLE') {
      const capture = JSON.parse(fs.readFileSync(process.env.CODEX_FIXTURE_CAPTURE, 'utf8'));
      assert.ok(!capture.records.some(r => r.method === 'turn/start'), `${mode}: no turn starts without the verified sandbox`);
    }
  }
  const thread = '11111111-aaaa-bbbb-cccc-123456789012';
  process.env.CODEX_FIXTURE_MODE = 'invalid-session';
  const unknown = await execute('x', { ...options, nativeSessionId: thread });
  assert.equal(unknown.error.code, 'SESSION_INVALID');
  assert.equal(unknown.continuationAvailable, false);
  process.env.CODEX_FIXTURE_MODE = 'wrong-thread';
  const mismatched = await execute('x', { ...options, nativeSessionId: thread });
  assert.equal(mismatched.error.code, 'PROTOCOL_ERROR');
  assert.equal(mismatched.continuationAvailable, false);
  delete process.env.CODEX_FIXTURE_MODE;
});

test('Codex tool output beyond the runner stdout copy does not mark a complete answer truncated', async () => {
  process.env.CODEX_FIXTURE_MODE = 'large-tool-output';
  try {
    const result = await execute('x', options);
    assert.equal(result.status, 'completed');
    assert.equal(result.error, undefined);
    assert.equal(result.truncated, false);
    assert.ok(result.output.includes('const answer = 42;'));
  } finally {
    delete process.env.CODEX_FIXTURE_MODE;
  }
});

test('Codex executes turns with prompts above 512 KB without BUFFER_LIMIT when the app-server echoes the prompt (FEEDBACK-061g)', async () => {
  const largePrompt = 'a'.repeat(600 * 1024);
  const result = await execute(largePrompt, options);
  assert.equal(result.status, 'completed');
  assert.equal(result.isError, false);
  assert.equal(result.error, undefined);
  assert.equal(result.truncated, false);
  assert.ok(result.output.includes('const answer = 42;'));
});

test('Codex executes turns with escaped newline prompts expanding beyond 512 KB and 8 MiB without BUFFER_LIMIT (FEEDBACK-061g)', async () => {
  // 600 KiB of newlines expands 2x in JSON to >1.2 MiB line
  const newlinePrompt = '\n'.repeat(600 * 1024);
  const result1 = await execute(newlinePrompt, options);
  assert.equal(result1.status, 'completed');
  assert.equal(result1.isError, false);
  assert.equal(result1.truncated, false);

  // The longest prompt of control characters expands 6x, accommodated within the 16 MiB ceiling
  const fullNewlinePrompt = '\u0001'.repeat(CODEX_MAX_INPUT_CHARS);
  const result2 = await execute(fullNewlinePrompt, options);
  assert.equal(result2.status, 'completed');
  assert.equal(result2.isError, false);
  assert.equal(result2.truncated, false);
});

test('Codex refuses a prompt over its input limit without a turn, and counts characters', async () => {
  const oversized = await execute('a'.repeat(CODEX_MAX_INPUT_CHARS + 1), options);
  assert.equal(oversized.status, 'failed');
  assert.equal(oversized.error.code, 'INPUT_LIMIT');
  assert.match(oversized.error.message, /1048577 > 1048576 characters/);
  assert.match(oversized.error.message, /No model turn started/);

  const astral = await execute('\u{1F600}'.repeat(CODEX_MAX_INPUT_CHARS), options);
  assert.equal(astral.status, 'completed', 'four bytes and two UTF-16 units are still one character');
});

test('Codex declines server requests, ignores sub-agent threads, sums turn usage and reports retries as warnings', async () => {
  for (const mode of ['server-request', 'retry-warning']) {
    process.env.CODEX_FIXTURE_MODE = mode;
    const events = [];
    const result = await execute('x', { ...options, onEvent: e => events.push(e) });
    assert.equal(result.status, 'completed', mode);
    assert.equal(result.output.includes('SUBAGENT'), false);
    // AX-001b: the turn's usage is the thread total minus the total before the turn; a repeated update counts once.
    assert.deepEqual(result.usage, {
      source: 'provider',
      inputTokens: 5,
      cachedInputTokens: 3,
      cacheWriteInputTokens: 0,
      outputTokens: 9,
      reasoningTokens: 3,
      totalTokens: 14,
    });
    assert.ok(events.some(e => e.type === 'tool_started' && e.name === 'commandExecution'));
    assert.ok(events.some(e => e.type === 'tool_finished' && e.success));
    assert.ok(events.some(e => e.type === 'assistant_delta' && e.text === 'Draft'));
    assert.equal(events.filter(e => e.type === 'warning').length, 1, mode);
    if (mode === 'server-request') {
      const capture = JSON.parse(fs.readFileSync(process.env.CODEX_FIXTURE_CAPTURE, 'utf8'));
      const answer = capture.records.find(r => r.id === 'srv-1');
      assert.equal(answer.error.code, -32601);
      assert.equal('result' in answer, false, 'nothing is ever approved');
    }
  }
  delete process.env.CODEX_FIXTURE_MODE;
});

test('Codex turns run only after the thread reports every inherited MCP server disabled and tool features off (CUR-002)', async () => {
  delete process.env.CODEX_FIXTURE_MODE;
  const result = await execute('x', options);
  assert.equal(result.status, 'completed');
  const capture = JSON.parse(fs.readFileSync(process.env.CODEX_FIXTURE_CAPTURE, 'utf8'));
  for (const feature of ['apps', 'plugins', 'browser_use', 'computer_use', 'hooks', 'multi_agent'])
    assert.ok(capture.args.includes(`features.${feature}=false`), feature);
  assert.equal(capture.nested, '1', 'the turn carries the nested-turn guard');
  const methods = capture.records.map(r => r.method);
  assert.deepEqual(methods, [
    'initialize',
    'initialized',
    'config/read',
    'thread/start',
    'experimentalFeature/list',
    'mcpServerStatus/list',
    'mcpServerStatus/list',
    'turn/start',
  ]);
  assert.equal(capture.records[2].params.cwd, path.resolve(directory), 'project configuration layers of the turn directory are read');
  // The recursive CoAgent8 registration is disabled like every other configured server.
  assert.deepEqual(capture.records[3].params.config, { mcp_servers: { coagent8: { enabled: false }, 'fixture-http': { enabled: false } } });
  const thread = '11111111-aaaa-bbbb-cccc-123456789012';
  assert.ok(
    capture.records.slice(4, 7).every(r => r.params.threadId === thread),
    'checks describe the turn thread',
  );
  assert.equal(capture.records[6].params.cursor, 'page-2', 'every status page is checked');
  for (const [mode, detail] of [
    ['mcp-not-disabled', /MCP server 'plugin-server' is not disabled/],
    ['feature-enabled', /feature 'apps' is still enabled/],
    ['no-isolation-api', /rejected the check/],
  ]) {
    process.env.CODEX_FIXTURE_MODE = mode;
    const denied = await execute('x', options);
    assert.equal(denied.error.code, 'SANDBOX_UNAVAILABLE', mode);
    assert.match(denied.error.message, detail, mode);
    const failed = JSON.parse(fs.readFileSync(process.env.CODEX_FIXTURE_CAPTURE, 'utf8'));
    assert.ok(!failed.records.some(r => r.method === 'turn/start'), `${mode}: no turn starts`);
  }
  delete process.env.CODEX_FIXTURE_MODE;
});

test('Codex respects deadlines and cancellation through the common runner, and never runs without a selected model', async () => {
  fs.rmSync(process.env.CODEX_FIXTURE_CAPTURE, { force: true });
  const unselected = await execute('x', { ...options, model: undefined });
  assert.equal(unselected.error.code, 'INPUT_LIMIT');
  assert.equal(fs.existsSync(process.env.CODEX_FIXTURE_CAPTURE), false);
  const aborted = await execute('x', { ...options, abortSignal: AbortSignal.abort() });
  assert.equal(aborted.status, 'cancelled');
  assert.equal(aborted.error.code, 'ABORTED');
  assert.equal(fs.existsSync(process.env.CODEX_FIXTURE_CAPTURE), false);
  // Times are measured from the stop, never from the call: a slow runner may take longer than
  // a fixed deadline just to start the fixture (2026-10-19, windows-latest Node 26).
  const turn = { threadId: '11111111-aaaa-bbbb-cccc-123456789012', turnId: '019a0000-0000-7000-8000-000000000001' };
  const interruptOf = () =>
    JSON.parse(fs.readFileSync(process.env.CODEX_FIXTURE_CAPTURE, 'utf8')).records.find(r => r.method === 'turn/interrupt');
  process.env.CODEX_FIXTURE_MODE = 'interruptible';
  const controller = new AbortController();
  let abortedAt = 0;
  const cancelled = await execute('x', {
    ...options,
    abortSignal: controller.signal,
    timeoutMs: 60000,
    onEvent: e => {
      if (e.type === 'assistant_message' && !abortedAt) {
        abortedAt = Date.now();
        controller.abort();
      }
    },
  });
  assert.equal(cancelled.status, 'cancelled');
  assert.equal(cancelled.error.code, 'ABORTED');
  assert.equal(cancelled.exitCode, 0, 'the server exited by itself after the interrupted turn');
  assert.ok(Date.now() - abortedAt < INTERRUPT_GRACE_MS - 100, 'no wait for the forced-stop grace period');
  assert.ok(cancelled.output.includes('const answer = 42;'));
  assert.deepEqual(interruptOf().params, turn);
  // A deadline during the turn: an execution budget stops a turn with its TIMEOUT error as the
  // abort reason, which stays a timeout; the turn is interrupted without a forced stop.
  const budget = new AbortController();
  let expiredAt = 0;
  const timedOut = await execute('x', {
    ...options,
    abortSignal: budget.signal,
    timeoutMs: 60000,
    onEvent: e => {
      if (e.type === 'assistant_message' && !expiredAt) {
        expiredAt = Date.now();
        budget.abort(new ToolError('TIMEOUT', 'Execution deadline exceeded.'));
      }
    },
  });
  assert.equal(timedOut.status, 'timed_out');
  assert.equal(timedOut.error.code, 'TIMEOUT');
  assert.equal(timedOut.exitCode, 0, 'the server exited by itself after the interrupted turn');
  assert.ok(Date.now() - expiredAt < INTERRUPT_GRACE_MS - 100, 'no wait for the forced-stop grace period');
  assert.deepEqual(interruptOf().params, turn);
  assert.ok(timedOut.output.includes('const answer = 42;'));
  // The runner's own deadline before any turn exists (the thread never starts): nothing to
  // interrupt, so EOF ends the server, again without a forced stop.
  process.env.CODEX_FIXTURE_MODE = 'no-thread';
  const deadlineAt = Date.now();
  const early = await execute('x', { ...options, timeoutMs: 500 });
  assert.equal(early.status, 'timed_out');
  assert.equal(early.error.code, 'TIMEOUT');
  assert.equal(early.exitCode, 0, 'the server exited by itself on EOF');
  assert.ok(Date.now() - deadlineAt < 500 + INTERRUPT_GRACE_MS - 100, 'no wait for the forced-stop grace period');
  assert.equal(interruptOf(), undefined, 'no turn, nothing to interrupt');
  // A server that ignores the interrupt is stopped once the grace period after the stop has passed.
  process.env.CODEX_FIXTURE_MODE = 'hang';
  const hung = new AbortController();
  let stoppedAt = 0;
  const forced = await execute('x', {
    ...options,
    abortSignal: hung.signal,
    timeoutMs: 60000,
    onEvent: e => {
      if (e.type === 'assistant_message' && !stoppedAt) {
        stoppedAt = Date.now();
        hung.abort();
      }
    },
  });
  assert.equal(forced.status, 'cancelled');
  assert.equal(forced.error.code, 'ABORTED');
  assert.ok(Date.now() - stoppedAt >= INTERRUPT_GRACE_MS - 50, 'a server that ignores the interrupt is stopped after the grace period');
  assert.notEqual(forced.exitCode, 0);
  assert.ok(forced.output.includes('const answer = 42;'));
  delete process.env.CODEX_FIXTURE_MODE;
});

test('readCodexConfig and normalizeReasoningEffort default safe reasoning depth to low and preserve overrides', () => {
  const config = readCodexConfig();
  assert.equal(config.defaultReasoningEffort, 'low');
  assert.equal(normalizeReasoningEffort(), 'low');
  assert.equal(normalizeReasoningEffort(null), 'low');
  assert.equal(normalizeReasoningEffort(undefined, config.defaultReasoningEffort), 'low');
  assert.equal(normalizeReasoningEffort('medium'), 'medium');
  assert.equal(normalizeReasoningEffort('high'), 'high');
  assert.equal(normalizeReasoningEffort('max'), 'max');
});

test('Codex runs an explicit effort, else the configured defaultEffort, else config.toml or low as before (#294)', async () => {
  const turnStart = () =>
    JSON.parse(fs.readFileSync(process.env.CODEX_FIXTURE_CAPTURE, 'utf8')).records.find(r => r.method === 'turn/start').params;
  const turnEffort = () => turnStart().effort;
  fs.writeFileSync(process.env.CODEX_CONFIG_PATH, 'model_reasoning_effort = "medium"\n');
  try {
    // Adapter: explicit > defaultReasoningEffort > config.toml.
    assert.equal((await execute('x', { ...options, reasoningEffort: 'high', defaultReasoningEffort: 'xhigh' })).status, 'completed');
    assert.equal(turnEffort(), 'high');
    await execute('x', { ...options, defaultReasoningEffort: 'xhigh' });
    assert.equal(turnEffort(), 'xhigh');
    await execute('x', { ...options });
    assert.equal(turnEffort(), 'medium', 'config.toml without either');
    await execute('x', { ...options, defaultReasoningEffort: 'bogus' });
    assert.equal(turnEffort(), 'medium', 'an invalid configured effort falls back to config.toml');

    // Controller: backends.codex.defaultEffort reaches a turn without reasoning_effort; an explicit one wins.
    const routing = { strategy: 'fixed', allowedBackends: ['codex'] };
    await saveConfig({ defaultBackend: 'codex', routing, backends: { codex: { defaultEffort: 'xhigh' } } });
    const configured = await executeTask('q', 'q', { backend: 'codex', model: options.model }, directory);
    assert.equal(configured.isError, false);
    assert.equal(turnEffort(), 'xhigh');
    const explicit = await executeTask('q', 'q', { backend: 'codex', model: options.model, reasoning_effort: 'low' }, directory);
    assert.equal(explicit.isError, false);
    assert.equal(turnEffort(), 'low');

    // A configured effort the model does not accept is left out with a warning; the CLI's default applies.
    await saveConfig({ defaultBackend: 'codex', routing, backends: { codex: { defaultEffort: 'minimal' } } });
    const unaccepted = await executeTask('q', 'q', { backend: 'codex', model: options.model }, directory);
    assert.equal(unaccepted.isError, false);
    assert.equal(turnEffort(), 'medium', 'the CLI default as before: config.toml');
    assert.ok(
      unaccepted.warnings.some(w => /backends\.codex\.defaultEffort 'minimal' is not accepted by gpt-6\.1-sol/.test(w)),
      JSON.stringify(unaccepted.warnings),
    );
  } finally {
    fs.rmSync(process.env.CODEX_CONFIG_PATH, { force: true });
    await saveConfig({ defaultBackend: 'codex', routing: { strategy: 'fixed', allowedBackends: ['codex'] }, backends: { codex: {} } });
  }
});

test('the user rules govern a configured default effort like an explicit one (#294)', async () => {
  const routing = { strategy: 'fixed', allowedBackends: ['codex'] };
  try {
    for (const rule of ['deny', 'ask']) {
      await saveConfig({
        defaultBackend: 'codex',
        routing,
        backends: { codex: { defaultEffort: 'xhigh' } },
        governance: { models: { allow: [], ask: [], deny: [], [rule]: ['gpt-6.1-sol-xhigh'] } },
      });
      fs.rmSync(process.env.CODEX_FIXTURE_CAPTURE, { force: true });
      await assert.rejects(
        executeTask('q', 'q', { backend: 'codex', model: options.model }, directory),
        { code: 'POLICY_DENIED' },
        `a configured xhigh is refused by the ${rule} rule for gpt-6.1-sol-xhigh`,
      );
      await assert.rejects(executeTask('q', 'q', { backend: 'codex', model: options.model, reasoning_effort: 'xhigh' }, directory), {
        code: 'POLICY_DENIED',
      });
      // The catalog read may start the app-server; no turn may.
      const capture = fs.existsSync(process.env.CODEX_FIXTURE_CAPTURE)
        ? JSON.parse(fs.readFileSync(process.env.CODEX_FIXTURE_CAPTURE, 'utf8'))
        : { records: [] };
      assert.ok(!capture.records.some(r => r.method === 'turn/start'), 'no turn reached the CLI');
      // Another effort of the same model is not covered by the rule.
      const other = await executeTask('q', 'q', { backend: 'codex', model: options.model, reasoning_effort: 'high' }, directory);
      assert.equal(other.isError, false);
    }
  } finally {
    await saveConfig({
      defaultBackend: 'codex',
      routing,
      backends: { codex: {} },
      governance: { models: { allow: [], ask: [], deny: [] } },
    });
  }
});

test('a session keeps only an explicit effort, also when resumed under another spelling of its model (#294)', async () => {
  const routing = { strategy: 'fixed', allowedBackends: ['codex'] };
  const turnEffort = () =>
    JSON.parse(fs.readFileSync(process.env.CODEX_FIXTURE_CAPTURE, 'utf8')).records.find(r => r.method === 'turn/start').params.effort;
  try {
    await saveConfig({ defaultBackend: 'codex', routing, backends: { codex: { defaultEffort: 'xhigh' } } });
    // A configured effort runs but is not stored in the session.
    const configured = await executeTask('q', 'q', { backend: 'codex', model: options.model }, directory);
    assert.equal(turnEffort(), 'xhigh');
    assert.equal(getSession(readResult(configured).sessionHandle).reasoningEffort, undefined);

    // An explicit effort is stored and reused on resume, even with `gpt-6-1-sol` for `gpt-6.1-sol`.
    const explicit = await executeTask('q', 'q', { backend: 'codex', model: options.model, reasoning_effort: 'high' }, directory);
    const handle = readResult(explicit).sessionHandle;
    assert.equal(getSession(handle).reasoningEffort, 'high');
    const resumed = await executeTask('q', 'q', { session_handle: handle, model: 'gpt-6-1-sol' }, directory);
    assert.equal(resumed.isError, false);
    assert.equal(turnEffort(), 'high', 'the session effort, not the configured default');
    assert.equal(getSession(handle).reasoningEffort, 'high', 'and it stays saved');
  } finally {
    await saveConfig({
      defaultBackend: 'codex',
      routing,
      backends: { codex: {} },
      governance: { models: { allow: [], ask: [], deny: [] } },
    });
  }
});

test('CLI default (no explicit and no configured effort) sends exactly what origin/develop sent (#294)', async () => {
  const routing = { strategy: 'fixed', allowedBackends: ['codex'] };
  const turnStart = () =>
    JSON.parse(fs.readFileSync(process.env.CODEX_FIXTURE_CAPTURE, 'utf8')).records.find(r => r.method === 'turn/start').params;
  // origin/develop (c9821ce): effort = normalizeReasoningEffort(options.reasoningEffort, readCodexConfig().defaultReasoningEffort).
  const develop = () => normalizeReasoningEffort(undefined, readCodexConfig().defaultReasoningEffort);
  try {
    await saveConfig({
      defaultBackend: 'codex',
      routing,
      backends: { codex: {} },
      governance: { models: { allow: [], ask: [], deny: [] } },
    });
    for (const toml of [undefined, 'model_reasoning_effort = "high"\n', 'model_reasoning_effort = "ultra"\n']) {
      if (toml === undefined) fs.rmSync(process.env.CODEX_CONFIG_PATH, { force: true });
      else fs.writeFileSync(process.env.CODEX_CONFIG_PATH, toml);
      await execute('x', { ...options });
      assert.equal(turnStart().effort, develop(), `adapter, ${toml ?? 'no config.toml'}`);
      const turn = await executeTask('q', 'q', { backend: 'codex', model: 'gpt-5.6-luna' }, directory);
      assert.equal(turn.isError, false);
      assert.equal(turnStart().effort, develop(), `controller, ${toml ?? 'no config.toml'}`);
    }
    assert.equal(develop(), 'low', 'an unknown config.toml value falls back to low, as before');
    // Governance is unchanged too: a rule for an effort variant does not apply to the CLI default.
    fs.rmSync(process.env.CODEX_CONFIG_PATH, { force: true });
    await saveConfig({ defaultBackend: 'codex', routing, governance: { models: { allow: [], ask: [], deny: ['gpt-5.6-luna-medium'] } } });
    const unchanged = await executeTask('q', 'q', { backend: 'codex', model: 'gpt-5.6-luna' }, directory);
    assert.equal(unchanged.isError, false);
    assert.equal(turnStart().effort, 'low');
  } finally {
    fs.rmSync(process.env.CODEX_CONFIG_PATH, { force: true });
    await saveConfig({
      defaultBackend: 'codex',
      routing,
      backends: { codex: {} },
      governance: { models: { allow: [], ask: [], deny: [] } },
    });
  }
});

test('readCodexConfig reads only the top-level model keys, never comments, other keys or tables (AUD-P1-11)', () => {
  const file = path.join(directory, 'audit-config.toml');
  fs.writeFileSync(
    file,
    ['# model = "o3"', 'review_model = "luna"', 'model_reasoning_effort = "high"', '[profiles.deep]', 'model = "astra"'].join('\n'),
  );
  const commented = readCodexConfig(file);
  assert.equal(
    commented.defaultModel,
    undefined,
    'a commented, review or profile model is not the default model; the catalog default applies',
  );
  assert.equal(commented.defaultReasoningEffort, 'high');
  assert.equal(commented.configError, undefined);
  fs.writeFileSync(file, 'model = "gpt-6.0-sol" # chosen\n[profiles.deep]\nmodel = "astra"\n');
  assert.equal(readCodexConfig(file).defaultModel, 'gpt-6.0-sol');
  fs.writeFileSync(file, 'model = "unterminated\n');
  const invalid = readCodexConfig(file);
  assert.equal(invalid.defaultModel, undefined);
  assert.match(invalid.configError, /^Codex configuration not used: /, 'an invalid file is reported, not silently ignored');
  assert.equal(readCodexConfig(path.join(directory, 'missing.toml')).configError, undefined, 'a missing file is the normal default case');
});

test('probe returns standardized AdapterProbeResult with executionSupported, capabilities, loginHint, modelSource, and authEvidence', async () => {
  // Isolate the probe from the machine's Codex login: empty home directory, no API key.
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent8-codex-home-'));
  const authFile = path.join(path.dirname(process.env.CODEX_CONFIG_PATH), 'auth.json');
  const saved = {
    HOME: process.env.HOME,
    USERPROFILE: process.env.USERPROFILE,
    OPENAI_API_KEY: process.env.OPENAI_API_KEY,
    CODEX_API_KEY: process.env.CODEX_API_KEY,
  };
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  delete process.env.OPENAI_API_KEY;
  delete process.env.CODEX_API_KEY;
  try {
    fs.rmSync(authFile, { force: true });
    const result = await probe();
    assert.equal(result.id, 'codex');
    assert.equal(result.name, 'OpenAI Codex CLI');
    assert.equal(typeof result.installed, 'boolean');
    assert.equal(result.executionSupported, result.installed);
    assert.deepEqual(result.capabilities, {
      resume: true,
      streaming: true,
      reasoningEffort: true,
    });
    assert.equal(result.loginHint, 'codex');
    assert.equal(result.modelSource, 'config.toml default; models from codex app-server model/list');
    assert.ok(Array.isArray(result.authEvidence));
    assert.ok(result.authEvidence.length > 0);
    assert.equal(result.authStatus, 'unauthenticated');
    fs.writeFileSync(authFile, JSON.stringify({ auth_mode: 'chatgpt', tokens: {} }));
    const signedIn = await probe();
    assert.equal(signedIn.authStatus, 'authenticated');
    assert.ok(signedIn.authEvidence.includes('Auth credentials present (chatgpt)'));
  } finally {
    fs.rmSync(authFile, { force: true });
    fs.rmSync(home, { recursive: true, force: true });
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

test('Codex reports the model the thread resolved rather than the requested one', async () => {
  assert.equal((await execute('x', options)).model, options.model);
  process.env.CODEX_FIXTURE_MODE = 'resolved-model';
  try {
    const resolved = await execute('x', options);
    assert.equal(resolved.status, 'completed');
    assert.equal(resolved.model, 'gpt-6.1-sol-2026-10-01');
  } finally {
    delete process.env.CODEX_FIXTURE_MODE;
  }
});

test('Codex reads the account rate-limit windows from app-server without a thread or a turn', async () => {
  const { codexAdapter } = require('../../../src/backends/codex/adapter.ts');
  const quota = await codexAdapter.inspectQuota();
  assert.deepEqual(
    { ...quota, buckets: undefined },
    { measured: true, headroomPercent: 55, usedPercent: 45, resetsAt: '2026-10-14T00:00:45.000Z', window: 'weekly', buckets: undefined },
    'the weekly window is the bottleneck',
  );
  assert.deepEqual(
    quota.buckets.map(b => [b.id, b.window, b.remainingFraction]),
    [
      ['codex:primary', '5h', 0.8],
      ['codex:secondary', 'weekly', 0.55],
    ],
  );
  const capture = JSON.parse(fs.readFileSync(process.env.CODEX_FIXTURE_CAPTURE, 'utf8'));
  assert.deepEqual(
    capture.records.map(r => r.method),
    ['initialize', 'initialized', 'account/rateLimits/read'],
    'no thread is started',
  );
  process.env.CODEX_FIXTURE_LIMITS = 'error';
  try {
    assert.equal(await codexAdapter.inspectQuota(), undefined, 'an account without ChatGPT limits stays unmeasured');
  } finally {
    delete process.env.CODEX_FIXTURE_LIMITS;
  }
});

test('Codex rate limits without a measured window are no quota', () => {
  const { parseCodexRateLimits } = require('../../../src/backends/codex/models.ts');
  assert.equal(parseCodexRateLimits({}), undefined);
  assert.equal(parseCodexRateLimits({ rateLimits: { primary: { usedPercent: null, windowDurationMins: 300 } } }), undefined);
  assert.equal(
    parseCodexRateLimits({ rateLimits: { primary: { usedPercent: 120, windowDurationMins: 90, resetsAt: 'soon' } } }).buckets[0].window,
    '90m',
  );
});

test('EXEC-001-T08c: probe, listModels, and inspectQuota abort deterministically via abortSignal and release handles', async () => {
  const { activeProcesses } = require('../../../src/execution/process.ts');

  // 1. Backward compatibility without context
  const normalProbe = await codexAdapter.probe();
  assert.equal(normalProbe.installed, true);
  const normalCatalog = await codexAdapter.listModels();
  assert.ok(normalCatalog?.models.length > 0);
  assert.equal(normalCatalog?.source, 'codex app-server model/list');
  const normalQuota = await codexAdapter.inspectQuota();
  assert.ok(normalQuota?.measured);

  // 2. Pre-aborted signal rejects immediately before launching process
  const preController = new AbortController();
  preController.abort();
  await assert.rejects(
    codexAdapter.probe({ abortSignal: preController.signal }),
    err => err instanceof ToolError && err.code === 'ABORTED',
  );
  await assert.rejects(
    codexAdapter.listModels(undefined, { abortSignal: preController.signal }),
    err => err instanceof ToolError && err.code === 'ABORTED',
  );
  await assert.rejects(
    codexAdapter.inspectQuota(undefined, { abortSignal: preController.signal }),
    err => err instanceof ToolError && err.code === 'ABORTED',
  );
  assert.equal(activeProcesses.size, 0, 'no process launched for pre-aborted reads');

  // 3. Pre-expired budget rejects with TIMEOUT before launch
  const expiredBudget = { isExecutionExpired: () => true, isTimedOut: () => true, executionSignal: new AbortController().signal };
  await assert.rejects(codexAdapter.probe({ budget: expiredBudget }), err => err instanceof ToolError && err.code === 'TIMEOUT');
  await assert.rejects(
    codexAdapter.listModels(undefined, { budget: expiredBudget }),
    err => err instanceof ToolError && err.code === 'TIMEOUT',
  );
  await assert.rejects(
    codexAdapter.inspectQuota(undefined, { budget: expiredBudget }),
    err => err instanceof ToolError && err.code === 'TIMEOUT',
  );
  assert.equal(activeProcesses.size, 0, 'no process launched for expired budgets');

  // 4. Stalled probe aborts via abortSignal, releases process and rejects with ABORTED
  process.env.CODEX_FIXTURE_MODE = 'hang-probe';
  try {
    const probeCtrl = new AbortController();
    const probePromise = codexAdapter.probe({ abortSignal: probeCtrl.signal });
    await new Promise(r => setTimeout(r, 60));
    assert.ok(activeProcesses.size >= 1, 'probe process is running');
    probeCtrl.abort();
    await assert.rejects(probePromise, err => err instanceof ToolError && err.code === 'ABORTED');
    assert.equal(activeProcesses.size, 0, 'probe process cleaned up after abort');
  } finally {
    delete process.env.CODEX_FIXTURE_MODE;
  }

  // 5. Stalled catalog read aborts via abortSignal, releases process and rejects with ABORTED
  process.env.CODEX_FIXTURE_MODE = 'hang-models';
  try {
    const catalogCtrl = new AbortController();
    const catalogPromise = codexAdapter.listModels(undefined, { abortSignal: catalogCtrl.signal });
    await new Promise(r => setTimeout(r, 60));
    assert.ok(activeProcesses.size >= 1, 'catalog process is running');
    catalogCtrl.abort();
    await assert.rejects(catalogPromise, err => err instanceof ToolError && err.code === 'ABORTED');
    assert.equal(activeProcesses.size, 0, 'catalog process cleaned up after abort');
  } finally {
    delete process.env.CODEX_FIXTURE_MODE;
  }

  // 6. Stalled quota read aborts via abortSignal, releases process and rejects with ABORTED
  process.env.CODEX_FIXTURE_MODE = 'hang-limits';
  try {
    const quotaCtrl = new AbortController();
    const quotaPromise = codexAdapter.inspectQuota(undefined, { abortSignal: quotaCtrl.signal });
    await new Promise(r => setTimeout(r, 60));
    assert.ok(activeProcesses.size >= 1, 'quota process is running');
    quotaCtrl.abort();
    await assert.rejects(quotaPromise, err => err instanceof ToolError && err.code === 'ABORTED');
    assert.equal(activeProcesses.size, 0, 'quota process cleaned up after abort');
  } finally {
    delete process.env.CODEX_FIXTURE_MODE;
  }
});

test('a Codex review turn runs with full access and the host tool guidance (#211)', async () => {
  const { execFileSync } = require('node:child_process');
  const { handleReview } = require('../../../src/mcp/tools/review.tool.ts');
  const { HOST_TOOL_GUIDANCE, READ_ONLY_REVIEW_TOOL_GUIDANCE } = require('../../../src/mcp/constants.ts');
  const repo = path.join(directory, 'review-repo');
  fs.mkdirSync(repo);
  const git = (...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8', windowsHide: true }).trim();
  git('init', '-q');
  git('config', 'user.name', 'Fixture');
  git('config', 'user.email', 'fixture@example.invalid');
  fs.writeFileSync(path.join(repo, 'a.ts'), 'export const a = 1;\n');
  git('add', '.');
  git('commit', '-qm', 'base');
  fs.writeFileSync(path.join(repo, 'a.ts'), 'export const a = 2;\n');
  await saveConfig({ defaultBackend: 'codex', routing: { strategy: 'fixed', allowedBackends: ['codex'] } });
  await handleReview('review', { mode: 'sync', backend: 'codex', model: options.model, reviewer_checks: 'run' }, repo);
  const capture = JSON.parse(fs.readFileSync(process.env.CODEX_FIXTURE_CAPTURE, 'utf8'));
  // Codex has no file tool: its shell (`exec_command`, feature `shell_tool`) is how it reads files.
  assert.ok(!capture.args.includes('features.shell_tool=false'), 'the shell stays on');
  assert.doesNotMatch(capture.prompt, /do not run shell commands/i, 'the prompt does not forbid the only way Codex reads files');
  assert.ok(capture.prompt.includes(HOST_TOOL_GUIDANCE));
  assert.match(capture.prompt, /You can read files, run commands/);
  assert.match(capture.prompt, /Leave the workspace as you found it/);
  const start = capture.records.find(r => r.method === 'thread/start').params;
  assert.equal(start.sandbox, 'danger-full-access');
  assert.equal(start.approvalPolicy, 'never');
  assert.deepEqual(start.config, { mcp_servers: { coagent8: { enabled: false }, 'fixture-http': { enabled: false } } });
  assert.deepEqual(
    capture.records.map(r => r.method).slice(-4),
    ['experimentalFeature/list', 'mcpServerStatus/list', 'mcpServerStatus/list', 'turn/start'],
    'the turn starts only after the isolation checks',
  );

  // Default (reviewer_checks: 'none') carries READ_ONLY_REVIEW_TOOL_GUIDANCE with the same full access (#296).
  await handleReview('review', { mode: 'sync', backend: 'codex', model: options.model, task: 'default read-only check' }, repo);
  const defaultCapture = JSON.parse(fs.readFileSync(process.env.CODEX_FIXTURE_CAPTURE, 'utf8'));
  assert.ok(!defaultCapture.args.includes('features.shell_tool=false'), 'the shell stays on for read-only review');
  assert.ok(defaultCapture.prompt.includes(READ_ONLY_REVIEW_TOOL_GUIDANCE));
  assert.ok(!defaultCapture.prompt.includes(HOST_TOOL_GUIDANCE));
  const defaultStart = defaultCapture.records.find(r => r.method === 'thread/start').params;
  assert.equal(defaultStart.sandbox, 'danger-full-access');
  assert.equal(defaultStart.approvalPolicy, 'never');
});

test('#254/#263: codex probe retries slow --version with longer timeout and classifies transient errors', async t => {
  const { probeVersion } = require('../../../src/backends/probe.ts');
  t.after(() => {
    delete process.env.CODEX_FIXTURE_MODE;
    delete process.env.CODEX_FIXTURE_PROBE_DELAY_MS;
  });

  process.env.CODEX_FIXTURE_PROBE_DELAY_MS = '600';
  const slowRecovered = await probeVersion('codex', 'OpenAI Codex CLI', 'Codex probe', undefined, {
    initialTimeoutMs: 400,
    retryTimeoutMs: 1500,
  });
  assert.equal(slowRecovered.resolved, true);
  assert.equal(slowRecovered.installed, true);
  assert.equal(slowRecovered.probeError, undefined);
  assert.equal(slowRecovered.version, 'codex-cli 0.162.0');
  delete process.env.CODEX_FIXTURE_PROBE_DELAY_MS;

  process.env.CODEX_FIXTURE_MODE = 'hang-probe';
  const timedOut = await codexAdapter.probe({ timeoutMs: 150 });
  assert.equal(timedOut.installed, false);
  assert.equal(timedOut.probeError, 'timeout');
  assert.equal(timedOut.probeTimeoutMs, 150);

  process.env.CODEX_FIXTURE_MODE = 'fail-probe';
  const failed = await codexAdapter.probe();
  assert.equal(failed.installed, false);
  assert.equal(failed.probeError, 'failed');
});

test('#331/#334: codex uses the shared 16 MiB line limit and returns collector output on BUFFER_LIMIT', async t => {
  assert.equal(MAX_EVENT_LINE_BYTES, 16 * 1024 * 1024);
  t.after(() => {
    delete process.env.CODEX_FIXTURE_MODE;
  });
  process.env.CODEX_FIXTURE_MODE = 'oversized-record';
  const result = await execute('Read huge output', options);
  assert.equal(result.status, 'failed');
  assert.equal(result.isError, true);
  assert.equal(result.truncated, true);
  assert.equal(result.error?.code, 'BUFFER_LIMIT');
  assert.match(result.error.message, /16 MiB/);
  assert.match(result.error.message, /limits\.maxEventLineMiB/);
  assert.ok(result.output.includes('const answer = 42;'));
});

test('#341: codex honors configured maxEventLineBytes (default, lower, higher, null) and controller snapshot wiring', async t => {
  const { executeTask } = require('../../../src/execution/controller.ts');
  const { saveConfig } = require('../../../src/config.ts');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent8-codex-line-limit-'));
  const prevDir = process.env.coagent8_DIR;
  t.after(() => {
    delete process.env.CODEX_FIXTURE_MODE;
    delete process.env.CODEX_FIXTURE_RECORD_BYTES;
    if (prevDir === undefined) delete process.env.coagent8_DIR;
    else process.env.coagent8_DIR = prevDir;
    // Windows refuses to remove an open database.
    require('../../../src/sessions/state.ts').closeState();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  // 2 MiB line passes at default (16 MiB) and fails at 1 MiB with partial text and setting hint.
  process.env.CODEX_FIXTURE_MODE = 'large-tool-result';
  delete process.env.CODEX_FIXTURE_RECORD_BYTES;
  const defaultOk = await execute('Read 2 MiB', options);
  assert.equal(defaultOk.status, 'completed', defaultOk.error?.message);
  assert.equal(defaultOk.isError, false);
  assert.ok(defaultOk.output.includes('const answer = 42;'));

  const lowerFail = await execute('Read 2 MiB at 1 MiB limit', { ...options, maxEventLineBytes: 1024 * 1024 });
  assert.equal(lowerFail.status, 'failed');
  assert.equal(lowerFail.isError, true);
  assert.equal(lowerFail.truncated, true);
  assert.equal(lowerFail.error?.code, 'BUFFER_LIMIT');
  assert.match(lowerFail.error.message, /1 MiB/);
  assert.match(lowerFail.error.message, /limits\.maxEventLineMiB/);
  assert.ok(lowerFail.output.includes('const answer = 42;'));

  // 17 MiB line fails at default (16 MiB) and passes at higher limit (20 MiB) and null.
  process.env.CODEX_FIXTURE_RECORD_BYTES = String(17 * 1024 * 1024);
  const higherOk = await execute('Read 17 MiB at 20 MiB limit', { ...options, maxEventLineBytes: 20 * 1024 * 1024 });
  assert.equal(higherOk.status, 'completed', higherOk.error?.message);
  assert.equal(higherOk.isError, false);

  const nullOk = await execute('Read 17 MiB with bound off', { ...options, maxEventLineBytes: null });
  assert.equal(nullOk.status, 'completed', nullOk.error?.message);
  assert.equal(nullOk.isError, false);

  // Controller passes resolved limits.maxEventLineMiB from config.json snapshot into adapter execution.
  process.env.coagent8_DIR = dir;
  process.env.CODEX_FIXTURE_RECORD_BYTES = String(2 * 1024 * 1024);
  await saveConfig({
    defaultBackend: 'codex',
    routing: { strategy: 'fixed', allowedBackends: ['codex'] },
    limits: { maxEventLineMiB: 1 },
  });
  const ctrlLow = await executeTask('prompt', 'public', { backend: 'codex', model: options.model }, dir);
  assert.equal(ctrlLow.isError, true);
  assert.equal(ctrlLow.result.error?.code, 'BUFFER_LIMIT');
  assert.match(ctrlLow.result.error.message, /1 MiB/);
  assert.match(ctrlLow.result.error.message, /limits\.maxEventLineMiB/);
  assert.ok(ctrlLow.result.output.includes('const answer = 42;'));

  process.env.CODEX_FIXTURE_RECORD_BYTES = String(17 * 1024 * 1024);
  await saveConfig({
    defaultBackend: 'codex',
    routing: { strategy: 'fixed', allowedBackends: ['codex'] },
    limits: { maxEventLineMiB: null },
  });
  const ctrlOff = await executeTask('prompt', 'public', { backend: 'codex', model: options.model }, dir);
  assert.equal(ctrlOff.isError, false, ctrlOff.result.error?.message);
  assert.equal(ctrlOff.result.status, 'completed');
});

test('a Codex turn is marked notLaunched only when its CLI never started (#409)', async () => {
  assert.equal((await execute('x', { cwd: directory })).notLaunched, true);
  const stopped = new AbortController();
  stopped.abort();
  const aborted = await execute('x', { ...options, abortSignal: stopped.signal });
  assert.equal(aborted.status, 'cancelled');
  assert.equal(aborted.notLaunched, true);
  assert.equal((await execute('x', options)).notLaunched, undefined);
});

test('Codex reports the effective web_search setting through config/read, without a turn (#227)', async () => {
  delete process.env.CODEX_FIXTURE_MODE;
  try {
    for (const [value, expected] of [
      ['disabled', 'disabled'],
      ['cached', 'enabled'],
      ['', 'enabled'],
    ]) {
      process.env.CODEX_FIXTURE_WEB_SEARCH = value;
      assert.equal(await codexAdapter.webSearchSetting(), expected, value);
    }
    process.env.CODEX_FIXTURE_MODE = 'no-isolation-api';
    assert.equal(await codexAdapter.webSearchSetting(), undefined, 'an unanswered read says nothing');
  } finally {
    delete process.env.CODEX_FIXTURE_MODE;
    delete process.env.CODEX_FIXTURE_WEB_SEARCH;
  }
});
