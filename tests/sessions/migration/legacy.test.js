/** The reader of the 0.8 folders on the state that published versions left (#383). */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent8-legacy-'));
process.env.coagent8_END_NOTES_DIR = path.join(tempDir, 'notes');

const { readLegacyState } = require('../../../src/sessions/migration/legacy.ts');
const { closeState, openState } = require('../../../src/sessions/state.ts');
const { parseSession } = require('../../../src/sessions/session-record.ts');
const { readRoot } = require('../../../src/sessions/roots.ts');
const { readTask } = require('../../../src/sessions/tasks.ts');
const { unpackDataSet } = require('../../helpers/migration-data.cjs');
const { diskState, foldersOf, readAll } = require('../../helpers/legacy-folders.cjs');
const { everythingInFiles } = require('../../helpers/old-files.cjs');

test.after(() => {
  closeState();
  fs.rmSync(tempDir, { recursive: true, force: true, maxRetries: 5 });
});

let directories = 0;
/** The recorded state of a version as the current data directory. */
function unpack(version) {
  const root = path.join(tempDir, `set-${++directories}`);
  const data = path.join(root, 'data');
  fs.mkdirSync(root);
  process.env.coagent8_DIR = data;
  return { data, names: unpackDataSet(version, data, fs.realpathSync.native(root)) };
}

for (const version of ['0.8.3', '0.8.4']) {
  test(`everything ${version} stored is given once, as that version reads it`, async () => {
    const { data, names } = unpack(version);
    const before = diskState(data);
    const { records, histories, findings } = await readAll(foldersOf(data));
    assert.deepEqual(diskState(data), before, 'nothing on the disk changed');

    assert.deepEqual(
      findings.map(({ file, reason }) => [file, reason]),
      [['.capacity.meta', 'size-cache']],
    );
    const files = everythingInFiles(
      data,
      histories.map(({ handle }) => handle),
    );
    const given = [];
    for (const [kind, stored, folder] of [
      ['session', files.sessions, 'sessions'],
      ['task', files.tasks, 'delegations'],
      ['root', files.roots, 'delegations/roots'],
    ]) {
      const found = records.filter(item => item.kind === kind);
      assert.deepEqual(
        found.map(({ handle, record }) => [handle, record]),
        stored,
      );
      for (const { handle, writtenAt } of found) {
        const name = `${folder}/${handle}.json`;
        assert.equal(writtenAt, Math.round(fs.statSync(path.join(data, name)).mtimeMs), name);
        given.push(name);
      }
    }
    assert.deepEqual(
      histories.map(({ handle, history }) => [handle, history]),
      files.histories,
    );
    for (const { handle, writtenAt } of histories) {
      const files = ['json', 'jsonl'].map(extension => `history/${handle}.${extension}`);
      assert.equal(writtenAt, Math.round(Math.max(...files.map(name => fs.statSync(path.join(data, name)).mtimeMs))));
      given.push(...files);
    }
    assert.deepEqual(given.sort(), names.filter(name => !name.endsWith('.capacity.meta')).sort());
  });

  test(`the recorded state of ${version} holds the cases it is recorded for`, async () => {
    const { data } = unpack(version);
    const { records, histories } = await readAll(foldersOf(data));
    const of = kind => records.filter(item => item.kind === kind).map(({ record }) => record);
    const idle = of('session').filter(({ state: name }) => name === 'idle');
    assert.deepEqual([...new Set(idle.map(({ role }) => role))].sort(), ['consult', 'delegate', 'review']);
    const continuing = of('task').find(task => task.continues);
    const first = of('task').find(task => task.taskHandle === continuing.continues);
    assert.deepEqual([first.state, continuing.state, first.continuedBy], ['completed', 'completed', continuing.taskHandle]);
    assert.ok(first.requestFingerprint && first.result.text.includes('RESULT'));
    assert.deepEqual(continuing.messages, ['Make b two.']);
    const root = of('root').find(({ rootHandle }) => rootHandle === first.rootHandle);
    assert.deepEqual(
      root.tasks.map(({ taskHandle }) => taskHandle),
      [first.taskHandle, continuing.taskHandle],
    );
    const states = of('task').map(task => task.state);
    assert.ok(states.includes('failed') && states.includes('cancelled'), states.join());

    const typesOf = ({ history }) => history.events.map(({ type }) => type);
    const finishes = histories.map(({ history }) => history.events.filter(({ type }) => type === 'turn_finished'));
    assert.ok(finishes.some(turns => turns.length > 1 && turns.every(({ usage }) => usage)));
    assert.equal(finishes.flat().filter(({ usage }) => usage?.incomplete).length, version === '0.8.4' ? 1 : 0);
    const ahead = histories.filter(({ handle }) => {
      const [log, snapshot] = ['jsonl', 'json'].map(extension => path.join(data, 'history', `${handle}.${extension}`));
      return fs.statSync(log).mtimeMs > fs.statSync(snapshot).mtimeMs;
    });
    assert.equal(ahead.length, 1);
    const stored = JSON.parse(fs.readFileSync(path.join(data, 'history', `${ahead[0].handle}.json`), 'utf8'));
    assert.ok(typesOf(ahead[0]).length > stored.events.length, 'the events that only the log has are given');

    // The owners of the records accept them, too.
    await openState();
    for (const { taskHandle } of of('task')) assert.equal(readTask(taskHandle).taskHandle, taskHandle);
    for (const { rootHandle } of of('root')) assert.equal(readRoot(rootHandle).rootHandle, rootHandle);
    for (const session of of('session')) assert.ok(parseSession(session, session.sessionHandle));
  });
}

test('the folders are read wherever they are, under any name', async () => {
  const { data } = unpack('0.8.4');
  const expected = await readAll(foldersOf(data));
  const moved = {
    sessions: path.join(tempDir, 'elsewhere', 'sessions.backup-1'),
    delegations: path.join(data, 'delegations.backup-1'),
    history: path.join(data, 'history.backup-1'),
  };
  fs.mkdirSync(path.dirname(moved.sessions), { recursive: true });
  for (const [folder, target] of Object.entries(moved)) {
    fs.renameSync(path.join(data, folder), target);
    fs.writeFileSync(path.join(data, folder), 'a file in place of the folder');
  }
  assert.deepEqual(await readAll(moved), expected);
});

test('missing and empty folders hold nothing, and none is created', async () => {
  const data = path.join(tempDir, 'none');
  const nothing = { records: [], histories: [], findings: [] };
  assert.deepEqual(await readAll(foldersOf(data)), nothing);
  assert.equal(fs.existsSync(data), false);
  for (const folder of ['sessions', 'delegations', 'history']) fs.mkdirSync(path.join(data, folder), { recursive: true });
  assert.deepEqual(await readAll(foldersOf(data)), nothing);
  assert.deepEqual(fs.readdirSync(path.join(data, 'delegations')), []);
});

test('the event loop goes on between two items', async t => {
  const { data } = unpack('0.8.4');
  let turns = 0;
  let timer;
  const count = () => {
    turns++;
    timer = setImmediate(count);
  };
  count();
  t.after(() => clearImmediate(timer));
  let seen = -1;
  let items = 0;
  for await (const item of readLegacyState(foldersOf(data))) {
    if (item.type === 'finding') continue;
    assert.ok(turns > seen, `nothing else ran before ${item.handle}`);
    seen = turns;
    items++;
  }
  assert.ok(items > 10);
});
