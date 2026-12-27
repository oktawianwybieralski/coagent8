/** `delete_history` removes a session also from the backups and the retired databases of its data directory (#475). */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

const { deleteFromBackups } = require('../../../src/sessions/migration/backups.ts');
const { underBothLocks } = require('../../../src/sessions/migration/locks.ts');
const { DATABASE_FILE } = require('../../../src/storage/database.ts');
const { handleSession } = require('../../../src/mcp/tools/session.tool.ts');
const { closeState, state } = require('../../../src/sessions/state.ts');
const { useState } = require('../../helpers/current-state.cjs');
const { interceptOperations, refusalOf } = require('../../helpers/disk-operations.cjs');
const { sessionRecord, taskRecord } = require('../../helpers/records.cjs');
const {
  SESSIONS,
  createCase,
  createLinkedCase,
  exportState,
  loseSharedSessions,
  migrate,
  moveSessions,
  readFence,
  readIntent,
  restoreFirst,
  rowsOf,
  writeOld,
} = require('../../helpers/migration-case.cjs');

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

/** Each file with the handle in its name, and each retired database with a session or history row of it. */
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
async function createTwice(prepare = () => {}) {
  const data = createCase(newRoot());
  prepare(data.folders);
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
  const taskFolders = fs.readdirSync(dataDir).filter(name => name.startsWith('delegations.backup-'));
  assert.equal(taskFolders.length, 2);
  assert.deepEqual([removed, kept.map(copy => path.relative(dataDir, copy.path)).sort()], [[], [...before, ...taskFolders].sort()]);
  for (const { reason } of kept) assert.match(reason, /Another CoAgent8 process still moves the data/);
  assert.deepEqual(copiesOf(dataDir), before);
});

const taskNamed = letter => `task_${letter.repeat(32)}`;
const [MINE, OTHERS, FOREIGN] = ['1', '2', '3'].map(taskNamed);
/** A finished task with a prompt, a message and an answer, each with the handle of the task in it. */
const taskText = (taskHandle, more) =>
  JSON.stringify(
    taskRecord({
      taskHandle,
      sessionHandle: HANDLE,
      originalTask: `PROMPT_${taskHandle}`,
      messages: [`MESSAGE_${taskHandle}`],
      result: { text: `ANSWER_${taskHandle}`, isError: false },
      startedAt: '2023-11-14T22:13:20.000Z',
      finishedAt: '2023-11-14T22:13:20.000Z',
      serverPid: 1,
      ...more,
    }),
  );
/** As {@link createTwice}, with a task of the session, one of another session and one of another workspace. */
const createWithTasks = () =>
  createTwice(({ delegations }) => {
    writeOld(path.join(delegations, `${MINE}.json`), taskText(MINE));
    writeOld(path.join(delegations, `${OTHERS}.json`), taskText(OTHERS, { sessionHandle: OTHER }));
    writeOld(path.join(delegations, `${FOREIGN}.json`), taskText(FOREIGN, { workspace: path.join(tempDir, 'elsewhere') }));
  });
/** What the migration left that holds a text of the task, by its place in the data directory. */
const holdersOf = (dataDir, taskHandle) =>
  fs
    .readdirSync(dataDir, { recursive: true, withFileTypes: true })
    .filter(entry => entry.isFile())
    .map(entry => path.join(entry.parentPath, entry.name))
    .filter(file => /(backup|older|expired)-0\.8-|\.retired-/.test(path.relative(dataDir, file)))
    .filter(file => new RegExp(`(PROMPT|MESSAGE|ANSWER)_${taskHandle}`).test(fs.readFileSync(file, 'latin1')))
    .map(file => path.relative(dataDir, file))
    .sort();

test('the prompts and answers of its tasks go too; those of another session stay, those of another workspace are named', async () => {
  const { dataDir, folders, first, id } = await createWithTasks();
  writeOld(`${folders.delegations}.older-0.8-${id}-1-${MINE}.json`, taskText(MINE));
  assert.equal(holdersOf(dataDir, MINE).length, 4);
  const [others, foreign] = [OTHERS, FOREIGN].map(task => holdersOf(dataDir, task));
  assert.deepEqual([others.length, foreign.length], [3, 3]);
  const backup = `${folders.delegations}.backup-0.8-${id}`;
  const { mtimeMs } = fs.statSync(backup);
  const { text, isError } = await closeWithHistory();
  assert.deepEqual(holdersOf(dataDir, MINE), []);
  assert.deepEqual([holdersOf(dataDir, OTHERS), holdersOf(dataDir, FOREIGN)], [others, foreign]);
  assert.ok(Math.abs(fs.statSync(backup).mtimeMs - mtimeMs) < 2000, 'the time tells which backup is the newest');
  assert.equal(isError, true);
  for (const name of [`delegations.backup-0.8-${first}`, `delegations.backup-0.8-${id}`, `${DATABASE_FILE}.retired-${first}`])
    assert.ok(text.includes(name), text);
  assert.match(text, /another workspace/);
  assert.ok(!text.includes(MINE) && !text.includes(OTHERS), text);
});

test('after the deletion an export and a further migration work, without a task that only a backup had', async () => {
  const data = await createTwice(({ delegations }) => writeOld(path.join(delegations, `${MINE}.json`), taskText(MINE)));
  const { text, isError } = await closeWithHistory();
  assert.equal(isError, false, text);
  closeState();
  await exportState(data);
  await migrate(data, { isAfterExport: true, bounds: { quietMs: 0 } });
  assert.deepEqual(
    holdersOf(data.dataDir, MINE).filter(name => name.includes(data.first)),
    [],
  );
});

test('a damaged task file is named only when it has the handle of the session in it, and each file is read once', async t => {
  const { dataDir, folders, id } = await createWithTasks();
  const backup = `${folders.delegations}.backup-0.8-${id}`;
  const [silent, naming, refused] = ['4', '5', '6'].map(letter => path.join(backup, `${taskNamed(letter)}.json`));
  writeOld(silent, '{"damaged');
  writeOld(naming, taskText(taskNamed('5')).slice(0, -1));
  writeOld(refused, taskText(taskNamed('6'), { sessionHandle: OTHER }));
  const { open } = fsp;
  const reads = [];
  t.mock.method(fsp, 'open', (file, ...rest) => {
    if (path.dirname(String(file)) === backup) reads.push(path.basename(file));
    if (file === refused) return Promise.reject(Object.assign(new Error('simulated'), { code: 'EACCES', syscall: 'open' }));
    return open(file, ...rest);
  });
  const { text, isError } = await closeWithHistory();
  assert.equal(isError, true);
  assert.ok(text.includes(path.basename(naming)) && text.includes('damaged'), text);
  assert.ok(text.includes(path.basename(refused)) && text.includes('EACCES'), text);
  assert.ok(!text.includes(path.basename(silent)), text);
  assert.ok([silent, naming, refused].every(file => fs.existsSync(file)));
  assert.ok(reads.includes(`${MINE}.json`));
  assert.equal(new Set(reads).size, reads.length, reads.join());
});

test('a task file that the system refuses to delete is named; the next call removes it', async () => {
  const { dataDir, folders, id } = await createTwice(({ delegations }) => writeOld(path.join(delegations, `${MINE}.json`), taskText(MINE)));
  const file = path.join(`${folders.delegations}.backup-0.8-${id}`, `${MINE}.json`);
  const restore = interceptOperations({
    before(operation) {
      if (operation.target === file) throw refusalOf(operation, 'EPERM');
    },
  });
  const { text, isError } = await closeWithHistory().finally(restore);
  assert.equal(isError, true);
  assert.ok(text.includes(`${MINE}.json`) && text.includes('EPERM'), text);
  assert.deepEqual(holdersOf(dataDir, MINE), [path.relative(dataDir, file)]);
  assert.equal((await closeWithHistory()).isError, false);
  assert.deepEqual(holdersOf(dataDir, MINE), []);
});

const TEMPORARY = '.tmp.11111111-2222-4333-8444-555555555555';

test('what a killed write left goes as well, and is named when nothing says whose it is', async () => {
  const { dataDir, folders, id } = await createTwice();
  const lone = `syn_sess_${'f'.repeat(24)}`;
  const backup = name => `${folders[name]}.backup-0.8-${id}`;
  const cut = '{"events":[{"text":"PROMPT';
  writeOld(path.join(backup('history'), `${HANDLE}.json${TEMPORARY}`), cut);
  writeOld(path.join(backup('history'), `${lone}.json${TEMPORARY}`), cut);
  writeOld(path.join(backup('sessions'), `${HANDLE}.json${TEMPORARY}`), '');
  writeOld(`${folders.history}.older-0.8-${id}-1-${HANDLE}.json${TEMPORARY}`, cut);
  writeOld(path.join(backup('delegations'), `${MINE}.json${TEMPORARY}`), taskText(MINE));
  const { text, isError } = await closeWithHistory();
  assert.equal(isError, false, text);
  assert.deepEqual([copiesOf(dataDir), holdersOf(dataDir, MINE)], [[], []]);
  const other = await closeWithHistory(lone);
  assert.equal(other.isError, true);
  assert.ok(other.text.includes(`${lone}.json${TEMPORARY}`) && other.text.includes('which workspace'), other.text);
});

const NOT_NAMED = /nothing beside it says that it belongs to this data directory/;

test('a copy beside a noted folder elsewhere goes also when its fence was deleted', async () => {
  const sessionsDir = path.join(newRoot(), 'shared');
  const data = createCase(newRoot(), { sessionsDir });
  await migrate(data);
  const record = path.join(`${sessionsDir}.backup-0.8-${readIntent(data.dataDir).id}`, `${HANDLE}.json`);
  process.env.coagent8_SESSIONS_DIR = sessionsDir;
  try {
    await useState(data.dataDir, 'database');
    fs.rmSync(sessionsDir);
    const { text, isError } = await closeWithHistory();
    assert.equal(isError, false, text);
    assert.equal(fs.existsSync(record), false);
  } finally {
    delete process.env.coagent8_SESSIONS_DIR;
  }
});

for (const isMoved of [true, false]) {
  test(`copies outside a ${isMoved ? 'moved' : 'copied'} data directory are named and stay`, async () => {
    const root = newRoot();
    const sessionsDir = path.join(root, 'shared');
    // Windows does not follow the link to `delegations` once a fence is at its target, so that one is not moved.
    const data = (isMoved ? createCase : createLinkedCase)(root, { sessionsDir });
    const { delegations } = data.folders;
    writeOld(path.join(delegations, `${MINE}.json`), taskText(MINE));
    writeOld(path.join(delegations, `${OTHERS}.json`), taskText(OTHERS, { sessionHandle: OTHER }));
    await migrate(data);
    const { id } = readIntent(data.dataDir);
    const outside = [path.join(`${sessionsDir}.backup-0.8-${id}`, `${HANDLE}.json`)];
    let { dataDir } = data;
    if (isMoved) {
      dataDir = path.join(root, 'moved');
      fs.renameSync(data.dataDir, dataDir);
    } else {
      outside.push(path.join(`${delegations}.backup-0.8-${id}`, `${MINE}.json`));
      for (const fence of [sessionsDir, delegations])
        fs.writeFileSync(fence, JSON.stringify({ ...readFence(fence), dataDirectory: path.join(root, 'original') }));
    }
    process.env.coagent8_SESSIONS_DIR = sessionsDir;
    try {
      await useState(dataDir, 'database');
      const { text, isError } = await closeWithHistory();
      assert.equal(isError, true, text);
      for (const file of outside) {
        assert.equal(fs.existsSync(file), true);
        assert.ok(text.includes(path.join(path.basename(path.dirname(file)), path.basename(file))), text);
      }
      assert.match(text, NOT_NAMED);
      assert.ok(!text.includes(OTHERS), text);
      assert.deepEqual([copiesOf(dataDir), holdersOf(dataDir, MINE)], [[], []], 'what is in the data directory goes');
    } finally {
      delete process.env.coagent8_SESSIONS_DIR;
    }
  });
}

test('a copy that was deleted is not named as one that stays, also beside the fence of another own migration', async () => {
  const data = createCase(newRoot());
  await restoreFirst(data);
  await useState(data.dataDir, 'database');
  const { text, isError } = await closeWithHistory();
  assert.equal(isError, false, text);
  assert.deepEqual(copiesOf(data.dataDir), []);
});

test('the folders of an export that was taken back are searched as well', async () => {
  const { dataDir, folders, id } = await createTwice();
  const exported = name => `${folders[name]}.export-0.8-${id}`;
  for (const name of ['sessions', 'history']) fs.cpSync(`${folders[name]}.backup-0.8-${id}`, exported(name), { recursive: true });
  writeOld(path.join(exported('delegations'), `${MINE}.json`), taskText(MINE));
  const { text, isError } = await closeWithHistory();
  assert.equal(isError, false, text);
  assert.deepEqual(copiesOf(dataDir), []);
  assert.equal(fs.existsSync(path.join(exported('delegations'), `${MINE}.json`)), false);
});

for (const [where, options, isCopied] of [
  ['in the data directory', () => ({})],
  ['elsewhere', root => ({ sessionsDir: path.join(root, 'first') })],
  ['elsewhere, after which the data directory was copied', root => ({ sessionsDir: path.join(root, 'first') }), true],
]) {
  test(`the backup beside a sessions folder ${where} that is no longer in use is looked at`, async () => {
    const root = newRoot();
    const sessionsDir = path.join(root, 'second', 'sessions');
    const { dataDir, backup } = await moveSessions(createCase(root, options(root)), sessionsDir, { isCopied });
    const record = path.join(backup, `${HANDLE}.json`);
    assert.equal(fs.existsSync(record), true);
    process.env.coagent8_SESSIONS_DIR = sessionsDir;
    try {
      await useState(dataDir, 'database');
      const { text, isError } = await closeWithHistory();
      assert.deepEqual([isError, fs.existsSync(record)], [isCopied ?? false, isCopied ?? false], text);
      if (isCopied) assert.ok(text.includes(path.basename(backup)) && NOT_NAMED.test(text), text);
      assert.equal(fs.existsSync(path.join(backup, `${OTHER}.json`)), true);
      assert.deepEqual([copiesOf(dataDir), copiesOf(path.dirname(sessionsDir))], [[], []]);
    } finally {
      delete process.env.coagent8_SESSIONS_DIR;
    }
  });
}

/** Closes the session with its history while the variable has this value. */
async function closeWith(dataDir, sessionsDir) {
  if (sessionsDir) process.env.coagent8_SESSIONS_DIR = sessionsDir;
  try {
    await useState(dataDir, 'database');
    return await closeWithHistory();
  } finally {
    delete process.env.coagent8_SESSIONS_DIR;
  }
}

test('the backup beside a shared folder is looked at after an export had to go elsewhere', async () => {
  const { dataDir, backup, foreign } = await loseSharedSessions(newRoot());
  const [record, other] = [backup, foreign].map(folder => path.join(folder, `${HANDLE}.json`));
  assert.deepEqual([record, other].map(fs.existsSync), [true, true]);
  const { text, isError } = await closeWith(dataDir);
  assert.deepEqual([record, other].map(fs.existsSync), [false, true], text);
  assert.equal(isError, true);
  assert.ok(text.includes(path.basename(foreign)) && !text.includes(path.basename(backup)), text);
  assert.deepEqual(copiesOf(dataDir), []);
});

for (const [isMoved, hasOther, hasList] of [
  [false, false, true],
  [false, true, true],
  [true, false, true],
  [true, true, true],
  [true, false, false],
]) {
  const variable = hasOther ? 'names another folder' : 'is not set';
  test(`the backup elsewhere is looked at when the variable ${variable}${isMoved ? ' after a move' : ''}${hasList ? '' : ', without the list'}`, async () => {
    const root = newRoot();
    const sessionsDir = path.join(root, 'shared');
    const data = createCase(root, { sessionsDir });
    await migrate(data);
    const { sessionsFolders, ...intent } = readIntent(data.dataDir);
    if (!hasList) fs.writeFileSync(path.join(data.dataDir, 'migration.json'), JSON.stringify(intent));
    const record = path.join(`${sessionsDir}.backup-0.8-${intent.id}`, `${HANDLE}.json`);
    const dataDir = isMoved ? path.join(root, 'moved') : data.dataDir;
    if (isMoved) fs.renameSync(data.dataDir, dataDir);
    const { text, isError } = await closeWith(dataDir, hasOther && path.join(root, 'another'));
    assert.deepEqual([isError, fs.existsSync(record)], [isMoved, isMoved], text);
    if (isMoved) assert.ok(text.includes(path.basename(path.dirname(record))) && NOT_NAMED.test(text), text);
    assert.deepEqual(copiesOf(dataDir), []);
  });
}

test('a file that is no fence at the sessions folder is named, and the copies go', async () => {
  const data = createCase(newRoot());
  await migrate(data);
  await useState(data.dataDir, 'database');
  fs.writeFileSync(data.folders.sessions, 'no fence');
  const { text, isError } = await closeWithHistory();
  assert.equal(isError, true, text);
  assert.match(text, /expects a folder or its own note/);
  assert.deepEqual(copiesOf(data.dataDir), []);
});

test('a noted folder whose parent is a file now is an absent one', async () => {
  const root = newRoot();
  const parent = path.join(root, 'old');
  const { dataDir } = await moveSessions(createCase(root, { sessionsDir: path.join(parent, 'first') }), path.join(root, 'second'));
  fs.rmSync(parent, { recursive: true });
  fs.writeFileSync(parent, '');
  const { text, isError } = await closeWith(dataDir);
  assert.equal(isError, false, text);
  assert.deepEqual(copiesOf(dataDir), []);
});

for (const what of ['parent of a noted folder', 'backup']) {
  test(`a ${what} that cannot be listed is named, and the other copies go`, async t => {
    const root = newRoot();
    const moved = await moveSessions(createCase(root, { sessionsDir: path.join(root, 'old', 'first') }), path.join(root, 'second'));
    const refused = what === 'backup' ? moved.backup : path.dirname(moved.backup);
    const { readdir } = fsp;
    t.mock.method(fsp, 'readdir', (folder, ...rest) =>
      folder === refused
        ? Promise.reject(Object.assign(new Error('simulated'), { code: 'EACCES', syscall: 'scandir' }))
        : readdir(folder, ...rest),
    );
    const { text, isError } = await closeWith(moved.dataDir);
    assert.equal(isError, true, text);
    assert.ok(text.includes(refused) && text.includes('EACCES'), text);
    assert.equal(text.split(`${refused} (`).length, 2, text);
    assert.deepEqual([copiesOf(moved.dataDir), copiesOf(root).length], [[], 1], text);
  });
}

test('what a migration left that nothing accounts for goes from a folder of its own, and is named beside the sessions', async () => {
  const { folders } = await createTwice();
  const undone = '99999999-2222-4333-8444-555555555555';
  const task = `${folders.delegations}.older-0.8-${undone}-1-${MINE}.json`;
  writeOld(task, taskText(MINE));
  // Another data directory can share the sessions folder.
  const other = '88888888-2222-4333-8444-555555555555';
  const record = JSON.stringify(sessionRecord({ sessionHandle: HANDLE }));
  const beside = [
    `${folders.sessions}.older-0.8-${other}-1-${HANDLE}.json`,
    path.join(`${folders.sessions}.backup-0.8-${other}`, `${HANDLE}.json`),
  ];
  for (const file of beside) writeOld(file, record);
  const { text, isError } = await closeWithHistory();
  assert.equal(isError, true, text);
  assert.equal(fs.existsSync(task), false);
  for (const file of beside) {
    assert.equal(fs.existsSync(file), true);
    assert.ok(text.includes(path.relative(path.dirname(folders.sessions), file)), text);
  }
  assert.match(text, NOT_NAMED);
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
