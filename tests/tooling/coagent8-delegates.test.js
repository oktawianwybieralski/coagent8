'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { resolveProjectProfile, inspectConfiguredProjects } = require('../../src/workspace/project-profile.ts');

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const MANIFEST_PATH = '.agents/coagent8.json';
const CLAUDE_SETTINGS_PATH = '.claude/settings.json';
const PLACEHOLDER = '${COAGENT8_PROJECT_FILES}';
const GUARD_ENTRY = 'tooling/agents/agent-command-guard.mjs';

function read(relPath) {
  return fs.readFileSync(path.join(REPO_ROOT, relPath), 'utf8');
}

function importClosure(entries) {
  const found = new Set(entries);
  for (const file of found) {
    const abs = path.join(REPO_ROOT, file);
    const source = fs.readFileSync(abs, 'utf8');
    for (const match of source.matchAll(/\bfrom\s+['"](\.[^'"]+)['"]/g)) {
      const target = path.resolve(path.dirname(abs), match[1]);
      found.add(path.relative(REPO_ROOT, target).split(path.sep).join('/'));
    }
  }
  return [...found].sort();
}

test('repository .claude/settings.json registers SessionStart hooks and PreToolUse command guard', () => {
  const settings = JSON.parse(read(CLAUDE_SETTINGS_PATH));
  assert.deepEqual(settings.attribution, { commit: '', pr: '', sessionUrl: false });
  assert.equal(settings.hooks.Stop, undefined, 'no Stop hook in public repository');

  const sessionCommands = settings.hooks.SessionStart.flatMap(g => g.hooks.map(h => h.command));
  assert.ok(
    sessionCommands.some(c => c.includes('$CLAUDE_PROJECT_DIR/tooling/agents/check-develop-ci.mjs') && c.includes('--hook session-start')),
  );
  assert.ok(
    sessionCommands.some(c => c.includes('$CLAUDE_PROJECT_DIR/tooling/agents/check-worktrees.mjs') && c.includes('--hook session-start')),
  );
  assert.ok(sessionCommands.some(c => c.includes('$CLAUDE_PROJECT_DIR/tooling/agents/print-coordinator-checklist.mjs')));

  const preTool = settings.hooks.PreToolUse.find(g => g.matcher === 'Bash|PowerShell');
  assert.ok(preTool);
  assert.equal(preTool.hooks.length, 1);
  assert.equal(preTool.hooks[0].onFailure, 'block');
  assert.ok(preTool.hooks[0].command.includes('$CLAUDE_PROJECT_DIR/tooling/agents/agent-command-guard.mjs'));
});

test('repository .agents/coagent8.json and delegate settings match import closure and pass project-profile validation', async () => {
  const manifest = JSON.parse(read(MANIFEST_PATH));
  const delegateSettings = JSON.parse(read(manifest.claude.settings));
  const repoSettings = JSON.parse(read(CLAUDE_SETTINGS_PATH));

  assert.deepEqual(Object.keys(manifest).sort(), ['claude', 'files', 'instructions', 'schemaVersion']);
  assert.equal(manifest.schemaVersion, 1);
  assert.deepEqual([...manifest.files].sort(), importClosure([GUARD_ENTRY]));
  assert.deepEqual(Object.keys(delegateSettings).sort(), ['attribution', 'hooks']);
  assert.deepEqual(delegateSettings.attribution, { commit: '', pr: '' });
  assert.deepEqual(Object.keys(delegateSettings.hooks), ['PreToolUse']);
  assert.deepEqual(delegateSettings.hooks.PreToolUse, [
    {
      ...repoSettings.hooks.PreToolUse[0],
      hooks: repoSettings.hooks.PreToolUse[0].hooks.map(h => ({
        ...h,
        command: h.command.replace('$CLAUDE_PROJECT_DIR', PLACEHOLDER),
      })),
    },
  ]);

  // Populate a temporary Git repo from the working tree so resolveProjectProfile validates this exact manifest.
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent8-self-profile-'));
  try {
    const repo = path.join(scratch, 'repo');
    const dataDir = path.join(scratch, 'data');
    const filesToCopy = [MANIFEST_PATH, ...manifest.instructions, manifest.claude.settings, ...manifest.files];
    for (const rel of filesToCopy) {
      const dest = path.join(repo, ...rel.split('/'));
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.writeFileSync(dest, read(rel), 'utf8');
    }
    const git = (...args) => execFileSync('git', ['-C', repo, ...args], { stdio: 'ignore', timeout: 10000, windowsHide: true });
    execFileSync('git', ['init', '-q', '-b', 'develop', repo], { stdio: 'ignore', timeout: 10000, windowsHide: true });
    git('remote', 'add', 'origin', 'https://github.com/oktawianwybieralski/coagent8.git');
    git('add', '.');
    git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'manifest');

    const inspected = await inspectConfiguredProjects([{ root: repo, ref: 'HEAD' }], dataDir);
    assert.equal(inspected.length, 1);
    assert.equal(inspected[0].status, 'ready', inspected[0].error);

    const profile = await resolveProjectProfile(repo, [{ root: repo, ref: 'HEAD' }], dataDir);
    assert.ok(profile);
    assert.ok(profile.claudeSettings);
    const materializedGuard = path.join(profile.filesDir, ...GUARD_ENTRY.split('/'));
    assert.equal(fs.existsSync(materializedGuard), true);
    assert.ok(
      profile.claudeSettings.hooks.PreToolUse[0].hooks[0].command.includes(`${profile.filesDir.split(path.sep).join('/')}/${GUARD_ENTRY}`),
    );

    // Run the materialized guard from profile.filesDir against the repo.
    const denied = spawnSync(process.execPath, [materializedGuard, '--hook', 'pre-tool-use'], {
      cwd: scratch,
      input: JSON.stringify({ cwd: repo, tool_name: 'Bash', tool_input: { command: 'npm publish' } }),
      encoding: 'utf8',
      timeout: 15000,
      windowsHide: true,
    });
    assert.equal(denied.status, 0, denied.stderr);
    assert.equal(JSON.parse(denied.stdout).hookSpecificOutput.permissionDecision, 'deny');

    const allowed = spawnSync(process.execPath, [materializedGuard, '--hook', 'pre-tool-use'], {
      cwd: scratch,
      input: JSON.stringify({ cwd: repo, tool_name: 'Bash', tool_input: { command: 'npm publish --dry-run' } }),
      encoding: 'utf8',
      timeout: 15000,
      windowsHide: true,
    });
    assert.equal(allowed.status, 0, allowed.stderr);
    assert.equal(allowed.stdout, '');
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
});
