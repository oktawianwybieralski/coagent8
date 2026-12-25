const fs = require('node:fs');
const path = require('node:path');
const excluded = new Set(['fixtures', 'helpers', 'consumer', 'artifacts', 'node_modules']);
const DEFAULT_TEST_CONCURRENCY = 2;
// Measured 2026-12-23 on Node v24.19.0 (Windows, both `node --test` and `tsx/cli --test`):
// `--test-timeout` applies to each `test()` (and any parent `test()` wrapping `t.test()`
// subtests), not to a whole test file or `describe()` suite (a file with 5x300ms tests,
// 3 sequential 1050ms files, and a 198s snapshot.test.js run all passed under a smaller
// timeout, while a single hanging `test()` failed at ~507ms with `--test-timeout=500`).
// 300,000 ms (5 min) leaves >5x headroom above the slowest observed single test (~55s in
// tests/mcp/tools/review.test.js) on a loaded CI machine under coverage while ending a
// hang well before the 60-minute CI job limit (#305).
const DEFAULT_TEST_TIMEOUT_MS = 300_000;
const FLAGS_WITH_ARG = new Set([
  '-r',
  '--require',
  '--import',
  '--loader',
  '-C',
  '--conditions',
  '--test-concurrency',
  '--test-name-pattern',
  '--test-skip-pattern',
  '--test-shard',
  '--test-reporter',
  '--test-reporter-destination',
  '--test-timeout',
]);

function discoverTests(root = path.resolve(__dirname, '..')) {
  const files = [];
  function visit(dir) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const file = path.join(dir, entry.name);
      if (entry.isDirectory() && !excluded.has(entry.name)) visit(file);
      else if (entry.isFile() && entry.name.endsWith('.test.js')) files.push(file);
    }
  }
  visit(root);
  if (!files.length) throw new Error('No *.test.js files discovered under tests/.');
  return files.sort();
}

function resolveTestTargets(rawArgs = [], root = path.resolve(__dirname, '../..')) {
  const flags = [];
  const positional = [];
  let parsingOptions = true;

  for (let i = 0; i < rawArgs.length; i++) {
    const arg = rawArgs[i];
    if (parsingOptions && arg === '--') {
      parsingOptions = false;
      continue;
    }
    if (parsingOptions && arg.startsWith('-')) {
      flags.push(arg);
      if (FLAGS_WITH_ARG.has(arg) && i + 1 < rawArgs.length && !rawArgs[i + 1].startsWith('-')) {
        flags.push(rawArgs[++i]);
      }
    } else {
      positional.push(arg);
    }
  }

  const testsDir = path.resolve(root, 'tests');

  let testFiles;
  if (positional.length > 0) {
    testFiles = positional.map(file => {
      const fromCwd = path.resolve(process.cwd(), file);
      if (fs.existsSync(fromCwd)) return path.normalize(fromCwd);

      const fromRoot = path.resolve(root, file);
      if (fs.existsSync(fromRoot)) return path.normalize(fromRoot);

      const fromTests = path.resolve(testsDir, file);
      if (fs.existsSync(fromTests)) return path.normalize(fromTests);

      return path.normalize(fromCwd);
    });
  } else {
    testFiles = discoverTests(testsDir);
  }

  const hasConcurrency = flags.some(f => f === '--test-concurrency' || f.startsWith('--test-concurrency='));
  const hasTimeout = flags.some(f => f === '--test-timeout' || f.startsWith('--test-timeout='));
  const defaults = [];
  if (!hasConcurrency) defaults.push(`--test-concurrency=${DEFAULT_TEST_CONCURRENCY}`);
  if (!hasTimeout) defaults.push(`--test-timeout=${DEFAULT_TEST_TIMEOUT_MS}`);
  const effectiveFlags = [...defaults, ...flags];

  return { flags: effectiveFlags, testFiles };
}
module.exports = { DEFAULT_TEST_CONCURRENCY, DEFAULT_TEST_TIMEOUT_MS, discoverTests, resolveTestTargets };
