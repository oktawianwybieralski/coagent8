'use strict';

/**
 * Opens and fills databases on really full disks and prints one JSON line for each disk size.
 * It mounts a tmpfs of each size on the directory it is given, so it has to run in a mount
 * namespace of its own (`unshare -Urm`), where nothing outside sees the mounts.
 */
require('tsx/cjs');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { DATABASE_FILE, openDatabase } = require('../../../src/storage/database.ts');

const directory = process.argv[2];
const mount = options => execFileSync('mount', ['-t', 'tmpfs', '-o', options, 'tmpfs', directory]);
const outcome = err => err.failure ?? `${err.name}: ${err.message}`;

async function main() {
  for (let kib = 4; kib <= 640; kib += 12) {
    mount(`size=${kib}k`);
    const report = { kib, open: 'opened', write: null, written: 0, published: false, later: null };
    let database = await openDatabase(directory).catch(err => void (report.open = outcome(err)));
    while (database && !report.write) {
      await database
        .transact(prepare => prepare('INSERT INTO meta (key, value) VALUES (?, ?)').run(String(report.written), 'x'.repeat(3000)))
        .then(
          () => report.written++,
          err => (report.write = outcome(err)),
        );
    }
    database?.close();
    report.published = fs.existsSync(path.join(directory, DATABASE_FILE));
    // The user frees some space.
    mount('remount,size=16m');
    try {
      database = await openDatabase(directory);
      report.later = await database.read(prepare => prepare('SELECT count(*) AS n FROM meta').get().n);
      database.close();
    } catch (err) {
      report.later = outcome(err);
    }
    execFileSync('umount', [directory]);
    console.log(JSON.stringify(report));
  }
}

main();
