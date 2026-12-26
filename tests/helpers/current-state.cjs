'use strict';

/** The state the code under test works with, on either store (#383). */
const { closeState, openState, state } = require('../../src/sessions/state.ts');
const { clearHistoryCache } = require('../../src/sessions/history/index.ts');

/** Goes on with the files or the database of a data directory, as a new process would. */
async function useState(dataDir, store) {
  closeState();
  clearHistoryCache();
  if (store === 'database') process.env.COAGENT8_TEST_STATE = 'sqlite';
  else delete process.env.COAGENT8_TEST_STATE;
  process.env.coagent8_DIR = dataDir;
  await openState();
}

/** The sessions, tasks and roots of the current store and the histories of these handles, in a form that does not depend on the store. */
async function everything(historyHandles) {
  const store = state();
  const valuesOf = table => table.entries().map(({ handle }) => [handle, table.read(handle)]);
  const histories = [];
  for (const handle of historyHandles) histories.push([handle, await store.history.read(handle)]);
  return {
    sessions: valuesOf(store.sessions),
    tasks: valuesOf(store.tasks),
    roots: valuesOf(store.roots),
    writtenAt: store.tasks.entries().map(({ handle }) => [handle, Math.round(store.tasks.writtenAt(handle))]),
    histories,
  };
}

module.exports = { everything, useState };
