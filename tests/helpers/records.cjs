'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { randomBytes } = require('node:crypto');

/**
 * Stored session, task and root records of the test's data directory: complete ones to store, and
 * changes of a stored one as another server would leave it. Only this file knows where they are kept.
 */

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

/** The file of a session, task or root handle, which also names its lock. */
function recordFile(handle) {
  if (handle.startsWith('syn_sess_')) return require('../../src/sessions/session.ts').getSessionFilePath(handle);
  return path.join(process.env.coagent8_DIR, 'delegations', ...(handle.startsWith('root_') ? ['roots'] : []), `${handle}.json`);
}

/** Stores a record, or exactly this text for a damaged one. */
function storeRecord(handle, record) {
  const file = recordFile(handle);
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.writeFileSync(file, typeof record === 'string' ? record : JSON.stringify(record));
}

/** The record as stored, without what a reader derives from it; null when there is none. */
function storedRecord(handle) {
  const file = recordFile(handle);
  return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : null;
}

/** Changes a stored record in place, as another server or an older version left it. */
function editRecord(handle, change) {
  const record = storedRecord(handle);
  change(record);
  storeRecord(handle, record);
}

module.exports = { sessionRecord, taskRecord, rootRecord, recordFile, storeRecord, storedRecord, editRecord };
