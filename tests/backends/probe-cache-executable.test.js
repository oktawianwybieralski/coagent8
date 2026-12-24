const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent8 probe executable '));
const launchLog = path.join(tempDir, 'launches.log');
// An environment override outranks the configured executable, so these tests remove it; HOME
// holds the vendor extension's copies of the last test.
const saved = {};
for (const name of [
  'CODEX_PATH',
  'CLAUDE_PATH',
  'AGY_PATH',
  'coagent8_CONFIG',
  'coagent8_DIR',
  'coagent8_EXTENSION_PATHS',
  'HOME',
  'USERPROFILE',
]) {
  saved[name] = process.env[name];
  delete process.env[name];
}
process.env.coagent8_DIR = tempDir;
process.env.coagent8_CONFIG = path.join(tempDir, 'config.json');
process.env.HOME = tempDir;
process.env.USERPROFILE = tempDir;

const { probeBackend, readTurnSuccess, recordTurnSuccess } = require('../../src/backends/probe-cache.ts');
const { saveConfig } = require('../../src/config.ts');

test.after(() => {
  for (const [name, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  fs.rmSync(tempDir, { recursive: true, force: true });
});

/** A CLI that answers what a probe asks and logs each launch under its own file. */
function fakeCli(file, version, { loggedIn = true, delayMs = 0 } = {}) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(
    file,
    `#!/usr/bin/env node
require('node:fs').appendFileSync(${JSON.stringify(launchLog)}, ${JSON.stringify(file)} + '\\n');
if (process.argv.includes('--version')) setTimeout(() => console.log(${JSON.stringify(version)}), ${delayMs});
else console.log(JSON.stringify({ loggedIn: ${loggedIn} }));
`,
  );
  fs.chmodSync(file, 0o755);
  return file;
}

const launches = file =>
  fs.existsSync(launchLog)
    ? fs
        .readFileSync(launchLog, 'utf8')
        .split('\n')
        .filter(line => line === file).length
    : 0;

const VERSIONS = {
  codex: ['codex-cli 0.162.0', 'codex-cli 0.163.0'],
  claude: ['2.1.289 (Claude Code)', '2.1.300 (Claude Code)'],
  agy: ['1.2.16', '1.6.3'],
};

for (const [id, [oldVersion, newVersion]] of Object.entries(VERSIONS)) {
  test(`#406: ${id}: a changed executable is probed on the next call, an unchanged one is not probed again`, async () => {
    const before = fakeCli(path.join(tempDir, id, 'old.cjs'), oldVersion, { loggedIn: false });
    const after = fakeCli(path.join(tempDir, id, 'new.cjs'), newVersion);
    await saveConfig({ backends: { [id]: { executable: before } } });
    const first = await probeBackend(id);
    assert.equal(first.version, oldVersion);
    await recordTurnSuccess(id, 'fixture-model', first);
    const launched = launches(before);
    assert.equal(await probeBackend(id), first);
    assert.equal(launches(before), launched, 'an unchanged configuration starts no program');

    await saveConfig({ backends: { [id]: { executable: after } } });
    const second = await probeBackend(id);
    assert.equal(second.version, newVersion);
    assert.equal(second.command, after);
    if (id === 'claude') assert.deepEqual([first.authStatus, second.authStatus], ['unauthenticated', 'authenticated']);
    assert.equal(readTurnSuccess(id, second), undefined, 'the old installation is no evidence for the new one');

    await saveConfig({ backends: { [id]: { executable: before } } });
    assert.equal(readTurnSuccess(id, await probeBackend(id))?.model, 'fixture-model', 'the stored entry stays valid');
  });
}

test('#406: a call made after the executable changed does not join the probe of the old one', async () => {
  const slow = fakeCli(path.join(tempDir, 'inflight', 'old.cjs'), '1.2.16', { delayMs: 500 });
  const next = fakeCli(path.join(tempDir, 'inflight', 'new.cjs'), '1.6.3');
  await saveConfig({ backends: { agy: { executable: slow } } });
  const running = probeBackend('agy', { fresh: true });
  await saveConfig({ backends: { agy: { executable: next } } });
  const joined = probeBackend('agy');
  assert.equal((await joined).version, '1.6.3');
  assert.equal((await running).version, '1.2.16');
  const launched = launches(next);
  assert.equal((await probeBackend('agy')).version, '1.6.3');
  assert.equal(launches(next), launched, 'the slower old probe does not replace the new one');
});

test('#406: a switch to the VS Code extension without a copy does not reuse the cached probe', async () => {
  const cli = fakeCli(path.join(tempDir, 'missing', 'cli.cjs'), VERSIONS.codex[0]);
  await saveConfig({ backends: { codex: { executable: cli } } });
  assert.equal((await probeBackend('codex')).installed, true);

  await saveConfig({ backends: { codex: { executable: 'vscode-extension' } } });
  assert.equal((await probeBackend('codex')).installed, false);
});

test('#406: a probe cached under an unusable configuration is not reused once the configured copy is missing', async () => {
  const bin = path.join(tempDir, 'unusable', 'bin');
  const cli = path.join(bin, 'claude.cjs');
  fakeCli(cli, VERSIONS.claude[0]);
  // The defaults of an unusable file name the CLI on PATH: a script behind an npm shim on Windows.
  if (process.platform === 'win32') fs.writeFileSync(path.join(bin, 'claude.cmd'), '@node "%~dp0\\claude.cjs" %*\r\n');
  else fs.symlinkSync(cli, path.join(bin, 'claude'));
  const originalPath = process.env.PATH;
  process.env.PATH = `${bin}${path.delimiter}${originalPath}`;
  try {
    fs.writeFileSync(process.env.coagent8_CONFIG, '{ malformed');
    const first = await probeBackend('claude');
    assert.equal(first.version, VERSIONS.claude[0]);
    const launched = launches(cli);
    assert.ok(launched > 0, 'the CLI on PATH ran');
    assert.equal(await probeBackend('claude'), first);
    assert.equal(launches(cli), launched, 'an unchanged unusable file starts no program');

    fs.writeFileSync(process.env.coagent8_CONFIG, JSON.stringify({ backends: { claude: { executable: 'vscode-extension' } } }));
    assert.equal((await probeBackend('claude')).installed, false);
  } finally {
    process.env.PATH = originalPath;
    fs.rmSync(process.env.coagent8_CONFIG, { force: true });
  }
});

// A script cannot stand in for the `.exe` the extension ships on Windows.
test(
  '#406: a newer copy from the VS Code extension beside the probed one is probed on the next call',
  { skip: process.platform === 'win32' },
  async () => {
    const family = process.platform === 'darwin' ? 'macos' : 'linux';
    const arch = process.arch === 'arm64' ? 'aarch64' : 'x86_64';
    const copies = {
      codex: version => path.join(`openai.chatgpt-${version}`, 'bin', `${family}-${arch}`, 'codex'),
      claude: version => path.join(`anthropic.claude-code-${version}`, 'resources', 'native-binary', 'claude'),
    };
    for (const [id, copy] of Object.entries(copies)) {
      const extensions = path.join(tempDir, '.vscode', 'extensions');
      const [oldVersion, newVersion] = VERSIONS[id];
      fakeCli(path.join(extensions, copy('1.0.0')), oldVersion);
      await saveConfig({ backends: { [id]: { executable: 'vscode-extension' } } });
      assert.equal((await probeBackend(id)).version, oldVersion, id);
      fakeCli(path.join(extensions, copy('2.0.0')), newVersion);
      assert.equal((await probeBackend(id)).version, newVersion, id);
    }
  },
);
