const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent8-tools-session-'));
process.env.coagent8_DIR = tempDir;

const {
  createSession,
  getSession,
  acquireSessionTurn,
  releaseSessionTurn,
  cancelSession,
  isProcessAlive,
  setExecutionCanceller,
} = require('../../../src/sessions/session.ts');
const { handleSession, handleCancelSession, sessionToolDefinition } = require('../../../src/mcp/tools/session.tool.ts');
const { createHistoryWriter, pruneHistoryDirectory } = require('../../../src/sessions/history/index.ts');
const { withFileLock } = require('../../../src/storage/lock.ts');
const { closeState, openState, state, usesDatabase } = require('../../../src/sessions/state.ts');
const { createTaskHandle, readTask, writeTask } = require('../../../src/sessions/tasks.ts');
const {
  ageHistory,
  damageFirstEvent,
  editRecord,
  hasHistory,
  interceptWrites,
  isAnyRecordHeld,
  removeRecord,
  storeRecord,
  storedRecord,
} = require('../../helpers/records.cjs');
const { canonicalPath } = require('../../../src/workspace/identity.ts');
const { redactDiagnostic } = require('../../../src/security/redaction.ts');

test.after(() => fs.rmSync(tempDir, { recursive: true, force: true }));

test('session tool consolidates list, history and close actions', async () => {
  assert.match(sessionToolDefinition.inputSchema.properties.cursor.description, /history/i);
  assert.match(sessionToolDefinition.inputSchema.properties.limit.description, /history/i);

  const sess = await createSession('agy', tempDir);
  const sessExtra = await createSession('codex', tempDir);
  const handle = sess.sessionHandle;

  // Write durable history so history action has data
  const writer = createHistoryWriter(handle, tempDir, 'agy', randomUUID());
  writer.accept({ type: 'turn_started' });
  writer.accept({ type: 'user_message', text: 'Initial message for history test' });
  writer.accept({ type: 'assistant_message', messageId: 'msg-1', text: 'Assistant reply' });
  writer.accept({ type: 'turn_finished', status: 'completed' });
  await writer.flush();

  // 1. action: list (workspace-scoped; cursor and limit are history-only)
  const otherDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent8-other-list-'));
  const other = await createSession('agy', otherDir);
  const listRes = await handleSession({ action: 'list', limit: 1, cursor: '{"v":1,"after":1,"offset":0}', workspace_path: tempDir });
  assert.ok(
    !listRes.structuredContent.sessions.some(s => s.sessionHandle === other.sessionHandle),
    'list shows only this workspace (AUD-P1-8)',
  );
  fs.rmSync(otherDir, { recursive: true, force: true });
  assert.equal(listRes.structuredContent.schemaVersion, 1);
  assert.ok(listRes.structuredContent.sessions.some(s => s.sessionHandle === handle));
  assert.ok(listRes.structuredContent.sessions.some(s => s.sessionHandle === sessExtra.sessionHandle));
  assert.ok(listRes.content[0].text.includes(handle));
  await handleSession({ action: 'close', session_handle: sessExtra.sessionHandle, workspace_path: tempDir });

  // 2. action: history
  const histRes = await handleSession({ action: 'history', session_handle: handle, workspace_path: tempDir });
  assert.ok(histRes.structuredContent, 'History structured content should be returned');
  assert.ok(histRes.content[0].text.includes('Initial message for history test'));

  // Missing handle for history should throw
  await assert.rejects(async () => handleSession({ action: 'history' }), /session_handle is required for action "history"/);

  // 3. action: close
  const closeRes = await handleSession({ action: 'close', session_handle: handle, workspace_path: tempDir });
  assert.ok(closeRes.content[0].text.includes('closed successfully'));

  // Missing handle for close should throw
  await assert.rejects(async () => handleSession({ action: 'close' }), /session_handle is required for action "close"/);

  // Invalid action should throw
  await assert.rejects(async () => handleSession({ action: 'invalid_action' }), /Validation Error: action must be one of/);
});

test('cancel tool releases leases, child execution and recovers locks', async () => {
  const sess = await createSession('agy', tempDir);
  const handle = sess.sessionHandle;

  // Simulate acquiring a turn
  const turn = await acquireSessionTurn(handle);
  assert.ok(turn.ok);

  // Session should be in running state
  let current = getSession(handle);
  assert.equal(current.state, 'running');

  // Cancel via cancel tool
  const cancelRes = await handleCancelSession({ session_handle: handle, workspace_path: tempDir });
  assert.equal(cancelRes.structuredContent.cancelled, true);
  assert.ok(cancelRes.content[0].text.includes('cancelled and resources released'));

  // Session state must be reset to idle
  current = getSession(handle);
  assert.equal(current.state, 'idle');
  assert.equal(current.activePid, null);
  assert.equal(current.turnToken, null);

  // Cancelling with mismatched workspace should throw
  const otherDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent8-mismatch-'));
  try {
    await assert.rejects(
      async () => handleCancelSession({ session_handle: handle, workspace_path: otherDir }),
      /Session workspace mismatch/,
    );
  } finally {
    fs.rmSync(otherDir, { recursive: true, force: true });
  }

  // Cancelling non-existent session should return gracefully
  const fakeRes = await handleCancelSession({ session_handle: 'syn_sess_0123456789abcdef' });
  assert.equal(fakeRes.structuredContent.cancelled, false);
});

test('cancelSession respects external live processes and protects replacement turn tokens', async () => {
  const sess = await createSession('agy', tempDir);
  const handle = sess.sessionHandle;

  // 1. External live process protection
  // Set an activePid with a live PID different from current process (e.g. parent process.ppid if alive)
  const externalPid = process.ppid;
  if (isProcessAlive(externalPid)) {
    editRecord(handle, record => {
      record.activePid = externalPid;
      record.state = 'running';
    });

    await assert.rejects(
      async () => handleCancelSession({ session_handle: handle, workspace_path: tempDir }),
      /actively running in another CoAgent8 server process/,
    );
  }

  // 2. Replacement turn token protection
  const sess2 = await createSession('agy', tempDir);
  const handle2 = sess2.sessionHandle;

  const turn1 = await acquireSessionTurn(handle2);
  assert.ok(turn1.ok);
  const token1 = turn1.data.token;

  // Simulate turn1 being aborted and turn2 immediately acquiring the session
  // while cancellation is in flight
  const turn2Token = randomUUID();
  setExecutionCanceller(() => {
    editRecord(handle2, record => {
      record.turnToken = turn2Token;
      record.state = 'running';
    });
    return 'settled';
  });

  const cancelRes = await cancelSession(handle2, tempDir);
  assert.equal(cancelRes.cancelled, true);

  const updatedRecord = storedRecord(handle2);
  assert.equal(updatedRecord.turnToken, turn2Token, 'Replacement turn token must be preserved');
  assert.equal(updatedRecord.state, 'running', 'Replacement running turn must not be forced to idle');

  // 3. Idle session cancellation must not clear a newly acquired turn
  const sess3 = await createSession('agy', tempDir);
  const handle3 = sess3.sessionHandle;

  // Hook executionCanceller to acquire a turn while cancelSession is in flight
  const turn3Token = randomUUID();
  setExecutionCanceller(async () => {
    // Session was idle when cancelSession was called (targetToken was null)
    // Now simulate a turn being acquired
    editRecord(handle3, record => {
      record.turnToken = turn3Token;
      record.state = 'running';
    });
    return 'settled';
  });

  const cancelRes3 = await cancelSession(handle3, tempDir);
  assert.equal(cancelRes3.cancelled, true);

  const updatedRecord3 = storedRecord(handle3);
  assert.equal(updatedRecord3.turnToken, turn3Token, 'Initially idle cancellation must not clear newly acquired turn');
  assert.equal(updatedRecord3.state, 'running', 'Initially idle cancellation must not force new running turn to idle');

  // 4. Cancellation timeout must fail cleanly without releasing ownership
  setExecutionCanceller(async () => {
    return 'timed_out';
  });
  await assert.rejects(async () => cancelSession(handle3, tempDir), /cancellation timed out/);
});

test('formatExecutionResult produces clean Markdown with answer at top, and handleSessionHistory preserves global turn numbers across pagination', async () => {
  const { formatExecutionResult } = require('../../../src/mcp/result.ts');
  const { handleSessionHistory } = require('../../../src/mcp/tools/session.tool.ts');

  // Test formatExecutionResult
  const formatted = await formatExecutionResult(
    'codex',
    {
      status: 'completed',
      isError: false,
      output: '# Analysis Result\nEverything looks good.',
      continuationAvailable: true,
    },
    '',
    'syn_sess_test123',
    { turn: 1, toolCount: 2, durationMs: 3450, historyAvailable: true },
  );

  assert.equal(formatted.isError, false);
  assert.ok(formatted.content[0].text.startsWith('```plaintext\n# Analysis Result\nEverything looks good.\n```'));
  assert.ok(
    formatted.content[0].text.includes(
      '\n```plaintext\nCoAgent8: codex - provider default - 3.5s - 2 ops - session_handle=syn_sess_test123 (ready)\n```',
    ),
  );

  // Test handleSessionHistory across two turns
  const s = await createSession('codex', tempDir);
  const w1 = createHistoryWriter(s.sessionHandle, tempDir, 'codex', randomUUID());
  w1.accept({ type: 'turn_started' });
  w1.accept({ type: 'user_message', text: 'Turn 1 prompt' });
  w1.accept({ type: 'tool_started', toolId: 't1', name: 'read_code' });
  w1.accept({ type: 'tool_finished', toolId: 't1', name: 'read_code', success: true });
  w1.accept({ type: 'assistant_message', messageId: 'm1', text: 'Turn 1 response' });
  w1.accept({ type: 'turn_finished', status: 'completed' });
  await w1.flush();

  const w2 = createHistoryWriter(s.sessionHandle, tempDir, 'codex', randomUUID());
  w2.accept({ type: 'turn_started' });
  w2.accept({ type: 'user_message', text: 'Turn 2 prompt' });
  w2.accept({ type: 'assistant_message', messageId: 'm2', text: 'Turn 2 response' });
  w2.accept({ type: 'turn_finished', status: 'completed' });
  await w2.flush();

  // Page 1 (limit 6 events covering Turn 1)
  const page1 = await handleSessionHistory({ session_handle: s.sessionHandle, workspace_path: tempDir, limit: 6 });
  assert.ok(page1.content[0].text.includes('### Turn 1'));
  assert.ok(page1.content[0].text.includes('**User:**\n\nTurn 1 prompt'));
  assert.ok(page1.structuredContent.nextCursor);

  // Page 2 using cursor from page 1 (covering Turn 2)
  const page2 = await handleSessionHistory({
    session_handle: s.sessionHandle,
    workspace_path: tempDir,
    cursor: page1.structuredContent.nextCursor,
  });
  assert.ok(page2.content[0].text.includes('### Turn 2'));
  assert.ok(page2.content[0].text.includes('**User:**\n\nTurn 2 prompt'));
  assert.ok(page2.content[0].text.includes('**Assistant (codex):**\n\nTurn 2 response'));
  // Verify Turn 2 is NOT mislabeled as Turn 1 on page 2!
  assert.ok(!page2.content[0].text.includes('### Turn 1'));
});

test('cancel reports cancelled: false when the session has no running turn (SIMPLIFY-001)', async () => {
  const { cancelSession, setExecutionCanceller } = require('../../../src/sessions/session.ts');
  const { composeExecutionCancellation } = require('../../../src/execution/controller.ts');
  composeExecutionCancellation();
  const idle = await createSession('agy', tempDir);
  const result = await cancelSession(idle.sessionHandle, tempDir);
  assert.equal(result.cancelled, false);
  assert.match(result.message, /nothing to cancel/);
});

test('session list and the sessions resource show a workspace under the home directory as ~ (SIMPLIFY-001)', async () => {
  const workspace = fs.mkdtempSync(path.join(os.homedir(), 'coagent8-list-'));
  try {
    const created = await createSession('agy', workspace);
    const listed = await handleSession({ action: 'list' }, workspace);
    const record = listed.structuredContent.sessions.find(s => s.sessionHandle === created.sessionHandle);
    // Windows stores the canonical lower-case path.
    assert.equal(record.workspace.toLowerCase(), `~${path.sep}${path.basename(workspace)}`.toLowerCase());
    assert.ok(
      !JSON.stringify(listed).toLowerCase().includes(JSON.stringify(os.homedir()).slice(1, -1).toLowerCase()),
      'no absolute home path',
    );
    const { createServer } = require('../../../src/mcp/server.ts');
    const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
    const { InMemoryTransport } = require('@modelcontextprotocol/sdk/inMemory.js');
    const { ListRootsRequestSchema } = require('@modelcontextprotocol/sdk/types.js');
    const { pathToFileURL } = require('node:url');
    const server = createServer(),
      client = new Client({ name: 'list-client', version: '1' }, { capabilities: { roots: {} } });
    // Resources are scoped to the client's root.
    client.setRequestHandler(ListRootsRequestSchema, async () => ({ roots: [{ uri: pathToFileURL(workspace).href }] }));
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    try {
      await server.connect(serverTransport);
      await client.connect(clientTransport);
      const text = (await client.readResource({ uri: 'coagent8://sessions' })).contents[0].text;
      const resource = JSON.parse(text).find(s => s.sessionHandle === created.sessionHandle);
      assert.equal(resource.workspace.toLowerCase(), record.workspace.toLowerCase());
      assert.ok(!text.toLowerCase().includes(JSON.stringify(os.homedir()).slice(1, -1).toLowerCase()), 'no absolute home path');
    } finally {
      await client.close();
      await server.close();
    }
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true });
  }
});

test('sessions of a deleted workspace can still be listed, read and closed, only by that workspace', async () => {
  const { createServer } = require('../../../src/mcp/server.ts');
  const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
  const { InMemoryTransport } = require('@modelcontextprotocol/sdk/inMemory.js');
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent8-deleted-'));
  const other = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent8-other-'));
  const created = await createSession('agy', workspace);
  // Native 0.7.0 acceptance: another client deleted the repository a review session ran in.
  fs.rmSync(workspace, { recursive: true, force: true });
  const server = createServer(),
    client = new Client({ name: 'deleted-client', version: '1' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  try {
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    const call = args => client.callTool({ name: 'session', arguments: args });
    const listed = await call({ action: 'list', workspace_path: workspace });
    assert.ok(listed.structuredContent.sessions.some(entry => entry.sessionHandle === created.sessionHandle));
    const foreign = await call({ action: 'close', session_handle: created.sessionHandle, workspace_path: other });
    assert.equal(foreign.isError, true, 'another workspace does not own it');
    const closed = await call({ action: 'close', session_handle: created.sessionHandle, workspace_path: workspace });
    assert.notEqual(closed.isError, true, closed.content?.[0]?.text);
    assert.equal(getSession(created.sessionHandle), null, 'closed sessions are not returned');
    assert.match(closed.content[0].text, /closed successfully/);
    const relative = await call({ action: 'list', workspace_path: 'no-such-directory-' + randomUUID() });
    assert.equal(relative.isError, true, 'a relative path that does not exist is still a validation error');
  } finally {
    await client.close();
    await server.close();
    fs.rmSync(other, { recursive: true, force: true });
  }
});

test('second client cancels a confirmed running Claude turn, releases lease and process resources, and permits a subsequent turn in the same session (FEEDBACK-060h)', async () => {
  const { createServer } = require('../../../src/mcp/server.ts');
  const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
  const { InMemoryTransport } = require('@modelcontextprotocol/sdk/inMemory.js');
  const { saveConfig } = require('../../../src/config.ts');
  const { activeProcesses, terminateAllProcesses } = require('../../../src/execution/process.ts');
  const { jobHelperPath } = require('../../../src/execution/job-helper.ts');
  const { readResult } = require('../../helpers/result.cjs');

  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent8-claude-cancel-'));
  const readyFile = path.join(workspace, 'claude-ready.json');
  const captureTurn1 = path.join(workspace, 'claude-capture-1.json');
  const captureTurn2 = path.join(workspace, 'claude-capture-2.json');
  const previousEnv = { ...process.env };

  // Creating the servers installs the real execution canceller via composeExecutionCancellation(),
  // replacing any stub canceller left by earlier unit tests.
  const server1 = createServer();
  const server2 = createServer();
  const client1 = new Client({ name: 'turn-client', version: '1' }, { capabilities: {} });
  const client2 = new Client({ name: 'cancel-client', version: '1' }, { capabilities: {} });
  const [client1Transport, server1Transport] = InMemoryTransport.createLinkedPair();
  const [client2Transport, server2Transport] = InMemoryTransport.createLinkedPair();

  let turn1Promise;
  try {
    process.env.CLAUDE_PATH = path.resolve(__dirname, '../../fixtures/claude-cli/claude.cjs');
    process.env.CLAUDE_FIXTURE_SCENARIO = 'interruptible';
    process.env.CLAUDE_FIXTURE_READY = readyFile;
    process.env.CLAUDE_FIXTURE_CAPTURE = captureTurn1;
    delete process.env.CLAUDE_FIXTURE_MODE;
    delete process.env.ANTHROPIC_DEFAULT_SONNET_MODEL;

    await saveConfig({
      defaultBackend: 'claude',
      routing: { strategy: 'fixed', allowedBackends: ['claude'] },
      governance: { priceMultiplier: 2, askAbovePrice: 20, models: { allow: ['claude-sonnet-4-6'], ask: [], deny: [] } },
    });

    await server1.connect(server1Transport);
    await client1.connect(client1Transport);
    await server2.connect(server2Transport);
    await client2.connect(client2Transport);

    // 1. Client 1 starts a Claude consult turn that enters the active running state
    let turn1Settled = false;
    turn1Promise = client1
      .callTool({
        name: 'consult',
        arguments: {
          proposal: 'Long-running architecture check',
          backend: 'claude',
          model: 'claude-sonnet-4-6',
          workspace_path: workspace,
        },
      })
      .finally(() => {
        turn1Settled = true;
      });

    // 2. Bounded wait for the deterministic running-turn handshake from claude.cjs
    const deadline = Date.now() + 5000;
    while (!fs.existsSync(readyFile)) {
      if (turn1Settled) {
        const early = await turn1Promise;
        assert.fail(`Turn 1 settled before ready handshake: ${JSON.stringify(early)}`);
      }
      if (Date.now() >= deadline) {
        assert.fail('Timed out waiting for CLAUDE_FIXTURE_READY handshake');
      }
      await new Promise(r => setTimeout(r, 15));
    }

    const readyData = JSON.parse(fs.readFileSync(readyFile, 'utf8'));
    assert.equal(readyData.state, 'running');
    assert.equal(readyData.scenario, 'interruptible');
    assert.equal(turn1Settled, false, 'natural completion must not count as a cancellation pass');
    assert.ok(
      // Through the Windows job helper the tracked process is the helper, the CLI's parent.
      jobHelperPath() ? activeProcesses.size > 0 : [...activeProcesses].some(proc => proc.pid === readyData.pid),
      'live Claude child process must be tracked in activeProcesses while turn is running',
    );

    // 3. Client 2 lists active sessions in the workspace and confirms the session is running
    const listRes = await client2.callTool({
      name: 'session',
      arguments: { action: 'list', workspace_path: workspace },
    });
    assert.equal(listRes.isError, undefined);
    const listedSessions = listRes.structuredContent.sessions;
    assert.equal(listedSessions.length, 1);
    const handle = listedSessions[0].sessionHandle;
    assert.equal(listedSessions[0].backend, 'claude');
    assert.equal(listedSessions[0].state, 'running');

    const activeRecord = getSession(handle);
    assert.ok(activeRecord, 'running session record must exist');
    assert.equal(activeRecord.state, 'running');
    assert.equal(activeRecord.activePid, process.pid);
    assert.ok(activeRecord.turnToken, 'running session must hold a non-null turnToken lease');
    assert.equal(turn1Settled, false, 'Turn 1 must still be running right before Client 2 invokes cancel');

    // 4. Client 2 cancels the running Claude turn
    const cancelRes = await client2.callTool({
      name: 'cancel',
      arguments: { session_handle: handle, workspace_path: workspace },
    });
    assert.equal(cancelRes.isError, undefined);
    assert.equal(cancelRes.structuredContent.cancelled, true);
    assert.equal(cancelRes.structuredContent.sessionHandle, handle);
    assert.match(cancelRes.content[0].text, /cancelled and resources released/);

    // 5. Immediately when cancel resolves, process resources and session lease are already released
    assert.ok(
      ![...activeProcesses].some(proc => proc.pid === readyData.pid),
      'Claude child process must be cleaned up before cancel returns',
    );
    assert.equal(activeProcesses.size, 0, 'no active child processes remain after cancel');
    const afterCancel = getSession(handle);
    assert.ok(afterCancel, 'session record remains available after cancel');
    assert.equal(afterCancel.state, 'idle', 'session state must be reset to idle');
    assert.equal(afterCancel.activePid, null, 'session activePid must be cleared');
    assert.equal(afterCancel.turnToken, null, 'session turnToken lease must be released');
    assert.equal(afterCancel.threadId, readyData.sessionId, 'native Claude session ID from system/init is preserved for continuation');
    assert.equal(isAnyRecordHeld(), false, 'no storage lock remains after cancel');

    // 6. Client 1 receives the cancelled turn result with ABORTED and continuationAvailable
    const turn1Res = await turn1Promise;
    assert.equal(turn1Res.isError, true);
    const parsedTurn1 = readResult(turn1Res);
    assert.equal(parsedTurn1.status, 'cancelled');
    assert.equal(parsedTurn1.error?.code, 'ABORTED');
    assert.equal(parsedTurn1.sessionHandle, handle);
    assert.equal(parsedTurn1.continuationAvailable, true, 'cancelled turn after init and partial output stays resumable');

    const captured1 = JSON.parse(fs.readFileSync(captureTurn1, 'utf8'));
    assert.deepEqual(
      captured1.records.map(r => r.type),
      ['user', 'control_request'],
    );
    assert.equal(captured1.records[1].request.subtype, 'interrupt');

    // 7. Subsequent turn in the same session reuses the handle and resumes the native Claude session
    fs.rmSync(readyFile, { force: true });
    delete process.env.CLAUDE_FIXTURE_READY;
    delete process.env.CLAUDE_FIXTURE_SCENARIO;
    process.env.CLAUDE_FIXTURE_CAPTURE = captureTurn2;

    const turn2Res = await client1.callTool({
      name: 'consult',
      arguments: {
        proposal: 'Follow-up question after cancellation',
        backend: 'claude',
        model: 'claude-sonnet-4-6',
        session_handle: handle,
        workspace_path: workspace,
      },
    });
    assert.equal(turn2Res.isError, false, turn2Res.content?.[0]?.text);
    const parsedTurn2 = readResult(turn2Res);
    assert.equal(parsedTurn2.status, 'completed');
    assert.equal(parsedTurn2.sessionHandle, handle);
    assert.equal(parsedTurn2.turn, 2);
    assert.match(parsedTurn2.answer, /OK/);

    const captured2 = JSON.parse(fs.readFileSync(captureTurn2, 'utf8'));
    assert.equal(captured2.records[0]?.type, 'user');
    assert.equal(captured2.argv[captured2.argv.indexOf('--resume') + 1], readyData.sessionId);
    assert.ok(!captured2.argv.includes('--session-id'));

    const afterTurn2 = getSession(handle);
    assert.equal(afterTurn2.state, 'idle');
    assert.equal(afterTurn2.activePid, null);
    assert.equal(afterTurn2.turnToken, null);
    assert.equal(afterTurn2.turnCount, 2);

    // 8. Durable history records both the cancelled first turn and the completed second turn
    const historyRes = await client2.callTool({
      name: 'session',
      arguments: { action: 'history', session_handle: handle, workspace_path: workspace, limit: 100 },
    });
    assert.equal(historyRes.isError, undefined);
    const finishedEvents = historyRes.structuredContent.events.filter(e => e.type === 'turn_finished');
    assert.deepEqual(
      finishedEvents.map(e => e.status),
      ['cancelled', 'completed'],
    );
  } finally {
    const settleTurn1 = turn1Promise?.catch(() => {});
    await terminateAllProcesses();
    await settleTurn1;
    await client1.close().catch(() => {});
    await server1.close().catch(() => {});
    await client2.close().catch(() => {});
    await server2.close().catch(() => {});
    for (const key of Object.keys(process.env)) {
      if (!(key in previousEnv)) delete process.env[key];
    }
    Object.assign(process.env, previousEnv);
    fs.rmSync(workspace, { recursive: true, force: true });
  }
});

test('session list can show only the sessions of the calling agent', async () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent8-mine-'));
  const previous = process.env.CLAUDE_CODE_SESSION_ID;
  try {
    process.env.CLAUDE_CODE_SESSION_ID = 'caller-a';
    const mine = await createSession('codex', workspace);
    process.env.CLAUDE_CODE_SESSION_ID = 'caller-b';
    const theirs = await createSession('codex', workspace);
    process.env.CLAUDE_CODE_SESSION_ID = 'caller-a';
    const handles = async args =>
      (await handleSession({ action: 'list', ...args }, workspace)).structuredContent.sessions.map(s => s.sessionHandle).sort();
    assert.deepEqual(await handles({ mine: true }), [mine.sessionHandle]);
    assert.deepEqual(await handles({}), [mine.sessionHandle, theirs.sessionHandle].sort(), 'the label only filters');
    delete process.env.CLAUDE_CODE_SESSION_ID;
    await assert.rejects(handleSession({ action: 'list', mine: true }, workspace), /no session id/);
  } finally {
    if (previous === undefined) delete process.env.CLAUDE_CODE_SESSION_ID;
    else process.env.CLAUDE_CODE_SESSION_ID = previous;
  }
});

test('session history can show messages only, across pages of other events', async () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent8-messages-'));
  const handle = (await createSession('codex', workspace)).sessionHandle;
  const writer = createHistoryWriter(handle, workspace, 'codex', randomUUID());
  writer.accept({ type: 'turn_started' });
  writer.accept({ type: 'user_message', text: 'the question' });
  for (let i = 0; i < 6; i++) writer.accept({ type: 'tool_finished', toolId: `t${i}`, name: 'read', success: true });
  writer.accept({ type: 'assistant_message', messageId: 'm', text: 'the answer' });
  writer.accept({ type: 'turn_finished', status: 'completed' });
  await writer.flush();
  const read = async args => (await handleSession({ action: 'history', ...args, session_handle: handle }, workspace)).content[0].text;
  const everything = await read({});
  assert.match(everything, /Tool `read` finished/);
  const messages = await read({ action: 'messages' });
  assert.match(messages, /the question/);
  assert.match(messages, /the answer/);
  assert.doesNotMatch(messages, /finished/);
  const page = await read({ action: 'messages', limit: 1 });
  assert.match(page, /the question/);
  assert.doesNotMatch(page, /the answer/);
  const next = /Pass cursor:\* `([^`]+)`/.exec(page);
  assert.match(await read({ action: 'messages', limit: 1, cursor: next[1] }), /the answer/, 'past pages of tool events alone');
});

test('session history from=end shows latest events, active tool_started with timestamp, messages_only, and backward paging via MCP', async () => {
  const { createServer } = require('../../../src/mcp/server.ts');
  const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
  const { InMemoryTransport } = require('@modelcontextprotocol/sdk/inMemory.js');

  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent8-session-end-'));
  const otherWorkspace = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent8-session-end-other-'));
  const handle = (await createSession('codex', workspace)).sessionHandle;

  const w1 = createHistoryWriter(handle, workspace, 'codex', randomUUID());
  w1.accept({ type: 'turn_started' });
  w1.accept({ type: 'user_message', text: 'Turn 1 question' });
  w1.accept({ type: 'assistant_message', messageId: 'm1', text: 'Turn 1 answer' });
  w1.accept({ type: 'turn_finished', status: 'completed' });
  await w1.flush();

  const w2 = createHistoryWriter(handle, workspace, 'codex', randomUUID());
  w2.accept({ type: 'turn_started' });
  w2.accept({ type: 'user_message', text: 'Turn 2 long work' });
  w2.accept({ type: 'tool_started', toolId: 't1', name: 'read_file' });
  w2.accept({ type: 'tool_finished', toolId: 't1', name: 'read_file', success: true });
  w2.accept({ type: 'assistant_message', messageId: 'm2', text: 'Turn 2 progress' });
  w2.accept({ type: 'tool_started', toolId: 't2', name: 'run_tests' });
  await w2.flush();

  const server = createServer();
  const client = new Client({ name: 'history-end-client', version: '1' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  try {
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    const call = args => client.callTool({ name: 'session', arguments: args });

    // 1. Latest events show running tool_started (name + start timestamp) and tool_finished
    const latest = await call({ action: 'history', session_handle: handle, workspace_path: workspace, from: 'end', limit: 4 });
    assert.notEqual(latest.isError, true, latest.content?.[0]?.text);
    const latestEvents = latest.structuredContent.events;
    assert.equal(latestEvents.length, 4);
    assert.deepEqual(
      latestEvents.map(e => e.type),
      ['tool_started', 'tool_finished', 'assistant_message', 'tool_started'],
    );
    const runningTool = latestEvents.at(-1);
    assert.equal(runningTool.name, 'run_tests');
    const latestText = latest.content[0].text;
    assert.ok(latestText.includes('### Turn 2'), 'preserves chronological turn heading');
    assert.ok(latestText.includes(`*Tool \`read_file\` started (${latestEvents[0].timestamp})*`));
    assert.ok(latestText.includes('*Tool `read_file` finished (success)*'));
    assert.ok(latestText.includes(`*Tool \`run_tests\` started (${runningTool.timestamp})*`));
    assert.ok(latestText.includes('Older page available. Pass cursor:'));
    assert.ok(latest.structuredContent.nextCursor);

    // 2. Continue backwards to start (omitting `from` works with backward cursor)
    const older1 = await call({
      action: 'history',
      session_handle: handle,
      workspace_path: workspace,
      cursor: latest.structuredContent.nextCursor,
      limit: 4,
    });
    assert.notEqual(older1.isError, true);
    assert.ok(older1.structuredContent.nextCursor);
    const older2 = await call({
      action: 'history',
      session_handle: handle,
      workspace_path: workspace,
      cursor: older1.structuredContent.nextCursor,
      limit: 4,
    });
    assert.notEqual(older2.isError, true);
    assert.equal(older2.structuredContent.nextCursor, null);
    assert.deepEqual(
      [...older2.structuredContent.events, ...older1.structuredContent.events, ...latestEvents].map(e => e.sequence),
      [1, 2, 3, 4, 5, 6, 7, 8, 9, 10],
    );

    // 3. messages action with from=end chooses latest messages after filtering out tool/lifecycle events
    const msgLatest = await call({ action: 'messages', session_handle: handle, workspace_path: workspace, from: 'end', limit: 2 });
    assert.notEqual(msgLatest.isError, true);
    assert.deepEqual(
      msgLatest.structuredContent.events.map(e => e.text),
      ['Turn 2 long work', 'Turn 2 progress'],
    );
    assert.doesNotMatch(msgLatest.content[0].text, /Tool `read_file`/);
    assert.ok(msgLatest.structuredContent.nextCursor);

    const msgOlder = await call({
      action: 'messages',
      session_handle: handle,
      workspace_path: workspace,
      from: 'end',
      limit: 2,
      cursor: msgLatest.structuredContent.nextCursor,
    });
    assert.deepEqual(
      msgOlder.structuredContent.events.map(e => e.text),
      ['Turn 1 question', 'Turn 1 answer'],
    );
    assert.equal(msgOlder.structuredContent.nextCursor, null);

    // 4. Workspace isolation and invalid `from`
    const wrongWs = await call({ action: 'history', session_handle: handle, workspace_path: otherWorkspace, from: 'end' });
    assert.equal(wrongWs.isError, true);
    const invalidFrom = await call({ action: 'history', session_handle: handle, workspace_path: workspace, from: 'middle' });
    assert.equal(invalidFrom.isError, true);
  } finally {
    await client.close().catch(() => {});
    await server.close().catch(() => {});
    fs.rmSync(workspace, { recursive: true, force: true });
    fs.rmSync(otherWorkspace, { recursive: true, force: true });
  }
});

test('backward fragment rendering labels older and newer adjacent pages accurately for user and assistant messages', async () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent8-session-frag-render-'));
  try {
    const handle = (await createSession('codex', workspace)).sessionHandle;
    const userText = 'U'.repeat(200000);
    const assistantText = 'A'.repeat(300000);
    const writer = createHistoryWriter(handle, workspace, 'codex', randomUUID());
    writer.accept({ type: 'user_message', text: userText });
    writer.accept({ type: 'assistant_message', messageId: 'big-a', text: assistantText });
    await writer.flush();

    // Backward walk across 3 assistant chunks (newest, middle, oldest) then 2 user chunks
    const bwd1 = await handleSession({ action: 'history', session_handle: handle, from: 'end', limit: 2 }, workspace);
    assert.match(bwd1.content[0].text, /\*\*Assistant \(codex\):\*\*/);
    assert.match(bwd1.content[0].text, /\*\[beginning of message on older page\.\.\.\]\*/);
    assert.doesNotMatch(bwd1.content[0].text, /continued from previous page/);
    assert.doesNotMatch(bwd1.content[0].text, /rest of message on newer/);
    assert.match(bwd1.content[0].text, /Older page available\. Pass cursor:/);

    const bwd2 = await handleSession(
      { action: 'history', session_handle: handle, cursor: bwd1.structuredContent.nextCursor, limit: 2 },
      workspace,
    );
    assert.match(bwd2.content[0].text, /\*\[beginning of message on older page\.\.\.\]\*/);
    assert.match(bwd2.content[0].text, /\*\[rest of message on newer \(previous\) page\]\*/);
    assert.doesNotMatch(bwd2.content[0].text, /message continued on next page/);

    const bwd3 = await handleSession(
      { action: 'history', session_handle: handle, cursor: bwd2.structuredContent.nextCursor, limit: 2 },
      workspace,
    );
    assert.doesNotMatch(bwd3.content[0].text, /beginning of message on older page/);
    assert.match(bwd3.content[0].text, /\*\[rest of message on newer \(previous\) page\]\*/);

    // User message split backwards: newest part first, then oldest part
    const bwd4 = await handleSession(
      { action: 'history', session_handle: handle, cursor: bwd3.structuredContent.nextCursor, limit: 2 },
      workspace,
    );
    assert.match(bwd4.content[0].text, /\*\*User:\*\*/);
    assert.match(bwd4.content[0].text, /\*\[beginning of message on older page\.\.\.\]\*/);
    assert.doesNotMatch(bwd4.content[0].text, /rest of message on newer/);

    const bwd5 = await handleSession(
      { action: 'history', session_handle: handle, cursor: bwd4.structuredContent.nextCursor, limit: 2 },
      workspace,
    );
    assert.match(bwd5.content[0].text, /\*\*User:\*\*/);
    assert.doesNotMatch(bwd5.content[0].text, /beginning of message on older page/);
    assert.match(bwd5.content[0].text, /\*\[rest of message on newer \(previous\) page\]\*/);
    assert.equal(bwd5.structuredContent.nextCursor, null);

    // Forward rendering still uses forward notices
    const fwd1 = await handleSession({ action: 'history', session_handle: handle, from: 'start', limit: 2 }, workspace);
    assert.match(fwd1.content[0].text, /\*\[message continued on next page\.\.\.\]\*/);
    assert.match(fwd1.content[0].text, /Next page available\. Pass cursor:/);
    const fwd2 = await handleSession(
      { action: 'history', session_handle: handle, cursor: fwd1.structuredContent.nextCursor, limit: 2 },
      workspace,
    );
    assert.match(fwd2.content[0].text, /\*\[continued from previous page\]\*/);
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true });
  }
});

// #264: the task action shows what a delegate is doing without disturbing it.
const { ownProcessIdentity } = require('../../../src/sessions/activity.ts');
const { execFileSync } = require('node:child_process');

async function progressTask(workspace, overrides = {}) {
  const taskHandle = `task_${randomUUID().replace(/-/g, '')}`;
  const sessionHandle = overrides.sessionHandle ?? (await createSession('claude', workspace)).sessionHandle;
  await writeTask({
    schemaVersion: 1,
    taskHandle,
    state: 'running',
    role: 'delegate',
    workspace,
    sessionHandle,
    backend: 'claude',
    model: null,
    serverPid: process.pid,
    serverIdentity: ownProcessIdentity(),
    startedAt: new Date(Date.now() - 90 * 60_000).toISOString(),
    timeoutMs: 3 * 3600_000,
    ...overrides,
  });
  return { taskHandle, sessionHandle };
}

test('task progress of a running delegate shows the running tool, recent events and the last text (#264)', async () => {
  const { taskHandle, sessionHandle } = await progressTask(tempDir);
  const writer = createHistoryWriter(sessionHandle, tempDir, 'claude', randomUUID());
  writer.accept({ type: 'turn_started' });
  writer.accept({ type: 'tool_started', toolId: 'tool-1', name: 'Read' });
  writer.accept({ type: 'tool_finished', toolId: 'tool-1', name: 'Read', success: true });
  writer.accept({ type: 'status', message: 'Running the test suite' });
  writer.accept({ type: 'assistant_message', messageId: 'msg-1', text: `${'x'.repeat(600)} LAST WORDS` });
  writer.accept({ type: 'tool_started', toolId: 'tool-2', name: 'Bash' });
  await writer.flush();

  const read = await handleSession({ action: 'task', task_handle: taskHandle });
  const text = read.content[0].text;
  assert.match(text, /still running/);
  assert.match(text, /Elapsed: 1h 30m of 3h 0m budget \(50%\)/);
  assert.match(text, /Current tool: Bash, running for/);
  assert.match(text, /tool finished: Read \(ok\)/);
  assert.match(text, /status: Running the test suite/);
  assert.match(text, /Last assistant text: \.\.\.x+ LAST WORDS/);
  const last = /Last assistant text: (.*)/.exec(text)[1];
  assert.ok(last.length <= 403, 'the last text is bounded');
  const { progress } = read.structuredContent;
  assert.equal(progress.currentTool.name, 'Bash');
  assert.equal(progress.currentTool.toolId, 'tool-2');
  assert.equal(progress.budgetMs, 3 * 3600_000);
  assert.ok(progress.elapsedMs >= 90 * 60_000);
  assert.ok(progress.recentEvents.length <= 10 && progress.recentEvents.length >= 5);
  assert.equal(read.structuredContent.result, undefined);
  // A temporary directory is no Git work tree: no file list, and no failure.
  assert.equal(progress.changedFiles, null);
  assert.doesNotMatch(text, /Changed files/);
  assert.equal(read.isError, undefined);
});

test('task progress does not report a finished tool as running (#264)', async () => {
  const { taskHandle, sessionHandle } = await progressTask(tempDir);
  const writer = createHistoryWriter(sessionHandle, tempDir, 'claude', randomUUID());
  writer.accept({ type: 'turn_started' });
  writer.accept({ type: 'tool_started', toolId: 'tool-1', name: 'Bash' });
  writer.accept({ type: 'tool_started', toolId: 'tool-2', name: 'Grep' });
  writer.accept({ type: 'tool_finished', toolId: 'tool-2', name: 'Grep', success: false });
  writer.accept({ type: 'tool_finished', toolId: 'tool-1', name: 'Bash', success: true });
  await writer.flush();
  const read = await handleSession({ action: 'task', task_handle: taskHandle });
  assert.match(read.content[0].text, /Current tool: none running/);
  assert.match(read.content[0].text, /tool finished: Grep \(error\)/);
  assert.equal(read.structuredContent.progress.currentTool, null);
});

test('task progress reports an unreadable history as unavailable, not as a failure (#264)', async () => {
  // A session without any history: the read fails, the task is still answered.
  const { taskHandle } = await progressTask(tempDir);
  const read = await handleSession({ action: 'task', task_handle: taskHandle });
  const text = read.content[0].text;
  assert.match(text, /state: running/);
  assert.match(text, /Recent events: unavailable/);
  assert.match(text, /Current tool: unavailable/);
  assert.match(text, /Elapsed: 1h 30m/);
  assert.equal(read.structuredContent.progress.recentEvents, 'unavailable');
  assert.equal(read.isError, undefined);
});

test('task progress lists the files changed in a Git workspace, bounded (#264)', async () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent8-progress-git-'));
  try {
    const git = (...args) => execFileSync('git', args, { cwd: repo, windowsHide: true });
    git('init', '-q');
    git('config', 'user.name', 'Fixture');
    git('config', 'user.email', 'fixture@example.invalid');
    fs.writeFileSync(path.join(repo, 'tracked.txt'), 'one\n');
    git('add', '.');
    git('commit', '-q', '-m', 'init');
    fs.writeFileSync(path.join(repo, 'tracked.txt'), 'two\n');
    for (let i = 0; i < 34; i++) fs.writeFileSync(path.join(repo, `new-${String(i).padStart(2, '0')}.txt`), 'x');
    const { taskHandle } = await progressTask(repo);
    const read = await handleSession({ action: 'task', task_handle: taskHandle });
    const text = read.content[0].text;
    const files = read.structuredContent.progress.changedFiles;
    assert.equal(files.since, 'uncommitted');
    assert.equal(files.total, 35);
    assert.equal(files.paths.length, 30);
    assert.ok(files.paths.some(change => change.path === 'new-00.txt' && change.kind === 'added'));
    assert.match(text, /Changed files uncommitted in the workspace \(by Git status\) \(35\):/);
    assert.match(text, /- A new-00\.txt/);
    assert.match(text, /- and 5 more/);
    // Finished: the result lists the changes, so the workspace is not read again.
    const { taskHandle: done } = await progressTask(repo, {
      state: 'completed',
      startedAt: '2026-01-01T10:00:00.000Z',
      finishedAt: '2026-01-01T11:30:00.000Z',
      result: { text: 'Done.', isError: false },
    });
    const finished = await handleSession({ action: 'task', task_handle: done });
    assert.equal(finished.structuredContent.progress.changedFiles, null);
    assert.match(finished.content[0].text, /Done\.[\s\S]*Progress:[\s\S]*Elapsed: 1h 30m of 3h 0m/);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('task progress redacts home paths and credentials from history-derived text (#264)', async () => {
  const { taskHandle, sessionHandle } = await progressTask(tempDir);
  const home = path.join(os.homedir(), 'private-project', 'notes.txt');
  const writer = createHistoryWriter(sessionHandle, tempDir, 'claude', randomUUID());
  writer.accept({ type: 'turn_started' });
  writer.accept({ type: 'assistant_message', messageId: 'msg-1', text: `Editing ${home} with api_key=supersecretvalue123 now` });
  writer.accept({ type: 'tool_started', toolId: `${home} api_key=supersecretvalue123`, name: 'Bash' });
  await writer.flush();
  const read = await handleSession({ action: 'task', task_handle: taskHandle });
  const all = `${read.content[0].text}\n${JSON.stringify(read.structuredContent.progress)}`;
  assert.ok(!all.includes(os.homedir()) && !all.includes(os.homedir().split(path.sep).join('/')), 'no home path');
  assert.ok(!all.includes(JSON.stringify(os.homedir()).slice(1, -1)), 'no escaped home path');
  assert.doesNotMatch(all, /supersecretvalue123/);
  assert.match(read.structuredContent.progress.lastAssistantText, /Editing ~/);
  assert.match(read.structuredContent.progress.currentTool.toolId, /^~/);
});

test('task progress scans past one page for a tool started earlier (#264)', async () => {
  const { taskHandle, sessionHandle } = await progressTask(tempDir);
  const writer = createHistoryWriter(sessionHandle, tempDir, 'claude', randomUUID());
  writer.accept({ type: 'turn_started' });
  writer.accept({ type: 'assistant_message', messageId: 'msg-1', text: 'Starting the long test run' });
  writer.accept({ type: 'tool_started', toolId: 'tool-long', name: 'Bash' });
  for (let i = 0; i < 70; i++) writer.accept({ type: 'status', message: `still testing ${i}` });
  await writer.flush();
  const { progress } = (await handleSession({ action: 'task', task_handle: taskHandle })).structuredContent;
  assert.equal(progress.currentTool.toolId, 'tool-long');
  assert.equal(progress.lastAssistantText, 'Starting the long test run');
  assert.equal(progress.recentEvents.length, 10);
});

test('task progress matches tool finishes by id only and reports an unprovable answer as unavailable (#264)', async () => {
  // A finish with another id does not close a different running invocation of the same tool.
  const first = await progressTask(tempDir);
  let writer = createHistoryWriter(first.sessionHandle, tempDir, 'claude', randomUUID());
  writer.accept({ type: 'turn_started' });
  writer.accept({ type: 'tool_started', toolId: 'tool-a', name: 'Bash' });
  writer.accept({ type: 'tool_finished', toolId: 'tool-b', name: 'Bash', success: true });
  await writer.flush();
  let read = await handleSession({ action: 'task', task_handle: first.taskHandle });
  assert.equal(read.structuredContent.progress.currentTool.toolId, 'tool-a');

  // The whole turn is read, but a finish matches no start: whether a tool runs is not known.
  const second = await progressTask(tempDir);
  writer = createHistoryWriter(second.sessionHandle, tempDir, 'claude', randomUUID());
  writer.accept({ type: 'turn_started' });
  writer.accept({ type: 'tool_finished', toolId: 'tool-x', name: 'Bash', success: true });
  await writer.flush();
  read = await handleSession({ action: 'task', task_handle: second.taskHandle });
  assert.equal(read.structuredContent.progress.currentTool, 'unavailable');
  assert.match(read.content[0].text, /Current tool: unavailable/);

  // The turn's start lies beyond the bounded scan and no open start was seen: not known either.
  const third = await progressTask(tempDir);
  writer = createHistoryWriter(third.sessionHandle, tempDir, 'claude', randomUUID());
  writer.accept({ type: 'turn_started' });
  writer.accept({ type: 'assistant_message', messageId: 'msg-1', text: 'early text' });
  for (let i = 0; i < 110; i++) {
    writer.accept({ type: 'tool_started', toolId: `t-${i}`, name: 'Read' });
    writer.accept({ type: 'tool_finished', toolId: `t-${i}`, name: 'Read', success: true });
  }
  await writer.flush();
  read = await handleSession({ action: 'task', task_handle: third.taskHandle });
  assert.equal(read.structuredContent.progress.currentTool, 'unavailable');
  assert.equal(read.structuredContent.progress.lastAssistantText, 'unavailable');
  assert.equal(read.structuredContent.progress.recentEvents.length, 10);
});

test('task progress redacts the whole last message before taking its end, and omits a partial one (#264)', async () => {
  const long = await progressTask(tempDir);
  let writer = createHistoryWriter(long.sessionHandle, tempDir, 'claude', randomUUID());
  writer.accept({ type: 'turn_started' });
  writer.accept({ type: 'assistant_message', messageId: 'msg-1', text: `Set password=${'q'.repeat(5000)} and done` });
  await writer.flush();
  let read = await handleSession({ action: 'task', task_handle: long.taskHandle });
  let all = `${read.content[0].text}\n${JSON.stringify(read.structuredContent.progress)}`;
  assert.doesNotMatch(all, /qqqq/, 'the end of a long secret is not shown');
  assert.match(read.structuredContent.progress.lastAssistantText, /REDACTED\]\*\*\* and done$/);

  // Larger than one page can hold whole: only a fragment is read, so its text is not shown.
  const large = await progressTask(tempDir);
  writer = createHistoryWriter(large.sessionHandle, tempDir, 'claude', randomUUID());
  writer.accept({ type: 'turn_started' });
  writer.accept({ type: 'assistant_message', messageId: 'msg-1', text: `password=${'z'.repeat(200 * 1024)} tail words` });
  await writer.flush();
  read = await handleSession({ action: 'task', task_handle: large.taskHandle });
  all = `${read.content[0].text}\n${JSON.stringify(read.structuredContent.progress)}`;
  assert.equal(read.structuredContent.progress.lastAssistantText, 'partial');
  assert.match(read.content[0].text, /Last assistant text: omitted/);
  assert.doesNotMatch(all, /zzzz|tail words/);
});

test('task progress takes the last text after redacting many short values that grow (#264)', async () => {
  const { taskHandle, sessionHandle } = await progressTask(tempDir);
  const writer = createHistoryWriter(sessionHandle, tempDir, 'claude', randomUUID());
  writer.accept({ type: 'turn_started' });
  // Each `password=x` (10 bytes) becomes a longer placeholder: together more than twice the input.
  const text = `${Array.from({ length: 3000 }, () => 'password=x').join(' ')} FINAL-MARKER-264`;
  writer.accept({ type: 'assistant_message', messageId: 'msg-1', text });
  await writer.flush();
  const read = await handleSession({ action: 'task', task_handle: taskHandle });
  const last = read.structuredContent.progress.lastAssistantText;
  assert.match(last, /FINAL-MARKER-264$/);
  assert.match(last, /REDACTED/);
  assert.doesNotMatch(last, /truncated/);
});

test('the root report leaves out the host clock reading of the record', async () => {
  const { createRoot, readRoot, reserveRootTask } = require('../../../src/sessions/roots.ts');
  const { rootHandle } = await createRoot();
  await reserveRootTask(rootHandle, { taskHandle: `task_${'c'.repeat(32)}` });
  assert.ok(readRoot(rootHandle).hostClock, 'the record holds a reading');
  const { structuredContent } = await handleSession({ action: 'root', root_handle: rootHandle });
  assert.equal(structuredContent.rootHandle, rootHandle);
  assert.equal('hostClock' in structuredContent, false);
});

test('the root report shows a task with a damaged record as unreadable and the others as they are (#412)', async () => {
  const { createRoot, reserveRootTask, endRootTask } = require('../../../src/sessions/roots.ts');
  const { rootHandle } = await createRoot();
  const [damaged, completed] = [createTaskHandle(), createTaskHandle()];
  for (const taskHandle of [damaged, completed]) {
    await reserveRootTask(rootHandle, { taskHandle });
    await endRootTask(rootHandle, taskHandle);
    const at = new Date().toISOString();
    const base = { schemaVersion: 1, taskHandle, workspace: tempDir, sessionHandle: 'syn_sess_report', backend: 'codex', model: null };
    await writeTask({ ...base, state: 'completed', serverPid: process.pid, startedAt: at, finishedAt: at });
  }
  storeRecord(damaged, '{"schemaVersion":1,"ta');
  const report = await handleSession({ action: 'root', root_handle: rootHandle });
  assert.deepEqual(
    report.structuredContent.tasks.map(task => [task.taskHandle, task.state]),
    [
      [damaged, 'unreadable'],
      [completed, 'completed'],
    ],
  );
  assert.ok(report.content[0].text.includes(`${damaged}: unreadable (its record cannot be read)`), report.content[0].text);
});

/** Runs `fn` with a data directory of its own and `coagent8_HISTORY` as given, and restores both. */
async function withDataDir(historyMode, fn) {
  const saved = { dir: process.env.coagent8_DIR, history: process.env.coagent8_HISTORY };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent8-history-removal-'));
  const setHistory = mode => {
    if (mode === undefined) delete process.env.coagent8_HISTORY;
    else process.env.coagent8_HISTORY = mode;
  };
  process.env.coagent8_DIR = dir;
  setHistory(historyMode);
  try {
    await openState();
    await fn(dir);
  } finally {
    // Windows refuses to remove an open database.
    closeState();
    process.env.coagent8_DIR = saved.dir;
    setHistory(saved.history);
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/** Stores a session with a finished one-turn history, whatever `coagent8_HISTORY` says. */
async function storedHistory(workspace) {
  const { sessionHandle: handle } = await createSession('agy', workspace);
  const mode = process.env.coagent8_HISTORY;
  delete process.env.coagent8_HISTORY;
  try {
    const writer = createHistoryWriter(handle, workspace, 'agy', randomUUID());
    writer.accept({ type: 'turn_started' });
    writer.accept({ type: 'user_message', text: 'PRIVATE_HISTORY_TEXT' });
    writer.accept({ type: 'turn_finished', status: 'completed' });
    await writer.flush();
  } finally {
    if (mode !== undefined) process.env.coagent8_HISTORY = mode;
  }
  const log = path.join(process.env.coagent8_DIR, 'history', `${handle}.jsonl`);
  return { handle, log, snapshot: log.slice(0, -1) };
}

/** For a test that damages, holds or measures the files of a history: the database has none. */
const inFilesOnly = { skip: usesDatabase() && 'the store has no history files' };

// Damage keeps the size, so the recorded directory total stays the one of the files on disk.
const damageLine = (file, index) => {
  const lines = fs.readFileSync(file, 'utf8').split('\n');
  lines[index] = lines[index].slice(0, 20).padEnd(lines[index].length, 'x');
  fs.writeFileSync(file, lines.join('\n'));
};
const damageSnapshot = file => fs.writeFileSync(file, fs.readFileSync(file, 'utf8').slice(0, -10) + 'x'.repeat(10));
const nameWorkspace = (file, workspace) => {
  const [first, ...rest] = fs.readFileSync(file, 'utf8').split('\n');
  fs.writeFileSync(file, [JSON.stringify({ ...JSON.parse(first), workspace }), ...rest].join('\n'));
};
const daysAgo = days => new Date(Date.now() - days * 24 * 3600 * 1000);
/** A history is stored, in the file store with both of its files. */
const assertWhole = (handle, message) => {
  const files = ['.jsonl', '.json'].map(extension => path.join(process.env.coagent8_DIR, 'history', handle + extension));
  assert.ok(usesDatabase() ? hasHistory(handle) : files.every(fs.existsSync), message);
};
const closeAndDelete = (handle, workspace) => handleSession({ action: 'close', session_handle: handle, delete_history: true }, workspace);

/** The recorded directory total equals the bytes of the archives on disk; the database keeps no such total. */
function assertTotalMatchesDisk() {
  if (usesDatabase()) return;
  const dir = path.join(process.env.coagent8_DIR, 'history');
  const onDisk = fs
    .readdirSync(dir)
    .filter(name => /^syn_sess_.*\.jsonl?$/.test(name))
    .reduce((sum, name) => sum + fs.statSync(path.join(dir, name)).size, 0);
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, '.capacity.meta'), 'utf8')).totalBytes, onDisk);
}

for (const [name, damage] of [
  ['an event line, with the header left', h => (damageLine(h.log, 1), damageSnapshot(h.snapshot), dropRecord(h))],
  ['the header line, with the snapshot left', h => (damageLine(h.log, 0), dropRecord(h))],
  ['every file, with the session record left', h => (damageLine(h.log, 0), damageSnapshot(h.snapshot))],
]) {
  test(`close with delete_history removes a history damaged in ${name} (#421)`, inFilesOnly, () =>
    withDataDir(undefined, async dir => {
      await storedHistory(dir);
      const damaged = await storedHistory(dir);
      damage(damaged);
      const answer = await closeAndDelete(damaged.handle, dir);
      assert.equal(fs.existsSync(damaged.log), false);
      assert.equal(fs.existsSync(damaged.snapshot), false);
      assert.notEqual(answer.isError, true, answer.content[0].text);
      assert.match(answer.content[0].text, /history was removed/);
      assertTotalMatchesDisk();
    }),
  );
}

function dropRecord({ handle }) {
  removeRecord(handle);
}

test('a damaged history nobody can be named for stays, is named with its folder, and keeps no task text (#421)', inFilesOnly, () =>
  withDataDir(undefined, async dir => {
    const damaged = await storedHistory(dir);
    damageLine(damaged.log, 0);
    damageSnapshot(damaged.snapshot);
    dropRecord(damaged);
    const taskHandle = createTaskHandle();
    await writeTask({
      schemaVersion: 1,
      taskHandle,
      state: 'completed',
      role: 'delegate',
      workspace: dir,
      sessionHandle: damaged.handle,
      backend: 'agy',
      model: 'fixture',
      serverPid: process.pid,
      startedAt: new Date().toISOString(),
      finishedAt: new Date().toISOString(),
      originalTask: 'Stored task text',
    });
    const answer = await closeAndDelete(damaged.handle, dir);
    const { text } = answer.content[0];
    assert.equal(answer.isError, true);
    assert.ok(fs.existsSync(damaged.log) && fs.existsSync(damaged.snapshot), 'nothing is removed without an owner');
    for (const file of [damaged.log, damaged.snapshot]) assert.ok(text.includes(path.basename(file)), text);
    assert.ok(text.includes(redactDiagnostic(path.dirname(damaged.log))), text);
    assert.doesNotMatch(text, /history was removed|PRIVATE_HISTORY_TEXT/);
    assert.equal(readTask(taskHandle).originalTask, undefined);
    assert.match(text, /task text was removed from 1/);
  }),
);

test('a damaged history that any readable source assigns to another workspace is refused (#421)', inFilesOnly, () =>
  withDataDir(undefined, async dir => {
    const other = path.join(dir, 'other');
    fs.mkdirSync(other);
    const sources = {
      log: h => (nameWorkspace(h.log, canonicalPath(other)), damageLine(h.log, 1), damageSnapshot(h.snapshot)),
      snapshot: h => (nameWorkspace(h.snapshot, canonicalPath(other)), damageLine(h.log, 0)),
      'snapshot against the log': h => (nameWorkspace(h.snapshot, canonicalPath(other)), damageLine(h.log, 1)),
    };
    for (const [source, prepare] of Object.entries(sources)) {
      for (const withRecord of [true, false]) {
        const foreign = await storedHistory(dir);
        prepare(foreign);
        if (!withRecord) dropRecord(foreign);
        const answer = await closeAndDelete(foreign.handle, dir);
        assert.equal(answer.isError, true, source);
        assert.match(answer.content[0].text, /workspace mismatch/, source);
        assert.ok(fs.existsSync(foreign.log) && fs.existsSync(foreign.snapshot), source);
      }
    }
    const recorded = await storedHistory(dir);
    damageLine(recorded.log, 0);
    damageSnapshot(recorded.snapshot);
    await assert.rejects(closeAndDelete(recorded.handle, other), /workspace mismatch/);
    assert.ok(fs.existsSync(recorded.log) && fs.existsSync(recorded.snapshot));
  }),
);

test('a history file that cannot be removed is reported with what was removed (#421)', inFilesOnly, () =>
  withDataDir(undefined, async dir => {
    const stored = await storedHistory(dir);
    const fsp = require('node:fs/promises');
    const { rm } = fsp;
    fsp.rm = async (file, ...rest) => {
      if (file === stored.snapshot) throw Object.assign(new Error('held open'), { code: 'EPERM' });
      return rm.call(fsp, file, ...rest);
    };
    let answer;
    try {
      answer = await closeAndDelete(stored.handle, dir);
    } finally {
      fsp.rm = rm;
    }
    assert.equal(answer.isError, true);
    assert.equal(fs.existsSync(stored.snapshot), true);
    assert.equal(fs.existsSync(stored.log), false);
    assert.match(answer.content[0].text, new RegExp(`${path.basename(stored.snapshot)} \\(EPERM\\)`));
    assert.match(answer.content[0].text, new RegExp(`Removed: ${path.basename(stored.log)}\\.`));
    assertTotalMatchesDisk();
  }),
);

test('with coagent8_HISTORY=off, delete_history removes the stored history (#422)', () =>
  withDataDir('off', async dir => {
    await storedHistory(dir);
    const stored = await storedHistory(dir);
    const answer = await closeAndDelete(stored.handle, dir);
    assert.equal(hasHistory(stored.handle), false);
    assert.match(answer.content[0].text, /closed successfully.*history was removed/);
    assertTotalMatchesDisk();
  }));

for (const mode of [undefined, 'off']) {
  test(`a close removes expired histories, damaged ones too, and keeps recent ones (history ${mode ?? 'on'}, #422)`, () =>
    withDataDir(mode, async dir => {
      const [expired, damaged, recent, closing, running] = [
        await storedHistory(dir),
        await storedHistory(dir),
        await storedHistory(dir),
        await storedHistory(dir),
        await storedHistory(dir),
      ];
      if (usesDatabase()) damageFirstEvent(damaged.handle);
      else (damageLine(damaged.log, 0), damageSnapshot(damaged.snapshot));
      for (const { handle } of [expired, damaged, running]) ageHistory(handle, daysAgo(9));
      ageHistory(recent.handle, daysAgo(6));
      const turn = await acquireSessionTurn(running.handle);
      assert.equal(turn.ok, true);
      await handleSession({ action: 'close', session_handle: closing.handle }, dir);
      for (const { handle } of [expired, damaged]) assert.equal(hasHistory(handle), false);
      for (const { handle } of [recent, closing]) assertWhole(handle);
      assertWhole(running.handle, 'the history of a running turn stays, whatever its age');
      assertTotalMatchesDisk();
      await releaseSessionTurn(running.handle, turn.data.token);
    }));
}

test('closing with delete_history says that an expired history of the open session was removed', () =>
  withDataDir(undefined, async dir => {
    const [closing, expired] = [await storedHistory(dir), await storedHistory(dir)];
    for (const { handle } of [closing, expired]) ageHistory(handle, daysAgo(9));
    const answer = await closeAndDelete(closing.handle, dir);
    assert.match(answer.content[0].text, /closed successfully.*history was removed/);
    for (const { handle } of [closing, expired]) assert.equal(hasHistory(handle), false);
    assertTotalMatchesDisk();
  }));

test('closing with delete_history creates no history directory when nothing was archived (#422)', () =>
  withDataDir('off', async dir => {
    const { sessionHandle } = await createSession('agy', dir);
    const writer = createHistoryWriter(sessionHandle, dir, 'agy', randomUUID());
    writer.accept({ type: 'turn_started' });
    await writer.flush();
    const answer = await closeAndDelete(sessionHandle, dir);
    assert.match(answer.content[0].text, /No stored history was found/);
    // With the database a fence stands there.
    assert.equal(fs.statSync(path.join(dir, 'history'), { throwIfNoEntry: false })?.isDirectory() ?? false, false);
  }));

test('a session record that cannot be read after the close is a failed removal of the history, not of the close', () =>
  withDataDir(undefined, async dir => {
    const { handle } = await storedHistory(dir);
    const { sessions } = state();
    const { read } = sessions;
    let failures = 0;
    sessions.read = target => {
      const record = read.call(sessions, target);
      if (record.state !== 'closed' || failures++) return record;
      throw new Error('fixture failure');
    };
    const answer = await closeAndDelete(handle, dir).finally(() => (sessions.read = read));
    assert.equal(answer.isError, true);
    assert.match(answer.content[0].text, /closed successfully.*History removal failed: fixture failure/);
    assertWhole(handle);
    assert.match((await closeAndDelete(handle, dir)).content[0].text, /history was removed/);
  }));

/** Replaces one `fs/promises` function while `fn` runs. */
async function withPatchedFs(name, replace, fn) {
  const fsp = require('node:fs/promises');
  const original = fsp[name];
  fsp[name] = replace(original.bind(fsp));
  try {
    return await fn();
  } finally {
    fsp[name] = original;
  }
}

/** Fails calls of an `fs/promises` function whose first argument is `file`. */
const failFor =
  (file, code) =>
  original =>
  async (...args) => {
    if (args[0] === file) throw Object.assign(new Error(`fixture ${code}`), { code });
    return original(...args);
  };

for (const [name, silent, owner, damage] of [
  ['log', 'log', 'snapshot', h => damageLine(h.log, 0)],
  ['snapshot', 'snapshot', 'log', h => damageSnapshot(h.snapshot)],
]) {
  test(`when a damaged ${name} cannot be removed, the only file that names the owner stays, so a retry works (#421)`, inFilesOnly, () =>
    withDataDir(undefined, async dir => {
      const stored = await storedHistory(dir);
      damage(stored);
      dropRecord(stored);
      const answer = await withPatchedFs('rm', failFor(stored[silent], 'EPERM'), () => closeAndDelete(stored.handle, dir));
      assert.equal(answer.isError, true);
      assert.ok(fs.existsSync(stored[silent]) && fs.existsSync(stored[owner]));
      for (const file of [stored.log, stored.snapshot]) assert.ok(answer.content[0].text.includes(`${path.basename(file)} (`));
      assert.doesNotMatch(answer.content[0].text, /Removed:/);
      const retried = await closeAndDelete(stored.handle, dir);
      assert.match(retried.content[0].text, /history was removed/);
      assert.ok(!fs.existsSync(stored.log) && !fs.existsSync(stored.snapshot));
      assertTotalMatchesDisk();
    }),
  );
}

test('a sweep during delete_history does not make the removed bytes count twice (#421)', inFilesOnly, () =>
  withDataDir(undefined, async dir => {
    await storedHistory(dir);
    const stored = await storedHistory(dir);
    let swept = false;
    const sweepAfterRemoval =
      rm =>
      async (file, ...rest) => {
        await rm(file, ...rest);
        if (file !== stored.log || swept) return;
        swept = true;
        // The sweep either runs whole here or finds the directory locked by the removal.
        await pruneHistoryDirectory({ wait: 50 }).catch(err => assert.equal(err.name, 'LockTimeoutError'));
      };
    const answer = await withPatchedFs('rm', sweepAfterRemoval, () => closeAndDelete(stored.handle, dir));
    assert.equal(swept, true);
    assert.match(answer.content[0].text, /history was removed/);
    assertTotalMatchesDisk();
  }),
);

test('the header of a log over the size limit still names its workspace (#421)', inFilesOnly, () =>
  withDataDir(undefined, async dir => {
    const other = path.join(dir, 'other');
    fs.mkdirSync(other);
    for (const [workspace, isOwner] of [
      [dir, true],
      [other, false],
    ]) {
      const stored = await storedHistory(dir);
      fs.truncateSync(stored.log, 11 * 1024 * 1024);
      damageSnapshot(stored.snapshot);
      dropRecord(stored);
      const answer = await closeAndDelete(stored.handle, workspace);
      assert.match(answer.content[0].text, isOwner ? /history was removed/ : /workspace mismatch/);
      assert.equal(fs.existsSync(stored.log), !isOwner);
      assert.equal(fs.existsSync(stored.snapshot), !isOwner);
    }
  }),
);

test('delete_history names the files that stay when one cannot be read or the storage is busy (#421)', inFilesOnly, () =>
  withDataDir(undefined, async dir => {
    const stored = await storedHistory(dir);
    const assertStays = (answer, reason) => {
      const { text } = answer.content[0];
      assert.equal(answer.isError, true);
      assert.match(text, reason);
      for (const file of [stored.log, stored.snapshot]) {
        assert.ok(fs.existsSync(file));
        assert.ok(text.includes(path.basename(file)), text);
      }
    };
    assertStays(await withPatchedFs('open', failFor(stored.log, 'EACCES'), () => closeAndDelete(stored.handle, dir)), /EACCES/);
    const lock = path.join(path.dirname(stored.log), `${stored.handle}.lock`);
    assertStays(await withFileLock(lock, () => closeAndDelete(stored.handle, dir)), /busy, so nothing was removed/);
  }),
);

test('a failed removal of stored task text is reported beside the removed history (#421)', () =>
  withDataDir(undefined, async dir => {
    const stored = await storedHistory(dir);
    const taskHandle = createTaskHandle();
    await writeTask({
      schemaVersion: 1,
      taskHandle,
      state: 'completed',
      role: 'delegate',
      workspace: dir,
      sessionHandle: stored.handle,
      backend: 'agy',
      model: 'fixture',
      serverPid: process.pid,
      startedAt: new Date().toISOString(),
      finishedAt: new Date().toISOString(),
      originalTask: 'Stored task text',
    });
    const endInterception = interceptWrites(handle => {
      if (handle === taskHandle) throw Object.assign(new Error('fixture ENOSPC'), { code: 'ENOSPC' });
    });
    let answer;
    try {
      answer = await closeAndDelete(stored.handle, dir);
    } finally {
      endInterception();
    }
    assert.equal(answer.isError, true);
    assert.match(answer.content[0].text, /closed successfully.*history was removed.*task text failed.*ENOSPC/);
    assert.doesNotMatch(answer.content[0].text, /task text was removed/);
    assert.equal(hasHistory(stored.handle), false);
    assert.equal(readTask(taskHandle).originalTask, 'Stored task text');
  }));
