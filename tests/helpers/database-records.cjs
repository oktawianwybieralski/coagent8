'use strict';

/** The database store behind records.cjs, through a connection of its own, as another server has. */
const path = require('node:path');
const { DatabaseSync, StatementSync } = require('node:sqlite');

const { DATABASE_FILE } = require('../../src/storage/database.ts');

const TABLES = { sessions: 'sessions', tasks: 'tasks', roots: 'roots' };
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

const storedHandles = kind =>
  connected(connection => connection.prepare(`SELECT handle FROM ${TABLES[kind]}`).all()).map(({ handle }) => handle);

module.exports = {
  storeRecord(handle, record) {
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
  },
  damageResult(handle) {
    connected(connection => connection.prepare(`UPDATE tasks SET result = '{"te' WHERE handle = ?`).run(handle));
  },
  storedRecord(handle) {
    const { key, table } = placeOf(handle);
    const row = connected(connection => connection.prepare(`SELECT * FROM ${table} WHERE handle = ?`).get(key));
    if (!row) return null;
    if (table === 'request_claims') return { pid: row.pid, ...(row.identity ? { identity: row.identity } : {}), token: row.token };
    return { ...JSON.parse(row.record), ...(row.result ? { result: JSON.parse(row.result) } : {}) };
  },
  removeRecord(handle) {
    const { key, table } = placeOf(handle);
    connected(connection => connection.prepare(`DELETE FROM ${table} WHERE handle = ?`).run(key));
  },
  ageRecord(handle, date) {
    const { key, table } = placeOf(handle);
    const column = table === 'request_claims' ? 'created_at' : 'updated_at';
    connected(connection => connection.prepare(`UPDATE ${table} SET ${column} = ? WHERE handle = ?`).run(date.getTime(), key));
  },
  storedHandles,
  storedNames: storedHandles,
  async holdRecord() {
    const connection = new DatabaseSync(path.join(process.env.coagent8_DIR, DATABASE_FILE), { timeout: 5000 });
    connection.exec('BEGIN IMMEDIATE');
    holder = connection;
    const { exec } = DatabaseSync.prototype;
    let isAwaited = false;
    DatabaseSync.prototype.exec = function (sql) {
      if (sql === 'BEGIN IMMEDIATE') isAwaited = true;
      return exec.call(this, sql);
    };
    const release = async () => {
      DatabaseSync.prototype.exec = exec;
      holder = undefined;
      connection.exec('COMMIT');
      connection.close();
    };
    return Object.assign(release, { isAwaited: () => isAwaited });
  },
  interceptWrites(intercept) {
    const { run } = StatementSync.prototype;
    StatementSync.prototype.run = function (...values) {
      if (/^INSERT INTO (sessions|tasks|roots|request_claims) /.test(this.sourceSQL)) intercept(values[0]);
      return run.apply(this, values);
    };
    return () => {
      StatementSync.prototype.run = run;
    };
  },
  interceptLists(kind, intercept) {
    const { all } = StatementSync.prototype;
    const lists = new RegExp(`^SELECT handle(, record)? FROM ${kind} `);
    StatementSync.prototype.all = function (...values) {
      if (lists.test(this.sourceSQL)) intercept();
      return all.apply(this, values);
    };
    return () => {
      StatementSync.prototype.all = all;
    };
  },
  breakStore() {
    const rename = (from, to) => connected(connection => connection.exec(`ALTER TABLE ${from} RENAME TO ${to}`));
    for (const table of ['tasks', 'roots']) rename(table, `${table}_kept`);
    return {
      refusal: /no such table/,
      repair() {
        for (const table of ['tasks', 'roots']) rename(`${table}_kept`, table);
      },
    };
  },
  /** A transaction that writes keeps every other one out. */
  isAnyRecordHeld: () =>
    connected(connection => {
      try {
        connection.exec('BEGIN IMMEDIATE; ROLLBACK;');
        return false;
      } catch (err) {
        if (err.errcode === 5) return true;
        throw err;
      }
    }, 0),
  storedHistoryText: handle =>
    connected(connection => {
      const history = connection.prepare('SELECT * FROM history_sessions WHERE handle = ?').get(handle);
      if (!history) return '';
      const rowsOf = table => connection.prepare(`SELECT * FROM ${table} WHERE history_id = ? ORDER BY seq`).all(history.id);
      return [history, ...rowsOf('history_events'), ...rowsOf('history_texts')].flatMap(row => Object.values(row)).join('\n');
    }),
  storeHistory(handle, bytes, date) {
    insert('history_sessions', {
      handle,
      workspace: 'none',
      next_sequence: 1,
      revision: 'none',
      bytes,
      updated_at: date.getTime(),
    });
  },
  hasHistory: handle =>
    connected(connection => connection.prepare('SELECT 1 FROM history_sessions WHERE handle = ?').get(handle)) !== undefined,
  removeHistory(handle) {
    connected(connection => connection.prepare('DELETE FROM history_sessions WHERE handle = ?').run(handle));
  },
  ageHistory(handle, date) {
    connected(connection => connection.prepare('UPDATE history_sessions SET updated_at = ? WHERE handle = ?').run(date.getTime(), handle));
  },
  damageFirstEvent(handle) {
    connected(connection =>
      connection
        .prepare(
          `UPDATE history_events SET type = 'assistant_message', item_id = ?
           WHERE history_id = (SELECT id FROM history_sessions WHERE handle = ?) AND seq = 1`,
        )
        .run('x'.repeat(300 * 1024), handle),
    );
  },
};
