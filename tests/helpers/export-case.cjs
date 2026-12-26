'use strict';

/** Migrated data directories to export back to the files of 0.8, and what has to be true of them afterwards (#383). */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const { DATABASE_FILE } = require('../../src/storage/database.ts');
const { interceptOperations, refusalOf } = require('./disk-operations.cjs');
const { readAll } = require('./legacy-folders.cjs');
const { createCase, expireLeases, exportState, hasDatabase, isFolder, migrate, readIntent, rowsOf } = require('./migration-case.cjs');

/** Whether the database is at its place and servers can use it. */
function isInUse(dataDir) {
  if (!hasDatabase(dataDir)) return false;
  const database = new DatabaseSync(path.join(dataDir, DATABASE_FILE));
  try {
    return database.prepare('PRAGMA user_version').get().user_version !== -1;
  } finally {
    database.close();
  }
}

/** The exported folders that are in no place yet. */
const temporaryIn = directory => fs.readdirSync(directory, { recursive: true }).filter(name => name.includes('.export-'));

/** Creates a migrated case, and gives a function that puts it back into that state, which is faster than another migration. */
async function createMigrated(root) {
  const data = createCase(root);
  await migrate(data);
  const template = `${root}-template`;
  fs.cpSync(root, template, { recursive: true, preserveTimestamps: true });
  const reset = () => {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
    fs.cpSync(template, root, { recursive: true, preserveTimestamps: true });
  };
  return { data, reset };
}

/** What a whole export of the small state gives. */
async function expectExport(root) {
  const { data } = await createMigrated(root);
  const rows = rowsOf(data.dataDir);
  await exportState(data);
  return { rows, read: await readAll(data.folders) };
}

/**
 * Asserts what holds after any interruption, completes the export with a repeated call, and asserts the result.
 * @param expected - From {@link expectExport}.
 */
async function assertCompletes(data, expected, message) {
  const { dataDir, folders } = data;
  const isUsable = isInUse(dataDir);
  if (isUsable) {
    for (const folder of Object.values(folders)) assert.equal(isFolder(folder), false, `${message}: ${folder} beside a database in use`);
    assert.deepEqual(rowsOf(dataDir), expected.rows, message);
    assert.equal(readIntent(dataDir).state, 'done', message);
  }
  if (isFolder(folders.sessions)) {
    const others = [folders.delegations, folders.history];
    for (const folder of others) assert.equal(isFolder(folder), true, `${message}: a turn can start without ${folder}`);
  }
  const isExported = readIntent(dataDir).state === 'exported';
  if (isExported) await assert.rejects(exportState(data), /was already exported/, message);
  else await exportState(data);
  assert.equal(readIntent(dataDir).state, 'exported', message);
  assert.deepEqual(await readAll(folders), expected.read, message);
  assert.equal(hasDatabase(dataDir), false, `${message}: the retired database was moved aside`);
  assert.deepEqual(rowsOf(dataDir, `${DATABASE_FILE}.retired-${readIntent(dataDir).id}`), expected.rows, message);
  assert.deepEqual(temporaryIn(dataDir), [], message);
  return { isUsable, isExported };
}

/**
 * Exports once for each operation while the system refuses it, and asserts that nothing is lost.
 * @param isRefusedFrom - Gives, for the number of an operation, whether a later one is refused; it gets the first
 * refused one too.
 * @returns How many of the exports left the database in use.
 */
async function assertExportRefusalsHarmless(t, root, code, isRefusedFrom) {
  t.mock.method(process.stderr, 'write', () => true); // A lease that cannot be released is a warning.
  const expected = await expectExport(path.join(root, 'whole'));
  const { data, reset } = await createMigrated(path.join(root, 'case'));
  const run = async isRefused => {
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
    const error = await exportState(data, { bounds: { refusedMs: 60 } }).then(
      () => undefined,
      err => err,
    );
    restore();
    expireLeases(data);
    return { count, first, error };
  };
  const { count } = await run(() => false);
  let usable = 0;
  for (let n = 1; n <= count; n++) {
    reset();
    const { first, error } = await run(isRefusedFrom(n));
    const message = `${n} ${first?.name} ${first?.target}: ${error?.stack}`;
    if ((await assertCompletes(data, expected, message)).isUsable) usable++;
  }
  t.diagnostic(`${count} operations, ${usable} times the database stayed in use`);
  return usable;
}

module.exports = { assertCompletes, assertExportRefusalsHarmless, createMigrated, expectExport, isInUse, temporaryIn };
