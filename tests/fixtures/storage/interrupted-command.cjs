'use strict';

/**
 * Runs the command line of its arguments through `runCli`. The migration stops when the sessions are moved and the tasks
 * are not: the process says `held` on stdout, and goes on once the interruption reached the command.
 */
require('tsx/cjs');
const fs = require('node:fs');
const { interceptOperations } = require('../../helpers/disk-operations.cjs');
const { runCli } = require('../../../src/index.ts');

// Windows ends a process that gets a signal from another one, so there the signal of Ctrl+C is raised in here.
if (process.platform === 'win32') process.once('message', () => process.emit('SIGINT'));

interceptOperations({
  async before({ name, target }) {
    if (name !== 'rename' || !/delegations > .*delegations\.backup-/.test(target)) return;
    // This listener comes after the one of the command.
    const interrupted = new Promise(resolve => process.once('SIGINT', () => setImmediate(resolve)));
    // A signal listener does not keep the event loop alive, and a real migration would have disk operations pending:
    // without this timer Node.js can end the process while the migration is held.
    const alive = setInterval(() => {}, 1000);
    fs.writeSync(1, 'held\n');
    await interrupted;
    clearInterval(alive);
  },
});
process.send({ result: 'ready' });
const loadSetupCli = async () => require('../../../src/integrations/setup-cli.ts');
runCli(process.argv.slice(2), undefined, { loadSetupCli }).then(code => {
  process.exitCode = code;
});
