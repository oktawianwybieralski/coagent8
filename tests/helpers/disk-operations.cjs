'use strict';

/**
 * Stops at operations of this process that change the disk: calls of `node:fs/promises` with the writes and syncs of
 * the files it opens, and of SQLite the commits and the checkpoints with `TRUNCATE`. The times of files are left out,
 * because a timer renews the one of a lease.
 */
const fsp = require('node:fs/promises');
const { DatabaseSync, StatementSync } = require('node:sqlite');

const CALLS = ['link', 'mkdir', 'rename', 'rm', 'rmdir', 'unlink', 'writeFile'];
/** Those that a full disk refuses. */
const NEEDS_SPACE = new Set(['mkdir', 'writeFile', 'open', 'write', 'sync', 'link', 'commit', 'checkpoint']);

/**
 * @param hooks - `before` runs before each operation and prevents it by throwing, `after` once it succeeded. Both
 * get `{ n, name, target }` with the count from 1. Those of SQLite do not wait for a promise.
 * @returns A function that ends this.
 */
function interceptOperations({ before = () => {}, after = () => {} }) {
  let count = 0;
  /** The commit of a transaction that only reads changes nothing. */
  let isReading = false;
  const undo = [];
  const replace = (owner, name, make) => {
    const real = owner[name];
    owner[name] = make(real);
    undo.push(() => (owner[name] = real));
  };
  const asynchronous = (name, target, run) => async () => {
    const operation = { n: ++count, name, target };
    await before(operation);
    const result = await run();
    await after(operation);
    return result;
  };
  const synchronous = (name, run) => {
    const operation = { n: ++count, name, target: 'database' };
    before(operation);
    const result = run();
    after(operation);
    return result;
  };
  for (const name of CALLS) {
    replace(
      fsp,
      name,
      real =>
        (...args) =>
          asynchronous(name, args.slice(0, name === 'rename' || name === 'link' ? 2 : 1).join(' > '), () => real(...args))(),
    );
  }
  replace(fsp, 'open', real => async (file, flags, ...rest) => {
    if (!/[wa+]/.test(String(flags ?? 'r'))) return real(file, flags, ...rest);
    const handle = await asynchronous('open', String(file), () => real(file, flags, ...rest))();
    for (const [method, name] of [
      ['writeFile', 'write'],
      ['sync', 'sync'],
    ]) {
      const inner = handle[method].bind(handle);
      handle[method] = (...args) => asynchronous(name, String(file), () => inner(...args))();
    }
    return handle;
  });
  replace(
    DatabaseSync.prototype,
    'exec',
    real =>
      function (sql) {
        const run = () => real.call(this, sql);
        if (sql.startsWith('BEGIN')) isReading = sql.includes('DEFERRED');
        return (sql === 'COMMIT' && !isReading) || sql.includes('journal_mode') ? synchronous('commit', run) : run();
      },
  );
  replace(
    StatementSync.prototype,
    'get',
    real =>
      function (...values) {
        const run = () => real.apply(this, values);
        return this.sourceSQL.includes('wal_checkpoint(TRUNCATE)') ? synchronous('checkpoint', run) : run();
      },
  );
  return () => {
    for (const restore of undo) restore();
  };
}

/** The error with which the system, or SQLite, refuses an operation. */
function refusalOf({ name }, code) {
  const isOfDatabase = name === 'commit' || name === 'checkpoint';
  if (!isOfDatabase) return Object.assign(new Error(`${code}: simulated, ${name}`), { code, syscall: name });
  // SQLITE_FULL and SQLITE_IOERR_WRITE.
  const errcode = code === 'ENOSPC' ? 13 : 778;
  return Object.assign(new Error(`simulated, ${code}`), { code: 'ERR_SQLITE_ERROR', errcode, errstr: 'simulated' });
}

module.exports = { NEEDS_SPACE, interceptOperations, refusalOf };
