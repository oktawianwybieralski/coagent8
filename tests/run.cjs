require('tsx/cjs');
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { resolveTestTargets } = require('./helpers/discovery.cjs');
const { createTestEnvironment } = require('./helpers/environment.cjs');
const { jobHelperPath } = require('../src/execution/job-helper.ts');
const { terminateProcessTree } = require('../src/execution/process.ts');

const JOB_HELPER_NAME = 'coagent8-job.exe';
const JOB_HELPER_BUILD_COMMAND = 'cargo build --release --examples --bins';
const JOB_HELPER_DIR = 'native/coagent8-job';

/**
 * Verifies that the Windows job helper is built before starting the test suite (#305).
 * Without it, Windows launches fail with SANDBOX_UNAVAILABLE before fixtures run.
 * @param options - Platform and lookup overrides for unit testing without modifying the real helper.
 * @returns An error message when the helper is missing on Windows, or null when ready.
 */
function checkWindowsJobHelper({ platform = process.platform, lookup = jobHelperPath } = {}) {
  if (platform !== 'win32') return null;
  if (lookup()) return null;
  return (
    `Missing Windows job helper (${JOB_HELPER_NAME}). ` + `Build it first by running "${JOB_HELPER_BUILD_COMMAND}" in ${JOB_HELPER_DIR}.`
  );
}

function main() {
  const precheckError = checkWindowsJobHelper();
  if (precheckError) {
    console.error(precheckError);
    process.exitCode = 1;
    return;
  }
  const root = path.resolve(__dirname, '..');
  // Bound simultaneous test files and per-test runtime: each file can own CLI process trees.
  // Explicit CLI arguments follow the defaults and may override them for stress or debug runs.
  const { flags, testFiles } = resolveTestTargets(process.argv.slice(2), root);
  // Every test file and its descendants inherit the hermetic environment; real CLIs stay unreachable.
  const { env, root: environmentRoot } = createTestEnvironment();
  const proc = spawn(process.execPath, [require.resolve('tsx/cli'), '--test', ...flags, ...testFiles], {
    cwd: root,
    env,
    stdio: 'inherit',
    windowsHide: true,
    detached: process.platform !== 'win32',
  });
  let cancelling = false;
  async function cancel() {
    if (cancelling) return;
    cancelling = true;
    await terminateProcessTree(proc);
    process.exitCode = 130;
  }
  process.once('SIGINT', cancel);
  process.once('SIGTERM', cancel);
  proc.once('error', error => {
    console.error(error.message);
    process.exitCode = 1;
  });
  proc.once('exit', async (code, signal) => {
    await terminateProcessTree(proc);
    fs.rmSync(environmentRoot, { recursive: true, force: true, maxRetries: 5 });
    process.removeListener('SIGINT', cancel);
    process.removeListener('SIGTERM', cancel);
    process.exitCode = cancelling ? 130 : (code ?? (signal ? 1 : 0));
  });
}

if (require.main === module) {
  main();
}

module.exports = { checkWindowsJobHelper };
