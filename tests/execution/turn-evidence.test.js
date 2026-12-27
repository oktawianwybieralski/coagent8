require('../helpers/open-state.cjs');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent8 turn evidence '));
const configFile = path.join(tempDir, 'config.json');
// An environment override outranks the configured executable, so this test removes it.
const saved = {};
for (const name of ['CLAUDE_PATH', 'coagent8_CONFIG', 'coagent8_DIR']) {
  saved[name] = process.env[name];
  delete process.env[name];
}
process.env.coagent8_DIR = tempDir;
process.env.coagent8_CONFIG = configFile;

const { probeBackend, readTurnSuccess } = require('../../src/backends/probe-cache.ts');
const { executeTask } = require('../../src/execution/controller.ts');
const { saveConfig } = require('../../src/config.ts');

test.after(() => {
  for (const [name, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  fs.rmSync(tempDir, { recursive: true, force: true });
});

const fixture = path.resolve(__dirname, '../fixtures/claude-cli/claude.cjs');

/** The Claude fixture as a program of its own, with a version and an optional step before its turn. */
function claudeProgram(name, version, beforeTurn = '') {
  const file = path.join(tempDir, name);
  fs.writeFileSync(
    file,
    `#!/usr/bin/env node
process.env.CLAUDE_FIXTURE_VERSION = ${JSON.stringify(version)};
if (process.argv.includes('--session-id')) { ${beforeTurn} }
require(${JSON.stringify(fixture)});
`,
  );
  fs.chmodSync(file, 0o755);
  return file;
}

test('#406: a turn is evidence for the program it ran on, not for one configured while it ran', async () => {
  const next = claudeProgram('new.cjs', '2.1.300 (Claude Code)');
  const config = { defaultBackend: 'claude', routing: { strategy: 'fixed', allowedBackends: ['claude'] } };
  const changed = JSON.stringify({ ...config, backends: { claude: { executable: next } } });
  const previous = claudeProgram(
    'old.cjs',
    '2.1.289 (Claude Code)',
    `require('node:fs').writeFileSync(${JSON.stringify(configFile)}, ${JSON.stringify(changed)});`,
  );
  await saveConfig({ ...config, backends: { claude: { executable: previous } } });
  const oldProbe = await probeBackend('claude');

  const outcome = await executeTask('User prompt', 'Public question', { backend: 'claude', model: 'claude-sonnet-4-6' }, tempDir);
  assert.equal(outcome.result.status, 'completed', outcome.result.error?.message);

  const newProbe = await probeBackend('claude');
  assert.equal(newProbe.command, next, 'the configuration changed during the turn');
  assert.equal(readTurnSuccess('claude', newProbe), undefined);
  assert.equal(readTurnSuccess('claude', oldProbe)?.model, outcome.result.model);
});
