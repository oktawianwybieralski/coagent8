'use strict';

/**
 * The recorded state of published versions (#383) as text in the repository, and as files in a folder of
 * a test. A data set maps each file to the time of its last write, which decides what a reader of a
 * history takes and which Git does not keep, and to its JSON content.
 */
const fs = require('node:fs');
const path = require('node:path');

const fixtures = path.resolve(__dirname, '../fixtures/migration');
const ROOT = '<root>';

/** Values that tell the computer or the run apart, by their field; the process ID is one no process can have. */
const NEUTRAL = {
  ...Object.fromEntries(['pid', 'activePid', 'serverPid', 'continuedByPid'].map(field => [field, 2147483647])),
  ...Object.fromEntries(
    ['pidIdentity', 'activePidIdentity', 'serverIdentity', 'continuedByIdentity'].map(field => [field, 'recorded-process']),
  ),
  bootId: '00000000-0000-4000-8000-000000000000',
  monotonicMs: 1_000_000,
  recordDigest: '0'.repeat(64),
};

/** The value with `change` applied to each value in it that is no list or object. */
function mapValues(value, change, field) {
  if (Array.isArray(value)) return value.map(item => mapValues(item, change));
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, mapValues(item, change, key)]));
  }
  return change(value, field);
}

const escaped = text => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Parses text that a server stored; what would not come out the same again is refused. */
function parseStored(text, name) {
  const value = JSON.parse(text);
  if (JSON.stringify(value) !== text) throw new Error(`${name} is not stored as JSON.stringify writes it.`);
  return value;
}

/**
 * The files of the folders as a data set, without what belongs to this computer.
 * @param root - The temporary folder that holds the data and the workspace.
 */
function packDataSet(dataDirectory, folders, root) {
  const roots = [...new Set([root, fs.realpathSync.native(root)])].map(escaped).join('|');
  // A canonical workspace path is in lower case on Windows.
  const paths = new RegExp(`(?:${roots})((?:[\\\\/][\\w.-]+)*)`, process.platform === 'win32' ? 'gi' : 'g');
  const neutral = value =>
    mapValues(value, (item, field) => {
      if (item !== null && Object.hasOwn(NEUTRAL, field ?? '')) return NEUTRAL[field];
      return typeof item === 'string' ? item.replace(paths, (_match, rest) => `${ROOT}${rest.replaceAll('\\', '/')}`) : item;
    });
  const files = {};
  for (const folder of folders) {
    const directory = path.join(dataDirectory, folder);
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      if (!entry.isFile()) continue;
      const file = path.join(directory, entry.name);
      const name = `${folder}/${entry.name}`;
      const text = fs.readFileSync(file, 'utf8');
      const writtenAt = fs.statSync(file).mtimeMs;
      files[name] = entry.name.endsWith('.jsonl')
        ? {
            writtenAt,
            lines: text
              .trimEnd()
              .split('\n')
              .map(line => neutral(parseStored(line, name))),
          }
        : { writtenAt, content: neutral(parseStored(text, name)) };
    }
  }
  return files;
}

/**
 * Writes the recorded state of a version into a folder, with the times of its files.
 * @param root - An existing folder, which takes the place of the recorded one in the paths.
 * @returns The names of the files, relative to `dataDirectory`.
 */
function unpackDataSet(version, dataDirectory, root) {
  const files = JSON.parse(fs.readFileSync(path.join(fixtures, `${version}.json`), 'utf8'));
  const placed = value =>
    mapValues(value, item =>
      typeof item === 'string' ? item.replace(/<root>((?:\/[\w.-]+)*)/g, (_match, rest) => path.join(root, ...rest.split('/'))) : item,
    );
  for (const [name, { writtenAt, content, lines }] of Object.entries(files)) {
    const file = path.join(dataDirectory, ...name.split('/'));
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, lines ? lines.map(line => `${JSON.stringify(placed(line))}\n`).join('') : JSON.stringify(placed(content)));
    fs.utimesSync(file, writtenAt / 1000, writtenAt / 1000);
  }
  return Object.keys(files);
}

module.exports = { packDataSet, unpackDataSet };
