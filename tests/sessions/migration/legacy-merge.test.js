/** The two files of a 0.8 history: no event of either one is missing, whatever their times say (#383). */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent8-legacy-merge-'));
process.env.coagent8_DIR = path.join(tempDir, 'data');
test.after(() => fs.rmSync(tempDir, { recursive: true, force: true }));

const { parseHistoryLog, parseSnapshotEvents } = require('../../../src/sessions/history/file-reader.ts');
const { openFileHistory } = require('../../../src/sessions/history/file-store.ts');
const { readLegacyHistory } = require('../../../src/sessions/migration/legacy-history.ts');
const { interceptOperations } = require('../../helpers/disk-operations.cjs');

const written = path.join(tempDir, 'data', 'history');
const restored = path.join(tempDir, 'restored');
fs.mkdirSync(restored);
const readIfThere = file => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : undefined);

/** Numbers from 0 up to `below` that are the same in each run. */
function randomFrom(seed) {
  let state = seed;
  return below => {
    state = (state * 1103515245 + 12345) % 2147483648;
    return Math.floor((state / 2147483648) * below);
  };
}

/** One turn as batches of a server; a whole message begins with what was streamed of it. */
function batchesOf(random, turnId) {
  const batches = [{ events: [{ type: 'user_message', text: `question of ${turnId}` }], isStreaming: false }];
  for (let message = 0; message <= random(2); message++) {
    const messageId = `m${message}`;
    let text = '';
    for (let part = 0; part <= random(3); part++) {
      text += `part ${part} `;
      batches.push({ events: [{ type: 'assistant_delta', messageId, text: `part ${part} ` }], isStreaming: true });
    }
    if (random(2)) batches.push({ events: [{ type: 'tool_started', toolId: 't', name: 'shell' }], isStreaming: true });
    if (random(3)) batches.push({ events: [{ type: 'assistant_message', messageId, text: `${text}end` }], isStreaming: false });
  }
  batches.push({ events: [{ type: 'turn_finished', status: 'completed' }], isStreaming: false });
  return batches;
}

let sessions = 0;
/**
 * Lets the file store write a history.
 * @param writers - How many processes write at once, each with a turn of its own.
 * @param loseLogAt - Deletes the log before this batch.
 * @returns The files as a process leaves them that is stopped after an append or after a snapshot.
 */
async function statesOf(seed, { writers = 1, loseLogAt } = {}) {
  const random = randomFrom(seed);
  const handle = `syn_sess_${String(++sessions).padStart(24, '0')}`;
  const [log, snapshot] = ['.jsonl', '.json'].map(extension => path.join(written, handle + extension));
  const states = [];
  const look = () => states.push({ log: readIfThere(log), snapshot: readIfThere(snapshot) });
  const restore = interceptOperations({
    before: ({ name, target }) => void (name === 'rename' && target.endsWith(` > ${snapshot}`) && look()),
  });
  let count = 0;
  try {
    for (let turns = 0; turns < 2; turns++) {
      const running = Array.from({ length: writers }, (_, writer) => {
        const turnId = `turn-${turns}-${writer}`;
        const append = openFileHistory().appender({ handle, workspace: tempDir, provider: 'codex', turnId });
        return { append, batches: batchesOf(random, turnId) };
      });
      while (running.some(({ batches }) => batches.length)) {
        const { append, batches } = running[random(writers)];
        const batch = batches.shift();
        if (!batch) continue;
        if (++count === loseLogAt) fs.rmSync(log);
        await append(batch.events, batch.isStreaming, {});
        look();
      }
    }
  } catch (err) {
    // The store refuses the next turn when a snapshot has repeated numbers, or a log lost its header with the first line.
    if (!/^(Invalid history event|History workspace mismatch)\.$/.test(err.message)) throw err;
  } finally {
    restore();
  }
  return { handle, states };
}

const TIMES = { 'the snapshot is newer': [100, 160], 'the log is newer': [160, 100], 'both are as old': [100, 100] };

/** Reads a history from these two files with times in this order. */
async function readFrom(handle, { log, snapshot }, order) {
  const files = {};
  for (const [index, [kind, extension, text]] of [
    ['log', '.jsonl', log],
    ['snapshot', '.json', snapshot],
  ].entries()) {
    const file = path.join(restored, handle + extension);
    fs.rmSync(file, { force: true });
    if (text === undefined) continue;
    fs.writeFileSync(file, text);
    fs.utimesSync(file, 1_700_000_000 + TIMES[order][index], 1_700_000_000 + TIMES[order][index]);
    files[kind] = handle + extension;
  }
  return readLegacyHistory(restored, handle, files);
}

const givenBy = (handle, { log, snapshot }) => [
  ...(log === undefined ? [] : parseHistoryLog(log, handle, 0).history.events),
  ...(snapshot === undefined ? [] : parseSnapshotEvents(snapshot, handle).events),
];
/** An event is there with its text, or with one that goes on from it. */
const has = (events, given) =>
  events.some(event => {
    if (event.type !== given.type || event.turnId !== given.turnId) return false;
    if (event.type === 'assistant_message') return event.messageId === given.messageId && event.text.startsWith(given.text);
    return event.type === 'turn_finished' || event.eventId === given.eventId;
  });

function assertNothingMissing(handle, files, { history }, message) {
  const { events, nextSequence } = history;
  for (const given of givenBy(handle, files)) assert.ok(has(events, given), `${message}: ${JSON.stringify(given)} is missing`);
  const ids = events.map(({ eventId }) => eventId);
  assert.equal(new Set(ids).size, ids.length, `${message}: an event is there twice`);
  let last = 0;
  for (const { sequence } of events) {
    assert.ok(sequence > last, `${message}: the numbers rise`);
    last = sequence;
  }
  assert.ok(nextSequence > last, message);
}
const withoutNumber = events => events.map(({ sequence: _none, ...event }) => event);

for (const { name, writers, seeds } of [
  { name: 'one process', writers: 1, seeds: [1, 2, 3, 4] },
  { name: 'two processes that number their events alike', writers: 2, seeds: [5, 6, 7] },
]) {
  test(`a history of ${name} is the one of its log wherever the process stopped, whatever the times`, async () => {
    let repeated = 0;
    for (const seed of seeds) {
      const { handle, states } = await statesOf(seed, { writers });
      for (const [index, files] of states.entries()) {
        const whole = parseHistoryLog(files.log, handle, 0).history;
        for (const order of Object.keys(TIMES)) {
          const message = `seed ${seed}, state ${index}, ${order}`;
          const read = await readFrom(handle, files, order);
          assertNothingMissing(handle, files, read, message);
          assert.deepEqual(withoutNumber(read.history.events), withoutNumber(whole.events), message);
          assert.equal(read.history.workspace, whole.workspace, message);
          const isRenumbered = read.findings.some(({ reason }) => reason === 'renumbered');
          if (isRenumbered) repeated++;
          else assert.deepEqual([read.history.events, read.history.nextSequence], [whole.events, whole.nextSequence], message);
          assert.ok(
            read.findings.every(({ reason }) => reason === 'renumbered'),
            message,
          );
        }
      }
    }
    assert.equal(repeated > 0, writers > 1);
  });
}

test('a log that is begun next to a snapshot goes on from it', async () => {
  for (const [seed, loseLogAt] of [
    [1, 2],
    [2, 4],
    [3, 6],
    [4, 8],
  ]) {
    const { handle, states } = await statesOf(seed, { loseLogAt });
    for (const [index, files] of states.entries()) {
      for (const order of Object.keys(TIMES)) {
        const message = `seed ${seed}, state ${index}, ${order}`;
        const read = await readFrom(handle, files, order);
        assertNothingMissing(handle, files, read, message);
        const { log, snapshot } = files;
        const workspaces = [log && parseHistoryLog(log, handle, 0).history.workspace, snapshot && JSON.parse(snapshot).workspace];
        assert.equal(read.history.workspace, workspaces.find(Boolean) ?? '', message);
        assert.deepEqual(read.findings, [], message);
      }
    }
  }
});

test('no pair of copies loses an event, also with a torn or damaged log', async () => {
  let pairs = 0;
  for (const options of [{}, { writers: 2 }, { loseLogAt: 7 }]) {
    const { handle, states } = await statesOf(8, options);
    const random = randomFrom(9);
    for (const { log } of states) {
      for (const { snapshot } of states) {
        const lines = log.trimEnd().split('\n');
        const at = 1 + random(lines.length - 1);
        const variants = {
          whole: log,
          torn: log.trimEnd().slice(0, -10),
          damaged: lines.toSpliced(at, 1, 'x').join('\n') + '\n{}\n',
        };
        for (const [variant, text] of Object.entries(variants)) {
          const files = { log: text, snapshot };
          const order = Object.keys(TIMES)[pairs++ % 3];
          const read = await readFrom(handle, files, order);
          if (!read.history) {
            assert.equal(givenBy(handle, files).length, 0);
            continue;
          }
          assertNothingMissing(handle, files, read, `${JSON.stringify(options)}, ${variant}, ${order}`);
          const { tornLine, damage } = parseHistoryLog(text, handle, 0);
          const reported = read.findings.filter(({ reason }) => reason !== 'renumbered').map(({ reason, line }) => [reason, line]);
          if (tornLine) assert.deepEqual(reported, [['torn-line', tornLine]]);
          else if (damage) {
            assert.equal(reported.length, 1);
            assert.ok(['damaged-line', 'snapshot-used'].includes(reported[0][0]) && reported[0][1] === damage.line, `${reported}`);
          } else assert.deepEqual(reported, []);
        }
      }
    }
  }
  assert.ok(pairs > 500, `${pairs}`);
});
