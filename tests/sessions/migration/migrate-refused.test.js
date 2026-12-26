/** A migration in which the system keeps refusing any one of the operations (#383). */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { assertRefusalsHarmless } = require('../../helpers/refused-migration.cjs');

// The real path, which the migration records: on macOS the temporary folder is behind a link.
const tempDir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'coagent8-migrate-refused-')));
test.after(() => fs.rmSync(tempDir, { recursive: true, force: true, maxRetries: 5 }));

const isSame = (operation, first) => first?.name === operation.name && first.target === operation.target;

test('an operation that stays refused is undone, or the next call completes', async t => {
  const undone = await assertRefusalsHarmless(
    t,
    tempDir,
    'EPERM',
    n => (operation, first) => operation.n === n || isSame(operation, first),
  );
  assert.ok(undone > 10);
});
