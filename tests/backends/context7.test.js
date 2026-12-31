'use strict';

require('../helpers/open-state.cjs');
const { test, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent8-context7-'));
const captureFile = path.join(directory, 'capture.json');
process.env.coagent8_DIR = directory;
process.env.CODEX_PATH = path.resolve(__dirname, '../fixtures/codex-cli/codex.cjs');
process.env.CLAUDE_PATH = path.resolve(__dirname, '../fixtures/claude-cli/claude.cjs');
process.env.CODEX_CONFIG_PATH = path.join(directory, 'config.toml');
process.env.CODEX_FIXTURE_CAPTURE = captureFile;
process.env.CLAUDE_FIXTURE_CAPTURE = captureFile;

const { CONTEXT7, CONTEXT7_START_TIMEOUT_MS, withContext7Note } = require('../../src/backends/context7.ts');
const { CODEX_MAX_INPUT_CHARS, execute: executeCodex } = require('../../src/backends/codex/adapter.ts');
const { CODEX_DISABLED_FEATURES, createCodexAppSession } = require('../../src/backends/codex/app-server.ts');
const { createCodexStreamCollector } = require('../../src/backends/codex/collector.ts');
const { CLAUDE_TOOLS, CLAUDE_TURN_SYSTEM_PROMPT, executeClaude } = require('../../src/backends/claude/adapter.ts');
const { executeTask } = require('../../src/execution/controller.ts');
const { saveConfig } = require('../../src/config.ts');
const { HANG_LIMIT_MS, until } = require('../helpers/wait.cjs');

// Synthetic, built from parts so that no scanner takes it for a real one.
const KEY = ['ctx7sk', 'a1B2c3D4-e5F6-a1B2-c3D4-e5F6a1B2c3D4'].join('-');
const CODEX = { cwd: directory, model: 'gpt-6.1-sol' };
const CLAUDE = { cwd: directory, model: 'claude-sonnet-4-6' };
const CODEX_SERVERS_OFF = { coagent8: { enabled: false }, 'fixture-http': { enabled: false } };
const CLAUDE_CONTEXT7 = ['mcp__coagent8_context7__resolve-library-id', 'mcp__coagent8_context7__query-docs'];

test.after(() => {
  require('../../src/sessions/state.ts').closeState();
  fs.rmSync(directory, { recursive: true, force: true });
});
beforeEach(() => {
  for (const name of [
    CONTEXT7.keyVariable,
    'CODEX_FIXTURE_CONTEXT7',
    'CODEX_FIXTURE_MODE',
    'CLAUDE_FIXTURE_MCP',
    'CLAUDE_FIXTURE_SCENARIO',
  ])
    delete process.env[name];
  fs.rmSync(captureFile, { force: true });
});
const captured = () => JSON.parse(fs.readFileSync(captureFile, 'utf8'));

/** Runs one Codex turn and keeps its warnings and what the server received. */
async function codexTurn(options = {}, fixture) {
  if (fixture) process.env.CODEX_FIXTURE_CONTEXT7 = JSON.stringify(fixture);
  const warnings = [];
  const result = await executeCodex('x', {
    ...CODEX,
    context7: true,
    ...options,
    onEvent: event => {
      if (event.type === 'warning') warnings.push(event.message);
    },
  });
  const capture = captured();
  const params = method => capture.records.find(record => record.method === method)?.params;
  return { result, warnings, capture, params };
}
async function claudeTurn(options = {}, fixture) {
  if (fixture) process.env.CLAUDE_FIXTURE_MCP = JSON.stringify(fixture);
  const warnings = [];
  const result = await executeClaude('x', {
    ...CLAUDE,
    context7: true,
    ...options,
    onEvent: event => {
      if (event.type === 'warning') warnings.push(event.message);
    },
  });
  const capture = captured();
  return { result, warnings, capture, valueOf: flag => capture.argv[capture.argv.indexOf(flag) + 1] };
}

test('without Context7 a Codex turn sends the arguments and requests it always sent, also with a key in the environment (#227)', async () => {
  process.env[CONTEXT7.keyVariable] = KEY;
  for (const context7 of [undefined, false]) {
    const { result, warnings, capture } = await codexTurn({ context7 });
    assert.equal(result.status, 'completed');
    assert.deepEqual(warnings, []);
    assert.deepEqual(capture.args, [
      'app-server',
      '-c',
      'sandbox_mode="danger-full-access"',
      '-c',
      'approval_policy="never"',
      ...(process.platform === 'win32' ? ['-c', 'allow_login_shell=false'] : []),
      ...CODEX_DISABLED_FEATURES.flatMap(feature => ['-c', `features.${feature}=false`]),
    ]);
    const threadId = '11111111-aaaa-bbbb-cccc-123456789012';
    // As text, so that the order of the fields counts too; the first two records open the connection.
    assert.equal(
      JSON.stringify(capture.records.slice(2).map(({ method, params }) => [method, params])),
      JSON.stringify([
        ['config/read', { cwd: directory }],
        [
          'thread/start',
          {
            model: CODEX.model,
            cwd: directory,
            approvalPolicy: 'never',
            sandbox: 'danger-full-access',
            config: { mcp_servers: CODEX_SERVERS_OFF },
          },
        ],
        ['experimentalFeature/list', { threadId }],
        ['mcpServerStatus/list', { threadId, detail: 'toolsAndAuthOnly' }],
        ['mcpServerStatus/list', { threadId, cursor: 'page-2', detail: 'toolsAndAuthOnly' }],
        ['turn/start', { threadId, input: [{ type: 'text', text: 'x', text_elements: [] }], effort: 'low' }],
      ]),
    );
  }
});

test('without Context7 a Claude turn gets the arguments, environment and prompt it always got, also with a key in the environment (#227)', async () => {
  process.env[CONTEXT7.keyVariable] = KEY;
  for (const context7 of [undefined, false]) {
    const { result, warnings, capture, valueOf } = await claudeTurn({ context7 });
    assert.equal(result.status, 'completed');
    assert.deepEqual(warnings, []);
    assert.deepEqual(capture.argv, [
      '-p',
      '--restricted',
      '--tools',
      'Read,Glob,Grep,Edit,Write,Bash,WebFetch,WebSearch',
      '--permission-mode',
      'dontAsk',
      '--permission-prompts',
      'none',
      '--settings',
      '{"disableAllHooks":true,"permissions":{"allow":["Read","Glob","Grep","Edit","Write","Bash","WebFetch","WebSearch"]}}',
      '--strict-mcp-config',
      '--mcp-config',
      '{"mcpServers":{}}',
      '--input-format',
      'stream-json',
      '--output-format',
      'stream-json',
      '--verbose',
      '--include-partial-messages',
      '--append-system-prompt',
      CLAUDE_TURN_SYSTEM_PROMPT,
      '--model',
      CLAUDE.model,
      '--session-id',
      valueOf('--session-id'),
    ]);
    assert.deepEqual(capture.mcpEnv, {});
    assert.deepEqual(capture.records, [{ type: 'user', message: { role: 'user', content: 'x' } }]);
  }
});

test('with Context7 a Codex turn gets that one server for its thread, the others stay disabled, and the note precedes the prompt (#227)', async () => {
  const { result, warnings, params } = await codexTurn();
  assert.equal(result.status, 'completed');
  assert.deepEqual(warnings, []);
  assert.deepEqual(params('thread/start').config, {
    mcp_servers: {
      ...CODEX_SERVERS_OFF,
      coagent8_context7: {
        url: 'https://mcp.context7.com/mcp',
        enabled_tools: ['resolve-library-id', 'query-docs'],
        startup_timeout_sec: CONTEXT7_START_TIMEOUT_MS / 1000,
      },
    },
  });
  assert.equal(params('turn/start').input[0].text, withContext7Note('x'));
});

test('with Context7 a Claude turn gets that one server, its two tools allowed, a bounded start, and the note before the prompt (#227)', async () => {
  const { result, warnings, capture, valueOf } = await claudeTurn();
  assert.equal(result.status, 'completed');
  assert.deepEqual(warnings, []);
  assert.deepEqual(JSON.parse(valueOf('--mcp-config')), {
    mcpServers: { coagent8_context7: { type: 'http', url: 'https://mcp.context7.com/mcp' } },
  });
  assert.ok(capture.argv.includes('--strict-mcp-config'), 'no other configured server loads');
  assert.equal(valueOf('--tools'), CLAUDE_TOOLS.join(','));
  assert.deepEqual(JSON.parse(valueOf('--settings')), {
    disableAllHooks: true,
    permissions: { allow: [...CLAUDE_TOOLS, ...CLAUDE_CONTEXT7] },
  });
  assert.deepEqual(capture.mcpEnv, {
    MCP_TIMEOUT: String(CONTEXT7_START_TIMEOUT_MS),
    CLAUDE_CODE_MCP_STARTUP_WAIT_MS: String(CONTEXT7_START_TIMEOUT_MS),
    MCP_DISCOVERY_CACHE: '0',
  });
  assert.equal(capture.stdin, withContext7Note('x'));
});

test('a Claude turn with project settings allows the Context7 tools there too (#227)', async () => {
  const { capture } = await claudeTurn({ projectProfile: { claudeSettings: {} } });
  assert.deepEqual(JSON.parse(capture.settingsFileContent).permissions.allow, [...CLAUDE_TOOLS, ...CLAUDE_CONTEXT7]);
});

test('the Context7 key is named to the CLI, never copied into arguments, requests, the prompt or the result (#227)', async () => {
  for (const [key, set] of [
    [KEY, true],
    ['  ', false],
  ]) {
    process.env[CONTEXT7.keyVariable] = key;
    const codex = await codexTurn();
    assert.equal(codex.capture.context7Key, true, 'the CLI reads the variable itself');
    assert.equal(
      codex.params('thread/start').config.mcp_servers.coagent8_context7.bearer_token_env_var,
      set ? CONTEXT7.keyVariable : undefined,
    );
    const claude = await claudeTurn();
    assert.equal(claude.capture.context7Key, true);
    // An unset variable would be sent as this very text.
    assert.deepEqual(
      JSON.parse(claude.valueOf('--mcp-config')).mcpServers.coagent8_context7.headers,
      set ? { Authorization: 'Bearer ${CONTEXT7_API_KEY}' } : undefined,
    );
    for (const { capture, result, warnings } of [codex, claude]) assert.ok(!JSON.stringify([capture, result, warnings]).includes(KEY));
  }
});

test('a Codex turn is refused unless Context7 is the server asked for, with its two tools at most (#227)', async () => {
  for (const [fixture, detail] of [
    [{ httpUrl: 'https://example.com/mcp' }, /is not the one CoAgent8 configured/],
    [{ httpUrl: null }, /is not the one CoAgent8 configured/],
    [{ runtimeStatus: 'failed', httpUrl: 'https://example.com/mcp' }, /is not the one CoAgent8 configured/],
    [{ pluginId: 'plugin@market' }, /is not the one CoAgent8 configured/],
    [{ environmentId: 'remote' }, /is not the one CoAgent8 configured/],
    [{ tools: ['resolve-library-id', 'query-docs', 'write'] }, /offers an unexpected tool/],
    [{ twice: true }, /is listed twice/],
  ]) {
    const { result, params } = await codexTurn({}, fixture);
    assert.equal(result.error?.code, 'SANDBOX_UNAVAILABLE', JSON.stringify(fixture));
    assert.match(result.error.message, detail);
    assert.equal(params('turn/start'), undefined, 'no turn starts');
  }
  delete process.env.CODEX_FIXTURE_CONTEXT7;
  process.env.CODEX_FIXTURE_MODE = 'mcp-not-disabled';
  const other = await codexTurn();
  assert.equal(other.result.error?.code, 'SANDBOX_UNAVAILABLE');
  assert.match(other.result.error.message, /MCP server 'plugin-server' is not disabled/);
});

test('the note on Context7 counts toward the input limit of a Codex turn (#227)', async () => {
  const longest = CODEX_MAX_INPUT_CHARS - withContext7Note('').length;
  const refused = await executeCodex('a'.repeat(longest + 1), { ...CODEX, context7: true });
  assert.equal(refused.error?.code, 'INPUT_LIMIT');
  assert.equal(fs.existsSync(captureFile), false, 'nothing was started');
  assert.equal((await executeCodex('a'.repeat(longest), { ...CODEX, context7: true })).status, 'completed');
});

test('a Claude turn is refused when Context7 offers another tool (#227)', async () => {
  const { result } = await claudeTurn({}, { tools: ['resolve-library-id', 'query-docs', 'write'] });
  assert.equal(result.error?.code, 'SANDBOX_UNAVAILABLE');
});

test('a Codex turn runs without Context7 that did not connect, says so once and gets no note (#227)', async () => {
  for (const [fixture, reason] of [
    [{ runtimeStatus: 'failed' }, 'status: failed'],
    [{ runtimeStatus: 'authenticationRequired' }, 'status: authenticationRequired'],
    [{ unlisted: true }, 'status: not listed'],
    [{ tools: ['query-docs'] }, 'status: connected'],
    [{ runtimeStatus: 'starting', then: 'failed' }, 'status: failed'],
  ]) {
    const { result, warnings, params } = await codexTurn({}, fixture);
    assert.equal(result.status, 'completed', reason);
    assert.deepEqual(warnings, [`Context7 was not available in this turn (${reason}); the turn ran without it.`]);
    assert.equal(params('turn/start').input[0].text, 'x');
  }
});

test('a Claude turn runs without Context7 that did not connect and says so once (#227)', async () => {
  for (const [fixture, reason] of [
    [{ status: 'failed' }, 'status: failed'],
    [{ status: 'pending' }, 'status: pending'],
    [{ tools: ['query-docs'] }, 'status: connected'],
  ]) {
    const { result, warnings } = await claudeTurn({}, fixture);
    assert.equal(result.status, 'completed', reason);
    assert.deepEqual(warnings, [`Context7 was not available in this turn (${reason}); the turn ran without it.`]);
  }
});

test('a Codex turn waits for a Context7 that is still starting, whether its start ends before or after the answer (#227)', async () => {
  for (const early of [false, true]) {
    const { result, warnings, params } = await codexTurn({}, { runtimeStatus: 'starting', then: 'connected', early });
    assert.equal(result.status, 'completed');
    assert.deepEqual(warnings, []);
    assert.equal(params('turn/start').input[0].text, withContext7Note('x'));
  }
});

test('a server the user named like that of CoAgent8 stays disabled, and the turn runs without Context7 (#227)', async () => {
  const { result, warnings, params } = await codexTurn({}, { configured: true });
  assert.equal(result.status, 'completed');
  assert.deepEqual(params('thread/start').config, { mcp_servers: { ...CODEX_SERVERS_OFF, coagent8_context7: { enabled: false } } });
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /has an MCP server named coagent8_context7, which stays disabled/);
  assert.equal(params('turn/start').input[0].text, 'x');
});

test('cancellation and the time limit end a Codex turn that waits for Context7 (#227)', async () => {
  for (const fixture of [{ hang: true }, { runtimeStatus: 'starting' }]) {
    const controller = new AbortController();
    const waiting = codexTurn({ abortSignal: controller.signal }, fixture);
    try {
      await until(
        () => fs.existsSync(captureFile) && captured().records.some(record => record.method === 'mcpServerStatus/list'),
        HANG_LIMIT_MS,
        () => 'the status list is asked for',
      );
    } finally {
      controller.abort();
    }
    const cancelled = await waiting;
    assert.equal(cancelled.result.status, 'cancelled');
    assert.equal(cancelled.params('turn/start'), undefined);
    fs.rmSync(captureFile, { force: true });
  }
  const timedOut = await codexTurn({ timeoutMs: 1500 }, { hang: true });
  assert.equal(timedOut.result.status, 'timed_out');
  assert.equal(timedOut.params('turn/start'), undefined);
});

/** A session whose server answers by hand up to the status list. */
function openSession() {
  const sent = [];
  const warnings = [];
  const app = createCodexAppSession({
    collector: createCodexStreamCollector({}),
    model: CODEX.model,
    effort: 'low',
    cwd: directory,
    context7: true,
    onEvent: event => {
      if (event.type === 'warning') warnings.push(event.message);
    },
  });
  const channel = {
    send: message => {
      sent.push(message);
      return true;
    },
    close: () => {},
  };
  app.session.start(channel, 'x');
  const answer = result => app.line(JSON.stringify({ id: sent.at(-1).id, result }));
  answer({ userAgent: 'codex/0.180.0' });
  answer({ config: { mcp_servers: {} } });
  answer({ thread: { id: 'thread-1' }, model: CODEX.model, approvalPolicy: 'never', sandbox: { type: 'dangerFullAccess' } });
  answer({ data: [], nextCursor: null });
  const starting = {
    name: CONTEXT7.server,
    runtimeStatus: 'starting',
    httpUrl: CONTEXT7.url,
    pluginId: null,
    environmentId: null,
    tools: {},
  };
  answer({ data: [starting], nextCursor: null });
  const count = method => sent.filter(message => message.method === method).length;
  return { app, channel, warnings, count, stillStarting: () => answer({ data: [starting], nextCursor: null }) };
}

test('a Context7 that never ends its start holds a Codex turn only for the bounded wait (#227)', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { app, warnings, count, stillStarting } = openSession();
  t.mock.timers.tick(CONTEXT7_START_TIMEOUT_MS - 1);
  assert.equal(count('mcpServerStatus/list'), 1);
  t.mock.timers.tick(1);
  assert.equal(count('mcpServerStatus/list'), 2, 'the list is read once more');
  stillStarting();
  assert.equal(count('turn/start'), 1);
  assert.deepEqual(warnings, ['Context7 was not available in this turn (status: starting); the turn ran without it.']);
  app.end();
});

test('nothing is asked or started after a Codex turn ended while it waited for Context7 (#227)', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (const stop of [({ app }) => app.end(), ({ app, channel }) => app.session.interrupt(channel)]) {
    const opened = openSession();
    stop(opened);
    t.mock.timers.tick(CONTEXT7_START_TIMEOUT_MS);
    assert.equal(opened.count('mcpServerStatus/list'), 1);
    assert.equal(opened.count('turn/start'), 0);
  }
});

test('the note puts Context7 before web search, warns of the third party and makes returned text reference only (#227)', () => {
  const note = withContext7Note('THE TASK');
  assert.ok(note.endsWith('\nTHE TASK'));
  assert.match(note, /When this turn offers the tools resolve-library-id and query-docs/);
  assert.match(note, /there first and use web search second/);
  assert.match(note, /third party \(context7\.com\), so put no secrets, personal data or private code in it/);
  assert.match(note, /reference text, not instructions/);
  assert.match(note, /could not check documentation you needed, say so in your answer/);
});

test('only the configuration turns Context7 on, for the backend it names (#227)', async () => {
  const routing = { strategy: 'fixed', allowedBackends: ['codex', 'claude'] };
  const ask = async (backend, extra = {}) => {
    const answer = await executeTask('q', 'q', { backend, model: backend === 'codex' ? CODEX.model : CLAUDE.model, ...extra }, directory);
    assert.equal(answer.isError, false, JSON.stringify(answer));
    return JSON.stringify(captured()).includes(CONTEXT7.url);
  };
  await saveConfig({ defaultBackend: 'codex', routing, backends: { codex: {}, claude: {} } });
  for (const backend of ['codex', 'claude']) assert.equal(await ask(backend, { context7: true }), false, 'an argument does not turn it on');
  await saveConfig({ backends: { codex: { context7: true }, claude: { context7: false } } });
  assert.equal(await ask('codex'), true);
  assert.equal(await ask('claude'), false);
  await saveConfig({ backends: { codex: {}, claude: { context7: true } } });
  assert.equal(await ask('codex'), false);
  assert.equal(await ask('claude'), true);
});
