'use strict';

const { randomBytes } = require('node:crypto');

/**
 * Stored session, task and root records of the test's data directory: complete ones to store, and
 * changes of a stored one as another server would leave it, in the store the test runs on.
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

/** Where the stored records of this process's data directory are kept. */
const kept = () =>
  require('../../src/sessions/state.ts').usesDatabase() ? require('./database-records.cjs') : require('./file-records.cjs');

/** Stores a record, or exactly this text for a damaged one. */
const storeRecord = (handle, record) => kept().storeRecord(handle, record);

/** The record as stored, without what a reader derives from it; null when there is none. */
const storedRecord = handle => kept().storedRecord(handle);

/** Damages the stored result of a task; its record stays readable where the store keeps them apart. */
const damageResult = handle => kept().damageResult(handle);

/** Changes a stored record in place, as another server or an older version left it. */
function editRecord(handle, change) {
  const record = storedRecord(handle);
  change(record);
  storeRecord(handle, record);
}

/** Removes a record without the code under test. */
const removeRecord = handle => kept().removeRecord(handle);

/** Makes a record, or a claim, look as if it was last written at this date. */
const ageRecord = (handle, date) => kept().ageRecord(handle, date);

/** The handles of all stored records of a kind: `sessions`, `tasks` or `roots`. */
const storedHandles = kind => kept().storedHandles(kind).sort();

/** Everything stored for a kind; in the file store also locks and temporary files, which are no records. */
const storedNames = kind => kept().storedNames(kind).sort();

/** The name a claim on the request id of a task has in this helper, wherever a handle is taken. */
const claimOf = taskHandle => `${taskHandle}.starting`;

/**
 * Keeps every change of a record out, as another server that changes it does.
 * @returns Ends that; until then this helper alone can change the record. Its `isAwaited()` tells
 * whether a change made by the code under test waits for the end.
 */
const holdRecord = handle => kept().holdRecord(handle);

/**
 * Calls `intercept` with the handle whenever the code under test is about to store a record; when it
 * throws, that write fails.
 * @returns Ends the interception.
 */
const interceptWrites = intercept => kept().interceptWrites(intercept);

/**
 * Calls `intercept` whenever the code under test lists the records of a kind; when it throws, that
 * list fails.
 * @returns Ends the interception.
 */
const interceptLists = (kind, intercept) => kept().interceptLists(kind, intercept);

/**
 * Makes the place of tasks and roots unusable.
 * @returns The refusal a write then meets, and the repair with all records back.
 */
const breakStore = () => kept().breakStore();

/** Whether the code under test holds a record, or the whole store, against other changes. */
const isAnyRecordHeld = () => kept().isAnyRecordHeld();

/** The file of a record, for a test of the file store alone. */
const recordFile = handle => require('./file-records.cjs').recordFile(handle);

module.exports = {
  recordFile,
  sessionRecord,
  taskRecord,
  rootRecord,
  storeRecord,
  storedRecord,
  damageResult,
  editRecord,
  removeRecord,
  ageRecord,
  storedHandles,
  storedNames,
  claimOf,
  holdRecord,
  interceptWrites,
  interceptLists,
  breakStore,
  isAnyRecordHeld,
};
