// Replays redacted stream-json recordings captured from Claude Code 2.1.289 (recordings/*.jsonl).
// CLAUDE_FIXTURE_SCENARIO selects a recording or a variant; the session ID from argv replaces the recorded one.
// CLAUDE_FIXTURE_MCP (JSON) changes what `system/init` reports for a server of `--mcp-config`: `status`, `tools`.
const fs = require('node:fs');
const path = require('node:path');
const { execSync } = require('node:child_process');
const { replaceFileSync } = require('../replace-file.cjs');
const argv = process.argv.slice(2);
const env = process.env;
if (argv.includes('--version')) {
  if (env.CLAUDE_FIXTURE_MODE === 'hang-probe' || env.CLAUDE_FIXTURE_SCENARIO === 'hang-probe') {
    setInterval(() => {}, 1000);
    return;
  }
  if (env.CLAUDE_FIXTURE_MODE === 'fail-probe' || env.CLAUDE_FIXTURE_SCENARIO === 'fail-probe') {
    console.error('claude probe failed');
    process.exit(1);
  }
  const delayMs = Number(env.CLAUDE_FIXTURE_PROBE_DELAY_MS || 0);
  if (Number.isFinite(delayMs) && delayMs > 0) {
    setTimeout(() => {
      console.log(env.CLAUDE_FIXTURE_VERSION || '2.1.289 (Claude Code)');
      process.exit(0);
    }, delayMs);
    return;
  }
  console.log(env.CLAUDE_FIXTURE_VERSION || '2.1.289 (Claude Code)');
  process.exit(0);
}
if (argv[0] === 'auth' && argv[1] === 'status') {
  if (env.CLAUDE_FIXTURE_MODE === 'hang-auth' || env.CLAUDE_FIXTURE_SCENARIO === 'hang-auth') {
    setInterval(() => {}, 1000);
    return;
  }
  const loggedIn = env.CLAUDE_FIXTURE_LOGGED_IN !== '0';
  console.log(JSON.stringify({ loggedIn, authMethod: loggedIn ? 'claude.ai' : 'none', apiProvider: 'firstParty' }, null, 2));
  process.exit(loggedIn ? 0 : 1);
}
const valueOf = flag => {
  const i = argv.indexOf(flag);
  return i >= 0 ? argv[i + 1] : undefined;
};
if (argv.at(-1) === '/usage') {
  if (env.CLAUDE_FIXTURE_MODE === 'hang-usage' || env.CLAUDE_FIXTURE_SCENARIO === 'hang-usage') {
    setInterval(() => {}, 1000);
    return;
  }
  if (env.CLAUDE_FIXTURE_CAPTURE) replaceFileSync(env.CLAUDE_FIXTURE_CAPTURE, JSON.stringify({ argv, stdin: '' }));
  const usage = JSON.parse(fs.readFileSync(path.join(__dirname, 'recordings', 'usage-subscription.json'), 'utf8'));
  if (env.CLAUDE_FIXTURE_USAGE === 'api-key') usage.result = 'You are currently using API billing.';
  if (env.CLAUDE_FIXTURE_USAGE === 'model-turn') {
    usage.num_turns = 1;
    usage.total_cost_usd = 0.001;
  }
  // stream-json (2.1.289, recorded 2026-10-07): `system/init` names the model a name runs,
  // or the account default without `--model`; aliases and CLAUDE_FIXTURE_MODELS map names.
  const requested = valueOf('--model') ?? '';
  const models = {
    '': 'claude-sonnet-4-6',
    sonnet: 'claude-sonnet-4-6',
    haiku: 'claude-haiku-4-5-20251001',
    opus: 'claude-opus-4-6',
    ...JSON.parse(env.CLAUDE_FIXTURE_MODELS || '{}'),
  };
  if (valueOf('--output-format') === 'stream-json') {
    if (env.CLAUDE_FIXTURE_USAGE !== 'no-init')
      console.log(
        JSON.stringify({
          type: 'system',
          subtype: 'init',
          model: models[requested] ?? requested,
          tools: [],
          mcp_servers: [],
          permissionMode: 'dontAsk',
        }),
      );
    console.log(JSON.stringify({ ...usage, type: 'result' }));
  } else console.log(JSON.stringify(usage));
  process.exit(0);
}
const sessionId = valueOf('--session-id') || valueOf('--resume');
// CLAUDE_FIXTURE_STEER: a turn that takes messages while it runs (#330).
if (sessionId && env.CLAUDE_FIXTURE_STEER) return require('./steerable.cjs').run({ env, valueOf, sessionId });
const scenario = env.CLAUDE_FIXTURE_SCENARIO || (valueOf('--resume') ? 'resume' : 'success-partial');
const recordings = {
  'success-partial': ['success-partial', 0],
  'readonly-refusal': ['readonly-refusal', 0],
  resume: ['resume', 0],
  'auth-failed': ['auth-failed', 1],
  'model-not-found': ['model-not-found', 1],
  'resume-unknown': ['resume-unknown', 1],
  'unknown-events': ['success-partial', 0],
  'write-tools': ['success-partial', 0],
  'no-result': ['success-partial', 0],
  'missing-init': ['success-partial', 0],
  'startup-failure': ['success-partial', 1],
  interruptible: ['success-partial', 0],
  'streaming-interruptible': ['success-partial', 0],
  'ignore-interrupt': ['success-partial', 0],
  'max-tokens': ['success-partial', 0],
  'background-task': ['success-partial', 0],
  'notification-interruptible': ['success-partial', 0],
  'resume-notification': ['success-partial', 0],
  'resume-notification-interruptible': ['success-partial', 0],
  'second-result': ['success-partial', 0],
  'large-tool-result': ['success-partial', 0],
  'oversized-record': ['success-partial', 0],
  'run-hooks': ['success-partial', 0],
  'usage-interruptible': ['success-partial', 0],
  'usage-error': ['success-partial', 1],
  'usage-error-silent': ['success-partial', 1],
};
const [file, exitCode] = recordings[scenario] || [];
if (!file) {
  console.error(`unknown fixture scenario ${scenario}`);
  process.exit(2);
}
if (scenario === 'startup-failure') {
  process.stderr.write('Claude Code CLI failed to initialize: invalid argument\n');
  process.exit(1);
}
// `--input-format stream-json`: one NDJSON record per line. Like Claude Code 2.1.289, the
// process exits only once stdin is closed after the turn's `result`.
const records = [];
const send = event => process.stdout.write(JSON.stringify(event) + '\n');
let pending = '',
  answered = false,
  interruptible = null,
  activeNotificationOrigin = null,
  hookResults = [];
function readOptionalArgFile(flag) {
  const value = valueOf(flag);
  if (!value || value.startsWith('{') || !fs.existsSync(value)) return null;
  try {
    return fs.readFileSync(value, 'utf8');
  } catch {
    return null;
  }
}
function capture() {
  if (!env.CLAUDE_FIXTURE_CAPTURE) return;
  const user = records.find(record => record.type === 'user');
  replaceFileSync(
    env.CLAUDE_FIXTURE_CAPTURE,
    JSON.stringify({
      argv,
      stdin: user ? user.message.content : '',
      records,
      settingsFileContent: readOptionalArgFile('--settings'),
      systemPromptFileContent: readOptionalArgFile('--append-system-prompt-file'),
      hookResults,
      nested: env.COAGENT8_NESTED_TURN ?? null,
      context7Key: Boolean(env.CONTEXT7_API_KEY),
      mcpEnv: Object.fromEntries(
        ['MCP_TIMEOUT', 'CLAUDE_CODE_MCP_STARTUP_WAIT_MS', 'MCP_DISCOVERY_CACHE'].filter(key => key in env).map(key => [key, env[key]]),
      ),
      effortLevel: env.CLAUDE_CODE_EFFORT_LEVEL ?? null,
      env: {
        CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: env.CLAUDE_CODE_DISABLE_BACKGROUND_TASKS ?? null,
        BASH_DEFAULT_TIMEOUT_MS: env.BASH_DEFAULT_TIMEOUT_MS ?? null,
        BASH_MAX_TIMEOUT_MS: env.BASH_MAX_TIMEOUT_MS ?? null,
      },
      coagent8Env: {
        coagent8_DIR: env.coagent8_DIR ?? null,
        coagent8_CONFIG: env.coagent8_CONFIG ?? null,
        coagent8_QUOTA_CACHE: env.coagent8_QUOTA_CACHE ?? null,
        coagent8_SESSIONS_DIR: env.coagent8_SESSIONS_DIR ?? null,
        coagent8_SESSIONS: env.coagent8_SESSIONS ?? null,
        coagent8_END_NOTES_DIR: env.coagent8_END_NOTES_DIR ?? null,
        COAGENT8_NESTED_TURN: env.COAGENT8_NESTED_TURN ?? null,
        USERPROFILE: env.USERPROFILE ?? null,
        CLAUDE_CONFIG_DIR: env.CLAUDE_CONFIG_DIR ?? null,
        CODEX_HOME: env.CODEX_HOME ?? null,
      },
    }),
  );
}
// Background task events (shapes of Claude Code 2.1.332, recorded 2026-11-27): a Bash command
// run in the background, its notification, and the automatic turn the CLI runs for it.
const TASK = { task_id: 'b7x2k9q4', run_id: 'run-1', tool_use_id: 'toolu_background_1', description: 'sleep 25' };
const taskStarted = () => [
  { type: 'system', subtype: 'background_tasks_changed', session_id: sessionId, tasks: [{ ...TASK, task_type: 'local_bash' }] },
  { type: 'system', subtype: 'task_started', session_id: sessionId, ...TASK, is_backgrounded: true, task_type: 'local_bash' },
  { type: 'tool_progress', tool_use_id: TASK.tool_use_id, tool_name: 'Bash', elapsed_time_seconds: 1, session_id: sessionId },
];
function notificationTurn(task, text, index) {
  return [
    {
      type: 'system',
      subtype: 'task_updated',
      session_id: sessionId,
      task_id: task.task_id,
      run_id: task.run_id,
      patch: { status: 'completed', end_time: 1 },
    },
    {
      type: 'system',
      subtype: 'task_notification',
      session_id: sessionId,
      task_id: task.task_id,
      run_id: task.run_id,
      tool_use_id: task.tool_use_id,
      status: 'completed',
      output_file: '<redacted>',
      summary: `Background command "${task.description}" completed (exit code 0)`,
    },
    { type: 'system', subtype: 'background_tasks_changed', session_id: sessionId, tasks: [] },
    {
      type: 'system',
      subtype: 'init',
      session_id: sessionId,
      tools: (valueOf('--tools') || '').split(','),
      mcp_servers: [],
      model: 'claude-haiku-4-5-20251001',
      permissionMode: 'dontAsk',
    },
    {
      type: 'assistant',
      session_id: sessionId,
      message: { id: `msg_notification_${index}`, role: 'assistant', content: [{ type: 'text', text }] },
    },
    {
      type: 'result',
      subtype: 'success',
      is_error: false,
      session_id: sessionId,
      result: text,
      origin: { kind: 'task-notification', producer: 'session-task', runId: task.run_id },
      result_index: index,
      process_turn_index: index,
      usage: {
        input_tokens: 5,
        cache_creation_input_tokens: 20,
        cache_read_input_tokens: 100,
        cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 20 },
        output_tokens: 12,
        output_tokens_details: { thinking_tokens: 3 },
      },
    },
  ];
}
// `usage-*` (#397): after the recorded call, a call of a subagent and a main-loop call whose
// `message_delta` never arrives, so its output count is the placeholder of `message_start`.
function unfinishedCalls() {
  const start = (id, parent, usage) => ({
    type: 'stream_event',
    session_id: sessionId,
    parent_tool_use_id: parent,
    event: { type: 'message_start', message: { id, usage } },
  });
  return [
    start('msg_subagent', 'toolu_agent_1', { input_tokens: 900, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 }),
    start('msg_unfinished', null, {
      input_tokens: 2,
      cache_creation_input_tokens: 100,
      cache_read_input_tokens: 6580,
      cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 100 },
      output_tokens: 1,
    }),
    // The last line: its warning tells a test that all the lines before it were read.
    { type: 'usage_calls_sent' },
  ];
}
// An `error_during_execution` result can carry zeroed usage (Agent SDK documentation "Track cost and usage").
const zeroedError = () => ({
  type: 'result',
  subtype: 'error_during_execution',
  is_error: true,
  session_id: sessionId,
  errors: [],
  total_cost_usd: 0,
  usage: { input_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 0 },
  modelUsage: {},
});
function runFixtureHooks() {
  if (scenario !== 'run-hooks') return [];
  const raw = readOptionalArgFile('--settings') || valueOf('--settings');
  if (!raw) return [];
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }
  const hookResults = [];
  const hooks = parsed && typeof parsed === 'object' ? parsed.hooks : null;
  if (!hooks || typeof hooks !== 'object') return [];
  for (const eventName of ['SessionStart', 'PreToolUse']) {
    const matchers = Array.isArray(hooks[eventName]) ? hooks[eventName] : [];
    for (const entry of matchers) {
      const list = Array.isArray(entry?.hooks) ? entry.hooks : [];
      for (const hook of list) {
        if (typeof hook?.command !== 'string' || !hook.command) continue;
        try {
          const stdout = execSync(hook.command, {
            cwd: process.cwd(),
            env: { ...env, CLAUDE_PROJECT_DIR: process.cwd() },
            encoding: 'utf8',
            stdio: ['pipe', 'pipe', 'pipe'],
            windowsHide: true,
          });
          hookResults.push({ eventName, command: hook.command, exitCode: 0, stdout: stdout.trim() });
        } catch (err) {
          hookResults.push({
            eventName,
            command: hook.command,
            exitCode: typeof err.status === 'number' ? err.status : 1,
            stdout: String(err.stdout || '').trim(),
            stderr: String(err.stderr || '').trim(),
          });
        }
      }
    }
  }
  return hookResults;
}
function acceptanceAnswerText() {
  const user = records.find(record => record.type === 'user');
  const userPrompt = user?.message?.content || '';
  if (
    env.CLAUDE_FIXTURE_MODE === 'acceptance' &&
    userPrompt &&
    (userPrompt.includes('CHECKS: typecheck=<PASS|FAIL|NOT_RUN>') || userPrompt.includes('CHECKS: not run by the reviewer'))
  ) {
    return [
      'REVIEW: 1',
      'COVERAGE: COMPLETE',
      'VERDICT: READY',
      'Reviewed: fixture review of the diff.',
      userPrompt.includes('CHECKS: not run by the reviewer')
        ? 'CHECKS: not run by the reviewer'
        : 'CHECKS: typecheck=NOT_RUN; tests=NOT_RUN',
      'END_REVIEW',
    ].join('\n');
  }
  return null;
}
function answer() {
  const lines = fs
    .readFileSync(path.join(__dirname, 'recordings', `${file}.jsonl`), 'utf8')
    .trim()
    .split('\n')
    .map(line => JSON.parse(line));
  const reviewText = acceptanceAnswerText();
  const out = [];
  for (const event of lines) {
    if (sessionId && typeof event.session_id === 'string') event.session_id = sessionId;
    if (reviewText !== null) {
      if (event.type === 'stream_event' && event.event?.delta?.type === 'text_delta') event.event.delta.text = reviewText;
      if (event.type === 'assistant' && event.message?.content?.[0]?.type === 'text') event.message.content[0].text = reviewText;
      if (event.type === 'result') event.result = reviewText;
    }
    if (scenario === 'missing-init' && event.subtype === 'init') continue;
    if (scenario === 'write-tools' && event.subtype === 'init') event.tools = [...event.tools, 'Task', 'NotebookEdit'];
    // Claude Code reports the tools a run requested (#211: every run requests the same ones).
    else if (event.subtype === 'init' && valueOf('--tools')) event.tools = valueOf('--tools').split(',');
    // Shape of Claude Code 2.1.358 (measured 2026-12-31): only a connected server adds its tools.
    const [server] = Object.keys(JSON.parse(valueOf('--mcp-config') || '{}').mcpServers ?? {});
    if (server && event.subtype === 'init') {
      const { status = 'connected', tools = ['resolve-library-id', 'query-docs'] } = JSON.parse(env.CLAUDE_FIXTURE_MCP || '{}');
      event.mcp_servers = [{ name: server, status }];
      if (status === 'connected') event.tools = [...event.tools, ...tools.map(tool => `mcp__${server}__${tool}`)];
    }
    // `max-tokens`: the answer stopped at the output length limit (ENVELOPE-001).
    if (scenario === 'max-tokens' && event.type === 'result') event.stop_reason = 'max_tokens';
    if (
      (scenario === 'no-result' || scenario === 'interruptible' || scenario === 'ignore-interrupt' || scenario === 'oversized-record') &&
      event.type === 'result'
    )
      continue;
    if (scenario === 'usage-interruptible' && event.type === 'result') {
      out.push(...unfinishedCalls());
      continue;
    }
    // A resumed turn first gets the notification turn of an earlier task, with a call of its own.
    if (scenario === 'usage-interruptible' && valueOf('--resume') && event.subtype === 'init') {
      const earlier = notificationTurn({ ...TASK, run_id: 'run-0' }, 'The earlier command finished.', 0).slice(3);
      earlier.splice(1, 0, unfinishedCalls()[1]);
      earlier[1] = { ...earlier[1], event: { ...earlier[1].event, message: { ...earlier[1].event.message, id: 'msg_earlier' } } };
      out.push(...earlier);
    }
    if (scenario === 'usage-error' && event.type === 'result') {
      out.push(...unfinishedCalls(), zeroedError());
      continue;
    }
    // `usage-error-silent`: the failed turn reported no call of its own.
    if (scenario === 'usage-error-silent') {
      if (event.type === 'stream_event') continue;
      if (event.type === 'result') {
        out.push(zeroedError());
        continue;
      }
    }
    if (scenario === 'streaming-interruptible') {
      if (event.subtype !== 'init') continue;
      out.push(
        event,
        { type: 'stream_event', session_id: sessionId, event: { type: 'message_start', message: { id: 'msg_stream_1' } } },
        {
          type: 'stream_event',
          session_id: sessionId,
          event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'Streaming ' } },
        },
        {
          type: 'stream_event',
          session_id: sessionId,
          event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'partial report' } },
        },
      );
      break;
    }
    // `background-task` (#245): the prompt turn answers "I'll wait..." while a background task runs,
    // and the automatic notification turn later emits the real report (or stays interruptible).
    if (scenario === 'background-task' || scenario === 'notification-interruptible') {
      const interim = "I'll wait for the background run to finish.";
      if (event.type === 'stream_event' && event.event?.delta?.type === 'text_delta') event.event.delta.text = interim;
      if (event.type === 'assistant' && event.message?.content?.[0]?.type === 'text') event.message.content[0].text = interim;
      if (event.type === 'result') {
        event.result = interim;
        out.push(...taskStarted());
      }
    }
    // `resume-notification` (#233): a task of the timed-out earlier turn ends first, and its
    // notification turn runs before the resumed turn's own init and answer.
    if (scenario === 'resume-notification' && event.subtype === 'init')
      out.push(...notificationTurn({ ...TASK, run_id: 'run-0' }, 'The earlier background command sleep 25 finished.', 0).slice(3));
    if (scenario === 'resume-notification-interruptible') {
      if (event.subtype !== 'init') continue;
      const pre = notificationTurn({ ...TASK, run_id: 'run-0' }, 'Earlier notification still running...', 0).slice(3, 5);
      out.push(
        ...pre,
        { type: 'stream_event', session_id: sessionId, event: { type: 'message_start', message: { id: 'msg_pre_stream' } } },
        {
          type: 'stream_event',
          session_id: sessionId,
          event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'Earlier streaming...' } },
        },
      );
      activeNotificationOrigin = { kind: 'task-notification', producer: 'session-task', runId: 'run-0' };
      break;
    }
    if (scenario === 'unknown-events' && event.type === 'result') {
      out.push(
        { type: 'future_event_type', payload: 1 },
        { type: 'future_event_type', payload: 2 },
        { type: 'system', subtype: 'future_subtype' },
      );
    }
    if (scenario === 'large-tool-result' && event.type === 'result') {
      const recordBytes = Number(env.CLAUDE_FIXTURE_RECORD_BYTES) || 2 * 1024 * 1024;
      out.push({
        type: 'user',
        session_id: sessionId,
        message: {
          role: 'user',
          content: [{ type: 'tool_result', tool_use_id: 'toolu_large_1', content: 'x'.repeat(recordBytes) }],
        },
      });
    }
    out.push(event);
    if (scenario === 'second-result' && event.type === 'result') out.push({ ...event, result_index: 1 });
  }
  for (const event of out) send(event);
  if (scenario === 'oversized-record') {
    send({
      type: 'user',
      session_id: sessionId,
      message: {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 'toolu_oversized_1', content: 'x'.repeat(16 * 1024 * 1024 + 1024) }],
      },
    });
    interruptible = setInterval(() => {}, 1000);
    return;
  }
  if (scenario === 'background-task') {
    // Like 2.1.332 the process stays alive until the task ends, even after stdin is closed;
    // CLAUDE_FIXTURE_TASK_MS sets how long the task runs.
    setTimeout(
      () => {
        const events = notificationTurn(TASK, 'Final report: sleep 25 completed.', 1);
        // CLAUDE_FIXTURE_NOTIFICATION_FAILED: the notification turn fails before it reports a call.
        if (env.CLAUDE_FIXTURE_NOTIFICATION_FAILED) events.splice(-1, 1, { ...zeroedError(), origin: events.at(-1).origin });
        for (const event of events) send(event);
      },
      Number(env.CLAUDE_FIXTURE_TASK_MS || 500),
    );
  }
  if (scenario === 'notification-interruptible') {
    setTimeout(
      () => {
        const events = notificationTurn(TASK, 'Notification turn running...', 1);
        // CLAUDE_FIXTURE_NOTIFICATION_CALL: the notification turn's model call, cut off by the interrupt.
        if (env.CLAUDE_FIXTURE_NOTIFICATION_CALL) send(unfinishedCalls()[1]);
        for (const event of events.slice(0, -1)) send(event);
        activeNotificationOrigin = events.at(-1).origin;
        interruptible = setInterval(() => {}, 1000);
      },
      Number(env.CLAUDE_FIXTURE_TASK_MS || 50),
    );
  }
  // A CLI that dies without a terminal result: exit without waiting for stdin.
  if (scenario === 'no-result') process.exit(exitCode);
  if (
    scenario === 'interruptible' ||
    scenario === 'ignore-interrupt' ||
    scenario === 'streaming-interruptible' ||
    scenario === 'resume-notification-interruptible' ||
    scenario === 'usage-interruptible'
  ) {
    // The turn keeps running until an interrupt arrives (2.1.289 output shapes, recorded live).
    interruptible = setInterval(() => {}, 1000);
    if (env.CLAUDE_FIXTURE_READY) {
      replaceFileSync(env.CLAUDE_FIXTURE_READY, JSON.stringify({ pid: process.pid, sessionId, scenario, state: 'running' }));
    }
  }
}
// `initialize` (shape of Claude Code 2.1.294, recorded 2026-10-08): the names the CLI accepts,
// each with the concrete model it resolves to; CLAUDE_FIXTURE_MODELS adds or remaps names and
// CLAUDE_FIXTURE_CATALOG=error answers with an error.
function initialize(request) {
  if (env.CLAUDE_FIXTURE_MODE === 'hang-catalog' || env.CLAUDE_FIXTURE_SCENARIO === 'hang-catalog') {
    setInterval(() => {}, 1000);
    return;
  }
  if (env.CLAUDE_FIXTURE_CATALOG === 'error') {
    send({ type: 'control_response', response: { subtype: 'error', request_id: request.request_id, error: 'initialize failed' } });
    return;
  }
  if (env.CLAUDE_FIXTURE_CATALOG === 'oversized') {
    send({
      type: 'control_response',
      response: {
        subtype: 'success',
        request_id: request.request_id,
        response: {
          commands: [],
          agents: [],
          models: [{ value: 'claude-sonnet-4-6', resolvedModel: 'claude-sonnet-4-6', description: 'x'.repeat(600 * 1024) }],
          account: {},
          pid: process.pid,
        },
      },
    });
    return;
  }
  const names = {
    default: 'claude-sonnet-4-6',
    opus: 'claude-opus-4-6',
    sonnet: 'claude-sonnet-4-6',
    haiku: 'claude-haiku-4-5-20251001',
    ...JSON.parse(env.CLAUDE_FIXTURE_MODELS || '{}'),
  };
  delete names[''];
  const efforts = model => (model.startsWith('claude-haiku-4-5') ? undefined : ['low', 'medium', 'high', 'xhigh', 'max']);
  const concrete = [...new Set(Object.values(names))];
  const models = [...Object.entries(names), ...concrete.map(model => [model, model])].map(([value, resolvedModel]) => ({
    value,
    resolvedModel,
    displayName: value,
    description: '',
    ...(efforts(resolvedModel) ? { supportsEffort: true, supportedEffortLevels: efforts(resolvedModel) } : {}),
  }));
  send({
    type: 'control_response',
    response: {
      subtype: 'success',
      request_id: request.request_id,
      response: { commands: [], agents: [], models, account: {}, pid: process.pid },
    },
  });
}
function interrupt(request) {
  send({ type: 'control_response', response: { subtype: 'success', request_id: request.request_id, response: { still_queued: [] } } });
  // Only a running turn ends with an interrupted result.
  if (scenario === 'ignore-interrupt' || env.CLAUDE_FIXTURE_IGNORE_INTERRUPT === '1' || !interruptible) return;
  clearInterval(interruptible);
  interruptible = null;
  send({
    type: 'result',
    subtype: 'error_during_execution',
    is_error: true,
    session_id: sessionId,
    terminal_reason: 'aborted_streaming',
    stop_reason: null,
    errors: [],
    ...(activeNotificationOrigin ? { origin: activeNotificationOrigin } : {}),
  });
  activeNotificationOrigin = null;
  process.exitCode = 1;
}
process.stdin.setEncoding('utf8');
process.stdin.on('data', chunk => {
  pending += chunk;
  let index;
  while ((index = pending.indexOf('\n')) >= 0) {
    const record = JSON.parse(pending.slice(0, index));
    pending = pending.slice(index + 1);
    records.push(record);
    if (record.type === 'user' && !answered) {
      answered = true;
      hookResults = runFixtureHooks();
      capture();
      answer();
    } else if (record.type === 'control_request' && record.request?.subtype === 'interrupt') {
      capture();
      interrupt(record);
    } else if (record.type === 'control_request' && record.request?.subtype === 'initialize') initialize(record);
  }
});
process.stdin.on('end', () => {
  if (env.CLAUDE_FIXTURE_MODE === 'hang-catalog' || env.CLAUDE_FIXTURE_SCENARIO === 'hang-catalog') return;
  if (env.CLAUDE_FIXTURE_MODE === 'hang-after-channel-close') {
    setInterval(() => {}, 1000);
    return;
  }
  capture();
  clearInterval(interruptible);
  if (process.exitCode === undefined) process.exitCode = exitCode;
});
