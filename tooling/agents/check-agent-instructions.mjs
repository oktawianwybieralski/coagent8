// Instruction budget and loading lint (#368), run by `npm run lint:agents`:
// - AGENTS.md under 200 lines (Claude Code guidance);
// - each Codex AGENTS.md chain under 32 KiB (`project_doc_max_bytes`);
// - every `.agents/rules/**/*.md` has valid Antigravity frontmatter;
// - every Antigravity instruction file (rules, AGENTS.md, GEMINI.md) under 24,000 bytes;
// - nested `.agents/rules/` folders registered in `.agents/rules.json`;
// - always-on set under 20,000 tokens at the densest documented tokenizer rate;
// - generated Claude Code rule wrappers current.
//
// Usage: `node tooling/agents/check-agent-instructions.mjs [--root <dir>]`

import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { DEFAULT_ROOT, listRuleFiles, readFrontmatter, registrationProblems } from './agent-rules.mjs';
import { describeProblems, findProblems, listTargetFiles, TARGET_DIR } from './claude-rules.mjs';

/** AGENTS.md must stay under this line count. */
export const AGENTS_LINE_LIMIT = 200;

/** Each Codex chain of AGENTS.md files must stay under 32 KiB. */
export const CODEX_CHAIN_LIMIT = 32 * 1024;

/** Each Antigravity instruction file must stay under 24,000 bytes. */
export const RULE_FILE_LIMIT = 24000;

/** Always-on token estimate must stay under Antigravity's 20,000-token budget. */
export const ALWAYS_ON_TOKEN_LIMIT = 20000;

// Conservative byte-per-token rate: Claude's 3.5 chars/token adjusted for the
// newer tokenizer's ~30% higher token count (~2.69 bytes/token).
export const BYTES_PER_TOKEN = 3.5 / 1.3;

const FOLDER_FILES = ['AGENTS.md', 'GEMINI.md'];
const SKIPPED_FOLDERS = new Set(['.git', 'node_modules', '.artifacts', 'dist', 'build', 'coverage', 'target', '.task']);
const INLINE_INCLUDE = /@\[[^\]\n]*\]\([^)\n]*\)/;

function bytesOf(root, relPath) {
  return statSync(path.join(root, relPath)).size;
}

/** Number of lines in `text`, without counting a trailing line break. */
export function lineCount(text) {
  if (text === '') return 0;
  return text.replace(/\r?\n$/, '').split(/\r?\n/).length;
}

/** Lists every file matching `names` below `root` outside skipped folders. */
export function listNamedFiles(root, names) {
  const found = [];
  const walk = (dir, rel) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        if (SKIPPED_FOLDERS.has(entry.name)) continue;
        walk(path.join(dir, entry.name), rel ? `${rel}/${entry.name}` : entry.name);
      } else if (names.includes(entry.name)) {
        found.push(rel ? `${rel}/${entry.name}` : entry.name);
      }
    }
  };
  walk(root, '');
  return found.sort();
}

/** Every AGENTS.md below `root` outside skipped folders, `/` separated, sorted. */
export function listAgentsFiles(root) {
  return listNamedFiles(root, ['AGENTS.md']);
}

/** Codex chains: every AGENTS.md from the root down to each folder holding one. */
export function codexChains(root) {
  const files = new Set(listAgentsFiles(root));
  return [...files].map(file => {
    const parts = file.split('/').slice(0, -1);
    const chain = ['AGENTS.md'];
    for (let i = 1; i <= parts.length; i += 1) {
      chain.push(`${parts.slice(0, i).join('/')}/AGENTS.md`);
    }
    const present = chain.filter(link => files.has(link));
    const bytes = present.reduce((sum, link) => sum + bytesOf(root, link), 0) + 2 * (present.length - 1);
    return { file, chain: present, bytes };
  });
}

/**
 * Always-on instruction sets for the repository root and every folder holding
 * an AGENTS.md or GEMINI.md.
 */
export function alwaysOnSets(root, alwaysOnRules) {
  const folders = new Set(['']);
  for (const file of listNamedFiles(root, FOLDER_FILES)) {
    const dir = path.posix.dirname(file);
    folders.add(dir === '.' ? '' : dir);
  }
  return [...folders].sort().map(folder => {
    const parts = folder ? folder.split('/') : [];
    const files = [];
    for (let depth = 0; depth <= parts.length; depth += 1) {
      const dir = parts.slice(0, depth).join('/');
      for (const name of FOLDER_FILES) {
        const file = dir ? `${dir}/${name}` : name;
        if (existsSync(path.join(root, file))) files.push(file);
      }
    }
    files.push(...alwaysOnRules);
    const bytes = files.reduce((sum, file) => sum + bytesOf(root, file), 0);
    const tokens = Math.ceil(bytes / BYTES_PER_TOKEN);
    return { folder: folder || '.', files, bytes, tokens };
  });
}

function claudeLaunchFiles(root) {
  const found = new Set();
  const add = file => {
    if (found.has(file) || !existsSync(path.join(root, file))) return;
    const text = readFileSync(path.join(root, file), 'utf8');
    if (file.startsWith(`${TARGET_DIR}/`) && /^---\r?\npaths:/.test(text)) return;
    found.add(file);
    for (const [, target] of text.matchAll(/^@(\S+)\s*$/gm)) {
      add(path.posix.join(path.posix.dirname(file), target));
    }
  };
  add('CLAUDE.md');
  for (const file of listTargetFiles(root)) {
    if (file.endsWith('.md')) add(file);
  }
  return [...found];
}

/** Reports an Antigravity inline include (`@[label](path)`), which would go unmeasured. */
export function inlineIncludeProblem(file, text) {
  const match = INLINE_INCLUDE.exec(text);
  if (!match) return null;
  return `${file} has an Antigravity inline include ${match[0]}; this lint measures the file without the included text, so measure the expanded size and extend this lint before allowing one`;
}

function fileProblems(file, content) {
  const problems = [];
  const include = inlineIncludeProblem(file, content.toString('utf8'));
  if (include) problems.push(include);
  if (content.length >= RULE_FILE_LIMIT) {
    problems.push(`${file} has ${content.length} bytes, not under ${RULE_FILE_LIMIT}; Antigravity truncates it`);
  }
  return problems;
}

/**
 * Checks instruction budgets, frontmatter, registration and Claude Code rule
 * wrappers under `root`. Returns `{ problems, report }`.
 *
 * @param {string} root
 */
export function checkInstructions(root) {
  const problems = [];
  const report = [];

  const agentsText = readFileSync(path.join(root, 'AGENTS.md'), 'utf8');
  const lines = lineCount(agentsText);
  report.push(`AGENTS.md: ${lines} lines (limit under ${AGENTS_LINE_LIMIT})`);
  if (lines >= AGENTS_LINE_LIMIT) {
    problems.push(`AGENTS.md has ${lines} lines, not under ${AGENTS_LINE_LIMIT}; move details to a rule`);
  }

  for (const file of listNamedFiles(root, FOLDER_FILES)) {
    problems.push(...fileProblems(file, readFileSync(path.join(root, file))));
  }

  for (const { file, chain, bytes } of codexChains(root)) {
    report.push(`Codex chain to ${file}: ${bytes} bytes (limit under ${CODEX_CHAIN_LIMIT})`);
    if (bytes >= CODEX_CHAIN_LIMIT) {
      problems.push(`Codex chain ${chain.join(' + ')} has ${bytes} bytes, not under ${CODEX_CHAIN_LIMIT}; Codex drops what follows`);
    }
  }

  const ruleFiles = listRuleFiles(root);
  const alwaysOnRules = [];
  for (const file of ruleFiles) {
    const content = readFileSync(path.join(root, file));
    const { fields, problems: found } = readFrontmatter(content.toString('utf8'));
    for (const problem of found) problems.push(`${file}: frontmatter ${problem}`);
    problems.push(...fileProblems(file, content));
    if (fields.trigger === 'always_on') alwaysOnRules.push(file);
  }
  for (const set of alwaysOnSets(root, alwaysOnRules)) {
    report.push(
      `Always on in workspace ${set.folder} (${set.files.length} files): ${set.bytes} bytes, at most about ${set.tokens} tokens at ${BYTES_PER_TOKEN.toFixed(2)} bytes per token (limit under ${ALWAYS_ON_TOKEN_LIMIT})`,
    );
    if (set.tokens >= ALWAYS_ON_TOKEN_LIMIT) {
      problems.push(
        `Always-on instructions of workspace ${set.folder} (${set.files.join(', ')}) are about ${set.tokens} tokens, not under ${ALWAYS_ON_TOKEN_LIMIT}; Antigravity demotes the largest`,
      );
    }
  }

  const launch = claudeLaunchFiles(root);
  const launchBytes = launch.reduce((sum, file) => sum + bytesOf(root, file), 0);
  report.push(
    `Claude Code at launch (${launch.length} files): ${launchBytes} bytes, at most about ${Math.ceil(launchBytes / BYTES_PER_TOKEN)} tokens at ${BYTES_PER_TOKEN.toFixed(2)} bytes per token (no limit)`,
  );

  problems.push(...registrationProblems(root, ruleFiles));

  try {
    const wrappers = findProblems(root);
    if (wrappers.problems.length > 0) {
      problems.push(describeProblems(wrappers.problems).trimEnd());
    }
    report.push(`Claude Code wrappers: ${wrappers.count} rules`);
  } catch (error) {
    problems.push(`Claude Code wrappers not checked: ${error.message}`);
  }
  return { problems, report };
}

function parseArgs(argv) {
  if (argv.length === 0) return DEFAULT_ROOT;
  if (argv[0] === '--root' && argv[1] && argv.length === 2) {
    return path.resolve(argv[1]);
  }
  throw new Error(`Unknown arguments: ${argv.join(' ')}`);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  try {
    const { problems, report } = checkInstructions(parseArgs(process.argv.slice(2)));
    process.stdout.write(`${report.join('\n')}\n`);
    if (problems.length > 0) {
      process.stderr.write(`${problems.join('\n')}\n`);
      process.exit(1);
    }
    process.stdout.write('Agent instructions: every budget holds.\n');
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    process.exit(1);
  }
}
