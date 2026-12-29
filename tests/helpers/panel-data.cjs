'use strict';

/** A data directory with agents in it, written as a server writes it, for tests of the live panel. */
const { randomUUID } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const { ownProcessIdentity } = require('../../src/sessions/activity.ts');
const { openDatabaseStore } = require('../../src/sessions/database-store.ts');
const { rootRecord, sessionRecord, taskRecord } = require('./records.cjs');

/** The identity of this process where the panel compares it (Linux), any text elsewhere. */
const liveIdentity = () => (process.platform === 'linux' ? ownProcessIdentity() : 'fixture-identity');

/** The activity file of a server that works. */
function writeActivity(dataDir, pid = process.pid, identity = liveIdentity()) {
  const dir = path.join(dataDir, 'activity');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${pid}-${identity.replace(/[^A-Za-z0-9._-]/g, '_')}.json`);
  fs.writeFileSync(file, JSON.stringify({ pid, identity, active: 1, updatedAt: Date.now(), storage: 'sqlite' }));
  return file;
}

const ago = ms => new Date(Date.now() - ms).toISOString();

/** A running task of this process. */
const runningTask = (overrides = {}) =>
  taskRecord({
    state: 'running',
    finishedAt: undefined,
    serverPid: process.pid,
    serverIdentity: liveIdentity(),
    ...overrides,
  });

/** The entry of a task in its root. */
const inRoot = (task, overrides = {}) => ({
  taskHandle: task.taskHandle,
  sessionHandle: task.sessionHandle,
  pid: task.serverPid,
  pidIdentity: task.serverIdentity,
  depth: 1,
  startedAt: task.startedAt,
  ...(task.finishedAt ? { endedAt: task.finishedAt } : {}),
  ...overrides,
});

const sessionHandle = () => `syn_sess_${randomUUID().replaceAll('-', '').slice(0, 24)}`;

/**
 * Stores records as a server does.
 * @returns The handle to the writer; `close` leaves the database without a log, as the end of the last server.
 */
async function openWriter(dataDir) {
  const store = await openDatabaseStore(dataDir);
  return {
    store,
    task: async record => {
      await store.tasks.write(record.taskHandle, JSON.parse(JSON.stringify(record)));
      return record;
    },
    root: async record => {
      await store.roots.write(record.rootHandle, JSON.parse(JSON.stringify(record)));
      return record;
    },
    session: async record => {
      await store.sessions.write(record.sessionHandle, record);
      return record;
    },
    history: (handle, workspace, events) => store.history.appender({ handle, workspace, provider: 'codex', turnId: randomUUID() })(events),
    close: () => store.close(),
  };
}

module.exports = {
  ago,
  inRoot,
  liveIdentity,
  openWriter,
  rootRecord,
  runningTask,
  sessionHandle,
  sessionRecord,
  taskRecord,
  writeActivity,
};
