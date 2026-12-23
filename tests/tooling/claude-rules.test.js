'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const SCRIPT = path.join(REPO_ROOT, 'tooling', 'agents', 'claude-rules.mjs');

const SOURCES = {
  '.agents/rules/core/00-core.md': '---\ntrigger: always_on\ndescription: Core\n---\n\n# Core\n',
  '.agents/rules/10-always.md': '---\ntrigger: always_on\n---\n\n# Always\n',
  '.agents/rules/12-decide.md':
    '---\ntitle: Release workflow\ntrigger: model_decision\ndescription: Read before a review (PRs)\n---\n\n# Decide\n',
  '.agents/rules/13-manual.md': '---\ntrigger: manual\n---\n\n# Manual\n',
  '.agents/rules/14-code.md': '---\ntrigger: glob\nglobs: "src/**, *.cjs"\ndescription: Code\n---\n\n# Code\n',
  '.agents/rules/15-single.md': '---\ntrigger: glob\nglob: "tests/**"\n---\n\n# Single\n',
};

function put(root, relPath, content) {
  const target = path.join(root, relPath);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, content, 'utf8');
}

function read(root, relPath) {
  return fs.readFileSync(path.join(root, relPath), 'utf8');
}

function withRoot(files, run) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent8-claude-rules-'));
  try {
    for (const [relPath, content] of Object.entries(files)) {
      if (content !== null) put(root, relPath, content);
    }
    return run(root);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

function cli(root, ...args) {
  return spawnSync(process.execPath, [SCRIPT, ...args, '--root', root], {
    encoding: 'utf8',
    timeout: 15000,
    windowsHide: true,
  });
}

test('agent-rules reads valid rule frontmatter including optional title and rejects unknown keys', async () => {
  const { readFrontmatter, globPatterns, formatYamlScalar } = await import('../../tooling/agents/agent-rules.mjs');
  const ok = readFrontmatter('---\ntitle: Release workflow\ntrigger: model_decision\ndescription: Read before release\n---\n# Body\n');
  assert.deepEqual(ok.problems, []);
  assert.equal(ok.fields.title, 'Release workflow');
  assert.equal(ok.fields.trigger, 'model_decision');

  const unknownKey = readFrontmatter('---\ntrigger: always_on\nauthor: test\n---\n');
  assert.ok(unknownKey.problems.some(p => /unknown key "author"/.test(p)));

  assert.deepEqual(globPatterns({ globs: 'src/**, tests/**, ' }), ['src/**', 'tests/**']);
  assert.equal(formatYamlScalar("Read the owner's guide"), "Read the owner's guide");
  assert.equal(formatYamlScalar('Use "quotes" #1'), '"Use \\"quotes\\" #1"');
});

test('claude-rules writes and checks wrappers for every trigger kind', async () => {
  const { findProblems, GENERATED_MARKER, wrapperPath, writeWrappers } = await import('../../tooling/agents/claude-rules.mjs');
  withRoot(SOURCES, root => {
    writeWrappers(root);
    const checked = cli(root);
    assert.equal(checked.status, 0, checked.stderr);
    assert.match(checked.stdout, /6 wrappers .* up to date/);
    assert.deepEqual(findProblems(root).problems, []);

    const globCode = read(root, '.claude/rules/14-code.md');
    assert.ok(globCode.startsWith('---\npaths:\n  - "src/**"\n  - "*.cjs"\n---\n\n'));
    assert.doesNotMatch(globCode, /^@/m);
    assert.ok(globCode.includes('Read `.agents/rules/14-code.md`'));

    assert.ok(read(root, '.claude/rules/15-single.md').startsWith('---\npaths:\n  - "tests/**"\n---\n\n'));

    const modelDecision = read(root, '.claude/rules/12-decide.md');
    assert.ok(modelDecision.startsWith(GENERATED_MARKER));
    assert.doesNotMatch(modelDecision, /^@/m);
    assert.ok(
      modelDecision.includes(
        'Rule `.agents/rules/12-decide.md` (path from the repository root), not loaded here. Read before a review (PRs). At that moment',
      ),
    );

    for (const source of ['.agents/rules/core/00-core.md', '.agents/rules/10-always.md', '.agents/rules/13-manual.md']) {
      const target = wrapperPath(source);
      const text = read(root, target);
      const importLine = text.split('\n').find(line => line.startsWith('@'));
      assert.ok(importLine, `${target} has import line`);
      assert.equal(path.posix.join(path.posix.dirname(target), importLine.slice(1)), source);
    }
  });
});

test('claude-rules strips trailing periods in model_decision descriptions and tolerates CRLF', async () => {
  const { writeWrappers } = await import('../../tooling/agents/claude-rules.mjs');
  withRoot(
    {
      '.agents/rules/18-dot.md': '---\ntrigger: model_decision\ndescription: "Read before a skill."\n---\n',
    },
    root => {
      writeWrappers(root);
      const file = path.join(root, '.claude/rules/18-dot.md');
      assert.match(fs.readFileSync(file, 'utf8'), /not loaded here\. Read before a skill\. At that moment/);
      fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace(/\n/g, '\r\n'));
      assert.equal(cli(root).status, 0);
    },
  );
});

test('claude-rules reports and fixes missing, stale and orphan wrappers', async () => {
  const { FIX_COMMAND, writeWrappers } = await import('../../tooling/agents/claude-rules.mjs');
  withRoot(SOURCES, root => {
    writeWrappers(root);

    // Missing wrapper
    fs.rmSync(path.join(root, '.claude/rules/core/00-core.md'));
    let failed = cli(root, '--check');
    assert.equal(failed.status, 1);
    assert.match(failed.stderr, /\.claude\/rules\/core\/00-core\.md is missing/);
    assert.ok(failed.stderr.includes(FIX_COMMAND));
    assert.equal(cli(root, '--write').status, 0);
    assert.equal(cli(root).status, 0);

    // Stale wrapper after trigger change and after hand edit
    put(root, '.agents/rules/10-always.md', SOURCES['.agents/rules/15-single.md']);
    failed = cli(root, '--check');
    assert.equal(failed.status, 1);
    assert.match(failed.stderr, /\.claude\/rules\/10-always\.md differs/);
    assert.equal(cli(root, '--write').status, 0);
    assert.match(read(root, '.claude/rules/10-always.md'), /^---\npaths:/);

    // Orphan wrapper and empty folder removal
    fs.rmSync(path.join(root, '.agents/rules/core'), { recursive: true });
    failed = cli(root, '--check');
    assert.equal(failed.status, 1);
    assert.match(failed.stderr, /\.claude\/rules\/core\/00-core\.md has no source/);
    assert.equal(cli(root, '--write').status, 0);
    assert.equal(fs.existsSync(path.join(root, '.claude/rules/core')), false);
  });
});

test('claude-rules refuses foreign files without overwriting or deleting anything', async () => {
  const { writeWrappers } = await import('../../tooling/agents/claude-rules.mjs');
  withRoot(SOURCES, root => {
    writeWrappers(root);
    put(root, '.claude/rules/10-always.md', '# Hand-made\n');
    fs.rmSync(path.join(root, '.claude/rules/12-decide.md'));

    const failed = cli(root, '--check');
    assert.equal(failed.status, 1);
    assert.match(failed.stderr, /10-always\.md is not a generated wrapper/);

    const written = cli(root, '--write');
    assert.equal(written.status, 1);
    assert.equal(read(root, '.claude/rules/10-always.md'), '# Hand-made\n');
    assert.equal(fs.existsSync(path.join(root, '.claude/rules/12-decide.md')), false);
  });
});

test('claude-rules refuses invalid source frontmatter before writing', async () => {
  const { writeWrappers } = await import('../../tooling/agents/claude-rules.mjs');
  const invalidSources = [
    ['# Bad\n', /does not start with a --- line/],
    ['---\ntrigger: always\n---\n', /trigger "always", not one of/],
    ['---\ntrigger: model_decision\n---\n', /model_decision without description/],
    ['---\ntrigger: glob\nglobs: " , "\n---\n', /glob without globs/],
    ['---\ntrigger: glob\nglobs: src/**\n---\n', /globs outside the accepted YAML/],
  ];
  for (const [content, pattern] of invalidSources) {
    withRoot({ '.agents/rules/10-bad.md': content }, root => {
      assert.throws(() => writeWrappers(root), pattern, content);
      assert.equal(fs.existsSync(path.join(root, '.claude/rules')), false, content);
      const failed = cli(root);
      assert.equal(failed.status, 1, content);
      assert.match(failed.stderr, /10-bad\.md: frontmatter/, content);
    });
  }
});

test('repository rule wrappers are up to date with .agents/rules', async () => {
  const { DEFAULT_ROOT } = await import('../../tooling/agents/agent-rules.mjs');
  const { findProblems } = await import('../../tooling/agents/claude-rules.mjs');
  const { count, problems } = findProblems(DEFAULT_ROOT);
  assert.ok(count > 0);
  assert.deepEqual(problems, []);
});
