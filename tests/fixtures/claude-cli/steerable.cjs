// A Claude Code process that takes user messages while a turn runs, in the order of events recorded with
// 2.1.358 on 2026-12-29 (recordings/steered-*.jsonl; 2.1.289 sends the same). CLAUDE_FIXTURE_STEER says where
// the first turn is held while the file CLAUDE_FIXTURE_HOLD exists, or how the CLI treats a message:
// `tool`: held in a tool call; a message is taken with the next model request.
// `stream`: held while the answer streams; a message gets a turn of its own after the result.
// `duplicate`: like `stream`, but the first result comes twice while the message waits.
// `blocked`: like `stream`, but a hook blocks the message at the start of its own turn.
// `fail`: like `tool`, but the next model request fails.
// `drop`: like `tool`, but a hook drops the message without a word.
// `exit`: like `tool`, but the process ends with code 1 on the first message.
// `no-cancel`: like `tool` in a CLI that cannot drop waiting messages; `no-replay`: in one that repeats none.
// CLAUDE_FIXTURE_HOLD_START holds the CLI between taking a message and the `init` of its turn, as a slow hook does.
// CLAUDE_FIXTURE_HOLD_FURTHER holds the turn of a message in the same way. Each process logs its start and
// each model request with the user texts that are new in it to CLAUDE_FIXTURE_LOG.
const fs = require('node:fs');

exports.run = ({ env, valueOf, sessionId }) => {
  const mode = env.CLAUDE_FIXTURE_STEER;
  const streams = ['stream', 'duplicate', 'blocked'].includes(mode);
  const send = event => process.stdout.write(JSON.stringify({ ...event, session_id: sessionId }) + '\n');
  const log = entry => env.CLAUDE_FIXTURE_LOG && fs.appendFileSync(env.CLAUDE_FIXTURE_LOG, JSON.stringify(entry) + '\n');
  const lifecycle = (message, state) => message.uuid && send({ type: 'command_lifecycle', command_uuid: message.uuid, state });
  const textOf = message => message.message.content;
  const replays = process.argv.includes('--replay-user-messages') && mode !== 'no-replay';
  const replay = message => replays && message.uuid && send({ type: 'user', message: message.message, uuid: message.uuid, isReplay: true });
  let waiting = [];
  let turns = 0;
  let requests = 0;
  let abort = null;
  let eof = false;
  log({ start: process.pid, resumed: valueOf('--resume') ?? null, argv: process.argv.slice(2) });

  async function held(file, started) {
    if (!file || !fs.existsSync(file)) return;
    if (started) fs.writeFileSync(started, '');
    while (fs.existsSync(file) && !abort?.requested) await new Promise(resolve => setTimeout(resolve, 10));
  }
  function request(messages) {
    log({ request: ++requests, texts: messages.map(textOf) });
    return `msg_steer_${process.pid}_${requests}`;
  }
  const stream = event => send({ type: 'stream_event', event, parent_tool_use_id: null });
  const usage = output => ({ input_tokens: 10, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: output });

  async function turn(messages) {
    const index = turns++;
    const answered = [...messages];
    let calls = 0;
    abort = { requested: false };
    const result = fields =>
      send({
        type: 'result',
        num_turns: calls,
        result_index: index,
        usage: usage(calls * 5),
        user_message_uuids: answered.map(message => message.uuid).filter(Boolean),
        ...fields,
      });
    const interrupted = () => {
      send({ type: 'user', message: { role: 'user', content: [{ type: 'text', text: '[Request interrupted by user]' }] } });
      result({ subtype: 'error_during_execution', is_error: true, terminal_reason: 'aborted_streaming', stop_reason: null, errors: [] });
      process.exitCode = 1;
    };
    if (index > 0) await held(env.CLAUDE_FIXTURE_HOLD_START, env.CLAUDE_FIXTURE_STARTED_START);
    for (const message of messages) lifecycle(message, 'started');
    send({
      type: 'system',
      subtype: 'init',
      tools: valueOf('--tools').split(','),
      mcp_servers: [],
      model: 'claude-haiku-4-5-20251001',
      permissionMode: 'dontAsk',
      capabilities: ['interrupt_receipt_v1', ...(mode === 'no-cancel' ? [] : ['interrupt_cancel_queued_v1'])],
    });
    // Neither case repeats the message, but the result lists it.
    if (abort.requested) return interrupted();
    if (mode === 'blocked' && index > 0)
      return result({ subtype: 'success', is_error: false, result: 'UserPromptSubmit operation blocked by hook', stop_reason: null });
    send({ type: 'system', subtype: 'status', status: 'requesting' });
    let id = request(messages);
    calls++;
    messages.forEach(replay);
    stream({ type: 'message_start', message: { id, usage: usage(1) } });
    let text = `ANSWER ${textOf(messages.at(-1)).split('\n').at(-1)}`;
    if (index === 0 && !streams) {
      const tool = { type: 'tool_use', id: `toolu_${process.pid}`, name: 'Bash', input: { command: 'sleep 5' } };
      send({ type: 'assistant', message: { id, role: 'assistant', content: [tool] } });
      await held(env.CLAUDE_FIXTURE_HOLD, env.CLAUDE_FIXTURE_STARTED);
      if (abort.requested) return interrupted();
      send({
        type: 'user',
        message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: tool.id, content: '', is_error: false }] },
      });
      const taken = mode === 'drop' ? [] : waiting;
      waiting = [];
      for (const message of taken) replay(message);
      for (const message of taken) lifecycle(message, 'started');
      answered.push(...taken);
      send({ type: 'system', subtype: 'status', status: 'requesting' });
      id = request(taken);
      calls++;
      if (mode === 'fail') {
        const failure = 'API Error: 400 fixture failure';
        // The error comes from a request of its own, so a message sent meanwhile waits for the next turn.
        await held(env.CLAUDE_FIXTURE_HOLD_FAILURE, env.CLAUDE_FIXTURE_FAILING);
        send({
          type: 'assistant',
          is_api_error_message: true,
          message: { id, role: 'assistant', content: [{ type: 'text', text: failure }] },
        });
        result({ subtype: 'success', is_error: true, api_error_status: 400, result: failure, terminal_reason: 'api_error' });
        return;
      }
      stream({ type: 'message_start', message: { id, usage: usage(1) } });
      if (taken.length) text = `ANSWER with ${taken.map(textOf).join(' and ')}`;
    }
    stream({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: text.slice(0, 8) } });
    if (index === 0 && streams) await held(env.CLAUDE_FIXTURE_HOLD, env.CLAUDE_FIXTURE_STARTED);
    if (index > 0) await held(env.CLAUDE_FIXTURE_HOLD_FURTHER, env.CLAUDE_FIXTURE_STARTED_FURTHER);
    if (abort.requested) return interrupted();
    stream({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: text.slice(8) } });
    send({ type: 'assistant', message: { id, role: 'assistant', content: [{ type: 'text', text }] } });
    const success = { subtype: 'success', is_error: false, result: text, stop_reason: 'end_turn', terminal_reason: 'completed' };
    result(success);
    if (index === 0 && mode === 'duplicate') result(success);
    for (const message of answered) lifecycle(message, 'completed');
  }
  let running = false;
  async function work() {
    if (running) return;
    running = true;
    while (waiting.length) {
      const next = waiting;
      waiting = [];
      await turn(next);
    }
    running = false;
    abort = null;
    if (eof) process.stdin.destroy();
  }

  let pending = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', chunk => {
    pending += chunk;
    for (let end; (end = pending.indexOf('\n')) >= 0; pending = pending.slice(end + 1)) {
      const record = JSON.parse(pending.slice(0, end));
      if (record.type === 'user') {
        log({ stdin: record });
        if (running && mode === 'exit') process.exit(1);
        lifecycle(record, 'queued');
        waiting.push(record);
        void work();
      } else if (record.request?.subtype === 'interrupt') {
        log({ interrupt: record.request });
        if (env.CLAUDE_FIXTURE_IGNORE_INTERRUPT === '1') continue;
        const dropped = record.request.cancel_queued && mode !== 'no-cancel' ? waiting : [];
        waiting = waiting.filter(message => !dropped.includes(message));
        for (const message of dropped) lifecycle(message, 'cancelled');
        const uuids = messages => messages.map(message => message.uuid).filter(Boolean);
        const response = { still_queued: uuids(waiting), cancelled: uuids(dropped) };
        send({ type: 'control_response', response: { subtype: 'success', request_id: record.request_id, response } });
        if (abort) abort.requested = true;
      }
    }
  });
  process.stdin.on('end', () => {
    eof = true;
    log({ eof: true });
  });
};
