/** `delete_history` removes a session also from the backups and the retired databases of its data directory (#475). */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { deleteFromBackups } = require('../../../src/sessions/migration/backups.ts');
const { underBothLocks } = require('../../../src/sessions/migration/locks.ts');
const { DATABASE_FILE } = require('../../../src/storage/database.ts');
const { handleSession } = require('../../../src/mcp/tools/session.tool.ts');
const { closeState, state } = require('../../../src/sessions/state.ts');
const { useState } = require('../../helpers/current-state.cjs');
const { interceptOperations, refusalOf } = require('../../helpers/disk-operations.cjs');
const { sessionRecord } = require('../../helpers/records.cjs');
const { SESSIONS, createCase, exportState, migrate, readIntent, rowsOf, writeOld } = require('../../helpers/migration-case.cjs');

// The real path, which the migration records: on macOS the temporary folder is behind a link.
const tempDir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'coagent8-backup-deletion-')));
const environment = { ...process.env };
test.after(() => {
  closeState();
  for (const name of ['coagent8_DIR', 'COAGENT8_TEST_STATE', 'coagent8_SESSIONS_DIR']) {
    if (environment[name] === undefined) delete process.env[name];
    else process.env[name] = environment[name];
  }
  fs.rmSync(tempDir, { recursive: true, force: true, maxRetries: 5 });
});

let cases = 0;
const newRoot = () => path.join(tempDir, `case-${++cases}`);
const [HANDLE, OTHER] = SESSIONS;
const workspace = process.cwd();

async function closeWithHistory(handle = HANDLE, from = workspace) {
  const { content, isError } = await handleSession({ action: 'close', session_handle: handle, delete_history: true }, from);
  return { text: content[0].text, isError: isError ?? false };
}

/** Each file with the handle in its name, and each retired database that has a row of it. */
function copiesOf(dataDir, handle = HANDLE) {
  const files = fs.readdirSync(dataDir, { recursive: true }).filter(name => name.includes(handle));
  const databases = fs.readdirSync(dataDir).filter(name => /\.retired-[\w-]{36}$/.test(name));
  const inDatabase = databases.filter(name => {
    const { sessions, history_sessions: histories } = rowsOf(dataDir, name);
    return [...sessions, ...histories].some(row => row.handle === handle);
  });
  return [...files, ...inDatabase].sort();
}

/** A case that was exported and migrated again: two backups of each folder and a retired database. */
async function createTwice() {
  const data = createCase(newRoot());
  await migrate(data);
  const first = readIntent(data.dataDir).id;
  await exportState(data);
  await migrate(data, { isAfterExport: true, bounds: { quietMs: 0 } });
  await useState(data.dataDir, 'database');
  return { ...data, first, id: readIntent(data.dataDir).id };
}

test('the log, the snapshot and the record go from every backup and the retired database; other sessions stay', async () => {
  const { dataDir, folders, id } = await createTwice();
  writeOld(`${folders.sessions}.older-0.8-${id}-1-${HANDLE}.json`, JSON.stringify(sessionRecord({ sessionHandle: HANDLE })));
  const before = copiesOf(dataDir);
  assert.ok(before.length >= 6, before.join());
  const others = copiesOf(dataDir, OTHER);
  const backup = `${folders.history}.backup-0.8-${id}`;
  const { mtimeMs } = fs.statSync(backup);
  const { text, isError } = await closeWithHistory();
  assert.equal(isError, false, text);
  assert.match(text, /also removed from the backups/);
  assert.deepEqual(copiesOf(dataDir), []);
  assert.deepEqual(copiesOf(dataDir, OTHER), others);
  assert.ok(Math.abs(fs.statSync(backup).mtimeMs - mtimeMs) < 2000, 'the time tells which backup is the newest');
  const again = await closeWithHistory();
  assert.equal(again.isError, false, again.text);
  assert.doesNotMatch(again.text, /backups/);
});

test('a copy that names another workspace stays and is named, and the history in use is deleted', async () => {
  const { dataDir, folders, first } = await createTwice();
  const record = path.join(`${folders.sessions}.backup-0.8-${first}`, `${HANDLE}.json`);
  writeOld(record, JSON.stringify(sessionRecord({ sessionHandle: HANDLE, workspace: path.join(tempDir, 'elsewhere') })));
  const { text, isError } = await closeWithHistory();
  assert.equal(isError, true);
  assert.match(text, /Its stored history was removed/);
  assert.ok(text.includes(path.basename(path.dirname(record))) && text.includes('another workspace'), text);
  assert.ok(
    copiesOf(dataDir).every(name => name.includes(first) && !name.startsWith(DATABASE_FILE)),
    copiesOf(dataDir).join(),
  );
  assert.equal(await state().history.read(HANDLE), null);
});

test('a caller from another workspace removes nothing', async () => {
  const { dataDir } = await createTwice();
  await state().sessions.remove(HANDLE);
  await state().history.remove(HANDLE, workspace);
  const before = copiesOf(dataDir);
  const { text, isError } = await closeWithHistory(HANDLE, tempDir);
  assert.equal(isError, true, text);
  assert.deepEqual(copiesOf(dataDir), before);
  assert.equal((await closeWithHistory()).isError, false);
  assert.deepEqual(copiesOf(dataDir), []);
});

test('a copy of which nothing says whose it is stays and is named', async () => {
  const { dataDir, folders, id } = await createTwice();
  const handle = `syn_sess_${'f'.repeat(24)}`;
  const log = path.join(`${folders.history}.backup-0.8-${id}`, `${handle}.jsonl`);
  writeOld(log, 'damaged');
  const { text, isError } = await closeWithHistory(handle);
  assert.equal(isError, true);
  assert.ok(text.includes(`${handle}.jsonl`) && text.includes('which workspace'), text);
  assert.equal(copiesOf(dataDir, handle).length, 1);
});

test('what the system refuses to delete is named with its path; the next call removes it', async () => {
  const { dataDir, folders, id } = await createTwice();
  const log = path.join(`${folders.history}.backup-0.8-${id}`, `${HANDLE}.jsonl`);
  const restore = interceptOperations({
    before(operation) {
      if (operation.target === log) throw refusalOf(operation, 'EPERM');
    },
  });
  const { text, isError } = await closeWithHistory().finally(restore);
  assert.equal(isError, true);
  assert.ok(text.includes(path.basename(path.dirname(log))) && text.includes(`${HANDLE}.jsonl`) && text.includes('EPERM'), text);
  assert.ok(
    copiesOf(dataDir).every(name => name.includes(id)),
    copiesOf(dataDir).join(),
  );
  assert.equal(await state().history.read(HANDLE), null);
  assert.equal((await closeWithHistory()).isError, false);
  assert.deepEqual(copiesOf(dataDir), []);
});

test('while another process moves the data, the copies are named and stay', async () => {
  const { dataDir, folders } = await createTwice();
  const before = copiesOf(dataDir);
  const { removed, kept } = await underBothLocks(
    dataDir,
    { timeoutMs: 5000 },
    async () => folders,
    () => deleteFromBackups(dataDir, folders.sessions, HANDLE, workspace, workspace, { lockMs: 50 }),
  );
  assert.deepEqual([removed, kept.map(copy => path.relative(dataDir, copy.path)).sort()], [[], before]);
  for (const { reason } of kept) assert.match(reason, /Another CoAgent8 process still moves the data/);
  assert.deepEqual(copiesOf(dataDir), before);
});

test('a retired database that cannot be opened is named', async () => {
  const { dataDir, first } = await createTwice();
  fs.truncateSync(path.join(dataDir, `${DATABASE_FILE}.retired-${first}`));
  const { text, isError } = await closeWithHistory();
  assert.equal(isError, true);
  assert.ok(text.includes(`${DATABASE_FILE}.retired-${first}`), text);
});

test('the backup of shared sessions that belongs to another data directory is named and not changed', async () => {
  const sessionsDir = path.join(newRoot(), 'shared');
  const [first, second] = [createCase(newRoot(), { sessionsDir }), createCase(newRoot(), { sessionsDir })];
  await migrate(first);
  await migrate(second);
  process.env.coagent8_SESSIONS_DIR = sessionsDir;
  try {
    await useState(second.dataDir, 'database');
    const { text, isError } = await closeWithHistory();
    const record = path.join(`${sessionsDir}.backup-0.8-${readIntent(first.dataDir).id}`, `${HANDLE}.json`);
    assert.equal(isError, true);
    assert.ok(text.includes(path.basename(path.dirname(record))) && text.includes('another data directory'), text);
    assert.equal(fs.existsSync(record), true);
    assert.deepEqual(copiesOf(second.dataDir), []);
  } finally {
    delete process.env.coagent8_SESSIONS_DIR;
  }
});
