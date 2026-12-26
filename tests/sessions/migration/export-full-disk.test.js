/** An export in which any one of the operations is refused once, or the disk is full from it on (#383). */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { NEEDS_SPACE } = require('../../helpers/disk-operations.cjs');
const { assertExportRefusalsHarmless } = require('../../helpers/export-case.cjs');

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent8-export-full-'));
test.after(() => fs.rmSync(tempDir, { recursive: true, force: true, maxRetries: 5 }));
const directory = name => fs.mkdtempSync(path.join(tempDir, name));

test('an operation that is refused once is repeated or taken back, or a repeated export completes', async t => {
  await assertExportRefusalsHarmless(t, directory('once-'), 'EPERM', n => operation => operation.n === n);
});

test('a disk that is full from any operation on loses nothing', async t => {
  const isRefusedFrom = n => operation => operation.n >= n && NEEDS_SPACE.has(operation.name);
  assert.ok((await assertExportRefusalsHarmless(t, directory('full-'), 'ENOSPC', isRefusedFrom)) > 2);
});
