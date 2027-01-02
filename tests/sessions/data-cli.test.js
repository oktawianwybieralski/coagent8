/** `coagent8 data`: the preview, the migration and the export as a person runs them (#475). */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { runDataCli } = require('../../src/sessions/data-cli.ts');
const { BACKUP_DAYS } = require('../../src/sessions/migration/fence.ts');
const { redactHomePath } = require('../../src/security/redaction.ts');
const { DATABASE_FILE, openDatabase } = require('../../src/storage/database.ts');
const {
  SESSIONS,
  ageFolders,
  contentsOf,
  createCase,
  hasDatabase,
  isFolder,
  migrate,
  namesIn,
  readIntent,
  writeOld,
} = require('../helpers/migration-case.cjs');
const { diskState } = require('../helpers/legacy-folders.cjs');
const { sessionRecord } = require('../helpers/records.cjs');
const { startWorker } = require('../helpers/worker.cjs');

const COMMAND = path.join(__dirname, '../fixtures/storage/interrupted-command.cjs');
const WORKER = path.join(__dirname, '../fixtures/migration/migrate-worker.cjs');
const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'coagent8-data-cli-')));
const sessionsBefore = process.env.coagent8_SESSIONS_DIR;
test.beforeEach(() => delete process.env.coagent8_SESSIONS_DIR);
test.after(() => {
  if (sessionsBefore !== undefined) process.env.coagent8_SESSIONS_DIR = sessionsBefore;
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
});

let cases = 0;
const newCase = options => createCase(path.join(root, `case-${++cases}`), options);

async function run(...args) {
  let [out, err] = ['', ''];
  const sink = add => ({ write: chunk => (add(String(chunk)), true) });
  const code = await runDataCli(
    args,
    sink(text => (out += text)),
    sink(text => (err += text)),
  );
  return { code, out, err };
}

/** Runs a command that must change nothing below the case. */
async function runUnchanged(dataDir, ...args) {
  const before = diskState(path.dirname(dataDir));
  const result = await run(...args, `--data-dir=${dataDir}`);
  assert.deepEqual(diskState(path.dirname(dataDir)), before);
  return result;
}

test('migrate shows what would happen and changes nothing, not even by a lock file', async () => {
  const { dataDir, folders } = newCase();
  writeOld(path.join(folders.sessions, `syn_sess_${'e'.repeat(24)}.json`), 'damaged');
  writeOld(
    path.join(folders.sessions, `${SESSIONS[0]}.json`),
    JSON.stringify(sessionRecord({ sessionHandle: SESSIONS[0], activePid: process.ppid })),
  );
  const { code, out, err } = await runUnchanged(dataDir, 'migrate');
  assert.deepEqual([code, err], [0, '']);
  for (const part of [
    /3 sessions, 1 task, 1 root, 1 history/,
    /\d KiB/,
    /1 damaged/,
    new RegExp(`sessions/syn_sess_${'e'.repeat(24)}\\.json`),
    new RegExp(`waits? .*process ${process.ppid}`),
    new RegExp(`${BACKUP_DAYS} days`),
    /Nothing was changed.*--apply/,
  ])
    assert.match(out, part);
});

test('migrate --apply migrates, says so, and then has nothing to do', async () => {
  const { dataDir } = newCase();
  const { code, out, err } = await run('migrate', '--apply', '--data-dir', dataDir);
  assert.deepEqual([code, err], [0, '']);
  assert.match(out, /was moved into the database[\s\S]*2 sessions, 1 task, 1 root, 1 history/);
  const end = new Date(Date.parse(readIntent(dataDir).finishedAt) + BACKUP_DAYS * 86_400_000).toISOString().slice(0, 10);
  assert.ok(out.includes(end), out);
  assert.equal(hasDatabase(dataDir), true);
  const again = await runUnchanged(dataDir, 'migrate');
  assert.equal(again.code, 0);
  assert.match(again.out, /Nothing to do/);
  assert.match((await run('migrate', '--apply', `--data-dir=${dataDir}`)).out, /was already in the database/);
});

test('the preview and the report of the command leave routine files out', async () => {
  const { dataDir, folders } = newCase();
  writeOld(path.join(folders.history, '.capacity.meta'), '');
  for (const args of [['migrate'], ['migrate', '--apply']]) {
    const { code, out } = await run(...args, `--data-dir=${dataDir}`);
    assert.equal(code, 0);
    assert.doesNotMatch(out, /Not taken over|size cache/);
  }
});

test('export --to-0.8 writes the files back, and migrate takes them again only with --apply', async () => {
  const { dataDir, folders } = newCase();
  await run('migrate', '--apply', `--data-dir=${dataDir}`);
  const { code, out, err } = await run('export', '--to-0.8', `--data-dir=${dataDir}`);
  assert.deepEqual([code, err], [0, '']);
  assert.match(out, /2 sessions, 1 task, 1 root, 1 history/);
  // The data directory is not ~/.coagent8, and the program copies are there all the same.
  assert.match(out, /delete the folder ~\/\.coagent8\/runtime .* run "npx -y coagent8@0\.8\.4 setup"/);
  assert.match(out, /For VS Code, see "Updating from 0\.8" in the README/);
  assert.doesNotMatch(out, /runtime rollback/);
  const retired = path.join(dataDir, `${DATABASE_FILE}.retired-${readIntent(dataDir).id}`);
  assert.equal(fs.existsSync(retired), true);
  assert.ok(out.includes(redactHomePath(retired)), out);
  assert.match(out, /later migration removes .* after 7 days\. You can delete .* yourself once 0\.8 works\.\n$/);
  assert.ok(Object.values(folders).every(isFolder));
  const preview = await runUnchanged(dataDir, 'migrate');
  assert.equal(preview.code, 0);
  assert.match(preview.out, /was exported .*[\s\S]*--apply/);
  assert.match(preview.out, /retired database, which alone holds what the export left out, would be removed 7 days after that/);
  ageFolders(folders);
  const again = await run('migrate', '--apply', `--data-dir=${dataDir}`);
  assert.equal(again.code, 0);
  assert.equal(readIntent(dataDir).state, 'done');
  assert.match(again.out, /retired database, which alone holds what the export left out, is kept until \d{4}-/);
  fs.rmSync(retired);
  assert.doesNotMatch((await run('migrate', '--apply', `--data-dir=${dataDir}`)).out, /retired database/);
});

test('the sessions of another folder are named before and after they are read, and after the export', async () => {
  const sessionsDir = path.join(root, `case-${++cases}`, 'shared');
  const { dataDir, folders } = newCase({ sessionsDir });
  const shown = redactHomePath(sessionsDir);
  process.env.coagent8_SESSIONS_DIR = sessionsDir;
  const STAYS = 'Its files stay; what 0.8 writes there after that is not in the database. Delete them once no older version uses them.';
  assert.ok((await runUnchanged(dataDir, 'migrate')).out.includes(`The sessions of ${shown} will be read. ${STAYS}`));
  const { out } = await run('migrate', '--apply', `--data-dir=${dataDir}`);
  assert.ok(out.includes(`The sessions of ${shown} were read. ${STAYS}`), out);
  assert.match(out, /kept until \d/);
  assert.ok(!out.includes(`${shown}.backup`), out);
  // The shell can lack the variable that a client sets.
  delete process.env.coagent8_SESSIONS_DIR;
  assert.ok((await runUnchanged(dataDir, 'migrate')).out.includes(`The sessions of ${shown} were read.`));
  const exported = (await run('export', '--to-0.8', `--data-dir=${dataDir}`)).out;
  const all = `All sessions are in ${redactHomePath(folders.sessions)}. Remove coagent8_SESSIONS_DIR and coagent8_SESSIONS from every client before you start 0.8. Otherwise 0.8 goes on in ${shown}, and a later migration does not read that folder again.`;
  assert.ok(exported.includes(all), exported);
});

test('the export names a variable that leads 0.8 away from the exported sessions, also when that folder was never read', async () => {
  const { dataDir, folders } = newCase();
  const missing = path.join(root, `case-${cases}`, 'missing');
  process.env.coagent8_SESSIONS_DIR = missing;
  await run('migrate', '--apply', `--data-dir=${dataDir}`);
  assert.deepEqual(readIntent(dataDir).others, []);
  const { out } = await run('export', '--to-0.8', `--data-dir=${dataDir}`);
  const all = `All sessions are in ${redactHomePath(folders.sessions)}. Remove coagent8_SESSIONS_DIR and coagent8_SESSIONS from every client before you start 0.8. Otherwise 0.8 goes on in ${redactHomePath(missing)}, where these sessions are missing.`;
  assert.ok(out.includes(all), out);

  const own = newCase();
  process.env.coagent8_SESSIONS_DIR = own.folders.sessions;
  await run('migrate', '--apply', `--data-dir=${own.dataDir}`);
  assert.doesNotMatch((await run('export', '--to-0.8', `--data-dir=${own.dataDir}`)).out, /coagent8_SESSIONS/);
});

test('an interrupted export is named with the command that completes it', async t => {
  const data = newCase();
  await migrate(data);
  const worker = await startWorker(t, WORKER);
  await assert.rejects(worker.call('migrate', { ...data, isExport: true, killAfter: 20 }), /the worker ended/);
  // A command that only reads opens the database directly; a call of a server asks the migration first.
  for (const open of [() => openDatabase(data.dataDir, { readOnly: true }), () => migrate(data)]) {
    const { message } = await open().then(assert.fail, err => err);
    assert.ok(message.includes(`'coagent8 data export --to-0.8 --data-dir="${data.dataDir}"'`), message);
  }
  const { code, err } = await run('export', '--to-0.8', `--data-dir=${data.dataDir}`);
  assert.deepEqual([code, err], [0, '']);
  assert.equal(readIntent(data.dataDir).state, 'exported');
});

test('the printed command names the data directory and can be run as it is, also below the home folder', async t => {
  const { dataDir, folders } = newCase();
  t.mock.method(os, 'homedir', () => path.dirname(dataDir));
  await run('migrate', '--apply', `--data-dir=${dataDir}`);
  const { out } = await run('export', '--to-0.8', `--data-dir=${dataDir}`);
  ageFolders(folders);
  const printed = /coagent8 data migrate --apply --data-dir="([^"]+)"/.exec(out);
  assert.ok(printed, out);
  assert.match(printed[1], /^~/);
  await assert.rejects(migrate({ dataDir, folders }), err => err.message.includes(`data migrate --apply --data-dir="${dataDir}"`));
  assert.deepEqual((await run('migrate', '--apply', `--data-dir=${printed[1]}`)).err, '');
  assert.equal(readIntent(dataDir).state, 'done');
});

test('a lost migration.json comes back with migrate --apply, and the export works then', async () => {
  const { dataDir } = newCase();
  await run('migrate', '--apply', `--data-dir=${dataDir}`);
  fs.rmSync(path.join(dataDir, 'migration.json'));
  assert.equal((await run('export', '--to-0.8', `--data-dir=${dataDir}`)).code, 1);
  assert.equal((await run('migrate', '--apply', `--data-dir=${dataDir}`)).code, 0);
  assert.equal((await run('export', '--to-0.8', `--data-dir=${dataDir}`)).code, 0);
});

test('an unfinished migration, a new directory and sessions that only another one has are explained', async () => {
  const { dataDir, folders } = newCase();
  await migrate({ dataDir, folders });
  fs.rmSync(folders.history);
  writeOld(path.join(folders.history, 'x.jsonl'), '');
  const unfinished = await runUnchanged(dataDir, 'migrate');
  assert.equal(unfinished.code, 0);
  assert.match(unfinished.out, /not complete[\s\S]*history/);

  const empty = path.join(root, `case-${++cases}`, 'empty');
  fs.mkdirSync(empty, { recursive: true });
  assert.match((await runUnchanged(empty, 'migrate')).out, /no data of 0\.8.*[\s\S]*empty database/);

  const first = newCase();
  const { sessions } = first.folders;
  await migrate(first);
  fs.rmSync(`${sessions}.backup-0.8-${readIntent(first.dataDir).id}`, { recursive: true });
  process.env.coagent8_SESSIONS_DIR = sessions;
  for (const args of [['migrate'], ['migrate', '--apply']]) {
    const { code, err } = await run(...args, `--data-dir=${empty}`);
    assert.equal(code, 1);
    assert.match(err, /Nothing was changed\. Export that data directory first \('coagent8 data export --to-0\.8 --data-dir=/);
    assert.match(err, /or remove coagent8_SESSIONS_DIR to go on without these sessions/);
  }
});

test('a refusal ends with 1 and its reason, and changes nothing', async () => {
  const { dataDir } = newCase();
  await run('migrate', '--apply', `--data-dir=${dataDir}`);
  fs.rmSync(path.join(dataDir, DATABASE_FILE));
  for (const args of [['migrate'], ['migrate', '--apply'], ['export', '--to-0.8']]) {
    const { code, err } = await run(...args, `--data-dir=${dataDir}`);
    assert.equal(code, 1, args.join(' '));
    assert.match(err, /^Error: .*coagent8\.db.* is gone/);
  }
  assert.equal(hasDatabase(dataDir), false);
});

test('a data directory that does not exist is refused and not created', async () => {
  const missing = path.join(root, 'missing');
  const file = path.join(root, 'file');
  fs.writeFileSync(file, '');
  for (const target of [missing, file]) {
    for (const args of [['migrate'], ['migrate', '--apply'], ['export', '--to-0.8']]) {
      const { code, err } = await run(...args, `--data-dir=${target}`);
      assert.equal(code, 1);
      assert.match(err, /There is no directory/);
    }
  }
  assert.equal(fs.existsSync(missing), false);
});

test('wrong arguments end with 2, and export says what its option does', async () => {
  const { dataDir } = newCase();
  for (const args of [
    [],
    ['other'],
    ['migrate', '--now'],
    ['migrate', '--to-0.8'],
    ['migrate', '--data-dir'],
    ['migrate', '--data-dir='],
    ['export', '--to-0.8', '--apply'],
  ]) {
    const { code, out, err } = await runUnchanged(dataDir, ...args);
    assert.deepEqual([code, out], [2, ''], args.join(' '));
    assert.match(err, /Usage: coagent8 data/);
  }
  const { code, err } = await runUnchanged(dataDir, 'export');
  assert.equal(code, 2);
  assert.match(err, /--to-0\.8 .*old folders/);
  assert.equal((await run('--help')).code, 0);
});

test('the built bundle runs the command', () => {
  const { dataDir } = newCase();
  const bundle = path.join(__dirname, '../../dist/index.cjs');
  const { status, stdout, stderr } = spawnSync(process.execPath, [bundle, 'data', 'migrate', `--data-dir=${dataDir}`], {
    encoding: 'utf8',
  });
  assert.deepEqual([status, stderr], [0, '']);
  assert.match(stdout, /2 sessions, 1 task, 1 root, 1 history/);
});

test('Ctrl+C cancels the migration, and the folders are back', async t => {
  const { dataDir, folders } = newCase();
  const before = contentsOf(folders);
  const command = await startWorker(t, COMMAND, ['data', 'migrate', '--apply', `--data-dir=${dataDir}`]);
  await command.output(text => text.includes('held'));
  assert.notDeepEqual(contentsOf(folders), before, 'the sessions are moved');
  command.interrupt();
  assert.deepEqual(await command.exited, [130, null]);
  assert.deepEqual(contentsOf(folders), before);
  assert.deepEqual(namesIn(dataDir), ['delegations', 'history', 'sessions']);
});
