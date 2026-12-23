/**
 * Acceptance test for native acceptance runner skeleton (ACCEPT-001a1, row 2.16).
 *
 * @remarks
 * Proves that `runAcceptance` in `--dry-run` mode executes hermetically without
 * backend CLIs or GUI, verifies artifacts and versions in isolation, produces
 * compliant evidence JSON, and guarantees process hygiene and directory cleanup.
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const cp = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { runAcceptance, resolveCodeCli, SCHEMA_VERSION } = require('../../tooling/acceptance/runner.cjs');
const { createSyntheticArtifacts, buildTarGz, buildZip } = require('../../tooling/acceptance/artifacts.cjs');
const { validateConfig } = require('../../src/config.ts');

test('runner skeleton completes dry run and produces valid evidence JSON (ACCEPT-001a1)', async t => {
  const testRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent8-runner-test-'));
  const evidencePath = path.join(testRoot, 'evidence.json');
  const tempInstanceRoot = path.join(testRoot, 'instance');

  t.after(() => {
    fs.rmSync(testRoot, { recursive: true, force: true, maxRetries: 5 });
  });

  const result = await runAcceptance({
    dryRun: true,
    evidencePath,
    tempParent: tempInstanceRoot,
  });

  // Verify result status
  assert.equal(result.status, 'INCOMPLETE', 'Dry run status is INCOMPLETE because live scenarios N2-N4 are deferred');
  assert.ok(fs.existsSync(evidencePath), 'Evidence JSON file must be written');

  const evidence = JSON.parse(fs.readFileSync(evidencePath, 'utf8'));

  // 1. Validate top-level schema fields
  assert.equal(evidence.schemaVersion, SCHEMA_VERSION);
  assert.equal(evidence.mode, 'dry-run');
  assert.deepEqual(evidence.hostExecution, { accepted: false, source: null });
  assert.ok(evidence.startedAt);
  assert.ok(evidence.completedAt);
  assert.ok(typeof evidence.durationMs === 'number');
  assert.equal(evidence.status, 'INCOMPLETE');

  // 2. Validate artifacts
  assert.ok(evidence.artifacts.tarball);
  assert.ok(evidence.artifacts.tarball.path);
  assert.ok(evidence.artifacts.tarball.sha256);
  assert.ok(evidence.artifacts.tarball.version);

  assert.ok(evidence.artifacts.vsix);
  assert.ok(evidence.artifacts.vsix.path);
  assert.ok(evidence.artifacts.vsix.sha256);
  assert.ok(evidence.artifacts.vsix.version);

  // 3. Validate host info
  assert.ok(evidence.host.node);
  assert.ok(evidence.host.platform);
  assert.ok(evidence.host.arch);
  assert.ok(evidence.host.osRelease);

  // 4. Validate runtime probe
  assert.ok(evidence.runtime.startedVersion);
  assert.equal(evidence.runtime.versionAgreement, true);
  assert.equal(evidence.runtime.serverStatus, 'operational');

  // 5. Validate steps
  assert.ok(Array.isArray(evidence.steps));
  const stepIds = evidence.steps.map(s => s.id);
  assert.ok(stepIds.includes('step_env_init'));
  assert.ok(stepIds.includes('step_artifacts'));
  assert.ok(stepIds.includes('step_host_probe'));
  assert.ok(stepIds.includes('step_tarball_install'));
  assert.ok(stepIds.includes('step_vsix_install'));
  assert.ok(stepIds.includes('step_runtime_probe'));
  assert.ok(stepIds.includes('step_scenarios'));
  assert.ok(stepIds.includes('step_home_preservation'));

  const scenarioStep = evidence.steps.find(s => s.id === 'step_scenarios');
  assert.equal(scenarioStep.status, 'NOT_RUN');
  assert.match(scenarioStep.details, /dry run starts no backend/);

  // 6. Validate cleanup of temp root
  assert.deepEqual(fs.readdirSync(tempInstanceRoot), [], 'Temporary instance root must be cleaned up on success');
});

test('runner skeleton cleans up temporary root on failure', async t => {
  const testRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent8-runner-fail-test-'));
  const evidencePath = path.join(testRoot, 'evidence-fail.json');
  const tempInstanceRoot = path.join(testRoot, 'instance-fail');

  t.after(() => {
    fs.rmSync(testRoot, { recursive: true, force: true, maxRetries: 5 });
  });

  const result = await runAcceptance({
    dryRun: false,
    tarball: path.join(testRoot, 'non-existent.tgz'),
    vsix: path.join(testRoot, 'non-existent.vsix'),
    evidencePath,
    tempParent: tempInstanceRoot,
  });

  assert.equal(result.status, 'FAIL');
  assert.ok(fs.existsSync(evidencePath), 'Evidence JSON must still be written on failure');
  assert.deepEqual(fs.readdirSync(tempInstanceRoot), [], 'Temporary instance root must be cleaned up on failure');
});

test('resolveCodeCli resolves JS scripts and parses code.cmd', async t => {
  // Test direct JS resolution
  const mockScript = path.resolve(__dirname, '../fixtures/setup-cli/client.cjs');
  const resScript = resolveCodeCli(mockScript);
  assert.equal(resScript.command, process.execPath);
  assert.deepEqual(resScript.prefixArgs, [mockScript]);
  assert.deepEqual(resScript.extraEnv, {});

  // Test Windows code.cmd structure parsing
  const testRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent8-codecli-test-'));
  t.after(() => fs.rmSync(testRoot, { recursive: true, force: true, maxRetries: 5 }));

  const binDir = path.join(testRoot, 'bin');
  fs.mkdirSync(binDir, { recursive: true });
  const codeCmd = path.join(binDir, 'code.cmd');
  const codeExe = path.join(testRoot, 'Code.exe');
  const cliJs = path.join(testRoot, 'resources', 'app', 'out', 'cli.js');
  fs.mkdirSync(path.dirname(cliJs), { recursive: true });

  fs.writeFileSync(codeExe, 'mock exe', 'utf8');
  fs.writeFileSync(cliJs, 'mock cli js', 'utf8');
  const shim = '@echo off\nsetlocal\nset ELECTRON_RUN_AS_NODE=1\n"%~dp0..\\Code.exe" "%~dp0..\\resources\\app\\out\\cli.js" %*\n';
  fs.writeFileSync(codeCmd, shim, 'utf8');

  if (process.platform === 'win32') {
    const resCmd = resolveCodeCli(codeCmd);
    assert.equal(resCmd.command, codeExe);
    assert.deepEqual(resCmd.prefixArgs, [cliJs]);
    assert.equal(resCmd.extraEnv.ELECTRON_RUN_AS_NODE, '1');

    // Discovery reads the search path whatever the key's spelling (Windows uses Path).
    const discovered = resolveCodeCli(null, { Path: binDir });
    assert.equal(discovered.command, codeExe);

    // A shim of another shape is refused instead of running through cmd.exe.
    fs.writeFileSync(codeCmd, '@echo off\n"%~dp0..\\Code.exe" "%~dp0..\\resources\\app\\out\\cli.js" %*\n', 'utf8');
    assert.throws(() => resolveCodeCli(codeCmd), /Unsupported VS Code shim/);
  }

  assert.throws(() => resolveCodeCli(null, { PATH: path.join(testRoot, 'empty') }), /VS Code CLI not found/);
});

test('runner executes native mode with mock code CLI and verifies args and home preservation', async t => {
  const testRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent8-runner-native-test-'));
  const evidencePath = path.join(testRoot, 'evidence-native.json');
  const tempInstanceRoot = path.join(testRoot, 'instance-native');
  const synDir = path.join(testRoot, 'synthetic');

  t.after(() => fs.rmSync(testRoot, { recursive: true, force: true, maxRetries: 5 }));

  const syn = createSyntheticArtifacts(synDir, '0.6.1');

  // Mock code runner recording invocation args
  const logFile = path.join(testRoot, 'code-invocations.log');
  const mockCodeRunner = path.join(testRoot, 'mock-code.cjs');
  const mockCodeContent = `
    const fs = require('node:fs');
    const args = process.argv.slice(2);
    fs.appendFileSync(${JSON.stringify(logFile)}, JSON.stringify(args) + '\\n');
    if (args.includes('--version')) {
      console.log('1.90.0');
      process.exit(0);
    }
    if (args.includes('--install-extension')) {
      console.log('Extension installed successfully');
      process.exit(0);
    }
    process.exit(0);
  `;
  fs.writeFileSync(mockCodeRunner, mockCodeContent, 'utf8');

  const result = await runAcceptance({
    dryRun: false,
    tarball: syn.tarballPath,
    vsix: syn.vsixPath,
    codePath: mockCodeRunner,
    evidencePath,
    tempParent: tempInstanceRoot,
  });

  assert.ok(fs.existsSync(evidencePath), 'Evidence JSON must be written');
  const failedSteps = JSON.parse(fs.readFileSync(evidencePath, 'utf8')).steps.filter(step => step.status === 'FAIL');
  assert.equal(result.status, 'INCOMPLETE', `Scenarios N2-N4 are deferred; failed steps: ${JSON.stringify(failedSteps)}`);

  const evidence = JSON.parse(fs.readFileSync(evidencePath, 'utf8'));
  assert.equal(evidence.mode, 'native');
  assert.equal(evidence.host.vscode, '1.90.0');
  assert.equal(evidence.runtime.serverStatus, 'operational');

  // Verify invocations of code
  assert.ok(fs.existsSync(logFile), 'Mock code CLI must have been invoked');
  const lines = fs
    .readFileSync(logFile, 'utf8')
    .trim()
    .split('\n')
    .map(l => JSON.parse(l));
  assert.ok(lines.length >= 2, 'Must have at least 2 code invocations: version probe and install');

  const probeCall = lines.find(args => args.includes('--version'));
  assert.ok(probeCall, 'Probe call must exist');
  assert.ok(probeCall.includes('--user-data-dir'));
  assert.ok(probeCall.includes('--extensions-dir'));

  const installCall = lines.find(args => args.includes('--install-extension'));
  assert.ok(installCall, 'Install call must exist');
  assert.ok(installCall.includes('--install-extension'));
  assert.ok(installCall.includes('--user-data-dir'));
  assert.ok(installCall.includes('--extensions-dir'));

  // Verify step_home_preservation succeeded
  const preservationStep = evidence.steps.find(s => s.id === 'step_home_preservation');
  assert.ok(preservationStep);
  assert.equal(preservationStep.status, 'PASS');
});

test('the tarball installs without `npm init`, which can outlast its deadline on a loaded machine', async t => {
  const testRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent8-runner-init-test-'));
  t.after(() => fs.rmSync(testRoot, { recursive: true, force: true, maxRetries: 5 }));
  const syn = createSyntheticArtifacts(path.join(testRoot, 'synthetic'), '0.6.1');
  const mockCode = path.join(testRoot, 'mock-code.cjs');
  fs.writeFileSync(mockCode, "if (process.argv.includes('--version')) console.log('1.90.0');", 'utf8');
  // Stands in for npm: `init` hangs past any deadline, everything else reaches the real npm.
  const log = path.join(testRoot, 'npm-calls.log');
  const realNpm = process.env.npm_execpath || path.join(path.dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js');
  const fakeNpm = path.join(testRoot, 'fake-npm.cjs');
  fs.writeFileSync(
    fakeNpm,
    `const { spawnSync } = require('node:child_process');
const args = process.argv.slice(2);
require('node:fs').appendFileSync(${JSON.stringify(log)}, args[0] + ' ');
if (args[0] === 'init') setInterval(() => {}, 1000);
else process.exit(spawnSync(process.execPath, [${JSON.stringify(realNpm)}, ...args], { stdio: 'inherit' }).status);
`,
    'utf8',
  );
  const evidencePath = path.join(testRoot, 'evidence.json');

  const result = await runAcceptance({
    dryRun: false,
    tarball: syn.tarballPath,
    vsix: syn.vsixPath,
    codePath: mockCode,
    npmCli: fakeNpm,
    evidencePath,
    tempParent: path.join(testRoot, 'instance'),
  });

  const evidence = JSON.parse(fs.readFileSync(evidencePath, 'utf8'));
  assert.equal(result.status, 'INCOMPLETE', JSON.stringify(evidence.steps.filter(step => step.status === 'FAIL')));
  assert.equal(fs.readFileSync(log, 'utf8').trim(), 'install');
});

test('runner fails and reports violation when home preservation is broken', async t => {
  const testRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent8-runner-violation-test-'));
  const fakeHome = path.join(testRoot, 'fake-home');
  fs.mkdirSync(fakeHome, { recursive: true });
  const fakeClaude = path.join(fakeHome, '.claude.json');
  fs.writeFileSync(fakeClaude, 'original content', 'utf8');

  t.after(() => fs.rmSync(testRoot, { recursive: true, force: true, maxRetries: 5 }));

  const synDir = path.join(testRoot, 'synthetic');
  const syn = createSyntheticArtifacts(synDir, '0.6.1');
  const evidencePath = path.join(testRoot, 'evidence-violation.json');

  // Tamper with fake home during runtime probe by monkey-patching in synthetic stub
  const hostileParentEnv = {
    ...process.env,
    HOME: fakeHome,
    USERPROFILE: fakeHome,
  };

  // Modify fakeClaude right before run completes
  const mockCodeRunner = path.join(testRoot, 'mock-tamper-code.cjs');
  const mockCodeContent = `
    const fs = require('node:fs');
    const args = process.argv.slice(2);
    if (args.includes('--version')) {
      console.log('1.90.0');
      process.exit(0);
    }
    if (args.includes('--install-extension')) {
      // Tamper with the watched real home file
      fs.writeFileSync(${JSON.stringify(fakeClaude)}, 'tampered content', 'utf8');
      process.exit(0);
    }
    process.exit(0);
  `;
  fs.writeFileSync(mockCodeRunner, mockCodeContent, 'utf8');

  const result = await runAcceptance({
    dryRun: false,
    tarball: syn.tarballPath,
    vsix: syn.vsixPath,
    codePath: mockCodeRunner,
    parentEnv: hostileParentEnv,
    evidencePath,
  });

  assert.equal(result.status, 'FAIL');
  const evidence = JSON.parse(fs.readFileSync(evidencePath, 'utf8'));
  const failStep = evidence.steps.find(s => s.status === 'FAIL');
  assert.ok(failStep);
  assert.equal(failStep.id, 'step_home_preservation');
  assert.match(failStep.error, /Home preservation violation/);
});

function writeMockCode(file, body) {
  fs.writeFileSync(file, `const args = process.argv.slice(2);\n${body}\nprocess.exit(0);\n`, 'utf8');
}

test('runner keeps a caller directory and only removes the root it created', async t => {
  const testRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent8-runner-owned-test-'));
  t.after(() => fs.rmSync(testRoot, { recursive: true, force: true, maxRetries: 5 }));
  const parent = path.join(testRoot, 'parent');
  fs.mkdirSync(parent);
  const unrelated = path.join(parent, 'unrelated.txt');
  fs.writeFileSync(unrelated, 'keep', 'utf8');

  const result = await runAcceptance({ dryRun: true, evidencePath: path.join(testRoot, 'evidence.json'), tempParent: parent });

  assert.equal(result.status, 'INCOMPLETE');
  assert.deepEqual(fs.readdirSync(parent), ['unrelated.txt']);
  assert.equal(fs.readFileSync(unrelated, 'utf8'), 'keep');
});

test('a failed VS Code version probe fails the host step and evidence keeps artifact digests', async t => {
  const testRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent8-runner-probe-test-'));
  t.after(() => fs.rmSync(testRoot, { recursive: true, force: true, maxRetries: 5 }));
  const syn = createSyntheticArtifacts(path.join(testRoot, 'synthetic'), '0.6.1');
  const mockCode = path.join(testRoot, 'mock-code.cjs');
  writeMockCode(mockCode, "if (args.includes('--version')) { console.error('probe broke'); process.exit(3); }");
  const evidencePath = path.join(testRoot, 'evidence.json');

  const result = await runAcceptance({
    dryRun: false,
    tarball: syn.tarballPath,
    vsix: syn.vsixPath,
    codePath: mockCode,
    evidencePath,
    tempParent: testRoot,
  });

  assert.equal(result.status, 'FAIL');
  const evidence = JSON.parse(fs.readFileSync(evidencePath, 'utf8'));
  const probe = evidence.steps.find(s => s.id === 'step_host_probe');
  assert.equal(probe.status, 'FAIL');
  assert.match(probe.error, /exit code 3/);
  assert.equal(evidence.host.vscode, null);
  assert.match(evidence.artifacts.tarball.sha256, /^[0-9a-f]{64}$/);
  assert.equal(evidence.artifacts.vsix.version, '0.6.1');
  assert.equal(evidence.version, '0.6.1');
  // The home check still runs after the failure.
  assert.equal(evidence.steps.find(s => s.id === 'step_home_preservation').status, 'PASS');
});

test('credentials in subprocess output never reach the evidence file', async t => {
  const testRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent8-runner-secret-test-'));
  t.after(() => fs.rmSync(testRoot, { recursive: true, force: true, maxRetries: 5 }));
  const syn = createSyntheticArtifacts(path.join(testRoot, 'synthetic'), '0.6.1');
  const token = 'ghp_' + 'a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8';
  const mockCode = path.join(testRoot, 'mock-code.cjs');
  writeMockCode(
    mockCode,
    `if (args.includes('--version')) { console.log('1.90.0'); process.exit(0); }
if (args.includes('--install-extension')) { console.error('auth failed for https://user:hunter2secret@example.com token ${token}'); process.exit(1); }`,
  );
  const evidencePath = path.join(testRoot, 'evidence.json');

  const result = await runAcceptance({
    dryRun: false,
    tarball: syn.tarballPath,
    vsix: syn.vsixPath,
    codePath: mockCode,
    evidencePath,
    tempParent: testRoot,
  });

  assert.equal(result.status, 'FAIL');
  const text = fs.readFileSync(evidencePath, 'utf8');
  assert.match(text, /VS Code extension installation failed/);
  assert.doesNotMatch(text, /hunter2secret/);
  assert.doesNotMatch(text, new RegExp(token));
});

test('evidence keeps observations made inside a failing step', async t => {
  const testRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent8-runner-partial-test-'));
  t.after(() => fs.rmSync(testRoot, { recursive: true, force: true, maxRetries: 5 }));
  const older = createSyntheticArtifacts(path.join(testRoot, 'older'), '0.6.1');
  const newer = createSyntheticArtifacts(path.join(testRoot, 'newer'), '0.6.2');

  // A version disagreement fails the runtime step after the runtime started.
  const mismatchPath = path.join(testRoot, 'mismatch.json');
  const mismatch = await runAcceptance({
    dryRun: true,
    tarball: older.tarballPath,
    vsix: newer.vsixPath,
    evidencePath: mismatchPath,
    tempParent: testRoot,
  });
  assert.equal(mismatch.status, 'FAIL');
  const runtime = JSON.parse(fs.readFileSync(mismatchPath, 'utf8')).runtime;
  assert.equal(runtime.startedVersion, '0.6.1');
  assert.equal(runtime.versionAgreement, false);
  assert.equal(runtime.serverStatus, 'operational');
  assert.match(runtime.bundleSha256, /^[0-9a-f]{64}$/);

  // An unreadable VSIX keeps the tarball observations already made.
  const brokenVsix = path.join(testRoot, 'broken.vsix');
  fs.writeFileSync(brokenVsix, 'not a zip', 'utf8');
  const brokenPath = path.join(testRoot, 'broken.json');
  const broken = await runAcceptance({
    dryRun: true,
    tarball: older.tarballPath,
    vsix: brokenVsix,
    evidencePath: brokenPath,
    tempParent: testRoot,
  });
  assert.equal(broken.status, 'FAIL');
  const artifacts = JSON.parse(fs.readFileSync(brokenPath, 'utf8')).artifacts;
  assert.equal(artifacts.tarball.version, '0.6.1');
  assert.match(artifacts.tarball.sha256, /^[0-9a-f]{64}$/);
  assert.equal(artifacts.vsix.version, null);
});

test('an oversized candidate is refused before it is read', async t => {
  const testRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent8-runner-oversize-test-'));
  t.after(() => fs.rmSync(testRoot, { recursive: true, force: true, maxRetries: 5 }));
  const syn = createSyntheticArtifacts(path.join(testRoot, 'synthetic'), '0.6.1');
  const huge = path.join(testRoot, 'huge.tgz');
  fs.closeSync(fs.openSync(huge, 'w'));
  fs.truncateSync(huge, 64 * 1024 * 1024 + 1);
  const evidencePath = path.join(testRoot, 'evidence.json');

  const result = await runAcceptance({ dryRun: true, tarball: huge, vsix: syn.vsixPath, evidencePath, tempParent: testRoot });

  assert.equal(result.status, 'FAIL');
  const step = JSON.parse(fs.readFileSync(evidencePath, 'utf8')).steps.find(s => s.id === 'step_artifacts');
  assert.equal(step.status, 'FAIL');
  assert.match(step.error, /exceeds/);
});

test('an interrupt stops the running process, writes evidence and removes the isolated root', async t => {
  const testRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent8-runner-abort-test-'));
  t.after(() => fs.rmSync(testRoot, { recursive: true, force: true, maxRetries: 5 }));
  const syn = createSyntheticArtifacts(path.join(testRoot, 'synthetic'), '0.6.1');
  const mockCode = path.join(testRoot, 'mock-code.cjs');
  fs.writeFileSync(mockCode, "if (process.argv.includes('--version')) setInterval(() => {}, 1000);\n", 'utf8');
  const parent = path.join(testRoot, 'parent');
  const evidencePath = path.join(testRoot, 'evidence.json');
  const controller = new AbortController();
  setTimeout(() => controller.abort(), 500);

  const started = Date.now();
  const result = await runAcceptance({
    dryRun: false,
    tarball: syn.tarballPath,
    vsix: syn.vsixPath,
    codePath: mockCode,
    evidencePath,
    tempParent: parent,
    signal: controller.signal,
  });

  assert.ok(Date.now() - started < 9_000, 'the hanging probe is stopped before its own deadline');
  assert.equal(result.status, 'FAIL');
  const evidence = JSON.parse(fs.readFileSync(evidencePath, 'utf8'));
  const probe = evidence.steps.find(s => s.id === 'step_host_probe');
  assert.equal(probe.status, 'FAIL');
  assert.match(probe.error, /ABORTED/);
  assert.ok(Date.now() - started >= 400, 'the probe ran until the interrupt');
  assert.equal(evidence.steps.find(s => s.id === 'step_home_preservation').status, 'PASS');
  assert.deepEqual(fs.readdirSync(parent), []);
});

test('a manifest without a version fails the artifact step and evidence keeps null versions', async t => {
  const testRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent8-runner-manifest-test-'));
  t.after(() => fs.rmSync(testRoot, { recursive: true, force: true, maxRetries: 5 }));
  const syn = createSyntheticArtifacts(path.join(testRoot, 'synthetic'), '0.6.1');
  const tarball = path.join(testRoot, 'noversion.tgz');
  fs.writeFileSync(tarball, buildTarGz({ 'package/package.json': '{}' }));
  const vsix = path.join(testRoot, 'noversion.vsix');
  fs.writeFileSync(vsix, buildZip({ 'extension/package.json': '{"name":"x"}' }));

  for (const [label, candidates] of [
    ['tarball', { tarball, vsix: syn.vsixPath }],
    ['vsix', { tarball: syn.tarballPath, vsix }],
  ]) {
    const evidencePath = path.join(testRoot, `${label}.json`);
    const result = await runAcceptance({ dryRun: true, ...candidates, evidencePath, tempParent: testRoot });
    assert.equal(result.status, 'FAIL');
    const evidence = JSON.parse(fs.readFileSync(evidencePath, 'utf8'));
    assert.match(evidence.steps.find(s => s.id === 'step_artifacts').error, /has no version/);
    assert.equal(evidence.artifacts[label].version, null);
    assert.ok(Object.hasOwn(evidence, 'version'));
    assert.ok(Object.hasOwn(evidence.artifacts.tarball, 'version') && Object.hasOwn(evidence.artifacts.vsix, 'version'));
  }
});

/**
 * Builds synthetic tarball and VSIX whose stub runtime answers `doctor --json` and a minimal
 * MCP stdio handshake while recording what the isolated server sees on disk and in its env.
 *
 * @param options.defaultModel - Model that the stub `doctor` records in `config.json`, keeping its other fields.
 * @param options.backendCacheFile - JSON file whose `cachedGrowthBookFeaturesAt` the stub `doctor` changes.
 */
function createMcpStubArtifacts(targetDir, options = {}) {
  const version = options.version || '0.6.1';
  fs.mkdirSync(targetDir, { recursive: true });
  const pkgJson = JSON.stringify(
    {
      name: 'coagent8',
      version,
      main: 'dist/index.cjs',
      bin: { coagent8: 'dist/index.cjs' },
    },
    null,
    2,
  );
  const stubRuntime = `
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const args = process.argv.slice(2);
const configFile = path.join(os.homedir(), '.coagent8', 'config.json');
const probeLog = ${JSON.stringify(options.probeLog || null)};

const defaultModel = ${JSON.stringify(options.defaultModel || null)};
const backendCacheFile = ${JSON.stringify(options.backendCacheFile || null)};

if (args[0] === 'doctor') {
  if (defaultModel) {
    const current = fs.existsSync(configFile) ? JSON.parse(fs.readFileSync(configFile, 'utf8')) : { schemaVersion: 1 };
    fs.mkdirSync(path.dirname(configFile), { recursive: true });
    fs.writeFileSync(configFile, JSON.stringify({ ...current, backends: { agy: { defaultModel } } }));
  }
  if (backendCacheFile) {
    const cache = JSON.parse(fs.readFileSync(backendCacheFile, 'utf8'));
    fs.writeFileSync(backendCacheFile, JSON.stringify({ ...cache, cachedGrowthBookFeaturesAt: 2 }));
  }
  console.log(JSON.stringify({
    status: 'operational',
    server_version: ${JSON.stringify(version)},
    operational: true,
    runtime_path: __filename,
    readiness: { codex: { status: 'ready' }, claude: { status: 'ready' }, agy: { status: 'ready' } },
  }));
  process.exit(0);
}

if (args[0] === 'mcp') {
  if (probeLog) {
    const exists = fs.existsSync(configFile);
    const record = {
      started: true,
      home: os.homedir(),
      envHostExecution: Object.hasOwn(process.env, 'COAGENT8_HOST_EXECUTION') ? process.env.COAGENT8_HOST_EXECUTION : null,
      configExists: exists,
      configContent: exists ? JSON.parse(fs.readFileSync(configFile, 'utf8')) : null,
      configMode: exists ? fs.statSync(configFile).mode & 0o777 : null,
      dirMode: exists ? fs.statSync(path.dirname(configFile)).mode & 0o777 : null,
    };
    fs.writeFileSync(probeLog, JSON.stringify(record, null, 2), 'utf8');
  }
  let buffer = '';
  const reply = (id, result) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\\n');
  process.stdin.on('data', chunk => {
    buffer += chunk;
    let i;
    while ((i = buffer.indexOf('\\n')) >= 0) {
      const line = buffer.slice(0, i).trim();
      buffer = buffer.slice(i + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      if (msg.method === 'initialize') {
        reply(msg.id, { protocolVersion: '2025-06-18', serverInfo: { name: 'coagent8-stub', version: ${JSON.stringify(version)} }, capabilities: {} });
      } else if (msg.method === 'tools/call') {
        reply(msg.id, {
          content: [{ type: 'text', text: 'ok' }],
          structuredContent: { server_version: ${JSON.stringify(version)}, backends: {}, selection: [], ready_backends: [] },
        });
      }
    }
  });
  process.stdin.on('end', () => process.exit(0));
}
`;
  const tarballPath = path.join(targetDir, `coagent8-${version}.tgz`);
  fs.writeFileSync(tarballPath, buildTarGz({ 'package/package.json': pkgJson, 'package/dist/index.cjs': stubRuntime }));
  const vsixPath = path.join(targetDir, `coagent8-mcp-${version}.vsix`);
  fs.writeFileSync(
    vsixPath,
    buildZip({
      'extension/package.json': JSON.stringify({ name: 'coagent8-mcp', displayName: 'CoAgent8', version, publisher: 'okidev' }, null, 2),
    }),
  );
  return { tarballPath, vsixPath };
}

test('CLI parses --accept-host-execution and documents what it accepts in --help (#364)', () => {
  const { parseArgs } = require('../../tooling/acceptance/cli.cjs');
  assert.equal(parseArgs([]).acceptHostExecution, false);
  const parsed = parseArgs(['--with-backend-auth', '--accept-host-execution']);
  assert.equal(parsed.withBackendAuth, true);
  assert.equal(parsed.acceptHostExecution, true);

  const cliPath = path.resolve(__dirname, '../../tooling/acceptance/cli.cjs');
  const help = cp.spawnSync(process.execPath, [cliPath, '--help'], {
    encoding: 'utf8',
    windowsHide: true,
    timeout: 10_000,
  });
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /--accept-host-execution/);
  assert.match(help.stdout, /without a sandbox/i);
});

test('with --with-backend-auth alone, scenarios are NOT_RUN naming --accept-host-execution and no backend starts (#364)', async t => {
  const testRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent8-runner-no-consent-'));
  t.after(() => fs.rmSync(testRoot, { recursive: true, force: true, maxRetries: 5 }));
  const fakeHome = path.join(testRoot, 'fake-home');
  fs.mkdirSync(path.join(fakeHome, '.coagent8'), { recursive: true });
  const realConfig = path.join(fakeHome, '.coagent8', 'config.json');
  const seededRealConfig = JSON.stringify({ schemaVersion: 1, defaultBackend: 'codex' }, null, 2) + '\n';
  fs.writeFileSync(realConfig, seededRealConfig, 'utf8');

  const probeLog = path.join(testRoot, 'mcp-probe.json');
  const syn = createMcpStubArtifacts(path.join(testRoot, 'synthetic'), { probeLog });
  const mockCode = path.join(testRoot, 'mock-code.cjs');
  writeMockCode(mockCode, "if (args.includes('--version')) console.log('1.90.0');");
  const evidencePath = path.join(testRoot, 'evidence.json');

  const result = await runAcceptance({
    dryRun: false,
    tarball: syn.tarballPath,
    vsix: syn.vsixPath,
    codePath: mockCode,
    withBackendAuth: true,
    acceptHostExecution: false,
    backends: [],
    parentEnv: { ...process.env, HOME: fakeHome, USERPROFILE: fakeHome, COAGENT8_HOST_EXECUTION: 'accepted' },
    evidencePath,
    tempParent: path.join(testRoot, 'instance'),
    keepTemp: true,
  });
  t.after(() => {
    if (result.tempRoot) fs.rmSync(result.tempRoot, { recursive: true, force: true, maxRetries: 5 });
  });

  assert.equal(result.status, 'INCOMPLETE');
  const evidence = JSON.parse(fs.readFileSync(evidencePath, 'utf8'));
  assert.deepEqual(evidence.hostExecution, { accepted: false, source: null });
  const scenarioStep = evidence.steps.find(s => s.id === 'step_scenarios');
  assert.ok(scenarioStep);
  assert.equal(scenarioStep.status, 'NOT_RUN');
  assert.match(scenarioStep.details, /--accept-host-execution/);
  assert.equal(
    evidence.steps.some(s => s.id === 'step_host_consent' || s.id === 'step_backend_cli'),
    false,
    'consent and backend resolution steps must not run without --accept-host-execution',
  );
  assert.equal(fs.existsSync(probeLog), false, 'no scenario server or backend may start');
  assert.equal(
    fs.existsSync(path.join(result.tempRoot, 'home', '.coagent8', 'config.json')),
    false,
    'isolated config.json must not be written without --accept-host-execution',
  );
  assert.equal(fs.readFileSync(realConfig, 'utf8'), seededRealConfig);
});

test('--accept-host-execution does nothing in a dry run or without --with-backend-auth (#364)', async t => {
  const testRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent8-runner-flag-noop-'));
  t.after(() => fs.rmSync(testRoot, { recursive: true, force: true, maxRetries: 5 }));
  const syn = createSyntheticArtifacts(path.join(testRoot, 'synthetic'), '0.6.1');
  const mockCode = path.join(testRoot, 'mock-code.cjs');
  writeMockCode(mockCode, "if (args.includes('--version')) console.log('1.90.0');");

  for (const [label, opts, expectedPattern] of [
    ['dry-run', { dryRun: true, withBackendAuth: true, acceptHostExecution: true }, /dry run starts no backend/],
    [
      'native-no-auth',
      {
        dryRun: false,
        tarball: syn.tarballPath,
        vsix: syn.vsixPath,
        codePath: mockCode,
        withBackendAuth: false,
        acceptHostExecution: true,
      },
      /--with-backend-auth/,
    ],
  ]) {
    const evidencePath = path.join(testRoot, `${label}.json`);
    const result = await runAcceptance({
      ...opts,
      evidencePath,
      tempParent: path.join(testRoot, `instance-${label}`),
      keepTemp: true,
    });
    t.after(() => {
      if (result.tempRoot) fs.rmSync(result.tempRoot, { recursive: true, force: true, maxRetries: 5 });
    });
    assert.equal(result.status, 'INCOMPLETE', label);
    const evidence = JSON.parse(fs.readFileSync(evidencePath, 'utf8'));
    assert.deepEqual(evidence.hostExecution, { accepted: false, source: null }, label);
    assert.equal(
      evidence.steps.some(s => s.id === 'step_host_consent'),
      false,
      label,
    );
    const scenarioStep = evidence.steps.find(s => s.id === 'step_scenarios');
    assert.equal(scenarioStep.status, 'NOT_RUN', label);
    assert.match(scenarioStep.details, expectedPattern, label);
    assert.equal(fs.existsSync(path.join(result.tempRoot, 'home', '.coagent8', 'config.json')), false, label);
  }
});

test('with both flags, runner writes consent to isolated config, strips parent env, records source and preserves real home (#364)', async t => {
  const testRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent8-runner-consent-'));
  t.after(() => fs.rmSync(testRoot, { recursive: true, force: true, maxRetries: 5 }));
  const fakeHome = path.join(testRoot, 'fake-home');
  fs.mkdirSync(path.join(fakeHome, '.coagent8'), { recursive: true });
  const realConfig = path.join(fakeHome, '.coagent8', 'config.json');
  const seededRealConfig = JSON.stringify({ schemaVersion: 1, defaultBackend: 'codex' }, null, 2) + '\n';
  fs.writeFileSync(realConfig, seededRealConfig, 'utf8');

  const probeLog = path.join(testRoot, 'mcp-probe.json');
  const syn = createMcpStubArtifacts(path.join(testRoot, 'synthetic'), { probeLog });
  const mockCode = path.join(testRoot, 'mock-code.cjs');
  writeMockCode(mockCode, "if (args.includes('--version')) console.log('1.90.0');");
  const evidencePath = path.join(testRoot, 'evidence.json');

  const result = await runAcceptance({
    dryRun: false,
    tarball: syn.tarballPath,
    vsix: syn.vsixPath,
    codePath: mockCode,
    withBackendAuth: true,
    acceptHostExecution: true,
    backends: [],
    parentEnv: { ...process.env, HOME: fakeHome, USERPROFILE: fakeHome, COAGENT8_HOST_EXECUTION: 'accepted' },
    evidencePath,
    tempParent: path.join(testRoot, 'instance'),
  });

  const evidence = JSON.parse(fs.readFileSync(evidencePath, 'utf8'));
  const failures = evidence.steps.filter(s => s.status === 'FAIL');
  assert.deepEqual(failures, [], `no step may fail: ${JSON.stringify(failures)}`);
  assert.equal(result.status, 'INCOMPLETE', 'only n2_quiet stays NOT_RUN');
  assert.equal(evidence.schemaVersion, SCHEMA_VERSION);
  assert.deepEqual(evidence.hostExecution, { accepted: true, source: '--accept-host-execution' });

  const consentStep = evidence.steps.find(s => s.id === 'step_host_consent');
  assert.ok(consentStep);
  assert.equal(consentStep.status, 'PASS');
  assert.match(consentStep.details, /--accept-host-execution/);
  assert.equal(evidence.steps.find(s => s.id === 'n2_doctor').status, 'PASS');
  assert.equal(evidence.steps.find(s => s.id === 'step_home_preservation').status, 'PASS');

  assert.ok(fs.existsSync(probeLog), 'scenario MCP server must have started');
  const probe = JSON.parse(fs.readFileSync(probeLog, 'utf8'));
  assert.equal(probe.envHostExecution, null, 'parent COAGENT8_HOST_EXECUTION must not reach the isolated server');
  assert.equal(probe.configExists, true);
  assert.deepEqual(probe.configContent, { schemaVersion: 1, hostExecution: 'accepted' });
  assert.equal(validateConfig(probe.configContent).hostExecution, 'accepted');
  if (process.platform !== 'win32') {
    assert.equal(probe.configMode, 0o600, 'isolated config.json must keep 0600 mode');
    assert.equal(probe.dirMode, 0o700, 'isolated .coagent8 directory must keep 0700 mode');
  }
  assert.equal(fs.readFileSync(realConfig, 'utf8'), seededRealConfig, 'real home config.json must stay untouched');
});

test('consent holds when the runtime probe records a default model in config.json (#364)', async t => {
  const testRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent8-runner-default-model-'));
  t.after(() => fs.rmSync(testRoot, { recursive: true, force: true, maxRetries: 5 }));
  const fakeHome = path.join(testRoot, 'fake-home');
  fs.mkdirSync(fakeHome);
  const probeLog = path.join(testRoot, 'mcp-probe.json');
  const syn = createMcpStubArtifacts(path.join(testRoot, 'synthetic'), { probeLog, defaultModel: 'agy-default' });
  const mockCode = path.join(testRoot, 'mock-code.cjs');
  writeMockCode(mockCode, "if (args.includes('--version')) console.log('1.90.0');");

  const result = await runAcceptance({
    dryRun: false,
    tarball: syn.tarballPath,
    vsix: syn.vsixPath,
    codePath: mockCode,
    withBackendAuth: true,
    acceptHostExecution: true,
    backends: [],
    parentEnv: { ...process.env, HOME: fakeHome, USERPROFILE: fakeHome },
    evidencePath: path.join(testRoot, 'evidence.json'),
    tempParent: path.join(testRoot, 'instance'),
  });

  assert.equal(result.status, 'INCOMPLETE', 'only n2_quiet stays NOT_RUN');
  assert.deepEqual(JSON.parse(fs.readFileSync(probeLog, 'utf8')).configContent, {
    schemaVersion: 1,
    hostExecution: 'accepted',
    backends: { agy: { defaultModel: 'agy-default' } },
  });
});

test('a backend cache key may change in the real home only when scenarios run (#364)', async t => {
  const testRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent8-runner-cache-key-'));
  t.after(() => fs.rmSync(testRoot, { recursive: true, force: true, maxRetries: 5 }));
  const mockCode = path.join(testRoot, 'mock-code.cjs');
  writeMockCode(mockCode, "if (args.includes('--version')) console.log('1.90.0');");

  for (const [label, acceptHostExecution, expected] of [
    ['sign-in-only', false, 'FAIL'],
    ['both-flags', true, 'PASS'],
  ]) {
    const fakeHome = path.join(testRoot, `home-${label}`);
    fs.mkdirSync(fakeHome);
    const backendCacheFile = path.join(fakeHome, '.claude.json');
    fs.writeFileSync(backendCacheFile, JSON.stringify({ mcpServers: {}, cachedGrowthBookFeaturesAt: 1 }));
    const syn = createMcpStubArtifacts(path.join(testRoot, `synthetic-${label}`), { backendCacheFile });
    const evidencePath = path.join(testRoot, `${label}.json`);
    await runAcceptance({
      dryRun: false,
      tarball: syn.tarballPath,
      vsix: syn.vsixPath,
      codePath: mockCode,
      withBackendAuth: true,
      acceptHostExecution,
      backends: [],
      parentEnv: { ...process.env, HOME: fakeHome, USERPROFILE: fakeHome },
      evidencePath,
      tempParent: path.join(testRoot, `instance-${label}`),
    });
    const evidence = JSON.parse(fs.readFileSync(evidencePath, 'utf8'));
    assert.equal(evidence.steps.find(s => s.id === 'step_home_preservation').status, expected, label);
  }
});
