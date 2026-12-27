'use strict';

/** Data directories of 0.8 to migrate, and what has to be true of them afterwards (#383). */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const { exportLegacyState } = require('../../src/sessions/migration/export.ts');
const { migrateLegacyState } = require('../../src/sessions/migration/migrate.ts');
const { canonicalPath } = require('../../src/workspace/identity.ts');
const { DATABASE_FILE } = require('../../src/storage/database.ts');
const { diskState, foldersOf } = require('./legacy-folders.cjs');
const { rootRecord, sessionRecord, taskRecord } = require('./records.cjs');

/** Waits that a test can afford; the ones of a server are those of the module. */
const BOUNDS = { workMs: 1500, quietMs: 60, pollMs: 10, refusedMs: 300, lockMs: 20_000 };
const WRITTEN_AT = 1_700_000_000;

const SESSIONS = ['a', 'b'].map(digit => `syn_sess_${digit.repeat(24)}`);
const TASK = `task_${'c'.repeat(32)}`;
const ROOT = `root_${'d'.repeat(32)}`;
const at = new Date(WRITTEN_AT * 1000).toISOString();

const historyLines = () =>
  [
    { _type: 'header', schemaVersion: 1, sessionHandle: SESSIONS[0], workspace: canonicalPath(process.cwd()), nextSequence: 1 },
    ...['user_message', 'turn_finished'].map((type, index) => ({
      schemaVersion: 1,
      eventId: `event-${index + 1}`,
      sequence: index + 1,
      timestamp: at,
      sessionHandle: SESSIONS[0],
      turnId: 'turn-1',
      provider: 'codex',
      type,
      ...(index ? { status: 'completed' } : { text: 'question' }),
    })),
  ]
    .map(line => `${JSON.stringify(line)}\n`)
    .join('');

/** The files of the smallest state that has a record of each kind. */
const smallState = () => ({
  ...Object.fromEntries(
    SESSIONS.map(sessionHandle => [
      `sessions/${sessionHandle}.json`,
      JSON.stringify(sessionRecord({ sessionHandle, createdAt: at, lastUsedAt: at })),
    ]),
  ),
  [`delegations/${TASK}.json`]: JSON.stringify(taskRecord({ taskHandle: TASK, startedAt: at, finishedAt: at, serverPid: 1 })),
  [`delegations/roots/${ROOT}.json`]: JSON.stringify(rootRecord({ rootHandle: ROOT, createdAt: at })),
  [`history/${SESSIONS[0]}.jsonl`]: historyLines(),
});

/** Writes a file with an old time; a folder gets one from {@link ageFolders}. */
function writeOld(file, text, seconds = WRITTEN_AT) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
  fs.utimesSync(file, seconds, seconds);
}

/** Makes folders look as if nothing had been written to them for a long time. */
function ageFolders(folders) {
  for (const folder of Object.values(folders)) {
    if (!fs.existsSync(folder)) continue;
    const inside = fs.readdirSync(folder, { recursive: true, withFileTypes: true }).filter(entry => entry.isDirectory());
    for (const entry of inside) fs.utimesSync(path.join(entry.parentPath, entry.name), WRITTEN_AT, WRITTEN_AT);
    fs.utimesSync(folder, WRITTEN_AT, WRITTEN_AT);
  }
}

/**
 * Creates a data directory with the small state.
 * @param sessionsDir - Where the sessions are, when that is not in the data directory.
 */
function createCase(root, { sessionsDir } = {}) {
  const dataDir = path.join(root, 'data');
  const folders = { ...foldersOf(dataDir), ...(sessionsDir ? { sessions: sessionsDir } : {}) };
  for (const [name, text] of Object.entries(smallState())) {
    const [folder, ...rest] = name.split('/');
    writeOld(path.join(folders[folder], ...rest), text);
  }
  ageFolders(folders);
  return { dataDir, folders };
}

/** Puts a link in the place of a folder, which goes to `target`. Windows makes a junction without special rights. */
function linkFolder(folder, target) {
  fs.mkdirSync(path.dirname(target), { recursive: true });
  if (fs.existsSync(folder)) fs.renameSync(folder, target);
  fs.symlinkSync(target, folder, process.platform === 'win32' ? 'junction' : 'dir');
}

/** A case whose folder `delegations` is a link to one outside the data directory; `folders` has the real one. */
function createLinkedCase(root, options) {
  const data = createCase(root, options);
  const delegations = path.join(root, 'elsewhere', 'tasks');
  linkFolder(data.folders.delegations, delegations);
  return { ...data, folders: { ...data.folders, delegations } };
}

const migrate = ({ dataDir, folders }, { bounds, ...options } = {}) =>
  migrateLegacyState(dataDir, folders.sessions, { bounds: { ...BOUNDS, ...bounds }, ...options });

const exportState = ({ dataDir }, { bounds, ...options } = {}) =>
  exportLegacyState(dataDir, { bounds: { ...BOUNDS, ...bounds }, ...options });

/** Migrates, exports, migrates again, and puts the database and `migration.json` of the first migration back. */
async function restoreFirst(data) {
  const names = [DATABASE_FILE, 'migration.json'];
  const copy = name => path.join(path.dirname(data.dataDir), `copy-${name}`);
  await migrate(data);
  for (const name of names) fs.copyFileSync(path.join(data.dataDir, name), copy(name));
  await exportState(data);
  await migrate(data, { isAfterExport: true, bounds: { quietMs: 0 } });
  const { id } = readIntent(data.dataDir);
  for (const ending of ['-wal', '-shm']) fs.rmSync(path.join(data.dataDir, DATABASE_FILE + ending), { force: true });
  for (const name of names) fs.copyFileSync(copy(name), path.join(data.dataDir, name));
  return { first: readIntent(data.dataDir).id, last: id };
}

/**
 * Migrates and exports a case, moves its sessions to another folder, and migrates again.
 * @param isCopied - Whether that is done in a copy of the data directory, made after the export.
 * @returns The case with the new sessions folder, and the backup that the first migration left beside the old one.
 */
async function moveSessions(data, sessionsDir, { isCopied = false } = {}) {
  await migrate(data);
  const { id } = readIntent(data.dataDir);
  await exportState(data);
  const dataDir = isCopied ? `${data.dataDir}-copy` : data.dataDir;
  if (isCopied) fs.cpSync(data.dataDir, dataDir, { recursive: true, preserveTimestamps: true });
  const from = data.folders.sessions;
  fs.mkdirSync(path.dirname(sessionsDir), { recursive: true });
  fs.renameSync(from, sessionsDir);
  const moved = { dataDir, folders: { ...foldersOf(dataDir), sessions: sessionsDir } };
  await migrate(moved, { isAfterExport: true, bounds: { quietMs: 0 } });
  return { ...moved, first: id, backup: `${from}.backup-0.8-${id}` };
}

/**
 * A data directory that moved the sessions folder it shares with another one, exported, lost the folder to that one, and
 * so exported to its own `sessions`, from which it migrated again.
 * @returns It, with the backups that it and the other one left beside the shared folder.
 */
async function loseSharedSessions(root) {
  const again = { isAfterExport: true, bounds: { quietMs: 0 } };
  const sessionsDir = path.join(root, 'shared');
  const [mine, other] = ['mine', 'other'].map(name => createCase(path.join(root, name), { sessionsDir }));
  await migrate(mine);
  const { id } = readIntent(mine.dataDir);
  await exportState(mine);
  await migrate(other, { bounds: { quietMs: 0 } });
  await migrate(mine, again);
  const { folders } = await exportState(mine);
  await migrate({ ...mine, folders }, again);
  const backupOf = migration => `${sessionsDir}.backup-0.8-${migration}`;
  return { ...mine, folders, backup: backupOf(id), foreign: backupOf(readIntent(other.dataDir).id) };
}

const isFolder = target => fs.statSync(target, { throwIfNoEntry: false })?.isDirectory() ?? false;
const hasDatabase = dataDir => fs.existsSync(path.join(dataDir, DATABASE_FILE));
/** The names in a data directory, without the lock files, which stay. */
const namesIn = dataDir =>
  fs
    .readdirSync(dataDir)
    .filter(name => !name.endsWith('.lock'))
    .sort();
const readIntent = dataDir => JSON.parse(fs.readFileSync(path.join(dataDir, 'migration.json'), 'utf8'));
const readFence = folder => JSON.parse(fs.readFileSync(folder, 'utf8'));

/** The content of the old folders without what a rename changes. */
const contentOf = folder =>
  isFolder(folder) ? diskState(folder).map(([name, size, mtimeMs, , hash]) => [name, size, mtimeMs, hash]) : null;
const contentsOf = folders => Object.fromEntries(Object.entries(folders).map(([name, folder]) => [name, contentOf(folder)]));

/** Every row of the database but the entries, which have times of their own. */
function rowsOf(dataDir, name = DATABASE_FILE) {
  // A connection that only reads would leave the side files.
  const database = new DatabaseSync(path.join(dataDir, name));
  try {
    const tables = database.prepare(`SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name`).all();
    return Object.fromEntries(
      tables
        .filter(({ name }) => name !== 'meta')
        .map(({ name }) => [
          name,
          database
            .prepare(`SELECT * FROM ${name}`)
            .all()
            .map(row => ({ ...row })),
        ]),
    );
  } finally {
    database.close();
  }
}

/** What a migration has to leave, also an interrupted one: with a database, no old server can write to an old folder. */
function assertOneAuthority({ dataDir, folders }, message) {
  if (!hasDatabase(dataDir)) return;
  for (const folder of Object.values(folders))
    assert.equal(isFolder(folder), false, `${message ?? ''} ${folder} can be written beside the database`);
}

/**
 * Asserts that a migration is complete and lost nothing.
 * @param rows - What the database has to hold, from {@link rowsOf}.
 * @param contents - The old folders as they were, from {@link contentsOf}.
 */
function assertMigrated({ dataDir, folders }, { rows, contents }, message) {
  const { id, state } = readIntent(dataDir);
  assert.equal(state, 'done', message);
  assert.deepEqual(rowsOf(dataDir), rows, message);
  for (const [name, folder] of Object.entries(folders)) {
    const fence = readFence(folder);
    assert.equal(fence.migration, id, message);
    assert.equal(fence.backup, `${folder}.backup-0.8-${id}`, message);
    assert.deepEqual(contentOf(fence.backup), contents[name], `${message ?? ''} ${name}`);
  }
  const parents = new Set([dataDir, ...Object.values(folders).map(folder => path.dirname(folder))]);
  const left = [...parents].flatMap(parent => fs.readdirSync(parent)).filter(name => /\.fence-|\.new-/.test(name));
  assert.deepEqual(left, [], `${message ?? ''} no prepared fence or database is left`);
}

/** Runs `check` for each number from 1 to `count`, a few at a time: each one starts a process. */
async function forEachOperation(count, check) {
  let next = 0;
  const run = async () => {
    while (next < count) await check(++next);
  };
  await Promise.all(Array.from({ length: 3 }, run));
}

module.exports = {
  BOUNDS,
  ROOT,
  SESSIONS,
  TASK,
  WRITTEN_AT,
  ageFolders,
  assertMigrated,
  assertOneAuthority,
  contentOf,
  contentsOf,
  createCase,
  createLinkedCase,
  exportState,
  forEachOperation,
  hasDatabase,
  isFolder,
  linkFolder,
  loseSharedSessions,
  migrate,
  moveSessions,
  namesIn,
  readFence,
  readIntent,
  restoreFirst,
  rowsOf,
  writeOld,
};
