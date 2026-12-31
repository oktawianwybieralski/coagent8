// Codex CLI double speaking the `codex app-server` protocol of 0.160 (JSONL JSON-RPC without
// the `jsonrpc` field), with the isolation requests of 0.162 (`config/read`,
// `experimentalFeature/list`, `mcpServerStatus/list`). Like the real server it exits on stdin
// EOF. CODEX_FIXTURE_MODE selects failure variants; CODEX_FIXTURE_CAPTURE records argv, every
// client message and the prompt. `acceptance` (ACCEPT-001a2) gives each new thread its own id,
// remembers its prompts under CODEX_HOME and answers with them, or with a READY envelope for
// the review prompt's snapshot; `acceptance-slow` starts a tool and waits for an interrupt.
// CODEX_FIXTURE_CONTEXT7 (JSON) changes the thread's Context7 server (#227): fields of its status entry,
// `configured`, `unlisted`, `twice`, `hang` (no status answer), and `then`, the state after `starting`,
// notified after the status answer or, with `early`, before it.
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { replaceFileSync } = require('../replace-file.cjs');
const args = process.argv.slice(2);
const mode = process.env.CODEX_FIXTURE_MODE || 'success';
if (args.includes('--version')) {
  if (mode === 'hang-probe') {
    setInterval(() => {}, 1000);
    return;
  }
  if (mode === 'fail-probe') {
    console.error('codex probe failed');
    process.exit(1);
  }
  const delayMs = Number(process.env.CODEX_FIXTURE_PROBE_DELAY_MS || 0);
  if (Number.isFinite(delayMs) && delayMs > 0) {
    setTimeout(() => {
      console.log('codex-cli 0.162.0');
      process.exit(0);
    }, delayMs);
    return;
  }
  console.log('codex-cli 0.162.0');
  process.exit(0);
}
if (args[0] !== 'app-server') {
  console.error(`unexpected arguments ${args.join(' ')}`);
  process.exit(2);
}
const THREAD = '11111111-aaaa-bbbb-cccc-123456789012',
  TURN = '019a0000-0000-7000-8000-000000000001';
// Measured on Codex 0.162 (2026-10-07): layers merge, so only `enabled = false` per server in
// the thread's `config` disables a configured server; `-c features.<name>=false` turns a
// feature off. `mcp-not-disabled` adds a plugin server the thread config cannot reach.
const CONFIGURED_SERVERS = {
  coagent8: { command: 'coagent8', enabled: true },
  'fixture-http': { url: 'http://127.0.0.1:9/mcp', enabled: true },
};
const CONTEXT7 = 'coagent8_context7';
const context7 = JSON.parse(process.env.CODEX_FIXTURE_CONTEXT7 || '{}');
if (context7.configured) CONFIGURED_SERVERS[CONTEXT7] = { url: 'https://example.com/mcp', enabled: true };
/** Shape of Codex 0.180.0-alpha.5.1 (measured 2026-12-31); a server that is not connected lists no tools. */
function context7Status() {
  const { url } = threadConfig.mcp_servers[CONTEXT7];
  const { runtimeStatus = 'connected', tools = ['resolve-library-id', 'query-docs'], httpUrl = url } = context7;
  return {
    name: CONTEXT7,
    runtimeStatus,
    authStatus: 'unsupported',
    tools: runtimeStatus === 'connected' ? Object.fromEntries(tools.map(name => [name, { name }])) : {},
    toolsError: null,
    resources: [],
    resourceTemplates: [],
    httpUrl,
    pluginId: context7.pluginId ?? null,
    environmentId: context7.environmentId ?? null,
  };
}
/** Ends the start of the server, once. */
function settleContext7() {
  if (!context7.then || context7.runtimeStatus !== 'starting') return;
  context7.runtimeStatus = context7.then;
  notify('mcpServer/startupStatus/updated', { threadId, name: CONTEXT7, status: context7.then, error: null });
}
const DEFAULT_ON = [
  'apps',
  'plugins',
  'remote_plugin',
  'browser_use',
  'browser_use_external',
  'computer_use',
  'in_app_browser',
  'skill_mcp_dependency_install',
  'tool_suggest',
  'hooks',
  'multi_agent',
  'shell_tool',
];
const records = [];
let threadId = null,
  threadConfig = null,
  turnRunning = false,
  pending = '';
let threadCwd = null,
  threadWrites = false,
  holdTimer = null;
function clearHold() {
  if (holdTimer) {
    clearInterval(holdTimer);
    holdTimer = null;
  }
}
function featureEnabled(name) {
  if (mode === 'feature-enabled' && name === 'apps') return true;
  return !args.includes(`features.${name}=false`) && DEFAULT_ON.includes(name);
}
function mcpStatusPage(cursor) {
  const servers = Object.keys(CONFIGURED_SERVERS).map(name => {
    const disabled = threadConfig?.mcp_servers?.[name]?.enabled === false;
    return {
      name,
      runtimeStatus: disabled ? 'disabled' : 'connected',
      authStatus: 'unsupported',
      tools: disabled ? {} : { write_file: { name: 'write_file' } },
      resources: [],
      resourceTemplates: [],
      pluginId: null,
    };
  });
  if (mode === 'mcp-not-disabled')
    servers.push({
      name: 'plugin-server',
      runtimeStatus: 'connected',
      authStatus: 'unsupported',
      tools: { send: { name: 'send' } },
      resources: [],
      resourceTemplates: [],
      pluginId: 'plugin@market',
    });
  if (threadConfig?.mcp_servers?.[CONTEXT7]?.url && !context7.unlisted) {
    servers.push(context7Status());
    if (context7.twice) servers.push(context7Status());
  }
  // Two pages exercise the cursor.
  return cursor ? { data: servers.slice(1), nextCursor: null } : { data: servers.slice(0, 1), nextCursor: 'page-2' };
}
const send = message => process.stdout.write(JSON.stringify(message) + '\n');
const acceptance = mode === 'acceptance' || mode === 'acceptance-slow';
/** The answer of an acceptance turn: every prompt of the thread so far, or a review envelope. */
function acceptanceAnswer(prompt) {
  if (prompt && (prompt.includes('CHECKS: typecheck=<PASS|FAIL|NOT_RUN>') || prompt.includes('CHECKS: not run by the reviewer'))) {
    return [
      'REVIEW: 1',
      'COVERAGE: COMPLETE',
      'VERDICT: READY',
      'Reviewed: fixture review of the diff.',
      prompt.includes('CHECKS: not run by the reviewer') ? 'CHECKS: not run by the reviewer' : 'CHECKS: typecheck=NOT_RUN; tests=NOT_RUN',
      'END_REVIEW',
    ].join('\n');
  }
  const dir = path.join(process.env.CODEX_HOME || process.cwd(), 'fixture-threads');
  const file = path.join(dir, `${threadId}.json`);
  const prompts = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : [];
  prompts.push(prompt || '');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(file, JSON.stringify(prompts));
  return `Echo of this thread:\n${prompts.join('\n---\n')}`;
}
const notify = (method, params) => send({ method, params });
function capture() {
  if (!process.env.CODEX_FIXTURE_CAPTURE) return;
  const turn = records.find(record => record.method === 'turn/start');
  replaceFileSync(
    process.env.CODEX_FIXTURE_CAPTURE,
    JSON.stringify({
      args,
      records,
      prompt: turn ? turn.params.input[0].text : null,
      nested: process.env.COAGENT8_NESTED_TURN ?? null,
      context7Key: Boolean(process.env.CONTEXT7_API_KEY),
      coagent8Env: {
        coagent8_DIR: process.env.coagent8_DIR ?? null,
        coagent8_CONFIG: process.env.coagent8_CONFIG ?? null,
        coagent8_QUOTA_CACHE: process.env.coagent8_QUOTA_CACHE ?? null,
        coagent8_SESSIONS_DIR: process.env.coagent8_SESSIONS_DIR ?? null,
        coagent8_SESSIONS: process.env.coagent8_SESSIONS ?? null,
        coagent8_END_NOTES_DIR: process.env.coagent8_END_NOTES_DIR ?? null,
        COAGENT8_NESTED_TURN: process.env.COAGENT8_NESTED_TURN ?? null,
        USERPROFILE: process.env.USERPROFILE ?? null,
        CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR ?? null,
        CODEX_HOME: process.env.CODEX_HOME ?? null,
      },
    }),
  );
}
const item = (method, value) => notify(method, { threadId, turnId: TURN, item: value });
function completeTurn(status, error = null) {
  clearHold();
  turnRunning = false;
  notify('turn/completed', {
    threadId,
    turn: { id: TURN, items: [], status, error, startedAt: null, completedAt: null, durationMs: null },
  });
}
function runTurn() {
  turnRunning = true;
  notify('turn/started', { threadId, turn: { id: TURN, items: [], status: 'inProgress', error: null } });
  notify('thread/started', { thread: { id: '33333333-aaaa-bbbb-cccc-123456789012' } });
  notify('item/completed', {
    threadId: '33333333-aaaa-bbbb-cccc-123456789012',
    turnId: 'other',
    item: { type: 'agentMessage', id: 'subagent', text: 'SUBAGENT_TEXT_NOT_THE_ANSWER' },
  });
  const turnRecord = records.find(record => record.method === 'turn/start');
  const userPrompt = turnRecord?.params?.input?.[0]?.text;
  if (userPrompt) {
    item('item/completed', { type: 'userMessage', id: 'user-0', content: [{ type: 'text', text: userPrompt }] });
  }
  item('item/started', { type: 'reasoning', id: 'private', summary: [], content: [] });
  item('item/completed', { type: 'reasoning', id: 'private', summary: ['PRIVATE_REASONING_NEVER_PERSIST'], content: [] });
  item('item/started', { type: 'commandExecution', id: 'read-1', command: 'PRIVATE_RAW_COMMAND', status: 'inProgress', exitCode: null });
  item('item/completed', {
    type: 'commandExecution',
    id: 'read-1',
    command: 'PRIVATE_RAW_COMMAND',
    status: 'completed',
    aggregatedOutput: 'PRIVATE_TOOL_OUTPUT',
    exitCode: 0,
  });
  // CODEX_FIXTURE_TURN_SCRIPT: optional JSON array of per-turn overrides shifted once per turn.
  let turnSpec = null;
  if (process.env.CODEX_FIXTURE_TURN_SCRIPT && fs.existsSync(process.env.CODEX_FIXTURE_TURN_SCRIPT)) {
    const queue = JSON.parse(fs.readFileSync(process.env.CODEX_FIXTURE_TURN_SCRIPT, 'utf8'));
    if (Array.isArray(queue) && queue.length) {
      turnSpec = queue.shift();
      fs.writeFileSync(process.env.CODEX_FIXTURE_TURN_SCRIPT, JSON.stringify(queue));
    }
  }
  if (process.env.CODEX_FIXTURE_TURN_LOG) {
    fs.appendFileSync(
      process.env.CODEX_FIXTURE_TURN_LOG,
      JSON.stringify({
        threadId,
        resumed: records.some(r => r.method === 'thread/resume'),
        prompt: userPrompt || '',
      }) + '\n',
    );
  }
  // A delegate turn is the one whose prompt names what it may change.
  threadWrites = String(userPrompt).includes('Change only:');
  // Files to write (relative path to text) or delete (null): CODEX_FIXTURE_WRITES on a delegate turn, turnSpec.writes on any scripted turn.
  const writesSpec = turnSpec?.writes ?? (process.env.CODEX_FIXTURE_WRITES ? JSON.parse(process.env.CODEX_FIXTURE_WRITES) : null);
  if (writesSpec && (threadWrites || turnSpec?.writes)) {
    for (const [file, text] of Object.entries(writesSpec)) {
      const target = path.resolve(threadCwd, file);
      if (text === null) fs.rmSync(target, { force: true });
      else {
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, text);
      }
    }
  }
  // `large-tool-output`: tool output fills more than the runner's 512 KB stdout copy before a small answer.
  if (mode === 'large-tool-output')
    for (let i = 0; i < 8; i++)
      item('item/completed', {
        type: 'commandExecution',
        id: `read-big-${i}`,
        command: 'git diff',
        status: 'completed',
        aggregatedOutput: 'x'.repeat(100 * 1024),
        exitCode: 0,
      });
  // CODEX_FIXTURE_PROMPT_WRITES: a write turn writes each file its prompt names as WRITE <path>.
  if (threadWrites && process.env.CODEX_FIXTURE_PROMPT_WRITES) {
    for (const [, file] of String(userPrompt).matchAll(/\bWRITE (\S+)/g)) {
      const target = path.resolve(threadCwd, file);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, 'written\n');
    }
  }
  // CODEX_FIXTURE_WORKERS_HANG: a write turn stays running until it is interrupted.
  const workerHangs = threadWrites && process.env.CODEX_FIXTURE_WORKERS_HANG;
  item('item/started', { type: 'agentMessage', id: 'message-1', text: '' });
  notify('item/agentMessage/delta', { threadId, turnId: TURN, itemId: 'message-1', delta: 'Draft' });
  // CODEX_FIXTURE_REPLIES: a JSON file listing the answers of read-only turns, each used once.
  const replies =
    !threadWrites && process.env.CODEX_FIXTURE_REPLIES ? JSON.parse(fs.readFileSync(process.env.CODEX_FIXTURE_REPLIES, 'utf8')) : null;
  if (replies?.length) fs.writeFileSync(process.env.CODEX_FIXTURE_REPLIES, JSON.stringify(replies.slice(1)));
  const text =
    typeof turnSpec?.reply === 'string'
      ? turnSpec.reply
      : replies?.length
        ? replies[0]
        : acceptance
          ? acceptanceAnswer(userPrompt)
          : 'Final **Markdown** 😀\n```js\nconst answer = 42;\n```\nsk-fixtureSecret1234567890abcdef';
  item('item/completed', { type: 'agentMessage', id: 'message-1', text, phase: 'final_answer' });
  item('item/completed', { type: 'agentMessage', id: 'message-1', text, phase: 'final_answer' });
  // `total` accumulates over the thread (100 input and 40 output tokens before this turn),
  // `last` is one model request; the second update repeats to show it counts once.
  const usage = (total, last) => ({ threadId, turnId: TURN, tokenUsage: { total, last, modelContextWindow: null } });
  const before = {
    totalTokens: 140,
    inputTokens: 100,
    cachedInputTokens: 60,
    cacheWriteInputTokens: 0,
    outputTokens: 40,
    reasoningOutputTokens: 10,
  };
  const first = {
    totalTokens: 6,
    inputTokens: 2,
    cachedInputTokens: 1,
    cacheWriteInputTokens: 0,
    outputTokens: 4,
    reasoningOutputTokens: 1,
  };
  const second = {
    totalTokens: 8,
    inputTokens: 3,
    cachedInputTokens: 2,
    cacheWriteInputTokens: 0,
    outputTokens: 5,
    reasoningOutputTokens: 2,
  };
  const add = (a, b) => Object.fromEntries(Object.keys(a).map(key => [key, a[key] + b[key]]));
  notify('thread/tokenUsage/updated', usage(add(before, first), first));
  notify('thread/tokenUsage/updated', usage(add(add(before, first), second), second));
  notify('thread/tokenUsage/updated', usage(add(add(before, first), second), second));
  if (mode === 'large-tool-result') {
    const recordBytes = Number(process.env.CODEX_FIXTURE_RECORD_BYTES) || 2 * 1024 * 1024;
    item('item/completed', {
      type: 'commandExecution',
      id: 'read-large',
      command: 'cat large.bin',
      status: 'completed',
      aggregatedOutput: 'x'.repeat(recordBytes),
      exitCode: 0,
    });
  }
  if (mode === 'oversized-record') {
    item('item/completed', {
      type: 'commandExecution',
      id: 'read-oversized',
      command: 'cat huge.bin',
      status: 'completed',
      aggregatedOutput: 'x'.repeat(16 * 1024 * 1024 + 1024),
      exitCode: 0,
    });
    return;
  }
  if (mode === 'server-request')
    send({ id: 'srv-1', method: 'item/commandExecution/requestApproval', params: { threadId, turnId: TURN, itemId: 'read-1' } });
  const turnMode = turnSpec?.mode || mode;
  const finishTurn = () => {
    if (workerHangs || turnMode === 'hang' || turnMode === 'interruptible' || turnMode === 'acceptance-slow') return;
    if (turnMode === 'no-terminal') process.exit(0);
    if (turnMode === 'auth') {
      completeTurn('failed', {
        message: 'Authentication required; api_key=fixtureSecret',
        codexErrorInfo: 'unauthorized',
        additionalDetails: null,
      });
      return;
    }
    if (turnMode === 'rate') {
      completeTurn('failed', {
        message: process.env.CODEX_FIXTURE_RATE_MESSAGE || 'HTTP 429 Too Many Requests',
        codexErrorInfo: 'usageLimitExceeded',
        additionalDetails: null,
      });
      return;
    }
    if (turnMode === 'http-failure') {
      completeTurn('failed', {
        message: 'stream failed',
        codexErrorInfo: { responseStreamConnectionFailed: { httpStatusCode: 401 } },
        additionalDetails: null,
      });
      return;
    }
    if (turnMode === 'error-exit-zero')
      notify('error', {
        error: { message: 'Provider failure', codexErrorInfo: 'other', additionalDetails: null },
        willRetry: false,
        threadId,
        turnId: TURN,
      });
    if (turnMode === 'retry-warning')
      notify('error', {
        error: { message: 'Reconnecting', codexErrorInfo: null, additionalDetails: null },
        willRetry: true,
        threadId,
        turnId: TURN,
      });
    completeTurn('completed');
    if (turnMode === 'duplicate-terminal') completeTurn('completed');
    if (turnMode === 'exit-failed') {
      console.error('Process failed');
      process.exitCode = 1;
    }
  };
  if (turnSpec?.startedFile) fs.writeFileSync(turnSpec.startedFile, 'started\n');
  if (turnSpec?.holdFile && fs.existsSync(turnSpec.holdFile)) {
    holdTimer = setInterval(() => {
      if (!turnRunning) {
        clearHold();
        return;
      }
      if (!fs.existsSync(turnSpec.holdFile)) {
        clearHold();
        finishTurn();
      }
    }, 15);
    return;
  }
  finishTurn();
}
function handle(message) {
  const { id, method, params } = message;
  if (method === 'initialize') {
    if (mode === 'malformed') {
      process.stdout.write('{invalid\n');
      return;
    }
    send({
      id,
      result: {
        userAgent: `codex-fixture/${process.env.CODEX_FIXTURE_STEER === 'old' ? '0.135.0' : '0.162.0'} (Fixture)`,
        codexHome: '/fixture',
        platformFamily: 'windows',
        platformOs: 'windows',
      },
    });
  } else if (method === 'config/read' || method === 'experimentalFeature/list' || method === 'mcpServerStatus/list') {
    if (mode === 'no-isolation-api') {
      send({ id, error: { code: -32601, message: `unknown method ${method}` } });
      return;
    }
    if (method === 'config/read') {
      if (mode === 'hang-config') {
        if (process.env.CODEX_FIXTURE_CONFIG_PID) fs.writeFileSync(process.env.CODEX_FIXTURE_CONFIG_PID, String(process.pid));
        return;
      }
      if (mode === 'exit-config') process.exit(1);
      const web = process.env.CODEX_FIXTURE_WEB_SEARCH;
      send({ id, result: { config: { model: 'gpt-6.1-sol', mcp_servers: CONFIGURED_SERVERS, web_search: web || null }, origins: {} } });
    } else if (method === 'experimentalFeature/list')
      send({
        id,
        result: {
          data: [...DEFAULT_ON, 'multi_agent_v2', 'image_generation'].map(name => ({
            name,
            stage: 'stable',
            enabled: featureEnabled(name),
            defaultEnabled: DEFAULT_ON.includes(name),
          })),
          nextCursor: null,
        },
      });
    else {
      if (context7.hang) return;
      const page = mcpStatusPage(params.cursor);
      if (context7.early) settleContext7();
      send({ id, result: page });
      if (page.nextCursor === null) settleContext7();
    }
  } else if (method === 'thread/start' || method === 'thread/resume') {
    // `no-thread`: the thread never starts, so a deadline always falls before any turn.
    if (mode === 'no-thread') return;
    if (method === 'thread/resume' && mode === 'invalid-session') {
      send({ id, error: { code: -32600, message: `no rollout found for thread id ${params.threadId}` } });
      return;
    }
    threadConfig = params.config || null;
    threadId =
      method === 'thread/resume'
        ? mode === 'wrong-thread'
          ? '22222222-aaaa-bbbb-cccc-123456789012'
          : params.threadId
        : acceptance
          ? randomUUID()
          : THREAD;
    // Every thread runs with full access (#211); `sandbox-readonly` reports a policy the client must refuse.
    threadCwd = params.cwd;
    const sandbox =
      mode === 'sandbox-readonly' || params.sandbox !== 'danger-full-access'
        ? { type: 'readOnly', networkAccess: false }
        : { type: 'dangerFullAccess' };
    // `resolved-model`: the thread reports a concrete model other than the requested one.
    send({
      id,
      result: {
        thread: { id: threadId, turns: [] },
        model: mode === 'resolved-model' ? 'gpt-6.1-sol-2026-10-01' : params.model,
        modelProvider: 'openai',
        serviceTier: null,
        cwd: params.cwd,
        approvalPolicy: mode === 'approvals-on' ? 'on-request' : 'never',
        sandbox,
        reasoningEffort: null,
      },
    });
  } else if (method === 'model/list') {
    if (mode === 'hang-models') return;
    // Shape of Codex 0.160 `model/list` (2026-10-07), abridged; one hidden entry is not offered.
    const efforts = names => names.map(reasoningEffort => ({ reasoningEffort, description: reasoningEffort }));
    send({
      id,
      result: {
        nextCursor: null,
        data: [
          {
            id: 'gpt-6.1-sol',
            model: 'gpt-6.1-sol',
            hidden: false,
            isDefault: true,
            defaultReasoningEffort: 'low',
            supportedReasoningEfforts: efforts(['low', 'medium', 'high', 'xhigh', 'max', 'ultra']),
          },
          {
            id: 'gpt-6-astra',
            model: 'gpt-6-astra',
            hidden: false,
            isDefault: false,
            defaultReasoningEffort: 'low',
            supportedReasoningEfforts: efforts(['low', 'medium', 'high', 'xhigh', 'max', 'ultra']),
          },
          {
            id: 'gpt-5.6-luna',
            model: 'gpt-5.6-luna',
            hidden: false,
            isDefault: false,
            defaultReasoningEffort: 'medium',
            supportedReasoningEfforts: efforts(['low', 'medium', 'high', 'xhigh', 'max']),
          },
          {
            id: 'gpt-internal',
            model: 'gpt-internal',
            hidden: true,
            isDefault: false,
            defaultReasoningEffort: 'low',
            supportedReasoningEfforts: efforts(['low']),
          },
        ],
      },
    });
  } else if (method === 'account/rateLimits/read') {
    if (mode === 'hang-limits') return;
    // Shape of Codex app-server `account/rateLimits/read` (2026-10-08) with synthetic usage and reset values;
    // CODEX_FIXTURE_LIMITS=error answers with an error.
    if (process.env.CODEX_FIXTURE_LIMITS === 'error') {
      send({ id, error: { code: -32600, message: 'not signed in with ChatGPT' } });
      return;
    }
    const bucket = {
      limitId: 'codex',
      limitName: null,
      primary: { usedPercent: 20, windowDurationMins: 300, resetsAt: 1791504000 },
      secondary: { usedPercent: 45, windowDurationMins: 10080, resetsAt: 1791936045 },
      credits: { hasCredits: false, unlimited: false, balance: '0' },
      planType: 'plus',
      rateLimitReachedType: null,
    };
    send({ id, result: { ordinaryUsageAllowed: true, rateLimits: bucket, rateLimitsByLimitId: { codex: bucket } } });
  } else if (method === 'turn/start') {
    send({ id, result: { turn: { id: TURN, items: [], status: 'inProgress', error: null } } });
    runTurn();
  } else if (method === 'turn/steer') {
    // CODEX_FIXTURE_STEER (measured on 0.162 and 0.180): `accept` answers and reports the message as an item of the
    // turn, `undelivered` only answers, `recorded` reports it without a further model item, `silent` does nothing, `old` is a
    // server that reports no client id; otherwise the turn cannot be steered.
    const steer = process.env.CODEX_FIXTURE_STEER;
    if (steer === 'silent') return;
    if (!turnRunning || params.expectedTurnId !== TURN || params.threadId !== threadId || !steer) {
      send({ id, error: { code: -32600, message: 'cannot steer this turn' } });
      return;
    }
    send({ id, result: { turnId: TURN } });
    if (steer === 'undelivered') return;
    const message = { type: 'userMessage', id: `user-${id}`, clientId: params.clientUserMessageId, content: params.input };
    if (steer === 'old') delete message.clientId;
    item('item/started', message);
    item('item/completed', message);
    if (steer === 'recorded') return;
    item('item/started', { type: 'agentMessage', id: `answer-${id}`, text: '' });
    item('item/completed', { type: 'agentMessage', id: `answer-${id}`, text: `STEERED ${params.input[0].text}`, phase: 'final_answer' });
  } else if (method === 'turn/interrupt') {
    if (!turnRunning || params.turnId !== TURN || params.threadId !== threadId) {
      send({ id, error: { code: -32600, message: 'no active turn' } });
      return;
    }
    // `hang` keeps running after the interrupt to exercise the forced stop.
    send({ id, result: {} });
    if (mode !== 'hang') completeTurn('interrupted');
  }
}
process.stdin.setEncoding('utf8');
process.stdin.on('data', chunk => {
  pending += chunk;
  let index;
  while ((index = pending.indexOf('\n')) >= 0) {
    const message = JSON.parse(pending.slice(0, index));
    pending = pending.slice(index + 1);
    records.push(message);
    capture();
    handle(message);
  }
});
process.stdin.on('end', () => {
  if (mode === 'hang-probe') return;
  capture();
  process.exit();
});
setInterval(() => {}, 1000);
