const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { DEFAULT_TEST_TIMEOUT_MS, discoverTests, resolveTestTargets } = require('./helpers/discovery.cjs');
const { checkWindowsJobHelper } = require('./run.cjs');
const { awaitBeforeCallSettles } = require('./helpers/wait.cjs');
const DEFAULT_TIMEOUT_FLAG = `--test-timeout=${DEFAULT_TEST_TIMEOUT_MS}`;

test('portable discovery supports nested tests, excludes executable fixtures/reports, and fails when empty', t => {
  let dir;
  try {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent8-discovery-'));
  } catch (err) {
    const code = err && err.code;
    if (code === 'EPERM' || code === 'EACCES' || code === 'EROFS') {
      t.skip('Temporary directory creation restricted by read-only sandbox');
      return;
    }
    throw err;
  }
  t.after(() => {
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  });
  assert.throws(() => discoverTests(dir), /No.*discovered/);
  for (const name of [
    'nested/real.test.js',
    'fixtures/fixture.test.js',
    'helpers/helper.test.js',
    'consumer/smoke.test.js',
    'artifacts/report.test.js',
    'other.js',
  ]) {
    const file = path.join(dir, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, '');
  }
  assert.deepEqual(discoverTests(dir), [path.join(dir, 'nested/real.test.js')]);
});

test('resolveTestTargets falls back to discoverTests when no test files are specified', () => {
  const root = path.resolve(__dirname, '..');
  const result = resolveTestTargets([], root);
  assert.deepEqual(result.flags, ['--test-concurrency=2', DEFAULT_TIMEOUT_FLAG]);
  assert.ok(result.testFiles.length > 0);
  assert.ok(result.testFiles.includes(path.normalize(path.resolve(__dirname, 'discovery.test.js'))));
});

test('resolveTestTargets filters down to explicitly passed test files with path normalization', () => {
  const root = path.resolve(__dirname, '..');
  const target = 'tests/discovery.test.js';
  const result = resolveTestTargets([target], root);
  assert.deepEqual(result.flags, ['--test-concurrency=2', DEFAULT_TIMEOUT_FLAG]);
  assert.deepEqual(result.testFiles, [path.normalize(path.resolve(root, target))]);

  // Also resolves when passed without tests/ prefix
  const resultWithoutPrefix = resolveTestTargets(['discovery.test.js'], root);
  assert.deepEqual(resultWithoutPrefix.testFiles, [path.normalize(path.resolve(__dirname, 'discovery.test.js'))]);
});

test('resolveTestTargets respects CLI concurrency, timeout overrides and options parsing', () => {
  const root = path.resolve(__dirname, '..');
  const result = resolveTestTargets(['--test-concurrency=4', '--test-name-pattern=portable', 'tests/discovery.test.js'], root);
  assert.deepEqual(result.flags, [DEFAULT_TIMEOUT_FLAG, '--test-concurrency=4', '--test-name-pattern=portable']);
  assert.deepEqual(result.testFiles, [path.normalize(path.resolve(root, 'tests/discovery.test.js'))]);

  // Support separate argument for flag with value
  const resultSeparate = resolveTestTargets(['--test-concurrency', '1', 'tests/discovery.test.js'], root);
  assert.deepEqual(resultSeparate.flags, [DEFAULT_TIMEOUT_FLAG, '--test-concurrency', '1']);
  assert.deepEqual(resultSeparate.testFiles, [path.normalize(path.resolve(root, 'tests/discovery.test.js'))]);

  // Explicit --test-timeout overrides the default in both equals and separate-argument forms (#305)
  const resultTimeoutEq = resolveTestTargets(['--test-timeout=5000', 'tests/discovery.test.js'], root);
  assert.deepEqual(resultTimeoutEq.flags, ['--test-concurrency=2', '--test-timeout=5000']);
  assert.deepEqual(resultTimeoutEq.testFiles, [path.normalize(path.resolve(root, 'tests/discovery.test.js'))]);

  const resultTimeoutSep = resolveTestTargets(['--test-timeout', '5000', 'tests/discovery.test.js'], root);
  assert.deepEqual(resultTimeoutSep.flags, ['--test-concurrency=2', '--test-timeout', '5000']);
  assert.deepEqual(resultTimeoutSep.testFiles, [path.normalize(path.resolve(root, 'tests/discovery.test.js'))]);

  // Regressions: --test-skip-pattern and --test-shard must not treat values as test file paths
  const resultSkip = resolveTestTargets(['--test-skip-pattern', 'portable', 'tests/discovery.test.js'], root);
  assert.deepEqual(resultSkip.flags, ['--test-concurrency=2', DEFAULT_TIMEOUT_FLAG, '--test-skip-pattern', 'portable']);
  assert.deepEqual(resultSkip.testFiles, [path.normalize(path.resolve(root, 'tests/discovery.test.js'))]);

  const resultShard = resolveTestTargets(['--test-shard', '1/2', 'tests/discovery.test.js'], root);
  assert.deepEqual(resultShard.flags, ['--test-concurrency=2', DEFAULT_TIMEOUT_FLAG, '--test-shard', '1/2']);
  assert.deepEqual(resultShard.testFiles, [path.normalize(path.resolve(root, 'tests/discovery.test.js'))]);
});

test('checkWindowsJobHelper reports a missing helper with build instructions on Windows only (#305)', () => {
  const missing = checkWindowsJobHelper({ platform: 'win32', lookup: () => undefined });
  assert.ok(missing, 'missing helper on Windows returns an error message');
  assert.match(missing, /coagent8-job\.exe/);
  assert.match(missing, /cargo build --release --examples --bins/);
  assert.match(missing, /native\/coagent8-job/);

  assert.equal(checkWindowsJobHelper({ platform: 'win32', lookup: () => 'C:\\fake\\coagent8-job.exe' }), null);

  let nonWinLookups = 0;
  for (const platform of ['linux', 'darwin']) {
    assert.equal(
      checkWindowsJobHelper({
        platform,
        lookup: () => {
          nonWinLookups++;
          return undefined;
        },
      }),
      null,
    );
  }
  assert.equal(nonWinLookups, 0, 'non-Windows platforms skip the job helper lookup');
});

test('awaitBeforeCallSettles resolves when the fixture runs and fails at once when the call returns early (#305)', async () => {
  let enter;
  const entered = new Promise(resolve => {
    enter = resolve;
  });
  const neverSettling = new Promise(() => {});
  enter('entered');
  assert.equal(await awaitBeforeCallSettles(entered, neverSettling, 'fixture execute'), 'entered');

  const neverEntered = new Promise(() => {});
  const mcpErrorResult = Promise.resolve({
    isError: true,
    content: [{ type: 'text', text: 'Error [SANDBOX_UNAVAILABLE]: Missing job helper' }],
  });
  await assert.rejects(
    awaitBeforeCallSettles(neverEntered, mcpErrorResult, 'fixture execute'),
    /Call returned before fixture execute: Error \[SANDBOX_UNAVAILABLE\]: Missing job helper/,
  );

  const rejectedCall = Promise.reject(Object.assign(new Error('Job helper missing'), { code: 'SANDBOX_UNAVAILABLE' }));
  await assert.rejects(
    awaitBeforeCallSettles(neverEntered, rejectedCall, 'fixture execute'),
    /Call rejected before fixture execute: \[SANDBOX_UNAVAILABLE\] Job helper missing/,
  );

  const executionErrorResult = Promise.resolve({
    result: { status: 'failed', isError: true, error: { code: 'SANDBOX_UNAVAILABLE', message: 'No helper' } },
  });
  await assert.rejects(
    awaitBeforeCallSettles(neverEntered, executionErrorResult, 'adapter execute'),
    /Call returned before adapter execute: \[SANDBOX_UNAVAILABLE\] No helper/,
  );
});
