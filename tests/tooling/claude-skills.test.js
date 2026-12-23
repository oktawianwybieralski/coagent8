'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const SCRIPT = path.join(REPO_ROOT, 'tooling', 'agents', 'claude-skills.mjs');

const SOURCES = {
  '.agents/skills/plain/SKILL.md': "---\nname: plain\ndescription: Use when the owner's plain check runs.\n---\n\n# Plain\n",
  '.agents/skills/quoted/SKILL.md': [
    '---',
    'name: quoted',
    'description: "Use when: a \\"probe\\" #1 runs."',
    'when_to_use: "Say: go #now"',
    'paths: "src/**"',
    'license: MIT',
    '---',
    '',
    '# Quoted',
    '',
  ].join('\n'),
  '.agents/skills/THIRD_PARTY.md': '# Ignored non-directory\n',
};

function put(root, relPath, content) {
  const target = path.join(root, relPath);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, content, 'utf8');
}

function wrapper(root, name) {
  return fs.readFileSync(path.join(root, '.claude/skills', name, 'SKILL.md'), 'utf8');
}

function withRoot(files, run) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent8-claude-skills-'));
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

test('claude-skills writes and checks wrappers using the shared frontmatter reader', async () => {
  const { findProblems, GENERATED_MARKER, parseFrontmatter, writeWrappers } = await import('../../tooling/agents/claude-skills.mjs');
  withRoot(SOURCES, root => {
    writeWrappers(root);
    const checked = cli(root);
    assert.equal(checked.status, 0, checked.stderr);
    assert.match(checked.stdout, /2 wrappers .* up to date/);
    assert.deepEqual(findProblems(root).problems, []);

    const plain = wrapper(root, 'plain');
    assert.ok(plain.includes(GENERATED_MARKER));
    assert.ok(plain.includes('`.agents/skills/plain/SKILL.md`'));
    assert.equal(parseFrontmatter(plain, 'plain').description, "Use when the owner's plain check runs.");

    const quoted = wrapper(root, 'quoted');
    assert.deepEqual(parseFrontmatter(quoted, 'quoted'), {
      name: 'quoted',
      description: 'Use when: a "probe" #1 runs.',
      when_to_use: 'Say: go #now',
      paths: 'src/**',
    });
    assert.equal(quoted.includes('license:'), false);
    assert.equal(fs.existsSync(path.join(root, '.claude/skills/THIRD_PARTY.md')), false);
  });
});

test('claude-skills detects and fixes missing, stale and orphan wrappers and tolerates CRLF', async () => {
  const { FIX_COMMAND, writeWrappers } = await import('../../tooling/agents/claude-skills.mjs');
  withRoot(SOURCES, root => {
    writeWrappers(root);

    // CRLF is not stale
    const plainFile = path.join(root, '.claude/skills/plain/SKILL.md');
    fs.writeFileSync(plainFile, fs.readFileSync(plainFile, 'utf8').replace(/\n/g, '\r\n'));
    assert.equal(cli(root).status, 0);

    // Missing
    fs.rmSync(path.join(root, '.claude/skills/plain'), { recursive: true });
    let failed = cli(root, '--check');
    assert.equal(failed.status, 1);
    assert.match(failed.stderr, /\.claude\/skills\/plain\/SKILL\.md is missing/);
    assert.ok(failed.stderr.includes(FIX_COMMAND));
    assert.equal(cli(root, '--write').status, 0);
    assert.equal(cli(root).status, 0);

    // Stale
    put(root, '.agents/skills/plain/SKILL.md', '---\nname: plain\ndescription: Updated.\n---\n');
    failed = cli(root, '--check');
    assert.equal(failed.status, 1);
    assert.match(failed.stderr, /\.claude\/skills\/plain\/SKILL\.md differs/);
    assert.equal(cli(root, '--write').status, 0);
    assert.match(wrapper(root, 'plain'), /Updated\./);

    // Orphan
    fs.rmSync(path.join(root, '.agents/skills/plain'), { recursive: true });
    failed = cli(root, '--check');
    assert.equal(failed.status, 1);
    assert.match(failed.stderr, /\.claude\/skills\/plain has no source skill/);
    assert.equal(cli(root, '--write').status, 0);
    assert.equal(fs.existsSync(path.join(root, '.claude/skills/plain')), false);
  });
});

test('claude-skills refuses foreign files and extra files without modifying disk', async () => {
  const { writeWrappers } = await import('../../tooling/agents/claude-skills.mjs');
  const handMade = '---\nname: plain\ndescription: Hand-made.\n---\n\nMine.\n';
  withRoot(SOURCES, root => {
    writeWrappers(root);
    put(root, '.claude/skills/plain/SKILL.md', handMade);
    fs.rmSync(path.join(root, '.claude/skills/quoted'), { recursive: true });

    assert.equal(cli(root, '--check').status, 1);
    const written = cli(root, '--write');
    assert.equal(written.status, 1);
    assert.match(written.stderr, /plain\/SKILL\.md is not a generated wrapper/);
    assert.equal(wrapper(root, 'plain'), handMade);
    assert.equal(fs.existsSync(path.join(root, '.claude/skills/quoted')), false);
  });

  withRoot(SOURCES, root => {
    writeWrappers(root);
    put(root, '.claude/skills/plain/extra.md', 'extra\n');
    const failed = cli(root, '--check');
    assert.equal(failed.status, 1);
    assert.match(failed.stderr, /holds files besides the wrapper \(extra\.md\)/);
    assert.equal(cli(root, '--write').status, 1);
  });
});

test('claude-skills rejects invalid frontmatter before writing any wrappers', async () => {
  const { writeWrappers } = await import('../../tooling/agents/claude-skills.mjs');
  const invalidSources = [
    ['name mismatch', '---\nname: other\ndescription: Use when.\n---\n', /"name" must be "bad"/],
    ['missing description', '---\nname: bad\n---\n', /"description" is missing/],
    ['description over 1024', `---\nname: bad\ndescription: ${'x'.repeat(1025)}\n---\n`, /1025 characters, more than 1024/],
    ['no frontmatter', '# Bad\n', /does not start with a --- line/],
    ['unclosed frontmatter', '---\nname: bad\ndescription: Use.\n', /no closing --- line/],
    ['unquoted comment indicator', '---\nname: bad\ndescription: Say "merge #15" here.\n---\n', /outside the accepted YAML/],
    ['unquoted colon space', '---\nname: bad\ndescription: text: example\n---\n', /outside the accepted YAML/],
    ['duplicate key', '---\nname: bad\ndescription: One.\ndescription: Two.\n---\n', /repeats description/],
  ];
  for (const [label, content, pattern] of invalidSources) {
    withRoot({ '.agents/skills/bad/SKILL.md': content }, root => {
      assert.throws(() => writeWrappers(root), pattern, label);
      assert.equal(fs.existsSync(path.join(root, '.claude/skills')), false, label);
      const failed = cli(root);
      assert.equal(failed.status, 1, label);
      assert.match(failed.stderr, pattern, label);
    });
  }
});

test('repository skill wrappers are up to date with .agents/skills', async () => {
  const { DEFAULT_ROOT } = await import('../../tooling/agents/agent-rules.mjs');
  const { findProblems } = await import('../../tooling/agents/claude-skills.mjs');
  const { count, problems } = findProblems(DEFAULT_ROOT);
  assert.ok(count > 0);
  assert.deepEqual(problems, []);
});
