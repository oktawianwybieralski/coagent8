'use strict';

const assert = require('node:assert/strict');

const DEAD_PID = 2147483647;

/**
 * Returns a PID that no process can have, for a test that needs a dead owner (#414). The PID of
 * an ended child is not a safe choice: under load Windows can give a freed PID to a new process
 * within seconds, so it may name a living one. The assertion fails clearly when this system does
 * not refuse the PID with ESRCH.
 */
function deadPid() {
  let error = null;
  try {
    process.kill(DEAD_PID, 0);
  } catch (err) {
    error = err;
  }
  assert.ok(error && error.code === 'ESRCH', `PID ${DEAD_PID} must be refused with ESRCH, got ${error ? error.code : 'no error'}`);
  return DEAD_PID;
}

module.exports = { deadPid };
