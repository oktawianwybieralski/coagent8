/** A migration in which the system keeps refusing any one of the operations (#383). */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { interceptOperations } = require('../../helpers/disk-operations.cjs');
const { assertMigrated, contentsOf, createCase, migrate, namesIn, rowsOf } = require('../../helpers/migration-case.cjs');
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

test('an activity folder that cannot be read ends the migration with nothing changed, until it can be read (#464)', async t => {
  for (const moment of ['before it begins', 'once a folder is moved']) {
    const data = createCase(path.join(tempDir, moment));
    const contents = contentsOf(data.folders);
    const activity = path.join(data.dataDir, 'activity');
    // A file in its place: every system refuses to list it, also for root.
    const block = () => fs.writeFileSync(activity, '');
    let restore = () => {};
    if (moment === 'before it begins') block();
    else {
      restore = interceptOperations({
        after({ name, target }) {
          if (name === 'rename' && target.startsWith(`${data.folders.sessions} > `)) block();
        },
      });
      t.after(restore);
    }
    await assert.rejects(migrate(data), error => {
      assert.ok(error.message.includes(activity), error.message);
      assert.equal(error.cause.syscall, 'scandir');
      return true;
    });
    restore();
    assert.equal(fs.statSync(activity).isFile(), true, moment);
    assert.deepEqual(contentsOf(data.folders), contents, moment);
    assert.deepEqual(namesIn(data.dataDir), ['activity', 'delegations', 'history', 'sessions'], moment);

    fs.rmSync(activity);
    assert.equal((await migrate(data)).isNew, true, moment);
    assertMigrated(data, { contents, rows: rowsOf(data.dataDir) }, moment);
  }
});
