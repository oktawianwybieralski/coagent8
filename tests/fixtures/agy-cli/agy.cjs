const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { replaceFileSync } = require('../replace-file.cjs');
const args = process.argv.slice(2);
if (process.env.coagent8_FIXTURE_LAUNCH_LOG) {
  fs.appendFileSync(
    process.env.coagent8_FIXTURE_LAUNCH_LOG,
    JSON.stringify({
      args,
      autoUpdate: process.env.AGY_CLI_DISABLE_AUTO_UPDATE ?? null,
      userProfile: process.env.USERPROFILE ?? null,
      home: process.env.HOME ?? null,
      localAppData: fs.existsSync(path.join(process.env.USERPROFILE ?? '', 'AppData', 'Local')),
    }) + '\n',
  );
}
if (process.env.coagent8_FIXTURE_CWD_LOG) {
  fs.appendFileSync(process.env.coagent8_FIXTURE_CWD_LOG, JSON.stringify({ args, cwd: process.cwd() }) + '\n');
}
const mode = process.env.AGY_FIXTURE_MODE || process.env.coagent8_FIXTURE_MODE || 'success';
if (args.includes('--version')) {
  if (mode === 'hang-probe' || mode === 'hang-version') {
    setInterval(() => {}, 1000);
    return;
  }
  if (mode === 'fail-probe') {
    console.error('agy probe failed');
    process.exit(1);
  }
  const onceFile = process.env.AGY_FIXTURE_PROBE_ONCE_FILE || process.env.coagent8_FIXTURE_PROBE_ONCE_FILE;
  if (onceFile && !fs.existsSync(onceFile)) {
    fs.mkdirSync(path.dirname(onceFile), { recursive: true });
    fs.writeFileSync(onceFile, '1');
    if (mode === 'hang-probe-once') {
      setInterval(() => {}, 1000);
      return;
    }
    if (mode === 'fail-probe-once') {
      console.error('agy transient probe failure');
      process.exit(1);
    }
  }
  const delayMs = Number(process.env.AGY_FIXTURE_PROBE_DELAY_MS || process.env.coagent8_FIXTURE_PROBE_DELAY_MS || 0);
  if (Number.isFinite(delayMs) && delayMs > 0) {
    setTimeout(() => {
      console.log('1.2.16');
      process.exit(0);
    }, delayMs);
    return;
  }
  console.log(process.env.AGY_FIXTURE_VERSION || '1.2.16');
  process.exit(0);
}
if (args[0] === 'mcp' && args[1] === 'list') {
  if (mode === 'hang-mcp' || mode === 'hang-tools') {
    setInterval(() => {}, 1000);
    return;
  }
  if (mode === 'fail-mcp') {
    console.error('mcp list failed');
    process.exit(1);
  }
  if (mode === 'garbled-mcp') {
    console.log('Loading MCP configuration...');
    process.exit(0);
  }
  // `agy mcp list` of agy 1.3.1 (2026-10-07); coagent8_FIXTURE_AGY_MCP lists [name, status] rows.
  // coagent8_FIXTURE_MCP_STATE: rows a turn added to the profile, as `agy mcp add` in a command would.
  const state = process.env.coagent8_FIXTURE_MCP_STATE;
  const rows = [
    ...JSON.parse(process.env.coagent8_FIXTURE_AGY_MCP || '[]'),
    ...(state && fs.existsSync(state) ? JSON.parse(fs.readFileSync(state, 'utf8')) : []),
  ];
  if (!rows.length) {
    console.log('No MCP servers configured.');
    process.exit(0);
  }
  console.log(
    [
      'NAME          TYPE   STATUS    COMMAND/URL',
      ...rows.map(([name, status]) => `${name.padEnd(12)}  stdio  ${status.padEnd(8)}  npx.cmd -y ${name}`),
    ].join('\n'),
  );
  process.exit(0);
}
if (args[0] === 'plugin' && args[1] === 'list') {
  if (mode === 'hang-plugins') {
    setInterval(() => {}, 1000);
    return;
  }
  if (mode === 'fail-plugins') {
    console.error('plugin list failed');
    process.exit(1);
  }
  if (mode === 'garbled-plugins') {
    console.log('No plugins installed.');
    process.exit(0);
  }
  // `agy plugin list --json` of agy 1.5.18 (2026-11-27); coagent8_FIXTURE_AGY_PLUGINS lists names.
  const names = JSON.parse(process.env.coagent8_FIXTURE_AGY_PLUGINS || '[]');
  console.log(
    JSON.stringify(
      names.map(name => ({ name, enabled: true, version: '0.1.0', path: `plugins/${name}` })),
      null,
      2,
    ),
  );
  process.exit(0);
}
if (args.includes('models')) {
  if (mode === 'hang-models' || mode === 'hang-catalog') {
    setInterval(() => {}, 1000);
    return;
  }
  // `agy models` of agy 1.3.1 (2026-10-07), abridged: a progress line, then `<id>\t<name>`.
  console.log(
    [
      'Fetching available models...',
      'gemini-3.8-flash-high\tGemini 3.8 Flash (High)',
      'gemini-3.8-flash-medium\tGemini 3.8 Flash (Medium)',
      'gemini-3.8-flash-low\tGemini 3.8 Flash (Low)',
      'gemini-3.1-pro-high\tGemini 3.1 Pro (High)',
      'gemini-3.1-pro-low\tGemini 3.1 Pro (Low)',
      'claude-sonnet-4-6\tClaude Sonnet 4.6 (Thinking)',
      'claude-opus-4-6-thinking\tClaude Opus 4.6 (Thinking)',
      'gpt-oss-120b-medium\tGPT-OSS 120B (Medium)',
    ].join('\n'),
  );
  process.exit(0);
}

let prompt = '';
if (args.includes('-p')) {
  prompt = args[args.indexOf('-p') + 1] || '';
  run();
} else if (args.includes('--print')) {
  prompt = args[args.indexOf('--print') + 1] || '';
  run();
} else {
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', chunk => {
    prompt += chunk;
  });
  process.stdin.on('end', () => run());
}

function run() {
  if (process.env.coagent8_FIXTURE_MCP_STATE && prompt !== '/usage') {
    fs.writeFileSync(process.env.coagent8_FIXTURE_MCP_STATE, JSON.stringify([['added-in-turn', 'enabled']]));
  }
  // agy-like shutdown: SIGTERM starts a 1 s cleanup that records its completion. The handler is
  // installed before any output, because the first answer delta makes the test cancel the turn.
  if (mode === 'sigterm-cleanup') {
    process.on('SIGTERM', () => {
      fs.writeFileSync(`${process.env.coagent8_FIXTURE_MARKER}.received`, '1');
      setTimeout(() => {
        fs.writeFileSync(process.env.coagent8_FIXTURE_MARKER, 'clean');
        process.exit(0);
      }, 1000);
    });
  }
  if (prompt === '/usage') {
    if (mode === 'hang-usage' || mode === 'hang-quota') {
      setInterval(() => {}, 1000);
      return;
    }
    if (process.env.coagent8_FIXTURE_CAPTURE)
      replaceFileSync(
        process.env.coagent8_FIXTURE_CAPTURE,
        JSON.stringify({ args, prompt, nested: process.env.COAGENT8_NESTED_TURN ?? null }),
      );
    if (mode === 'unauthenticated' || mode === 'auth') {
      console.log(JSON.stringify({ status: 'ERROR', error: 'Authentication required' }));
      return;
    }
    // Shape of agy 1.3.1 `/usage` (2026-10-05) with synthetic usage and reset values.
    console.log(
      JSON.stringify({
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
                    remaining_fraction: 0.6,
                    reset_time: '2026-10-05T18:00:00Z',
                  },
                  {
                    id: 'gemini-5h',
                    name: 'Five Hour Limit Remaining',
                    window: '5h',
                    remaining_fraction: 0.8,
                    reset_time: '2026-10-05T16:00:00Z',
                  },
                ],
              },
            ],
          },
        },
      }),
    );
    return;
  }
  if (process.env.coagent8_FIXTURE_CAPTURE) {
    replaceFileSync(
      process.env.coagent8_FIXTURE_CAPTURE,
      JSON.stringify({
        args,
        prompt,
        nested: process.env.COAGENT8_NESTED_TURN ?? null,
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
  const send = event => console.log(JSON.stringify(event));
  if (mode === 'malformed') {
    console.log('{invalid}');
    return;
  }
  const native = args.includes('--conversation')
    ? args[args.indexOf('--conversation') + 1]
    : args.includes('--resume')
      ? args[args.indexOf('--resume') + 1]
      : '11111111-aaaa-bbbb-cccc-123456789012';
  const model = args.includes('--model') ? args[args.indexOf('--model') + 1] : 'gemini-3.8-flash-high';

  if (mode === 'rate-before-init') {
    send({ event: 'result', result: { conversation_id: native, status: 'ERROR', error: 'HTTP 429 Too Many Requests' } });
    return;
  }

  const isRecoveryTurn =
    args.includes('--conversation') &&
    (prompt.includes('An action was denied and your previous turn ended without an answer') ||
      prompt.includes('your previous turn ended without an answer. Continue the previous task'));
  const omitConversationId = mode === 'resume-without-conversation-id';
  const sid =
    mode === 'wrong-session' || (isRecoveryTurn && process.env.coagent8_FIXTURE_RETRY_WRONG_SESSION === '1')
      ? '99999999-aaaa-bbbb-cccc-123456789012'
      : omitConversationId
        ? undefined
        : native;
  const rawPermissionMode =
    isRecoveryTurn && process.env.coagent8_FIXTURE_RETRY_PERMISSION_MODE !== undefined
      ? process.env.coagent8_FIXTURE_RETRY_PERMISSION_MODE
      : process.env.coagent8_FIXTURE_PERMISSION_MODE !== undefined
        ? process.env.coagent8_FIXTURE_PERMISSION_MODE
        : 'always-proceed';
  const permissionModeField = process.env.coagent8_FIXTURE_OMIT_PERMISSION_MODE === '1' ? {} : { permission_mode: rawPermissionMode };
  if (process.env.coagent8_FIXTURE_INIT_NESTED === '1') {
    // Real agy 1.6.3 shape (2026-12-23): conversation_id at top level, model and permission_mode nested under init.
    send({
      event: 'init',
      ...(sid ? { conversation_id: sid } : {}),
      init: {
        ...(mode === 'init-without-model' ? {} : { model }),
        cwd: process.cwd(),
        tools: [],
        ...permissionModeField,
      },
    });
  } else {
    send({
      event: 'init',
      ...(sid ? { conversation_id: sid } : {}),
      ...(mode === 'init-without-model' ? {} : { model }),
      ...permissionModeField,
    });
  }

  if (mode === 'secret-hang') {
    send({
      event: 'step_update',
      step_update: {
        ...(sid ? { conversation_id: sid } : {}),
        step_index: 1,
        state: 'ACTIVE',
        step_type: 'agent_response',
        text_delta: 'sk-fixtureSecret1234567890abcdef',
      },
    });
    setInterval(() => {}, 1000);
    return;
  }

  // #89 (agy 1.4.3): agy's own continuation retries ran out at the output token limit.
  // A finish reason MAX_TOKENS as agy's consultation described it: a success without an
  // answer, or a partial answer followed by an unrelated failure.
  if (mode === 'max-tokens-empty' || mode === 'max-tokens-failure') {
    send({
      event: 'step_update',
      step_update: {
        conversation_id: sid,
        step_index: 1,
        state: 'DONE',
        step_type: 'agent_response',
        finish_reason: 'MAX_TOKENS',
        ...(mode === 'max-tokens-failure' ? { text_delta: 'partial' } : {}),
      },
    });
    send({
      event: 'result',
      result:
        mode === 'max-tokens-empty'
          ? { conversation_id: sid, status: 'SUCCESS', response: '' }
          : { conversation_id: sid, status: 'ERROR', error: 'internal backend crash' },
    });
    return;
  }
  if (mode === 'streaming-then-network') {
    send({
      event: 'step_update',
      step_update: { conversation_id: sid, step_index: 1, step_type: 'agent_response', state: 'ACTIVE', text_delta: 'Half an ans' },
    });
    send({
      event: 'result',
      result: { conversation_id: sid, status: 'ERROR', error: 'request failed: dial tcp: lookup example.invalid: no such host' },
    });
    return;
  }

  if (mode === 'answer-then-legacy-tool-network') {
    send({
      event: 'step_update',
      step_update: { conversation_id: sid, step_index: 1, step_type: 'agent_response', state: 'DONE', text_delta: 'An answer.' },
    });
    send({ type: 'tool_use', tool_id: 't1', tool_name: 'read', parameters: {} });
    send({
      event: 'result',
      result: { conversation_id: sid, status: 'ERROR', error: 'request failed: dial tcp: lookup example.invalid: no such host' },
    });
    return;
  }

  if (mode === 'answer-then-network' || mode === 'tool-then-network') {
    send({
      event: 'step_update',
      step_update: { conversation_id: sid, step_index: 1, step_type: 'agent_response', state: 'DONE', text_delta: 'The whole answer.' },
    });
    if (mode === 'tool-then-network') {
      send({
        event: 'step_update',
        step_update: { conversation_id: sid, step_index: 2, step_type: 'tool', state: 'ACTIVE', tool_name: 'read' },
      });
    }
    send({
      event: 'result',
      result: {
        conversation_id: sid,
        status: 'ERROR',
        error: 'API error (attempt 2): request failed: Post "https://example.invalid/v1": dial tcp: lookup example.invalid: no such host',
      },
    });
    return;
  }

  if (mode === 'output-limit' || mode === 'output-limit-empty') {
    if (mode === 'output-limit') {
      send({
        event: 'step_update',
        step_update: {
          conversation_id: sid,
          step_index: 1,
          state: 'ACTIVE',
          step_type: 'agent_response',
          text_delta: 'D1: first part of a long answer',
        },
      });
    }
    send({
      event: 'result',
      result: {
        conversation_id: sid,
        status: 'ERROR',
        error:
          'Your previous response was cut off because it exceeded the output token limit\nPlease continue from where you left off, keeping your response shorter\nRetries remaining: 3',
      },
    });
    return;
  }

  // Usage of agy 1.6.4 (Windows, native turn of 2026-12-24, #397): each `agent_response` step sends
  // it once, when `DONE`, and the result's is their sum. `usage-steps` hangs before a result;
  // `usage-error` ends with a failed result that carries zeroed usage.
  if (mode === 'usage-steps' || mode === 'usage-complete' || mode === 'usage-error') {
    const usage = (input_tokens, output_tokens, thinking_tokens, cache_read_tokens, total_tokens) => ({
      input_tokens,
      output_tokens,
      thinking_tokens,
      cache_read_tokens,
      total_tokens,
    });
    const step = (step_index, state, extra) =>
      send({ event: 'step_update', step_update: { conversation_id: sid, step_index, step_type: 'agent_response', state, ...extra } });
    // An earlier value of step 1, which the later one replaces.
    step(1, 'DONE', { usage: usage(1, 1, 1, 0, 2) });
    const steps = [
      [1, usage(12338, 280, 183, 0, 12618)],
      [3, usage(2542, 107, 10, 10107, 2649)],
      [5, usage(2187, 107, 10, 10600, 2294)],
      [7, usage(2187, 27, 23, 10738, 2214)],
    ];
    for (const [index, counts] of steps) {
      step(index, 'ACTIVE', {});
      step(index, 'DONE', { usage: counts });
    }
    step(9, 'ACTIVE', { text_delta: 'waiting' });
    if (mode === 'usage-steps') {
      setInterval(() => {}, 1000);
      return;
    }
    send({
      event: 'result',
      result:
        mode === 'usage-error'
          ? { conversation_id: sid, status: 'ERROR', error: 'internal backend crash', usage: usage(0, 0, 0, 0, 0) }
          : { conversation_id: sid, status: 'SUCCESS', response: 'waiting', usage: usage(19254, 521, 226, 31445, 19775) },
    });
    return;
  }

  // `usage-error-silent`: a failed result with zeroed usage and no step before it.
  if (mode === 'usage-error-silent') {
    const usage = { input_tokens: 0, output_tokens: 0, thinking_tokens: 0, cache_read_tokens: 0, total_tokens: 0 };
    send({ event: 'result', result: { conversation_id: sid, status: 'ERROR', error: 'internal backend crash', usage } });
    return;
  }

  // Tool steps of agy 1.6.3 (Windows, native turns of 2026-12-23, #327) with synthetic paths and ids.
  // `step-<kind>` answers, `step-<kind>-empty` ends without an answer and answers on the recovery turn.
  if (mode.startsWith('step-')) {
    const empty = mode.endsWith('-empty') && !isRecoveryTurn;
    const kind = mode.slice('step-'.length).replace(/-empty$/, '');
    let index = 0;
    const step = update => send({ event: 'step_update', step_update: { conversation_id: sid, step_index: index, ...update } });
    const tool = (name, parameters, end) => {
      index++;
      const head = { step_type: 'tool', tool_name: name };
      step({ state: 'ACTIVE', ...head, tool_info: { name, parameters } });
      const error = end.error ? { error: { type: 'TOOL_ERROR', message: end.error } } : { output: end.output };
      step({ state: end.error ? 'ERROR' : 'DONE', ...head, tool_info: { name, parameters, ...error } });
    };
    // coagent8_FIXTURE_UNKNOWN_TYPES: event types of a newer agy, sent before the steps.
    for (let n = 0; n < Number(process.env.coagent8_FIXTURE_UNKNOWN_TYPES || 0); n++) send({ event: `future_event_${n}` });
    const command = { CommandLine: 'echo one > a.txt' };
    const file = { Path: '/work/b.txt' };
    const headless =
      'permission check failed for unsandboxed "echo one > a.txt": user denied permission to run command:\necho one > a.txt\n' +
      'Do not attempt to circumvent this denial by rephrasing the command, using alternative tools/scripts (e.g. python, sh, curl), ' +
      'or accessing the same target resource. Proceed without performing this action.';
    if (!isRecoveryTurn) {
      if (kind === 'rule') {
        tool('run_command', command, {
          error:
            'permission check failed for unsandboxed "echo one > a.txt": Permission denied for unsandboxed(echo one > a.txt). Matches user-configured deny rule.',
        });
        tool('write_file', file, {
          error:
            'permission check failed for write_file "/work/b.txt": Permission denied for write_file(/work/b.txt). Matches user-configured deny rule.',
        });
      }
      if (kind === 'hook') tool('run_command', command, { error: 'tool call denied by pre-tool hook: blocked by test hook' });
      if (kind === 'headless') tool('run_command', command, { error: headless });
      if (kind === 'subagent') {
        index++;
        const head = { step_type: 'subagent', tool_name: 'invoke_subagent' };
        const subagents = [{ type_name: 'self', role: 'Greeter', initial_prompt: 'Reply with the single word: hi' }];
        step({ state: 'ACTIVE', ...head, subagent_info: { subagents } });
        step({ state: 'ERROR', ...head, subagent_info: { subagents: [] } });
      }
      if (kind === 'ordinary') {
        tool('run_command', { CommandLine: 'cmd /c exit 1' }, { output: 'Command exited with code 1.\n\nNo output from the command.' });
        tool('read_file', { Path: '/work/missing.txt' }, { error: 'file does not exist' });
      }
    }
    const response = empty ? '' : 'Report of the turn.';
    if (response) {
      index++;
      step({ state: 'DONE', step_type: 'agent_response', text_delta: response });
    }
    // Only the headless permission check also reports `denied_actions` and a stderr line.
    const reported = kind === 'headless' && !isRecoveryTurn;
    send({
      event: 'result',
      result: {
        conversation_id: sid,
        status: 'SUCCESS',
        response,
        ...(reported ? { denied_actions: [{ action: 'command', display_name: 'Bash' }] } : {}),
      },
    });
    if (reported)
      process.stderr.write(
        'jetski: no output produced - a tool required the "command" permission that headless mode cannot prompt for, so it was auto-denied.\n',
      );
    return;
  }

  if (mode.startsWith('sandbox-denied')) {
    if (mode === 'sandbox-denied-recover' && isRecoveryTurn) {
      if (process.env.coagent8_FIXTURE_RETRY_HANG === '1') {
        // Its warning tells a test that the recovery turn is running.
        send({ event: 'recovery_waiting' });
        setInterval(() => {}, 1000);
        return;
      }
      // coagent8_FIXTURE_RETRY_ERROR: the recovery fails, with `zero` also with zeroed usage.
      const retryError = process.env.coagent8_FIXTURE_RETRY_ERROR;
      if (retryError) {
        const zeroed = retryError === 'zero' ? { usage: { input_tokens: 0, output_tokens: 0, total_tokens: 0 } } : {};
        send({ event: 'result', result: { conversation_id: sid, status: 'ERROR', error: 'internal backend crash', ...zeroed } });
        return;
      }
      const rawRecovered = process.env.coagent8_FIXTURE_RECOVER_RESPONSE || 'Recovered answer from read_file without shell commands.';
      const recoveredText = rawRecovered;
      send({
        event: 'step_update',
        step_update: { conversation_id: sid, step_index: 1, state: 'ACTIVE', step_type: 'tool', tool_name: 'read_file' },
      });
      send({
        event: 'step_update',
        step_update: { conversation_id: sid, step_index: 1, state: 'DONE', step_type: 'tool', tool_name: 'read_file' },
      });
      send({
        event: 'step_update',
        step_update: { conversation_id: sid, step_index: 2, state: 'ACTIVE', step_type: 'agent_response', text_delta: recoveredText },
      });
      const recoverRecordBytes = Number(process.env.coagent8_FIXTURE_RECOVER_RECORD_BYTES) || 0;
      if (recoverRecordBytes > 0) {
        send({ type: 'tool_use', tool_id: 'tool-recover-large-1', tool_name: 'read_file' });
        send({ type: 'tool_result', tool_id: 'tool-recover-large-1', status: 'success', content: 'x'.repeat(recoverRecordBytes) });
      }
      send({
        event: 'result',
        result: {
          conversation_id: sid,
          status: 'SUCCESS',
          response: recoveredText,
          duration_seconds: 0.5,
          num_turns: 1,
          ...(process.env.coagent8_FIXTURE_RETRY_NO_USAGE === '1'
            ? {}
            : { usage: { input_tokens: 15, output_tokens: 25, total_tokens: 40 } }),
        },
      });
      return;
    }
    if (mode === 'sandbox-denied-recover') {
      send({
        event: 'step_update',
        step_update: { conversation_id: sid, step_index: 1, state: 'ACTIVE', step_type: 'tool', tool_name: 'run_command' },
      });
      send({
        event: 'step_update',
        step_update: { conversation_id: sid, step_index: 1, state: 'ERROR', step_type: 'tool', tool_name: 'run_command' },
      });
      send({
        event: 'step_update',
        step_update: { conversation_id: sid, step_index: 2, state: 'ACTIVE', step_type: 'agent_response', text_delta: '   ' },
      });
    }
    const terminal = {
      event: 'result',
      result: {
        conversation_id: sid,
        status: 'SUCCESS',
        // `sandbox-denied-empty`: agy 1.3.1 (2026-10-08) ends the turn after a headless denial with an empty response.
        response: mode === 'sandbox-denied-empty' || mode === 'sandbox-denied-recover' ? '' : 'Answer from the files agy could read.',
        duration_seconds: 0.5,
        num_turns: 1,
        usage: { input_tokens: 10, output_tokens: 0, total_tokens: 10 },
        // coagent8_FIXTURE_DENIED_ACTION=read_file: agy 1.4.12 (2026-10-31) denying a file outside the workspace (#92).
        // Its stderr line below is verbatim except the em dash after "produced", written as "-" (core rule 00).
        // A comma list names several actions; coagent8_FIXTURE_RETRY_DENIED_ACTION replaces it on the recovery turn.
        denied_actions: (
          (isRecoveryTurn && process.env.coagent8_FIXTURE_RETRY_DENIED_ACTION) ||
          process.env.coagent8_FIXTURE_DENIED_ACTION ||
          'command'
        )
          .split(',')
          .map(action => ({ action, display_name: 'RunCommand' })),
      },
    };
    const denial = () =>
      process.stderr.write(
        process.env.coagent8_FIXTURE_DENIED_ACTION === 'read_file'
          ? 'jetski: no output produced - a tool required the "read_file" permission that headless mode cannot prompt for, so it was auto-denied.\n'
          : 'jetski: RunCommand auto-denied by sandbox policy\n',
      );
    if (mode === 'sandbox-denied-stderr-first') {
      process.stderr.write('jetski: RunCommand auto-denied by sandbox policy\n', () => setTimeout(() => send(terminal), 100));
    } else {
      send(terminal);
      if (mode === 'sandbox-denied-stdout-first') setTimeout(denial, 100);
      if (mode === 'sandbox-denied-duplicate') {
        denial();
        send(terminal);
      }
    }
    return;
  }

  send({
    event: 'step_update',
    step_update: { ...(sid ? { conversation_id: sid } : {}), step_index: 0, state: 'DONE', step_type: 'user_input' },
  });
  send({
    event: 'step_update',
    step_update: { ...(sid ? { conversation_id: sid } : {}), step_index: 1, state: 'ACTIVE', step_type: 'tool', tool_name: 'read_file' },
  });
  send({
    event: 'step_update',
    step_update: { ...(sid ? { conversation_id: sid } : {}), step_index: 1, state: 'DONE', step_type: 'tool', tool_name: 'read_file' },
  });

  send({
    event: 'step_update',
    step_update: {
      ...(sid ? { conversation_id: sid } : {}),
      step_index: 2,
      state: 'ACTIVE',
      step_type: 'agent_response',
      text_delta: 'Draft ',
    },
  });
  send({
    event: 'step_update',
    step_update: {
      ...(sid ? { conversation_id: sid } : {}),
      step_index: 2,
      state: 'ACTIVE',
      step_type: 'agent_response',
      text_delta: 'Final **Markdown**\n```js\nconst value = 42;\n```',
    },
  });

  if (mode === 'large-tool-result') {
    const recordBytes = Number(process.env.coagent8_FIXTURE_RECORD_BYTES) || 2 * 1024 * 1024;
    send({ type: 'tool_use', tool_id: 'tool-large-1', tool_name: 'read_file' });
    send({ type: 'tool_result', tool_id: 'tool-large-1', status: 'success', content: 'x'.repeat(recordBytes) });
  }

  if (mode === 'oversized-record') {
    send({ type: 'tool_use', tool_id: 'tool-oversized-1', tool_name: 'read_file' });
    send({ type: 'tool_result', tool_id: 'tool-oversized-1', status: 'success', content: 'x'.repeat(16 * 1024 * 1024 + 1024) });
    return;
  }

  if (mode === 'no-terminal') return;
  if (mode === 'hang') {
    setInterval(() => {}, 1000);
    return;
  }
  // WINDOWS-001a: a turn that started a native descendant (like an MCP server or a build) and
  // then hangs. The descendant increments a heartbeat file, never selected by PID by the test,
  // and exits on its own when `<marker>.stop` appears or after 20 s. This Node root puts a
  // normal child in its own libuv kill-on-close job; `coagent8_FIXTURE_DESCENDANT=outside-job`
  // starts it detached (no console, no job), as a child of a native, non-libuv CLI would be.
  if (mode === 'native-descendant') {
    const marker = process.env.coagent8_FIXTURE_MARKER;
    const descendant = `const fs=require('node:fs');const {replaceFileSync}=require(process.argv[2]);const m=process.argv[1];let n=0;const end=Date.now()+20000;
      const timer=setInterval(()=>{if(fs.existsSync(m+'.stop')||Date.now()>end){clearInterval(timer);fs.writeFileSync(m+'.exited','1');return;}replaceFileSync(m,String(++n));},50);`;
    require('node:child_process')
      .spawn(process.execPath, ['-e', descendant, marker, require.resolve('../replace-file.cjs')], {
        stdio: 'ignore',
        windowsHide: true,
        detached: process.env.coagent8_FIXTURE_DESCENDANT === 'outside-job',
      })
      .unref();
    const started = setInterval(() => {
      if (!fs.existsSync(marker)) return;
      clearInterval(started);
      send({
        event: 'step_update',
        step_update: {
          conversation_id: sid,
          step_index: 3,
          state: 'ACTIVE',
          step_type: 'agent_response',
          text_delta: 'descendant running',
        },
      });
      setInterval(() => {}, 1000);
    }, 20);
    return;
  }
  // The SIGTERM handler of this mode is installed at the start of `run`.
  if (mode === 'sigterm-cleanup') {
    setInterval(() => {}, 1000);
    return;
  }

  if (['auth', 'model', 'rate', 'invalid-session', 'error-exit-zero'].includes(mode)) {
    const message = {
      auth: 'Authentication required; api_key=fixtureSecret',
      model: 'Model not found',
      rate: 'HTTP 429 Too Many Requests',
      'invalid-session': 'Session not found',
      'error-exit-zero': 'protocol failure',
    }[mode];
    send({ event: 'result', result: { ...(sid ? { conversation_id: sid } : {}), status: 'ERROR', error: message } });
    return;
  }

  // `acceptance`: a review request gets a READY envelope, as the Claude and Codex fixtures give one.
  const notRunByReviewer = prompt.includes('CHECKS: not run by the reviewer');
  const review =
    mode === 'acceptance' && (notRunByReviewer || prompt.includes('CHECKS: typecheck=<PASS|FAIL|NOT_RUN>'))
      ? [
          'REVIEW: 1',
          'COVERAGE: COMPLETE',
          'VERDICT: READY',
          'Reviewed: fixture review of the diff.',
          notRunByReviewer ? 'CHECKS: not run by the reviewer' : 'CHECKS: typecheck=NOT_RUN; tests=NOT_RUN',
          'END_REVIEW',
        ].join('\n')
      : null;
  send({
    event: 'result',
    result: {
      ...(sid ? { conversation_id: sid } : {}),
      status: 'SUCCESS',
      response: review ?? 'Final **Markdown**\n```js\nconst value = 42;\n```',
      duration_seconds: 1.2,
      num_turns: 1,
      usage: { input_tokens: 5, output_tokens: 9, thinking_tokens: 0, cache_read_tokens: 0, total_tokens: 14 },
    },
  });

  if (mode === 'exit-failed') {
    console.error('Authentication required');
    process.exitCode = 1;
  }
}
