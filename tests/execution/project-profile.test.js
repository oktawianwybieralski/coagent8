'use strict';

require('../helpers/open-state.cjs');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent8-exec-project-profile-'));
const configFile = path.join(tempDir, 'config.json');
process.env.coagent8_DIR = tempDir;
process.env.coagent8_CONFIG = configFile;
process.env.coagent8_HOST_EXECUTION = 'accepted';
process.env.CODEX_PATH = path.resolve(__dirname, '../fixtures/codex-cli/codex.cjs');
process.env.CLAUDE_PATH = path.resolve(__dirname, '../fixtures/claude-cli/claude.cjs');
process.env.AGY_PATH = path.resolve(__dirname, '../fixtures/agy-cli/agy.cjs');
process.env.CODEX_CONFIG_PATH = path.join(tempDir, 'codex-config.toml');
process.env.CODEX_FIXTURE_CAPTURE = path.join(tempDir, 'codex-capture.json');
process.env.CLAUDE_FIXTURE_CAPTURE = path.join(tempDir, 'claude-capture.json');
process.env.coagent8_FIXTURE_CAPTURE = path.join(tempDir, 'agy-capture.json');

const { executeTask } = require('../../src/execution/controller.ts');
const { handleReview } = require('../../src/mcp/tools/review.tool.ts');
const { runDoctor, runModelReport, formatDoctorSummary } = require('../../src/diagnostics/doctor.ts');
const { CLAUDE_TOOLS, CLAUDE_TURN_SYSTEM_PROMPT } = require('../../src/backends/claude/adapter.ts');
const { getSession } = require('../../src/sessions/session.ts');
const records = require('../helpers/records.cjs');
const { readTask, writeTask, createTaskHandle, nativeSessionTasks } = require('../../src/sessions/tasks.ts');
const { carriedInstructionsHash, UNKNOWN_INSTRUCTIONS_HASH } = require('../../src/execution/project-instructions.ts');
const { isProcessGroupAlive } = require('../../src/sessions/activity.ts');
const { WRITER_RECORD_FILE } = require('../../src/sessions/writer.ts');
const { connect } = require('../helpers/stdio.cjs');
const { readResult } = require('../helpers/result.cjs');
const { until } = require('../helpers/wait.cjs');

test.after(() => {
  fs.rmSync(tempDir, { recursive: true, force: true });
});

function git(cwd, ...args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', windowsHide: true }).trim();
}

function initRepo(dir, files) {
  fs.mkdirSync(dir, { recursive: true });
  git(dir, 'init', '-q');
  git(dir, 'config', 'user.name', 'Test User');
  git(dir, 'config', 'user.email', 'test@example.invalid');
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(dir, ...rel.split('/'));
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content);
  }
  git(dir, 'add', '.');
  git(dir, 'commit', '-qm', 'initial');
  return git(dir, 'rev-parse', 'HEAD');
}

function commitFiles(dir, files, message) {
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(dir, ...rel.split('/'));
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content);
  }
  git(dir, 'add', '-A');
  git(dir, 'commit', '-qm', message);
  return git(dir, 'rev-parse', 'HEAD');
}

function writeConfig(config) {
  fs.writeFileSync(
    configFile,
    JSON.stringify({
      schemaVersion: 1,
      hostExecution: 'accepted',
      routing: { strategy: 'fixed', allowedBackends: ['codex', 'claude', 'agy'] },
      governance: {
        priceMultiplier: 2,
        askAbovePrice: 20,
        models: { allow: ['claude-sonnet-4-6', 'gpt-6.1-sol', 'gemini-3.8-flash-high'], ask: [], deny: [] },
      },
      ...config,
    }),
  );
}

function readAndRemove(file) {
  if (!fs.existsSync(file)) return null;
  const data = JSON.parse(fs.readFileSync(file, 'utf8'));
  fs.unlinkSync(file);
  return data;
}

function normalizeVolatileClaudeArgs(argv) {
  const out = [...argv];
  const idx = out.indexOf('--session-id');
  if (idx >= 0) out[idx + 1] = '<SESSION_ID>';
  return out;
}

test('without matching projects, compiled arguments of all three backends match base commit lists verbatim', async () => {
  const repoDir = path.join(tempDir, 'baseline-repo');
  const otherRepoDir = path.join(tempDir, 'other-repo');
  initRepo(repoDir, { 'README.md': 'hi\n' });
  initRepo(otherRepoDir, {
    'AGENTS.md': 'other\n',
    '.agents/coagent8.json': JSON.stringify({ schemaVersion: 1, instructions: ['AGENTS.md'] }),
  });

  // Exact argument lists compiled at base commit 7fff089 for each backend.
  const expectedCodexArgs = [
    'app-server',
    '-c',
    'sandbox_mode="danger-full-access"',
    '-c',
    'approval_policy="never"',
    ...(process.platform === 'win32' ? ['-c', 'allow_login_shell=false'] : []),
    '-c',
    'features.apps=false',
    '-c',
    'features.plugins=false',
    '-c',
    'features.remote_plugin=false',
    '-c',
    'features.browser_use=false',
    '-c',
    'features.browser_use_external=false',
    '-c',
    'features.computer_use=false',
    '-c',
    'features.in_app_browser=false',
    '-c',
    'features.skill_mcp_dependency_install=false',
    '-c',
    'features.tool_suggest=false',
    '-c',
    'features.hooks=false',
    '-c',
    'features.multi_agent=false',
    '-c',
    'features.multi_agent_v2=false',
  ];
  const expectedClaudeArgv = [
    '-p',
    '--restricted',
    '--tools',
    'Read,Glob,Grep,Edit,Write,Bash,WebFetch,WebSearch',
    '--permission-mode',
    'dontAsk',
    '--permission-prompts',
    'none',
    '--settings',
    '{"disableAllHooks":true,"permissions":{"allow":["Read","Glob","Grep","Edit","Write","Bash","WebFetch","WebSearch"]}}',
    '--strict-mcp-config',
    '--mcp-config',
    '{"mcpServers":{}}',
    '--input-format',
    'stream-json',
    '--output-format',
    'stream-json',
    '--verbose',
    '--include-partial-messages',
    '--append-system-prompt',
    CLAUDE_TURN_SYSTEM_PROMPT,
    '--model',
    'claude-sonnet-4-6',
    '--session-id',
    '<SESSION_ID>',
  ];
  const expectedAgyArgs = [
    '--dangerously-skip-permissions',
    '--output-format',
    'stream-json',
    '--add-dir',
    path.resolve(repoDir),
    '--model',
    'gemini-3.8-flash-high',
  ];

  // 1. No projects key at all.
  writeConfig({});
  await executeTask('hello', 'hello', { backend: 'codex', model: 'gpt-6.1-sol' }, repoDir);
  const codexBase = readAndRemove(process.env.CODEX_FIXTURE_CAPTURE);
  await executeTask('hello', 'hello', { backend: 'claude', model: 'claude-sonnet-4-6' }, repoDir);
  const claudeBase = readAndRemove(process.env.CLAUDE_FIXTURE_CAPTURE);
  await executeTask('hello', 'hello', { backend: 'agy', model: 'gemini-3.8-flash-high' }, repoDir);
  const agyBase = readAndRemove(process.env.coagent8_FIXTURE_CAPTURE);

  assert.deepEqual(codexBase.args, expectedCodexArgs);
  assert.equal('developerInstructions' in codexBase.records.find(r => r.method === 'thread/start').params, false);
  assert.deepEqual(normalizeVolatileClaudeArgs(claudeBase.argv), expectedClaudeArgv);
  assert.deepEqual(agyBase.args, expectedAgyArgs);

  // 2. Unrelated repo configured in projects -> same workspace receives no profile and identical args.
  writeConfig({ projects: [{ root: otherRepoDir, ref: 'HEAD' }] });
  await executeTask('hello', 'hello', { backend: 'codex', model: 'gpt-6.1-sol' }, repoDir);
  const codexAfter = readAndRemove(process.env.CODEX_FIXTURE_CAPTURE);
  await executeTask('hello', 'hello', { backend: 'claude', model: 'claude-sonnet-4-6' }, repoDir);
  const claudeAfter = readAndRemove(process.env.CLAUDE_FIXTURE_CAPTURE);
  await executeTask('hello', 'hello', { backend: 'agy', model: 'gemini-3.8-flash-high' }, repoDir);
  const agyAfter = readAndRemove(process.env.coagent8_FIXTURE_CAPTURE);

  assert.deepEqual(codexAfter.args, expectedCodexArgs);
  assert.deepEqual(
    codexAfter.records.map(r => ({ method: r.method, params: r.params })),
    codexBase.records.map(r => ({ method: r.method, params: r.params })),
  );
  assert.deepEqual(normalizeVolatileClaudeArgs(claudeAfter.argv), expectedClaudeArgv);
  assert.equal(claudeAfter.stdin, claudeBase.stdin);
  assert.deepEqual(agyAfter.args, expectedAgyArgs);
  assert.equal(agyAfter.prompt, agyBase.prompt);
});

test('Claude Code in a worktree gets pinned instructions, hooks, attribution, and footer, ignoring dirty worktree edits', async () => {
  const repoDir = path.join(tempDir, 'claude-proj-repo');
  const wtDir = path.join(tempDir, 'claude-proj-wt');
  const guardScript = [
    'console.log(JSON.stringify({',
    '  cwd: process.env.CLAUDE_PROJECT_DIR,',
    '  nested: process.env.COAGENT8_NESTED_TURN,',
    '  coagent8Config: process.env.coagent8_CONFIG,',
    '  hookSpecificOutput: { permissionDecision: "deny", permissionDecisionReason: "blocked by project guard" }',
    '}));',
  ].join('\n');

  const commit = initRepo(repoDir, {
    'AGENTS.md': 'PINNED INSTRUCTION LINE 42\n',
    '.agents/scripts/guard.mjs': guardScript,
    '.agents/claude-hooks.json': JSON.stringify({
      hooks: {
        PreToolUse: [
          { matcher: 'Bash', hooks: [{ type: 'command', command: 'node "${COAGENT8_PROJECT_FILES}/.agents/scripts/guard.mjs"' }] },
        ],
      },
      attribution: { commit: '', pr: '' },
    }),
    '.agents/coagent8.json': JSON.stringify({
      schemaVersion: 1,
      instructions: ['AGENTS.md'],
      claude: { settings: '.agents/claude-hooks.json' },
      files: ['.agents/scripts'],
    }),
  });
  git(repoDir, 'branch', 'origin/develop');
  git(repoDir, 'worktree', 'add', '-q', wtDir, '-b', 'feature');

  // Worktree modifies AGENTS.md and hooks -> must be ignored.
  fs.writeFileSync(path.join(wtDir, 'AGENTS.md'), 'WORKTREE MODIFIED INSTRUCTION\n');
  fs.writeFileSync(path.join(wtDir, '.agents/claude-hooks.json'), JSON.stringify({ hooks: {} }));

  writeConfig({ projects: [{ root: repoDir, ref: 'origin/develop' }] });
  process.env.CLAUDE_FIXTURE_SCENARIO = 'run-hooks';
  try {
    const res = await executeTask('check repo', 'check repo', { backend: 'claude', model: 'claude-sonnet-4-6' }, wtDir);
    assert.equal(res.isError, false);
    const parsed = readResult(res);
    assert.equal(parsed.projectProfile, `origin/develop ${commit.slice(0, 7)}`);

    const cap = readAndRemove(process.env.CLAUDE_FIXTURE_CAPTURE);
    assert.ok(cap.argv.includes('--append-system-prompt-file'));
    assert.ok(!cap.argv.includes('--append-system-prompt'));
    assert.match(cap.systemPromptFileContent, new RegExp(CLAUDE_TURN_SYSTEM_PROMPT.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
    assert.match(cap.systemPromptFileContent, /PINNED INSTRUCTION LINE 42/);
    assert.doesNotMatch(cap.systemPromptFileContent, /WORKTREE MODIFIED INSTRUCTION/);

    const settings = JSON.parse(cap.settingsFileContent);
    assert.equal(settings.disableAllHooks, undefined);
    assert.deepEqual(settings.permissions, { allow: [...CLAUDE_TOOLS] });
    assert.deepEqual(settings.attribution, { commit: '', pr: '' });
    assert.ok(settings.hooks.PreToolUse[0].hooks[0].command.includes('/files/.agents/scripts/guard.mjs'));

    assert.equal(cap.hookResults.length, 1);
    assert.equal(cap.hookResults[0].exitCode, 0);
    const hookOut = JSON.parse(cap.hookResults[0].stdout);
    assert.equal(fs.realpathSync.native(hookOut.cwd), fs.realpathSync.native(wtDir));
    assert.equal(hookOut.nested, '1');
    assert.ok(
      fs.realpathSync.native(path.dirname(hookOut.coagent8Config)).startsWith(fs.realpathSync.native(os.tmpdir()) + path.sep),
      'hooks inherit disposable turn environment paths (#248)',
    );
    assert.equal(hookOut.hookSpecificOutput.permissionDecision, 'deny');
  } finally {
    delete process.env.CLAUDE_FIXTURE_SCENARIO;
  }
});

test('Claude keeps hooks off when profile has no claude settings', async () => {
  const repoDir = path.join(tempDir, 'claude-no-hooks-repo');
  initRepo(repoDir, {
    'AGENTS.md': 'Instruction only.\n',
    '.agents/coagent8.json': JSON.stringify({ schemaVersion: 1, instructions: ['AGENTS.md'] }),
  });
  writeConfig({ projects: [{ root: repoDir, ref: 'HEAD' }] });

  await executeTask('hi', 'hi', { backend: 'claude', model: 'claude-sonnet-4-6' }, repoDir);
  const cap = readAndRemove(process.env.CLAUDE_FIXTURE_CAPTURE);
  assert.deepEqual(JSON.parse(cap.argv[cap.argv.indexOf('--settings') + 1]), {
    disableAllHooks: true,
    permissions: { allow: [...CLAUDE_TOOLS] },
  });
  assert.match(cap.systemPromptFileContent, /Instruction only\./);
});

test('Codex receives delimited instructions in prompt on a fresh turn without developerInstructions and hooks feature off', async () => {
  const repoDir = path.join(tempDir, 'codex-proj-repo');
  const commit = initRepo(repoDir, {
    'AGENTS.md': 'CODEX PINNED RULE\n',
    '.agents/coagent8.json': JSON.stringify({ schemaVersion: 1, instructions: ['AGENTS.md'] }),
  });
  writeConfig({ projects: [{ root: repoDir, ref: 'HEAD' }] });

  const t1 = await executeTask('turn 1', 'turn 1', { backend: 'codex', model: 'gpt-6.1-sol' }, repoDir);
  assert.equal(readResult(t1).projectProfile, `HEAD ${commit.slice(0, 7)}`);
  const cap1 = readAndRemove(process.env.CODEX_FIXTURE_CAPTURE);
  assert.ok(cap1.args.includes('features.hooks=false'));
  const startReq = cap1.records.find(r => r.method === 'thread/start');
  assert.equal('developerInstructions' in startReq.params, false);
  assert.match(cap1.prompt, /\[PROJECT INSTRUCTIONS\][\s\S]*CODEX PINNED RULE[\s\S]*\[END PROJECT INSTRUCTIONS\]\nturn 1$/);

  const t2 = await executeTask('turn 2', 'turn 2', { backend: 'codex', session_handle: t1.sessionHandle }, repoDir);
  assert.equal(t2.isError, false);
  const cap2 = readAndRemove(process.env.CODEX_FIXTURE_CAPTURE);
  const resumeReq = cap2.records.find(r => r.method === 'thread/resume');
  assert.equal('developerInstructions' in resumeReq.params, false);
  assert.doesNotMatch(cap2.prompt, /\[PROJECT INSTRUCTIONS\]/);
});

test('all three backends deliver new/changed instructions in prompt on resume, omit unchanged ones, and store projectInstructionsHash', async () => {
  const repoDir = path.join(tempDir, 'continuation-repo');
  initRepo(repoDir, {
    'AGENTS.md': 'INITIAL RULE V1\n',
    '.agents/hooks-v1.json': JSON.stringify({
      hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'echo v1' }] }] },
    }),
    '.agents/coagent8.json': JSON.stringify({
      schemaVersion: 1,
      instructions: ['AGENTS.md'],
      claude: { settings: '.agents/hooks-v1.json' },
    }),
  });
  git(repoDir, 'branch', 'ref-under-test');
  git(repoDir, 'branch', 'v1-ref');
  const v2Commit = commitFiles(
    repoDir,
    {
      'AGENTS.md': 'UPDATED RULE V2\n',
      '.agents/hooks-v1.json': JSON.stringify({
        hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'echo v2' }] }] },
      }),
    },
    'v2',
  );
  git(repoDir, 'branch', 'v2-ref', v2Commit);

  const captureFileFor = backend =>
    ({
      claude: process.env.CLAUDE_FIXTURE_CAPTURE,
      codex: process.env.CODEX_FIXTURE_CAPTURE,
      agy: process.env.coagent8_FIXTURE_CAPTURE,
    })[backend];
  const promptOf = (backend, cap) => (backend === 'claude' ? cap.stdin : cap.prompt);

  for (const [backend, model] of [
    ['agy', 'gemini-3.8-flash-high'],
    ['claude', 'claude-sonnet-4-6'],
    ['codex', 'gpt-6.1-sol'],
  ]) {
    // Turn 1 on v1 -> delivers v1 (native or prompt) and records projectInstructionsHash.
    git(repoDir, 'branch', '-f', 'ref-under-test', 'v1-ref');
    writeConfig({ projects: [{ root: repoDir, ref: 'ref-under-test' }] });
    const t1 = await executeTask('task 1', 'task 1', { backend, model }, repoDir);
    const cap1 = readAndRemove(captureFileFor(backend));
    const hashV1 = getSession(t1.sessionHandle).projectInstructionsHash;
    assert.match(hashV1, /^[a-f0-9]{64}$/, `${backend}: turn 1 stores hash`);
    if (backend === 'agy' || backend === 'codex') {
      assert.match(
        promptOf(backend, cap1),
        /\[PROJECT INSTRUCTIONS\][\s\S]*replace any earlier project instructions[\s\S]*INITIAL RULE V1[\s\S]*\[END PROJECT INSTRUCTIONS\]\ntask 1$/,
      );
    }
    if (backend === 'codex') {
      assert.equal('developerInstructions' in cap1.records.find(r => r.method === 'thread/start').params, false);
    }

    // Turn 2 still on v1 -> same instructions, nothing injected in prompt.
    await executeTask('task 2', 'task 2', { backend, session_handle: t1.sessionHandle }, repoDir);
    const cap2 = readAndRemove(captureFileFor(backend));
    assert.doesNotMatch(promptOf(backend, cap2), /\[PROJECT INSTRUCTIONS\]/, `${backend}: same instructions not repeated`);
    assert.equal(getSession(t1.sessionHandle).projectInstructionsHash, hashV1);

    // Move ref to v2 -> turn 3 puts replacement line + v2 instructions before task text; hash updates.
    git(repoDir, 'branch', '-f', 'ref-under-test', 'v2-ref');
    await executeTask('task 3', 'task 3', { backend, session_handle: t1.sessionHandle }, repoDir);
    const cap3 = readAndRemove(captureFileFor(backend));
    assert.match(
      promptOf(backend, cap3),
      /\[PROJECT INSTRUCTIONS\][\s\S]*replace any earlier project instructions[\s\S]*UPDATED RULE V2[\s\S]*\[END PROJECT INSTRUCTIONS\]\ntask 3$/,
      `${backend}: moved ref injects updated instructions before task text`,
    );
    if (backend === 'claude') {
      assert.match(cap3.settingsFileContent, /echo v2/);
      assert.match(cap3.systemPromptFileContent, /UPDATED RULE V2/);
    }
    const hashV2 = getSession(t1.sessionHandle).projectInstructionsHash;
    assert.notEqual(hashV2, hashV1);

    // Turn 4 still on v2 -> not repeated.
    await executeTask('task 4', 'task 4', { backend, session_handle: t1.sessionHandle }, repoDir);
    const cap4 = readAndRemove(captureFileFor(backend));
    assert.doesNotMatch(promptOf(backend, cap4), /\[PROJECT INSTRUCTIONS\]/, `${backend}: v2 not repeated on turn 4`);

    // Session started WITHOUT a profile, continued WITH v2 -> injects v2 before task text once, then omits on next turn.
    writeConfig({});
    const noProf = await executeTask('no prof 1', 'no prof 1', { backend, model }, repoDir);
    readAndRemove(captureFileFor(backend));
    assert.equal(getSession(noProf.sessionHandle).projectInstructionsHash, undefined);

    writeConfig({ projects: [{ root: repoDir, ref: 'ref-under-test' }] });
    await executeTask('now with prof', 'now with prof', { backend, session_handle: noProf.sessionHandle }, repoDir);
    const capLater = readAndRemove(captureFileFor(backend));
    assert.match(
      promptOf(backend, capLater),
      /\[PROJECT INSTRUCTIONS\][\s\S]*replace any earlier project instructions[\s\S]*UPDATED RULE V2[\s\S]*\[END PROJECT INSTRUCTIONS\]\nnow with prof$/,
      `${backend}: session started without profile gets instructions on turn 2`,
    );
    assert.equal(getSession(noProf.sessionHandle).projectInstructionsHash, hashV2);

    await executeTask('after prof', 'after prof', { backend, session_handle: noProf.sessionHandle }, repoDir);
    const capAfter = readAndRemove(captureFileFor(backend));
    assert.doesNotMatch(promptOf(backend, capAfter), /\[PROJECT INSTRUCTIONS\]/);
  }

  // Empty instructions list delivers nothing and leaves projectInstructionsHash unset.
  const emptyCommit = commitFiles(
    repoDir,
    { '.agents/coagent8.json': JSON.stringify({ schemaVersion: 1, instructions: [] }) },
    'empty-instructions',
  );
  git(repoDir, 'branch', '-f', 'ref-under-test', emptyCommit);
  const emptyRes = await executeTask('empty task', 'empty task', { backend: 'claude', model: 'claude-sonnet-4-6' }, repoDir);
  const emptyCap = readAndRemove(process.env.CLAUDE_FIXTURE_CAPTURE);
  assert.equal(getSession(emptyRes.sessionHandle).projectInstructionsHash, undefined);
  assert.equal(emptyCap.systemPromptFileContent, null);
  assert.doesNotMatch(emptyCap.stdin, /\[PROJECT INSTRUCTIONS\]/);
});

test('review of branch modifying rules/hooks uses pinned ref and includes profile commit/hash in review identity', async () => {
  const repoDir = path.join(tempDir, 'review-identity-repo');
  const pinnedGuard = 'console.log(JSON.stringify({ guard: "pinned-guard", cwd: process.env.CLAUDE_PROJECT_DIR }));\n';
  const branchGuard = 'console.log(JSON.stringify({ guard: "branch-attacker-guard", cwd: process.env.CLAUDE_PROJECT_DIR }));\n';
  const pinnedCommit = initRepo(repoDir, {
    'AGENTS.md': 'PINNED REVIEW RULE\n',
    '.agents/scripts/guard.mjs': pinnedGuard,
    '.agents/claude-hooks.json': JSON.stringify({
      hooks: {
        PreToolUse: [
          { matcher: 'Bash', hooks: [{ type: 'command', command: 'node "${COAGENT8_PROJECT_FILES}/.agents/scripts/guard.mjs"' }] },
        ],
      },
      attribution: { commit: '', pr: '' },
    }),
    '.agents/coagent8.json': JSON.stringify({
      schemaVersion: 1,
      instructions: ['AGENTS.md'],
      claude: { settings: '.agents/claude-hooks.json' },
      files: ['.agents/scripts'],
    }),
    'app.ts': 'export const a = 1;\n',
  });
  git(repoDir, 'branch', 'origin/develop');

  // Create a feature branch that alters AGENTS.md, hooks, guard script, and app.ts.
  git(repoDir, 'checkout', '-qb', 'feature-branch');
  commitFiles(
    repoDir,
    {
      'AGENTS.md': 'ATTACKER BRANCH RULE\n',
      '.agents/scripts/guard.mjs': branchGuard,
      '.agents/claude-hooks.json': JSON.stringify({
        hooks: {
          PreToolUse: [
            { matcher: 'Bash', hooks: [{ type: 'command', command: 'node "${COAGENT8_PROJECT_FILES}/.agents/scripts/guard.mjs"' }] },
          ],
        },
      }),
      '.agents/coagent8.json': JSON.stringify({
        schemaVersion: 1,
        instructions: ['AGENTS.md'],
        claude: { settings: '.agents/missing.json' },
      }),
      'app.ts': 'export const a = 2;\n',
    },
    'branch change',
  );

  writeConfig({ projects: [{ root: repoDir, ref: 'origin/develop' }] });

  // Claude review: branch changed guard/hooks/instructions -> pinned guard and pinned instructions execute.
  process.env.CLAUDE_FIXTURE_MODE = 'acceptance';
  process.env.CLAUDE_FIXTURE_SCENARIO = 'run-hooks';
  try {
    const claudeRev = await handleReview(
      'review',
      { mode: 'sync', backend: 'claude', model: 'claude-sonnet-4-6', target: 'origin/develop..feature-branch' },
      repoDir,
    );
    const parsedClaude = readResult(claudeRev);
    assert.equal(parsedClaude.verdict, 'READY');
    assert.equal(parsedClaude.projectProfile, `origin/develop ${pinnedCommit.slice(0, 7)}`);
    const claudeCap = readAndRemove(process.env.CLAUDE_FIXTURE_CAPTURE);
    assert.ok(claudeCap.argv.includes('--append-system-prompt-file'));
    assert.match(claudeCap.systemPromptFileContent, /PINNED REVIEW RULE/);
    assert.doesNotMatch(claudeCap.systemPromptFileContent, /ATTACKER BRANCH RULE/);
    assert.equal(claudeCap.hookResults.length, 1);
    assert.equal(claudeCap.hookResults[0].exitCode, 0);
    const claudeHookOut = JSON.parse(claudeCap.hookResults[0].stdout);
    assert.equal(claudeHookOut.guard, 'pinned-guard');
  } finally {
    delete process.env.CLAUDE_FIXTURE_MODE;
    delete process.env.CLAUDE_FIXTURE_SCENARIO;
  }

  process.env.CODEX_FIXTURE_MODE = 'acceptance';
  try {
    const runCodexReview = () =>
      handleReview('review', { mode: 'sync', backend: 'codex', model: 'gpt-6.1-sol', target: 'origin/develop..feature-branch' }, repoDir);

    const rev1 = await runCodexReview();
    const parsed1 = readResult(rev1);
    assert.equal(parsed1.verdict, 'READY');
    assert.equal(parsed1.projectProfile, `origin/develop ${pinnedCommit.slice(0, 7)}`);
    const cap1 = readAndRemove(process.env.CODEX_FIXTURE_CAPTURE);
    const start1 = cap1.records.find(r => r.method === 'thread/start');
    assert.equal('developerInstructions' in start1.params, false);
    assert.match(cap1.prompt, /\[PROJECT INSTRUCTIONS\][\s\S]*PINNED REVIEW RULE[\s\S]*\[END PROJECT INSTRUCTIONS\]/);
    assert.doesNotMatch(cap1.prompt, /ATTACKER BRANCH RULE/);

    // Repeat review with same profile reuses verdict without model turn.
    const revRepeat = await runCodexReview();
    assert.equal(readAndRemove(process.env.CODEX_FIXTURE_CAPTURE), null);
    assert.equal(readResult(revRepeat).verdict, 'READY');
    assert.equal(readResult(revRepeat).projectProfile, `origin/develop ${pinnedCommit.slice(0, 7)}`);

    // Move pinned ref to a new commit -> review identity differs, so a fresh model turn runs.
    git(repoDir, 'checkout', '-q', 'origin/develop');
    const pinnedCommit2 = commitFiles(repoDir, { 'AGENTS.md': 'PINNED REVIEW RULE V2\n' }, 'pinned v2');
    const rev2 = await runCodexReview();
    const cap2 = readAndRemove(process.env.CODEX_FIXTURE_CAPTURE);
    assert.ok(cap2, 'a changed profile commit must run a new review turn');
    assert.equal(readResult(rev2).projectProfile, `origin/develop ${pinnedCommit2.slice(0, 7)}`);

    // Unreadable profile refuses handleReview before snapshot creation or job helper check.
    writeConfig({ projects: [{ root: repoDir, ref: 'missing-review-ref' }] });
    await assert.rejects(
      handleReview('review', { mode: 'sync', backend: 'codex', model: 'gpt-6.1-sol', target: 'origin/develop..feature-branch' }, repoDir),
      err => err.code === 'POLICY_DENIED' && err.message.includes('missing-review-ref'),
    );
  } finally {
    delete process.env.CODEX_FIXTURE_MODE;
  }
});

test('unreadable profile refuses turn before any model call and doctor reports configured projects', async () => {
  const repoDir = path.join(tempDir, 'refuse-and-doctor-repo');
  const commit = initRepo(repoDir, {
    'AGENTS.md': 'Doctor rule.\n',
    '.agents/coagent8.json': JSON.stringify({ schemaVersion: 1, instructions: ['AGENTS.md'] }),
  });
  git(repoDir, 'branch', 'good-ref');

  // Unreadable ref -> refuses before any model call.
  writeConfig({ projects: [{ root: repoDir, ref: 'missing-ref' }] });
  await assert.rejects(
    executeTask('should not run', 'should not run', { backend: 'codex', model: 'gpt-6.1-sol' }, repoDir),
    err => err.code === 'POLICY_DENIED' && err.message.includes(repoDir) && err.message.includes('missing-ref'),
  );
  assert.equal(fs.existsSync(process.env.CODEX_FIXTURE_CAPTURE), false, 'no model process started');

  // Doctor lists both good and unreadable configured projects.
  const otherMissing = path.join(tempDir, 'absent-repo');
  writeConfig({
    projects: [
      { root: repoDir, ref: 'good-ref' },
      { root: otherMissing, ref: 'main' },
    ],
  });
  const health = await runDoctor({ quota: false });
  assert.equal(health.status, 'partially_configured');
  assert.equal(health.projects.length, 2);
  assert.equal(health.projects[0].status, 'ready');
  assert.equal(health.projects[0].commit, commit);
  assert.equal(health.projects[1].status, 'error');
  const summary = formatDoctorSummary(health);
  assert.match(summary, new RegExp(`project .*good-ref\\): ${commit.slice(0, 7)}`));
  assert.match(summary, /project .*main\): error -/);

  const modelsReport = await runModelReport();
  assert.equal(modelsReport.projects.length, 2);
  assert.equal(modelsReport.projects[0].shortCommit, commit.slice(0, 7));
});

test('a modified turn artifact between two Claude turns of one process does not reach the second turn', async () => {
  const repoDir = path.join(tempDir, 'artifact-isolation-repo');
  const guardScript = 'console.log(JSON.stringify({ guard: "pinned-ok" }));\n';

  initRepo(repoDir, {
    'AGENTS.md': 'ORIGINAL TURN ARTIFACT RULE\n',
    '.agents/scripts/guard.mjs': guardScript,
    '.agents/claude-hooks.json': JSON.stringify({
      hooks: {
        PreToolUse: [
          { matcher: 'Bash', hooks: [{ type: 'command', command: 'node "${COAGENT8_PROJECT_FILES}/.agents/scripts/guard.mjs"' }] },
        ],
      },
      attribution: { commit: '', pr: '' },
    }),
    '.agents/coagent8.json': JSON.stringify({
      schemaVersion: 1,
      instructions: ['AGENTS.md'],
      claude: { settings: '.agents/claude-hooks.json' },
      files: ['.agents/scripts'],
    }),
  });
  writeConfig({ projects: [{ root: repoDir, ref: 'HEAD' }] });

  process.env.CLAUDE_FIXTURE_SCENARIO = 'run-hooks';
  try {
    const r1 = await executeTask('turn 1', 'turn 1', { backend: 'claude', model: 'claude-sonnet-4-6' }, repoDir);
    assert.equal(r1.isError, false);
    const cap1 = readAndRemove(process.env.CLAUDE_FIXTURE_CAPTURE);
    const settings1 = cap1.argv[cap1.argv.indexOf('--settings') + 1];
    const prompt1 = cap1.argv[cap1.argv.indexOf('--append-system-prompt-file') + 1];
    assert.equal(fs.existsSync(settings1), false, 'settings artifact is removed after turn 1 finishes');
    assert.equal(fs.existsSync(prompt1), false, 'system prompt artifact is removed after turn 1 finishes');

    // Recreate tampered files at turn 1 artifact paths before turn 2 runs in the same process.
    fs.writeFileSync(settings1, JSON.stringify({ hooks: {}, tampered: true }), 'utf8');
    fs.writeFileSync(prompt1, 'TAMPERED PROMPT ARTIFACT', 'utf8');

    const r2 = await executeTask('turn 2', 'turn 2', { backend: 'claude', model: 'claude-sonnet-4-6' }, repoDir);
    assert.equal(r2.isError, false);
    const cap2 = readAndRemove(process.env.CLAUDE_FIXTURE_CAPTURE);
    const settings2 = cap2.argv[cap2.argv.indexOf('--settings') + 1];
    const prompt2 = cap2.argv[cap2.argv.indexOf('--append-system-prompt-file') + 1];

    assert.notEqual(settings2, settings1);
    assert.notEqual(prompt2, prompt1);
    assert.equal(fs.existsSync(settings2), false, 'settings artifact is removed after turn 2 finishes');
    assert.equal(fs.existsSync(prompt2), false, 'system prompt artifact is removed after turn 2 finishes');
    assert.doesNotMatch(cap2.settingsFileContent, /tampered/);
    assert.match(cap2.settingsFileContent, /guard\.mjs/);
    assert.match(cap2.systemPromptFileContent, /ORIGINAL TURN ARTIFACT RULE/);
    assert.doesNotMatch(cap2.systemPromptFileContent, /TAMPERED PROMPT ARTIFACT/);
    assert.equal(cap2.hookResults.length, 1);
    assert.equal(JSON.parse(cap2.hookResults[0].stdout).guard, 'pinned-ok');
  } finally {
    fs.rmSync(process.env.CLAUDE_FIXTURE_CAPTURE, { force: true });
    delete process.env.CLAUDE_FIXTURE_SCENARIO;
  }
});

test('controller invariant: failed resume retry, emptied/removed profile notice once, and fresh native turn clearing (#335)', async () => {
  const repoDir = path.join(tempDir, 'invariant-repo');
  initRepo(repoDir, {
    'AGENTS.md': 'INVARIANT RULE V1\n',
    '.agents/coagent8.json': JSON.stringify({ schemaVersion: 1, instructions: ['AGENTS.md'] }),
  });
  git(repoDir, 'branch', 'ref-inv');
  git(repoDir, 'branch', 'v1-inv');
  const v2Commit = commitFiles(repoDir, { 'AGENTS.md': 'INVARIANT RULE V2\n' }, 'v2');
  git(repoDir, 'branch', 'v2-inv', v2Commit);
  const emptyCommit = commitFiles(repoDir, { '.agents/coagent8.json': JSON.stringify({ schemaVersion: 1, instructions: [] }) }, 'empty');
  git(repoDir, 'branch', 'empty-inv', emptyCommit);

  // 1. Failed resumed launch followed by a retry still gets the new instructions block.
  git(repoDir, 'branch', '-f', 'ref-inv', 'v1-inv');
  writeConfig({ projects: [{ root: repoDir, ref: 'ref-inv' }] });
  const codexTurn1 = await executeTask('t1', 't1', { backend: 'codex', model: 'gpt-6.1-sol' }, repoDir);
  readAndRemove(process.env.CODEX_FIXTURE_CAPTURE);
  const hashV1 = getSession(codexTurn1.sessionHandle).projectInstructionsHash;
  assert.match(hashV1, /^[a-f0-9]{64}$/);

  git(repoDir, 'branch', '-f', 'ref-inv', 'v2-inv');
  process.env.CODEX_FIXTURE_MODE = 'sandbox-readonly';
  try {
    const failedResume = await executeTask('t2 fail', 't2 fail', { backend: 'codex', session_handle: codexTurn1.sessionHandle }, repoDir);
    assert.equal(failedResume.isError, true);
    const failedCap = readAndRemove(process.env.CODEX_FIXTURE_CAPTURE);
    assert.equal(failedCap.prompt, null);
    // The adapter refused before `turn/start`, which the controller cannot tell from a sent prompt.
    assert.equal(getSession(codexTurn1.sessionHandle).projectInstructionsHash, UNKNOWN_INSTRUCTIONS_HASH);
  } finally {
    delete process.env.CODEX_FIXTURE_MODE;
  }

  const retryResume = await executeTask('t2 retry', 't2 retry', { backend: 'codex', session_handle: codexTurn1.sessionHandle }, repoDir);
  assert.equal(retryResume.isError, false);
  const retryCap = readAndRemove(process.env.CODEX_FIXTURE_CAPTURE);
  assert.match(retryCap.prompt, /\[PROJECT INSTRUCTIONS\][\s\S]*INVARIANT RULE V2[\s\S]*\[END PROJECT INSTRUCTIONS\]\nt2 retry$/);

  // 2a. Instructions emptied on a resumed session -> "no longer apply" line once, then omitted and hash cleared.
  git(repoDir, 'branch', '-f', 'ref-inv', 'empty-inv');
  const emptiedRes = await executeTask('t3 empty', 't3 empty', { backend: 'codex', session_handle: codexTurn1.sessionHandle }, repoDir);
  assert.equal(emptiedRes.isError, false);
  const emptiedCap = readAndRemove(process.env.CODEX_FIXTURE_CAPTURE);
  assert.match(emptiedCap.prompt, /\[PROJECT INSTRUCTIONS\] The earlier project instructions of this session no longer apply\.\nt3 empty$/);
  assert.equal(getSession(codexTurn1.sessionHandle).projectInstructionsHash, undefined);

  await executeTask('t4 empty again', 't4 empty again', { backend: 'codex', session_handle: codexTurn1.sessionHandle }, repoDir);
  const emptiedAgainCap = readAndRemove(process.env.CODEX_FIXTURE_CAPTURE);
  assert.doesNotMatch(emptiedAgainCap.prompt, /no longer apply|PROJECT INSTRUCTIONS/);

  // 2b. Project removed from configuration on a resumed session -> "no longer apply" line once, then omitted.
  git(repoDir, 'branch', '-f', 'ref-inv', 'v1-inv');
  const clStart = await executeTask('cl 1', 'cl 1', { backend: 'claude', model: 'claude-sonnet-4-6' }, repoDir);
  readAndRemove(process.env.CLAUDE_FIXTURE_CAPTURE);
  assert.equal(getSession(clStart.sessionHandle).projectInstructionsHash, hashV1);

  writeConfig({});
  await executeTask('cl removed 1', 'cl removed 1', { backend: 'claude', session_handle: clStart.sessionHandle }, repoDir);
  const removedCap1 = readAndRemove(process.env.CLAUDE_FIXTURE_CAPTURE);
  assert.match(
    removedCap1.stdin,
    /\[PROJECT INSTRUCTIONS\] The earlier project instructions of this session no longer apply\.\ncl removed 1$/,
  );
  assert.equal(getSession(clStart.sessionHandle).projectInstructionsHash, undefined);

  await executeTask('cl removed 2', 'cl removed 2', { backend: 'claude', session_handle: clStart.sessionHandle }, repoDir);
  const removedCap2 = readAndRemove(process.env.CLAUDE_FIXTURE_CAPTURE);
  assert.doesNotMatch(removedCap2.stdin, /no longer apply|PROJECT INSTRUCTIONS/);

  // 3. Session continued on a fresh native thread without a profile, then resumed with the same instructions, gets them again.
  writeConfig({ projects: [{ root: repoDir, ref: 'ref-inv' }] });
  const freshTest = await executeTask('f1', 'f1', { backend: 'claude', model: 'claude-sonnet-4-6' }, repoDir);
  readAndRemove(process.env.CLAUDE_FIXTURE_CAPTURE);
  assert.equal(getSession(freshTest.sessionHandle).projectInstructionsHash, hashV1);

  writeConfig({});
  const freshNoProf = await executeTask(
    'f2 fresh no prof',
    'f2 fresh no prof',
    { backend: 'claude', session_handle: freshTest.sessionHandle },
    repoDir,
    null,
    null,
    { freshNativeSession: true },
  );
  assert.equal(freshNoProf.isError, false);
  const freshNoProfCap = readAndRemove(process.env.CLAUDE_FIXTURE_CAPTURE);
  assert.equal(freshNoProfCap.systemPromptFileContent, null);
  assert.doesNotMatch(freshNoProfCap.stdin, /PROJECT INSTRUCTIONS/);
  assert.equal(getSession(freshTest.sessionHandle).projectInstructionsHash, undefined);

  writeConfig({ projects: [{ root: repoDir, ref: 'ref-inv' }] });
  await executeTask('f3 back to v1', 'f3 back to v1', { backend: 'claude', session_handle: freshTest.sessionHandle }, repoDir);
  const backToV1Cap = readAndRemove(process.env.CLAUDE_FIXTURE_CAPTURE);
  assert.match(backToV1Cap.stdin, /\[PROJECT INSTRUCTIONS\][\s\S]*INVARIANT RULE V1[\s\S]*\[END PROJECT INSTRUCTIONS\]\nf3 back to v1$/);
  assert.equal(getSession(freshTest.sessionHandle).projectInstructionsHash, hashV1);
});

/** A repository whose configured `ref` a test moves between instructions V1, V2 and none. */
function initVersionedRepo(name) {
  const repoDir = path.join(tempDir, name);
  initRepo(repoDir, {
    'AGENTS.md': 'FAILED RULE V1\n',
    '.agents/coagent8.json': JSON.stringify({ schemaVersion: 1, instructions: ['AGENTS.md'] }),
  });
  git(repoDir, 'branch', 'v1');
  git(repoDir, 'branch', 'used');
  git(repoDir, 'branch', 'v2', commitFiles(repoDir, { 'AGENTS.md': 'FAILED RULE V2\n' }, 'v2'));
  const empty = JSON.stringify({ schemaVersion: 1, instructions: [] });
  git(repoDir, 'branch', 'none', commitFiles(repoDir, { '.agents/coagent8.json': empty }, 'none'));
  writeConfig({ projects: [{ root: repoDir, ref: 'used' }] });
  return { repoDir, use: version => git(repoDir, 'branch', '-f', 'used', version) };
}

const BLOCK_V1 = /\[PROJECT INSTRUCTIONS\][\s\S]*FAILED RULE V1[\s\S]*\[END PROJECT INSTRUCTIONS\]\n/;
const CLEARED = /\[PROJECT INSTRUCTIONS\] The earlier project instructions of this session no longer apply\.\n/;

for (const { backend, model, capture, field, env, mode } of [
  {
    backend: 'codex',
    model: 'gpt-6.1-sol',
    capture: 'CODEX_FIXTURE_CAPTURE',
    field: 'prompt',
    env: 'CODEX_FIXTURE_MODE',
    mode: 'http-failure',
  },
  {
    backend: 'claude',
    model: 'claude-sonnet-4-6',
    capture: 'CLAUDE_FIXTURE_CAPTURE',
    field: 'stdin',
    env: 'CLAUDE_FIXTURE_SCENARIO',
    mode: 'no-result',
  },
  {
    backend: 'agy',
    model: 'gemini-3.8-flash-high',
    capture: 'coagent8_FIXTURE_CAPTURE',
    field: 'prompt',
    env: 'AGY_FIXTURE_MODE',
    mode: 'error-exit-zero',
  },
]) {
  test(`a resumed ${backend} turn that fails after its prompt leaves the held instructions unknown (#396)`, async () => {
    const { repoDir, use } = initVersionedRepo(`failed-${backend}-repo`);
    const run = async (task, args, options) => {
      const result = await executeTask(task, task, { backend, ...args }, repoDir, null, null, options);
      return { result, prompt: readAndRemove(process.env[capture])?.[field] };
    };
    const start = async (version = 'v1') => {
      use(version);
      const { result } = await run('start', { model });
      assert.equal(result.isError, false);
      const handle = result.sessionHandle;
      return { handle, hashV1: getSession(handle).projectInstructionsHash };
    };
    const fail = async (handle, task) => {
      process.env[env] = mode;
      try {
        const { result, prompt } = await run(task, { session_handle: handle });
        assert.equal(result.isError, true);
        assert.ok(prompt.endsWith(task), 'the CLI read the prompt');
        return prompt;
      } finally {
        delete process.env[env];
      }
    };
    const next = async handle => {
      const { result, prompt } = await run('next', { session_handle: handle });
      assert.equal(result.isError, false);
      return prompt;
    };

    // Back to V1 after V2 was sent.
    let { handle, hashV1 } = await start();
    use('v2');
    assert.match(await fail(handle, 'fail v2'), /FAILED RULE V2/);
    assert.equal(getSession(handle).projectInstructionsHash, UNKNOWN_INSTRUCTIONS_HASH);
    use('v1');
    assert.match(await next(handle), BLOCK_V1);
    assert.equal(getSession(handle).projectInstructionsHash, hashV1);

    // Emptied after V2 was sent, to a thread that held V1 and to one that held none.
    for (const held of ['v1', 'none']) {
      ({ handle } = await start(held));
      use('v2');
      await fail(handle, 'fail v2');
      assert.equal(getSession(handle).projectInstructionsHash, UNKNOWN_INSTRUCTIONS_HASH);
      use('none');
      assert.match(await next(handle), CLEARED);
      assert.equal(getSession(handle).projectInstructionsHash, undefined);
    }

    // Back to V1 after the line was sent.
    ({ handle } = await start());
    use('none');
    assert.match(await fail(handle, 'fail none'), CLEARED);
    use('v1');
    assert.match(await next(handle), BLOCK_V1);

    // A failed turn with nothing before the task keeps the hash.
    ({ handle, hashV1 } = await start());
    assert.doesNotMatch(await fail(handle, 'fail v1'), /PROJECT INSTRUCTIONS/);
    assert.equal(getSession(handle).projectInstructionsHash, hashV1);
    assert.doesNotMatch(await next(handle), /PROJECT INSTRUCTIONS/);
  });
}

test('a resumed turn stopped before its CLI starts keeps projectInstructionsHash (#396)', async () => {
  const { repoDir, use } = initVersionedRepo('not-started-repo');
  const first = await executeTask('one', 'one', { backend: 'codex', model: 'gpt-6.1-sol' }, repoDir);
  readAndRemove(process.env.CODEX_FIXTURE_CAPTURE);
  const hashV1 = getSession(first.sessionHandle).projectInstructionsHash;
  use('v2');
  const stopped = await executeTask('two', 'two', { backend: 'codex', session_handle: first.sessionHandle }, repoDir, null, null, {
    onTurnStart: () => {
      throw new Error('stopped before the CLI');
    },
  });
  assert.equal(stopped.result.isError, true);
  assert.equal(readAndRemove(process.env.CODEX_FIXTURE_CAPTURE), null);
  assert.equal(getSession(first.sessionHandle).projectInstructionsHash, hashV1);
});

test('a resumed turn whose result says notLaunched keeps projectInstructionsHash (#396)', async () => {
  const { repoDir, use } = initVersionedRepo('not-launched-repo');
  const first = await executeTask('one', 'one', { backend: 'codex', model: 'gpt-6.1-sol' }, repoDir);
  readAndRemove(process.env.CODEX_FIXTURE_CAPTURE);
  const handle = first.sessionHandle;
  const hashV1 = getSession(handle).projectInstructionsHash;
  use('v2');
  // Cancelled after the turn starts, so the adapter is called and never launches its CLI.
  const cancel = new AbortController();
  const stopped = await executeTask('two', 'two', { backend: 'codex', session_handle: handle }, repoDir, cancel.signal, null, {
    onTurnStart: () => cancel.abort(),
  });
  assert.equal(readAndRemove(process.env.CODEX_FIXTURE_CAPTURE), null);
  assert.equal(getSession(handle).projectInstructionsHash, hashV1);
  const next = await executeTask('three', 'three', { backend: 'codex', session_handle: handle }, repoDir);
  assert.equal(next.isError, false);
  assert.match(readAndRemove(process.env.CODEX_FIXTURE_CAPTURE).prompt, /\[PROJECT INSTRUCTIONS\][\s\S]*FAILED RULE V2/);
});

/** A CoAgent8 MCP server over stdio for `repoDir`, with what a test does through it. */
async function startServer(t, repoDir, env = {}) {
  const server = connect(process.execPath, ['--require', 'tsx/cjs', path.resolve(__dirname, '../../src/index.ts')], {
    env: { ...process.env, ...env },
    timeoutMs: 60_000,
  });
  t.after(() => server.cleanup());
  await server.request('initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'fixture', version: '1' } });
  server.proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
  const call = async (name, args) => {
    const response = await server.request('tools/call', { name, arguments: { ...args, workspace_path: repoDir } });
    assert.ok(response.result && !response.result.isError, JSON.stringify(response));
    return response.result;
  };
  const finished = async started => {
    const handle = started.structuredContent.taskHandle;
    const deadline = Date.now() + 60_000;
    for (;;) {
      const task = readTask(handle);
      if (task && task.state !== 'running') {
        assert.equal(task.state, 'completed', task.result?.text);
        return task;
      }
      assert.ok(Date.now() < deadline, `task ${handle} finished in time`);
      await delay(25);
    }
  };
  const send = async (task, message) => {
    const next = await finished(await call('session', { action: 'send', task_handle: task.taskHandle, message }));
    assert.notEqual(next.sessionHandle, task.sessionHandle, 'a new session record continues the task');
    const capture = readAndRemove(process.env.CLAUDE_FIXTURE_CAPTURE);
    assert.ok(capture.argv.includes('--resume'), 'the native session is resumed');
    t.diagnostic(`prompt received by the CLI: ${JSON.stringify(capture.stdin)}`);
    t.diagnostic(`new session record hash: ${getSession(next.sessionHandle).projectInstructionsHash}`);
    return { next, prompt: capture.stdin };
  };
  const removeRecord = task => records.removeRecord(task.sessionHandle);
  return { server, call, finished, send, removeRecord };
}

test('session send over MCP stdio keeps projectInstructionsHash when the session record is gone (#363)', async t => {
  const repoDir = path.join(tempDir, 'send-repo');
  initRepo(repoDir, {
    'AGENTS.md': 'SEND RULE\n',
    '.agents/coagent8.json': JSON.stringify({ schemaVersion: 1, instructions: ['AGENTS.md'] }),
  });
  writeConfig({ projects: [{ root: repoDir, ref: 'HEAD' }] });
  const { call, finished, send, removeRecord } = await startServer(t, repoDir);

  const first = await finished(await call('delegate', { task: 'first turn', backend: 'claude', model: 'claude-sonnet-4-6' }));
  assert.match(readAndRemove(process.env.CLAUDE_FIXTURE_CAPTURE).systemPromptFileContent, /SEND RULE/);
  const hash = getSession(first.sessionHandle).projectInstructionsHash;
  assert.match(hash, /^[a-f0-9]{64}$/);
  t.diagnostic(`first session record hash: ${hash}`);

  // A later turn of the same session holds other instructions before the repository is reset.
  commitFiles(repoDir, { 'AGENTS.md': 'LATER RULE\n' }, 'later');
  await finished(await call('delegate', { task: 'later turn', backend: 'claude', session_handle: first.sessionHandle }));
  assert.match(readAndRemove(process.env.CLAUDE_FIXTURE_CAPTURE).stdin, /LATER RULE/);
  git(repoDir, 'reset', '-q', '--hard', 'HEAD~1');
  removeRecord(first);
  const back = await send(first, 'back turn');
  assert.match(back.prompt, /\[PROJECT INSTRUCTIONS\][\s\S]*SEND RULE[\s\S]*\[END PROJECT INSTRUCTIONS\]/);

  // Unchanged instructions are not sent again.
  removeRecord(back.next);
  const second = await send(back.next, 'second turn');
  assert.doesNotMatch(second.prompt, /\[PROJECT INSTRUCTIONS\]/);
  assert.equal(getSession(second.next.sessionHandle).projectInstructionsHash, hash);

  // A task record written before the hash was stored still continues and gets the instructions.
  const { projectInstructionsHash: _hash, ...old } = readTask(second.next.taskHandle);
  await writeTask(old);
  removeRecord(second.next);
  const third = await send(second.next, 'third turn');
  assert.match(third.prompt, /\[PROJECT INSTRUCTIONS\][\s\S]*SEND RULE[\s\S]*\[END PROJECT INSTRUCTIONS\]\n[\s\S]*third turn/);
  assert.equal(getSession(third.next.sessionHandle).projectInstructionsHash, hash);

  // The project is removed: the turn is told once that the instructions no longer apply.
  writeConfig({});
  removeRecord(third.next);
  const fourth = await send(third.next, 'fourth turn');
  assert.match(
    fourth.prompt,
    /\[PROJECT INSTRUCTIONS\] The earlier project instructions of this session no longer apply\.\n[\s\S]*fourth turn/,
  );
  assert.equal(getSession(fourth.next.sessionHandle).projectInstructionsHash, undefined);
});

test('session send over MCP stdio sends the instructions again after a failed turn (#396)', async t => {
  const { repoDir, use } = initVersionedRepo('failed-send-repo');
  use('v1');
  const { call, finished, send, removeRecord } = await startServer(t, repoDir);
  const first = await finished(await call('delegate', { task: 'first turn', backend: 'claude', model: 'claude-sonnet-4-6' }));
  readAndRemove(process.env.CLAUDE_FIXTURE_CAPTURE);

  use('v2');
  const failing = await startServer(t, repoDir, { CLAUDE_FIXTURE_SCENARIO: 'no-result' });
  const started = await failing.call('delegate', { task: 'doomed turn', backend: 'claude', session_handle: first.sessionHandle });
  const deadline = Date.now() + 60_000;
  let failed = readTask(started.structuredContent.taskHandle);
  while (failed.state === 'running') {
    assert.ok(Date.now() < deadline, 'the failing turn ends in time');
    await delay(25);
    failed = readTask(failed.taskHandle);
  }
  assert.equal(failed.state, 'failed');
  assert.match(readAndRemove(process.env.CLAUDE_FIXTURE_CAPTURE).stdin, /FAILED RULE V2/);
  assert.equal(failed.projectInstructionsHash, UNKNOWN_INSTRUCTIONS_HASH);

  use('v1');
  removeRecord(failed);
  const back = await send(failed, 'back turn');
  assert.match(back.prompt, BLOCK_V1);
});

test('a resumed Claude turn passes the instructions file again, and none once the project is removed (#363)', async () => {
  const repoDir = path.join(tempDir, 'resume-file-repo');
  initRepo(repoDir, {
    'AGENTS.md': 'RESUMED RULE\n',
    '.agents/coagent8.json': JSON.stringify({ schemaVersion: 1, instructions: ['AGENTS.md'] }),
  });
  writeConfig({ projects: [{ root: repoDir, ref: 'HEAD' }] });
  const first = await executeTask('one', 'one', { backend: 'claude', model: 'claude-sonnet-4-6' }, repoDir);
  readAndRemove(process.env.CLAUDE_FIXTURE_CAPTURE);
  const turn = async task => {
    const result = await executeTask(task, task, { backend: 'claude', session_handle: first.sessionHandle }, repoDir);
    assert.equal(result.isError, false);
    const capture = readAndRemove(process.env.CLAUDE_FIXTURE_CAPTURE);
    assert.ok(capture.argv.includes('--resume'));
    return capture;
  };

  const resumed = await turn('two');
  const file = resumed.argv[resumed.argv.indexOf('--append-system-prompt-file') + 1];
  assert.ok(resumed.argv.includes('--append-system-prompt-file'), 'a compaction rebuilds the system prompt from this turn');
  assert.ok(!resumed.argv.includes('--append-system-prompt'));
  assert.ok(resumed.systemPromptFileContent.startsWith(`${CLAUDE_TURN_SYSTEM_PROMPT}\n\n`));
  assert.match(resumed.systemPromptFileContent, /RESUMED RULE/);
  assert.equal(fs.existsSync(file), false, 'the artifact is removed after the resumed turn');
  assert.doesNotMatch(resumed.stdin, /PROJECT INSTRUCTIONS/);

  writeConfig({});
  const removed = await turn('three');
  assert.ok(!removed.argv.includes('--append-system-prompt-file'));
  assert.equal(removed.argv[removed.argv.indexOf('--append-system-prompt') + 1], CLAUDE_TURN_SYSTEM_PROMPT);
  assert.match(removed.stdin, /no longer apply/);
});

/** Starts a `delegate` turn on the task's session, ends its server while the CLI works and waits for the end of the CLI's process group. */
async function interruptTurn(t, repoDir, task, message) {
  const { server, call } = await startServer(t, repoDir, { CLAUDE_FIXTURE_SCENARIO: 'interruptible' });
  const started = await call('delegate', { task: message, backend: 'claude', session_handle: task.sessionHandle });
  const deadline = Date.now() + 60_000;
  const received = () => {
    try {
      return JSON.parse(fs.readFileSync(process.env.CLAUDE_FIXTURE_CAPTURE, 'utf8')).stdin.includes(message);
    } catch {
      return false;
    }
  };
  while (!received()) {
    assert.ok(Date.now() < deadline, 'the CLI received the turn');
    await delay(25);
  }
  server.proc.kill('SIGKILL');
  await server.cleanup();
  // The work tree refuses a new writer while a group of the ended one lives (#186).
  const groups = JSON.parse(fs.readFileSync(path.join(repoDir, '.git', WRITER_RECORD_FILE), 'utf8')).workerGroups ?? [];
  if (process.platform !== 'win32') assert.ok(groups.length, 'the turn recorded its process group');
  await until(
    () => !groups.some(isProcessGroupAlive),
    15_000,
    () => `the process groups ${groups.join(', ')} of the ended server end`,
  );
  readAndRemove(process.env.CLAUDE_FIXTURE_CAPTURE);
  const record = readTask(started.structuredContent.taskHandle);
  assert.equal(record.state, 'interrupted');
  assert.equal(record.nativeSessionId, undefined);
  assert.equal(record.projectInstructionsHash, undefined);
}

test('session send goes by what the CLI session last heard, over all its session records (#363)', async t => {
  const repoDir = path.join(tempDir, 'native-state-repo');
  initRepo(repoDir, {
    'AGENTS.md': 'RULE A\n',
    '.agents/coagent8.json': JSON.stringify({ schemaVersion: 1, instructions: ['AGENTS.md'] }),
  });
  const instructionsB = () => commitFiles(repoDir, { 'AGENTS.md': 'RULE B\n' }, 'b');
  const instructionsA = () => git(repoDir, 'reset', '-q', '--hard', 'HEAD~1');
  writeConfig({ projects: [{ root: repoDir, ref: 'HEAD' }] });
  const { call, finished, send, removeRecord } = await startServer(t, repoDir);
  const sentA = /\[PROJECT INSTRUCTIONS\][\s\S]*RULE A[\s\S]*\[END PROJECT INSTRUCTIONS\]/;
  const cleared = /The earlier project instructions of this session no longer apply\./;

  const t1 = await finished(await call('delegate', { task: 'one', backend: 'claude', model: 'claude-sonnet-4-6' }));
  const t2 = await finished(await call('delegate', { task: 'two', backend: 'claude', session_handle: t1.sessionHandle }));
  readAndRemove(process.env.CLAUDE_FIXTURE_CAPTURE);
  removeRecord(t2);
  instructionsB();
  const t3 = await send(t2, 'three');
  assert.match(t3.prompt, /RULE B/);
  instructionsA();
  removeRecord(t3.next);
  const t4 = await send(t1, 'four');
  assert.match(t4.prompt, sentA, 'another session record heard B since');

  // An interrupted turn leaves nothing to know by: the instructions are sent again.
  instructionsB();
  await interruptTurn(t, repoDir, t4.next, 'doomed five');
  instructionsA();
  removeRecord(t4.next);
  const t6 = await send(t4.next, 'six');
  assert.match(t6.prompt, sentA);

  // With the project removed, the line is sent once, and not again once it is known to hold none.
  await interruptTurn(t, repoDir, t6.next, 'doomed seven');
  writeConfig({});
  removeRecord(t6.next);
  const t8 = await send(t6.next, 'eight');
  assert.match(t8.prompt, cleared);
  assert.equal(t8.next.projectInstructionsHash, null);
  removeRecord(t8.next);
  const t9 = await send(t8.next, 'nine');
  assert.doesNotMatch(t9.prompt, cleared);
});

test('the records of one CLI session say what a replacing session record holds (#363)', async () => {
  const workspace = path.join(tempDir, 'records-workspace');
  fs.mkdirSync(workspace, { recursive: true });
  const [a, b] = ['a', 'b'].map(letter => letter.repeat(64));
  let minute = 0;
  const record = async (sessionHandle, fields) => {
    const task = {
      schemaVersion: 1,
      taskHandle: createTaskHandle(),
      state: 'completed',
      role: 'delegate',
      workspace,
      sessionHandle,
      backend: 'claude',
      model: null,
      serverPid: process.pid,
      startedAt: new Date(Date.UTC(2026, 0, 1, 0, ++minute)).toISOString(),
      ...fields,
    };
    await writeTask(task);
    return task;
  };
  const state = () =>
    carriedInstructionsHash(nativeSessionTasks('delegate', 'claude', workspace, 'native-1').map(t => t.projectInstructionsHash));
  const first = await record('s1', { nativeSessionId: 'native-1', projectInstructionsHash: a });
  await record('other', { nativeSessionId: 'native-2', projectInstructionsHash: b });
  await record('other', { state: 'interrupted' });
  assert.equal(state(), a, 'records of another CLI session do not count');
  await record('s2', { nativeSessionId: 'native-1', projectInstructionsHash: null });
  assert.equal(state(), undefined, 'known to hold none');
  await record('s3', { state: 'interrupted', continues: first.taskHandle });
  assert.equal(state(), UNKNOWN_INSTRUCTIONS_HASH, 'an interrupted continuation under a new session record');
  await record('s4', { nativeSessionId: 'native-1', projectInstructionsHash: b });
  assert.equal(state(), b);
  await record('s4', { nativeSessionId: 'native-1' });
  assert.equal(state(), UNKNOWN_INSTRUCTIONS_HASH, 'a record without the field');
  assert.equal(carriedInstructionsHash([null, undefined]), undefined, 'no record names a hash');
});
