const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

// #186: a start without free descriptors is a failed start. Node reports it in an event that ends the
// process when nobody listens, so each case runs in a process of its own with a low descriptor limit.

const skip = process.platform === 'win32' ? 'POSIX descriptor limits' : false;

/** Starts a CLI with 0 to 15 free descriptors and prints each outcome; the counts around the need of a start fail in different places. */
const owner = `
require('tsx/cjs');
const fs = require('node:fs');
const { runCommand, activeProcesses } = require('./src/execution/process.ts');
const { withStdioRpc } = require('./src/integrations/rpc.ts');
const [kind, guard] = process.argv.slice(1);
const env = { ...process.env };
if (guard === 'unguarded') {
  // Without bash such a name starts the CLI without a guard.
  env['a-b'] = '1';
  const exists = fs.existsSync;
  fs.existsSync = file => file !== '/bin/bash' && exists(file);
}
const cli = ['-c', 'exit 0'];
const start = {
  run: () => runCommand('/bin/sh', cli, { env }).then(result => result.error ? [result.error.code, result.error.message] : [result.status]),
  probe: () => withStdioRpc('/bin/sh', cli, async () => 'completed', { env }).then(value => [value], error => ['rejected', error.message]),
}[kind];
(async () => {
  const outcomes = [await start()];
  for (let free = 0; free < 16; free++) {
    const held = [];
    try {
      for (;;) held.push(fs.openSync('/dev/null', 'r'));
    } catch (error) {
      if (error.code !== 'EMFILE') throw error;
    }
    for (const descriptor of held.splice(0, free)) fs.closeSync(descriptor);
    outcomes.push(await start());
    for (const descriptor of held) fs.closeSync(descriptor);
  }
  console.log(JSON.stringify({ outcomes, active: activeProcesses.size }));
})();`;

for (const kind of ['run', 'probe']) {
  for (const guard of ['guarded', 'unguarded']) {
    test(`a ${guard} ${kind} without free descriptors fails alone and its process lives on (#186)`, { skip }, () => {
      const limited = ['-c', 'ulimit -n 128 && exec "$@"', 'limited', process.execPath, '-e', owner, kind, guard];
      const result = spawnSync('/bin/sh', limited, { cwd: path.resolve(__dirname, '../..'), encoding: 'utf8', timeout: 60_000 });
      assert.deepEqual([result.status, result.signal], [0, null], result.stderr);
      const { outcomes, active } = JSON.parse(result.stdout);
      const [warm, none, ...rest] = outcomes;
      const failed = kind === 'run' ? 'PROCESS_ERROR' : 'rejected';
      assert.deepEqual(warm, ['completed']);
      assert.equal(none[0], failed);
      assert.deepEqual(rest.at(-1), ['completed'], 'a start works again with free descriptors');
      for (const [status, message] of [none, ...rest]) {
        if (status === 'completed') continue;
        assert.equal(status, failed);
        assert.match(message, /too many open files .*\/sh\.$/);
      }
      assert.equal(active, 0, 'no failed start stays registered');
    });
  }
}
