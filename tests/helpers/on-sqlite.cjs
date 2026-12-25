'use strict';

/**
 * Runs the tests of the file that requires this first with state in the SQLite database, in this
 * process and in the servers it starts (#381).
 */
const test = require('node:test');

process.env.COAGENT8_TEST_STATE = 'sqlite';
const { closeState, openState } = require('../../src/sessions/state.ts');

// A server opens the state before it handles a call; a test that calls a handler or a read directly does not.
test.beforeEach(() => openState());
// Registered before the hook of the test file that removes its directory, which Windows refuses while
// the database is open.
test.after(closeState);
