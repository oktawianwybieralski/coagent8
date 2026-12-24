// A backend fixture whose turn starts a descendant, as a build or an MCP server of a real CLI is.
// HEARTBEAT_CLI names the backend fixture that answers; HEARTBEAT_DIR receives the evidence of each
// launch whose prompt contains HEARTBEAT, so probes and catalog reads start no descendant:
//   turn-<pid>.json  the process IDs of the CLI and its descendant and the path of the beat file,
//                    written once the descendant beats
//   beat-<pid>       a counter of the descendant, which ignores SIGTERM and ends by itself after 60 s
// HEARTBEAT_OWN_SESSION=1 starts the descendant in its own session. HEARTBEAT_CLEANUP_MS keeps the
// CLI alive that long after SIGTERM; it then writes cleanup-<pid>.
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');

const dir = process.env.HEARTBEAT_DIR;
const beat = path.join(dir, `beat-${process.pid}`);
const descendant = `const fs = require('node:fs');
process.on('SIGTERM', () => {});
let n = 0;
setInterval(() => fs.writeFileSync(process.argv[1], String(++n)), 50);
setTimeout(() => process.exit(0), 60000);`;

let started = false;
let input = '';
process.stdin.on('data', chunk => {
  if (started) return;
  input += chunk;
  if (!input.includes('HEARTBEAT')) return;
  started = true;
  if (process.env.HEARTBEAT_CLEANUP_MS) {
    process.on('SIGTERM', () =>
      setTimeout(() => {
        fs.writeFileSync(path.join(dir, `cleanup-${process.pid}`), 'done');
        process.exit(0);
      }, Number(process.env.HEARTBEAT_CLEANUP_MS)),
    );
  }
  const child = spawn(process.execPath, ['-e', descendant, beat], {
    stdio: 'ignore',
    detached: process.env.HEARTBEAT_OWN_SESSION === '1',
  });
  const ready = setInterval(() => {
    if (!fs.existsSync(beat)) return;
    clearInterval(ready);
    const temporary = path.join(dir, `.turn-${process.pid}`);
    fs.writeFileSync(temporary, JSON.stringify({ pid: process.pid, descendant: child.pid, beat }));
    fs.renameSync(temporary, path.join(dir, `turn-${process.pid}.json`));
  }, 20);
});

require(process.env.HEARTBEAT_CLI);
