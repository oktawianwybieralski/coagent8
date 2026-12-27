/** What the reader of the 0.8 folders makes of damaged, foreign and refused files (#383). */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent8-legacy-damage-'));
const data = path.join(tempDir, 'data');

const { readLegacyState } = require('../../../src/sessions/migration/legacy.ts');
const { diskState, foldersOf, readAll } = require('../../helpers/legacy-folders.cjs');
const oldFiles = require('../../helpers/old-files.cjs');
const { rootRecord, sessionRecord, taskRecord } = require('../../helpers/records.cjs');

const folders = foldersOf(data);
const recordFile = handle => oldFiles.recordFile(data, handle);
const storeRecord = (handle, record) => oldFiles.writeRecord(data, handle, record);
const historyFile = name => path.join(folders.history, name);
test.beforeEach(() => {
  for (const folder of [...Object.values(folders), path.join(folders.delegations, 'roots')]) fs.mkdirSync(folder, { recursive: true });
});
test.afterEach(() => fs.rmSync(data, { recursive: true, force: true }));
test.after(() => fs.rmSync(tempDir, { recursive: true, force: true }));

const sessionOf = digit => `syn_sess_${digit.repeat(24)}`;
const taskOf = digit => `task_${digit.repeat(32)}`;
const rootOf = digit => `root_${digit.repeat(32)}`;
const UUID = '01234567-89ab-4cde-8f01-23456789abcd';

/** Reads the folders, and checks that this left the disk as it was. */
async function readUnchanged() {
  const before = diskState(data);
  const read = await readAll(folders);
  assert.deepEqual(diskState(data), before);
  return read;
}

const KINDS = [
  { kind: 'session', folder: 'sessions', handleOf: sessionOf, make: handle => sessionRecord({ sessionHandle: handle }), limit: 64 * 1024 },
  { kind: 'task', folder: 'delegations', handleOf: taskOf, make: handle => taskRecord({ taskHandle: handle }), limit: 8 * 1024 * 1024 },
  {
    kind: 'root',
    folder: 'delegations/roots',
    handleOf: rootOf,
    make: handle => rootRecord({ rootHandle: handle }),
    limit: 8 * 1024 * 1024,
  },
];

for (const { kind, folder, handleOf, make, limit } of KINDS) {
  test(`a damaged ${kind} record is reported with its handle and time, and the others are given`, async () => {
    for (const digit of ['a', 'c']) storeRecord(handleOf(digit), make(handleOf(digit)));
    const damaged = handleOf('b');
    for (const text of ['{"schemaVersion":1,"ta', '', 'null', '7', '[]', '{}', '\0\0\0', ' '.repeat(limit + 1)]) {
      storeRecord(damaged, text);
      fs.utimesSync(recordFile(damaged), 1_700_000_000.0006, 1_700_000_000.0006);
      const { records, histories, findings } = await readUnchanged();
      assert.deepEqual(
        records.map(({ handle, record }) => [handle, record]),
        ['a', 'c'].map(digit => [handleOf(digit), JSON.parse(fs.readFileSync(recordFile(handleOf(digit)), 'utf8'))]),
      );
      assert.deepEqual(histories, []);
      const file = `${damaged}.json`;
      assert.deepEqual(
        findings,
        [{ type: 'finding', folder, file, kind, handle: damaged, reason: 'damaged', writtenAt: 1_700_000_000_001 }],
        text.slice(0, 40),
      );
    }
  });

  test(`a folder with the name of a ${kind} record is reported, not read`, async () => {
    fs.mkdirSync(recordFile(handleOf('b')));
    fs.utimesSync(recordFile(handleOf('b')), 1_700_000_000, 1_700_000_000);
    storeRecord(handleOf('c'), make(handleOf('c')));
    const { records, findings } = await readUnchanged();
    assert.equal(records.length, 1);
    assert.deepEqual(findings, [
      {
        type: 'finding',
        folder,
        file: `${handleOf('b')}.json`,
        reason: 'not-a-file',
        kind,
        handle: handleOf('b'),
        writtenAt: 1_700_000_000_000,
      },
    ]);
  });
}

test('records are given as stored: older ones without later fields, and fields of an unknown version', async () => {
  const at = '2026-10-20T10:00:00.000Z';
  const session = {
    sessionHandle: sessionOf('a'),
    backend: 'codex',
    workspace: tempDir,
    threadId: null,
    createdAt: at,
    lastUsedAt: at,
    // Neither is accepted on a later read, which then does without them.
    role: 'coordinate',
    lastReview: { verdict: 'MAYBE' },
    ofLaterVersion: { kept: [1, null] },
  };
  const task = {
    schemaVersion: 1,
    taskHandle: taskOf('a'),
    state: 'running',
    workspace: tempDir,
    serverPid: 1,
    startedAt: at,
    ofLaterVersion: true,
  };
  const root = { ...rootRecord({ rootHandle: rootOf('a'), createdAt: at, deadlineAt: at }), ofLaterVersion: 'kept' };
  delete root.limits.graceMinutes;
  for (const [handle, record] of [
    [sessionOf('a'), session],
    [taskOf('a'), task],
    [rootOf('a'), root],
  ])
    storeRecord(handle, record);
  const { records, findings } = await readUnchanged();
  assert.deepEqual(
    records.map(({ record }) => record),
    [session, task, root],
  );
  assert.deepEqual(findings, []);
});

test('expired records are given with their old time, so that their retention goes on', async () => {
  const at = new Date(Date.now() - 30 * 24 * 3600_000);
  storeRecord(sessionOf('a'), sessionRecord({ sessionHandle: sessionOf('a'), lastUsedAt: at.toISOString() }));
  storeRecord(taskOf('a'), taskRecord({ taskHandle: taskOf('a'), startedAt: at.toISOString(), finishedAt: at.toISOString() }));
  for (const handle of [sessionOf('a'), taskOf('a')]) fs.utimesSync(recordFile(handle), at, at);
  const { records, findings } = await readUnchanged();
  assert.deepEqual(
    records.map(({ handle, writtenAt }) => [handle, writtenAt]),
    [sessionOf('a'), taskOf('a')].map(handle => [handle, at.getTime()]),
  );
  assert.deepEqual(findings, []);
});

test('fractional file times are given in whole milliseconds', async () => {
  storeRecord(taskOf('a'), taskRecord({ taskHandle: taskOf('a') }));
  for (const [seconds, expected] of [
    [1_700_000_000.0004, 1_700_000_000_000],
    [1_700_000_000.1237, 1_700_000_000_124],
  ]) {
    fs.utimesSync(recordFile(taskOf('a')), seconds, seconds);
    assert.equal(Number.isInteger(fs.statSync(recordFile(taskOf('a'))).mtimeMs), false, 'the file system keeps the fraction');
    assert.equal((await readUnchanged()).records[0].writtenAt, expected);
  }
});

test('each file that is no record is reported with what it is', async () => {
  const expected = [
    ['sessions', `${sessionOf('a')}.json.lease`, 'lock'],
    ['sessions', `${sessionOf('a')}.json.tmp.${UUID}`, 'temporary'],
    ['sessions', `group-${'a'.repeat(32)}.lease`, 'lock'],
    ['sessions', 'notes.json', 'unknown-name'],
    ['delegations', `${sessionOf('a')}.json`, 'unknown-name'],
    ['delegations', `${taskOf('a')}.json.starting`, 'claim'],
    ['delegations', `${taskOf('a')}.json.starting.lease.reclaim.${UUID}`, 'lock'],
    ['delegations/roots', `${rootOf('a')}.json.lease.tmp.${UUID}`, 'lock'],
    ['delegations/roots', `${rootOf('a')}.json.bak`, 'unknown-name'],
    ['history', '.capacity.lock.lease', 'lock'],
    ['history', '.capacity.meta', 'size-cache'],
    ['history', `${sessionOf('a')}.lock.lease`, 'lock'],
    ['history', 'export.jsonl', 'unknown-name'],
  ];
  for (const [folder, name] of expected) fs.writeFileSync(path.join(data, folder, name), '{}');
  fs.mkdirSync(path.join(folders.history, 'old'));
  const { records, histories, findings } = await readUnchanged();
  assert.deepEqual([records, histories], [[], []]);
  const byName = list => list.map(entry => entry.join(' ')).sort();
  assert.deepEqual(
    byName(findings.map(({ folder, file, reason }) => [folder, file, reason])),
    byName([...expected, ['history', 'old', 'unknown-name']]),
  );
  assert.equal(findings.find(({ reason }) => reason === 'claim').handle, taskOf('a'));
});

/** Files are read one after another, so one can go while an earlier one is worked on. */
test('a file that is gone when its turn comes is reported', async () => {
  for (const digit of ['a', 'b', 'c']) storeRecord(sessionOf(digit), sessionRecord({ sessionHandle: sessionOf(digit) }));
  const items = [];
  for await (const item of readLegacyState(folders)) {
    if (!items.length) fs.rmSync(recordFile(sessionOf('b')));
    items.push([item.handle, item.type, item.reason]);
  }
  assert.deepEqual(items, [
    [sessionOf('a'), 'record', undefined],
    [sessionOf('b'), 'finding', 'vanished'],
    [sessionOf('c'), 'record', undefined],
  ]);
});

const HANDLE = sessionOf('a');
const LOG = `${HANDLE}.jsonl`;
const SNAPSHOT = `${HANDLE}.json`;
const header = JSON.stringify({ _type: 'header', schemaVersion: 1, sessionHandle: HANDLE, workspace: tempDir, nextSequence: 1 });
const event = (sequence, fields) => ({
  schemaVersion: 1,
  eventId: `event-${sequence}`,
  sequence,
  timestamp: new Date(1_700_000_000_000 + sequence).toISOString(),
  sessionHandle: HANDLE,
  turnId: 'turn-1',
  provider: 'codex',
  ...fields,
});
/** A streamed answer: events 2 and 3 are one message. */
const EVENTS = [
  event(1, { type: 'user_message', text: 'question' }),
  event(2, { type: 'assistant_delta', messageId: 'm', text: 'an ' }),
  event(3, { type: 'assistant_delta', messageId: 'm', text: 'answer' }),
  event(4, { type: 'turn_finished', status: 'completed' }),
];
const LINES = [header, ...EVENTS.map(item => JSON.stringify(item))];
const COMBINED = [EVENTS[0], { ...EVENTS[1], type: 'assistant_message', text: 'an answer' }, EVENTS[3]];
const snapshotOf = (events, nextSequence) =>
  JSON.stringify({
    schemaVersion: 1,
    sessionHandle: HANDLE,
    workspace: tempDir,
    updatedAt: EVENTS[0].timestamp,
    revision: 'a'.repeat(64),
    nextSequence,
    events,
  });

/** Stores the files of a history, the first one with the later time. */
function storeHistory(files) {
  Object.entries(files).forEach(([name, text], index) => {
    fs.writeFileSync(historyFile(name), text);
    fs.utimesSync(historyFile(name), 1_700_000_100.0006 - index * 60, 1_700_000_100.0006 - index * 60);
  });
}

const cut = LINES[4].slice(0, 30);
const damaged = [...LINES.slice(0, 3), 'x', ...LINES.slice(4)].join('\n');
const invalidEvent = [...LINES.slice(0, 4), JSON.stringify({ ...EVENTS[3], sessionHandle: sessionOf('b') })].join('\n');
const BEFORE_DAMAGE = [EVENTS[0], { ...EVENTS[1], type: 'assistant_message' }];
const OLDER = snapshotOf([EVENTS[0]], 2);
/** A log that was begun next to a snapshot with event 1. */
const damagedLater = [header.replace('"nextSequence":1', '"nextSequence":2'), LINES[2], 'x', LINES[4]].join('\n');

/** `isLoaded`: 0.8 reads this history as well, and gives the same. */
for (const { name, files, events, findings = [], isLoaded = false } of [
  { name: 'a log alone', files: { [LOG]: LINES.join('\n') + '\n' }, events: COMBINED, isLoaded: true },
  { name: 'a snapshot alone', files: { [SNAPSHOT]: OLDER }, events: [EVENTS[0]], isLoaded: true },
  { name: 'a log ahead of its snapshot', files: { [LOG]: LINES.join('\n'), [SNAPSHOT]: OLDER }, events: COMBINED, isLoaded: true },
  {
    name: 'a log that repeats the whole message at each update',
    files: {
      [LOG]: [
        header,
        ...[EVENTS[0], ...['an', 'an answer'].map((text, i) => ({ ...EVENTS[i + 1], type: 'assistant_message', text })), EVENTS[3]].map(
          item => JSON.stringify(item),
        ),
      ].join('\n'),
    },
    events: [COMBINED[0], { ...COMBINED[1], eventId: 'event-3', timestamp: EVENTS[2].timestamp }, COMBINED[2]],
    isLoaded: true,
  },
  {
    name: 'a snapshot as new as its log',
    files: { [SNAPSHOT]: snapshotOf(COMBINED, 5), [LOG]: LINES.join('\n') },
    events: COMBINED,
    isLoaded: true,
  },
  {
    name: 'a torn last line',
    files: { [LOG]: [...LINES.slice(0, 4), cut].join('\n') },
    events: COMBINED.slice(0, 2),
    findings: [[LOG, 'torn-line', { line: 5 }]],
    isLoaded: true,
  },
  {
    name: 'a damaged line after more events than its snapshot has',
    files: { [LOG]: damaged, [SNAPSHOT]: OLDER },
    events: BEFORE_DAMAGE,
    findings: [[LOG, 'damaged-line', { line: 4, lostLines: 2 }]],
  },
  {
    name: 'a damaged line and a snapshot that reaches further',
    files: { [LOG]: damaged, [SNAPSHOT]: snapshotOf(COMBINED, 5) },
    events: COMBINED,
    findings: [[LOG, 'snapshot-used', { line: 4, lostLines: 2 }]],
  },
  {
    name: 'a damaged line in a log that was begun next to its snapshot',
    files: { [LOG]: damagedLater, [SNAPSHOT]: OLDER },
    events: BEFORE_DAMAGE,
    findings: [[LOG, 'damaged-line', { line: 3, lostLines: 2 }]],
  },
  {
    name: 'a damaged line without a snapshot',
    files: { [LOG]: damaged },
    events: BEFORE_DAMAGE,
    findings: [[LOG, 'damaged-line', { line: 4, lostLines: 2 }]],
  },
  {
    name: 'a damaged line and a damaged snapshot',
    files: { [LOG]: damaged, [SNAPSHOT]: '{' },
    events: BEFORE_DAMAGE,
    findings: [
      [SNAPSHOT, 'log-used', {}],
      [LOG, 'damaged-line', { line: 4, lostLines: 2 }],
    ],
  },
  {
    name: 'an event of another session',
    files: { [LOG]: invalidEvent },
    events: COMBINED.slice(0, 2),
    findings: [[LOG, 'damaged-line', { line: 5, lostLines: 1 }]],
  },
  {
    name: 'a damaged snapshot newer than its log',
    files: { [SNAPSHOT]: OLDER.slice(0, -9), [LOG]: [...LINES, cut].join('\n') },
    events: COMBINED,
    findings: [
      [SNAPSHOT, 'log-used', {}],
      [LOG, 'torn-line', { line: 6 }],
    ],
  },
  {
    name: 'a log over the size limit and a sound snapshot',
    files: { [LOG]: ' '.repeat(10 * 1024 * 1024 + 1), [SNAPSHOT]: OLDER },
    events: [EVENTS[0]],
    findings: [[LOG, 'snapshot-used', {}]],
  },
  {
    name: 'nothing readable',
    files: { [LOG]: `x\n${LINES[1]}\n`, [SNAPSHOT]: '[]' },
    findings: [
      [SNAPSHOT, 'damaged', { writtenAt: 1_700_000_100_001 }],
      [LOG, 'damaged', { writtenAt: 1_700_000_100_001 }],
    ],
  },
]) {
  test(`a history with ${name}`, async () => {
    storeHistory(files);
    const other = sessionOf('c');
    fs.writeFileSync(historyFile(`${other}.jsonl`), LINES.join('\n').replaceAll(HANDLE, other));
    const { histories, findings: reported } = await readUnchanged();
    assert.deepEqual(
      reported,
      findings.map(([file, reason, more]) => ({
        type: 'finding',
        folder: 'history',
        file,
        reason,
        kind: 'history',
        handle: HANDLE,
        ...more,
      })),
    );
    assert.equal(histories.at(-1).handle, other);
    assert.equal(histories.at(-1).history.events.length, COMBINED.length, 'the history after it is whole');
    assert.equal(histories.length, events ? 2 : 1);
    if (events) {
      assert.deepEqual(histories[0].history.events, events);
      assert.equal(histories[0].history.workspace, tempDir);
      assert.equal(histories[0].writtenAt, 1_700_000_100_001);
    }
    if (isLoaded) assert.deepEqual(histories[0].history, oldFiles.readHistory(data, HANDLE));
    else assert.throws(() => oldFiles.readHistory(data, HANDLE));
  });
}

/** Two processes that wrote to one session numbered their events alike. */
const TWICE = [1, 1, 2, 9].map((sequence, index) => ({ ...EVENTS[0], sequence, eventId: `event-${index}` }));
const IN_ORDER = TWICE.map((item, index) => ({ ...item, sequence: [1, 2, 3, 9][index] }));
for (const { name, file, text } of [
  { name: 'log', file: LOG, text: [header, ...TWICE.map(item => JSON.stringify(item))].join('\n') },
  { name: 'snapshot', file: SNAPSHOT, text: snapshotOf(TWICE, 3) },
]) {
  test(`events of a ${name} whose numbers do not rise get the next ones, and the rest keep theirs`, async () => {
    storeHistory({ [file]: text });
    const { histories, findings } = await readUnchanged();
    assert.deepEqual(histories[0].history.events, IN_ORDER);
    assert.equal(histories[0].history.nextSequence, 10);
    assert.deepEqual(findings, [
      { type: 'finding', folder: 'history', file, reason: 'renumbered', kind: 'history', handle: HANDLE, events: 2 },
    ]);
  });
}

/** Lets the system refuse the first `times` calls of an asynchronous read of this path. */
function refuse(t, method, target, code, times = Infinity) {
  const real = fsp[method];
  let calls = 0;
  t.mock.method(fsp, method, (file, ...rest) => {
    if (file === target && calls++ < times) return Promise.reject(Object.assign(new Error(`${code}: fixture`), { code }));
    return real(file, ...rest);
  });
  return () => calls;
}

test('a file that is refused for a moment is read, not reported', async t => {
  storeRecord(taskOf('a'), taskRecord({ taskHandle: taskOf('a') }));
  const calls = refuse(t, 'open', recordFile(taskOf('a')), 'EBUSY', 3);
  const { records, findings } = await readAll(folders);
  assert.deepEqual([records.length, findings], [1, []]);
  assert.equal(calls(), 4);
});

for (const [what, method, target, code] of [
  ['record', 'open', () => recordFile(taskOf('a')), 'EACCES'],
  ['record whose time is asked', 'stat', () => recordFile(taskOf('a')), 'EPERM'],
  ['record on a failing disk', 'open', () => recordFile(taskOf('a')), 'EIO'],
  ['log', 'open', () => historyFile(LOG), 'EBUSY'],
  ['folder', 'readdir', () => folders.history, 'EPERM'],
]) {
  test(`a ${what} that stays refused (${code}) ends the reading with an error that names it`, async t => {
    storeRecord(taskOf('a'), taskRecord({ taskHandle: taskOf('a') }));
    storeHistory({ [LOG]: LINES.join('\n'), [SNAPSHOT]: OLDER });
    refuse(t, method, target(), code);
    const items = [];
    await assert.rejects(
      async () => {
        for await (const item of readLegacyState(folders)) items.push(item);
      },
      err => {
        assert.equal(err.code, 'PROTOCOL_ERROR');
        assert.ok(err.message.includes(path.basename(target())) && err.message.includes(code), err.message);
        assert.equal(err.cause.code, code);
        return true;
      },
    );
    assert.deepEqual(
      items.filter(({ type }) => type === 'finding'),
      [],
      'a refusal is not reported as damage',
    );
  });
}

test('a file in place of a folder is an error, not an empty folder', async () => {
  fs.rmSync(folders.history, { recursive: true });
  fs.writeFileSync(folders.history, 'fence\n');
  await assert.rejects(readAll(folders), /history \(ENOTDIR\)/);
});
