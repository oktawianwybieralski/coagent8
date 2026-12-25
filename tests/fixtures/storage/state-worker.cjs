'use strict';

/**
 * A process that uses the state of a data directory as one server of several does, driven over the
 * Node.js IPC channel like `database-worker.cjs`.
 */
require('tsx/cjs');
const { randomBytes } = require('node:crypto');
const fs = require('node:fs');
const { setTimeout: delay } = require('node:timers/promises');
const { handleSession } = require('../../../src/mcp/tools/session.tool.ts');
const { endRootTask, reserveRootTask } = require('../../../src/sessions/roots.ts');
const { createHistoryWriter } = require('../../../src/sessions/history/index.ts');
const { acquireSessionTurn, createSession, releaseSessionTurn } = require('../../../src/sessions/session.ts');
const { closeState, openState, state } = require('../../../src/sessions/state.ts');
const { isTaskFinished, readTask } = require('../../../src/sessions/tasks.ts');
const { runWaitCli } = require('../../../src/sessions/wait-cli.ts');

/** The running `wait` command: its exit code and output. */
let waited;

const commands = {
  /** Runs `coagent8 wait`, which opens the state itself, and answers once it has found the task running. */
  async startWait({ taskHandle }) {
    closeState();
    let out = '';
    const sink = { write: chunk => ((out += chunk), true) };
    const { signal } = new AbortController();
    const looked = new Promise(resolve => {
      // The command listens to its signal only while it pauses between two looks at the task.
      const listen = signal.addEventListener.bind(signal);
      signal.addEventListener = (...args) => {
        listen(...args);
        resolve('waiting');
      };
    });
    waited = runWaitCli([taskHandle, '--timeout-ms', '60000'], sink, sink, signal).then(code => ({ code, out }));
    return Promise.race([looked, waited]);
  },
  endOfWait: () => waited,
  /** Reserves tasks in a root until its limit refuses one. */
  async reserveAll({ rootHandle }) {
    const reserved = [];
    for (;;) {
      const taskHandle = `task_${randomBytes(16).toString('hex')}`;
      try {
        await reserveRootTask(rootHandle, { taskHandle });
      } catch (err) {
        if (err.code === 'ROOT_LIMIT') return reserved;
        throw err;
      }
      reserved.push(taskHandle);
    }
  },
  /** Ends its tasks one after another, each with a write of its own. */
  async endAll({ rootHandle, tasks }) {
    for (const task of tasks) await endRootTask(rootHandle, task);
  },
  /**
   * Sends a message to a task and answers with the started task, or with the refusal.
   * @param at - When to send, in epoch milliseconds, so that several processes do it at once.
   * @param form - A file that the consent form creates; the form is approved once the file is gone.
   * @param turnScript - The script of the CLI fixture for the turns this process starts from now on.
   */
  async send({ taskHandle, workspace, at = 0, form, turnScript }) {
    if (turnScript) process.env.CODEX_FIXTURE_TURN_SCRIPT = turnScript;
    const askConsent = async () => {
      fs.writeFileSync(form, '');
      while (fs.existsSync(form)) await delay(5);
      return { approved: true, remember: false };
    };
    await delay(Math.max(0, at - Date.now()));
    try {
      const answer = await handleSession({ action: 'send', task_handle: taskHandle, message: 'Go on' }, workspace, { askConsent });
      return { task: answer.structuredContent?.taskHandle, text: answer.content[0].text };
    } catch (err) {
      return { code: err.code, message: err.message };
    }
  },
  async endOfTask({ taskHandle }) {
    while (!isTaskFinished(readTask(taskHandle).state)) await delay(10);
    return readTask(taskHandle);
  },
  /** Stores messages of this size in a history of its own until the total limit refuses one. */
  async fillHistory({ workspace, bytes }) {
    const { sessionHandle } = await createSession('agy', workspace);
    // A running turn: no other process may remove the history to make room.
    await acquireSessionTurn(sessionHandle);
    const writer = createHistoryWriter(sessionHandle, workspace, 'agy', 'turn');
    for (let stored = 0; ; stored++) {
      writer.accept({ type: 'assistant_message', messageId: `m${stored}`, text: 'x'.repeat(bytes) });
      try {
        await writer.flush();
      } catch (err) {
        if (/total limit/.test(err.message)) return stored;
        throw err;
      }
    }
  },
  /**
   * Appends this many events to the history of a turn, one by one, at the same time as the processes of the other turns.
   * @returns The number of different revisions seen, one look after each append.
   */
  async appendHistory({ turn, turnIds, count }) {
    const { history } = state();
    const append = history.appender(turn);
    const revisions = new Set();
    for (let i = 0; i < count; i++) {
      await append([{ type: 'warning', message: `${turn.turnId} ${i}` }], false);
      let { revision, events } = await history.read(turn.handle);
      revisions.add(revision);
      // Nobody goes on before everybody has begun.
      while (i === 0 && !turnIds.every(id => events.some(e => e.turnId === id))) {
        await delay(1);
        ({ events } = await history.read(turn.handle));
      }
    }
    return revisions.size;
  },
  async takeTurn({ sessionHandle }) {
    return (await acquireSessionTurn(sessionHandle)).ok;
  },
  async endTurn({ sessionHandle }) {
    return (await releaseSessionTurn(sessionHandle)).ok;
  },
};

process.on('message', async ({ command, ...rest }) => {
  try {
    process.send({ result: (await commands[command](rest)) ?? null });
  } catch (err) {
    process.send({ error: err.stack });
  }
});
process.on('disconnect', () => process.exit());
openState().then(() => process.send({ result: 'ready' }));
