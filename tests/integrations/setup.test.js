const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createHash } = require('node:crypto');
const {
  setupClients,
  readRegistrations,
  resolveSetupClient,
  clientSource,
  listInstallations,
  configuredExecutable,
  checkExecutable,
} = require('../../src/integrations/setup.ts');
const { extractRuntimePath, setupShapedEntry, entryOwnership, readSelection } = require('../../src/integrations/setup-storage.ts');
const { parse } = require('jsonc-parser');
const { parse: toml } = require('smol-toml');
const { hasManualVscodeRegistration } = require('../../src/integrations/vscode-profile.ts');
const { oldNodeOptions, registerOnOldNode, REFUSAL } = require('../helpers/old-node.cjs');
const source = path.resolve(__dirname, '../../dist/index.cjs');
function profile(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent8-setup-'));
  const cwd = path.join(home, 'workspace');
  fs.mkdirSync(cwd);
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const cli = path.resolve(__dirname, '../fixtures/setup-cli/client.cjs');
  const env = {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    CODEX_HOME: path.join(home, '.codex'),
    CODEX_PATH: cli,
    CLAUDE_PATH: cli,
    AGY_PATH: cli,
    coagent8_DIR: path.join(home, '.coagent8'),
    SETUP_FIXTURE_HOME: home,
    GEMINI_CLI_HOME: undefined,
    CLAUDE_CONFIG_DIR: undefined,
    CODEX_CONFIG_PATH: undefined,
  };
  return { home, cwd, env, runtimeSource: source, clients: ['codex', 'claude', 'agy'] };
}
function write(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, data);
}
test('shared setup installs selected clients, preserves comments/secrets, and repair is idempotent', async t => {
  const options = profile(t);
  const codex = path.join(options.home, '.codex/config.toml');
  const agy = path.join(options.home, '.gemini/config/mcp_config.json');
  const claude = path.join(options.home, '.claude.json');
  write(codex, '# retained comment\nmodel = "synthetic"\n[mcp_servers.other]\ncommand = "synthetic-other"\nargs = []\n');
  const jsonc =
    '{\n // retained comment\n "inputs": [{"id":"keep"}],\n "token":"synthetic-secret",\n "mcpServers": {"other":{"command":"keep","args":[]}},\n}\n';
  write(agy, jsonc);
  write(claude, jsonc);
  const first = await setupClients(options);
  assert.ok(
    first.every(result => result.action === 'installed'),
    JSON.stringify(first),
  );
  assert.ok(first.every(result => result.runtimeCallable));
  assert.equal(first[0].hostCallable, true);
  assert.ok(first.slice(1).every(result => !result.hostCallable));
  assert.ok(!JSON.stringify(first).includes('synthetic-secret'));
  for (const file of [agy, claude]) {
    const text = fs.readFileSync(file, 'utf8');
    assert.ok(text.includes('// retained comment'));
    assert.equal(parse(text).token, 'synthetic-secret');
    assert.deepEqual(parse(text).inputs, [{ id: 'keep' }]);
    assert.equal(parse(text).mcpServers.other.command, 'keep');
  }
  assert.equal(toml(fs.readFileSync(codex, 'utf8')).mcp_servers.other.command, 'synthetic-other');
  assert.equal(toml(fs.readFileSync(codex, 'utf8')).mcp_servers.coagent8.tool_timeout_sec, 1800, 'reviews outlast the 60 s Codex default');
  assert.ok(fs.readFileSync(codex, 'utf8').includes('# retained comment'));
  const snapshot = [codex, agy, claude].map(file => fs.readFileSync(file, 'utf8'));
  const second = await setupClients({ ...options, clients: undefined });
  assert.ok(
    second.every(result => result.action === 'preserved'),
    JSON.stringify(second),
  );
  assert.deepEqual(
    [codex, agy, claude].map(file => fs.readFileSync(file, 'utf8')),
    snapshot,
  );
  assert.ok(fs.existsSync(path.join(options.home, '.coagent8/setup.json')));
});
test('manual registrations are verified and retained while new candidates use immutable owned paths', async t => {
  const options = profile(t);
  const file = path.join(options.home, '.claude.json');
  const manual = JSON.stringify({
    mcpServers: { coagent8: { command: process.execPath, args: [source], env: { coagent8_DIR: path.join(options.home, '.coagent8') } } },
  });
  write(file, manual);
  const result = await setupClients({ ...options, clients: ['claude'] });
  assert.equal(result[0].action, 'preserved');
  assert.equal(result[0].runtimeCallable, true);
  assert.equal(fs.readFileSync(file, 'utf8'), manual);
  const state = JSON.parse(fs.readFileSync(path.join(options.home, '.coagent8/setup.json'), 'utf8'));
  assert.deepEqual(state.owned, {});
});

test('new native-host registrations retain the explicitly selected configuration file', async t => {
  const options = profile(t);
  const config = path.join(options.home, 'custom configuration.json');
  write(config, JSON.stringify(require('../../src/config.ts').validateConfig({ defaultBackend: 'agy' })));
  options.env.coagent8_CONFIG = config;
  const results = await setupClients(options);
  assert.ok(
    results.every(result => result.action === 'installed'),
    JSON.stringify(results),
  );
  const codex = toml(fs.readFileSync(path.join(options.home, '.codex/config.toml'), 'utf8')).mcp_servers.coagent8;
  const claude = parse(fs.readFileSync(path.join(options.home, '.claude.json'), 'utf8')).mcpServers.coagent8;
  const agy = parse(fs.readFileSync(path.join(options.home, '.gemini/config/mcp_config.json'), 'utf8')).mcpServers.coagent8;
  for (const entry of [codex, claude, agy]) assert.equal(entry.env.coagent8_CONFIG, config);
  assert.equal(JSON.parse(fs.readFileSync(config, 'utf8')).defaultBackend, 'agy');
  assert.deepEqual(
    readRegistrations(options).map(item => item.current),
    [true, true, true],
    'a TOML env table equals the candidate',
  );
  const codexBefore = fs.readFileSync(path.join(options.home, '.codex/config.toml'), 'utf8');
  assert.ok(
    (await setupClients(options)).every(result => result.action === 'preserved'),
    'repair keeps an identical entry with an environment',
  );
  assert.equal(fs.readFileSync(path.join(options.home, '.codex/config.toml'), 'utf8'), codexBefore);
  const nextConfig = path.join(options.home, 'replacement configuration.json');
  write(nextConfig, JSON.stringify(require('../../src/config.ts').validateConfig({ defaultBackend: 'codex' })));
  options.env.coagent8_CONFIG = nextConfig;
  const repaired = await setupClients(options);
  assert.ok(
    repaired.every(result => result.action === 'updated'),
    JSON.stringify(repaired),
  );
  assert.equal(
    toml(fs.readFileSync(path.join(options.home, '.codex/config.toml'), 'utf8')).mcp_servers.coagent8.env.coagent8_CONFIG,
    nextConfig,
  );
  for (const file of ['.claude.json', '.gemini/config/mcp_config.json']) {
    assert.equal(
      parse(fs.readFileSync(path.join(options.home, file), 'utf8')).mcpServers.coagent8.env.coagent8_CONFIG,
      nextConfig,
      `${file}: owned entries without a host check update on the runtime check`,
    );
  }
});

test('a newer runtime updates the stable pointer without changing CLI registrations, and legacy entries migrate once with a backup', async t => {
  const options = { ...profile(t), clients: ['claude', 'agy'] };
  const root = path.join(options.home, '.coagent8');
  const { readRuntimePointer } = require('../../src/integrations/runtime-manager.ts');
  const { parseSemver } = require('../../src/integrations/runtime-version.ts');
  const parsedPackageVersion = parseSemver(require('../../package.json').version);
  assert.ok(parsedPackageVersion);
  const initialVersion = `${parsedPackageVersion.major}.${parsedPackageVersion.minor}.${parsedPackageVersion.patch}`;
  const nextVersion = `${parsedPackageVersion.major}.${parsedPackageVersion.minor + 1}.0`;

  // Install initial version -> registrations point to stable launcher current/index.cjs
  assert.ok((await setupClients({ ...options, version: initialVersion })).every(result => result.action === 'installed'));
  const files = ['.claude.json', '.gemini/config/mcp_config.json'].map(file => path.join(options.home, file));
  const snapshotsBefore = files.map(file => fs.readFileSync(file, 'utf8'));
  const pointerV1 = readRuntimePointer(root, 'current');
  assert.equal(pointerV1.version, initialVersion);

  // Equal version with different hash keeps incumbent and reports it
  const sameVerSource = path.join(options.home, 'same-ver.cjs');
  fs.writeFileSync(sameVerSource, fs.readFileSync(source, 'utf8') + '\n// same version different hash\n');
  const sameVerRes = await setupClients({ ...options, runtimeSource: sameVerSource, version: initialVersion });
  assert.ok(sameVerRes.every(result => result.action === 'preserved' && /Kept incumbent/.test(result.message)));
  assert.equal(readRuntimePointer(root, 'current').digest, pointerV1.digest);

  // Newer SemVer updates the stable pointer without modifying CLI chat config files
  const newerSource = path.join(options.home, 'newer.cjs');
  fs.writeFileSync(newerSource, fs.readFileSync(source, 'utf8') + '\n// synthetic newer update\n');
  const updated = await setupClients({ ...options, runtimeSource: newerSource, version: nextVersion });
  assert.ok(
    updated.every(result => result.action === 'preserved' && result.runtimeCallable && !result.hostCallable),
    JSON.stringify(updated),
  );
  assert.deepEqual(
    files.map(file => fs.readFileSync(file, 'utf8')),
    snapshotsBefore,
    'CLI chat registrations stay unchanged across updates once on the stable path',
  );
  const pointerV2 = readRuntimePointer(root, 'current');
  assert.equal(pointerV2.version, nextVersion);
  assert.notEqual(pointerV2.digest, pointerV1.digest);
  assert.equal(fs.existsSync(path.join(root, 'runtime', pointerV1.digest)), false, 'unused unleased old copy cleaned up');

  // Legacy owned entry pointing at <sha256>/index.cjs migrates once to current/index.cjs and keeps a backup
  const { hash } = require('../../src/integrations/setup-storage.ts');
  const legacyDigest = pointerV1.digest;
  const legacyRuntime = path.join(root, 'runtime', legacyDigest, 'index.cjs');
  fs.mkdirSync(path.dirname(legacyRuntime), { recursive: true });
  fs.writeFileSync(legacyRuntime, fs.readFileSync(source));
  const legacyEntry = { command: process.execPath, args: [legacyRuntime, 'mcp'] };
  write(files[0], JSON.stringify({ mcpServers: { coagent8: legacyEntry } }));
  const stateFile = path.join(root, 'setup.json');
  const state = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  state.owned.claude = hash(JSON.stringify(legacyEntry));
  write(stateFile, JSON.stringify(state));

  assert.equal(readRegistrations({ ...options, runtimeSource: newerSource, version: nextVersion })[1].legacy, true);
  const migrated = await setupClients({ ...options, clients: ['claude'], runtimeSource: newerSource, version: nextVersion });
  assert.equal(migrated[0].action, 'updated');
  assert.equal(
    extractRuntimePath(parse(fs.readFileSync(files[0], 'utf8')).mcpServers.coagent8, root),
    path.join(root, 'runtime', 'current', 'index.cjs'),
  );
  const backups = fs.readdirSync(path.join(options.home, '.coagent8/setup-backups'));
  assert.ok(
    backups
      .flatMap(name => fs.readdirSync(path.join(options.home, '.coagent8/setup-backups', name)))
      .filter(name => name === 'claude.config').length >= 1,
    'migration keeps a backup of the original bytes',
  );
});
test('malformed, duplicate-key, workspace shadow, and independently edited settings are never overwritten', async t => {
  const options = profile(t);
  const file = path.join(options.home, '.claude.json');
  for (const input of ['{"token":"synthetic-secret", bad}', '{"mcpServers":{},"mcpServers":{}}']) {
    write(file, input);
    const result = await setupClients({ ...options, clients: ['claude'] });
    assert.equal(result[0].action, 'blocked');
    assert.ok(!JSON.stringify(result).includes('synthetic-secret'));
    assert.equal(fs.readFileSync(file, 'utf8'), input);
  }
  write(file, '{}');
  write(path.join(options.cwd, '.mcp.json'), '{"mcpServers":{"coagent8":{"command":"keep","args":[]}}}');
  assert.equal((await setupClients({ ...options, clients: ['claude'] }))[0].action, 'blocked');
  assert.equal(fs.readFileSync(file, 'utf8'), '{}');
});
test('native failed replacement rolls back exact original config and preserves concurrent unrelated edits', async t => {
  const options = { ...profile(t), clients: ['codex'] };
  const initial = await setupClients(options);
  assert.equal(initial[0].action, 'installed', JSON.stringify(initial));
  const file = path.join(options.home, '.codex/config.toml');
  const before = fs.readFileSync(file, 'utf8');
  const config2 = path.join(options.home, 'custom-config.json');
  write(config2, JSON.stringify(require('../../src/config.ts').validateConfig({ defaultBackend: 'codex' })));
  const updateOptions = { ...options, env: { ...options.env, coagent8_CONFIG: config2, SETUP_FIXTURE_FAIL_CANDIDATE: '1' } };
  const result = await setupClients({ ...updateOptions });
  assert.equal(result[0].action, 'blocked', JSON.stringify(result));
  assert.equal(fs.readFileSync(file, 'utf8'), before);
  const oldRuntime = toml(before).mcp_servers.coagent8.args[0];
  assert.ok(fs.existsSync(oldRuntime));
  updateOptions.env.SETUP_FIXTURE_CONCURRENT_EDIT = '1';
  const concurrent = await setupClients({ ...updateOptions });
  assert.equal(concurrent[0].action, 'blocked', JSON.stringify(concurrent));
  const recovered = toml(fs.readFileSync(file, 'utf8'));
  assert.deepEqual(recovered.mcp_servers.coagent8, toml(before).mcp_servers.coagent8);
  assert.ok(recovered.unrelated, JSON.stringify(concurrent));
  assert.equal(recovered.unrelated.secret, 'synthetic-concurrent-secret');
  assert.equal(concurrent[0].registered, true);
  assert.equal(concurrent[0].hostCallable, true);
});
test('setup status is read-only and custom remote/profile roots fail before mutation', async t => {
  const options = profile(t);
  const result = await setupClients({ ...options, statusOnly: true });
  // An installed CLI without a CoAgent8 entry is `not-registered`, never reported as a missing CLI.
  assert.ok(result.every(item => !item.registered && item.action === (item.installed ? 'not-registered' : 'missing')));
  assert.ok(
    result.some(item => item.installed),
    'the fixture profile has installed CLIs',
  );
  assert.equal(fs.existsSync(path.join(options.home, '.coagent8')), false);
  await assert.rejects(setupClients({ ...options, env: { ...options.env, CODEX_HOME: path.join(options.home, 'other') } }), /profile/);
  assert.equal(fs.existsSync(path.join(options.home, '.coagent8')), false);
});
test('extension registrations carry its data directory and leave tagged backups without Codex staging copies', async t => {
  const options = profile(t);
  const storage = path.join(options.home, 'globalStorage', 'okidev.coagent8-mcp');
  const results = await setupClients({ ...options, origin: 'vscode-extension', dataDirectory: storage });
  assert.ok(
    results.every(result => result.action === 'installed'),
    JSON.stringify(results),
  );
  const codex = toml(fs.readFileSync(path.join(options.home, '.codex/config.toml'), 'utf8')).mcp_servers.coagent8;
  const claude = parse(fs.readFileSync(path.join(options.home, '.claude.json'), 'utf8')).mcpServers.coagent8;
  for (const entry of [codex, claude])
    assert.equal(entry.env.coagent8_DIR, storage, 'CLI chats keep their data where VS Code deletes it on uninstall');
  assert.deepEqual(
    readRegistrations({ ...options, dataDirectory: storage }).map(item => item.current),
    [true, true, true],
  );
  assert.deepEqual(
    readRegistrations(options).map(item => item.current),
    [false, false, false],
    'another data directory is another registration',
  );
  const backups = fs.readdirSync(path.join(options.home, '.coagent8/setup-backups'));
  assert.equal(backups.length, 3);
  assert.ok(backups.every(name => name.startsWith('vscode-extension-')));
  const leftovers = backups.flatMap(name => fs.readdirSync(path.join(options.home, '.coagent8/setup-backups', name)));
  assert.deepEqual(leftovers.sort(), ['agy.config', 'claude.config', 'codex.config'], 'no codex-staging directory remains');
});
test('two profiles writing different coagent8_DIR values reproduce shared registration conflict (FEEDBACK-061b1)', async t => {
  const options = profile(t);
  const profile1Storage = path.join(options.home, 'profile1', 'globalStorage', 'okidev.coagent8-mcp');
  const profile2Storage = path.join(options.home, 'profile2', 'globalStorage', 'okidev.coagent8-mcp');

  // Profile 1 registers with profile1Storage
  const res1 = await setupClients({ ...options, origin: 'vscode-extension', dataDirectory: profile1Storage });
  assert.ok(res1.every(r => r.action === 'installed'));
  const codex = toml(fs.readFileSync(path.join(options.home, '.codex/config.toml'), 'utf8')).mcp_servers.coagent8;
  const claude = parse(fs.readFileSync(path.join(options.home, '.claude.json'), 'utf8')).mcpServers.coagent8;
  assert.equal(codex.env.coagent8_DIR, profile1Storage);
  assert.equal(claude.env.coagent8_DIR, profile1Storage);

  // Profile 2 checks registrations with its own profile2Storage and finds them NOT current
  const p2Status = readRegistrations({ ...options, dataDirectory: profile2Storage });
  assert.deepEqual(
    p2Status.map(s => s.current),
    [false, false, false],
    'profile 2 sees profile 1 registrations as not current',
  );

  // Profile 2 updates with profile2Storage, overwriting coagent8_DIR
  const res2 = await setupClients({ ...options, origin: 'vscode-extension', dataDirectory: profile2Storage });
  assert.ok(res2.every(r => r.action === 'updated'));
  const codex2 = toml(fs.readFileSync(path.join(options.home, '.codex/config.toml'), 'utf8')).mcp_servers.coagent8;
  assert.equal(codex2.env.coagent8_DIR, profile2Storage, 'profile 2 overwrote coagent8_DIR');

  // Now Profile 1 checks registrations and finds them NOT current
  const p1Status = readRegistrations({ ...options, dataDirectory: profile1Storage });
  assert.deepEqual(
    p1Status.map(s => s.current),
    [false, false, false],
    'profile 1 now sees registrations as not current',
  );

  // When profile2 is deleted, external CLI registrations point to a non-existent path
  fs.rmSync(profile2Storage, { recursive: true, force: true });
  assert.equal(fs.existsSync(profile2Storage), false);
  assert.equal(fs.existsSync(codex2.env.coagent8_DIR), false, 'registrations pointed to temporary/deleted profile storage');
});
test('shared registration policy omits coagent8_DIR for CLI chats and migrates legacy profile storage (FEEDBACK-061b2)', async t => {
  const options = profile(t);
  const profileStorage = path.join(options.home, 'profile1', 'globalStorage', 'okidev.coagent8-mcp');

  // Legacy registration with profile storage
  await setupClients({ ...options, origin: 'vscode-extension', dataDirectory: profileStorage });
  const legacyCodex = toml(fs.readFileSync(path.join(options.home, '.codex/config.toml'), 'utf8')).mcp_servers.coagent8;
  assert.equal(legacyCodex.env.coagent8_DIR, profileStorage);

  // Modern setup without dataDirectory (policy for shared registrations)
  // Both profiles run setup without dataDirectory
  const res = await setupClients({ ...options, origin: 'vscode-extension' });
  assert.ok(res.every(r => r.action === 'updated'));
  const codex = toml(fs.readFileSync(path.join(options.home, '.codex/config.toml'), 'utf8')).mcp_servers.coagent8;
  const claude = parse(fs.readFileSync(path.join(options.home, '.claude.json'), 'utf8')).mcpServers.coagent8;
  assert.equal(codex.env?.coagent8_DIR, undefined, 'coagent8_DIR omitted from shared Codex registration');
  assert.equal(claude.env?.coagent8_DIR, undefined, 'coagent8_DIR omitted from shared Claude registration');

  // Any VS Code profile inspecting shared registrations sees them as current
  assert.deepEqual(
    readRegistrations(options).map(s => s.current),
    [true, true, true],
  );
});
test('downgrade prevention preserves newer runtime registration and prevents overwrite (FEEDBACK-061b2)', async t => {
  const options = profile(t);
  const crypto = require('node:crypto');
  // Install with candidate version 0.7.0 (newer)
  const newerBundle = fs.readFileSync(source, 'utf8') + '\n// v0.7.0';
  const newerBundlePath = path.join(options.home, 'newer-bundle.cjs');
  fs.writeFileSync(newerBundlePath, newerBundle);
  await setupClients({ ...options, runtimeSource: newerBundlePath, version: '0.7.0' });

  // Now an older candidate (0.6.1) reads registrations
  const olderStatus = readRegistrations({ ...options, runtimeSource: source, version: '0.6.1' });
  assert.deepEqual(
    olderStatus.map(s => s.isNewer),
    [true, true, true],
  );
  assert.deepEqual(
    olderStatus.map(s => s.current),
    [false, false, false],
  );

  // Older setupClients attempts to run, but preserves newer registrations without downgrading
  const preserveRes = await setupClients({ ...options, runtimeSource: source, version: '0.6.1' });
  assert.ok(preserveRes.every(r => r.action === 'preserved'));
  assert.ok(preserveRes.every(r => r.message.includes('newer CoAgent8 version')));

  // Configuration still points to newer runtime
  const codex = toml(fs.readFileSync(path.join(options.home, '.codex/config.toml'), 'utf8')).mcp_servers.coagent8;
  assert.ok(codex.args[0].includes('runtime'));
  const olderHash = crypto.createHash('sha256').update(fs.readFileSync(source)).digest('hex');
  assert.notEqual(codex.args[0], path.join(options.home, '.coagent8', 'runtime', olderHash, 'index.cjs'));
});
test('the first registration records the CLI in config.json, keeps a later user change, and a configured path is used', async t => {
  const options = profile(t);
  const config = path.join(options.home, 'config.json');
  options.env.coagent8_CONFIG = config;
  const cli = path.resolve(__dirname, '../fixtures/setup-cli/client.cjs');
  assert.ok((await setupClients({ ...options, clients: ['claude'] })).every(result => result.action === 'installed'));
  assert.equal(
    JSON.parse(fs.readFileSync(config, 'utf8')).backends.claude.executable,
    cli,
    'a JavaScript launcher is recorded by its script',
  );
  const changed = { ...JSON.parse(fs.readFileSync(config, 'utf8')) };
  changed.backends.claude.executable = cli;
  changed.backends.codex = { executable: '~/custom/codex' };
  fs.writeFileSync(config, JSON.stringify(changed));
  await setupClients({ ...options, clients: ['codex'], env: { ...options.env, CODEX_PATH: cli } });
  assert.equal(JSON.parse(fs.readFileSync(config, 'utf8')).backends.codex.executable, '~/custom/codex', 'the user value is kept');
  // Without an environment override the runtime and setup use the configured path.
  const env = { ...options.env, CLAUDE_PATH: undefined };
  assert.equal(resolveSetupClient('claude', options.home, env).argsPrefix[0], cli);
  changed.backends.claude.executable = path.join(options.home, 'missing', 'claude.exe');
  fs.writeFileSync(config, JSON.stringify(changed));
  assert.throws(
    () => resolveSetupClient('claude', options.home, env),
    /backends\.claude\.executable \(configured path\) cannot be resolved/,
    'no fallback to another installation',
  );
  const [blocked] = await setupClients({ ...options, env, clients: ['claude'], statusOnly: true });
  assert.equal(blocked.action, 'blocked');
});
test('a missing selected extension copy is installable without falling back or changing configuration', async t => {
  const options = profile(t);
  const config = path.join(options.home, 'config.json');
  const content = JSON.stringify({
    backends: Object.fromEntries(['codex', 'claude', 'agy'].map(client => [client, { executable: 'vscode-extension' }])),
  });
  fs.writeFileSync(config, content);
  const env = {
    ...options.env,
    coagent8_CONFIG: config,
    coagent8_EXTENSION_PATHS: '{}',
    CODEX_PATH: undefined,
    CLAUDE_PATH: undefined,
    AGY_PATH: undefined,
  };
  for (const client of ['codex', 'claude', 'agy']) assert.equal(resolveSetupClient(client, options.home, env), null);
  const results = await setupClients({ ...options, env, statusOnly: true });
  assert.ok(
    results.every(result => result.action === 'missing' && !result.installed),
    JSON.stringify(results),
  );
  assert.equal(fs.readFileSync(config, 'utf8'), content, 'status preserves the selected source');
  assert.throws(
    () => resolveSetupClient('claude', options.home, { ...env, CLAUDE_PATH: path.join(options.home, 'absent') }),
    /cannot be resolved/,
    'environment overrides still fail closed',
  );
});

test('status with registrations reads host files only: no runtime start, no host discovery', async t => {
  const options = profile(t);
  assert.ok((await setupClients(options)).every(result => result.action === 'installed'));
  const log = path.join(options.home, 'probes.log');
  const result = await setupClients({
    ...options,
    clients: undefined,
    statusOnly: true,
    env: { ...options.env, SETUP_FIXTURE_PROBE_LOG: log },
  });
  assert.ok(
    result.every(item => item.registered && item.ready && item.action === 'preserved'),
    JSON.stringify(result),
  );
  assert.ok(
    result.every(
      item =>
        item.message ===
        'Registered. Status reads the host configuration only; CoAgent8: Manage Coding CLIs or npx -y coagent8 repair (coagent8 repair when installed globally) verifies the connection.',
    ),
  );
  assert.ok(
    result.every(item => !item.runtimeCallable && !item.hostCallable && !item.tools.length),
    'status claims no connection evidence',
  );
  const launches = fs
    .readFileSync(log, 'utf8')
    .trim()
    .split('\n')
    .map(line => JSON.parse(line));
  assert.ok(!launches.some(args => args.length === 1 && args[0] === 'app-server'), 'no Codex discovery thread');
  assert.equal(launches.length, 3 * 3 + 1, 'version, help and sign-in per CLI, plus the Codex app-server handshake');
});
test('registrations are read from host files with ownership and the current runtime', async t => {
  const options = profile(t);
  await setupClients({ ...options, clients: ['codex', 'claude'] });
  const manual = { mcpServers: { coagent8: { command: process.execPath, args: [source] } } };
  write(path.join(options.home, '.gemini/config/mcp_config.json'), JSON.stringify(manual));
  assert.deepEqual(
    readRegistrations(options).map(item => [item.client, item.state, item.current]),
    [
      ['codex', 'owned', true],
      ['claude', 'owned', true],
      ['agy', 'manual', false],
    ],
  );
  const updatedSource = path.join(options.home, 'updated.cjs');
  fs.writeFileSync(updatedSource, fs.readFileSync(source, 'utf8') + '\n// synthetic update\n');
  assert.deepEqual(
    readRegistrations({ ...options, runtimeSource: updatedSource, version: '0.8.0' }).map(item => item.current),
    [false, false, false],
    'another version is not current until updated',
  );
  write(path.join(options.home, '.claude.json'), '{ malformed');
  const blocked = readRegistrations(options);
  assert.equal(blocked[1].state, 'blocked');
  assert.equal(blocked[0].state, 'owned', 'one unreadable host does not hide the others');
});
test('Claude extension fallback resolves newest usable installed version on each call', t => {
  const { home } = profile(t);
  const executable = process.platform === 'win32' ? 'claude.exe' : 'claude';
  const file = version => path.join(home, '.vscode/extensions', `anthropic.claude-code-${version}`, 'resources/native-binary', executable);
  for (const version of ['2.1.9', '2.1.10']) {
    write(file(version), 'synthetic');
    fs.chmodSync(file(version), 0o755);
  }
  const env = { PATH: '', PATHEXT: '.EXE' };
  assert.equal(resolveSetupClient('claude', home, env).command, file('2.1.10'));
  fs.rmSync(file('2.1.10'));
  assert.equal(resolveSetupClient('claude', home, env).command, file('2.1.9'));
});

test('Codex extension fallback works without PATH, follows updates, and preserves explicit overrides', t => {
  const { home } = profile(t);
  const family = process.platform === 'win32' ? 'windows' : process.platform === 'darwin' ? 'macos' : 'linux';
  const arch = process.arch === 'arm64' ? 'aarch64' : 'x86_64';
  const executable = process.platform === 'win32' ? 'codex.exe' : 'codex';
  const file = version => path.join(home, '.vscode/extensions', `openai.chatgpt-${version}`, 'bin', `${family}-${arch}`, executable);
  for (const version of ['26.9.99', '26.10.1']) {
    write(file(version), 'synthetic');
    fs.chmodSync(file(version), 0o755);
  }
  const env = { PATH: '', PATHEXT: '.EXE' };
  assert.equal(resolveSetupClient('codex', home, env).command, file('26.10.1'));
  const { resolveCliCommand } = require('../../src/execution/cli-resolver.ts');
  assert.equal(
    resolveCliCommand('codex', { env: { ...env, HOME: home, USERPROFILE: home } }).command,
    file('26.10.1'),
    'runtime resolution uses the same fallback',
  );
  const standalone = path.join(home, 'standalone', executable);
  write(standalone, 'synthetic');
  fs.chmodSync(standalone, 0o755);
  assert.equal(
    resolveSetupClient('codex', home, { ...env, PATH: path.dirname(standalone) }).command,
    standalone,
    'PATH wins over bundled extensions',
  );
  fs.rmSync(file('26.10.1'));
  assert.equal(resolveSetupClient('codex', home, env).command, file('26.9.99'));
  assert.throws(() => resolveSetupClient('codex', home, { ...env, CODEX_PATH: path.join(home, 'missing.exe') }), /cannot be resolved/);
  fs.rmSync(file('26.9.99'));
  assert.equal(resolveSetupClient('codex', home, env), null);
});
test('VS Code provider yields discovery to the active profile manual registration without deleting it', t => {
  const { home, cwd } = profile(t);
  const storage = path.join(home, 'User/profiles/selected/globalStorage/coagent8');
  assert.equal(hasManualVscodeRegistration(storage, [cwd]), false);
  const file = path.join(home, 'User/profiles/selected/mcp.json');
  const original = '// comment\n{"servers":{"coagent8":{"command":"node","args":["synthetic"]}},"inputs":[{"id":"keep"}]}';
  write(file, original);
  assert.equal(hasManualVscodeRegistration(storage, [cwd]), true);
  assert.equal(fs.readFileSync(file, 'utf8'), original);
  assert.equal(hasManualVscodeRegistration(path.join(home, 'User/globalStorage/coagent8'), []), false);
});

test('setup reclaims an interrupted owner lease and releases its own lease after repair', async t => {
  const options = { ...profile(t), clients: ['codex'] };
  const lease = path.join(options.home, '.coagent8/setup.lease');
  write(lease, JSON.stringify({ token: 'synthetic-dead-owner', pid: 2147483647, createdAt: 0 }));
  const result = await setupClients(options);
  assert.equal(result[0].action, 'installed', JSON.stringify(result));
  assert.equal(result[0].hostCallable, true);
  assert.equal(fs.existsSync(lease), false);
});

test('setup uses its supplied Node executable for JavaScript client launchers', t => {
  const options = profile(t);
  const suppliedNode = path.join(options.home, 'selected-node.exe');
  const first = resolveSetupClient('codex', options.home, options.env, suppliedNode);
  assert.equal(first.command, suppliedNode);
  const second = resolveSetupClient('codex', options.home, options.env, process.execPath);
  assert.equal(second.command, process.execPath);
  assert.deepEqual(second.argsPrefix, first.argsPrefix);
});

test('the Codex tool timeout is added after the CoAgent8 table header only, keeping formatting and other keys', () => {
  const { withCodexToolTimeout, CODEX_TOOL_TIMEOUT_SEC } = require('../../src/integrations/setup.ts');
  const config =
    '# keep\r\nmodel = "m"\r\n[mcp_servers.coagent8]\r\ncommand = "node"\r\nargs = ["x"]\r\n\r\n[mcp_servers.coagent8.env]\r\nA = "1"\r\n[mcp_servers.other]\r\ncommand = "o"\r\n';
  const edited = withCodexToolTimeout(config);
  assert.equal(
    edited,
    config.replace('[mcp_servers.coagent8]\r\n', `[mcp_servers.coagent8]\r\ntool_timeout_sec = ${CODEX_TOOL_TIMEOUT_SEC}\r\n`),
  );
  assert.equal(withCodexToolTimeout(edited), edited, 'an existing timeout is kept');
  assert.throws(() => withCodexToolTimeout('[mcp_servers.other]\ncommand = "o"\n'), /no \[mcp_servers\.coagent8\] table/);
});
test('setup replaces an entry it wrote whose ownership record and runtime copy are gone', async t => {
  const options = profile(t);
  const file = path.join(options.home, '.claude.json');
  const stale = { command: process.execPath, args: [path.join(options.home, '.coagent8', 'runtime', 'c'.repeat(64), 'index.cjs')] };
  write(file, JSON.stringify({ mcpServers: { coagent8: stale } }));
  assert.deepEqual(readRegistrations(options)[1], {
    client: 'claude',
    state: 'owned',
    current: false,
    legacy: true,
    message: 'Registered by setup for another CoAgent8 version, configuration file or data directory.',
  });
  const [result] = await setupClients({ ...options, clients: ['claude'] });
  assert.equal(result.action, 'updated', JSON.stringify(result));
  assert.equal(result.runtimeCallable, true, 'the replacement starts and lists its tools');
  const entry = parse(fs.readFileSync(file, 'utf8')).mcpServers.coagent8;
  assert.equal(entry.args.at(-1), 'mcp');
  assert.ok(fs.existsSync(extractRuntimePath(entry, path.join(options.home, '.coagent8'))));
  assert.deepEqual(readRegistrations(options)[1].state, 'owned');
  assert.equal(readRegistrations(options)[1].current, true);
});
test('a link to the extension copy of agy, as the official installer makes, is that copy and no second installation', t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent8-source-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const name = process.platform === 'win32' ? 'agy.exe' : 'agy';
  const copy = path.join(home, '.gemini', 'bin', name);
  write(copy, '#!/bin/sh\n');
  fs.chmodSync(copy, 0o755);
  // %LOCALAPPDATA%\agy\bin is a junction to ~/.gemini/bin after the Windows installer runs.
  const linked = path.join(home, 'local', 'agy', 'bin');
  fs.mkdirSync(path.dirname(linked), { recursive: true });
  fs.symlinkSync(path.dirname(copy), linked, 'junction');
  const env = isolated(home, { PATH: linked });
  const source = clientSource('agy', { command: path.join(linked, name), argsPrefix: [], source: 'native' }, home, env);
  assert.deepEqual(source, { kind: 'vscode-extension', executable: 'vscode-extension' });
  assert.deepEqual(
    listInstallations('agy', home, env),
    [{ kind: 'vscode-extension', executable: 'vscode-extension', file: copy }],
    'the menu shows no second copy of the same file',
  );
});
/** An environment whose PATH, installer folders and configuration all lie in the temporary profile. */
function isolated(home, extra = {}) {
  return {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    APPDATA: path.join(home, 'roaming'),
    LOCALAPPDATA: path.join(home, 'local'),
    SCOOP: path.join(home, 'scoop'),
    coagent8_CONFIG: path.join(home, '.coagent8', 'config.json'),
    coagent8_EXTENSION_PATHS: '{}',
    CODEX_PATH: undefined,
    CLAUDE_PATH: undefined,
    AGY_PATH: undefined,
    PATH: '',
    ...extra,
  };
}
/** A launcher the resolver accepts as a native executable on every platform. */
function launcher(file) {
  write(file, '#!/bin/sh\n');
  fs.chmodSync(file, 0o755);
  return file;
}
test('the installation list covers every PATH folder, the installer folders and a configured path once each', t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent8-installations-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const onPath = launcher(path.join(home, 'on-path', 'codex'));
  // ~/.local/bin is searched also when the PATH this process inherited misses it.
  const installer = launcher(path.join(home, '.local', 'bin', 'codex'));
  const custom = launcher(path.join(home, 'tools', 'codex'));
  const env = isolated(home, { PATH: [path.dirname(onPath), path.dirname(installer)].join(path.delimiter) });
  assert.deepEqual(
    listInstallations('codex', home, env),
    [onPath, installer].map(file => ({ kind: 'standalone', executable: file, file })),
    'a folder on PATH and among the installer folders counts once',
  );
  write(env.coagent8_CONFIG, JSON.stringify({ backends: { codex: { executable: custom } } }));
  assert.deepEqual(
    listInstallations('codex', home, env).map(item => item.file),
    [onPath, installer, custom],
  );
  assert.deepEqual(listInstallations('claude', home, env), [], 'other clients are not mixed in');
  if (process.platform === 'win32') {
    write(path.join(home, 'shim', 'claude.cmd'), '@echo off\r\n"%~dp0missing.exe" %* extra\r\n');
    assert.deepEqual(
      listInstallations('claude', home, isolated(home, { PATH: path.join(home, 'shim') })),
      [],
      'an unsupported shim is no usable installation',
    );
  }
});
test('the configured executable reports whether it can be started; an environment override replaces it', t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent8-configured-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const env = isolated(home);
  assert.equal(configuredExecutable('codex', home, env), undefined);
  const file = launcher(path.join(home, 'tools', 'codex'));
  const configure = executable => write(env.coagent8_CONFIG, JSON.stringify({ backends: { codex: { executable } } }));
  configure(file);
  assert.deepEqual(configuredExecutable('codex', home, env), { value: file, found: true });
  configure('~/tools/codex');
  assert.deepEqual(
    configuredExecutable('codex', home, env),
    { value: '~/tools/codex', found: true },
    'a path in the profile may start with ~/',
  );
  configure(path.join(home, 'missing', 'codex'));
  assert.deepEqual(configuredExecutable('codex', home, env), { value: path.join(home, 'missing', 'codex'), found: false });
  configure('vscode-extension');
  assert.deepEqual(
    configuredExecutable('codex', home, env),
    { value: 'vscode-extension', found: false },
    'no vendor extension provides a copy',
  );
  assert.equal(configuredExecutable('codex', home, { ...env, CODEX_PATH: file }), undefined);
});
test('a chosen executable is accepted only as a compatible CLI of its client', async t => {
  const options = profile(t);
  const cli = path.resolve(__dirname, '../fixtures/setup-cli/client.cjs');
  const env = { ...options.env, CODEX_PATH: undefined };
  const accepted = await checkExecutable('codex', cli, options.home, env, process.execPath, options.cwd);
  assert.deepEqual(accepted.source, { kind: 'npm', executable: cli }, 'a JavaScript launcher is kept as the file Node runs');
  assert.equal(accepted.readiness.compatibility, 'supported');
  assert.equal(accepted.readiness.authentication, 'authenticated');
  await assert.rejects(
    checkExecutable('codex', cli, options.home, { ...env, SETUP_FIXTURE_HELP: 'usage: other-tool' }, process.execPath, options.cwd),
    /^Error: client\.cjs is not a compatible codex CLI: Required CLI controls are missing/,
  );
  await assert.rejects(
    checkExecutable('codex', path.join(options.home, 'missing.exe'), options.home, env, process.execPath, options.cwd),
    /^Error: missing\.exe cannot be started: /,
  );
});

test('extractRuntimePath recognizes both registration shapes under strict containment and bounds', t => {
  const { home } = profile(t);
  const root = path.join(home, '.coagent8');
  const sha = 'a'.repeat(64);
  const runtime = path.join(root, 'runtime', sha, 'index.cjs');

  // Modern shape: [...node.argsPrefix, runtime, 'mcp']
  assert.equal(extractRuntimePath({ command: process.execPath, args: [runtime, 'mcp'] }, root), runtime);

  // Legacy shape: [...node.argsPrefix, runtime]
  assert.equal(extractRuntimePath({ command: process.execPath, args: [runtime] }, root), runtime);

  // Global storage runtime path
  const extDir = path.join(home, 'User', 'globalStorage', 'okidev.coagent8-mcp');
  const extRuntime = path.join(extDir, 'runtime', sha, 'index.cjs');
  assert.equal(
    extractRuntimePath({ command: process.execPath, args: [extRuntime, 'mcp'], env: { coagent8_DIR: extDir } }, root),
    extRuntime,
  );

  // Invalid argument order
  assert.equal(extractRuntimePath({ command: process.execPath, args: ['mcp', runtime] }, root), null);
  assert.equal(extractRuntimePath({ command: process.execPath, args: ['mcp'] }, root), null);
  assert.equal(extractRuntimePath({ command: process.execPath, args: [runtime, 'mcp', runtime] }, root), null);
  assert.equal(extractRuntimePath({ command: process.execPath, args: [] }, root), null);

  // Foreign tokens and extra flags
  assert.equal(extractRuntimePath({ command: process.execPath, args: ['--foreign', runtime] }, root), null);
  assert.equal(extractRuntimePath({ command: process.execPath, args: [runtime, '--foreign'] }, root), null);
  assert.equal(extractRuntimePath({ command: process.execPath, args: ['--foreign', runtime, 'mcp'] }, root), null);
  assert.equal(extractRuntimePath({ command: process.execPath, args: [runtime, 'mcp', '--foreign'] }, root), null);
  assert.equal(extractRuntimePath({ command: process.execPath, args: [runtime, 'foreign', 'mcp'] }, root), null);

  // Manual and npx entries
  assert.equal(extractRuntimePath({ command: 'coagent8', args: ['mcp'] }, root), null);
  assert.equal(extractRuntimePath({ command: 'npx', args: ['-y', 'coagent8@next', 'mcp'] }, root), null);

  // Containment and shape validation violations
  assert.equal(
    extractRuntimePath({ command: process.execPath, args: ['runtime/' + sha + '/index.cjs', 'mcp'] }, root),
    null,
    'relative path',
  );
  assert.equal(
    extractRuntimePath({ command: process.execPath, args: [path.join(root, 'runtime', sha, 'server.js'), 'mcp'] }, root),
    null,
    'non-index.cjs basename',
  );
  assert.equal(
    extractRuntimePath({ command: process.execPath, args: [path.join(root, 'runtime', 'g'.repeat(64), 'index.cjs'), 'mcp'] }, root),
    null,
    'non-hex subdirectory',
  );
  assert.equal(
    extractRuntimePath({ command: process.execPath, args: [path.join(root, 'runtime', 'a'.repeat(32), 'index.cjs'), 'mcp'] }, root),
    null,
    'short hex subdirectory',
  );
  assert.equal(
    extractRuntimePath({ command: process.execPath, args: [path.join(home, 'other', 'runtime', sha, 'index.cjs'), 'mcp'] }, root),
    null,
    'outside root',
  );
  assert.equal(
    extractRuntimePath({ command: process.execPath, args: [path.join(root, 'runtime', sha, '..', '..', 'index.cjs'), 'mcp'] }, root),
    null,
    'traversal',
  );

  // Outside-root entry cannot authorize itself via coagent8_DIR
  assert.equal(
    extractRuntimePath(
      {
        command: process.execPath,
        args: [path.join(home, 'other', 'runtime', sha, 'index.cjs'), 'mcp'],
        env: { coagent8_DIR: path.join(home, 'other') },
      },
      root,
    ),
    null,
    'outside-root coagent8_DIR rejected',
  );

  // Malformed env.coagent8_DIR yields null instead of throwing
  assert.equal(
    extractRuntimePath({ command: process.execPath, args: [runtime, 'mcp'], env: { coagent8_DIR: 123 } }, root),
    null,
    'numeric coagent8_DIR',
  );
  assert.equal(
    extractRuntimePath({ command: process.execPath, args: [runtime, 'mcp'], env: { coagent8_DIR: {} } }, root),
    null,
    'object coagent8_DIR',
  );

  // Permitted launcher argsPrefix support
  assert.equal(
    extractRuntimePath({ command: process.execPath, args: ['--launcher-flag', runtime, 'mcp'] }, root, ['--launcher-flag']),
    runtime,
  );
  assert.equal(extractRuntimePath({ command: process.execPath, args: ['--launcher-flag', runtime] }, root, ['--launcher-flag']), runtime);
  assert.equal(extractRuntimePath({ command: process.execPath, args: ['--wrong-flag', runtime, 'mcp'] }, root, ['--launcher-flag']), null);
});

test('setupShapedEntry and entryOwnership detect both shapes and enforce anti-widening invariants', t => {
  const { home } = profile(t);
  const root = path.join(home, '.coagent8');
  const sha = 'b'.repeat(64);
  const runtime = path.join(root, 'runtime', sha, 'index.cjs');
  const saved = { clients: [], owned: {}, origin: {}, skills: {}, skillOrigin: {} };

  // Valid legacy and modern shapes
  assert.deepEqual(setupShapedEntry('claude', { command: process.execPath, args: [runtime] }, root), {});
  assert.deepEqual(setupShapedEntry('claude', { command: process.execPath, args: [runtime, 'mcp'] }, root), {});
  assert.equal(entryOwnership('claude', { command: process.execPath, args: [runtime] }, saved, root).owned, true);
  assert.equal(entryOwnership('claude', { command: process.execPath, args: [runtime, 'mcp'] }, saved, root).owned, true);

  // Command anti-widening: binary, npx, arbitrary shell and utilities
  for (const command of ['coagent8', 'npx', 'sh', 'bash', 'cmd.exe', 'powershell.exe', 'python']) {
    assert.equal(setupShapedEntry('claude', { command, args: [runtime, 'mcp'] }, root), null, `${command} must not be owned`);
    assert.equal(entryOwnership('claude', { command, args: [runtime, 'mcp'] }, saved, root).owned, false, `${command} must be manual`);
  }

  // Outside-root entry with matching coagent8_DIR must not be owned
  const outsideEntry = {
    command: process.execPath,
    args: [path.join(home, 'other', 'runtime', sha, 'index.cjs'), 'mcp'],
    env: { coagent8_DIR: path.join(home, 'other') },
  };
  assert.equal(setupShapedEntry('claude', outsideEntry, root), null);
  assert.equal(entryOwnership('claude', outsideEntry, saved, root).owned, false);

  // Malformed env.coagent8_DIR
  assert.equal(setupShapedEntry('claude', { command: process.execPath, args: [runtime, 'mcp'], env: { coagent8_DIR: 123 } }, root), null);

  // Invalid argument orders and foreign tokens
  assert.equal(setupShapedEntry('claude', { command: process.execPath, args: ['mcp', runtime] }, root), null);
  assert.equal(setupShapedEntry('claude', { command: process.execPath, args: ['--flag', runtime, 'mcp'] }, root), null);
  assert.equal(setupShapedEntry('claude', { command: process.execPath, args: [runtime, 'mcp', '--flag'] }, root), null);
  assert.equal(setupShapedEntry('claude', { command: process.execPath, args: [runtime, '--flag'] }, root), null);

  // Unknown environment or extra fields
  assert.equal(setupShapedEntry('claude', { command: process.execPath, args: [runtime, 'mcp'], env: { UNKNOWN: '1' } }, root), null);
  assert.equal(setupShapedEntry('claude', { command: process.execPath, args: [runtime, 'mcp'], extraField: true }, root), null);

  // Extension globalStorage origin detection
  const extDir = path.join(home, 'User', 'globalStorage', 'okidev.coagent8-mcp');
  const extRuntime = path.join(extDir, 'runtime', sha, 'index.cjs');
  const extEntry = { command: process.execPath, args: [extRuntime, 'mcp'], env: { coagent8_DIR: extDir } };
  assert.deepEqual(setupShapedEntry('claude', extEntry, root), { origin: 'vscode-extension' });
  assert.deepEqual(entryOwnership('claude', extEntry, saved, root), { owned: true, origin: 'vscode-extension' });

  // Candidate nodePath
  const candidateNode = path.join(home, 'custom-node.exe');
  assert.deepEqual(setupShapedEntry('claude', { command: candidateNode, args: [runtime, 'mcp'] }, root, candidateNode), {});

  // Permitted launcher argsPrefix
  assert.deepEqual(
    setupShapedEntry('claude', { command: process.execPath, args: ['--flag', runtime, 'mcp'] }, root, undefined, ['--flag']),
    {},
  );
});

test('readRegistrations and active runtime inspection recognize both legacy and modern mcp shapes', async t => {
  const options = profile(t);
  const file = path.join(options.home, '.claude.json');
  const sha = 'd'.repeat(64);
  const runtime = path.join(options.home, '.coagent8', 'runtime', sha, 'index.cjs');

  // Modern shaped entry without setup.json is recognized as owned
  write(file, JSON.stringify({ mcpServers: { coagent8: { command: process.execPath, args: [runtime, 'mcp'] } } }));
  assert.deepEqual(readRegistrations(options)[1], {
    client: 'claude',
    state: 'owned',
    current: false,
    legacy: true,
    message: 'Registered by setup for another CoAgent8 version, configuration file or data directory.',
  });

  // Manual command: "coagent8" is recognized as manual
  write(file, JSON.stringify({ mcpServers: { coagent8: { command: 'coagent8', args: ['mcp'] } } }));
  assert.deepEqual(readRegistrations(options)[1], {
    client: 'claude',
    state: 'manual',
    current: false,
    message: 'Manual or independently edited entry; setup preserves it.',
  });

  // Broken modern entry (runtime missing) is replaced by setupClients
  write(file, JSON.stringify({ mcpServers: { coagent8: { command: process.execPath, args: [runtime, 'mcp'] } } }));
  const [result] = await setupClients({ ...options, clients: ['claude'] });
  assert.equal(result.action, 'updated');
  assert.equal(result.runtimeCallable, true);

  // Fingerprint-owned stable registration matching candidate is preserved
  const { hash: hashEntry } = require('../../src/integrations/setup-storage.ts');
  const stableLauncher = path.join(options.home, '.coagent8', 'runtime', 'current', 'index.cjs');
  const stableEntry = { command: process.execPath, args: [stableLauncher, 'mcp'] };
  write(file, JSON.stringify({ mcpServers: { coagent8: stableEntry } }));
  const stateFile = path.join(options.home, '.coagent8', 'setup.json');
  write(
    stateFile,
    JSON.stringify({
      clients: ['claude'],
      owned: { claude: hashEntry(JSON.stringify(stableEntry)) },
      origin: {},
      skills: {},
      skillOrigin: {},
    }),
  );
  const [preservedResult] = await setupClients({ ...options, clients: ['claude'] });
  assert.equal(preservedResult.action, 'preserved');
  assert.equal(preservedResult.runtimeCallable, true);

  // Fingerprint-owned registration with a different launcher prefix is probed and verified
  const bundle = fs.readFileSync(source);
  const bundleSha = hashEntry(bundle);
  const liveRuntime = path.join(options.home, '.coagent8', 'runtime', bundleSha, 'index.cjs');
  write(liveRuntime, bundle);
  const prefixedEntry = { command: process.execPath, args: ['--title=coagent8', liveRuntime, 'mcp'] };
  write(file, JSON.stringify({ mcpServers: { coagent8: prefixedEntry } }));
  write(
    stateFile,
    JSON.stringify({
      clients: ['claude'],
      owned: { claude: hashEntry(JSON.stringify(prefixedEntry)) },
      origin: {},
      skills: {},
      skillOrigin: {},
    }),
  );
  const [prefixedResult] = await setupClients({ ...options, clients: ['claude'] });
  assert.equal(prefixedResult.action, 'updated');
  assert.equal(prefixedResult.runtimeCallable, true);
  assert.ok(prefixedResult.tools.includes('doctor'));

  // On Codex, fingerprint-owned registration with custom launcher prefix is recognized as owned
  const codexFile = path.join(options.home, '.codex/config.toml');
  const codexEntry = `[mcp_servers.coagent8]\ntool_timeout_sec = 1800\ncommand = "${process.execPath.replace(/\\/g, '\\\\')}"\nargs = ["--title=coagent8", "${liveRuntime.replace(/\\/g, '\\\\')}", "mcp"]\n`;
  write(codexFile, codexEntry);
  const parsedFromToml = toml(codexEntry).mcp_servers.coagent8;
  const stateData = {
    clients: ['codex'],
    owned: { codex: hashEntry(JSON.stringify(parsedFromToml)) },
    origin: {},
    skills: {},
    skillOrigin: {},
  };
  write(stateFile, JSON.stringify(stateData));
  const savedState = readSelection(stateFile);
  assert.equal(entryOwnership('codex', parsedFromToml, savedState, options.home + '/.coagent8').owned, true);

  // When existing host check fails, managed runtime update is deferred
  const baseline = path.join(options.home, 'baseline-config');
  write(baseline, '# different baseline\n');
  const envFailingHost = { ...options.env, SETUP_FIXTURE_FAIL_CANDIDATE: '1' };
  const [deferredResult] = await setupClients({ ...options, clients: ['codex'], env: envFailingHost });
  assert.equal(deferredResult.action, 'preserved');
  assert.equal(deferredResult.hostCallable, false);
  assert.ok(deferredResult.message.includes('deferred'));

  // When existing host check passes, owned entry is migrated / updated to standard candidate
  if (fs.existsSync(baseline)) fs.rmSync(baseline);
  const [updatedCodexResult] = await setupClients({ ...options, clients: ['codex'] });
  assert.equal(updatedCodexResult.action, 'updated');
  assert.equal(updatedCodexResult.runtimeCallable, true);
  assert.equal(updatedCodexResult.hostCallable, true);
});

test('setup writes modern mcp registrations and migrates legacy owned entries with rollback and manual preservation', async t => {
  const options = profile(t);
  const codex = path.join(options.home, '.codex/config.toml');
  const claude = path.join(options.home, '.claude.json');
  const agy = path.join(options.home, '.gemini/config/mcp_config.json');

  // 1. New installations write modern 'mcp' registrations across hosts
  const installed = await setupClients(options);
  assert.ok(installed.every(result => result.action === 'installed'));
  assert.ok(installed.every(result => result.runtimeCallable));

  const codexEntry = toml(fs.readFileSync(codex, 'utf8')).mcp_servers.coagent8;
  const claudeEntry = parse(fs.readFileSync(claude, 'utf8')).mcpServers.coagent8;
  const agyEntry = parse(fs.readFileSync(agy, 'utf8')).mcpServers.coagent8;

  for (const entry of [codexEntry, claudeEntry, agyEntry]) {
    assert.equal(entry.args.at(-1), 'mcp', 'new registrations must end with explicit mcp subcommand');
    assert.ok(entry.args.length >= 2);
    const rt = entry.args.at(-2);
    assert.ok(path.isAbsolute(rt) && rt.endsWith('index.cjs'));
    assert.ok(fs.existsSync(rt));
  }

  // 2. Existing legacy owned registrations migrate to modern 'mcp' registrations
  // Revert claude and agy to legacy owned entries (args without 'mcp')
  const bundle = fs.readFileSync(source);
  const { hash: hashEntry } = require('../../src/integrations/setup-storage.ts');
  const bundleSha = hashEntry(bundle);
  const legacyRuntime = path.join(options.home, '.coagent8', 'runtime', bundleSha, 'index.cjs');
  const legacyEntry = { command: process.execPath, args: [legacyRuntime] };

  // Write legacy entry to claude with fingerprint in setup.json
  write(claude, JSON.stringify({ mcpServers: { coagent8: legacyEntry } }));
  const stateFile = path.join(options.home, '.coagent8', 'setup.json');
  const state = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  state.owned.claude = hashEntry(JSON.stringify(legacyEntry));
  // For agy, remove its fingerprint from setup.json so it tests shape-based ownership fallback
  write(agy, JSON.stringify({ mcpServers: { coagent8: legacyEntry } }));
  delete state.owned.agy;
  write(stateFile, JSON.stringify(state));

  // Run repair / setup
  const migrated = await setupClients(options);
  const claudeResult = migrated.find(r => r.client === 'claude');
  const agyResult = migrated.find(r => r.client === 'agy');
  const codexResult = migrated.find(r => r.client === 'codex');

  assert.equal(claudeResult.action, 'updated', 'fingerprint-owned legacy entry migrates to modern mcp');
  assert.equal(agyResult.action, 'updated', 'shape-owned legacy entry migrates to modern mcp');
  assert.equal(codexResult.action, 'preserved', 'already-modern entry is preserved');

  const migratedClaude = parse(fs.readFileSync(claude, 'utf8')).mcpServers.coagent8;
  const migratedAgy = parse(fs.readFileSync(agy, 'utf8')).mcpServers.coagent8;
  assert.equal(migratedClaude.args.at(-1), 'mcp');
  assert.equal(migratedAgy.args.at(-1), 'mcp');

  // Verify setup.json recorded fingerprints for the modern registrations
  const updatedState = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  assert.equal(updatedState.owned.claude, hashEntry(JSON.stringify(migratedClaude)));
  assert.equal(updatedState.owned.agy, hashEntry(JSON.stringify(migratedAgy)));

  // 3. Repair reconciles broken/missing entries to modern mcp shape
  // Delete claude entry (missing)
  write(claude, JSON.stringify({ mcpServers: {} }));
  // Set agy to broken entry (pointing to missing runtime)
  const missingRuntime = path.join(options.home, '.coagent8', 'runtime', 'f'.repeat(64), 'index.cjs');
  write(agy, JSON.stringify({ mcpServers: { coagent8: { command: process.execPath, args: [missingRuntime, 'mcp'] } } }));
  const repaired = await setupClients(options);
  assert.equal(repaired.find(r => r.client === 'claude').action, 'installed');
  assert.equal(repaired.find(r => r.client === 'agy').action, 'updated');
  assert.equal(parse(fs.readFileSync(claude, 'utf8')).mcpServers.coagent8.args.at(-1), 'mcp');
  assert.equal(parse(fs.readFileSync(agy, 'utf8')).mcpServers.coagent8.args.at(-1), 'mcp');

  // 4. Migration failure rolls back cleanly to exact previous legacy entry
  const codexLegacy = `[mcp_servers.coagent8]\ntool_timeout_sec = 1800\ncommand = "${process.execPath.replace(/\\/g, '\\\\')}"\nargs = ["${legacyRuntime.replace(/\\/g, '\\\\')}"]\n`;
  write(codex, codexLegacy);
  const baseline = path.join(options.home, 'baseline-config');
  write(baseline, codexLegacy);
  const parsedCodexLegacy = toml(codexLegacy).mcp_servers.coagent8;
  const stateBeforeFail = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  stateBeforeFail.owned.codex = hashEntry(JSON.stringify(parsedCodexLegacy));
  write(stateFile, JSON.stringify(stateBeforeFail));

  const failEnv = { ...options.env, SETUP_FIXTURE_FAIL_CANDIDATE: '1' };
  const failingSource = path.join(options.home, 'failing-runtime.cjs');
  fs.writeFileSync(failingSource, fs.readFileSync(source, 'utf8') + '\n// fail update\n');
  const failedResult = await setupClients({ ...options, clients: ['codex'], runtimeSource: failingSource, env: failEnv });
  assert.equal(failedResult[0].action, 'blocked');
  assert.equal(fs.readFileSync(codex, 'utf8'), codexLegacy, 'failed migration rolls back to exact previous legacy entry');
  if (fs.existsSync(baseline)) fs.rmSync(baseline);

  // 5. Manual entries are preserved and never migrated or overwritten
  const manualBare = { command: 'coagent8', args: [] };
  const manualNpx = { command: 'npx', args: ['-y', 'coagent8@0.6.1', 'mcp'] };
  const manualCallable = { command: process.execPath, args: [source], env: { coagent8_DIR: path.join(options.home, '.coagent8') } };
  write(codex, `[mcp_servers.coagent8]\ncommand = "coagent8"\nargs = []\n`);
  write(claude, JSON.stringify({ mcpServers: { coagent8: manualNpx } }));
  write(agy, JSON.stringify({ mcpServers: { coagent8: manualCallable } }));

  // readRegistrations identifies all of them as state: 'manual'
  const statuses = readRegistrations(options);
  assert.ok(statuses.every(s => s.state === 'manual'));
  assert.ok(statuses.every(s => !s.current));
  assert.ok(statuses.every(s => s.message.includes('Manual or independently edited entry; setup preserves it.')));

  // setupClients preserves callable manual entries with action: 'preserved'
  const agySetup = await setupClients({ ...options, clients: ['agy'] });
  assert.equal(agySetup[0].action, 'preserved');
  assert.equal(agySetup[0].runtimeCallable, true);
  assert.ok(agySetup[0].message.includes('Manual or independently changed registration preserved'));

  // And setupClients never migrates or overwrites manual entries
  await setupClients(options);
  assert.deepEqual({ ...toml(fs.readFileSync(codex, 'utf8')).mcp_servers.coagent8 }, manualBare);
  assert.deepEqual(parse(fs.readFileSync(claude, 'utf8')).mcpServers.coagent8, manualNpx);
  assert.deepEqual(parse(fs.readFileSync(agy, 'utf8')).mcpServers.coagent8, manualCallable);
});

test('setup-storage recognizes stable current and dev layouts while preserving anti-widening bounds', t => {
  const { home } = profile(t);
  const root = path.join(home, '.coagent8');
  const currentLauncher = path.join(root, 'runtime', 'current', 'index.cjs');
  const devLauncher = path.join(root, 'runtime', 'dev', 'index.cjs');
  const saved = { clients: [], owned: {}, origin: {}, skills: {}, skillOrigin: {} };

  assert.equal(extractRuntimePath({ command: process.execPath, args: [currentLauncher, 'mcp'] }, root), currentLauncher);
  assert.equal(extractRuntimePath({ command: process.execPath, args: [devLauncher, 'mcp'] }, root), devLauncher);
  assert.deepEqual(setupShapedEntry('claude', { command: process.execPath, args: [currentLauncher, 'mcp'] }, root), {});
  assert.equal(entryOwnership('claude', { command: process.execPath, args: [currentLauncher, 'mcp'] }, saved, root).owned, true);

  // Unknown subdirs under runtime/ and stable dirs inside extension globalStorage stay rejected
  assert.equal(
    extractRuntimePath({ command: process.execPath, args: [path.join(root, 'runtime', 'other', 'index.cjs'), 'mcp'] }, root),
    null,
  );
  const extDir = path.join(home, 'User', 'globalStorage', 'okidev.coagent8-mcp');
  assert.equal(
    extractRuntimePath(
      { command: process.execPath, args: [path.join(extDir, 'runtime', 'current', 'index.cjs'), 'mcp'], env: { coagent8_DIR: extDir } },
      root,
    ),
    null,
  );
});

test('prerelease downgrade guard keeps newer SemVer pointer and registration intact', async t => {
  const options = { ...profile(t), clients: ['claude'] };
  const root = path.join(options.home, '.coagent8');
  const { readRuntimePointer } = require('../../src/integrations/runtime-manager.ts');

  const rc2Bundle = path.join(options.home, 'rc2.cjs');
  fs.writeFileSync(rc2Bundle, fs.readFileSync(source, 'utf8') + '\n// rc2\n');
  await setupClients({ ...options, runtimeSource: rc2Bundle, version: '0.8.0-rc.2' });
  assert.equal(readRuntimePointer(root, 'current').version, '0.8.0-rc.2');

  const rc1Status = readRegistrations({ ...options, runtimeSource: source, version: '0.8.0-rc.1' });
  assert.equal(rc1Status[1].isNewer, true);
  assert.equal(rc1Status[1].current, false);

  const [res] = await setupClients({ ...options, runtimeSource: source, version: '0.8.0-rc.1' });
  assert.equal(res.action, 'preserved');
  assert.match(res.message, /newer CoAgent8 version \(0\.8\.0-rc\.2\)/);
  assert.equal(readRuntimePointer(root, 'current').version, '0.8.0-rc.2');
});

test('setupClients surfaces redacted cleanupWarning for post-selection lease failure and pruning errors', async t => {
  const origRmSync = fs.rmSync;

  // 1. Reservation-lease removal failure in installAndSelectVerifiedRuntime propagates to SetupStatus.cleanupWarning.
  {
    const options = { ...profile(t), clients: ['claude'] };
    const root = path.join(options.home, '.coagent8');
    const leasesPrefix = path.join(root, 'runtime', 'leases') + path.sep;
    t.mock.method(fs, 'rmSync', (target, opts) => {
      const targetStr = String(target);
      if (targetStr.startsWith(leasesPrefix) && targetStr.includes('-reserve-') && !targetStr.includes('.tmp.')) {
        throw new Error('Simulated reservation lease fail token=secret-lease-tok');
      }
      return origRmSync(target, opts);
    });

    const results = await setupClients(options);
    t.mock.restoreAll();

    assert.equal(results[0].action, 'installed');
    assert.match(results[0].cleanupWarning ?? '', /Simulated reservation lease fail/);
    assert.doesNotMatch(results[0].cleanupWarning ?? '', /secret-lease-tok/);
  }

  // 2. Post-setup cleanupUnreferencedRuntimes failure propagates to SetupStatus.cleanupWarning without failing setup.
  {
    const options = { ...profile(t), clients: ['claude'] };
    const root = path.join(options.home, '.coagent8');
    const staleDir = path.join(root, 'runtime', 'e'.repeat(64));
    fs.mkdirSync(staleDir, { recursive: true });
    fs.writeFileSync(path.join(staleDir, 'index.cjs'), 'stale');
    fs.writeFileSync(path.join(staleDir, '.lease-capable'), '1\n');

    t.mock.method(fs, 'rmSync', (target, opts) => {
      if (String(target) === staleDir) {
        throw Object.assign(new Error('Simulated prune EIO password=secret-prune-pw'), { code: 'EIO' });
      }
      return origRmSync(target, opts);
    });

    const results = await setupClients(options);
    t.mock.restoreAll();

    assert.equal(results[0].action, 'installed');
    assert.match(results[0].cleanupWarning ?? '', /Simulated prune EIO/);
    assert.doesNotMatch(results[0].cleanupWarning ?? '', /secret-prune-pw/);
  }

  // 3. Returned (non-thrown) warnings from cleanupUnreferencedRuntimes propagate into SetupStatus.cleanupWarning.
  {
    const options = { ...profile(t), clients: ['claude'] };
    const root = path.join(options.home, '.coagent8');
    const lockedDigest = 'f'.repeat(64);
    const lockedDir = path.join(root, 'runtime', lockedDigest);
    fs.mkdirSync(lockedDir, { recursive: true });
    fs.writeFileSync(path.join(lockedDir, 'index.cjs'), 'locked');
    fs.writeFileSync(path.join(lockedDir, '.lease-capable'), '1\n');

    t.mock.method(fs, 'rmSync', (target, opts) => {
      if (String(target) === lockedDir) {
        throw Object.assign(new Error('EBUSY'), { code: 'EBUSY' });
      }
      return origRmSync(target, opts);
    });

    const results = await setupClients(options);
    t.mock.restoreAll();

    assert.equal(results[0].action, 'installed');
    assert.match(results[0].cleanupWarning ?? '', new RegExp(`Retained unreferenced runtime copy ${lockedDigest.slice(0, 12)}`));
  }
});

test('an unsupported Node.js stops setup before any client registration or the runtime pointer changes', async t => {
  const options = profile(t);
  const files = ['.codex/config.toml', '.claude.json', '.gemini/config/mcp_config.json', '.coagent8/setup.json'];
  const pointer = '.coagent8/runtime/current/pointer.json';
  const read = () =>
    [...files, pointer].map(name => {
      const file = path.join(options.home, name);
      return fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null;
    });
  const env = { ...options.env, NODE_OPTIONS: oldNodeOptions() };

  const empty = read();
  await assert.rejects(setupClients({ ...options, env }), REFUSAL);
  assert.deepEqual(read(), empty, 'a first setup registers nothing');

  assert.ok((await setupClients(options)).every(result => result.action === 'installed'));
  const installed = read();
  const newer = path.join(options.home, 'newer/index.cjs');
  write(newer, fs.readFileSync(source, 'utf8') + '\n// newer\n');
  await assert.rejects(setupClients({ ...options, env, runtimeSource: newer, version: '99.0.0' }), REFUSAL);
  assert.deepEqual(read(), installed, 'an update keeps the working registrations and runtime');
});

for (const [situation, requirement] of [
  ['the update moves the pointer past it', false],
  ['the pointer already moved past it', true],
]) {
  test(`setup replaces an owned registration on an unsupported Node.js when ${situation}`, async t => {
    const options = profile(t);
    const root = path.join(options.home, '.coagent8');
    const launcher = path.join(root, 'runtime', 'current', 'index.cjs');
    const older = path.join(options.home, 'older/index.cjs');
    write(
      older,
      "require('node:readline').createInterface({ input: process.stdin }).on('line', line => { const m = JSON.parse(line); if (m.id) process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: m.method === 'initialize' ? { serverInfo: { name: 'coagent8' } } : { tools: [{ name: 'doctor' }] } }) + '\\n'); });",
    );
    await setupClients({ ...options, runtimeSource: requirement ? source : older, version: '0.8.0' });
    const claude = registerOnOldNode(options.home, 'claude', launcher);
    const agy = registerOnOldNode(options.home, 'agy', launcher);
    const newer = path.join(options.home, 'newer/index.cjs');
    write(newer, fs.readFileSync(source, 'utf8') + '\n// newer\n');

    // agy is not among the selected clients: it is replaced only if the current runtime still starts it.
    const results = await setupClients({ ...options, runtimeSource: newer, version: '0.9.0', clients: ['claude'] });
    const selected = requirement ? ['claude'] : ['claude', 'agy'];
    assert.deepEqual(
      results.map(result => result.client),
      selected,
      JSON.stringify(results),
    );
    for (const result of results) {
      assert.equal(result.action, 'updated', result.message);
      assert.match(result.message, /Replaced a registration whose Node\.js/);
      assert.match(result.message, REFUSAL);
    }
    for (const { file } of requirement ? [claude] : [claude, agy]) {
      assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')).mcpServers.coagent8.args, [launcher, 'mcp']);
    }
    assert.equal(JSON.parse(fs.readFileSync(path.join(root, 'runtime/current/pointer.json'), 'utf8')).version, '0.9.0');
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(root, 'setup.json'), 'utf8')).clients, ['claude']);
  });
}

test('an unattended run keeps the runtime and the registration on an unsupported Node.js', async t => {
  const options = profile(t);
  const launcher = path.join(options.home, '.coagent8/runtime/current/index.cjs');
  await setupClients({ ...options, version: '0.9.0' });
  const { file } = registerOnOldNode(options.home, 'claude', launcher);
  const registered = fs.readFileSync(file, 'utf8');
  const [result] = await setupClients({ ...options, version: '0.9.0', clients: ['claude'], unattended: true });
  assert.equal(result.action, 'blocked');
  assert.match(result.message, REFUSAL);
  assert.equal(fs.readFileSync(file, 'utf8'), registered);
});

test('setup keeps the runtime and says why when it cannot replace a registration', async t => {
  const options = profile(t);
  const root = path.join(options.home, '.coagent8');
  const older = path.join(options.home, 'older/index.cjs');
  write(
    older,
    "require('node:readline').createInterface({ input: process.stdin }).on('line', line => { const m = JSON.parse(line); if (m.id) process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: m.method === 'initialize' ? { serverInfo: { name: 'coagent8' } } : { tools: [{ name: 'doctor' }] } }) + '\\n'); });",
  );
  await setupClients({ ...options, runtimeSource: older, version: '0.8.0' });
  const { file } = registerOnOldNode(options.home, 'claude', path.join(root, 'runtime/current/index.cjs'));
  const registered = fs.readFileSync(file, 'utf8');
  const pointer = () => fs.readFileSync(path.join(root, 'runtime/current/pointer.json'), 'utf8');
  const before = pointer();
  // The entry starts 0.8.0, newer than the candidate, so setup may not rewrite it.
  await assert.rejects(
    setupClients({ ...options, version: '0.7.0', pin: true, clients: ['claude'] }),
    /registration of claude would stop starting.*could not replace the claude registration/s,
  );
  assert.equal(pointer(), before);
  assert.equal(fs.readFileSync(file, 'utf8'), registered);
});

for (const [situation, unavailable] of [
  ['another cannot be replaced', true],
  ['the runtime selection then fails', false],
]) {
  test(`setup says which registration it already replaced when ${situation}`, async t => {
    const options = profile(t);
    const root = path.join(options.home, '.coagent8');
    const launcher = path.join(root, 'runtime/current/index.cjs');
    const pointerFile = path.join(root, 'runtime/current/pointer.json');
    const breakPointer = path.join(options.home, 'break-pointer');
    const older = path.join(options.home, 'older/index.cjs');
    // An incumbent runtime that, once asked to, leaves a pointer the selection cannot read. Only
    // the replaced entry starts it through the launcher on a supported Node.js after that.
    write(
      older,
      `const fs = require('node:fs'); if (process.versions.node !== '24.14.1' && fs.existsSync(${JSON.stringify(breakPointer)})) fs.writeFileSync(${JSON.stringify(pointerFile)}, 'broken'); ` +
        "require('node:readline').createInterface({ input: process.stdin }).on('line', line => { const m = JSON.parse(line); if (m.id) process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: m.method === 'initialize' ? { serverInfo: { name: 'coagent8' } } : { tools: [{ name: 'doctor' }] } }) + '\\n'); });",
    );
    await setupClients({ ...options, runtimeSource: older, version: '0.8.0' });
    const claude = registerOnOldNode(options.home, 'claude', launcher);
    const agy = unavailable ? registerOnOldNode(options.home, 'agy', launcher) : undefined;
    const agyBefore = agy && fs.readFileSync(agy.file, 'utf8');
    const pointerBefore = fs.readFileSync(pointerFile, 'utf8');
    if (unavailable) options.env.AGY_PATH = path.join(options.home, 'missing-cli.cjs');
    else write(breakPointer, '');

    await assert.rejects(setupClients({ ...options, version: '0.9.0', clients: ['claude'] }), error => {
      const replaced = 'Setup already replaced the claude registration, which now starts with a supported Node.js.';
      if (!unavailable) {
        assert.equal(error.message, `Malformed runtime pointer JSON. ${replaced}`);
        return true;
      }
      assert.match(error.message, /^Kept the current CoAgent8 runtime, or the registration of agy would stop starting\./);
      assert.ok(
        error.message.endsWith(
          ` ${replaced} Setup could not replace the agy registration: Configured client executable cannot be resolved.`,
        ),
        error.message,
      );
      return true;
    });

    assert.deepEqual(JSON.parse(fs.readFileSync(claude.file, 'utf8')).mcpServers.coagent8.args, [launcher, 'mcp']);
    const entry = JSON.parse(fs.readFileSync(claude.file, 'utf8')).mcpServers.coagent8;
    const { owned } = JSON.parse(fs.readFileSync(path.join(root, 'setup.json'), 'utf8'));
    assert.equal(owned.claude, createHash('sha256').update(JSON.stringify(entry)).digest('hex'));
    if (unavailable) {
      assert.equal(fs.readFileSync(agy.file, 'utf8'), agyBefore);
      assert.equal(fs.readFileSync(pointerFile, 'utf8'), pointerBefore);
    }
  });
}
