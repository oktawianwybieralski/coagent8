'use strict';

/**
 * A process that imports the 0.8 folders of a data directory, driven as tests/helpers/worker.cjs says.
 * The commands that end in `AndHang` stop at a known point until a test kills the process, and report that
 * on stdout, because they block the event loop.
 */
require('tsx/cjs');
const fs = require('node:fs');
const path = require('node:path');
const { StatementSync } = require('node:sqlite');
const { setTimeout: delay } = require('node:timers/promises');
const { importLegacyState } = require('../../../src/sessions/migration/import.ts');
const { foldersOf } = require('../../helpers/legacy-folders.cjs');

function hang() {
  fs.writeSync(1, 'hanging\n');
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
}

const commands = {
  /** Imports, and publishes only when `together` processes are ready to, so that they compete for it. */
  import({ dataDir, id, meeting, together }) {
    return importLegacyState(dataDir, foldersOf(dataDir), id, {
      async beforePublish() {
        fs.writeFileSync(path.join(meeting, String(process.pid)), '');
        while (fs.readdirSync(meeting).length < together) await delay(5);
      },
    });
  },
  importAndHang({ dataDir, id, isComplete }) {
    if (!isComplete) {
      const { run } = StatementSync.prototype;
      StatementSync.prototype.run = function (...values) {
        const result = run.apply(this, values);
        if (this.sourceSQL.startsWith('INSERT INTO tasks ')) hang();
        return result;
      };
    }
    return importLegacyState(dataDir, foldersOf(dataDir), id, { beforePublish: hang });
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
