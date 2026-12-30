require('../helpers/open-state.cjs');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent8-tools-surface-'));
process.env.coagent8_DIR = tempDir;

const {
  createToolDefinitions,
  getCoreCanonicalTools,
  getLegacyAliasTools,
  getAllCallableToolDefinitions,
  createServer,
} = require('../../src/mcp/server.ts');
const { CORE_CANONICAL_TOOL_NAMES } = require('../../src/mcp/constants.ts');
const { LEGACY_ALIASES, handleLegacyAlias } = require('../../src/mcp/tools/legacy.ts');
const { handleRun, runToolDefinition } = require('../../src/mcp/tools/run.tool.ts');
const { createSession } = require('../../src/sessions/session.ts');
const { readResult } = require('../helpers/result.cjs');
const { awaitBeforeCallSettles } = require('../helpers/wait.cjs');

test.after(() => fs.rmSync(tempDir, { recursive: true, force: true }));

test('SURFACE-001: core canonical tools interface defines exactly 6 canonical tools', () => {
  const coreTools = getCoreCanonicalTools();
  assert.equal(coreTools.length, 6, 'Must define exactly 6 core canonical tools (delegate, DELEGATE-001w)');
  const names = coreTools.map(t => t.name).sort();
  assert.deepEqual(names, ['consult', 'delegate', 'doctor', 'issue', 'review', 'session']);
  assert.deepEqual([...CORE_CANONICAL_TOOL_NAMES].sort(), names);
});

test('SURFACE-001: legacy aliases define analyze, debug, implement with deprecation notice', () => {
  const legacyTools = getLegacyAliasTools();
  assert.equal(legacyTools.length, 3);
  const names = legacyTools.map(t => t.name).sort();
  assert.deepEqual(names, ['analyze', 'debug', 'implement']);
  assert.deepEqual(Object.keys(LEGACY_ALIASES).sort(), names);

  for (const tool of legacyTools) {
    assert.ok(
      tool.description.includes('[Deprecated: Use consult with task_type='),
      `Tool ${tool.name} must have deprecation notice in description`,
    );
  }
});

test('SURFACE-001: consult inputSchema supports optional task_type and context_files', () => {
  const tools = createToolDefinitions();
  const consult = tools.find(t => t.name === 'consult');
  assert.ok(consult, 'consult tool must be present');

  const schema = consult.inputSchema;
  assert.ok(schema.properties.task_type, 'task_type property must exist');
  assert.deepEqual(schema.properties.task_type.enum, ['architecture', 'debug', 'implementation']);
  assert.ok(schema.properties.context_files, 'context_files property must exist');
  assert.deepEqual(schema.required, ['task']);
});

test('parameters with one meaning have one name, type and text in consult, review and delegate (#505)', () => {
  const { POINTER_MIN_SAVING, SEE_CONSULT } = require('../../src/mcp/schema.ts');
  const definitions = createToolDefinitions();
  const tools = ['consult', 'review', 'delegate'].map(name => definitions.find(t => t.name === name));
  const names = new Set(tools.flatMap(tool => Object.keys(tool.inputSchema.properties)));
  // The request, and who runs the commands when, are said per role.
  const saidPerRole = ['task', 'checks'];
  const shared = [];
  for (const name of names) {
    const having = tools.filter(tool => Object.hasOwn(tool.inputSchema.properties, name));
    if (having.length < 2) continue;
    if (having.length === 3) shared.push(name);
    const [first, ...others] = having.map(tool => tool.inputSchema.properties[name]);
    const { description: fullText, ...shape } = first;
    assert.ok(fullText, `${name} is described`);
    for (const { description, ...otherShape } of others) {
      assert.deepEqual(otherShape, shape, `${name} has one type, enum and bounds`);
      if (saidPerRole.includes(name)) assert.ok(description, `${name} is described for each role`);
      else if (fullText.length - SEE_CONSULT.length < POINTER_MIN_SAVING) assert.equal(description, fullText, `${name} is short`);
      else assert.equal(description, SEE_CONSULT, `${name} has its text once, on consult`);
    }
  }
  assert.deepEqual(shared.sort(), [
    'backend',
    'mode',
    'model',
    'output_price_below',
    'parent_task',
    'reasoning_effort',
    'request_id',
    'root_handle',
    'session_handle',
    'task',
    'timeout_ms',
    'workspace_path',
  ]);
  // A client that loads review or delegate without consult still learns what these mean.
  const inFull = tool => shared.filter(name => ![SEE_CONSULT, undefined].includes(tool.inputSchema.properties[name].description));
  for (const tool of tools.slice(1)) {
    assert.deepEqual(inFull(tool), ['parent_task', 'root_handle', 'session_handle', 'task', 'workspace_path'], tool.name);
  }
  const own = tool => Object.keys(tool.inputSchema.properties).filter(name => !shared.includes(name));
  assert.deepEqual(tools.map(own), [
    ['task_type', 'context_files', 'specific_questions'],
    ['target', 'checks', 'reviewer_checks'],
    ['scope', 'checks', 'loop'],
  ]);
  assert.deepEqual(
    tools.map(tool => tool.inputSchema.required),
    [['task'], undefined, ['task']],
  );
});

test('the default mode comes from the role and is stated in the description of its tool (#505)', () => {
  const { DEFAULT_MODES } = require('../../src/execution/task.ts');
  const { resolveExecutionMode } = require('../../src/mcp/tools/async-task.ts');
  assert.deepEqual(DEFAULT_MODES, { consult: 'async', review: 'async', delegate: 'async' });
  for (const [role, mode] of Object.entries(DEFAULT_MODES)) {
    const tool = createToolDefinitions().find(t => t.name === role);
    assert.ok(tool.description.includes(`Mode ${mode} (default)`), tool.description);
    assert.doesNotMatch(tool.inputSchema.properties.mode.description, /default/);
    assert.equal(resolveExecutionMode(undefined, role), mode);
    for (const given of ['sync', 'async']) assert.equal(resolveExecutionMode(given, role), given);
    assert.throws(() => resolveExecutionMode('auto', role), { code: 'INPUT_LIMIT' });
  }
});

test('no tool claims to be read-only: every turn runs on the host and nothing enforces it (#505)', () => {
  for (const tool of [...createToolDefinitions(), ...getAllCallableToolDefinitions()]) {
    assert.notEqual(tool.annotations?.readOnlyHint, true, tool.name);
  }
});

test('SURFACE-001: debug inputSchema does not expose phantom context_files property', () => {
  const tools = getAllCallableToolDefinitions();
  const debug = tools.find(t => t.name === 'debug');
  assert.ok(debug, 'debug tool must be present');
  assert.equal(debug.inputSchema.properties.context_files, undefined, 'debug schema must not contain phantom context_files');
  assert.ok(debug.inputSchema.properties.file_paths, 'debug schema must contain file_paths');
});

test('SURFACE-001: run tool inputSchema supports both canonical and legacy actions', () => {
  const actions = runToolDefinition.inputSchema.properties.action.enum;
  assert.deepEqual(actions, ['consult', 'review', 'issue', 'analyze', 'debug', 'implement']);
  assert.ok(runToolDefinition.inputSchema.properties.task_type, 'run gateway must accept task_type');
});

test('SURFACE-001: run gateway validates required parameters per action', async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent8-surface-'));
  try {
    // consult requires proposal
    await assert.rejects(async () => handleRun({ action: 'consult' }, tempDir), /proposal must be a non-empty string for action "consult"/);

    // analyze requires task
    await assert.rejects(async () => handleRun({ action: 'analyze' }, tempDir), /task must be a non-empty string for action "analyze"/);

    // debug requires error_message
    await assert.rejects(
      async () => handleRun({ action: 'debug' }, tempDir),
      /error_message must be a non-empty string for action "debug"/,
    );

    // implement requires specification
    await assert.rejects(
      async () => handleRun({ action: 'implement' }, tempDir),
      /specification must be a non-empty string for action "implement"/,
    );

    // unknown action throws
    await assert.rejects(async () => handleRun({ action: 'unknown_action' }, tempDir), /Unknown action "unknown_action"/);
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('SURFACE-001: direct legacy handlers validate required parameters', async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent8-surface-direct-'));
  try {
    for (const [name, input] of [
      ['analyze', 'task'],
      ['debug', 'error_message'],
      ['implement', 'specification'],
    ]) {
      await assert.rejects(handleLegacyAlias(name, { [input]: ' ' }, tempDir), {
        code: 'INPUT_LIMIT',
        message: `Validation Error: ${input} must be a non-empty string.`,
      });
    }
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('canonical profile advertises exactly the 6 core tools, without the callable legacy aliases', () => {
  const tools = createToolDefinitions();

  assert.equal(tools.length, 6, 'Default canonical profile must advertise exactly 6 tools');
  const names = tools.map(t => t.name).sort();
  assert.deepEqual(
    names,
    ['consult', 'delegate', 'doctor', 'issue', 'review', 'session'],
    'Canonical tools must match the 6 unprefixed names',
  );
  for (const tool of tools) assert.equal(tool.icons, undefined, `${tool.name} carries no copy of the server icon`);

  // Verify none have double prefixes
  for (const name of names) {
    assert.ok(!name.startsWith('coagent8_'), `Tool ${name} should not have coagent8_ prefix`);
    assert.ok(!name.startsWith('omniagent_'), `Tool ${name} should not have omniagent_ prefix`);
    assert.ok(!name.startsWith('codex_'), `Tool ${name} should not have codex_ prefix`);
  }
});

test('a legacy toolProfile setting is ignored: every client gets the same tools', () => {
  const { loadConfig } = require('../../src/config.ts');
  const configFile = path.join(tempDir, 'legacy-profile-config.json');
  fs.writeFileSync(configFile, JSON.stringify({ schemaVersion: 1, defaultBackend: null, toolProfile: 'compact' }));
  const previous = process.env.coagent8_CONFIG;
  process.env.coagent8_CONFIG = configFile;
  try {
    assert.equal(loadConfig().toolProfile, undefined, 'the key no longer has a meaning');
    assert.deepEqual(
      createToolDefinitions()
        .map(t => t.name)
        .sort(),
      ['consult', 'delegate', 'doctor', 'issue', 'review', 'session'],
    );
  } finally {
    if (previous === undefined) delete process.env.coagent8_CONFIG;
    else process.env.coagent8_CONFIG = previous;
  }
});

test('run gateway strictly validates parameters per-action', async () => {
  // 1. Unknown action
  await assert.rejects(async () => handleRun({ action: 'unknown' }, tempDir), /Unknown action "unknown"/);

  // 2. Action: consult requires proposal
  await assert.rejects(async () => handleRun({ action: 'consult' }, tempDir), /proposal must be a non-empty string for action "consult"/);
  await assert.rejects(
    async () => handleRun({ action: 'consult', proposal: '   ' }, tempDir),
    /proposal must be a non-empty string for action "consult"/,
  );

  // 3. Action: analyze requires task
  await assert.rejects(async () => handleRun({ action: 'analyze' }, tempDir), /task must be a non-empty string for action "analyze"/);

  // 4. Action: debug requires error_message
  await assert.rejects(async () => handleRun({ action: 'debug' }, tempDir), /error_message must be a non-empty string for action "debug"/);

  // 5. Action: implement requires specification
  await assert.rejects(
    async () => handleRun({ action: 'implement' }, tempDir),
    /specification must be a non-empty string for action "implement"/,
  );
});

test('canonical profile advertises the 6 core tools; legacy tools stay callable only', () => {
  const tools = createToolDefinitions();

  assert.equal(tools.length, 6);
  const names = new Set(tools.map(t => t.name));
  for (const name of ['consult', 'review', 'delegate', 'doctor', 'session', 'issue']) {
    assert.ok(names.has(name));
  }
  const callable = new Set(getAllCallableToolDefinitions().map(t => t.name));
  for (const name of ['analyze', 'debug', 'implement', 'cancel', 'run']) {
    assert.ok(!names.has(name), `${name} is not advertised`);
    assert.ok(callable.has(name), `${name} stays callable`);
  }
  for (const name of names) {
    assert.ok(!name.startsWith('coagent8_'));
    assert.ok(!name.startsWith('omniagent_'));
    assert.ok(!name.startsWith('codex_'));
  }
});

test('getAllCallableToolDefinitions provides lookup strictly for canonical tools and run gateway', () => {
  const allTools = getAllCallableToolDefinitions();
  const allNames = new Set(allTools.map(t => t.name));

  assert.equal(allNames.size, 11);
  assert.ok(allNames.has('consult'));
  assert.ok(allNames.has('review'));
  assert.ok(allNames.has('analyze'));
  assert.ok(allNames.has('debug'));
  assert.ok(allNames.has('implement'));
  assert.ok(allNames.has('doctor'));
  assert.ok(allNames.has('session'));
  assert.ok(allNames.has('cancel'));
  assert.ok(allNames.has('run'));
  assert.ok(allNames.has('issue'));

  // Ensure no legacy aliases exist
  assert.ok(!allNames.has('coagent8_consult'));
  assert.ok(!allNames.has('omniagent_consult'));
  assert.ok(!allNames.has('codex_status'));
});

test('server tools/call dispatches canonical tools and rejects legacy aliases as unknown', async () => {
  const server = createServer();
  const callHandler = server._requestHandlers.get('tools/call');

  // 1. Call canonical doctor
  const doctorCall = await callHandler({ method: 'tools/call', params: { name: 'doctor', arguments: {} } }, { signal: null });
  assert.equal(doctorCall.isError, undefined);
  assert.ok(doctorCall.content[0].text.includes('codex'));

  // 2. Reject legacy coagent8_doctor
  const legacyCall = await callHandler({ method: 'tools/call', params: { name: 'coagent8_doctor', arguments: {} } }, { signal: null });
  assert.equal(legacyCall.isError, true);
  assert.ok(legacyCall.content[0].text.includes('Unknown tool: coagent8_doctor'));

  // 3. Reject legacy codex_status
  const codexCall = await callHandler({ method: 'tools/call', params: { name: 'codex_status', arguments: {} } }, { signal: null });
  assert.equal(codexCall.isError, true);
  assert.ok(codexCall.content[0].text.includes('Unknown tool: codex_status'));

  // 4. Call session action via canonical session tool
  const sess = await createSession('agy', tempDir);
  const sessionCall = await callHandler(
    {
      method: 'tools/call',
      params: {
        name: 'session',
        arguments: { action: 'list', workspace_path: tempDir },
      },
    },
    { signal: null },
  );
  assert.equal(sessionCall.isError, undefined);
  assert.ok(sessionCall.content[0].text.includes(sess.sessionHandle));

  // 5. The deprecated cancel tool stays callable, with the answer of session action cancel
  const cancelCall = await callHandler(
    {
      method: 'tools/call',
      params: {
        name: 'cancel',
        arguments: { session_handle: sess.sessionHandle },
      },
    },
    { signal: null },
  );
  assert.equal(cancelCall.isError, undefined);
  assert.equal(cancelCall.structuredContent.cancelled, false, 'the session had no running turn');
  assert.ok(cancelCall.content[0].text.includes('nothing to cancel'));
  const sessionCancel = await callHandler(
    { method: 'tools/call', params: { name: 'session', arguments: { action: 'cancel', session_handle: sess.sessionHandle } } },
    { signal: null },
  );
  assert.deepEqual(sessionCancel, cancelCall);
});

test('CONTEXT-001 budgets: server instructions and model-visible tool definitions that say how to call on the first attempt', () => {
  const { SERVER_INSTRUCTIONS } = require('../../src/mcp/server.ts');
  assert.ok(SERVER_INSTRUCTIONS.length <= 512, 'every client reads the first 512 characters; Claude Code truncates at 2,048');
  // The owner's use cases (2026-10-07): models did not know when not to call, where the models are listed, or that the answer is an opinion.
  for (const part of ['Not for', 'doctor lists the models', 'verify facts']) assert.ok(SERVER_INSTRUCTIONS.includes(part), part);
  // AX-006: a user's price limit is a reason to select a model, and doctor lists the prices.
  assert.match(SERVER_INSTRUCTIONS, /unless the user names one or a price limit; doctor lists the models, efforts and prices/);
  const tools = createToolDefinitions();
  // Clients show the model the name, description and input schema; icons and output schemas stay out of its context.
  const visible = Buffer.byteLength(
    JSON.stringify(tools.map(t => ({ name: t.name, description: t.description, inputSchema: t.inputSchema }))),
  );
  assert.ok(
    visible <= 7700,
    `model-visible tool definitions: ${visible} B (owner budget raised to 7,700 B for delegate, 2026-10-21; 5,900 B for the approval notice on model, 2026-10-11; owner budget raised to 5,800 B for concise, actionable issue telemetry instructions, 2026-10-10; 5,500 B for the price limit and model view, 2026-10-08; about 5 KB on 2026-10-07; 9.6 KB before CONTEXT-001)`,
  );
  const consultProperties = tools.find(t => t.name === 'consult').inputSchema.properties;
  for (const name of [
    'backend',
    'model',
    'reasoning_effort',
    'output_price_below',
    'task',
    'specific_questions',
    'context_files',
    'task_type',
    'workspace_path',
    'session_handle',
    'mode',
    'timeout_ms',
  ]) {
    assert.ok(consultProperties[name].description, `consult.${name} is described`);
  }
  assert.match(consultProperties.timeout_ms.description, /monotonic/i, 'timeout_ms defines monotonic call budget');
  assert.match(consultProperties.timeout_ms.description, /15m\/30m.*60m\/4h/, 'timeout_ms states sync and async bounds');
  for (const toolName of ['consult', 'review', 'delegate']) {
    const tool = tools.find(t => t.name === toolName);
    assert.deepEqual(tool.inputSchema.properties.mode.enum, ['async', 'sync'], `${toolName} has mode enum`);
    assert.ok(tool.inputSchema.properties.mode.description, `${toolName}.mode has description`);
    assert.match(tool.description, /async/i, `${toolName} description mentions async`);
  }
  // PROPOSALS-001d: arguments travel as escaped JSON, so the caller names files instead of pasting them.
  assert.match(consultProperties.task.description, /name files instead of pasting them/);
  assert.match(consultProperties.context_files.description, /only the paths are sent/);
  assert.ok(tools.find(t => t.name === 'session').inputSchema.properties.action.enum.includes('cancel'));
  // No model names in descriptions (owner decision of 2026-10-07): doctor lists them, and a
  // wrong name fails before any model call with the accepted ones.
  assert.match(
    consultProperties.model.description,
    /Omit unless the user names a model or price limit\. doctor lists models, efforts and prices/,
    'model points to the place that lists them and permits selection for a limit',
  );
  // A calling agent learned of the approval only from the refusal (2026-10-11): it checks with the user first.
  assert.match(
    consultProperties.model.description,
    /Tag ask: ask the user first, a form follows; deny: never runs\./,
    'model warns before a call that needs approval or is denied',
  );
  assert.match(
    consultProperties.reasoning_effort.description,
    /Required where doctor marks it, or as a model name suffix/,
    'the effort requirement is stated before a call fails',
  );
  // AX-002: unit, direction and strict boundary are part of the contract the caller sees.
  assert.deepEqual(
    { ...consultProperties.output_price_below, description: undefined },
    { type: 'number', minimum: 0, description: undefined },
  );
  assert.match(
    consultProperties.output_price_below.description,
    /USD per million output tokens, strict \(5 excludes 5\)\. Only verified prices qualify/,
  );
  const reviewReviewerChecks = tools.find(t => t.name === 'review').inputSchema.properties.reviewer_checks;
  assert.deepEqual(reviewReviewerChecks.enum, ['none', 'run'], 'review exposes reviewer_checks enum (#296)');
  assert.ok(reviewReviewerChecks.description, 'review.reviewer_checks is described');
  const doctor = tools.find(t => t.name === 'doctor');
  assert.match(doctor.description, /efforts, output prices, approval need; or backend health/);
  assert.deepEqual(
    doctor.inputSchema.properties.scope.enum,
    ['models', 'health'],
    'the model view is a scope of doctor, not a seventh tool',
  );
  assert.equal(doctor.inputSchema.properties.quota, undefined, 'health covers quota; the model view reads none');
  const consult = tools.find(t => t.name === 'consult');
  assert.equal(consult.inputSchema.properties.user_confirmed, undefined, 'consent is asked from the user, not set by the agent (AUD-P1-7)');
  assert.deepEqual(consult.inputSchema.properties.reasoning_effort.enum, ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']);
  const session = tools.find(t => t.name === 'session');
  assert.deepEqual(session.inputSchema.properties.from.enum, ['start', 'end']);
  assert.match(session.inputSchema.properties.from.description, /history/i);
});

test('SIMPLIFY-001: one alias table maps each deprecated tool and run action to consult (AUD-P2-4)', async () => {
  const { adapterRegistry } = require('../../src/backends/registry.ts');
  const { saveConfig } = require('../../src/config.ts');
  const { randomUUID } = require('node:crypto');
  const original = adapterRegistry.agy;
  let prompt;
  adapterRegistry.agy = {
    id: 'agy',
    name: 'fixture',
    probe: async () => ({ installed: true, version: 'fixture', config: { defaultModel: 'fixture-model' } }),
    execute: async p => {
      prompt = p;
      return {
        status: 'completed',
        isError: false,
        output: 'ok',
        nativeSessionId: randomUUID(),
        model: 'm',
        truncated: false,
        continuationAvailable: true,
      };
    },
  };
  try {
    await saveConfig({ defaultBackend: 'agy', routing: { strategy: 'fixed', allowedBackends: ['agy'] } });
    const call = createServer()._requestHandlers.get('tools/call');
    const expected = {
      analyze: ['task', 'ARCHITECTURAL', 'SQ'],
      debug: ['error_message', 'ROOT CAUSE', 'CTX'],
      implement: ['specification', 'CODE IMPLEMENTATION', 'CTX'],
    };
    for (const [name, [input, header, questions]] of Object.entries(expected)) {
      for (const via of ['tool', 'run']) {
        const args = {
          workspace_path: tempDir,
          [input]: 'REQUEST',
          file_paths: ['a.ts'],
          ...(name === 'analyze' ? {} : { context: 'CTX' }),
          ...(via === 'run' ? { action: name, specific_questions: 'SQ' } : {}),
        };
        const result = await call(
          { method: 'tools/call', params: { name: via === 'tool' ? name : 'run', arguments: args } },
          { signal: new AbortController().signal },
        );
        assert.ok(prompt.includes(header) && prompt.indexOf('REQUEST') > prompt.indexOf(header), `${name} via ${via}: header and request`);
        assert.ok(prompt.includes('Target files:\na.ts'), `${name} via ${via}: files`);
        if (via === 'run' || name !== 'analyze')
          assert.ok(prompt.includes(`QUESTIONS / FOCUS:\n${questions}`), `${name} via ${via}: questions`);
        assert.match(
          readResult(result).warnings[0],
          via === 'tool' ? new RegExp(`^Tool '${name}' is deprecated`) : new RegExp(`^Subcommand '${name}' in run gateway is deprecated`),
        );
      }
    }
    const both = { workspace_path: tempDir, specification: 'REQUEST', context_files: ['b.ts'], file_paths: ['a.ts'] };
    await call({ method: 'tools/call', params: { name: 'implement', arguments: both } }, { signal: new AbortController().signal });
    assert.ok(prompt.includes('Target files:\nb.ts') && !prompt.includes('a.ts'), 'context_files goes before file_paths');
  } finally {
    adapterRegistry.agy = original;
  }
});

test('server activity registry writes no file at startup, tracks admitted tools/call, and deletes at 0', async () => {
  const { adapterRegistry } = require('../../src/backends/registry.ts');
  const { saveConfig } = require('../../src/config.ts');
  const { hasActiveServerCalls } = require('../../src/sessions/activity.ts');
  const { randomUUID } = require('node:crypto');

  const activityDir = path.join(tempDir, 'activity');
  fs.rmSync(activityDir, { recursive: true, force: true });

  const server = createServer();
  assert.equal(fs.existsSync(activityDir), false, 'createServer does no activity file I/O before first tool call');

  const original = adapterRegistry.agy;
  let releaseTurn;
  let turnEntered;
  const enteredPromise = new Promise(resolve => {
    turnEntered = resolve;
  });
  const gatePromise = new Promise(resolve => {
    releaseTurn = resolve;
  });
  adapterRegistry.agy = {
    id: 'agy',
    name: 'fixture',
    probe: async () => ({ installed: true, version: 'fixture', config: { defaultModel: 'fixture-model' } }),
    execute: async () => {
      turnEntered();
      await gatePromise;
      return {
        status: 'completed',
        isError: false,
        output: 'ok',
        nativeSessionId: randomUUID(),
        model: 'm',
        truncated: false,
        continuationAvailable: true,
      };
    },
  };
  try {
    await saveConfig({ defaultBackend: 'agy', routing: { strategy: 'fixed', allowedBackends: ['agy'] }, hostConsent: true });
    const call = server._requestHandlers.get('tools/call');
    const pending = call(
      { method: 'tools/call', params: { name: 'consult', arguments: { mode: 'sync', workspace_path: tempDir, task: 'Check activity' } } },
      { signal: new AbortController().signal },
    );
    await awaitBeforeCallSettles(enteredPromise, pending, 'adapter execute');

    const filesDuringCall = fs.readdirSync(activityDir).filter(f => f.endsWith('.json'));
    assert.equal(filesDuringCall.length, 1, 'activity file exists while tool call runs');
    const record = JSON.parse(fs.readFileSync(path.join(activityDir, filesDuringCall[0]), 'utf8'));
    assert.equal(record.pid, process.pid);
    assert.equal(record.active, 1);
    assert.equal(hasActiveServerCalls(tempDir), true, 'the running call is seen');

    releaseTurn();
    await pending;
    assert.equal(
      fs.existsSync(activityDir) ? fs.readdirSync(activityDir).filter(f => f.endsWith('.json')).length : 0,
      0,
      'activity file is deleted when active count returns to 0',
    );
    assert.equal(hasActiveServerCalls(tempDir), false);
  } finally {
    adapterRegistry.agy = original;
  }
});

test('a turn is not started when its activity file cannot be written (#379)', async () => {
  const { adapterRegistry } = require('../../src/backends/registry.ts');
  const { saveConfig } = require('../../src/config.ts');
  const { storedHandles } = require('../helpers/records.cjs');

  const activityDir = path.join(tempDir, 'activity');
  fs.rmSync(activityDir, { recursive: true, force: true });
  // A file where the directory belongs: no record can be written.
  fs.writeFileSync(activityDir, '');
  const workspace = fs.mkdtempSync(path.join(tempDir, 'blocked-'));
  const stored = () => ['sessions', 'tasks', 'roots'].flatMap(storedHandles);
  const before = stored();

  const original = adapterRegistry.agy;
  let turns = 0;
  adapterRegistry.agy = {
    id: 'agy',
    name: 'fixture',
    probe: async () => ({ installed: true, version: 'fixture', config: { defaultModel: 'fixture-model' } }),
    execute: async () => {
      turns += 1;
      throw new Error('no turn may start');
    },
  };
  try {
    await saveConfig({ defaultBackend: 'agy', routing: { strategy: 'fixed', allowedBackends: ['agy'] }, hostConsent: true });
    const server = createServer();
    const call = (name, args) =>
      server._requestHandlers.get('tools/call')(
        { method: 'tools/call', params: { name, arguments: { workspace_path: workspace, ...args } } },
        { signal: new AbortController().signal },
      );
    for (const [name, args] of [
      ['consult', { task: 'Check activity' }],
      ['delegate', { task: 'Change a file' }],
      ['session', { action: 'send', task_handle: `task_${'0'.repeat(32)}`, message: 'continue' }],
    ]) {
      const result = await call(name, args);
      assert.equal(result.isError, true, name);
      assert.match(result.content[0].text, /PROCESS_ERROR[\s\S]*activity[\s\S]*no turn was started/, name);
    }
    assert.equal(turns, 0);
    assert.deepEqual(stored(), before, 'nothing is left reserved');
    // A call that starts no turn works as before.
    assert.notEqual((await call('session', { action: 'list' })).isError, true);
  } finally {
    adapterRegistry.agy = original;
    fs.rmSync(activityDir, { force: true });
  }
});
