'use strict';

/**
 * A process that uses the database of a data directory and is driven over the Node.js IPC channel:
 * one message in, `{ command, ...arguments }`, one message out, `{ result }` or `{ error }`.
 * `writeUntilKilled` and the commands that end in `AndHang` run until a test kills the process, and
 * report on stdout. The latter stop inside a transaction, so that the kill meets a known point;
 * there IPC cannot report, because it needs the event loop.
 */
require('tsx/cjs');
const fs = require('node:fs');
const { openDatabase } = require('../../../src/storage/database.ts');
const { SCHEMA_STEPS } = require('../../../src/storage/schema.ts');

let database;

function hang() {
  fs.writeSync(1, 'hanging\n');
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
}

/** Longest time between two turns of the event loop while `work` runs. */
async function longestBlock(work) {
  let longest = 0;
  let last = performance.now();
  let running = true;
  const observe = () => {
    const now = performance.now();
    longest = Math.max(longest, now - last);
    last = now;
    if (running) setImmediate(observe);
  };
  setImmediate(observe);
  try {
    await work();
  } finally {
    running = false;
  }
  return longest;
}

const insertPair = (prepare, handle) => {
  prepare('INSERT INTO meta (key, value) VALUES (?, ?)').run(handle, 'written');
  prepare('INSERT INTO roots (handle, record, updated_at) VALUES (?, ?, 1)').run(handle, '{}');
};

const commands = {
  async open({ dataDir, options }) {
    database = await openDatabase(dataDir, options);
  },
  close() {
    database.close();
  },
  /** Counts up to `limit` together with the other workers and writes a pair of rows for each step. */
  async countTo({ name, limit }) {
    const waits = [];
    let steps = 0;
    const longestBlockMs = await longestBlock(async () => {
      for (;;) {
        const started = performance.now();
        const counted = await database.transact(
          prepare => {
            const value = Number(prepare("SELECT value FROM meta WHERE key = 'counter'").get().value);
            if (value >= limit) return false;
            prepare("UPDATE meta SET value = ? WHERE key = 'counter'").run(String(value + 1));
            insertPair(prepare, `${name}-${steps}`);
            return true;
          },
          { timeoutMs: 60000 },
        );
        waits.push(performance.now() - started);
        if (!counted) break;
        steps++;
      }
    });
    waits.sort((a, b) => a - b);
    return { steps, longestBlockMs, p99Ms: waits[Math.floor(waits.length * 0.99)], maxWaitMs: waits.at(-1) };
  },
  /** Writes pairs without end and reports each one on stdout after its commit. */
  async writeUntilKilled({ name }) {
    for (let i = 0; ; i++) {
      await database.transact(prepare => insertPair(prepare, `${name}-${i}`), { timeoutMs: 60000 });
      fs.writeSync(1, `committed ${name}-${i}\n`);
    }
  },
  async writeAndHang({ name }) {
    await database.transact(prepare => {
      insertPair(prepare, `${name}-whole`);
      prepare('INSERT INTO meta (key, value) VALUES (?, ?)').run(`${name}-half`, 'x'.repeat(16 * 1024 * 1024));
      hang();
    });
  },
  async upgradeAndHang({ dataDir, version }) {
    const step = {
      version,
      apply(connection) {
        connection.exec('CREATE TABLE added (value TEXT) STRICT');
        hang();
      },
    };
    await openDatabase(dataDir, { steps: [...SCHEMA_STEPS, step] });
  },
};

process.on('message', async ({ command, ...rest }) => {
  try {
    process.send({ result: (await commands[command](rest)) ?? null });
  } catch (err) {
    process.send({ error: err.stack });
  }
});
process.on('disconnect', () => process.exit());
process.send({ result: 'ready' });
