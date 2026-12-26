/** A migration in which any one of the operations is refused once, or the disk is full from it on (#383). */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { NEEDS_SPACE } = require('../../helpers/disk-operations.cjs');
const { assertRefusalsHarmless } = require('../../helpers/refused-migration.cjs');

// The real path, which the migration records: on macOS the temporary folder is behind a link.
const tempDir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'coagent8-migrate-full-')));
test.after(() => fs.rmSync(tempDir, { recursive: true, force: true, maxRetries: 5 }));

const directory = name => fs.mkdtempSync(path.join(tempDir, name));

test('an operation that is refused once is repeated or undone, or the next call completes', async t => {
  await assertRefusalsHarmless(t, directory('once-'), 'EPERM', n => operation => operation.n === n);
});

test('a disk that is full from any operation on is no obstacle for the undo', async t => {
  const isRefusedFrom = n => operation => operation.n >= n && NEEDS_SPACE.has(operation.name);
  assert.ok((await assertRefusalsHarmless(t, directory('full-'), 'ENOSPC', isRefusedFrom)) > 35);
});
