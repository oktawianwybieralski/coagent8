/** A sessions folder that is not the one in the data directory: it is read, and stays as it is (#475). */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

const { removeEndedBackups } = require('../../../src/sessions/migration/backups.ts');
const { dataSummary } = require('../../../src/sessions/migration/data-summary.ts');
const { BACKUP_DAYS } = require('../../../src/sessions/migration/fence.ts');
const { previewMigration } = require('../../../src/sessions/migration/preview.ts');
const { handleSession } = require('../../../src/mcp/tools/session.tool.ts');
const { runDataCli } = require('../../../src/sessions/data-cli.ts');
const { redactHomePath } = require('../../../src/security/redaction.ts');
const { closeState, state } = require('../../../src/sessions/state.ts');
const { DATABASE_FILE } = require('../../../src/storage/database.ts');
const { useState } = require('../../helpers/current-state.cjs');
const { interceptOperations } = require('../../helpers/disk-operations.cjs');
const { diskState } = require('../../helpers/legacy-folders.cjs');
const { sessionRecord } = require('../../helpers/records.cjs');
const { startWorker, startWorkers } = require('../../helpers/worker.cjs');
const {
  SESSIONS,
  WRITTEN_AT,
  ageFolders,
  contentsOf,
  createCase,
  exportState,
  hasDatabase,
  linkFolder,
  migrate,
  namesIn,
  readFence,
  readIntent,
  rowsOf,
  writeOld,
} = require('../../helpers/migration-case.cjs');

const WORKER = path.join(__dirname, '../../fixtures/migration/migrate-worker.cjs');
// The real path, which the migration records: on macOS the temporary folder is behind a link.
const tempDir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'coagent8-other-sessions-')));
const environment = { ...process.env };
test.after(() => {
  closeState();
  for (const name of ['coagent8_DIR', 'coagent8_SESSIONS_DIR']) {
    if (environment[name] === undefined) delete process.env[name];
    else process.env[name] = environment[name];
  }
  fs.rmSync(tempDir, { recursive: true, force: true, maxRetries: 5 });
});

let cases = 0;
const newRoot = () => path.join(tempDir, `case-${++cases}`);
const [HANDLE, OTHER] = SESSIONS;
const [OWN, NEW, THIRD] = ['e', 'f', '9'].map(digit => `syn_sess_${digit.repeat(24)}`);
const AGAIN = { isAfterExport: true, bounds: { quietMs: 0 } };
const now = () => Date.now() / 1000;
const handlesIn = dataDir =>
  rowsOf(dataDir)
    .sessions.map(({ handle }) => handle)
    .sort();
const modelsIn = dataDir => Object.fromEntries(rowsOf(dataDir).sessions.map(({ handle, record }) => [handle, JSON.parse(record).model]));
const writeSession = (folder, sessionHandle, { seconds, ...more } = {}) =>
  writeOld(path.join(folder, `${sessionHandle}.json`), JSON.stringify(sessionRecord({ sessionHandle, ...more })), seconds);
const preview = ({ dataDir, sessionsDir }) => previewMigration(dataDir, sessionsDir);

/** A data directory whose variable names a folder elsewhere with both sessions; `<data>/sessions` has one of its own. */
function createWithOther() {
  const root = newRoot();
  const data = createCase(root, { sessionsDir: path.join(root, 'elsewhere', 'sessions') });
  writeSession(data.folders.sessions, OWN);
  ageFolders(data.folders);
  return data;
}

/** Two data directories; the variable of the second one names the sessions folder in the first. */
function createSharing() {
  const root = newRoot();
  const one = createCase(path.join(root, 'one'));
  return { one, two: createCase(path.join(root, 'two'), { sessionsDir: one.folders.sessions }) };
}

async function removeEnded({ dataDir }) {
  const finishedAt = new Date(Date.now() - (BACKUP_DAYS + 1) * 24 * 3600 * 1000).toISOString();
  fs.writeFileSync(path.join(dataDir, 'migration.json'), JSON.stringify({ ...readIntent(dataDir), finishedAt }));
  await removeEndedBackups(dataDir);
}

/** The folder itself, everything in it and the names beside it, with all times. */
function lookAt(folder) {
  const { mtimeMs, ctimeMs } = fs.statSync(folder);
  return [mtimeMs, ctimeMs, fs.statSync(folder).isDirectory() ? diskState(folder) : null, fs.readdirSync(path.dirname(folder))];
}

test('both folders are read; the own one is moved, and the other one is noted', async () => {
  const data = createWithOther();
  const { dataDir, folders, sessionsDir } = data;
  const seen = await preview(data);
  assert.deepEqual([seen.next, seen.counts.session, seen.others], ['migrate', 3, [{ folder: sessionsDir, path: sessionsDir }]]);
  const { entry } = await migrate(data);
  assert.deepEqual([entry.counts, entry.findings], [seen.counts, seen.findings]);
  assert.deepEqual(handlesIn(dataDir), [...SESSIONS, OWN]);
  assert.deepEqual([entry.others, readIntent(dataDir).others], [[sessionsDir], [sessionsDir]]);
  const { id } = readIntent(dataDir);
  assert.equal(readFence(folders.sessions).migration, id);
  assert.deepEqual(fs.readdirSync(`${folders.sessions}.backup-0.8-${id}`), [`${OWN}.json`]);
});

test('no migration, export, preview, summary, delete_history or end of the backups changes the other folder', async () => {
  const isMigrated = createSharing();
  await migrate(isMigrated.one);
  const { id } = readIntent(isMigrated.one.dataDir);
  // A folder that 0.8 uses, and one that another data directory has moved.
  for (const [data, watched] of [
    [createWithOther(), []],
    [isMigrated.two, [`${isMigrated.two.sessionsDir}.backup-0.8-${id}`]],
  ]) {
    const { dataDir, sessionsDir } = data;
    const folders = [sessionsDir, ...watched];
    const before = folders.map(lookAt);
    const steps = {
      preview: () => preview(data),
      'undone migration': async () => {
        const controller = new AbortController();
        const restore = interceptOperations({ after: ({ name }) => name === 'commit' && controller.abort() });
        await assert.rejects(migrate(data, { abortSignal: controller.signal }).finally(restore), { code: 'ABORTED' });
      },
      migration: () => migrate(data),
      'preview after it': () => preview(data),
      doctor: () => dataSummary(dataDir),
      delete_history: async () => {
        await useState(dataDir);
        assert.match((await closeWithHistory(HANDLE)).text, /it stays, because other data directories/);
        closeState();
      },
      export: () => exportState(data),
      'doctor after the export': () => dataSummary(dataDir),
      'preview after the export': () => preview(data),
      'second migration': () => migrate(data, AGAIN),
      'end of the backups': () => removeEnded(data),
      'second export': () => exportState(data),
    };
    for (const [name, step] of Object.entries(steps)) {
      await step();
      assert.deepEqual(folders.map(lookAt), before, name);
    }
    assert.equal(readIntent(dataDir).state, 'exported');
  }
});

test('a directory that names the sessions folder of another one never takes it, whoever migrates, exports and starts', async () => {
  const { one, two } = createSharing();
  await migrate(two);
  await migrate(one);
  const rows = rowsOf(one.dataDir);
  await exportState(two);
  // 0.8 goes on in the second directory.
  writeSession(two.folders.sessions, NEW, { seconds: now() });
  const [live, backups] = [lookAt(two.folders.sessions), namesIn(one.dataDir)];
  assert.equal((await migrate(one)).isNew, false);
  await removeEnded(one);
  assert.deepEqual(lookAt(two.folders.sessions), live);
  assert.ok(backups.length > namesIn(one.dataDir).length, 'its own backups ended');
  assert.deepEqual(rowsOf(one.dataDir), rows);

  // The backup there is gone, but that folder was read.
  assert.deepEqual((await migrate(two, AGAIN)).others, [{ folder: two.sessionsDir }]);
  assert.deepEqual(handlesIn(two.dataDir), [...SESSIONS, NEW]);
  assert.deepEqual(rowsOf(one.dataDir), rows);
});

test('two directories with one sessions folder both have the sessions, in either order and at once', async t => {
  const [first, second, together] = [createSharing(), createSharing(), createSharing()];
  await migrate(first.one);
  await migrate(first.two);
  await migrate(second.two);
  await migrate(second.one);
  const workers = await startWorkers(t, WORKER, 2);
  const results = await Promise.all([together.one, together.two].map((data, i) => workers[i].call('migrate', data)));
  // The one that only reads can meet the folder while it is moved.
  if (results[1].error) {
    assert.match(results[1].error, /ENOTDIR|were changed during the migration/);
    await migrate(together.two);
  }
  assert.equal(results[0].isNew, true, results[0].error);
  for (const { one, two } of [first, second, together]) {
    for (const { dataDir } of [one, two]) assert.deepEqual(handlesIn(dataDir), SESSIONS);
    assert.deepEqual([readIntent(one.dataDir).others, readIntent(two.dataDir).others.length], [[], 1]);
    assert.equal(readFence(one.folders.sessions).migration, readIntent(one.dataDir).id);
  }
});

/**
 * Migrates `two` while the migration of `one` stands between the move of the shared folder and its fence.
 * @param isStart - The operation of `two` after which `one` begins and gets that far.
 * @param end - Runs once `two` has looked for the folder in vain, with `one`, the process that migrates it and the answer of that.
 */
async function migrateDuringMove(t, { one, two }, isStart, end) {
  const worker = await startWorker(t, WORKER);
  const { operations } = await worker.call('migrate', createSharing().one);
  const { n } = operations.find(({ name, target }) => name === 'link' && target.endsWith(`${path.sep}sessions`));
  let moved;
  let ended;
  const restore = interceptOperations({
    after: async operation => {
      if (moved || !isStart(operation)) return;
      moved = worker.call('migrate', { ...one, hangBefore: n });
      moved.catch(() => {}); // The end of a killed one.
      await worker.output(text => text.includes('hanging'));
    },
  });
  const { lstat } = fsp;
  // The last question of a look that finds nothing at the place.
  const { mock } = t.mock.method(fsp, 'lstat', async (target, ...rest) => {
    try {
      return await lstat(target, ...rest);
    } catch (err) {
      if (moved && target === two.sessionsDir) ended ??= end({ one, worker, moved });
      await ended;
      throw err;
    }
  });
  try {
    return await migrate(two);
  } finally {
    mock.restore();
    restore();
    assert.ok(ended, 'the folder was looked for while it was away');
  }
}
const resumeMove = async ({ worker, moved }) => {
  worker.send('resume');
  assert.equal((await moved).isNew, true);
};
const killAndPutBack = async ({ one, worker }) => {
  await worker.kill();
  const [backup] = namesIn(one.dataDir).filter(name => name.startsWith('sessions.backup-0.8-'));
  fs.renameSync(path.join(one.dataDir, backup), one.folders.sessions);
};
const isNoted = ({ dataDir }) => {
  const file = path.join(dataDir, 'migration.json');
  return ({ name, target }) => name === 'rename' && target.endsWith(file);
};
const isImportBegun = ({ name, target }) => name === 'open' && target.includes(`${DATABASE_FILE}.new-`);

test('a folder that another directory moves right before the import is looked for again and read from its backup', async t => {
  const { one, two } = createSharing();
  const { others } = await migrateDuringMove(t, { one, two }, isNoted(two), resumeMove);
  assert.deepEqual(others, [{ folder: two.sessionsDir, path: `${two.sessionsDir}.backup-0.8-${readIntent(one.dataDir).id}` }]);
  for (const { dataDir } of [one, two]) assert.deepEqual(handlesIn(dataDir), SESSIONS);
});

test('an import during which the folder was away is not published, also when the folder is back at its place', async t => {
  for (const end of [resumeMove, killAndPutBack]) {
    const { one, two } = createSharing();
    const migration = migrateDuringMove(t, { one, two }, isImportBegun, end);
    await assert.rejects(migration, { code: 'PROTOCOL_ERROR', message: /were changed during the migration\. Try again/ });
    assert.equal(hasDatabase(two.dataDir), false);
    await migrate(two);
    await migrate(one);
    for (const { dataDir } of [one, two]) assert.deepEqual(handlesIn(dataDir), SESSIONS);
  }
});

test('the folder of a directory whose migration was interrupted is read from its backup, and that one still completes', async t => {
  const { one, two } = createSharing();
  const contents = contentsOf(one.folders);
  await assert.rejects((await startWorker(t, WORKER)).call('migrate', { ...one, killAfter: 20 }), /the worker ended/);
  assert.equal(hasDatabase(one.dataDir), false);
  await migrate(two);
  assert.deepEqual(handlesIn(two.dataDir), SESSIONS);
  await migrate(one);
  assert.deepEqual(handlesIn(one.dataDir), SESSIONS);
  assert.deepEqual(contentsOf({ sessions: `${one.folders.sessions}.backup-0.8-${readIntent(one.dataDir).id}` }), {
    sessions: contents.sessions,
  });
});

test('without the backup of another directory its sessions are refused before anything changes, and the advice works', async () => {
  const { one, two } = createSharing();
  await migrate(one);
  const { sessionsDir } = two;
  const backup = `${sessionsDir}.backup-0.8-${readIntent(one.dataDir).id}`;
  fs.renameSync(backup, `${one.dataDir}-kept`);
  const before = [diskState(one.dataDir), diskState(two.dataDir)];
  const refusal = err =>
    err.code === 'PROTOCOL_ERROR' &&
    [`"${sessionsDir}"`, `export --to-0.8 --data-dir="${one.dataDir}"`, 'or remove coagent8_SESSIONS_DIR'].every(part =>
      err.message.includes(part),
    );
  await assert.rejects(migrate(two), refusal);
  const { next, error } = await preview(two);
  assert.deepEqual([next, refusal(error)], ['refused', true]);
  assert.deepEqual([diskState(one.dataDir), diskState(two.dataDir)], before);

  await exportState(one);
  await migrate(two);
  assert.deepEqual(handlesIn(two.dataDir), SESSIONS);
  const without = createCase(newRoot());
  await migrate({ dataDir: without.dataDir });
  assert.deepEqual(readIntent(without.dataDir).others, []);
});

test('a backup that goes while it is read stops the migration before the publication', async () => {
  const { one, two } = createSharing();
  await migrate(one);
  const backup = `${two.sessionsDir}.backup-0.8-${readIntent(one.dataDir).id}`;
  const contents = contentsOf(two.folders);
  const restore = interceptOperations({
    after: ({ name }) => void (name === 'commit' && fs.rmSync(backup, { recursive: true, force: true })),
  });
  await assert.rejects(migrate(two).finally(restore), /no backup of the folder to read/);
  assert.equal(hasDatabase(two.dataDir), false);
  assert.deepEqual(contentsOf(two.folders), contents);
});

for (const action of ['closed', 'removed']) {
  test(`a session that was ${action} in the new version does not come back after an export, while the variable is still set`, async () => {
    const data = createWithOther();
    const { dataDir, sessionsDir } = data;
    await migrate(data);
    await useState(dataDir);
    if (action === 'closed') await handleSession({ action: 'close', session_handle: HANDLE }, process.cwd());
    else await state().sessions.remove(HANDLE);
    const stateNow = () => (state().sessions.has(HANDLE) ? state().sessions.read(HANDLE).state : 'removed');
    assert.equal(stateNow(), action);
    closeState();
    await exportState(data);
    assert.ok(fs.existsSync(path.join(sessionsDir, `${HANDLE}.json`)), 'its file is still there');
    writeSession(sessionsDir, NEW, { seconds: now() });
    const { next, others } = await preview(data);
    assert.deepEqual([next, others], ['exported', [{ folder: sessionsDir }]]);
    await migrate(data, AGAIN);
    assert.deepEqual(handlesIn(dataDir), action === 'closed' ? [...SESSIONS, OWN] : [OTHER, OWN]);
    await useState(dataDir);
    assert.equal(stateNow(), action);
    closeState();
  });
}

test('of the same session in two folders the file that was modified later is taken, the own one on a tie', async () => {
  const data = createWithOther();
  const { dataDir, folders, sessionsDir } = data;
  for (const [handle, own, other] of [
    [HANDLE, 1, 0],
    [OTHER, 0, 1],
    [THIRD, 0, 0],
  ]) {
    writeSession(folders.sessions, handle, { model: 'own', seconds: WRITTEN_AT + own });
    writeSession(sessionsDir, handle, { model: 'other', seconds: WRITTEN_AT + other });
  }
  ageFolders(folders);
  const { entry } = await migrate(data);
  const { [HANDLE]: first, [OTHER]: second, [THIRD]: third } = modelsIn(dataDir);
  assert.deepEqual([first, second, third, entry.counts.session], ['own', 'other', 'own', 4]);
  assert.deepEqual(
    entry.findings.others.map(({ handle, reason }) => [handle, reason]).sort(),
    [HANDLE, OTHER, THIRD].map(handle => [handle, 'other-copy']).sort(),
  );
});

test('a damaged copy of a session is taken only when no folder has a valid one', async () => {
  const data = createWithOther();
  const { dataDir, folders, sessionsDir } = data;
  const damage = (folder, handle, seconds) => writeOld(path.join(folder, `${handle}.json`), 'damaged', seconds);
  damage(folders.sessions, HANDLE, WRITTEN_AT + 1);
  writeSession(sessionsDir, HANDLE, { model: 'other' });
  writeSession(folders.sessions, OTHER, { model: 'own' });
  damage(sessionsDir, OTHER, WRITTEN_AT + 1);
  damage(folders.sessions, THIRD, WRITTEN_AT);
  damage(sessionsDir, THIRD, WRITTEN_AT + 1);
  ageFolders(folders);
  const { entry } = await migrate(data);
  assert.equal(entry.counts.session, 4);
  assert.deepEqual(
    entry.findings.others.map(({ handle, reason, writtenAt }) => [handle, reason, writtenAt]).sort(),
    [
      [HANDLE, 'other-copy', undefined],
      [OTHER, 'other-copy', undefined],
      [THIRD, 'other-copy', undefined],
      [THIRD, 'damaged', (WRITTEN_AT + 1) * 1000],
    ].sort(),
  );
  await useState(dataDir);
  const { sessions } = state();
  assert.deepEqual([sessions.read(HANDLE).model, sessions.read(OTHER).model], ['other', 'own']);
  assert.throws(() => sessions.read(THIRD), { name: 'DamagedRecordError' });
  closeState();
});

test('a record that vanishes there is passed over, right after the listing or right before it is read', async t => {
  const data = createWithOther();
  const fileOf = handle => path.join(data.sessionsDir, `${handle}.json`);
  writeSession(data.sessionsDir, THIRD);
  const { open, readdir } = fsp;
  t.mock.method(fsp, 'readdir', async (folder, options) => {
    const entries = await readdir(folder, options);
    if (folder === data.sessionsDir && !options?.recursive) fs.rmSync(fileOf(THIRD), { force: true });
    return entries;
  });
  t.mock.method(fsp, 'open', (file, ...rest) => {
    // The look for running work reads the files before.
    if (file === fileOf(HANDLE) && fs.statSync(data.folders.history).isFile()) fs.rmSync(fileOf(OTHER), { force: true });
    return open(file, ...rest);
  });
  const { entry } = await migrate(data);
  assert.equal(fs.existsSync(fileOf(OTHER)), false);
  assert.deepEqual([handlesIn(data.dataDir), entry.findings.others], [[HANDLE, OWN], []]);
});

test('running work there refuses the migration, also when it begins during the import; a new file does not', async () => {
  const data = createWithOther();
  const { dataDir, folders, sessionsDir } = data;
  const contents = contentsOf(folders);
  const busy = { code: 'SESSION_BUSY', message: new RegExp(`${HANDLE}.*process ${process.ppid}`) };
  writeSession(sessionsDir, HANDLE, { activePid: process.ppid });
  await assert.rejects(migrate(data), busy);
  const { next, error } = await preview(data);
  assert.deepEqual([next, error.code], ['refused', 'SESSION_BUSY']);
  assert.deepEqual(namesIn(dataDir), ['delegations', 'history', 'sessions']);

  writeSession(sessionsDir, HANDLE);
  const restore = interceptOperations({
    after: ({ name }) => void (name === 'commit' && writeSession(sessionsDir, HANDLE, { activePid: process.ppid })),
  });
  await assert.rejects(migrate(data).finally(restore), busy);
  assert.deepEqual([contentsOf(folders), hasDatabase(dataDir)], [contents, false]);

  // Others can write there all the time, so there is no wait for a quiet moment.
  writeSession(sessionsDir, HANDLE, { seconds: now() });
  await migrate(data, { bounds: { quietMs: 60_000 }, abortSignal: AbortSignal.timeout(30_000) });
  assert.deepEqual(handlesIn(dataDir), [...SESSIONS, OWN]);
});

test('a migration that was interrupted with the variable goes on without it, wherever it stopped', async t => {
  const { operations } = await (await startWorker(t, WORKER)).call('migrate', createWithOther());
  const begun = operations.find(({ name, target }) => name === 'rename' && target.endsWith('migration.json')).n;
  const published = operations.find(({ name, target }) => name === 'link' && target.endsWith(DATABASE_FILE)).n;
  for (const killAfter of [begun, begun + 4, Math.round((begun + published) / 2), published - 1, published]) {
    const data = createWithOther();
    await assert.rejects((await startWorker(t, WORKER)).call('migrate', { ...data, killAfter }), /the worker ended/);
    const { dataDir, sessionsDir } = data;
    if (killAfter < published) {
      // Without the folder the sessions would be missing.
      fs.renameSync(sessionsDir, `${sessionsDir}-away`);
      const before = diskState(dataDir);
      await assert.rejects(
        migrate({ dataDir }),
        err => err.code === 'PROTOCOL_ERROR' && err.message.includes(`"${sessionsDir}"`) && err.message.includes('cannot be reached'),
      );
      assert.deepEqual([diskState(dataDir), hasDatabase(dataDir)], [before, false]);
      fs.renameSync(`${sessionsDir}-away`, sessionsDir);
      assert.deepEqual((await preview({ dataDir, sessionsDir: path.join(dataDir, 'sessions') })).others, [
        { folder: sessionsDir, path: sessionsDir },
      ]);
    }
    await migrate({ dataDir });
    assert.deepEqual(handlesIn(dataDir), [...SESSIONS, OWN], `killed after ${killAfter}`);
    assert.deepEqual(readIntent(dataDir).others, [sessionsDir]);
  }
});

test('a later migration that was interrupted reads only the folder that no earlier one has read', async t => {
  const data = createWithOther();
  const { dataDir, folders, sessionsDir } = data;
  await migrate(data);
  await exportState(data);
  ageFolders(folders);
  writeSession(sessionsDir, THIRD);
  const later = path.join(path.dirname(sessionsDir), 'later');
  writeSession(later, NEW);
  const { others } = await preview({ dataDir, sessionsDir: later });
  assert.deepEqual(others, [{ folder: sessionsDir }, { folder: later, path: later }]);
  const worker = await startWorker(t, WORKER);
  await assert.rejects(worker.call('migrate', { dataDir, sessionsDir: later, isAfterExport: true, killAfter: 20 }), /the worker ended/);
  const { state: begun, others: noted, previous } = readIntent(dataDir);
  assert.deepEqual([begun, noted, previous.others], ['intent', [sessionsDir, later], [sessionsDir]]);
  // What was read can be gone.
  fs.rmSync(sessionsDir, { recursive: true });
  assert.deepEqual((await migrate({ dataDir })).others, others);
  assert.deepEqual(
    [handlesIn(dataDir), readIntent(dataDir).others],
    [
      [...SESSIONS, OWN, NEW],
      [sessionsDir, later],
    ],
  );
});

test('a folder that only a later run of the migration gets is noted before it goes on', async t => {
  const data = createWithOther();
  const { dataDir, sessionsDir } = data;
  await assert.rejects((await startWorker(t, WORKER)).call('migrate', { dataDir, killAfter: 20 }), /the worker ended/);
  assert.deepEqual(readIntent(dataDir).others, []);
  await assert.rejects((await startWorker(t, WORKER)).call('migrate', { ...data, killAfter: 6 }), /the worker ended/);
  assert.deepEqual(readIntent(dataDir).others, [sessionsDir]);
  await migrate({ dataDir });
  assert.deepEqual(handlesIn(dataDir), [...SESSIONS, OWN]);
});

test('a folder that does not exist is no error, and one that has another name is noted once by its real path', async () => {
  const missing = createCase(newRoot());
  await migrate({ ...missing, sessionsDir: path.join(tempDir, 'never', 'used') });
  assert.deepEqual([handlesIn(missing.dataDir), readIntent(missing.dataDir).others], [SESSIONS, []]);

  const data = createWithOther();
  const link = path.join(path.dirname(data.dataDir), 'link');
  linkFolder(link, path.dirname(data.sessionsDir));
  await migrate({ ...data, sessionsDir: path.join(link, 'sessions') });
  await exportState(data);
  await migrate(data, AGAIN);
  assert.deepEqual(readIntent(data.dataDir).others, [data.sessionsDir]);
});

test('the variable can name the own folder by another path', async () => {
  const root = newRoot();
  const data = createCase(root);
  const link = path.join(root, 'link');
  fs.symlinkSync(data.dataDir, link, process.platform === 'win32' ? 'junction' : 'dir');
  await migrate({ ...data, sessionsDir: path.join(link, 'sessions') });
  assert.deepEqual([handlesIn(data.dataDir), readIntent(data.dataDir).others], [SESSIONS, []]);
});

test('an export writes all sessions into the data directory, and a folder that the user deleted then is no error', async () => {
  const data = createWithOther();
  const { dataDir, folders, sessionsDir } = data;
  await migrate(data);
  assert.deepEqual((await exportState(data)).others, [sessionsDir]);
  assert.deepEqual(fs.readdirSync(folders.sessions).sort(), [...SESSIONS, OWN].map(handle => `${handle}.json`).sort());
  fs.rmSync(sessionsDir, { recursive: true });
  await migrate(data, AGAIN);
  assert.deepEqual(handlesIn(dataDir), [...SESSIONS, OWN]);
});

const STAYS = 'it stays, because other data directories can use this folder';
async function closeWithHistory(handle) {
  const { content, isError } = await handleSession({ action: 'close', session_handle: handle, delete_history: true }, process.cwd());
  return { text: content[0].text, isError: isError ?? false };
}
/** A migrated case whose database is in use, without the variable. */
async function createInUse(data = createWithOther()) {
  await migrate(data);
  await useState(data.dataDir);
  return { ...data, fileOf: handle => path.join(data.sessionsDir, `${handle}.json`) };
}

test('delete_history names the record that was read there, and nothing about a session that has none', async () => {
  const { fileOf } = await createInUse();
  const { text, isError } = await closeWithHistory(HANDLE);
  assert.equal(isError, true, text);
  assert.ok(text.includes(`${fileOf(HANDLE)} (${STAYS})`) && !text.includes(fileOf(OTHER)), text);
  assert.deepEqual([fs.existsSync(fileOf(HANDLE)), state().sessions.read(HANDLE).state], [true, 'closed']);
  assert.equal((await closeWithHistory(OWN)).isError, false);
});

test('delete_history names a folder there whose parent is missing too, since a drive can be disconnected', async () => {
  const { sessionsDir } = await createInUse();
  const parent = path.dirname(sessionsDir);
  fs.renameSync(parent, `${parent}-away`);
  const { text, isError } = await closeWithHistory(HANDLE);
  assert.equal(isError, true, text);
  assert.ok(text.includes(sessionsDir) && text.includes('cannot be reached'), text);
  assert.ok(fs.existsSync(path.join(`${parent}-away`, path.basename(sessionsDir), `${HANDLE}.json`)));
});

test('delete_history says nothing about a folder there that the user deleted, as the texts advise', async () => {
  const { sessionsDir } = await createInUse();
  fs.rmSync(sessionsDir, { recursive: true });
  const { text, isError } = await closeWithHistory(HANDLE);
  assert.equal(isError, false, text);
  assert.ok(!text.includes(sessionsDir) && text.includes('also removed from the backups'), text);
});

test('delete_history names the backup of another data directory, and leaves it', async () => {
  const { one, two } = createSharing();
  await migrate(one);
  await createInUse(two);
  const record = path.join(`${one.folders.sessions}.backup-0.8-${readIntent(one.dataDir).id}`, `${HANDLE}.json`);
  const { text, isError } = await closeWithHistory(HANDLE);
  assert.equal(isError, true, text);
  assert.ok(text.includes(`${record} (${STAYS})`), text);
  assert.equal(fs.existsSync(record), true);
});

/** The second directory has read the backup of the first one, where a session went on before that; then the first one is exported. */
async function createReadBefore() {
  const { one, two } = createSharing();
  await migrate(one);
  await useState(one.dataDir);
  await state().sessions.write(HANDLE, { ...state().sessions.read(HANDLE), model: 'newer' });
  closeState();
  await migrate(two);
  assert.equal(modelsIn(two.dataDir)[HANDLE] === 'newer', false, 'the backup has the old state');
  return { one, two, record: path.join(two.sessionsDir, `${HANDLE}.json`) };
}

test('delete_history keeps the newer record that an export of another data directory put there', async () => {
  const { one, two, record } = await createReadBefore();
  await exportState(one);
  const before = lookAt(two.sessionsDir);
  await useState(two.dataDir);
  const { text, isError } = await closeWithHistory(HANDLE);
  assert.deepEqual(lookAt(two.sessionsDir), before);
  assert.equal(JSON.parse(fs.readFileSync(record, 'utf8')).model, 'newer');
  assert.equal(isError, true, text);
  assert.ok(text.includes(`${record} (${STAYS})`), text);
});

test('delete_history names the record in the older backup too, after the other data directory has exported', async () => {
  const { one, two } = await createReadBefore();
  const backup = path.join(`${two.sessionsDir}.backup-0.8-${readIntent(one.dataDir).id}`, `${HANDLE}.json`);
  await exportState(one);
  await useState(two.dataDir);
  const { text } = await closeWithHistory(HANDLE);
  for (const file of [path.join(two.sessionsDir, `${HANDLE}.json`), backup]) {
    assert.ok(text.includes(`${file} (${STAYS})`), text);
    assert.equal(fs.existsSync(file), true);
  }
});

test('sessions from the backup of another data directory are said to be from there, and nothing advises to delete its files', async () => {
  const { one, two } = createSharing();
  await migrate(one);
  const backup = `${two.sessionsDir}.backup-0.8-${readIntent(one.dataDir).id}`;
  process.env.coagent8_SESSIONS_DIR = two.sessionsDir;
  const print = async (...args) => {
    let out = '';
    const sink = { write: text => (out += text) };
    assert.equal(await runDataCli(['migrate', ...args, `--data-dir=${two.dataDir}`], sink, sink), 0, out);
    return out;
  };
  const texts = [await print(), await print('--apply')];
  for (const [index, verb] of ['will be read', 'were read'].entries()) {
    const said = `The sessions of ${redactHomePath(two.sessionsDir)} ${verb} from the backup ${redactHomePath(backup)}. `;
    assert.ok(texts[index].includes(said), texts[index]);
  }
  texts.push(await print(), (await dataSummary(two.dataDir)).join('\n'));
  delete process.env.coagent8_SESSIONS_DIR;
  for (const text of texts) {
    assert.match(text, /Another data directory has moved them into its own database, so newer states there are not taken over/);
    assert.doesNotMatch(text, /Delete them/);
  }
});

test('a second migration names the folder that it does not read again, before and after it', async () => {
  const { one, two } = await createReadBefore();
  await exportState(two);
  await exportState(one);
  ageFolders(two.folders);
  process.env.coagent8_SESSIONS_DIR = two.sessionsDir;
  const printed = [];
  for (const args of [[], ['--apply']]) {
    let out = '';
    const sink = { write: text => (out += text) };
    assert.equal(await runDataCli(['migrate', ...args, `--data-dir=${two.dataDir}`], sink, sink), 0, out);
    printed.push(out);
  }
  delete process.env.coagent8_SESSIONS_DIR;
  assert.equal(modelsIn(two.dataDir)[HANDLE] === 'newer', false);
  const named = `${redactHomePath(two.sessionsDir)} is not read again: an earlier migration took over its sessions. What was written there since then is not taken over.`;
  for (const out of printed) assert.ok(out.includes(named), out);
});
