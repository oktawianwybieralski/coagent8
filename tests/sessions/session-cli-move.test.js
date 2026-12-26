/** `coagent8 session` when it is the first to need the state and moves the data of 0.8 into the database (#474). */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

process.env.COAGENT8_TEST_STATE = 'sqlite';
const { runSessionCli } = require('../../src/sessions/session-cli.ts');
const { closeState } = require('../../src/sessions/state.ts');
const { SESSIONS, contentsOf, createCase, namesIn } = require('../helpers/migration-case.cjs');
const { startWorker } = require('../helpers/worker.cjs');

const COMMAND = path.join(__dirname, '../fixtures/storage/interrupted-command.cjs');
const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'coagent8-session-cli-move-')));
const { coagent8_DIR: dataBefore, coagent8_SESSIONS_DIR: sessionsBefore } = process.env;
const restore = (name, value) => {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
};
test.afterEach(() => {
  closeState();
  restore('coagent8_DIR', dataBefore);
  restore('coagent8_SESSIONS_DIR', sessionsBefore);
});
test.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }));

for (const args of [['list'], ['history', SESSIONS[0]]]) {
  test(`session ${args[0]} prints an error of the migration to its end`, async () => {
    const { dataDir } = createCase(path.join(root, `refused-${args[0]}`));
    process.env.coagent8_DIR = dataDir;
    process.env.coagent8_SESSIONS_DIR = dataDir;
    let text = '';
    const sink = { write: chunk => ((text += chunk), true) };
    assert.equal(await runSessionCli(args, sink, sink), 1);
    assert.match(text, /^Error: The sessions folder .* move the session files there, and start again\.\n$/);
  });

  test(`an interrupted session ${args[0]} cancels its migration and ends once the folders are back`, async t => {
    const { dataDir, folders } = createCase(path.join(root, `interrupted-${args[0]}`));
    const before = contentsOf(folders);
    process.env.coagent8_DIR = dataDir;
    delete process.env.coagent8_SESSIONS_DIR;
    const command = await startWorker(t, COMMAND, ['session', ...args]);
    await command.output(text => text.includes('held'));
    assert.notDeepEqual(contentsOf(folders), before, 'the sessions are moved');
    command.interrupt();
    assert.deepEqual(await command.exited, [130, null]);
    assert.deepEqual(contentsOf(folders), before);
    assert.deepEqual(namesIn(dataDir), ['delegations', 'history', 'sessions']);
  });
}
