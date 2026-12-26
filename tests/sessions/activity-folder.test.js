/** What the listing of the activity folder says about running work, also when the system refuses it (#464). */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { hasActiveServerCalls, otherActiveServer } = require('../../src/sessions/activity.ts');

/** A data directory with the record of a live server that is not this process. */
function createDataDir(t) {
  const dataDir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'coagent8-activity-folder-')));
  t.after(() => {
    t.mock.restoreAll();
    fs.rmSync(dataDir, { recursive: true, force: true });
  });
  const folder = path.join(dataDir, 'activity');
  fs.mkdirSync(folder);
  fs.writeFileSync(path.join(folder, 'server.json'), JSON.stringify({ pid: process.ppid, active: 1 }));
  return { dataDir, folder };
}

/** Answers each listing of the folder with the next code, the last one again and again; null lets it pass. */
function refuseListing(t, folder, codes) {
  const list = fs.readdirSync;
  let tries = 0;
  t.mock.method(fs, 'readdirSync', (target, ...rest) => {
    if (target !== folder) return list(target, ...rest);
    const code = codes[Math.min(tries++, codes.length - 1)];
    if (code) throw Object.assign(new Error(`${code}: simulated`), { code });
    return list(target, ...rest);
  });
  return () => tries;
}

test('without an activity folder no server works', t => {
  const { dataDir, folder } = createDataDir(t);
  fs.rmSync(folder, { recursive: true });
  assert.equal(hasActiveServerCalls(dataDir), false);
  assert.equal(otherActiveServer(dataDir), undefined);
});

for (const code of ['EACCES', 'EPERM', 'EMFILE']) {
  test(`an activity folder that stays refused with ${code} is an error that names it, not "no work"`, t => {
    const { dataDir, folder } = createDataDir(t);
    const triesOf = refuseListing(t, folder, [code]);
    const isExplained = error => {
      assert.equal(error.name, 'ToolError');
      assert.equal(error.code, 'PROCESS_ERROR');
      assert.ok(error.message.includes(folder), error.message);
      assert.ok(error.message.includes(code), error.message);
      assert.equal(error.cause.code, code);
      return true;
    };
    assert.throws(() => hasActiveServerCalls(dataDir), isExplained);
    assert.ok(triesOf() > 1, 'it was tried again');
    assert.throws(() => otherActiveServer(dataDir), isExplained);
  });
}

test('an activity folder that is refused once is listed again, and its records decide', t => {
  const { dataDir, folder } = createDataDir(t);
  refuseListing(t, folder, ['EMFILE', null]);
  assert.equal(hasActiveServerCalls(dataDir), true);
  t.mock.restoreAll();

  fs.rmSync(path.join(folder, 'server.json'));
  refuseListing(t, folder, ['EMFILE', null]);
  assert.equal(hasActiveServerCalls(dataDir), false);
});

test('an activity folder that vanishes between two tries means no work', t => {
  const { dataDir, folder } = createDataDir(t);
  const triesOf = refuseListing(t, folder, ['EPERM', 'ENOENT']);
  assert.equal(hasActiveServerCalls(dataDir), false);
  assert.equal(triesOf(), 2);
});
