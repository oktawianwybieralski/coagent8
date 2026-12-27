/** What doctor says about the migrated data, without opening the database (#475). */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { dataSummary } = require('../../../src/sessions/migration/data-summary.ts');
const { runDoctorCli } = require('../../../src/diagnostics/doctor-cli.ts');
const { handleDoctor } = require('../../../src/mcp/tools/doctor.tool.ts');
const { DATABASE_FILE } = require('../../../src/storage/database.ts');
const { diskState } = require('../../helpers/legacy-folders.cjs');
const { createCase, exportState, migrate, readIntent, restoreFirst, writeOld } = require('../../helpers/migration-case.cjs');

const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'coagent8-data-summary-')));
const environment = { ...process.env };
test.after(() => {
  for (const name of ['coagent8_DIR']) {
    if (environment[name] === undefined) delete process.env[name];
    else process.env[name] = environment[name];
  }
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
});

let cases = 0;
const newCase = options => createCase(path.join(root, `case-${++cases}`), options);
/** The section as one text; it must change nothing. */
async function summaryOf(dataDir) {
  const before = diskState(path.dirname(dataDir));
  const lines = await dataSummary(dataDir);
  assert.deepEqual(diskState(path.dirname(dataDir)), before);
  return lines?.join('\n');
}

test('counts, findings by reason with ten names, backups with their paths and last day, which they lack without the database', async () => {
  const data = newCase();
  const { dataDir, folders } = data;
  for (let n = 0; n < 13; n++) writeOld(path.join(folders.history, `notes-${String(n).padStart(2, '0')}.txt`), 'mine');
  writeOld(path.join(folders.sessions, `syn_sess_${'e'.repeat(24)}.json`), 'damaged');
  assert.equal(await summaryOf(dataDir), undefined, 'nothing before the migration');
  await migrate(data);
  const { id } = readIntent(dataDir);
  const text = await summaryOf(dataDir);
  for (const part of [dataDir, '3 sessions, 1 task, 1 root, 1 history', '1 damaged', '13 with a name', 'and 4 more'])
    assert.ok(text.includes(part), text);
  assert.equal(text.match(/notes-\d\d\.txt/g).length, 9);
  for (const folder of Object.values(folders)) assert.ok(text.includes(`${folder}.backup-0.8-${id}`), text);
  const end = new Date(Date.parse(readIntent(dataDir).finishedAt) + 7 * 86_400_000).toISOString().slice(0, 10);
  assert.ok(text.includes(`until ${end}`), text);
  assert.ok(Buffer.byteLength(text) < 2000, `${Buffer.byteLength(text)} bytes`);
  // Without it nothing removes them.
  fs.rmSync(path.join(dataDir, DATABASE_FILE));
  assert.equal(await summaryOf(dataDir), text.replace(`kept until ${end}:`, 'kept:'));
  for (const folder of Object.values(folders)) fs.rmSync(`${folder}.backup-0.8-${id}`, { recursive: true });
  assert.doesNotMatch(await summaryOf(dataDir), /[Bb]ackup/);
});

test('after an export and a second migration the earlier backups and the retired database have the same last day', async () => {
  const data = newCase();
  const { dataDir, folders } = data;
  await migrate(data);
  const first = readIntent(dataDir).id;
  await exportState(data);
  await migrate(data, { isAfterExport: true, bounds: { quietMs: 0 } });
  const { id, finishedAt } = readIntent(dataDir);
  const end = new Date(Date.parse(finishedAt) + 7 * 86_400_000).toISOString().slice(0, 10);
  const lineOf = (text, start) => text.split('\n').find(line => line.startsWith(start)) ?? '';
  const backupsOf = migration => Object.values(folders).map(folder => `${folder}.backup-0.8-${migration}`);
  const retired = path.join(dataDir, `${DATABASE_FILE}.retired-${first}`);

  const text = await summaryOf(dataDir);
  const ending = lineOf(text, `Backups of the old folders, kept until ${end}: `);
  for (const backup of [...backupsOf(first), ...backupsOf(id)]) assert.ok(ending.includes(backup), text);
  assert.ok(lineOf(text, 'The retired database').endsWith(`is kept until ${end}: ${retired}`), text);

  // Without it nothing tells whose the earlier backups are, so they no longer end by themselves.
  fs.rmSync(retired);
  const without = await summaryOf(dataDir);
  const kept = lineOf(without, 'Backups of an earlier migration');
  assert.match(kept, /until you delete them yourself/);
  for (const backup of backupsOf(first)) {
    assert.ok(kept.includes(backup), without);
    assert.ok(!lineOf(without, 'Backups of the old folders').includes(backup), without);
  }
  assert.doesNotMatch(without, /The retired database/);
});

test('a backup that no call will remove has no last day', async () => {
  const restored = newCase();
  await restoreFirst(restored);
  assert.match(await summaryOf(restored.dataDir), /Backups of the old folders, kept: /);
});

test('routine files are not shown as not taken over, and the report keeps their number', async () => {
  const data = newCase();
  writeOld(path.join(data.folders.history, '.capacity.meta'), '');
  await migrate(data);
  assert.doesNotMatch(await summaryOf(data.dataDir), /Not taken over|size cache/);
  const mixed = newCase();
  writeOld(path.join(mixed.folders.history, '.capacity.meta'), '');
  writeOld(path.join(mixed.folders.history, 'notes.txt'), 'mine');
  await migrate(mixed);
  const text = await summaryOf(mixed.dataDir);
  assert.match(text, /Not taken over as they were: 1 with a name that CoAgent8 does not use\./);
  assert.doesNotMatch(text, /size cache|more/);
  assert.equal(readIntent(mixed.dataDir).report.findings.byReason['size-cache'], 1);
});

test('the other states, the sessions of another folder and a damaged file', async t => {
  t.after(() => delete process.env.coagent8_SESSIONS_DIR);
  const sessionsDir = path.join(root, `shared-${cases}`);
  const data = newCase({ sessionsDir });
  const { dataDir } = data;
  await migrate(data);
  // The shell of the command can lack the variable that a client sets.
  const text = await summaryOf(dataDir);
  assert.ok(text.includes(`The sessions of ${sessionsDir} were read. Its files stay; what 0.8 writes there after that is not`), text);
  assert.ok(text.includes('Delete them once no older version uses them.') && !text.includes('Warning'), text);
  assert.ok(!text.includes(`${sessionsDir}.backup`), 'there is none');
  process.env.coagent8_SESSIONS_DIR = sessionsDir;
  assert.equal(await summaryOf(dataDir), text);
  const unread = path.join(root, `unread-${cases}`);
  process.env.coagent8_SESSIONS_DIR = unread;
  assert.equal(await summaryOf(dataDir), text, 'a folder that does not exist has no sessions');
  fs.mkdirSync(unread);
  assert.match(await summaryOf(dataDir), /Warning: coagent8_SESSIONS_DIR .*unread-\d+, whose sessions were not read/);
  delete process.env.coagent8_SESSIONS_DIR;

  const file = path.join(dataDir, 'migration.json');
  const done = readIntent(dataDir);
  fs.writeFileSync(file, JSON.stringify({ ...done, state: 'intent', report: undefined }));
  assert.match(await summaryOf(dataDir), /has not finished/);
  fs.writeFileSync(file, JSON.stringify(done));
  await exportState(data);
  assert.match(await summaryOf(dataDir), /exported to the files of 0\.8/);
  fs.writeFileSync(file, '{');
  assert.match(await summaryOf(dataDir), /migration\.json.* is not valid/);
});

test('a migration after an export that was stopped before it moved a folder is shown as the export', async () => {
  const data = newCase();
  const { dataDir, folders } = data;
  await migrate(data);
  await exportState(data);
  const text = await summaryOf(dataDir);
  const previous = readIntent(dataDir);
  const begun = { ...previous, id: 'begun', state: 'intent', exportedAt: undefined, report: undefined, previous };
  fs.writeFileSync(path.join(dataDir, 'migration.json'), JSON.stringify(begun));
  assert.equal(await summaryOf(dataDir), text);
  await assert.rejects(migrate(data), /does not take it back by itself/, 'as the next call treats it');
  fs.renameSync(folders.sessions, `${folders.sessions}.backup-0.8-begun`);
  assert.match(await summaryOf(dataDir), /has not finished/);
});

test('the health view of the tool and the command has the section; the files say nothing', async () => {
  const data = newCase();
  await migrate(data);
  process.env.coagent8_DIR = data.dataDir;
  let text = '';
  const sink = { write: chunk => ((text += chunk), true) };
  const tool = await handleDoctor({ scope: 'health', backend: 'codex', detail: 'full' });
  assert.match(tool.structuredContent.data.join('\n'), /2 sessions, 1 task/);
  assert.match((await handleDoctor({ scope: 'health', backend: 'codex' })).content[0].text, /2 sessions, 1 task/);
  assert.equal(await runDoctorCli(['--scope', 'health', '--backend', 'codex'], sink, sink, undefined, () => dataSummary()), 0);
  assert.match(text, /2 sessions, 1 task/);
});
