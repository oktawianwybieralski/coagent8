'use strict';

const { fork } = require('node:child_process');
const { once } = require('node:events');

/**
 * Starts a fixture script that answers each message `{ command, ...arguments }` on the Node.js IPC
 * channel with `{ result }` or `{ error }`, and reports once when it is ready. The end of the test kills it.
 */
async function startWorker(t, script, args = []) {
  const child = fork(script, args, { stdio: ['ignore', 'pipe', 'pipe', 'ipc'], windowsHide: true });
  const exited = once(child, 'exit');
  let stdout = '';
  let stderr = '';
  let onOutput = () => {};
  child.stdout.setEncoding('utf8').on('data', text => {
    stdout += text;
    onOutput();
  });
  child.stderr.setEncoding('utf8').on('data', text => (stderr += text));
  const kill = async () => {
    child.kill('SIGKILL');
    await exited;
  };
  t.after(kill);

  const reply = async () => {
    const answer = await Promise.race([
      once(child, 'message').then(([message]) => message),
      exited.then(([code, signal]) => ({ error: `the worker ended (${code ?? signal}): ${stderr}` })),
    ]);
    if (answer.error) throw new Error(answer.error);
    return answer.result;
  };
  await reply();
  return {
    kill,
    /** The exit code and the signal, once the process has ended. */
    exited,
    /** Sends SIGINT as Ctrl+C does; on Windows a message, for which the script raises it itself. */
    interrupt() {
      if (process.platform === 'win32') child.send('interrupt');
      else child.kill('SIGINT');
    },
    stdout: () => stdout,
    /** Sends a message that has no answer of its own. */
    send: command => void child.send({ command }),
    /** Waits until the output satisfies `ready`, or the process ends. */
    async output(ready) {
      const seen = new Promise(resolve => {
        onOutput = () => ready(stdout) && resolve();
        onOutput();
      });
      await Promise.race([seen, exited.then(() => Promise.reject(new Error(`the worker ended: ${stderr}`)))]);
    },
    call(command, rest = {}) {
      const answer = reply();
      child.send({ command, ...rest });
      return answer;
    },
    /** Starts a command that never answers and waits until its output satisfies `ready`. */
    async runUntil(command, rest, ready) {
      const seen = new Promise(resolve => {
        onOutput = () => ready(stdout) && resolve();
      });
      child.send({ command, ...rest });
      const failed = reply().then(result => {
        throw new Error(`${command} ended with ${JSON.stringify(result)}`);
      });
      failed.catch(() => {}); // After `seen` the worker is killed, which ends this wait too.
      await Promise.race([seen, failed]);
    },
  };
}

const startWorkers = (t, script, count) => Promise.all(Array.from({ length: count }, () => startWorker(t, script)));

module.exports = { startWorker, startWorkers };
