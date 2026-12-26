/** An export in which the system keeps refusing any one of the operations (#383). */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { assertExportRefusalsHarmless } = require('../../helpers/export-case.cjs');

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent8-export-refused-'));
test.after(() => fs.rmSync(tempDir, { recursive: true, force: true, maxRetries: 5 }));

const isSame = (operation, first) => first?.name === operation.name && first.target === operation.target;

test('an operation that stays refused leaves the database in use, or a repeated export completes', async t => {
  const usable = await assertExportRefusalsHarmless(
    t,
    tempDir,
    'EPERM',
    n => (operation, first) => operation.n === n || isSame(operation, first),
  );
  assert.ok(usable > 10);
});
