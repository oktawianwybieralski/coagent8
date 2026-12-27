/** What a migration refuses before it makes a lock file, and what the preview says about it (#473). */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

const { previewMigration } = require('../../../src/sessions/migration/preview.ts');
const { diskState, foldersOf } = require('../../helpers/legacy-folders.cjs');
const { startWorker } = require('../../helpers/worker.cjs');
const { createCase, exportState, hasDatabase, linkFolder, migrate } = require('../../helpers/migration-case.cjs');

const WORKER = path.join(__dirname, '../../fixtures/migration/migrate-worker.cjs');
// The real path, which an error names: macOS links the temporary folder, Windows gives short names.
const tempDir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'coagent8-preflight-')));
test.after(() => fs.rmSync(tempDir, { recursive: true, force: true, maxRetries: 5 }));

let roots = 0;
const newRoot = () => fs.mkdtempSync(path.join(tempDir, `case-${++roots}-`));

/** Asserts that a migration is refused and leaves the folder as it is, and without `options` the same of the preview. */
async function refuses(root, data, refusal, options) {
  const before = diskState(root);
  await assert.rejects(migrate(data, options), refusal);
  assert.deepEqual(diskState(root), before, 'the migration made or moved nothing');
  if (options) return;
  const { next, error } = await previewMigration(data.dataDir, data.folders.sessions);
  assert.equal(next, 'refused');
  await assert.rejects(Promise.reject(error), refusal);
  assert.deepEqual(diskState(root), before, 'the preview neither');
}

/** Gives the disk this much free space; Linux takes the kind of the file system from the same call. */
function limitSpace(t, change) {
  const { statfs } = fsp;
  t.mock.method(fsp, 'statfs', async (...args) => Object.assign(await statfs(...args), change));
}

test('a network directory is refused, also one that does not exist yet', async t => {
  const root = newRoot();
  const data = createCase(root);
  let toNetwork = target => target;
  if (process.platform === 'linux') limitSpace(t, { type: 0x6969 });
  else {
    // The administrative share of this machine is the one network path a test can expect on Windows.
    toNetwork = target => target.replace(/^([a-z]):/i, '\\\\localhost\\$1$$');
    if (process.platform !== 'win32' || !fs.existsSync(toNetwork(root))) return t.skip('no network path to use here');
  }
  const refusal = { name: 'DatabaseError', failure: 'network', message: /network directory .*local disk/ };
  const dataDir = toNetwork(data.dataDir);
  await refuses(root, { dataDir, folders: foldersOf(dataDir) }, refusal);
  const missing = path.join(toNetwork(root), 'not', 'there');
  await refuses(root, { dataDir: missing, folders: foldersOf(missing) }, refusal);
});

test('a disk with less space than twice the old files is refused', async t => {
  const root = newRoot();
  const data = createCase(root);
  const files = fs.readdirSync(data.dataDir, { recursive: true }).map(name => fs.statSync(path.join(data.dataDir, name)));
  const bytes = files.filter(stats => stats.isFile()).reduce((sum, { size }) => sum + size, 0);
  limitSpace(t, { blocks: 1000, bsize: 1, bavail: bytes * 2 - 1 });
  await refuses(root, data, {
    name: 'ToolError',
    code: 'PROCESS_ERROR',
    message: /free space.*Nothing was changed\. Free some disk space/,
  });

  t.mock.restoreAll();
  limitSpace(t, { blocks: 1000, bsize: 1, bavail: bytes * 2 });
  assert.equal((await previewMigration(data.dataDir, data.folders.sessions)).bytes, bytes);
  assert.equal((await migrate(data)).isNew, true);

  // The way back after an export is a new migration too.
  await exportState(data);
  t.mock.restoreAll();
  limitSpace(t, { blocks: 1000, bsize: 1, bavail: 1 });
  await refuses(root, data, { message: /free space/ }, { isAfterExport: true });
});

test('after an export, a backup from before it takes no space, since it is not read', async t => {
  const data = createCase(newRoot());
  await migrate(data);
  await exportState(data);
  fs.rmSync(data.folders.sessions, { recursive: true });
  const left = ['delegations', 'history'].flatMap(name =>
    fs.readdirSync(data.folders[name], { recursive: true }).map(file => fs.statSync(path.join(data.folders[name], file))),
  );
  const bytes = left.filter(stats => stats.isFile()).reduce((sum, { size }) => sum + size, 0);
  limitSpace(t, { blocks: 1000, bsize: 1, bavail: bytes * 2 });
  assert.equal((await migrate(data, { isAfterExport: true })).entry.counts.session, 0);
});

test('the space is no reason to refuse where the disk does not tell it, without old data, and for what was begun', async t => {
  limitSpace(t, { blocks: 0, bsize: 1, bavail: 0 });
  assert.equal((await migrate(createCase(newRoot()))).isNew, true);
  t.mock.restoreAll();
  if (process.platform !== 'linux') {
    t.mock.method(fsp, 'statfs', () => Promise.reject(Object.assign(new Error('not known'), { code: 'ENOSYS' })));
    assert.equal((await migrate(createCase(newRoot()))).isNew, true);
    t.mock.restoreAll();
  }

  limitSpace(t, { blocks: 1000, bsize: 1, bavail: 0 });
  const dataDir = path.join(newRoot(), 'new');
  assert.equal((await migrate({ dataDir, folders: foldersOf(dataDir) })).isNew, true);
  const begun = createCase(newRoot());
  await assert.rejects((await startWorker(t, WORKER)).call('migrate', { ...begun, killAfter: 20 }), /the worker ended/);
  assert.equal((await migrate(begun)).isNew, true);
  assert.equal(hasDatabase(begun.dataDir), true);
});

test('a directory that cannot be written is refused by its name', async t => {
  const root = newRoot();
  const data = createCase(root);
  const { access } = fsp;
  // A refusal that every system and also root can have; the rights themselves differ between them.
  t.mock.method(fsp, 'access', async (file, mode) => {
    if (file === data.dataDir && mode & fs.constants.W_OK) throw Object.assign(new Error('refused'), { code: 'EACCES', syscall: 'access' });
    return access(file, mode);
  });
  await refuses(
    root,
    data,
    err => err.code === 'PROCESS_ERROR' && err.message.includes(`"${data.dataDir}"`) && /write permission/.test(err.message),
  );
});

test(
  'the rights of a directory are what counts',
  { skip: process.platform === 'win32' || process.getuid() === 0 ? 'no rights that refuse a write here' : false },
  async t => {
    const root = newRoot();
    const data = createCase(root);
    fs.chmodSync(data.dataDir, 0o500);
    t.after(() => fs.chmodSync(data.dataDir, 0o700));
    await refuses(root, data, err => err.message.includes(`cannot write to the directory "${data.dataDir}"`));
  },
);

for (const name of ['sessions', 'delegations', 'history']) {
  for (const hasTarget of [true, false]) {
    test(`a folder ${name} that is a link${hasTarget ? '' : ' without a target'} is refused before anything changes`, async () => {
      const root = newRoot();
      const data = createCase(root);
      const folder = data.folders[name];
      const target = path.join(root, 'elsewhere', name);
      linkFolder(folder, target);
      if (!hasTarget) fs.renameSync(target, `${target}-away`);
      const advice = 'Nothing was changed. Put the real folder in its place and start again.';
      await refuses(root, data, err => err.message.startsWith(`"${folder}" is a link`) && err.message.endsWith(advice));

      // What the message advises works.
      if (!hasTarget) fs.renameSync(`${target}-away`, target);
      fs.rmSync(folder);
      fs.renameSync(target, folder);
      assert.deepEqual((await migrate(data)).entry.counts, { session: 2, task: 1, root: 1, history: 1 });
    });
  }
}

test('a data directory that is a link itself is migrated and exported at its real place', async () => {
  const root = newRoot();
  const data = createCase(path.join(root, 'real'));
  const link = path.join(root, 'link');
  linkFolder(link, path.join(root, 'real', 'data'));
  const linked = { dataDir: link };
  assert.equal((await migrate(linked)).entry.counts.session, 2);
  assert.equal((await previewMigration(data.dataDir, data.folders.sessions)).next, 'nothing');
  await exportState(linked);
  assert.equal(fs.readdirSync(data.folders.sessions).length, 2);
});
