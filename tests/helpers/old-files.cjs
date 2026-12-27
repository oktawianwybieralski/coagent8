'use strict';

/**
 * The files a server of 0.8 keeps its state in, written and read as that version does it: a record is one JSON file,
 * and a history is a log with a snapshot of its combined events (#383).
 */
const fs = require('node:fs');
const path = require('node:path');

const { parseHistoryLog, parseSnapshotEvents } = require('../../src/sessions/migration/history-files.ts');
const { SESSION_LIMIT, toConversationEvent } = require('../../src/sessions/history/types.ts');
const { readBoundedFileSync } = require('../../src/storage/read.ts');
const { canonicalPath } = require('../../src/workspace/identity.ts');

const folderOf = handle =>
  handle.startsWith('syn_sess_') ? 'sessions' : handle.startsWith('root_') ? path.join('delegations', 'roots') : 'delegations';

const recordFile = (dataDir, handle) => path.join(dataDir, folderOf(handle), `${handle}.json`);

/** Stores a record, or a damaged one with this text. */
function writeRecord(dataDir, handle, record) {
  const file = recordFile(dataDir, handle);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, typeof record === 'string' ? record : JSON.stringify(record));
}

const historyFiles = (dataDir, handle) => ['.jsonl', '.json'].map(extension => path.join(dataDir, 'history', handle + extension));
const timeOf = file => fs.statSync(file, { throwIfNoEntry: false })?.mtimeMs;

function readLog(file, handle) {
  const { history, damage } = parseHistoryLog(readBoundedFileSync(file, SESSION_LIMIT), handle, timeOf(file));
  if (damage) throw damage.error;
  return history;
}

/**
 * The history of a session, or null when there is none: its snapshot, unless the log is newer.
 * @throws When the file it reads is damaged beyond a torn last line.
 */
function readHistory(dataDir, handle) {
  const [log, snapshot] = historyFiles(dataDir, handle);
  const [logTime, snapshotTime] = [log, snapshot].map(timeOf);
  if (logTime === undefined && snapshotTime === undefined) return null;
  if (snapshotTime === undefined || logTime > snapshotTime) return readLog(log, handle);
  const history = parseSnapshotEvents(readBoundedFileSync(snapshot, SESSION_LIMIT), handle);
  let last = 0;
  for (const { sequence } of history.events) {
    if (sequence <= last) throw new Error('Invalid history event.');
    last = sequence;
  }
  return history;
}

/**
 * Gives a function that appends batches of events of one turn, as a process with a memory of its own.
 * @param onAppended - Called between the append to the log and the new snapshot, when there is one.
 */
function historyAppender(dataDir, turn, onAppended = () => {}) {
  const [log, snapshot] = historyFiles(dataDir, turn.handle);
  const workspace = canonicalPath(turn.workspace);
  let next;
  return (batch, isStreaming) => {
    if (next === undefined) {
      const existing = readHistory(dataDir, turn.handle);
      if (existing && existing.workspace !== workspace) throw new Error('History workspace mismatch.');
      next = existing?.nextSequence ?? 1;
      if (!fs.existsSync(log)) {
        fs.mkdirSync(path.dirname(log), { recursive: true });
        const header = { _type: 'header', schemaVersion: 1, sessionHandle: turn.handle, workspace, nextSequence: next };
        fs.writeFileSync(log, `${JSON.stringify(header)}\n`);
      }
    }
    fs.appendFileSync(log, batch.map(event => `${JSON.stringify(toConversationEvent(event, turn, next++))}\n`).join(''));
    const hasMessage = batch.some(({ type }) => type === 'user_message' || type === 'assistant_message');
    if (!batch.some(({ type }) => type === 'turn_finished') && (isStreaming || !hasMessage)) return;
    const history = { ...readLog(log, turn.handle), updatedAt: new Date().toISOString() };
    onAppended();
    fs.writeFileSync(snapshot, JSON.stringify(history));
  };
}

/** Everything in the files, with the histories of these handles, in the form of `everything` of current-state.cjs. */
function everythingInFiles(dataDir, historyHandles) {
  const handlesIn = folder =>
    fs
      .readdirSync(path.join(dataDir, folder))
      .filter(name => name.endsWith('.json'))
      .map(name => name.slice(0, -'.json'.length))
      .sort();
  const valuesOf = folder => handlesIn(folder).map(handle => [handle, JSON.parse(fs.readFileSync(recordFile(dataDir, handle), 'utf8'))]);
  return {
    sessions: valuesOf('sessions'),
    tasks: valuesOf('delegations'),
    roots: valuesOf(path.join('delegations', 'roots')),
    writtenAt: handlesIn('delegations').map(handle => [handle, Math.round(timeOf(recordFile(dataDir, handle)))]),
    histories: historyHandles.map(handle => [handle, readHistory(dataDir, handle)]),
  };
}

module.exports = { everythingInFiles, historyAppender, readHistory, recordFile, writeRecord };
