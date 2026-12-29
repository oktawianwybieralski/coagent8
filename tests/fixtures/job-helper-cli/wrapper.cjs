// Runs a backend CLI fixture (JOB_HELPER_FIXTURE_CLI) under the job helper of a test. It records
// its parent, the helper, once the turn has its prompt (JOB_HELPER_FIXTURE_LOG), and it renames
// the helper (JOB_HELPER_FIXTURE_FILE) away when started with JOB_HELPER_FIXTURE_REMOVE_AT.
// Windows renames the file of a running program but does not delete it.
const fs = require('node:fs');
const path = require('node:path');

const cli = process.env.JOB_HELPER_FIXTURE_CLI;
const args = process.argv.slice(2);
const removeAt = process.env.JOB_HELPER_FIXTURE_REMOVE_AT;
const file = process.env.JOB_HELPER_FIXTURE_FILE;
if (removeAt && args.includes(removeAt) && fs.existsSync(file)) fs.renameSync(file, `${file}.removed`);

let logged = false;
const turnStarted = () => {
  if (logged || !process.env.JOB_HELPER_FIXTURE_LOG) return;
  logged = true;
  fs.appendFileSync(process.env.JOB_HELPER_FIXTURE_LOG, `${process.ppid}\n`);
};
// What only a turn gets: agy its flag, the two others their first message on standard input.
const marker = { codex: '"turn/start"', claude: '"type":"user"' }[cli];
if (marker) process.stdin.on('data', chunk => String(chunk).includes(marker) && turnStarted());
else if (args.includes('--dangerously-skip-permissions') && !args.includes('/usage')) turnStarted();

require(path.join(__dirname, '..', `${cli}-cli`, `${cli}.cjs`));
