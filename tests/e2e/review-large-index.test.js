const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { connect } = require('../helpers/stdio.cjs');
const { readResult } = require('../helpers/result.cjs');
const { commitLargeIndex } = require('../helpers/large-index.cjs');

test('MCP stdio reviews uncommitted changes past a 4 MiB index listing as READY and refuses a flag there with no turn (#375)', async t => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent8-mcp-index-'));
  let connection;
  // The server first: Windows refuses to remove its open database.
  t.after(async () => {
    await connection?.cleanup();
    fs.rmSync(tempDir, { recursive: true, force: true, maxRetries: 5 });
  });
  const dir = path.join(tempDir, 'repo');
  const data = path.join(tempDir, 'data');
  const turnLog = path.join(tempDir, 'turns.jsonl');
  fs.mkdirSync(dir);
  fs.mkdirSync(data);
  const git = (...args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8', windowsHide: true }).trim();
  git('init', '-q');
  git('config', 'user.name', 'Fixture');
  git('config', 'user.email', 'fixture@example.invalid');
  git('config', 'core.autocrlf', 'false');
  git('config', 'core.longpaths', 'true');
  commitLargeIndex(dir);
  // The entries are files of the work tree here, or the review would see each one as deleted.
  git('checkout', '-f', 'HEAD');
  fs.writeFileSync(path.join(dir, 'zz.txt'), 'two\n');
  fs.writeFileSync(
    path.join(data, 'config.json'),
    JSON.stringify({ hostExecution: 'accepted', defaultBackend: 'codex', routing: { strategy: 'fixed', allowedBackends: ['codex'] } }),
  );
  const env = {
    ...process.env,
    coagent8_DIR: data,
    CODEX_HOME: path.join(tempDir, 'codex'),
    CODEX_FIXTURE_MODE: 'acceptance',
    CODEX_FIXTURE_TURN_LOG: turnLog,
  };
  // The consent comes from the configuration alone.
  delete env.COAGENT8_HOST_EXECUTION;
  connection = connect(process.execPath, ['--require', 'tsx/cjs', path.resolve(__dirname, '../../src/index.ts')], {
    env,
    timeoutMs: 120_000,
  });
  await connection.request('initialize', {
    protocolVersion: '2025-11-25',
    capabilities: {},
    clientInfo: { name: 'fixture-client', version: '1' },
  });
  connection.proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
  const review = () =>
    connection.request('tools/call', {
      name: 'review',
      arguments: { mode: 'sync', target: 'uncommitted', backend: 'codex', workspace_path: dir },
    });
  const turns = () => fs.readFileSync(turnLog, 'utf8').trim().split('\n').length;

  const ready = await review();
  assert.equal(ready.result.isError, false, JSON.stringify(ready));
  assert.equal(readResult(ready.result).verdict, 'READY', ready.result.content[0].text);
  assert.equal(turns(), 1);

  git('update-index', '--assume-unchanged', 'zz.txt');
  const refused = await review();
  assert.equal(refused.result.isError, true, JSON.stringify(refused));
  assert.match(refused.result.content[0].text, /POLICY_DENIED.*Index flags hide working-file changes.*No model turn started\./s);
  assert.equal(turns(), 1, 'no turn starts');
});
