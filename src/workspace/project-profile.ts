/**
 * Per-project instruction and Claude Code hook profile resolution, validation, and atomic
 * commit-pinned materialization (#335, owner decision 2026-12-23).
 *
 * @remarks
 * A workspace belongs to a configured project when `git rev-parse --git-common-dir` for both
 * resolves to the same canonical directory (handling linked worktrees while excluding separate
 * clones). All manifest, instruction, hook, and support-file content is read strictly from the
 * commit resolved by `ref`, never from the working tree or a review snapshot copy.
 *
 * @packageDocumentation
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import {
  errorCodeOf,
  ToolError,
  isValidProjectRef,
  type BackendReadContext,
  type DoctorProjectStatus,
  type ProjectClaudeSettings,
  type ProjectConfig,
  type ProjectProfileSummary,
  type ResolvedProjectProfile,
} from '../contracts/index.js';
import { withFileLock } from '../storage/lock.js';
import { readBoundedFile } from '../storage/read.js';
import { isolatedCopyGitEnv, probeGitCommonDir, readGitBlobs, runGit, sanitizeGitRef } from './git.js';
import { canonicalPath } from './identity.js';

const MANIFEST_PATH = '.agents/coagent8.json';
const MAX_MANIFEST_BYTES = 64 * 1024;
const MAX_INSTRUCTION_FILES = 32;
const MAX_INSTRUCTIONS_BYTES = 256 * 1024;
const MAX_CLAUDE_SETTINGS_BYTES = 256 * 1024;
const MAX_PROJECT_FILES = 2000;
const MAX_PROJECT_FILES_BYTES = 16 * 1024 * 1024;
const MAX_PATH_LENGTH = 512;
const PRUNE_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const REGULAR_MODES = new Set(['100644', '100755']);
const LS_TREE_LINE = /^(\d{6}) (blob|tree|commit) ([0-9a-f]{40}|[0-9a-f]{64}) +(\d+|-)\t([\s\S]+)$/;
const UTF8_DECODER = new TextDecoder('utf-8', { fatal: true });
const RESERVED_WINDOWS_SEGMENT = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/i;
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;

/**
 * Hook event names documented at https://code.claude.com/docs/en/hooks (checked 2026-12-23).
 * An unknown event name is refused because Claude Code silently ignores it, so the guard would not run.
 */
const CLAUDE_HOOK_EVENTS: ReadonlySet<string> = new Set([
  'SessionStart',
  'Setup',
  'UserPromptSubmit',
  'UserPromptExpansion',
  'PreSkillShellCommand',
  'PreToolUse',
  'PermissionRequest',
  'PermissionDenied',
  'PostToolUse',
  'PostToolUseFailure',
  'PostToolBatch',
  'Notification',
  'MessageDisplay',
  'SubagentStart',
  'SubagentStop',
  'TaskCreated',
  'TaskCompleted',
  'Stop',
  'StopFailure',
  'Interrupt',
  'TeammateIdle',
  'InstructionsLoaded',
  'ConfigChange',
  'CwdChanged',
  'DirectoryAdded',
  'FileChanged',
  'WorktreeCreate',
  'WorktreeRemove',
  'PreCompact',
  'PostCompact',
  'PreModelSwitch',
  'PostModelSwitch',
  'Elicitation',
  'ElicitationResult',
  'SessionEnd',
]);

interface TreeEntry {
  mode: string;
  type: 'blob' | 'tree' | 'commit';
  oid: string;
  size: number | null;
  path: string;
}

interface BlobSpec {
  path: string;
  mode: '100644' | '100755';
  oid: string;
  size: number;
}

interface CompletionRecord {
  schemaVersion: 1;
  commit: string;
  contentHash: string;
  instructionsHash: string;
  claudeSettingsHash: string | null;
  files: Array<{
    path: string;
    mode: '100644' | '100755';
    oid: string;
    size: number;
  }>;
}

interface ValidatedProfilePayload {
  project: ProjectConfig;
  expandedRoot: string;
  commonDir: string;
  commit: string;
  shortCommit: string;
  contentHash: string;
  instructionsText: string;
  instructionsHash: string;
  claudeSettings?: ProjectClaudeSettings;
  claudeSettingsJson: string | null;
  claudeSettingsHash: string | null;
  files: BlobSpec[];
  filesDir: string;
  instructionsFile: string;
  claudeSettingsFile?: string;
  commitDir: string;
  projectDir: string;
}

export interface ResolveProjectProfileOptions {
  context?: BackendReadContext;
  homeDir?: string;
  now?: () => number;
}

function profileError(project: ProjectConfig, cause: string, errorOptions?: ErrorOptions): ToolError {
  return new ToolError(
    'POLICY_DENIED',
    `Project profile for '${project.root}' (ref '${project.ref}') cannot be used: ${cause}`,
    errorOptions,
  );
}

function rethrowControlFlow(err: unknown): void {
  if (err instanceof ToolError && (err.code === 'ABORTED' || err.code === 'TIMEOUT')) {
    throw err;
  }
}

function expandProjectRoot(rawRoot: string, homeDir = os.homedir()): string {
  return /^~[\\/]/.test(rawRoot) ? path.join(homeDir, rawRoot.slice(2)) : rawRoot;
}

function sha256(data: string | Buffer): string {
  return crypto.createHash('sha256').update(data).digest('hex');
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function decodeUtf8Text(bytes: Buffer, label: string, project: ProjectConfig): string {
  if (bytes.includes(0)) {
    throw profileError(project, `${label} contains a NUL byte.`);
  }
  try {
    return UTF8_DECODER.decode(bytes);
  } catch (err) {
    throw profileError(project, `${label} is not valid UTF-8.`, { cause: err });
  }
}

function validateRelativeRepoPath(raw: unknown, field: string, project: ProjectConfig): string {
  if (typeof raw !== 'string' || !raw || raw.length > MAX_PATH_LENGTH) {
    throw profileError(project, `invalid path in ${field}.`);
  }
  if (CONTROL_CHARS.test(raw)) {
    throw profileError(project, `path '${raw}' in ${field} contains control characters.`);
  }
  if (raw.includes('\\')) {
    throw profileError(project, `path '${raw}' in ${field} must use '/' separators, not '\\'.`);
  }
  if (raw.startsWith('/')) {
    throw profileError(project, `path '${raw}' in ${field} must be relative without a leading '/'.`);
  }
  if (raw.includes(':')) {
    throw profileError(project, `path '${raw}' in ${field} must not contain ':' (drive or stream prefix).`);
  }
  const segments = raw.split('/');
  for (const segment of segments) {
    if (!segment) {
      throw profileError(project, `path '${raw}' in ${field} contains an empty path segment.`);
    }
    if (segment === '.' || segment === '..') {
      throw profileError(project, `path '${raw}' in ${field} must not contain '.' or '..'.`);
    }
    if (segment.toLowerCase() === '.git') {
      throw profileError(project, `path '${raw}' in ${field} must not reference '.git'.`);
    }
    if (segment.endsWith(' ') || segment.endsWith('.')) {
      throw profileError(project, `path '${raw}' in ${field} must not end with spaces or '.'.`);
    }
    if (RESERVED_WINDOWS_SEGMENT.test(segment)) {
      throw profileError(project, `path '${raw}' in ${field} uses reserved device name '${segment}'.`);
    }
  }
  return raw;
}

async function resolveGitCommonDir(
  dir: string,
  context?: BackendReadContext,
): Promise<{ ok: true; commonDir: string } | { ok: false; notAGitRepo: boolean; reason: string }> {
  const probed = await probeGitCommonDir(dir, context);
  if (!probed.ok) return probed;
  return { ok: true, commonDir: canonicalPath(probed.commonDir) };
}

function parseLsTreeEntries(output: string, project: ProjectConfig, field: string): TreeEntry[] {
  const entries: TreeEntry[] = [];
  for (const rawRecord of output.split('\0')) {
    if (!rawRecord) continue;
    const match = LS_TREE_LINE.exec(rawRecord);
    if (!match) {
      throw profileError(project, `unexpected git ls-tree output '${rawRecord.slice(0, 120)}'.`);
    }
    const [, mode, type, oid, rawSize, entryPath] = match;
    validateRelativeRepoPath(entryPath, field, project);
    const size = rawSize === '-' ? null : Number(rawSize);
    if (size !== null && (!Number.isSafeInteger(size) || size < 0)) {
      throw profileError(project, `invalid blob size in git ls-tree for '${entryPath}'.`);
    }
    entries.push({ mode, type: type as TreeEntry['type'], oid, size, path: entryPath });
  }
  return entries;
}

function assertRegularBlob(entry: TreeEntry | undefined, targetPath: string, project: ProjectConfig): BlobSpec {
  if (!entry) {
    throw profileError(project, `missing path '${targetPath}'.`);
  }
  if (entry.mode === '120000') {
    throw profileError(project, `symlink at '${targetPath}' is refused; only regular files are allowed.`);
  }
  if (entry.mode === '160000' || entry.type === 'commit') {
    throw profileError(project, `submodule at '${targetPath}' is refused; only regular files are allowed.`);
  }
  if (entry.type !== 'blob' || !REGULAR_MODES.has(entry.mode) || entry.size === null) {
    throw profileError(project, `path '${targetPath}' is not a regular file (mode ${entry.mode}, type ${entry.type}).`);
  }
  return {
    path: entry.path,
    mode: entry.mode as '100644' | '100755',
    oid: entry.oid,
    size: entry.size,
  };
}

/**
 * Inspects exact non-overlapping paths in `<commit>` using `git ls-tree -l -z`.
 * Paths are grouped so no path in a single batch is a strict prefix of another, preventing
 * directory expansion from surfacing unrelated sibling entries.
 */
async function inspectExactPaths(
  projectRoot: string,
  commit: string,
  paths: readonly string[],
  project: ProjectConfig,
  context?: BackendReadContext,
): Promise<Map<string, TreeEntry>> {
  const unique = [...new Set(paths)].sort((a, b) => a.length - b.length || a.localeCompare(b));
  const result = new Map<string, TreeEntry>();
  if (!unique.length) return result;

  const batches: string[][] = [];
  for (const candidate of unique) {
    let placed = false;
    for (const batch of batches) {
      if (batch.length >= 50) continue;
      const overlaps = batch.some(existing => candidate.startsWith(`${existing}/`) || existing.startsWith(`${candidate}/`));
      if (!overlaps) {
        batch.push(candidate);
        placed = true;
        break;
      }
    }
    if (!placed) batches.push([candidate]);
  }

  for (const batch of batches) {
    let cut = false;
    const out = await runGit(
      ['ls-tree', '-l', '-z', commit, '--', ...batch.map(p => `:(literal)${p}`)],
      projectRoot,
      context,
      undefined,
      () => {
        cut = true;
      },
      undefined,
      isolatedCopyGitEnv(),
    ).catch(err => {
      rethrowControlFlow(err);
      throw profileError(project, `cannot list files at commit ${commit.slice(0, 7)}: ${(err as Error).message}`, { cause: err });
    });
    if (cut) {
      throw profileError(project, `git ls-tree output exceeded its buffer limit at commit ${commit.slice(0, 7)}.`);
    }
    for (const entry of parseLsTreeEntries(out, project, 'manifest paths')) {
      result.set(entry.path, entry);
    }
  }
  return result;
}

interface HookFieldRule {
  required?: boolean;
  describe: string;
  check: (value: unknown) => boolean;
}

/**
 * Matcher group and `command` hook fields documented at https://code.claude.com/docs/en/hooks
 * (checked 2026-12-23). Unknown keys or wrong types (such as string `timeout`) make Claude Code
 * silently drop the hook, letting guarded commands run unblocked.
 */
const CLAUDE_MATCHER_GROUP_FIELDS: Readonly<Record<string, HookFieldRule>> = {
  matcher: { describe: 'a string', check: v => typeof v === 'string' },
  hooks: { required: true, describe: 'a non-empty list', check: v => Array.isArray(v) && v.length > 0 },
};

const CLAUDE_COMMAND_HOOK_FIELDS: Readonly<Record<string, HookFieldRule>> = {
  type: { required: true, describe: "'command'", check: v => v === 'command' },
  command: { required: true, describe: 'a non-empty string', check: v => typeof v === 'string' && v.trim().length > 0 },
  if: { describe: 'a string', check: v => typeof v === 'string' },
  timeout: { describe: 'a positive number', check: v => typeof v === 'number' && Number.isFinite(v) && v > 0 },
  statusMessage: { describe: 'a string', check: v => typeof v === 'string' },
  once: { describe: 'a boolean', check: v => typeof v === 'boolean' },
  args: { describe: 'a list of strings', check: v => Array.isArray(v) && v.every(item => typeof item === 'string') },
  async: { describe: 'a boolean', check: v => typeof v === 'boolean' },
  asyncRewake: { describe: 'a boolean', check: v => typeof v === 'boolean' },
  shell: { describe: "'bash' or 'powershell'", check: v => v === 'bash' || v === 'powershell' },
  onFailure: { describe: "'continue' or 'block'", check: v => v === 'continue' || v === 'block' },
};

function validateHookFields(
  obj: Record<string, unknown>,
  rules: Readonly<Record<string, HookFieldRule>>,
  label: string,
  settingsPath: string,
  project: ProjectConfig,
): void {
  for (const key of Object.keys(obj)) {
    if (!Object.hasOwn(rules, key)) {
      throw profileError(project, `Claude settings '${settingsPath}' ${label} contains unknown field '${key}'.`);
    }
  }
  for (const [field, rule] of Object.entries(rules)) {
    const value = obj[field];
    if (value === undefined) {
      if (rule.required) {
        throw profileError(project, `Claude settings '${settingsPath}' ${label} is missing required field '${field}' (${rule.describe}).`);
      }
      continue;
    }
    if (!rule.check(value)) {
      throw profileError(project, `Claude settings '${settingsPath}' ${label} field '${field}' must be ${rule.describe}.`);
    }
  }
}

function validateClaudeHooks(rawHooks: Record<string, unknown>, settingsPath: string, project: ProjectConfig): void {
  for (const [eventName, matcherList] of Object.entries(rawHooks)) {
    if (!CLAUDE_HOOK_EVENTS.has(eventName)) {
      throw profileError(
        project,
        `Claude settings '${settingsPath}' contains unknown hook event '${eventName}'; Claude Code would ignore it.`,
      );
    }
    if (!Array.isArray(matcherList) || matcherList.length === 0) {
      throw profileError(project, `Claude settings '${settingsPath}' hook event '${eventName}' must be a non-empty list.`);
    }
    for (let i = 0; i < matcherList.length; i++) {
      const matcherEntry = matcherList[i];
      if (!isPlainObject(matcherEntry)) {
        throw profileError(project, `Claude settings '${settingsPath}' hook event '${eventName}[${i}]' must be a JSON object.`);
      }
      validateHookFields(matcherEntry, CLAUDE_MATCHER_GROUP_FIELDS, `hook event '${eventName}[${i}]'`, settingsPath, project);
      const hooks = matcherEntry.hooks as unknown[];
      for (let j = 0; j < hooks.length; j++) {
        const hook = hooks[j];
        if (!isPlainObject(hook)) {
          throw profileError(
            project,
            `Claude settings '${settingsPath}' hook event '${eventName}[${i}].hooks[${j}]' must be a JSON object.`,
          );
        }
        if (hook.type !== 'command') {
          throw profileError(
            project,
            `Claude settings '${settingsPath}' hook event '${eventName}[${i}].hooks[${j}]' must have type 'command' (got '${String(hook.type)}').`,
          );
        }
        validateHookFields(hook, CLAUDE_COMMAND_HOOK_FIELDS, `hook event '${eventName}[${i}].hooks[${j}]'`, settingsPath, project);
      }
    }
  }
}

function substituteProjectFilesInHooks(value: unknown, filesDirSlashed: string, project: ProjectConfig, keyName?: string): unknown {
  if (typeof value === 'string') {
    return keyName === 'command' || keyName === 'args' ? value.replaceAll('${COAGENT8_PROJECT_FILES}', filesDirSlashed) : value;
  }
  if (Array.isArray(value)) {
    return value.map(item => substituteProjectFilesInHooks(item, filesDirSlashed, project, keyName === 'args' ? 'args' : undefined));
  }
  if (isPlainObject(value)) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      Object.defineProperty(out, k, {
        value: substituteProjectFilesInHooks(v, filesDirSlashed, project, k),
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
    return out;
  }
  if (value === null || typeof value === 'number' || typeof value === 'boolean') {
    return value;
  }
  throw profileError(project, 'Claude settings hooks contain an unsupported value type.');
}

function parseAndValidateClaudeSettings(
  rawText: string,
  settingsPath: string,
  filesDirSlashed: string,
  project: ProjectConfig,
): { settings: ProjectClaudeSettings; json: string } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch (err) {
    throw profileError(project, `Claude settings '${settingsPath}' is not valid JSON.`, { cause: err });
  }
  if (!isPlainObject(parsed)) {
    throw profileError(project, `Claude settings '${settingsPath}' must be a JSON object.`);
  }
  for (const key of Object.keys(parsed)) {
    if (key !== 'hooks' && key !== 'attribution') {
      throw profileError(
        project,
        `Claude settings '${settingsPath}' contains disallowed key '${key}'; only 'hooks' and 'attribution' are allowed.`,
      );
    }
  }
  let hooks: Record<string, unknown> | undefined;
  if (parsed.hooks !== undefined) {
    if (!isPlainObject(parsed.hooks)) {
      throw profileError(project, `Claude settings '${settingsPath}' field 'hooks' must be a JSON object.`);
    }
    validateClaudeHooks(parsed.hooks, settingsPath, project);
    hooks = substituteProjectFilesInHooks(parsed.hooks, filesDirSlashed, project) as Record<string, unknown>;
  }
  let attribution: Record<string, string> | undefined;
  if (parsed.attribution !== undefined) {
    if (!isPlainObject(parsed.attribution)) {
      throw profileError(project, `Claude settings '${settingsPath}' field 'attribution' must be a JSON object.`);
    }
    const entries: Record<string, string> = {};
    for (const [k, v] of Object.entries(parsed.attribution)) {
      if (typeof v !== 'string') {
        throw profileError(project, `Claude settings '${settingsPath}' field 'attribution.${k}' must be a string.`);
      }
      entries[k] = v;
    }
    attribution = entries;
  }
  const settings: ProjectClaudeSettings = {
    ...(hooks !== undefined ? { hooks } : {}),
    ...(attribution !== undefined ? { attribution } : {}),
  };
  return { settings, json: JSON.stringify(settings, null, 2) };
}

function parseAndValidateManifest(
  rawText: string,
  project: ProjectConfig,
): { instructions: string[]; claudeSettingsPath?: string; files: string[] } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch (err) {
    throw profileError(project, `${MANIFEST_PATH} is not valid JSON.`, { cause: err });
  }
  if (!isPlainObject(parsed)) {
    throw profileError(project, `${MANIFEST_PATH} must be a JSON object.`);
  }
  for (const key of Object.keys(parsed)) {
    if (key !== 'schemaVersion' && key !== 'instructions' && key !== 'claude' && key !== 'files') {
      throw profileError(project, `${MANIFEST_PATH} contains unknown key '${key}'.`);
    }
  }
  if (parsed.schemaVersion !== 1) {
    throw profileError(project, `${MANIFEST_PATH} requires schemaVersion 1.`);
  }
  if (!Array.isArray(parsed.instructions)) {
    throw profileError(project, `${MANIFEST_PATH} field 'instructions' must be a list of relative file paths.`);
  }
  if (parsed.instructions.length > MAX_INSTRUCTION_FILES) {
    throw profileError(project, `${MANIFEST_PATH} lists too many instruction files (max ${MAX_INSTRUCTION_FILES}).`);
  }
  const instructions = parsed.instructions.map(entry => validateRelativeRepoPath(entry, 'instructions', project));

  let claudeSettingsPath: string | undefined;
  if (parsed.claude !== undefined) {
    if (!isPlainObject(parsed.claude)) {
      throw profileError(project, `${MANIFEST_PATH} field 'claude' must be an object.`);
    }
    for (const key of Object.keys(parsed.claude)) {
      if (key !== 'settings') {
        throw profileError(project, `${MANIFEST_PATH} field 'claude' contains unknown key '${key}'.`);
      }
    }
    claudeSettingsPath = validateRelativeRepoPath(parsed.claude.settings, 'claude.settings', project);
  }

  let files: string[] = [];
  if (parsed.files !== undefined) {
    if (!Array.isArray(parsed.files)) {
      throw profileError(project, `${MANIFEST_PATH} field 'files' must be a list of relative paths.`);
    }
    if (parsed.files.length > MAX_PROJECT_FILES) {
      throw profileError(project, `${MANIFEST_PATH} lists too many entries in 'files' (max ${MAX_PROJECT_FILES}).`);
    }
    files = parsed.files.map(entry => validateRelativeRepoPath(entry, 'files', project));
  }

  return { instructions, claudeSettingsPath, files };
}

/**
 * Resolves `project.ref`, reads and validates `.agents/coagent8.json`, all instruction files,
 * optional Claude settings, and `files` tree bounds without mutating disk caches.
 */
async function readAndValidateProjectPayload(
  project: ProjectConfig,
  expandedRoot: string,
  commonDir: string,
  dataDir: string,
  context?: BackendReadContext,
): Promise<ValidatedProfilePayload> {
  if (!isValidProjectRef(project.ref)) {
    throw profileError(project, `invalid Git ref '${project.ref}'.`);
  }
  let cleanRef: string;
  try {
    cleanRef = sanitizeGitRef(project.ref);
  } catch (err) {
    throw profileError(project, (err as Error).message, { cause: err });
  }

  let commit: string;
  try {
    commit = (
      await runGit(
        ['rev-parse', '--verify', `${cleanRef}^{commit}`],
        expandedRoot,
        context,
        undefined,
        undefined,
        undefined,
        isolatedCopyGitEnv(),
      )
    ).trim();
  } catch (err) {
    rethrowControlFlow(err);
    throw profileError(project, `ref '${cleanRef}' could not be resolved to a commit: ${(err as Error).message}`, { cause: err });
  }
  if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(commit)) {
    throw profileError(project, `ref '${cleanRef}' resolved to an unexpected object '${commit}'.`);
  }
  commit = commit.toLowerCase();
  const shortCommit = commit.slice(0, 7);

  // Inspect .agents first (so a symlinked .agents directory is diagnosed clearly) and .agents/coagent8.json.
  const agentsDirMap = await inspectExactPaths(expandedRoot, commit, ['.agents'], project, context);
  const agentsDir = agentsDirMap.get('.agents');
  if (!agentsDir) {
    throw profileError(project, `missing '${MANIFEST_PATH}' at commit ${shortCommit}.`);
  }
  if (agentsDir.mode === '120000') {
    throw profileError(project, `symlink at '.agents' is refused at commit ${shortCommit}.`);
  }
  if (agentsDir.mode === '160000' || agentsDir.type !== 'tree') {
    throw profileError(project, `'.agents' is not a directory at commit ${shortCommit}.`);
  }

  const manifestMap = await inspectExactPaths(expandedRoot, commit, [MANIFEST_PATH], project, context);
  const manifestSpec = assertRegularBlob(manifestMap.get(MANIFEST_PATH), MANIFEST_PATH, project);
  if (manifestSpec.size > MAX_MANIFEST_BYTES) {
    throw profileError(project, `${MANIFEST_PATH} exceeds ${MAX_MANIFEST_BYTES} bytes (${manifestSpec.size}).`);
  }

  const manifestBlobs = await readGitBlobs(
    [manifestSpec.oid],
    expandedRoot,
    context,
    MAX_MANIFEST_BYTES + 1024,
    isolatedCopyGitEnv(),
  ).catch(err => {
    rethrowControlFlow(err);
    throw profileError(project, `cannot read ${MANIFEST_PATH}: ${(err as Error).message}`, { cause: err });
  });
  const manifestBytes = manifestBlobs.get(manifestSpec.oid);
  if (!manifestBytes || manifestBytes.byteLength !== manifestSpec.size) {
    throw profileError(project, `cannot read ${MANIFEST_PATH}: blob '${manifestSpec.oid}' size mismatch or missing.`);
  }
  const manifestRaw = decodeUtf8Text(manifestBytes, MANIFEST_PATH, project);
  const manifest = parseAndValidateManifest(manifestRaw, project);

  // Deduplicate instructions while keeping declared order.
  const uniqueInstructionPaths = [...new Set(manifest.instructions)];
  const metaPathsToInspect = [...uniqueInstructionPaths, ...(manifest.claudeSettingsPath ? [manifest.claudeSettingsPath] : [])];
  const metaEntries = await inspectExactPaths(expandedRoot, commit, metaPathsToInspect, project, context);

  const instructionSpecs = uniqueInstructionPaths.map(p => assertRegularBlob(metaEntries.get(p), p, project));
  const declaredInstructionBytes = instructionSpecs.reduce((sum, s) => sum + s.size, 0);
  if (declaredInstructionBytes > MAX_INSTRUCTIONS_BYTES) {
    throw profileError(project, `instruction files exceed ${MAX_INSTRUCTIONS_BYTES} bytes (${declaredInstructionBytes} bytes declared).`);
  }

  let claudeSettingsSpec: BlobSpec | undefined;
  if (manifest.claudeSettingsPath) {
    claudeSettingsSpec = assertRegularBlob(metaEntries.get(manifest.claudeSettingsPath), manifest.claudeSettingsPath, project);
    if (claudeSettingsSpec.size > MAX_CLAUDE_SETTINGS_BYTES) {
      throw profileError(
        project,
        `Claude settings '${manifest.claudeSettingsPath}' exceeds ${MAX_CLAUDE_SETTINGS_BYTES} bytes (${claudeSettingsSpec.size}).`,
      );
    }
  }

  // Expand `files` entries (regular blobs or folders) and reject any symlink or submodule.
  const expandedFileMap = new Map<string, BlobSpec>();
  const uniqueFileRoots = [...new Set(manifest.files)];
  const fileRootEntries = await inspectExactPaths(expandedRoot, commit, uniqueFileRoots, project, context);
  for (const rootPath of uniqueFileRoots) {
    const entry = fileRootEntries.get(rootPath);
    if (!entry) {
      throw profileError(project, `missing path '${rootPath}' in files.`);
    }
    if (entry.mode === '120000') {
      throw profileError(project, `symlink at '${rootPath}' in files is refused.`);
    }
    if (entry.mode === '160000' || entry.type === 'commit') {
      throw profileError(project, `submodule at '${rootPath}' in files is refused.`);
    }
    if (entry.type === 'blob') {
      const spec = assertRegularBlob(entry, rootPath, project);
      expandedFileMap.set(spec.path, spec);
      continue;
    }
    // entry.type === 'tree': list all entries recursively under that tree OID.
    let treeCut = false;
    const treeOut = await runGit(
      ['ls-tree', '-r', '-l', '-z', entry.oid],
      expandedRoot,
      context,
      undefined,
      () => {
        treeCut = true;
      },
      undefined,
      isolatedCopyGitEnv(),
    ).catch(err => {
      rethrowControlFlow(err);
      throw profileError(project, `cannot list folder '${rootPath}' in files: ${(err as Error).message}`, { cause: err });
    });
    if (treeCut) {
      throw profileError(project, `folder '${rootPath}' in files exceeded the Git output limit.`);
    }
    const children = parseLsTreeEntries(treeOut, project, `files ('${rootPath}')`);
    for (const child of children) {
      const fullPath = validateRelativeRepoPath(`${rootPath}/${child.path}`, 'files', project);
      const spec = assertRegularBlob({ ...child, path: fullPath }, fullPath, project);
      const existing = expandedFileMap.get(spec.path);
      if (existing && existing.oid !== spec.oid) {
        throw profileError(project, `duplicate tree entry at '${spec.path}' in files.`);
      }
      expandedFileMap.set(spec.path, spec);
      if (expandedFileMap.size > MAX_PROJECT_FILES) {
        throw profileError(project, `files exceed the limit of ${MAX_PROJECT_FILES} files.`);
      }
    }
  }

  const fileSpecs = [...expandedFileMap.values()].sort((a, b) => a.path.localeCompare(b.path));
  if (fileSpecs.length > MAX_PROJECT_FILES) {
    throw profileError(project, `files exceed the limit of ${MAX_PROJECT_FILES} files (${fileSpecs.length}).`);
  }
  const seenCaseFolded = new Map<string, string>();
  let totalFilesBytes = 0;
  for (const spec of fileSpecs) {
    const folded = spec.path.toLowerCase();
    const earlier = seenCaseFolded.get(folded);
    if (earlier && earlier !== spec.path) {
      throw profileError(project, `files contain paths differing only by case ('${earlier}' and '${spec.path}').`);
    }
    seenCaseFolded.set(folded, spec.path);
    totalFilesBytes += spec.size;
    if (totalFilesBytes > MAX_PROJECT_FILES_BYTES) {
      throw profileError(project, `files exceed the limit of ${MAX_PROJECT_FILES_BYTES} bytes.`);
    }
  }

  // Read instruction and Claude settings blobs.
  const textOids = [...instructionSpecs.map(s => s.oid), ...(claudeSettingsSpec ? [claudeSettingsSpec.oid] : [])];
  const textBlobs = await readGitBlobs(
    textOids,
    expandedRoot,
    context,
    MAX_INSTRUCTIONS_BYTES + MAX_CLAUDE_SETTINGS_BYTES + 8192,
    isolatedCopyGitEnv(),
  ).catch(err => {
    rethrowControlFlow(err);
    throw profileError(project, `cannot read instruction or settings blobs: ${(err as Error).message}`, { cause: err });
  });

  const instructionParts: string[] = [];
  let actualInstructionBytes = 0;
  for (const spec of instructionSpecs) {
    const raw = textBlobs.get(spec.oid);
    if (!raw || raw.byteLength !== spec.size) {
      throw profileError(project, `cannot read instruction file '${spec.path}': blob '${spec.oid}' size mismatch or missing.`);
    }
    actualInstructionBytes += raw.byteLength;
    if (actualInstructionBytes > MAX_INSTRUCTIONS_BYTES) {
      throw profileError(project, `instruction files exceed ${MAX_INSTRUCTIONS_BYTES} bytes.`);
    }
    const text = decodeUtf8Text(raw, `instruction file '${spec.path}'`, project);
    instructionParts.push(`<!-- ${spec.path} -->\n${text}`);
  }
  const instructionsText = instructionParts.join('\n\n');
  const instructionsHash = sha256(instructionsText);

  const projectHash = sha256(commonDir).slice(0, 16);
  const projectDir = path.join(dataDir, 'projects', projectHash);
  const commitDir = path.join(projectDir, commit);
  const filesDir = path.join(commitDir, 'files');
  const filesDirSlashed = filesDir.split(path.sep).join('/');
  const instructionsFile = path.join(commitDir, 'instructions.txt');

  let claudeSettings: ProjectClaudeSettings | undefined;
  let claudeSettingsJson: string | null = null;
  let claudeSettingsHash: string | null = null;
  let claudeSettingsFile: string | undefined;
  if (claudeSettingsSpec && manifest.claudeSettingsPath) {
    const rawSettingsBytes = textBlobs.get(claudeSettingsSpec.oid);
    if (!rawSettingsBytes || rawSettingsBytes.byteLength !== claudeSettingsSpec.size) {
      throw profileError(
        project,
        `cannot read Claude settings '${manifest.claudeSettingsPath}': blob '${claudeSettingsSpec.oid}' size mismatch or missing.`,
      );
    }
    if (rawSettingsBytes.byteLength > MAX_CLAUDE_SETTINGS_BYTES) {
      throw profileError(project, `Claude settings '${manifest.claudeSettingsPath}' exceeds ${MAX_CLAUDE_SETTINGS_BYTES} bytes.`);
    }
    const rawSettings = decodeUtf8Text(rawSettingsBytes, `Claude settings '${manifest.claudeSettingsPath}'`, project);
    const validated = parseAndValidateClaudeSettings(rawSettings, manifest.claudeSettingsPath, filesDirSlashed, project);
    claudeSettings = validated.settings;
    claudeSettingsJson = validated.json;
    claudeSettingsHash = sha256(claudeSettingsJson);
    claudeSettingsFile = path.join(commitDir, 'claude-settings.json');
  }

  const contentHash = sha256(
    JSON.stringify({
      schemaVersion: 1,
      instructionsHash,
      claudeSettingsHash,
      files: fileSpecs.map(f => ({ path: f.path, mode: f.mode, oid: f.oid, size: f.size })),
    }),
  );

  return {
    project,
    expandedRoot,
    commonDir,
    commit,
    shortCommit,
    contentHash,
    instructionsText,
    instructionsHash,
    ...(claudeSettings ? { claudeSettings } : {}),
    claudeSettingsJson,
    claudeSettingsHash,
    files: fileSpecs,
    filesDir,
    instructionsFile,
    ...(claudeSettingsFile ? { claudeSettingsFile } : {}),
    commitDir,
    projectDir,
  };
}

function countRegularFilesUnder(dir: string): number | null {
  let count = 0;
  const stack = [dir];
  while (stack.length > 0) {
    const current = stack.pop()!;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch {
      return null;
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) return null;
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) stack.push(full);
      else if (entry.isFile()) count++;
      else return null;
    }
  }
  return count;
}

function fileSha256IfRegular(file: string, expectedSize?: number): string | null {
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(file);
  } catch {
    return null;
  }
  if (!stat.isFile() || stat.isSymbolicLink()) return null;
  if (expectedSize !== undefined && stat.size !== expectedSize) return null;
  try {
    return sha256(fs.readFileSync(file));
  } catch {
    return null;
  }
}

function gitBlobOid(bytes: Buffer, oidLength: number): string | null {
  const algo = oidLength === 40 ? 'sha1' : oidLength === 64 ? 'sha256' : null;
  if (!algo) return null;
  const header = Buffer.from(`blob ${bytes.byteLength}\0`, 'ascii');
  return crypto.createHash(algo).update(header).update(bytes).digest('hex');
}

function fileBlobOidIfRegular(file: string, expectedSize: number, oidLength: number): string | null {
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(file);
  } catch {
    return null;
  }
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size !== expectedSize) return null;
  try {
    const bytes = fs.readFileSync(file);
    if (bytes.byteLength !== expectedSize) return null;
    return gitBlobOid(bytes, oidLength);
  } catch {
    return null;
  }
}

async function verifyMaterializedDir(payload: ValidatedProfilePayload): Promise<boolean> {
  let commitDirStat: fs.Stats;
  try {
    commitDirStat = fs.lstatSync(payload.commitDir);
  } catch {
    return false;
  }
  if (!commitDirStat.isDirectory() || commitDirStat.isSymbolicLink()) return false;

  const manifestFile = path.join(payload.commitDir, 'manifest.json');
  let rawManifest: string;
  try {
    const stat = fs.lstatSync(manifestFile);
    if (!stat.isFile() || stat.isSymbolicLink()) return false;
    rawManifest = await readBoundedFile(manifestFile, 2 * 1024 * 1024);
  } catch {
    return false;
  }
  let record: CompletionRecord;
  try {
    record = JSON.parse(rawManifest) as CompletionRecord;
  } catch {
    return false;
  }
  if (
    !isPlainObject(record) ||
    record.schemaVersion !== 1 ||
    record.commit !== payload.commit ||
    record.contentHash !== payload.contentHash ||
    record.instructionsHash !== payload.instructionsHash ||
    record.claudeSettingsHash !== payload.claudeSettingsHash ||
    !Array.isArray(record.files) ||
    record.files.length !== payload.files.length
  ) {
    return false;
  }

  if (fileSha256IfRegular(payload.instructionsFile) !== payload.instructionsHash) return false;

  const settingsFile = path.join(payload.commitDir, 'claude-settings.json');
  if (payload.claudeSettingsHash !== null) {
    if (fileSha256IfRegular(settingsFile) !== payload.claudeSettingsHash) return false;
  } else {
    try {
      fs.lstatSync(settingsFile);
      return false;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') return false;
    }
  }

  let filesDirStat: fs.Stats;
  try {
    filesDirStat = fs.lstatSync(payload.filesDir);
  } catch {
    return false;
  }
  if (!filesDirStat.isDirectory() || filesDirStat.isSymbolicLink()) return false;
  if (countRegularFilesUnder(payload.filesDir) !== payload.files.length) return false;

  for (let i = 0; i < payload.files.length; i++) {
    const expected = payload.files[i]!;
    const recorded = record.files[i];
    if (
      !recorded ||
      recorded.path !== expected.path ||
      recorded.mode !== expected.mode ||
      recorded.oid !== expected.oid ||
      recorded.size !== expected.size
    ) {
      return false;
    }
    const target = path.join(payload.filesDir, ...expected.path.split('/'));
    if (fileBlobOidIfRegular(target, expected.size, expected.oid.length) !== expected.oid) return false;
  }

  return true;
}

async function renameWithWindowsRetry(from: string, to: string): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    try {
      await fsp.rename(from, to);
      return;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code || '';
      if (attempt >= 100 || !['EPERM', 'EBUSY', 'EACCES'].includes(code)) throw err;
      const wait = Math.min(50, 5 + Math.floor(attempt * 2) + Math.floor(Math.random() * 5));
      await delay(wait);
    }
  }
}

async function materializePayload(payload: ValidatedProfilePayload, now: () => number, context?: BackendReadContext): Promise<void> {
  await fsp.mkdir(payload.projectDir, { recursive: true, mode: 0o700 });
  if (await verifyMaterializedDir(payload)) {
    const touch = new Date(now());
    await fsp.utimes(payload.commitDir, touch, touch).catch(() => {});
    return;
  }

  await withFileLock(
    payload.commitDir,
    async () => {
      if (await verifyMaterializedDir(payload)) {
        const touch = new Date(now());
        await fsp.utimes(payload.commitDir, touch, touch).catch(() => {});
        return;
      }

      const fileBlobs = await readGitBlobs(
        payload.files.map(f => f.oid),
        payload.expandedRoot,
        context,
        MAX_PROJECT_FILES_BYTES + MAX_PROJECT_FILES * 128 + 4096,
        isolatedCopyGitEnv(),
      ).catch(err => {
        rethrowControlFlow(err);
        throw profileError(payload.project, `cannot read files from commit ${payload.shortCommit}: ${(err as Error).message}`, {
          cause: err,
        });
      });

      const tempDir = path.join(payload.projectDir, `.tmp-${payload.shortCommit}-${crypto.randomUUID()}`);
      const staleDir = path.join(payload.projectDir, `.stale-${payload.shortCommit}-${crypto.randomUUID()}`);
      let movedOldAside = false;
      try {
        await fsp.mkdir(path.join(tempDir, 'files'), { recursive: true, mode: 0o700 });
        await fsp.writeFile(path.join(tempDir, 'instructions.txt'), payload.instructionsText, { encoding: 'utf8', mode: 0o644 });
        if (payload.claudeSettingsJson !== null) {
          await fsp.writeFile(path.join(tempDir, 'claude-settings.json'), payload.claudeSettingsJson, { encoding: 'utf8', mode: 0o644 });
        }

        const recordedFiles: CompletionRecord['files'] = [];
        for (const spec of payload.files) {
          const bytes = fileBlobs.get(spec.oid);
          if (!bytes) {
            throw profileError(payload.project, `missing blob '${spec.oid}' for '${spec.path}'.`);
          }
          if (bytes.byteLength !== spec.size) {
            throw profileError(payload.project, `blob size mismatch for '${spec.path}' (${bytes.byteLength} !== ${spec.size}).`);
          }
          const dest = path.join(tempDir, 'files', ...spec.path.split('/'));
          await fsp.mkdir(path.dirname(dest), { recursive: true, mode: 0o755 });
          await fsp.writeFile(dest, bytes, { mode: spec.mode === '100755' ? 0o755 : 0o644 });
          recordedFiles.push({
            path: spec.path,
            mode: spec.mode,
            oid: spec.oid,
            size: spec.size,
          });
        }

        const completion: CompletionRecord = {
          schemaVersion: 1,
          commit: payload.commit,
          contentHash: payload.contentHash,
          instructionsHash: payload.instructionsHash,
          claudeSettingsHash: payload.claudeSettingsHash,
          files: recordedFiles,
        };
        await fsp.writeFile(path.join(tempDir, 'manifest.json'), JSON.stringify(completion, null, 2), { encoding: 'utf8', mode: 0o644 });

        if (fs.existsSync(payload.commitDir)) {
          await renameWithWindowsRetry(payload.commitDir, staleDir);
          movedOldAside = true;
        }
        await renameWithWindowsRetry(tempDir, payload.commitDir);
        if (movedOldAside) {
          await fsp.rm(staleDir, { recursive: true, force: true }).catch(() => {});
        }
      } catch (err) {
        if (movedOldAside && !fs.existsSync(payload.commitDir) && fs.existsSync(staleDir)) {
          await renameWithWindowsRetry(staleDir, payload.commitDir).catch(() => {});
        }
        rethrowControlFlow(err);
        if (err instanceof ToolError) throw err;
        throw profileError(payload.project, `cannot materialize profile cache: ${(err as Error).message}`, { cause: err });
      } finally {
        await fsp.rm(tempDir, { recursive: true, force: true }).catch(() => {});
      }
    },
    context,
  );
}

async function pruneOldProjectCommits(projectDir: string, activeCommit: string, now: number): Promise<void> {
  let entries: fs.Dirent[];
  try {
    entries = await fsp.readdir(projectDir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name === activeCommit) continue;
    const candidate = path.join(projectDir, entry.name);
    if (fs.existsSync(`${candidate}.lease`)) continue;
    try {
      const stat = await fsp.lstat(candidate);
      if (!stat.isDirectory() || stat.isSymbolicLink()) continue;
      if (now - stat.mtimeMs > PRUNE_AGE_MS) {
        await fsp.rm(candidate, { recursive: true, force: true });
      }
    } catch {
      // Best-effort pruning of old commit directories never blocks a turn.
    }
  }
}

/**
 * Resolves and materializes the configured project profile for `workspaceCwd`, if any.
 *
 * @param workspaceCwd - The original workspace path (never a review snapshot copy).
 * @param projects - Configured project entries from `config.json`.
 * @param dataDir - CoAgent8 data directory (`getDataDir()`).
 * @param options - Optional cancellation/budget context, home directory override, and clock.
 * @returns Immutable resolved profile, or `undefined` when no configured project matches `workspaceCwd`.
 * @throws `ToolError` (`POLICY_DENIED`) if any configured project's root cannot be read, if checking
 * `workspaceCwd`'s Git repository fails (other than not being in one), if multiple entries match
 * `workspaceCwd`, or if the matching project's ref/manifest/settings/files are invalid.
 */
export async function resolveProjectProfile(
  workspaceCwd: string,
  projects: readonly ProjectConfig[] | undefined,
  dataDir: string,
  options: ResolveProjectProfileOptions = {},
): Promise<ResolvedProjectProfile | undefined> {
  if (!projects || projects.length === 0) return undefined;
  const homeDir = options.homeDir ?? os.homedir();
  const now = options.now ?? (() => Date.now());

  const resolvedProjects: Array<{ project: ProjectConfig; expandedRoot: string; commonDir: string }> = [];
  for (const project of projects) {
    const expandedRoot = expandProjectRoot(project.root, homeDir);
    const common = await resolveGitCommonDir(expandedRoot, options.context);
    if (!common.ok) {
      throw profileError(project, common.reason);
    }
    resolvedProjects.push({ project, expandedRoot, commonDir: common.commonDir });
  }

  const workspaceCommon = await resolveGitCommonDir(workspaceCwd, options.context);
  if (!workspaceCommon.ok) {
    if (workspaceCommon.notAGitRepo) {
      return undefined;
    }
    throw new ToolError('POLICY_DENIED', `Project profile check failed for workspace '${workspaceCwd}': ${workspaceCommon.reason}`);
  }

  const matches = resolvedProjects.filter(entry => entry.commonDir === workspaceCommon.commonDir);
  if (matches.length === 0) return undefined;
  if (matches.length > 1) {
    throw profileError(
      matches[0].project,
      `multiple entries in projects resolve to the same Git repository (${matches.map(m => m.project.root).join(', ')}).`,
    );
  }

  const matched = matches[0];
  const payload = await readAndValidateProjectPayload(matched.project, matched.expandedRoot, matched.commonDir, dataDir, options.context);
  await materializePayload(payload, now, options.context);
  await pruneOldProjectCommits(payload.projectDir, payload.commit, now());

  return Object.freeze({
    root: payload.project.root,
    ref: payload.project.ref,
    commonDir: payload.commonDir,
    commit: payload.commit,
    shortCommit: payload.shortCommit,
    contentHash: payload.contentHash,
    instructionsText: payload.instructionsText,
    instructionsFile: payload.instructionsFile,
    filesDir: payload.filesDir,
    ...(payload.claudeSettings ? { claudeSettings: Object.freeze(payload.claudeSettings) } : {}),
    ...(payload.claudeSettingsFile ? { claudeSettingsFile: payload.claudeSettingsFile } : {}),
  });
}

/**
 * Inspects every configured project entry for `doctor` without writing to `<data directory>/projects/`.
 *
 * @param projects - Configured project entries from `config.json`.
 * @param dataDir - CoAgent8 data directory (`getDataDir()`).
 * @param options - Optional cancellation/budget context and home directory override.
 * @returns One diagnostic entry per configured project with its resolved commit or error reason.
 */
export async function inspectConfiguredProjects(
  projects: readonly ProjectConfig[] | undefined,
  dataDir: string,
  options: Omit<ResolveProjectProfileOptions, 'now'> = {},
): Promise<DoctorProjectStatus[]> {
  if (!projects || projects.length === 0) return [];
  const homeDir = options.homeDir ?? os.homedir();
  const statuses: DoctorProjectStatus[] = [];
  for (const project of projects) {
    const expandedRoot = expandProjectRoot(project.root, homeDir);
    const common = await resolveGitCommonDir(expandedRoot, options.context);
    if (!common.ok) {
      statuses.push({ root: project.root, ref: project.ref, status: 'error', error: common.reason });
      continue;
    }
    try {
      const payload = await readAndValidateProjectPayload(project, expandedRoot, common.commonDir, dataDir, options.context);
      statuses.push({
        root: project.root,
        ref: project.ref,
        status: 'ready',
        commit: payload.commit,
        shortCommit: payload.shortCommit,
      });
    } catch (err) {
      rethrowControlFlow(err);
      statuses.push({
        root: project.root,
        ref: project.ref,
        status: 'error',
        error: (err as Error).message,
      });
    }
  }
  return statuses;
}

/** Creates the footer summary metadata for a resolved project profile. */
export function toProjectProfileSummary(profile: ResolvedProjectProfile): ProjectProfileSummary {
  return {
    root: profile.root,
    ref: profile.ref,
    commit: profile.commit,
    shortCommit: profile.shortCommit,
  };
}
