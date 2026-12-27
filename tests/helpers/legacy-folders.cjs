'use strict';

/** The folders 0.8 keeps its state in, for tests of what reads them. */
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const { readLegacyState } = require('../../src/sessions/migration/legacy.ts');

const foldersOf = data => ({
  sessions: path.join(data, 'sessions'),
  delegations: path.join(data, 'delegations'),
  history: path.join(data, 'history'),
});

/** Everything the reader gives, by type. */
async function readAll(folders) {
  const read = { records: [], histories: [], findings: [] };
  const lists = { record: read.records, history: read.histories, finding: read.findings };
  for await (const item of readLegacyState(folders)) lists[item.type].push(item);
  return read;
}

/** Each file and folder below a directory with its size, the times of its last write and change, and its content. */
function diskState(directory) {
  return fs
    .readdirSync(directory, { recursive: true })
    .sort()
    .map(name => {
      const file = path.join(directory, name);
      const stat = fs.statSync(file, { throwIfNoEntry: false }) ?? fs.lstatSync(file);
      const content = stat.isFile() ? createHash('sha256').update(fs.readFileSync(file)).digest('hex') : null;
      return [name, stat.size, stat.mtimeMs, stat.ctimeMs, content];
    });
}

module.exports = { diskState, foldersOf, readAll };
