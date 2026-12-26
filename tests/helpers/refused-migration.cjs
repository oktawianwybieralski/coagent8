'use strict';

/** Migrations of 0.8 files in which the system refuses operations, one migration for each operation (#383). */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { interceptOperations, refusalOf } = require('./disk-operations.cjs');
const {
  assertMigrated,
  assertOneAuthority,
  contentsOf,
  createCase,
  expireLeases,
  hasDatabase,
  migrate,
  rowsOf,
} = require('./migration-case.cjs');

/** Migrates while operations are refused; `isRefused` gets each one with the first that was refused. */
async function migrateRefused(data, code, isRefused) {
  let first;
  let count = 0;
  const restore = interceptOperations({
    before(operation) {
      count = operation.n;
      if (!isRefused(operation, first)) return;
      first ??= operation;
      throw refusalOf(operation, code);
    },
  });
  try {
    await migrate(data, { bounds: { refusedMs: 60 } });
    return { count };
  } catch (error) {
    return { count, error, first };
  } finally {
    restore();
  }
}

/**
 * Asserts for each operation that its refusal leaves everything as it was, or a state from which the next
 * call completes, and never two authorities.
 * @param root - An existing folder of the test, which gets one data directory for each operation.
 * @param code - The error code of the refusal.
 * @param refusalFrom - Gives, for the number of an operation, the `isRefused` of that migration.
 * @returns How many of the migrations failed and were undone.
 */
async function assertRefusalsHarmless(t, root, code, refusalFrom) {
  t.mock.method(process.stderr, 'write', () => true); // A lease that cannot be released is a warning.
  const whole = createCase(path.join(root, 'whole'));
  const contents = contentsOf(whole.folders);
  const { count } = await migrateRefused(whole, code, () => false);
  const expected = { contents, rows: rowsOf(whole.dataDir) };
  let undone = 0;
  for (let n = 1; n <= count; n++) {
    const data = createCase(path.join(root, `refused-${n}`));
    const { error, first } = await migrateRefused(data, code, refusalFrom(n));
    const message = `${n} ${first?.name} ${first?.target}: ${error?.stack}`;
    assertOneAuthority(data, message);
    if (error && !hasDatabase(data.dataDir)) {
      // Only a step of the undo that is refused as well leaves something behind, and the error says so.
      if (!/not every old folder could be put back/.test(error.message)) {
        undone++;
        assert.deepEqual(contentsOf(data.folders), contents, message);
        assert.equal(fs.existsSync(path.join(data.dataDir, 'migration.json')), false, message);
        assert.deepEqual(
          fs.readdirSync(data.dataDir).filter(entry => /backup|fence/.test(entry)),
          [],
          message,
        );
      }
    }
    // The lease that could not be removed belongs to this process, which lives on.
    expireLeases(data);
    await migrate(data);
    assertMigrated(data, expected, message);
  }
  t.diagnostic(`${count} operations, ${undone} failures undone`);
  return undone;
}

module.exports = { assertRefusalsHarmless };
