'use strict';

/**
 * A process that uses the state of a data directory as one server of several does, driven over the
 * Node.js IPC channel like `database-worker.cjs`.
 */
require('tsx/cjs');
const { randomBytes } = require('node:crypto');
const { endRootTask, reserveRootTask } = require('../../../src/sessions/roots.ts');
const { acquireSessionTurn, releaseSessionTurn } = require('../../../src/sessions/session.ts');
const { closeState, openState } = require('../../../src/sessions/state.ts');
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
  /** Ends its tasks one after another, so that every write changes the one of another process. */
  async endAll({ rootHandle, tasks }) {
    for (const task of tasks) await endRootTask(rootHandle, task);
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
