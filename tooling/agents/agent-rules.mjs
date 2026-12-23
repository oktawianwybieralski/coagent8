// Reads `.agents/rules` frontmatter and `.agents/rules.json` registration (#368).
//
// Antigravity requires YAML frontmatter with a valid `trigger` in every rule file
// under `.agents/rules/` (`description` for `model_decision`, `globs` or `glob` for
// `glob`) and explicit registration in `.agents/rules.json` for nested folders
// (https://antigravity.google/docs/rules). Frontmatter is parsed in a strict
// single-line YAML subset so Antigravity, Codex and Claude Code agree on every
// value without a third-party YAML dependency.

import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/** Source rules folder relative to the repository root, `/` separated. */
export const RULES_DIR = '.agents/rules';

/** Antigravity's registration file for nested rule folders. */
export const REGISTRY = '.agents/rules.json';

/** Triggers Antigravity accepts; any other value causes it to discard the rule. */
export const TRIGGERS = ['always_on', 'model_decision', 'glob', 'manual'];

/** Repository root, two folders above `tooling/agents/`. */
export const DEFAULT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

const KEY_LINE = /^([A-Za-z][A-Za-z0-9_-]*):(?: (.*))?$/;
// Plain YAML scalar subset: starts with a letter or digit and holds no `: `,
// ` #` or leading YAML indicator; mid-scalar apostrophes are valid YAML 1.2.
const PLAIN = /^[A-Za-z0-9][A-Za-z0-9 ,.()/_'-]*$/;
const DOUBLE_QUOTED = /^"((?:[^"\\]|\\")*)"$/;

// Rule frontmatter keys accepted here (`title` is used by TypeDoc in rule 12).
const RULE_KEYS = new Set(['title', 'trigger', 'description', 'globs', 'glob']);

// Keys accepted in `.agents/rules.json`: filters (`exclude`, `include_only`) and
// `inherits` are refused so no registered rule can be dropped or go unmeasured.
const REGISTRY_KEYS = ['entries'];
const ENTRY_KEYS = ['path'];
const ENTRY_FILTERS = ['exclude', 'include_only'];

/**
 * Formats a string scalar in the accepted single-line YAML subset: plain when
 * unambiguous, otherwise double-quoted as a JSON string.
 *
 * @param {string} value
 * @returns {string}
 */
export function formatYamlScalar(value) {
  return value !== '' && PLAIN.test(value) ? value : JSON.stringify(value);
}

/**
 * Parses single-line `key: value` YAML frontmatter delimited by `---` lines.
 * Returns `fields` (string map), `problems` (empty when valid) and `bodyStart`
 * (index of the first line after the closing `---`, or 0 without frontmatter).
 *
 * @param {string} text
 * @returns {{ fields: Record<string, string>, problems: string[], bodyStart: number }}
 */
export function parseFrontmatterLines(text) {
  const lines = text.split(/\r?\n/);
  if (lines[0] !== '---') {
    return { fields: {}, problems: ['does not start with a --- line'], bodyStart: 0 };
  }
  const end = lines.indexOf('---', 1);
  if (end === -1) {
    return { fields: {}, problems: ['has no closing --- line'], bodyStart: 0 };
  }
  const problems = [];
  const fields = {};
  for (const line of lines.slice(1, end)) {
    const match = KEY_LINE.exec(line);
    if (!match) {
      problems.push(`has a line that is not "key: value": ${line}`);
      continue;
    }
    const [, key, raw = ''] = match;
    if (key in fields) problems.push(`repeats ${key}`);
    const value = raw.trim();
    const quoted = DOUBLE_QUOTED.exec(value);
    if (quoted) fields[key] = quoted[1].replaceAll('\\"', '"');
    else if (value === '' || PLAIN.test(value)) fields[key] = value;
    else problems.push(`has a ${key} outside the accepted YAML: ${value}`);
  }
  return { fields, problems, bodyStart: end + 1 };
}

/**
 * Reads a rule file's frontmatter and checks its keys and trigger invariants.
 *
 * @param {string} text
 * @returns {{ fields: Record<string, string>, problems: string[], bodyStart: number }}
 */
export function readFrontmatter(text) {
  const { fields, problems, bodyStart } = parseFrontmatterLines(text);
  if (bodyStart === 0) return { fields, problems, bodyStart };
  for (const key of Object.keys(fields)) {
    if (!RULE_KEYS.has(key)) problems.push(`has unknown key "${key}"`);
  }
  if (!fields.trigger) problems.push('has no trigger');
  else if (!TRIGGERS.includes(fields.trigger)) {
    problems.push(`has trigger "${fields.trigger}", not one of ${TRIGGERS.join(', ')}`);
  }
  if (fields.trigger === 'model_decision' && !fields.description) {
    problems.push('has trigger model_decision without description');
  }
  if (fields.trigger === 'glob' && globPatterns(fields).length === 0) {
    problems.push('has trigger glob without globs');
  }
  return { fields, problems, bodyStart };
}

/**
 * Comma-separated glob patterns of a `glob` rule (`globs` or singular `glob`),
 * trimmed with empty items removed.
 *
 * @param {Record<string, string>} fields
 * @returns {string[]}
 */
export function globPatterns(fields) {
  const value = fields.globs ?? fields.glob ?? '';
  return value
    .split(',')
    .map(pattern => pattern.trim())
    .filter(Boolean);
}

/**
 * Lists every `.md` file below `.agents/rules` of `root`, recursively, as
 * root-relative `/` paths, sorted within each folder.
 *
 * @param {string} root
 * @returns {string[]}
 */
export function listRuleFiles(root) {
  const base = path.join(root, RULES_DIR);
  if (!existsSync(base)) {
    throw new Error(`Rules directory does not exist: ${RULES_DIR}`);
  }
  const found = [];
  const walk = (dir, rel) => {
    for (const name of readdirSync(dir).sort()) {
      const full = path.join(dir, name);
      const relPath = `${rel}/${name}`;
      if (statSync(full).isDirectory()) walk(full, relPath);
      else if (name.endsWith('.md')) found.push(relPath);
    }
  };
  walk(base, RULES_DIR);
  return found;
}

function normalizePath(value) {
  return path.posix.normalize(value.replace(/\\/g, '/')).replace(/\/$/, '');
}

/**
 * Checks keys of a parsed `.agents/rules.json` object: refuses top-level keys
 * other than `entries`, non-object entries, and entry keys other than `path`.
 *
 * @param {{ entries: unknown[] }} data
 * @returns {string[]}
 */
export function registryKeyProblems(data) {
  const problems = [];
  for (const key of Object.keys(data)) {
    if (!REGISTRY_KEYS.includes(key)) {
      problems.push(`${REGISTRY} has key "${key}"; only ${REGISTRY_KEYS.join(', ')} is used here, so its rules would go unmeasured`);
    }
  }
  data.entries.forEach((entry, index) => {
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
      problems.push(`${REGISTRY} entry ${index} is not an object`);
      return;
    }
    for (const key of Object.keys(entry)) {
      if (ENTRY_FILTERS.includes(key)) {
        problems.push(
          `${REGISTRY} entry ${index} (${entry.path}) has filter "${key}", which can drop a registered rule; register the whole folder`,
        );
      } else if (!ENTRY_KEYS.includes(key)) {
        problems.push(`${REGISTRY} entry ${index} has key "${key}"; only ${ENTRY_KEYS.join(', ')} is used here`);
      }
    }
  });
  return problems;
}

/**
 * When a nested folder below `.agents/rules` holds a rule, checks that
 * `.agents/rules.json` is valid JSON with an `entries` list registering each
 * such folder.
 *
 * @param {string} root
 * @param {string[]} ruleFiles
 * @returns {string[]}
 */
export function registrationProblems(root, ruleFiles) {
  const folders = [...new Set(ruleFiles.map(file => path.posix.dirname(file)).filter(dir => dir !== RULES_DIR))];
  if (folders.length === 0) return [];
  const file = path.join(root, REGISTRY);
  if (!existsSync(file)) {
    return [`${REGISTRY} is missing; it must register ${folders.join(', ')}`];
  }
  let data;
  try {
    data = JSON.parse(readFileSync(file, 'utf8'));
  } catch (error) {
    return [`${REGISTRY} is not valid JSON: ${error.message}`];
  }
  if (!Array.isArray(data?.entries)) {
    return [`${REGISTRY} has no "entries" list`];
  }
  const keyProblems = registryKeyProblems(data);
  if (keyProblems.length > 0) return keyProblems;
  const registered = new Set(data.entries.filter(entry => typeof entry?.path === 'string').map(entry => normalizePath(entry.path)));
  return folders
    .filter(folder => !registered.has(folder))
    .map(folder => `${REGISTRY} does not register ${folder}; Antigravity ignores its rules`);
}
