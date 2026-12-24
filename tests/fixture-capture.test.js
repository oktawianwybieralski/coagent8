const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { replaceFileSync } = require('./fixtures/replace-file.cjs');

const fixtures = path.resolve(__dirname, 'fixtures');
const holdWrite = path.resolve(__dirname, 'helpers', 'hold-write.cjs');
const PREVIOUS = JSON.stringify({ complete: true });
const line = record => JSON.stringify(record) + '\n';
const prompt = line({ type: 'user', message: { role: 'user', content: 'hello' } });

function temporaryDirectory(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'fixture capture '));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true, maxRetries: 5 }));
  return directory;
}

/** Ends the process while it writes `file` or its temporary file. */
async function endDuringWrite(file, { fixture, args = [], env, input = '' }) {
  const child = spawn(process.execPath, ['--require', holdWrite, path.join(fixtures, fixture), ...args], {
    env: { ...process.env, ...env, HOLD_WRITE_OF: file },
    stdio: ['pipe', 'ignore', 'pipe'],
    windowsHide: true,
  });
  const closed = new Promise(resolve => child.once('close', resolve));
  try {
    await new Promise((resolve, reject) => {
      let stderr = '';
      child.stderr.on('data', chunk => {
        stderr += chunk;
        if (stderr.includes('HELD\n')) resolve();
      });
      child.once('error', reject);
      closed.then(code => reject(new Error(`ended with ${code} before the write: ${stderr}`)));
      child.stdin.write(input);
      if (!input) child.stdin.end();
    });
  } finally {
    child.kill('SIGKILL');
    await closed;
  }
}

const writes = [
  {
    name: 'Claude capture of a turn',
    variable: 'CLAUDE_FIXTURE_CAPTURE',
    fixture: 'claude-cli/claude.cjs',
    input: prompt,
  },
  {
    name: 'Claude capture of /usage',
    variable: 'CLAUDE_FIXTURE_CAPTURE',
    fixture: 'claude-cli/claude.cjs',
    args: ['-p', '/usage'],
  },
  {
    name: 'Claude ready file',
    variable: 'CLAUDE_FIXTURE_READY',
    fixture: 'claude-cli/claude.cjs',
    env: { CLAUDE_FIXTURE_SCENARIO: 'interruptible', CLAUDE_FIXTURE_CAPTURE: '' },
    input: prompt,
  },
  {
    name: 'Codex capture',
    variable: 'CODEX_FIXTURE_CAPTURE',
    fixture: 'codex-cli/codex.cjs',
    args: ['app-server'],
    input: line({ id: 1, method: 'initialize', params: {} }),
  },
  { name: 'agy capture of a turn', variable: 'coagent8_FIXTURE_CAPTURE', fixture: 'agy-cli/agy.cjs', args: ['-p', 'hello'] },
  { name: 'agy capture of /usage', variable: 'coagent8_FIXTURE_CAPTURE', fixture: 'agy-cli/agy.cjs', args: ['-p', '/usage'] },
];

for (const { name, variable, env, ...run } of writes) {
  test(`a fixture CLI ended during a write keeps the last complete file: ${name} (#434)`, async t => {
    const file = path.join(temporaryDirectory(t), 'capture.json');
    fs.writeFileSync(file, PREVIOUS);
    await endDuringWrite(file, { ...run, env: { ...env, [variable]: file } });
    assert.equal(fs.readFileSync(file, 'utf8'), PREVIOUS);
  });
}

function failRenames(t, code, failures) {
  const rename = fs.renameSync;
  let calls = 0;
  t.mock.method(fs, 'renameSync', (from, to) => {
    if (++calls <= failures) throw Object.assign(new Error(code), { code });
    rename(from, to);
  });
  return () => calls;
}

for (const code of ['EPERM', 'EACCES', 'EBUSY']) {
  test(`a replaced file is retried while it is in use: ${code}`, t => {
    const file = path.join(temporaryDirectory(t), 'capture.json');
    const calls = failRenames(t, code, 2);
    replaceFileSync(file, PREVIOUS);
    assert.equal(fs.readFileSync(file, 'utf8'), PREVIOUS);
    assert.equal(calls(), 3);
  });
}

test('a replacement that fails for another reason, or stays in use, is thrown', t => {
  const file = path.join(temporaryDirectory(t), 'capture.json');
  const other = failRenames(t, 'ENOSPC', 1);
  assert.throws(() => replaceFileSync(file, PREVIOUS), { code: 'ENOSPC' });
  assert.equal(other(), 1);
  t.mock.restoreAll();
  const held = failRenames(t, 'EPERM', Infinity);
  assert.throws(() => replaceFileSync(file, PREVIOUS), { code: 'EPERM' });
  assert.equal(held(), 101);
});
