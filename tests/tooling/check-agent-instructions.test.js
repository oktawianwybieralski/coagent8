'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const SCRIPT = path.join(REPO_ROOT, 'tooling', 'agents', 'check-agent-instructions.mjs');
const CHECKLIST_SCRIPT = path.join(REPO_ROOT, 'tooling', 'agents', 'print-coordinator-checklist.mjs');

const rule = (trigger, extra = '') => `---\ntrigger: ${trigger}\n${extra}---\n\n# Rule\n`;

const VALID = {
  'AGENTS.md': '# Agents\n',
  'GEMINI.md': 'Read AGENTS.md.\n',
  'docs/AGENTS.md': '# Docs\n',
  '.agents/rules.json': '{ "entries": [{ "path": "./.agents/rules/core/" }] }\n',
  '.agents/rules/core/00-core.md': rule('always_on', 'description: Core\n'),
  '.agents/rules/10-always.md': rule('always_on'),
  '.agents/rules/12-decide.md': rule('model_decision', 'description: When\n'),
  '.agents/rules/14-code.md': rule('glob', 'globs: "src/**"\n'),
};

function put(root, relPath, content) {
  const target = path.join(root, relPath);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, content, 'utf8');
}

function cli(root, ...args) {
  return spawnSync(process.execPath, [SCRIPT, ...args, '--root', root], {
    encoding: 'utf8',
    timeout: 15000,
    windowsHide: true,
  });
}

async function withRoot(changes, run, { wrappers = true } = {}) {
  const { writeWrappers } = await import('../../tooling/agents/claude-rules.mjs');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent8-instructions-'));
  try {
    for (const [relPath, content] of Object.entries({ ...VALID, ...changes })) {
      if (content !== null) put(root, relPath, content);
    }
    if (wrappers) writeWrappers(root);
    return await run(root);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

test('check-agent-instructions passes on valid root and reports budgets', async () => {
  const { checkInstructions } = await import('../../tooling/agents/check-agent-instructions.mjs');
  await withRoot({}, root => {
    assert.deepEqual(checkInstructions(root).problems, []);
    const passed = cli(root);
    assert.equal(passed.status, 0, passed.stderr);
    assert.match(passed.stdout, /AGENTS\.md: 1 lines/);
    assert.match(passed.stdout, /Codex chain to docs\/AGENTS\.md/);
    assert.match(passed.stdout, /Always on in workspace \. \(4 files\)/);
    assert.match(passed.stdout, /workspace docs \(5 files\)/);
    assert.match(passed.stdout, /every budget holds/);
  });
});

test('check-agent-instructions enforces AGENTS.md line limit, Codex 32 KiB chain and 24,000-byte file limit', async () => {
  const { checkInstructions, CODEX_CHAIN_LIMIT, lineCount, RULE_FILE_LIMIT } =
    await import('../../tooling/agents/check-agent-instructions.mjs');
  assert.equal(lineCount('a\nb\n'), 2);
  assert.equal(lineCount('a\nb'), 2);
  assert.equal(lineCount('a\r\nb\r\n'), 2);

  await withRoot({ 'AGENTS.md': 'x\n'.repeat(199) }, root => {
    assert.deepEqual(checkInstructions(root).problems, []);
  });
  await withRoot({ 'AGENTS.md': 'x\n'.repeat(200) }, root => {
    assert.ok(checkInstructions(root).problems.some(p => /AGENTS\.md has 200 lines/.test(p)));
    assert.equal(cli(root).status, 1);
  });

  const rootFill = 'x'.repeat(16000);
  const chainFill = total => 'x'.repeat(total - 2 - rootFill.length);
  await withRoot({ 'AGENTS.md': rootFill, 'docs/AGENTS.md': chainFill(CODEX_CHAIN_LIMIT - 1) }, root => {
    assert.deepEqual(checkInstructions(root).problems, []);
  });
  await withRoot({ 'AGENTS.md': rootFill, 'docs/AGENTS.md': chainFill(CODEX_CHAIN_LIMIT) }, root => {
    assert.ok(checkInstructions(root).problems.some(p => /Codex chain AGENTS\.md \+ docs\/AGENTS\.md has 32768 bytes/.test(p)));
  });
  await withRoot({ 'node_modules/pkg/AGENTS.md': 'x'.repeat(CODEX_CHAIN_LIMIT) }, root => {
    assert.deepEqual(checkInstructions(root).problems, []);
  });

  const head = rule('model_decision', 'description: Big\n');
  await withRoot({ '.agents/rules/12-decide.md': head + 'x'.repeat(RULE_FILE_LIMIT - 1 - head.length) }, root => {
    assert.deepEqual(checkInstructions(root).problems, []);
  });
  await withRoot({ '.agents/rules/12-decide.md': head + 'x'.repeat(RULE_FILE_LIMIT - head.length) }, root => {
    assert.ok(checkInstructions(root).problems.some(p => /12-decide\.md has 24000 bytes, not under 24000/.test(p)));
  });
  await withRoot({ 'GEMINI.md': 'x'.repeat(RULE_FILE_LIMIT) }, root => {
    assert.ok(checkInstructions(root).problems.some(p => /GEMINI\.md has 24000 bytes/.test(p)));
  });
});

test('check-agent-instructions enforces always_on token budget, rules.json registration, inline includes and wrappers', async () => {
  const { ALWAYS_ON_TOKEN_LIMIT, BYTES_PER_TOKEN, checkInstructions } = await import('../../tooling/agents/check-agent-instructions.mjs');
  assert.equal(BYTES_PER_TOKEN, 3.5 / 1.3);
  assert.ok(60000 / 3.5 < ALWAYS_ON_TOKEN_LIMIT);

  const bigRules = (trigger, count, bytes) =>
    Object.fromEntries(
      Array.from({ length: count }, (_, i) => [`.agents/rules/${21 + i}-big.md`, rule(trigger, 'description: Big\n') + 'x'.repeat(bytes)]),
    );

  await withRoot(bigRules('always_on', 3, 20000), root => {
    assert.ok(checkInstructions(root).problems.some(p => /Always-on instructions of workspace \./.test(p)));
  });
  await withRoot(bigRules('model_decision', 3, 20000), root => {
    assert.deepEqual(checkInstructions(root).problems, []);
  });

  const registryCases = [
    [null, /\.agents\/rules\.json is missing/],
    ['{', /not valid JSON/],
    ['{ "inherits": [] }\n', /has no "entries" list/],
    ['{ "entries": [{ "path": ".agents/rules" }] }\n', /does not register \.agents\/rules\/core/],
    ['{ "entries": [{ "path": ".agents/rules/core", "exclude": ["00-core.md"] }] }\n', /has filter "exclude"/],
    ['{ "entries": [{ "path": ".agents/rules/core", "include_only": ["00-core.md"] }] }\n', /has filter "include_only"/],
    ['{ "inherits": [], "entries": [{ "path": ".agents/rules/core" }] }\n', /has key "inherits"/],
  ];
  for (const [content, pattern] of registryCases) {
    await withRoot({ '.agents/rules.json': content }, root => {
      assert.ok(
        checkInstructions(root).problems.some(p => pattern.test(p)),
        String(content),
      );
    });
  }

  // Inline include refused
  await withRoot({ '.agents/rules/10-always.md': `${rule('always_on')}See @[x](../11.md).\n` }, root => {
    assert.ok(checkInstructions(root).problems.some(p => /Antigravity inline include/.test(p)));
  });

  // Missing wrappers refused
  await withRoot(
    {},
    root => {
      assert.ok(checkInstructions(root).problems.some(p => /\.claude\/rules\/10-always\.md is missing/.test(p)));
    },
    { wrappers: false },
  );
});

test('print-coordinator-checklist prints the checklist and falls back gracefully when missing', async () => {
  const { readChecklist } = await import('../../tooling/agents/print-coordinator-checklist.mjs');
  const ran = spawnSync(process.execPath, [CHECKLIST_SCRIPT], {
    encoding: 'utf8',
    timeout: 15000,
    windowsHide: true,
  });
  assert.equal(ran.status, 0, ran.stderr);
  assert.match(ran.stdout, /# Coordinator checklist/);

  const missing = readChecklist(path.join(os.tmpdir(), 'coagent8-nonexistent-checklist-file.md'));
  assert.match(missing, /Coordinator checklist could not be read/);
});

test('repository agent instructions pass checkInstructions', async () => {
  const { DEFAULT_ROOT } = await import('../../tooling/agents/agent-rules.mjs');
  const { checkInstructions } = await import('../../tooling/agents/check-agent-instructions.mjs');
  const { problems } = checkInstructions(DEFAULT_ROOT);
  assert.deepEqual(problems, []);
});
