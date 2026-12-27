'use strict';

/**
 * Opens the state before each test of the file that requires this first, for tests that call a handler or a
 * read without a server.
 */
const test = require('node:test');

const { closeState, openState } = require('../../src/sessions/state.ts');

test.beforeEach(() => openState());
// Registered before the hook of the test file that removes its directory, which Windows refuses while
// the database is open.
test.after(closeState);
