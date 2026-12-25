'use strict';

/** The file store behind records.cjs. */
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');

const { getSessionsDir } = require('../../src/sessions/activity.ts');
const { inProcessLocks, withFileLock } = require('../../src/storage/lock.ts');

const directories = {
  sessions: () => getSessionsDir(),
  tasks: () => path.join(process.env.coagent8_DIR, 'delegations'),
  roots: () => path.join(process.env.coagent8_DIR, 'delegations', 'roots'),
};
const kindOf = handle => (handle.startsWith('syn_sess_') ? 'sessions' : handle.startsWith('root_') ? 'roots' : 'tasks');

/** The file of a record, which also names its lock; the one of a claim is `<task>.json.starting`. */
function recordFile(handle) {
  const [name, claim] = handle.split('.');
  return path.join(directories[kindOf(name)](), `${name}.json${claim ? `.${claim}` : ''}`);
}

function namesIn(directory) {
  return fs.existsSync(directory) ? fs.readdirSync(directory) : [];
}

/** Holds the lock of a file; see `holdRecord` in records.cjs for what it returns. */
async function holdFile(file) {
  let end;
  const ended = new Promise(resolve => (end = resolve));
  let holding;
  await new Promise((resolve, reject) => {
    holding = withFileLock(file, () => {
      resolve();
      return ended;
    });
    holding.catch(reject);
  });
  // Whoever waits for the lock in this process replaces the end of its queue.
  const key = path.resolve(file);
  const queueEnd = inProcessLocks.get(key);
  const release = () => {
    end();
    return holding;
  };
  return Object.assign(release, { isAwaited: () => inProcessLocks.get(key) !== queueEnd });
}

/** The files of a history that exist: the log and the snapshot. */
const historyFiles = handle =>
  ['.jsonl', '.json'].map(extension => path.join(process.env.coagent8_DIR, 'history', `${handle}${extension}`)).filter(fs.existsSync);

module.exports = {
  recordFile,
  holdFile,
  storeRecord(handle, record) {
    const file = recordFile(handle);
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    fs.writeFileSync(file, typeof record === 'string' ? record : JSON.stringify(record));
  },
  damageResult(handle) {
    const file = recordFile(handle);
    const text = fs.readFileSync(file, 'utf8');
    // The result is part of the file, so a cut inside it leaves nothing that can be interpreted.
    fs.writeFileSync(file, text.slice(0, text.indexOf('"result":') + '"result":{"te'.length));
  },
  storedRecord(handle) {
    const file = recordFile(handle);
    return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : null;
  },
  removeRecord: handle => fs.rmSync(recordFile(handle)),
  ageRecord: (handle, date) => fs.utimesSync(recordFile(handle), date, date),
  storedNames: kind => namesIn(directories[kind]()),
  storedHandles: kind =>
    namesIn(directories[kind]())
      .filter(name => name.endsWith('.json'))
      .map(name => name.slice(0, -'.json'.length)),
  holdRecord: handle => holdFile(recordFile(handle)),
  interceptWrites(intercept) {
    const { rename } = fsp;
    const kept = Object.values(directories).map(directory => directory());
    fsp.rename = async (from, to) => {
      const name = path.basename(String(to));
      if (kept.includes(path.dirname(String(to))) && /\.json(\.starting)?$/.test(name)) intercept(name.replace('.json', ''));
      return rename(from, to);
    };
    return () => {
      fsp.rename = rename;
    };
  },
  interceptLists(kind, intercept) {
    const { readdirSync } = fs;
    const listed = path.resolve(directories[kind]());
    fs.readdirSync = (directory, ...rest) => {
      if (path.resolve(String(directory)) === listed) intercept();
      return readdirSync(directory, ...rest);
    };
    return () => {
      fs.readdirSync = readdirSync;
    };
  },
  breakStore() {
    const store = directories.tasks();
    fs.renameSync(store, `${store}.kept`);
    fs.writeFileSync(store, 'not a directory');
    return {
      refusal: /ENOTDIR|EEXIST/,
      repair() {
        fs.rmSync(store, { force: true });
        fs.renameSync(`${store}.kept`, store);
      },
    };
  },
  isAnyRecordHeld: () => Object.values(directories).some(directory => namesIn(directory()).some(name => name.endsWith('.lease'))),
  storedHistoryText: handle =>
    historyFiles(handle)
      .map(file => fs.readFileSync(file, 'utf8'))
      .join('\n'),
  storeHistory(handle, bytes, date) {
    const directory = path.join(process.env.coagent8_DIR, 'history');
    const file = path.join(directory, `${handle}.jsonl`);
    fs.mkdirSync(directory, { recursive: true });
    fs.writeFileSync(file, '');
    fs.truncateSync(file, bytes);
    fs.utimesSync(file, date, date);
    // The cached total does not know the file.
    fs.rmSync(path.join(directory, '.capacity.meta'), { force: true });
  },
  hasHistory: handle => historyFiles(handle).length > 0,
  removeHistory(handle) {
    for (const file of historyFiles(handle)) fs.rmSync(file);
    fs.rmSync(path.join(process.env.coagent8_DIR, 'history', '.capacity.meta'), { force: true });
  },
  ageHistory(handle, date) {
    for (const file of historyFiles(handle)) fs.utimesSync(file, date, date);
  },
  damageFirstEvent(handle) {
    const file = path.join(process.env.coagent8_DIR, 'history', `${handle}.json`);
    const history = JSON.parse(fs.readFileSync(file, 'utf8'));
    history.events[0].messageId = 'x'.repeat(300 * 1024);
    history.events[0].type = 'assistant_message';
    fs.writeFileSync(file, JSON.stringify(history));
  },
};
