'use strict';

/**
 * Stored session, task and root records and histories of the test's data directory: complete ones to
 * store, and changes of a stored one as another server would leave it, through a connection of its own.
 */
const { randomBytes } = require('node:crypto');
const path = require('node:path');
const { DatabaseSync, StatementSync } = require('node:sqlite');

const { DATABASE_FILE } = require('../../src/storage/database.ts');

const id = bytes => randomBytes(bytes).toString('hex');

/** A complete record of an idle session. */
function sessionRecord(overrides = {}) {
  const now = new Date().toISOString();
  return {
    schemaVersion: 2,
    sessionHandle: `syn_sess_${id(12)}`,
    backend: 'codex',
    workspace: process.cwd(),
    threadId: null,
    state: 'idle',
    turnToken: null,
    turnCount: 0,
    activePid: null,
    activeTurnAt: null,
    createdAt: now,
    lastUsedAt: now,
    ...overrides,
  };
}

/** A complete record of a `delegate` task that this process completed. */
function taskRecord(overrides = {}) {
  const now = new Date().toISOString();
  return {
    schemaVersion: 1,
    taskHandle: `task_${id(16)}`,
    state: 'completed',
    role: 'delegate',
    workspace: process.cwd(),
    sessionHandle: 'syn_sess_0123456789abcdef01234567',
    backend: 'codex',
    model: 'gpt-6.1-sol',
    serverPid: process.pid,
    startedAt: now,
    finishedAt: now,
    ...overrides,
  };
}

/** A complete record of an open root without tasks. */
function rootRecord(overrides = {}) {
  return {
    schemaVersion: 1,
    rootHandle: `root_${id(16)}`,
    state: 'open',
    limits: { maxCalls: 64, maxConcurrent: 8, maxChildren: 16, maxDepth: 3, maxMinutes: 240, graceMinutes: 60 },
    createdAt: new Date().toISOString(),
    calls: 0,
    tasks: [],
    ...overrides,
  };
}

/** The connection that holds the database, if any: another one could not write. */
let holder;

/** Runs `use` on a connection to the database, which the code under test has created. */
function connected(use, timeout = 5000) {
  if (holder) return use(holder);
  const connection = new DatabaseSync(path.join(process.env.coagent8_DIR, DATABASE_FILE), { timeout });
  try {
    return use(connection);
  } finally {
    connection.close();
  }
}

/** The table and key of a record; the one of a claim is `<task>.starting`. */
function placeOf(handle) {
  const [key, claim] = handle.split('.');
  const table = claim ? 'request_claims' : key.startsWith('syn_sess_') ? 'sessions' : key.startsWith('root_') ? 'roots' : 'tasks';
  return { key, table };
}

function insert(table, columns) {
  const names = Object.keys(columns);
  connected(connection =>
    connection
      .prepare(`INSERT OR REPLACE INTO ${table} (${names.join(', ')}) VALUES (${names.map(() => '?').join(', ')})`)
      .run(...Object.values(columns)),
  );
}

function isJson(text) {
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
}

/** The handles of all stored records of a kind: `sessions`, `tasks` or `roots`. */
const storedHandles = kind =>
  connected(connection => connection.prepare(`SELECT handle FROM ${kind} ORDER BY handle`).all()).map(({ handle }) => handle);

/** Stores a record, or a damaged one made from a text. */
function storeRecord(handle, record) {
  const { key, table } = placeOf(handle);
  const now = Date.now();
  if (table === 'request_claims') {
    // The columns are typed, so a damaged claim is one that names no process.
    const { pid, identity = null, token } = typeof record === 'string' ? { pid: 0, token: '' } : record;
    insert(table, { handle: key, pid, identity, token, created_at: now });
    return;
  }
  const { result, ...rest } = typeof record === 'string' ? {} : record;
  // A table with a column generated from the record refuses text that is not JSON, so that becomes a JSON string.
  const text = typeof record !== 'string' ? JSON.stringify(rest) : isJson(record) ? record : JSON.stringify(record);
  insert(table, {
    handle: key,
    record: text,
    ...(table === 'tasks' ? { result: result === undefined ? null : JSON.stringify(result) } : {}),
    ...(table === 'sessions' ? {} : { updated_at: now }),
  });
}

/** Damages the stored result of a task; its record stays readable. */
function damageResult(handle) {
  connected(connection => connection.prepare(`UPDATE tasks SET result = '{"te' WHERE handle = ?`).run(handle));
}

/** The record as stored, without what a reader derives from it; null when there is none. */
function storedRecord(handle) {
  const { key, table } = placeOf(handle);
  const row = connected(connection => connection.prepare(`SELECT * FROM ${table} WHERE handle = ?`).get(key));
  if (!row) return null;
  if (table === 'request_claims') return { pid: row.pid, ...(row.identity ? { identity: row.identity } : {}), token: row.token };
  return { ...JSON.parse(row.record), ...(row.result ? { result: JSON.parse(row.result) } : {}) };
}

/** Removes a record without the code under test. */
function removeRecord(handle) {
  const { key, table } = placeOf(handle);
  connected(connection => connection.prepare(`DELETE FROM ${table} WHERE handle = ?`).run(key));
}

/** Makes a task, a root or a claim look as if it was last written at this date. */
function ageRecord(handle, date) {
  const { key, table } = placeOf(handle);
  const column = table === 'request_claims' ? 'created_at' : 'updated_at';
  connected(connection => connection.prepare(`UPDATE ${table} SET ${column} = ? WHERE handle = ?`).run(date.getTime(), key));
}

/**
 * Keeps every change of a record out, as another server that changes one does.
 * @param onAwaited - Called once, at the first attempt of the code under test to change a record.
 * @returns Ends that; until then this helper alone can change records. Its `isAwaited()` tells
 * whether a change made by the code under test waits for the end.
 */
async function holdRecord(onAwaited) {
  const connection = new DatabaseSync(path.join(process.env.coagent8_DIR, DATABASE_FILE), { timeout: 5000 });
  connection.exec('BEGIN IMMEDIATE');
  holder = connection;
  const { exec } = DatabaseSync.prototype;
  let isAwaited = false;
  DatabaseSync.prototype.exec = function (sql) {
    if (sql === 'BEGIN IMMEDIATE' && !isAwaited) {
      isAwaited = true;
      onAwaited?.();
    }
    return exec.call(this, sql);
  };
  const release = async () => {
    DatabaseSync.prototype.exec = exec;
    holder = undefined;
    connection.exec('COMMIT');
    connection.close();
  };
  return Object.assign(release, { isAwaited: () => isAwaited });
}

/**
 * Calls `intercept` with the handle whenever the code under test is about to store a record; when it
 * throws, that write fails.
 * @returns Ends the interception.
 */
function interceptWrites(intercept) {
  const { run } = StatementSync.prototype;
  StatementSync.prototype.run = function (...values) {
    if (/^INSERT INTO (sessions|tasks|roots|request_claims) /.test(this.sourceSQL)) intercept(values[0]);
    return run.apply(this, values);
  };
  return () => {
    StatementSync.prototype.run = run;
  };
}

/**
 * Calls `intercept` whenever the code under test lists the records of a kind; when it throws, that
 * list fails.
 * @returns Ends the interception.
 */
function interceptLists(kind, intercept) {
  const { all } = StatementSync.prototype;
  const lists = new RegExp(`^SELECT handle(, record)? FROM ${kind} `);
  StatementSync.prototype.all = function (...values) {
    if (lists.test(this.sourceSQL)) intercept();
    return all.apply(this, values);
  };
  return () => {
    StatementSync.prototype.all = all;
  };
}

/**
 * Makes the place of tasks and roots unusable.
 * @returns The refusal a write then meets, and the repair with all records back.
 */
function breakStore() {
  const rename = (from, to) => connected(connection => connection.exec(`ALTER TABLE ${from} RENAME TO ${to}`));
  for (const table of ['tasks', 'roots']) rename(table, `${table}_kept`);
  return {
    refusal: /no such table/,
    repair() {
      for (const table of ['tasks', 'roots']) rename(`${table}_kept`, table);
    },
  };
}

/** Whether the code under test holds the database against other changes: a transaction that writes keeps every other one out. */
const isAnyRecordHeld = () =>
  connected(connection => {
    try {
      connection.exec('BEGIN IMMEDIATE; ROLLBACK;');
      return false;
    } catch (err) {
      if (err.errcode === 5) return true;
      throw err;
    }
  }, 0);

/** What is stored of the history that has this handle, as text; empty when none has it. */
const storedHistoryText = handle =>
  connected(connection => {
    const history = connection.prepare('SELECT * FROM history_sessions WHERE handle = ?').get(handle);
    if (!history) return '';
    const rowsOf = table => connection.prepare(`SELECT * FROM ${table} WHERE history_id = ? ORDER BY seq`).all(history.id);
    return [history, ...rowsOf('history_events'), ...rowsOf('history_texts')].flatMap(row => Object.values(row)).join('\n');
  });

/** Stores a history of this size, last written at this date, without events a reader could use. */
function storeHistory(handle, bytes, date = new Date()) {
  insert('history_sessions', {
    handle,
    workspace: 'none',
    next_sequence: 1,
    revision: 'none',
    bytes,
    updated_at: date.getTime(),
  });
}

const hasHistory = handle =>
  connected(connection => connection.prepare('SELECT 1 FROM history_sessions WHERE handle = ?').get(handle)) !== undefined;

/** Removes the row of a history without the code under test; the rows of its events and texts stay. */
function removeHistory(handle) {
  connected(connection => connection.prepare('DELETE FROM history_sessions WHERE handle = ?').run(handle));
}

/** Makes a history look as if it was last written at this date. */
function ageHistory(handle, date) {
  connected(connection => connection.prepare('UPDATE history_sessions SET updated_at = ? WHERE handle = ?').run(date.getTime(), handle));
}

/** Gives the first event an identifier that no writer accepts, so that reading this event fails. */
function damageFirstEvent(handle) {
  connected(connection =>
    connection
      .prepare(
        `UPDATE history_events SET type = 'assistant_message', item_id = ?
         WHERE history_id = (SELECT id FROM history_sessions WHERE handle = ?) AND seq = 1`,
      )
      .run('x'.repeat(300 * 1024), handle),
  );
}

/** Changes a stored record in place, as another server or an older version left it. */
function editRecord(handle, change) {
  const record = storedRecord(handle);
  change(record);
  storeRecord(handle, record);
}

/** The name a claim on the request id of a task has in this helper, wherever a handle is taken. */
const claimOf = taskHandle => `${taskHandle}.starting`;

module.exports = {
  sessionRecord,
  taskRecord,
  rootRecord,
  editRecord,
  storedHandles,
  claimOf,
  storeRecord,
  damageResult,
  storedRecord,
  removeRecord,
  ageRecord,
  holdRecord,
  interceptWrites,
  interceptLists,
  breakStore,
  isAnyRecordHeld,
  storedHistoryText,
  storeHistory,
  hasHistory,
  removeHistory,
  ageHistory,
  damageFirstEvent,
};
