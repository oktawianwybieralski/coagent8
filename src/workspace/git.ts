/**
 * Bounded Git evidence collection and workspace snapshot identity.
 *
 * @packageDocumentation
 */

import { abortOutcome, runCommand } from '../execution/process.js';
import path from 'node:path';
import fs from 'node:fs/promises';
import { readBoundedFile } from '../storage/read.js';
import { truncateToByteLength } from '../execution/runtime/stream.js';
import { errorCodeOf, ToolError } from '../contracts/error.js';
import { createHash } from 'node:crypto';
import type { BackendReadContext } from '../contracts/execution.js';

export interface GitScopeInfo {
  type: 'uncommitted' | 'staged' | 'range' | 'commit' | 'branch';
  label: string;
  /**
   * The collected diff text of an uncommitted or staged scope, which binds its identity; it is
   * never sent to a reviewer. Empty for commit, range and branch scopes: their commit ids bind them.
   */
  diff: string;
  nativeArgs: string[] | null;
  /** The reviewed revision or range for commit, range and branch scopes. */
  revision?: string;
  /**
   * Full id of the commit the change is compared with: the first parent of a reviewed commit, the
   * start (or merge base) of a range or branch, HEAD for uncommitted and staged changes. Absent
   * when there is none: a root commit, or a repository without commits.
   */
  base?: string;
  /** Full id of the reviewed commit for commit, range and branch scopes. */
  head?: string;
  /** Whether every requested input byte was collected within the bounds. */
  inputComplete: boolean;
  /** Concrete omissions, separate from model-written coverage claims. */
  omissions: string[];
  /** NUL-delimited Git inventory, decoded independently of human-readable diff headers. */
  changedPaths: string[];
  /** Changed generated files (lockfiles, source maps, `dist/`) that the review command leaves out; named to the reviewer. */
  generatedPaths: string[];
  /**
   * The index and working-file identities of the changed generated files of working changes, which
   * the collected diff leaves out, so that editing one changes the review's identity.
   */
  generatedIds?: string[];
  /** Git blob ids of the unfiltered bytes of the untracked text files collected in `diff`. */
  untrackedIds?: string[];
  /** SHA-256 of the collected diff text before it was trimmed, so whitespace at its ends binds too. */
  diffDigest?: string;
  /** Whether working changes include staged ones, which `git commit` would record as staged. */
  hasStaged?: boolean;
  /** Whether index flags hid working-file changes when working changes were collected. */
  indexFlags?: boolean;
  /**
   * A committed scope's file listing passed Git's output bound, so `changedPaths` is not every
   * changed file. The commits still bind the review and the reviewer runs the full command; the
   * prompt then gives the command that lists the files.
   */
  changedPathsCut?: boolean;
  /**
   * Binary files the scope changes: named, with an identity of their content, but not
   * collected, since a model cannot review them as text (`FEEDBACK-070d`).
   */
  binaryFiles: BinaryChange[];
  /**
   * Where the untracked section and each untracked file start in `diff`, recorded as they are
   * written: a file's own content can look like a file heading, so its boundaries are not guessed.
   */
  untracked?: { section: number; files: { path: string; offset: number }[] };
}

/** One binary file a review scope changes. */
export interface BinaryChange {
  path: string;
  status: 'added' | 'deleted' | 'modified';
  /** Git blob id of the reviewed content; `deleted` for a removal. */
  id: string;
}

export const GIT_DIFF_PATHSPEC_EXCLUSIONS: readonly string[] = [
  ':(exclude)dist/**',
  ':(exclude)*.map',
  ':(exclude)*-lock.json',
  ':(exclude)package-lock.json',
  ':(exclude)pnpm-lock.yaml',
  ':(exclude)yarn.lock',
];

function isExcludedPath(relPath: string): boolean {
  const norm = relPath.replace(/\\/g, '/');
  return (
    norm.startsWith('dist/') ||
    norm === 'dist' ||
    /(?:^|\/)dist\//.test(norm) ||
    norm.endsWith('.map') ||
    norm.endsWith('-lock.json') ||
    norm.endsWith('package-lock.json') ||
    norm.endsWith('pnpm-lock.yaml') ||
    norm.endsWith('yarn.lock')
  );
}

const SNAPSHOT_BYTES = 3 * 1024 * 1024;
/** The bytes Git looks at to call a file binary: a NUL among the first 8,000. */
const GIT_BINARY_PROBE_BYTES = 8000;
function boundedSnapshot(text: string, omissions: string[]): string {
  if (Buffer.byteLength(text.trim()) > SNAPSHOT_BYTES) omissions.push('Total snapshot byte budget reached.');
  return truncateToByteLength(text.trim(), SNAPSHOT_BYTES, '\n[Incomplete snapshot: total prompt budget reached.]');
}

export function combineSignals(signal1?: AbortSignal | null, signal2?: AbortSignal | null): AbortSignal | null {
  const activeSignals = [signal1, signal2].filter((s): s is AbortSignal => !!s);
  if (activeSignals.length === 0) return null;
  if (activeSignals.length === 1) return activeSignals[0];
  if (typeof AbortSignal.any === 'function') {
    return AbortSignal.any(activeSignals);
  }
  const controller = new AbortController();
  for (const s of activeSignals) {
    if (s.aborted) {
      controller.abort(s.reason);
      return controller.signal;
    }
    s.addEventListener('abort', () => controller.abort(s.reason), { once: true });
  }
  return controller.signal;
}

/**
 * Bounds a Git command timeout by the call's execution or teardown budget when present, falling
 * back to `defaultMs` when no budget exists.
 */
export function boundGitTimeout(context: BackendReadContext | undefined, defaultMs = 15000): number {
  let bounded = defaultMs;
  if (context?.timeoutMs !== undefined && Number.isFinite(context.timeoutMs)) {
    bounded = Math.min(bounded, context.timeoutMs);
  }
  if (context?.budget) {
    const remaining = context.phase === 'teardown' ? context.budget.remainingTeardownMs() : context.budget.remainingExecutionMs();
    bounded = Math.min(bounded, remaining);
  }
  return Math.max(0, bounded);
}

/**
 * The timeout of one Git command of a review (#286): the call's remaining budget (teardown time in
 * the teardown phase), not a fixed per-command limit; 15 s only when the call has no budget. Other
 * callers keep their own bounds, such as the short deadline of a progress view.
 */
export function reviewGitTimeout(context: BackendReadContext | undefined): number {
  if (!context?.budget) return 15000;
  return Math.max(0, context.phase === 'teardown' ? context.budget.remainingTeardownMs() : context.budget.remainingExecutionMs());
}

export function normalizeSignalAndContext(
  signalOrContext?: AbortSignal | null | BackendReadContext,
  explicitContext?: BackendReadContext,
): { abortSignal?: AbortSignal; context?: BackendReadContext } {
  if (
    signalOrContext &&
    typeof (signalOrContext as AbortSignal).addEventListener !== 'function' &&
    typeof (signalOrContext as AbortSignal).aborted !== 'boolean'
  ) {
    const ctx = signalOrContext as BackendReadContext;
    return { abortSignal: ctx.abortSignal, context: ctx };
  }
  const abortSignal = (signalOrContext as AbortSignal) ?? undefined;
  const context = explicitContext ?? (abortSignal ? { abortSignal } : undefined);
  return { abortSignal, context };
}

export function assertNotExpired(
  effectiveSignal?: AbortSignal | null,
  context?: BackendReadContext,
  phase = 'Git operation',
  isPreLaunch = false,
): void {
  const isExpired =
    context?.phase === 'teardown'
      ? Boolean(context.budget?.isTotalExpired() || (context.budget && context.budget.remainingTeardownMs() <= 0))
      : Boolean(
          context?.budget?.isExecutionExpired() ||
          context?.budget?.isTimedOut() ||
          (context?.budget && context.budget.remainingExecutionMs() <= 0),
        );

  if (effectiveSignal?.aborted) {
    if (isExpired) {
      throw new ToolError('TIMEOUT', `Execution budget expired ${isPreLaunch ? 'before' : 'during'} ${phase.toLowerCase()}.`);
    }
    throw new ToolError(...abortOutcome(effectiveSignal, `${phase} cancelled${isPreLaunch ? ' before launch' : ''}.`));
  }
  if (isExpired) {
    throw new ToolError('TIMEOUT', `Execution budget expired ${isPreLaunch ? 'before' : 'during'} ${phase.toLowerCase()}.`);
  }
}

/** Repository-routing Git environment variables (`git rev-parse --local-env-vars` plus namespace/ceiling) stripped when targeting a snapshot copy. */
export const REPOSITORY_LOCAL_GIT_ENV_VARS: ReadonlySet<string> = new Set([
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'GIT_CEILING_DIRECTORIES',
  'GIT_COMMON_DIR',
  'GIT_CONFIG',
  'GIT_CONFIG_COUNT',
  'GIT_CONFIG_PARAMETERS',
  'GIT_DIR',
  'GIT_GRAFT_FILE',
  'GIT_IMPLICIT_WORK_TREE',
  'GIT_INDEX_FILE',
  'GIT_NAMESPACE',
  'GIT_NO_REPLACE_OBJECTS',
  'GIT_OBJECT_DIRECTORY',
  'GIT_PREFIX',
  'GIT_REPLACE_REF_BASE',
  'GIT_SHALLOW_FILE',
  'GIT_WORK_TREE',
]);

/**
 * Environment overrides for review Git commands on the source repository: disables replace
 * objects so source collection and the snapshot copy always see the same commits and patches.
 */
export function reviewGitEnv(overrides?: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return { GIT_NO_REPLACE_OBJECTS: '1', ...overrides };
}

const completeGitEnvs = new WeakSet<NodeJS.ProcessEnv>();

/**
 * Complete child environment for Git commands targeting a separate snapshot copy: strips
 * repository-local Git routing variables from `process.env` so `GIT_DIR` or `GIT_INDEX_FILE`
 * cannot redirect commands back to the source repository, and disables replace objects.
 */
export function isolatedCopyGitEnv(overrides?: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined) continue;
    const canonical = process.platform === 'win32' ? key.toUpperCase() : key;
    if (REPOSITORY_LOCAL_GIT_ENV_VARS.has(canonical)) continue;
    env[key] = value;
  }
  env.GIT_NO_REPLACE_OBJECTS = '1';
  if (overrides) {
    for (const [key, value] of Object.entries(overrides)) {
      if (process.platform === 'win32') {
        const upper = key.toUpperCase();
        for (const existing of Object.keys(env)) {
          if (existing.toUpperCase() === upper) delete env[existing];
        }
      }
      if (value === undefined) delete env[key];
      else env[key] = value;
    }
  }
  completeGitEnvs.add(env);
  return env;
}

function buildGitEnv(overrides?: NodeJS.ProcessEnv): NodeJS.ProcessEnv | undefined {
  if (!overrides) return undefined;
  if (completeGitEnvs.has(overrides)) return overrides;
  const merged: NodeJS.ProcessEnv = { ...process.env };
  for (const [key, value] of Object.entries(overrides)) {
    if (process.platform === 'win32') {
      const upper = key.toUpperCase();
      for (const existing of Object.keys(merged)) {
        if (existing.toUpperCase() === upper) delete merged[existing];
      }
    }
    if (value === undefined) delete merged[key];
    else merged[key] = value;
  }
  return merged;
}

export type GitCommonDirResult = { ok: true; commonDir: string } | { ok: false; notAGitRepo: boolean; reason: string };

async function hasDotGitEntryOrAccessError(dir: string): Promise<boolean> {
  let current = path.resolve(dir);
  for (let depth = 0; depth < 128; depth++) {
    try {
      await fs.lstat(path.join(current, '.git'));
      return true;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code && code !== 'ENOENT' && code !== 'ENOTDIR') {
        return true;
      }
    }
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return false;
}

/**
 * Resolves `git rev-parse --git-common-dir` for `dir` under `LC_ALL=C`, distinguishing
 * a folder outside any Git repository (`notAGitRepo: true`) from all other failures
 * (timeout, missing `git`, dubious ownership, unreadable `.git`, etc.).
 */
export async function probeGitCommonDir(dir: string, context?: BackendReadContext): Promise<GitCommonDirResult> {
  let stat: Awaited<ReturnType<typeof fs.stat>>;
  try {
    stat = await fs.stat(dir);
  } catch (err) {
    return { ok: false, notAGitRepo: false, reason: `directory is not accessible (${(err as Error).message})` };
  }
  if (!stat.isDirectory()) {
    return { ok: false, notAGitRepo: false, reason: 'path is not a directory' };
  }

  const budgetSignal = context?.phase === 'teardown' ? context.budget?.teardownSignal : context?.budget?.executionSignal;
  const effectiveSignal = combineSignals(context?.abortSignal, budgetSignal);
  const effectiveTimeout = boundGitTimeout(context, 15000);

  if (context?.abortSignal?.aborted && errorCodeOf(context.abortSignal.reason, 'ABORTED') !== 'TIMEOUT') {
    throw new ToolError('ABORTED', 'Git operation cancelled before launch.');
  }
  if (effectiveTimeout <= 0 || effectiveSignal?.aborted) {
    return { ok: false, notAGitRepo: false, reason: 'Git rev-parse timed out.' };
  }

  const result = await runCommand('git', ['rev-parse', '--git-common-dir'], {
    cwd: dir,
    env: buildGitEnv(isolatedCopyGitEnv({ LC_ALL: 'C', LANG: 'C', LANGUAGE: 'C' })),
    abortSignal: effectiveSignal,
    timeoutMs: effectiveTimeout,
    maxBufferBytes: 64 * 1024,
  });

  if (result.status === 'cancelled' || result.error?.code === 'ABORTED') {
    const [code, message] = abortOutcome(effectiveSignal, result.error?.message || 'Git operation cancelled.');
    if (code === 'TIMEOUT') {
      return { ok: false, notAGitRepo: false, reason: result.error?.message || 'Git rev-parse timed out.' };
    }
    throw new ToolError(code, message);
  }
  if (result.status === 'timed_out' || result.error?.code === 'TIMEOUT') {
    return { ok: false, notAGitRepo: false, reason: result.error?.message || 'Git rev-parse timed out.' };
  }
  if (result.status !== 'completed') {
    const stderr = result.stderr.trim();
    const gitSaysNotRepo =
      !result.error &&
      result.exitCode === 128 &&
      /^fatal: not a git repository \(or any (?:of the parent directories|parent up to mount point [^\n)]+)\): \.git$/i.test(stderr);
    const dotGitPresent = gitSaysNotRepo ? await hasDotGitEntryOrAccessError(dir) : false;
    return {
      ok: false,
      notAGitRepo: gitSaysNotRepo && !dotGitPresent,
      reason:
        dotGitPresent && gitSaysNotRepo
          ? `unreadable or invalid .git repository in '${dir}'`
          : result.error?.message || stderr || `Git exited with code ${result.exitCode}`,
    };
  }
  if (result.isTruncated) {
    return { ok: false, notAGitRepo: false, reason: 'git rev-parse --git-common-dir output exceeded buffer limit' };
  }
  const trimmed = result.stdout.trim();
  if (!trimmed || trimmed.includes('\0')) {
    return { ok: false, notAGitRepo: false, reason: 'git rev-parse --git-common-dir returned empty or invalid output' };
  }
  return { ok: true, commonDir: path.resolve(dir, trimmed) };
}

export async function runGit(
  args: string[],
  cwd = process.cwd(),
  abortSignalOrContext?: AbortSignal | null | BackendReadContext,
  timeoutMs = 15000,
  onTruncated?: () => void,
  explicitContext?: BackendReadContext,
  /** Variables added to the environment, such as a temporary index (`undefined` removes a variable). */
  env?: NodeJS.ProcessEnv,
  /** Receives every output line, however long the output is; the returned text stays bounded. */
  onLine?: (line: string) => void,
  /** Longest line `onLine` takes, in bytes (512 KiB by default); a longer one fails the command. */
  maxLineBytes?: number,
  /** Text the command reads from its standard input. */
  stdinInput?: string,
): Promise<string> {
  const { abortSignal, context } = normalizeSignalAndContext(abortSignalOrContext, explicitContext);
  const budgetSignal = context?.phase === 'teardown' ? context.budget?.teardownSignal : context?.budget?.executionSignal;
  const effectiveSignal = combineSignals(abortSignal, combineSignals(context?.abortSignal, budgetSignal));
  const effectiveTimeout = boundGitTimeout(context, timeoutMs);

  // Pre-flight validation
  assertNotExpired(effectiveSignal, context, 'Git command', true);
  if (effectiveTimeout <= 0) {
    throw new ToolError('TIMEOUT', 'Git operation deadline expired.');
  }

  const resolvedEnv = buildGitEnv(env);
  const result = await runCommand('git', args, {
    cwd,
    ...(resolvedEnv ? { env: resolvedEnv } : {}),
    abortSignal: effectiveSignal,
    timeoutMs: effectiveTimeout,
    maxBufferBytes: 4 * 1024 * 1024,
    ...(stdinInput === undefined ? {} : { stdinInput }),
    ...(onLine ? { onStdoutLine: onLine, ...(maxLineBytes ? { maxLineBytes } : {}) } : {}),
  });

  if (result.status !== 'completed') {
    const isBudgetExceeded =
      context?.phase === 'teardown'
        ? Boolean(context.budget?.isTotalExpired() || (context.budget && context.budget.remainingTeardownMs() <= 0))
        : Boolean(
            context?.budget?.isExecutionExpired() ||
            context?.budget?.isTimedOut() ||
            (context?.budget && context.budget.remainingExecutionMs() <= 0),
          );
    if (isBudgetExceeded) {
      throw new ToolError('TIMEOUT', 'Execution budget expired during Git operation.');
    }
    if (result.status === 'cancelled' || result.error?.code === 'ABORTED' || effectiveSignal?.aborted) {
      throw new ToolError(...abortOutcome(effectiveSignal, result.error?.message || 'Git operation cancelled.'));
    }
    if (result.status === 'timed_out' || result.error?.code === 'TIMEOUT') {
      throw new ToolError('TIMEOUT', result.error?.message || 'Git operation timed out.');
    }
    throw new Error(result.error?.message || result.stderr.trim() || `Git exited with code ${result.exitCode}`);
  }

  assertNotExpired(effectiveSignal, context, 'Git operation');

  if (result.isTruncated) {
    onTruncated?.();
    return result.stdout + '\n\n[Warning: Git diff exceeded buffer limit (4MB) and was truncated.]';
  }
  return result.stdout;
}

/**
 * Waits for independent Git reads started at once: a start of Git costs more than most reads
 * (32 to 230 ms on Windows, #492). Unlike `Promise.all` it waits for every read also when one
 * fails, so no Git process outlives the call, and the failure it throws does not depend on timing.
 * @param reads - The started reads.
 * @returns Their answers, in the same order.
 * @throws The first cancellation or time limit in the order given, since it ends the whole call,
 * otherwise the first failure in that order.
 */
export async function settleReads<T extends readonly unknown[]>(reads: T): Promise<{ -readonly [K in keyof T]: Awaited<T[K]> }> {
  const settled = await Promise.allSettled(reads);
  const failures = settled.filter(read => read.status === 'rejected').map(read => read.reason as unknown);
  const stop = failures.find(err => err instanceof ToolError && (err.code === 'ABORTED' || err.code === 'TIMEOUT'));
  if (failures.length) throw stop ?? failures[0];
  return settled.map(read => (read as PromiseFulfilledResult<unknown>).value) as { -readonly [K in keyof T]: Awaited<T[K]> };
}

/** What the index entries under a directory show about a review's input. */
export interface IndexFindings {
  /** An entry is flagged `assume-unchanged` or `skip-worktree`, which hides working-tree changes. */
  flagged: boolean;
  submodule: boolean;
  unmerged: boolean;
}

/**
 * Reads the index entries under `cwd` in one listing, line by line and with quoted paths, so
 * large indexes are not cut at the 4 MiB buffered output bound (#345, #375).
 */
async function readIndexFindings(
  cwd: string,
  abortSignal: AbortSignal | null | undefined,
  context: BackendReadContext | undefined,
  env: NodeJS.ProcessEnv | undefined,
): Promise<IndexFindings> {
  const findings: IndexFindings = { flagged: false, submodule: false, unmerged: false };
  // Each line is `<tag> <mode> <object> <stage>\t<path>`.
  const args = ['-c', 'core.quotePath=true', 'ls-files', '-v', '--stage', '--', '.'];
  await runGit(args, cwd, abortSignal, reviewGitTimeout(context), undefined, context, env, line => {
    if (/^[a-zS] /.test(line)) findings.flagged = true;
    if (/^\S 160000 /.test(line)) findings.submodule = true;
    if (/^\S \d{6} [0-9a-f]+ [123]\t/.test(line)) findings.unmerged = true;
  });
  return findings;
}

/**
 * Whether any tracked index entry under `cwd` has a flag that hides working-tree changes
 * (`assume-unchanged` or `skip-worktree`), at any size of the index (#345, #375).
 * @param cwd - Directory in the work tree; entries outside it are not read.
 * @param abortSignal - Cancellation signal, combined with `context`.
 * @param context - Read context with the call's cancellation and deadline.
 * @param env - Environment of the Git command.
 */
export async function hasIndexFlags(
  cwd: string,
  abortSignal: AbortSignal | null | undefined,
  context: BackendReadContext | undefined,
  env: NodeJS.ProcessEnv | undefined = reviewGitEnv(),
): Promise<boolean> {
  return (await readIndexFindings(cwd, abortSignal, context, env)).flagged;
}

/** Git's answers about one state of a workspace. */
export interface GitAnswers {
  /** The output of a read command, and whether it was cut at the output bound. */
  text(args: string[]): Promise<{ output: string; cut: boolean }>;
  index(): Promise<IndexFindings>;
}

/**
 * Answers each question about a workspace once, for the parts of one collection, which describe
 * the same moment (#492). A later look at the workspace, such as the check after a turn, needs
 * answers of its own.
 * @param cwd - Directory the commands run in.
 * @param abortSignal - Cancellation signal, combined with `context`.
 * @param context - Read context with the call's cancellation and deadline.
 */
export function createGitAnswers(cwd: string, abortSignal?: AbortSignal | null, context?: BackendReadContext): GitAnswers {
  const texts = new Map<string, Promise<{ output: string; cut: boolean }>>();
  let index: Promise<IndexFindings> | undefined;
  const read = async (args: string[]) => {
    let cut = false;
    const onCut = () => {
      cut = true;
    };
    const output = await runGit(args, cwd, abortSignal, reviewGitTimeout(context), onCut, context, reviewGitEnv());
    return { output, cut };
  };
  return {
    text: args => {
      const question = args.join('\0');
      const known = texts.get(question);
      if (known) return known;
      const answer = read(args);
      texts.set(question, answer);
      return answer;
    },
    index: () => (index ??= readIndexFindings(cwd, abortSignal, context, reviewGitEnv())),
  };
}

/**
 * Reads raw Git blob bytes for the given object IDs using a single bounded `git cat-file --batch`
 * invocation without UTF-8 decoding or smudge filters.
 * @param oids - Git blob object IDs to read.
 * @param cwd - Working directory inside the Git repository.
 * @param context - Optional cancellation and deadline context.
 * @param maxBufferBytes - Upper bound for total protocol stdout bytes.
 * @param env - Optional Git environment overrides (such as {@link isolatedCopyGitEnv}).
 * @returns Map from each requested OID to its raw Buffer bytes.
 */
export async function readGitBlobs(
  oids: readonly string[],
  cwd = process.cwd(),
  context?: BackendReadContext,
  maxBufferBytes = 17 * 1024 * 1024,
  env?: NodeJS.ProcessEnv,
): Promise<Map<string, Buffer>> {
  const uniqueOids = [...new Set(oids)];
  const blobs = new Map<string, Buffer>();
  if (!uniqueOids.length) return blobs;
  const budgetSignal = context?.phase === 'teardown' ? context.budget?.teardownSignal : context?.budget?.executionSignal;
  const effectiveSignal = combineSignals(context?.abortSignal, budgetSignal);
  const effectiveTimeout = boundGitTimeout(context, 15000);
  assertNotExpired(effectiveSignal, context, 'Git blob read', true);
  if (effectiveTimeout <= 0) {
    throw new ToolError('TIMEOUT', 'Git operation deadline expired.');
  }
  const chunks: Buffer[] = [];
  const result = await runCommand('git', ['cat-file', '--batch'], {
    cwd,
    ...(env ? { env: buildGitEnv(env) } : {}),
    stdinInput: `${uniqueOids.join('\n')}\n`,
    maxInputBytes: uniqueOids.length * 80 + 1024,
    abortSignal: effectiveSignal,
    timeoutMs: effectiveTimeout,
    maxBufferBytes,
    onStdoutChunk: chunk => {
      chunks.push(chunk);
    },
  });
  if (result.status !== 'completed') {
    if (result.status === 'cancelled' || result.error?.code === 'ABORTED' || effectiveSignal?.aborted) {
      throw new ToolError(...abortOutcome(effectiveSignal, result.error?.message || 'Git blob read cancelled.'));
    }
    if (result.status === 'timed_out' || result.error?.code === 'TIMEOUT') {
      throw new ToolError('TIMEOUT', result.error?.message || 'Git blob read timed out.');
    }
    throw new Error(result.error?.message || result.stderr.trim() || `Git exited with code ${result.exitCode}`);
  }
  assertNotExpired(effectiveSignal, context, 'Git blob read');
  const buf = Buffer.concat(chunks);
  let cursor = 0;
  for (const oid of uniqueOids) {
    const nl = buf.indexOf(0x0a, cursor);
    if (nl < 0) throw new Error(`Incomplete git cat-file header for object '${oid}'.`);
    const header = buf.subarray(cursor, nl).toString('utf8');
    const match = /^([0-9a-f]+) (blob|missing)(?: (\d+))?$/.exec(header);
    if (!match || match[1] !== oid || match[2] !== 'blob' || match[3] === undefined) {
      throw new Error(`Git object '${oid}' is missing or not a blob (${header}).`);
    }
    const size = Number(match[3]);
    const start = nl + 1;
    const end = start + size;
    if (!Number.isSafeInteger(size) || end + 1 > buf.length || buf[end] !== 0x0a) {
      throw new Error(`Truncated git cat-file payload for object '${oid}'.`);
    }
    blobs.set(oid, buf.subarray(start, end));
    cursor = end + 1;
  }
  if (cursor !== buf.length) {
    throw new Error('Unexpected trailing bytes in git cat-file output.');
  }
  return blobs;
}

export function sanitizeGitRef(ref: unknown): string {
  if (typeof ref !== 'string') {
    throw new Error('Validation Error: Git ref must be a string.');
  }
  const clean = ref.trim();
  if (!clean || clean.startsWith('-')) {
    throw new Error(`Validation Error: Git ref cannot be empty or start with a dash ('${ref}').`);
  }
  if (/[\s;`$|<>&"'\0]/.test(clean)) {
    throw new Error(`Validation Error: invalid characters in Git ref '${ref}'.`);
  }
  return clean;
}

/**
 * The Git arguments that compare a committed scope's base with its head: `diff <base> <head>`,
 * or `show --format= <head>` for a root commit. A merge commit compares with its first parent.
 */
export function committedComparison(info: Pick<GitScopeInfo, 'base' | 'head'>): string[] {
  if (!info.head) throw new Error('A committed review scope has no resolved head commit.');
  return info.base ? ['diff', info.base, info.head] : ['show', '--format=', info.head];
}

/**
 * Collects what a review scope changes.
 * @param rawScope - The scope as the caller named it; working changes by default.
 * @param workspaceCwd - Directory in the work tree; paths outside it are not collected.
 * @param abortSignalOrContext - Cancellation signal or read context.
 * @param explicitContext - Read context when the third argument is a signal.
 * @param answers - Git's answers shared with another part of the same collection.
 */
export async function collectGitScope(
  rawScope?: string | null,
  workspaceCwd = process.cwd(),
  abortSignalOrContext?: AbortSignal | null | BackendReadContext,
  explicitContext?: BackendReadContext,
  answers?: GitAnswers,
): Promise<GitScopeInfo> {
  const { abortSignal, context } = normalizeSignalAndContext(abortSignalOrContext, explicitContext);
  const { text, index: readIndex } = answers ?? createGitAnswers(workspaceCwd, abortSignal, context);
  const omissions: string[] = [];
  const untrackedBinaries: string[] = [];
  const git = async (args: string[]) => {
    const { output, cut } = await text(args);
    if (cut) omissions.push('Git command output exceeded its byte budget.');
    return output;
  };
  // Listings of a committed scope: commits bind it, so a listing cut at the bound only shortens
  // the orientation the prompt gives; it does not make the reviewed input incomplete.
  let listingCut = false;
  const listGit = async (args: string[]) => {
    const { output, cut } = await text(args);
    if (cut) listingCut = true;
    return output;
  };
  const describe = async (
    info: Omit<
      GitScopeInfo,
      | 'inputComplete'
      | 'omissions'
      | 'changedPaths'
      | 'generatedPaths'
      | 'generatedIds'
      | 'binaryFiles'
      | 'changedPathsCut'
      | 'hasStaged'
      | 'indexFlags'
    >,
    /** Untracked files, relative to the repository root. */
    untrackedPaths: readonly string[] = [],
  ): Promise<GitScopeInfo> => {
    if (/^GIT binary patch$|^Submodule |^[+-]Subproject commit |^(?:new|deleted) file mode 160000$/m.test(info.diff))
      omissions.push('Submodule contents were omitted.');
    // The work tree and its index matter only to working changes; a committed scope is its commits
    // (#281), and a snapshot of them refuses submodules itself.
    const working = info.type === 'uncommitted' || info.type === 'staged';
    const comparisons = scopeComparisons(info);
    const names = ['--name-only', '-z', '--no-renames', '--no-ext-diff', '--no-textconv'];
    const [index, listings, raw, numstats] = await settleReads([
      working ? readIndex() : undefined,
      settleReads(comparisons.map(comparison => (working ? git : listGit)([...comparison, ...names, '--', '.']))),
      working ? '' : listGit([...committedComparison(info), '--raw', '-z', '--no-renames', '--no-ext-diff', '--', '.']),
      settleReads(comparisons.map(comparison => binaryNumstat(info, comparison))),
    ] as const);
    if (index?.submodule) omissions.push('Workspace contains submodules whose contents are not collected.');
    if (index?.unmerged) omissions.push('Unmerged index entries prevent a complete snapshot.');
    if (index?.flagged) omissions.push('Index flags hide working-file changes (assume-unchanged or skip-worktree).');
    // Unstaged paths come before staged ones; the order is part of the review's identity.
    const inventory = [...listings].reverse().join('');
    if (!working) {
      // A gitlink added, changed or removed by the commits: its contents are no part of them.
      if (raw.split('\0').some(entry => /^\n?:(?:160000 \d{6}|\d{6} 160000) /.test(entry)))
        omissions.push('Submodule contents were omitted.');
      // A listing cut at the bound may have missed a gitlink: one in either tree then counts.
      else if (listingCut) {
        for (const tree of [info.base, info.head].filter((rev): rev is string => Boolean(rev))) {
          // A tree too large to list whole may hide a gitlink: then the input cannot be called complete.
          let treeCut = false;
          const modes = await runGit(
            ['ls-tree', '-r', '-z', '--format=%(objectmode)', tree, '--', '.'],
            workspaceCwd,
            abortSignal,
            reviewGitTimeout(context),
            () => {
              treeCut = true;
            },
            context,
            reviewGitEnv(),
          );
          if (treeCut || /(?:^|\0)160000(?:\0|$)/.test(modes)) {
            omissions.push('Submodule contents were omitted.');
            break;
          }
        }
      }
    }
    const inventoried = [...new Set([...inventory.split('\0').filter(Boolean), ...untrackedPaths])];
    const changedPaths = inventoried.filter(file => !isExcludedPath(file));
    const generatedPaths = inventoried.filter(file => isExcludedPath(file));
    // Commits bind their generated files by their ids; working changes need their contents named.
    const generatedIds = info.type === 'uncommitted' || info.type === 'staged' ? await identifyGenerated(generatedPaths) : undefined;
    // The collected text, and any digest of Git's untrimmed output the caller gave, bind the change.
    const diffDigest =
      info.diff || info.diffDigest
        ? createHash('sha256')
            .update(info.diff)
            .update('\0')
            .update(info.diffDigest ?? '')
            .digest('hex')
        : undefined;
    const diff = boundedSnapshot(info.diff, omissions);
    const binaryFiles = await identifyBinaries(info, comparisons, numstats);
    // The snapshot is trimmed and may be cut: its offsets move with the trim and end at the cut.
    const shift = info.diff.length - info.diff.trimStart().length;
    const untracked = info.untracked && {
      section: info.untracked.section - shift,
      files: info.untracked.files.map(file => ({ ...file, offset: file.offset - shift })).filter(file => file.offset < diff.length),
    };
    return {
      ...info,
      diff,
      changedPaths,
      generatedPaths,
      ...(generatedIds ? { generatedIds } : {}),
      ...(diffDigest ? { diffDigest } : {}),
      ...(listingCut ? { changedPathsCut: true } : {}),
      // Generated files are left out of the collected text, but a staged one is still staged.
      ...(info.type === 'uncommitted' && listings[0] ? { hasStaged: true } : {}),
      ...(index ? { indexFlags: index.flagged } : {}),
      binaryFiles,
      inputComplete: omissions.length === 0,
      omissions,
      ...(untracked && untracked.section < diff.length ? { untracked } : {}),
    };
  };
  /** The comparisons that show a scope; staged changes come first. */
  const scopeComparisons = (info: Pick<GitScopeInfo, 'type' | 'base' | 'head'>): string[][] => {
    // Uncommitted content may differ in the index and the working tree; both are reviewed.
    if (info.type === 'uncommitted') return [['diff', '--cached'], ['diff']];
    if (info.type === 'staged') return [['diff', '--cached']];
    return [committedComparison(info)];
  };
  const binaryOptions = ['-z', '--no-renames', '--relative', '--no-ext-diff', '--no-textconv'];
  // A committed scope is binary or text by the reviewed commit's attributes, as in its snapshot,
  // not by the work tree beside it; Git before 2.40 has no --attr-source and uses the work tree's.
  const binaryNumstat = async (info: Pick<GitScopeInfo, 'head'>, comparison: string[]) => {
    const args = [...comparison, '--numstat', ...binaryOptions, '--', '.'];
    if (!info.head) return git(args);
    // Git before 2.40 has no --attr-source: the work tree's attributes decide there, which may
    // differ from the commit's (a documented limitation of those Git versions).
    return listGit([`--attr-source=${info.head}`, ...args]).catch((err: unknown) => {
      if (err instanceof ToolError || !/attr-source/i.test((err as Error).message)) throw err;
      return listGit(args);
    });
  };
  /**
   * Finds the scope's binary changes from Git's machine-readable output, never from diff text a
   * file could imitate, and gives each the Git blob id of its reviewed content, so an unchanged
   * repeat is recognized only when those bytes are unchanged too. Working-tree content is
   * hashed by `git hash-object`, bounded like every Git call. Paths are relative to the
   * workspace. A binary whose identity cannot be found makes the input incomplete.
   */
  const identifyBinaries = async (
    info: Pick<GitScopeInfo, 'type' | 'head'>,
    comparisons: readonly string[][],
    numstats: readonly string[],
  ): Promise<BinaryChange[]> => {
    // Per file: its status and the identities of each reviewed state; `worktree` is hashed below.
    const found = new Map<string, { status: BinaryChange['status']; ids: string[]; worktree: boolean; regular: boolean }>();
    for (const [position, comparison] of comparisons.entries()) {
      const numstat = numstats[position]!.split('\0');
      const binary = new Set(
        numstat.map(entry => /^-\t-\t([\s\S]+)$/.exec(entry.replace(/^\n/, ''))?.[1]).filter((file): file is string => Boolean(file)),
      );
      if (!binary.size) continue;
      // `--raw -z`: a `:<modes> <old> <new> <status>` field, then the path.
      const raw = (await (info.head ? listGit : git)([...comparison, '--raw', '--no-abbrev', ...binaryOptions, '--', '.'])).split('\0');
      for (let i = 0; i + 1 < raw.length; i += 2) {
        const match = /^:\d{6} (\d{6}) [0-9a-f]+ ([0-9a-f]+) ([A-Z])/.exec(raw[i].replace(/^\n/, ''));
        const file = raw[i + 1];
        if (!match || !binary.has(file)) continue;
        const [, mode, id, letter] = match;
        const status = letter === 'A' ? 'added' : letter === 'D' ? 'deleted' : 'modified';
        const earlier = found.get(file) ?? { status, ids: [], worktree: false, regular: true };
        earlier.status = earlier.status === 'added' && status !== 'deleted' ? 'added' : status;
        if (status === 'deleted') earlier.ids.push('deleted');
        else if (/^0+$/.test(id)) earlier.worktree = true;
        else earlier.ids.push(id);
        // Only regular files are hashed; a symlink or gitlink is not reviewable content.
        if (status !== 'deleted' && mode !== '100644' && mode !== '100755') earlier.regular = false;
        found.set(file, earlier);
      }
    }
    for (const file of untrackedBinaries) found.set(file, { status: 'added', ids: [], worktree: true, regular: true });
    // Git calls a working file clean when it normalizes to the index blob; its own bytes are
    // still what an uncommitted review covers, so every present one is hashed.
    if (info.type === 'uncommitted') for (const change of found.values()) if (change.status !== 'deleted') change.worktree = true;
    // The working tree has no blob id yet. Git hashes those files itself, unfiltered, after
    // lstat (metadata only) shows a regular file inside the workspace, never a link's target.
    const root = await fs.realpath(workspaceCwd);
    const unhashed: string[] = [];
    for (const [file, change] of found) {
      if (!change.worktree || !change.regular) continue;
      const stat = await fs.lstat(path.resolve(root, file)).catch(() => undefined);
      if (stat?.isFile() && path.resolve(root, file).startsWith(root + path.sep)) unhashed.push(file);
      else change.regular = false;
    }
    for (let start = 0; start < unhashed.length; start += 100) {
      const batch = unhashed.slice(start, start + 100);
      const ids = (await git(['hash-object', '--no-filters', '--', ...batch])).split(/\r?\n/).filter(Boolean);
      const modes = await Promise.all(
        batch.map(async file => (((await fs.stat(path.resolve(root, file)).catch(() => undefined))?.mode ?? 0) & 0o111 ? 'x' : '-')),
      );
      batch.forEach((file, index) => {
        // The executable bit is part of what the diff shows, so a working file binds it too.
        if (/^[0-9a-f]{40,64}$/.test(ids[index] ?? '')) found.get(file)!.ids.push(`worktree:${modes[index]}:${ids[index]}`);
        else found.get(file)!.regular = false;
      });
    }
    return [...found].map(([file, change]) => {
      if (!change.regular || (change.worktree && !change.ids.some(id => id.startsWith('worktree:'))) || !change.ids.length) {
        omissions.push(`Binary file identity unavailable: ${file}`);
      }
      return { path: file, status: change.status, id: change.ids.join('+') || 'unknown' };
    });
  };
  /**
   * The index entry and, unfiltered, the working bytes of each generated file, by Git itself;
   * paths are relative to the repository root, as the inventory gives them.
   */
  const identifyGenerated = async (files: readonly string[]): Promise<string[]> => {
    if (!files.length) return [];
    const top = (await git(['rev-parse', '--show-toplevel'])).trim();
    const ids: string[] = [];
    for (let start = 0; start < files.length; start += 100) {
      const batch = files.slice(start, start + 100);
      ids.push(await git(['ls-files', '-s', '-z', '--', ...batch.map(file => `:(top,literal)${file}`)]));
      const present: string[] = [];
      for (const file of batch) {
        const stat = await fs.lstat(path.join(top, file)).catch(() => undefined);
        // An ignored file at a generated path is no part of the change: its bytes do not bind it.
        if (
          stat &&
          (await git(['check-ignore', '-q', '--', path.join(top, file)]).then(
            () => true,
            (err: unknown) => {
              if (err instanceof ToolError) throw err;
              return false;
            },
          ))
        )
          ids.push(`${file}:ignored`);
        else if (stat?.isFile()) present.push(file);
        // A link is its target, as Git stores it.
        else if (stat?.isSymbolicLink()) ids.push(`${file}:link:${await fs.readlink(path.join(top, file)).catch(() => 'unreadable')}`);
        else ids.push(`${file}:absent`);
      }
      if (present.length) {
        const hashes = (await git(['hash-object', '--no-filters', '--', ...present.map(file => path.join(top, file))])).split(/\r?\n/);
        for (const [index, file] of present.entries()) {
          // The executable bit is part of what the diff shows, so it binds too.
          const executable = ((await fs.stat(path.join(top, file)).catch(() => undefined))?.mode ?? 0) & 0o111 ? 'x' : '-';
          ids.push(`${file}:${executable}:${hashes[index] ?? 'unknown'}`);
        }
      }
    }
    return ids;
  };
  const scope = typeof rawScope === 'string' && rawScope.trim() ? rawScope.trim() : 'uncommitted';

  if (scope !== 'uncommitted' && scope.startsWith('-')) {
    throw new Error('Validation Error: target cannot start with a dash or flag.');
  }

  // Outside a repository, or in one Git refuses (dubious ownership), `git diff` falls back to
  // `--no-index` and rejects `--cached`. Report Git's own reason instead of that symptom.
  let prefix: string;
  try {
    prefix = (await git(['rev-parse', '--show-prefix'])).replace(/\r?\n$/, '');
  } catch (err) {
    if (err instanceof ToolError) throw err;
    const reason =
      (err as Error).message
        .split(/\r?\n/)
        .map(line => line.trim())
        .find(Boolean) ?? 'git rev-parse failed';
    throw new ToolError('INPUT_LIMIT', `Review needs a Git repository that Git accepts in this workspace. Git: ${reason}`);
  }

  /** The full id of a commit; Git's own message when there is none. */
  const resolveCommit = async (ref: string) => (await git(['rev-parse', '--verify', `${sanitizeGitRef(ref)}^{commit}`])).trim();
  /** The full id of a commit, or undefined when it does not exist (a root commit's parent, HEAD without commits). */
  const optionalCommit = (ref: string) =>
    git(['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]).then(
      out => out.trim() || undefined,
      (err: unknown) => {
        if (err instanceof ToolError) throw err;
        return undefined;
      },
    );
  const mergeBase = async (one: string, two: string) => {
    const found = await git(['merge-base', one, two]).catch((err: unknown) => {
      if (err instanceof ToolError) throw err;
      throw new Error(`Validation Error: ${one.slice(0, 12)} and ${two.slice(0, 12)} have no common commit to compare against.`);
    });
    return found.trim();
  };

  // Without a commit after `--cached`, Git compares with HEAD, or with nothing when there is none.
  const stagedDiff = ['diff', '--unified=1', '--no-ext-diff', '--no-textconv', '--cached', '--', '.', ...GIT_DIFF_PATHSPEC_EXCLUSIONS];

  // 1. Uncommitted working changes (Default: staged + unstaged + untracked)
  if (scope === 'uncommitted' || scope === 'working' || scope === 'all') {
    const [base, staged, unstaged, others] = await settleReads([
      optionalCommit('HEAD'),
      git(stagedDiff),
      git(['diff', '--unified=1', '--no-ext-diff', '--no-textconv', '--', '.', ...GIT_DIFF_PATHSPEC_EXCLUSIONS]),
      git(['ls-files', '-z', '--others', '--exclude-standard', '--', '.']),
    ] as const);

    // The parts are trimmed to join them; whitespace at their ends still binds through this digest.
    const untrimmed = createHash('sha256').update(staged).update('\0').update(unstaged).digest('hex');
    let diff = [staged.trim(), unstaged.trim()].filter(Boolean).join('\n\n');

    const allUntracked = others.split('\0').filter(Boolean);
    const untracked = allUntracked.filter(file => !isExcludedPath(file));
    const untrackedModes = await attributeTextModes(git, allUntracked);
    let untrackedLayout: GitScopeInfo['untracked'];
    if (untracked.length) {
      untrackedLayout = { section: diff.length + 2, files: [] };
      diff += '\n\n--- UNTRACKED FILE SNAPSHOT (workspace scope) ---\n';
      const root = await fs.realpath(workspaceCwd);
      const budgetSignal = context?.phase === 'teardown' ? context.budget?.teardownSignal : context?.budget?.executionSignal;
      const effectiveSignal = combineSignals(abortSignal, combineSignals(context?.abortSignal, budgetSignal));
      for (const filename of untracked) {
        assertNotExpired(effectiveSignal, context, 'Untracked file collection');
        if (Buffer.byteLength(diff) >= SNAPSHOT_BYTES) {
          omissions.push('Additional untracked files omitted.');
          diff += '\n[Additional untracked files omitted: prompt budget.]';
          break;
        }
        try {
          const file = path.resolve(root, filename),
            stat = await fs.lstat(file);
          if (!stat.isFile() || !file.startsWith(root + path.sep)) {
            omissions.push(`Non-regular file: ${filename}`);
            diff += `\n[Omitted non-regular file: ${filename}]`;
            continue;
          }
          const real = await fs.realpath(file);
          if (!real.startsWith(root + path.sep)) {
            omissions.push(`File outside workspace: ${filename}`);
            diff += `\n[Omitted file outside workspace: ${filename}]`;
            continue;
          }
          const text = await readBoundedFile(file, 256 * 1024);
          // Binary as Git calls it: by its attributes, else by a NUL among the first bytes it probes.
          const mode = untrackedModes.get(filename);
          const binary = mode === 'binary' || (mode !== 'text' && (await startsBinary(file)));
          if (binary) untrackedBinaries.push(filename);
          else untrackedLayout!.files.push({ path: filename, offset: diff.length + 1 });
          diff += binary ? `\n[Binary file not collected: ${filename}]` : `\n--- ${filename} ---\n${text}\n`;
        } catch {
          omissions.push(`Unreadable or oversized file: ${filename}`);
          diff += `\n[Omitted unreadable or oversized file: ${filename}]`;
        }
      }
    }

    // Untracked generated files are left out of the collected text but are part of the change:
    // a binary one is named like any other.
    for (const file of allUntracked.filter(isExcludedPath)) {
      const full = path.resolve(workspaceCwd, file);
      if (!(await fs.lstat(full).catch(() => undefined))?.isFile()) continue;
      const mode = untrackedModes.get(file);
      if (mode === 'binary' || (mode !== 'text' && (await startsBinary(full)))) untrackedBinaries.push(file);
    }
    // The text of an untracked file is decoded for the diff, which may lose bytes; its Git blob id,
    // of the unfiltered bytes, binds it exactly.
    const untrackedText = untrackedLayout?.files.map(file => file.path) ?? [];
    const untrackedIds: string[] = [];
    for (let start = 0; start < untrackedText.length; start += 100) {
      const batch = untrackedText.slice(start, start + 100);
      const hashes = (await git(['hash-object', '--no-filters', '--', ...batch])).split(/\r?\n/);
      for (const [index, file] of batch.entries()) {
        // The executable bit is part of what the diff shows, so it binds too.
        const executable = ((await fs.stat(path.resolve(workspaceCwd, file)).catch(() => undefined))?.mode ?? 0) & 0o111 ? 'x' : '-';
        untrackedIds.push(`${file}:${executable}:${hashes[index] ?? 'unknown'}`);
      }
    }
    return describe(
      {
        type: 'uncommitted',
        label: 'Uncommitted working changes (staged, unstaged, untracked)',
        diff,
        diffDigest: untrimmed,
        ...(base ? { base } : {}),
        nativeArgs: ['--uncommitted'],
        ...(untrackedLayout ? { untracked: untrackedLayout } : {}),
        ...(untrackedIds.length ? { untrackedIds } : {}),
      },
      // Relative to the repository root, as `git diff --name-only` gives the other paths.
      allUntracked.map(file => prefix + file),
    );
  }

  // 2. Staged index changes only
  if (scope === 'staged' || scope === 'cached' || scope === 'index') {
    const [diff, base] = await settleReads([git(stagedDiff), optionalCommit('HEAD')] as const);
    return describe({
      type: 'staged',
      label: 'Staged index changes',
      diff,
      ...(base ? { base } : {}),
      nativeArgs: null,
    });
  }

  // 3. Revision ranges (e.g. main..feature, v1.0.0...v2.0.0, HEAD~3..HEAD)
  if (scope.includes('..')) {
    const cleanRange = scope.replace(/^(range|compare):/i, '').trim();
    if (cleanRange.startsWith('-')) {
      throw new Error(`Validation Error: range cannot start with a dash ('${scope}').`);
    }
    const parts = cleanRange.split('..').filter(Boolean);
    if (parts.length === 0 || parts.length > 2) {
      throw new Error(`Validation Error: invalid revision range '${scope}'.`);
    }
    for (const p of parts) {
      sanitizeGitRef(p);
    }
    // Resolved once: the call reviews these commits even if a branch name moves meanwhile.
    const [, from = '', dots, to = ''] = /^(.*?)(\.{2,3})(.*)$/.exec(cleanRange) ?? [];
    const [head, start] = await settleReads([resolveCommit(to || 'HEAD'), resolveCommit(from || 'HEAD')] as const);
    return describe({
      type: 'range',
      label: `Revision range (${cleanRange})`,
      diff: '',
      nativeArgs: null,
      revision: cleanRange,
      base: dots === '...' ? await mergeBase(start, head) : start,
      head,
    });
  }

  // 4. Specific commit (SHA hex, commit:prefix, or relative revision)
  const commitMatch = scope.match(/^commit:([0-9a-f]{7,40})$/i) || scope.match(/^([0-9a-f]{7,40})$/i);
  if (commitMatch) {
    const sha = commitMatch[1];
    const head = await resolveCommit(sha);
    const base = await optionalCommit(`${head}^1`);
    return describe({
      type: 'commit',
      label: `Commit ${sha}`,
      diff: '',
      nativeArgs: ['--commit', sha],
      revision: sha,
      ...(base ? { base } : {}),
      head,
    });
  }

  if (scope.startsWith('commit:') || /^HEAD([~^]\d*)*$/i.test(scope)) {
    const rawRev = scope.replace(/^commit:/i, '');
    const rev = sanitizeGitRef(rawRev);
    const head = await resolveCommit(rev);
    const base = await optionalCommit(`${head}^1`);
    return describe({
      type: 'commit',
      label: `Revision ${rev}`,
      diff: '',
      nativeArgs: null,
      revision: rev,
      ...(base ? { base } : {}),
      head,
    });
  }

  // 5. Branch comparison / PR diff against base (e.g. main, origin/main, feature/auth, base:main)
  const rawBranch = scope.replace(/^(base|branch):/i, '');
  const branchName = sanitizeGitRef(rawBranch);
  const [head, compared] = await settleReads([resolveCommit('HEAD'), resolveCommit(branchName)] as const);
  return describe({
    type: 'branch',
    label: `Branch comparison against ${branchName} (${branchName}...HEAD)`,
    diff: '',
    nativeArgs: null,
    revision: branchName,
    base: await mergeBase(compared, head),
    head,
  });
}

/** Longest diff line {@link streamReviewDiff} reads; with a longer one the whole stream fails. */
const MAX_DIFF_LINE_BYTES = 4 * 1024 * 1024;

/** Where {@link streamReviewDiff} sends what it reads. */
export interface ReviewDiffSink {
  /** Every line of Git's diff, however long the diff is. */
  line(line: string): void;
  /** An untracked text file, which Git's diff of a workspace does not show. */
  addedFile(path: string, content: string): void;
}

/**
 * Streams the diff of a review without context lines and with renames detected, for the scan of
 * test edits (#325). Paths are relative to the repository root.
 * @param scope - The collected scope.
 * @param cwd - The review snapshot, where HEAD is the reviewed state, or the workspace.
 * @param inSnapshot - Whether `cwd` is the snapshot.
 * @param abortSignal - Cancellation signal, combined with `context`.
 * @param context - Read context with the call's cancellation and deadline.
 * @param sink - Receives the diff.
 * @throws When Git or the sink fails, or an untracked file of the scope can no longer be read.
 */
export async function streamReviewDiff(
  scope: GitScopeInfo,
  cwd: string,
  inSnapshot: boolean,
  abortSignal: AbortSignal | null | undefined,
  context: BackendReadContext | undefined,
  sink: ReviewDiffSink,
): Promise<void> {
  const comparisons = inSnapshot
    ? [scope.base ? ['diff', scope.base, 'HEAD'] : ['show', '--format=', 'HEAD']]
    : scope.type === 'staged'
      ? [['diff', '--cached']]
      : scope.base
        ? [['diff', scope.base]]
        : // Without a HEAD, unstaged edits of staged files are a second comparison.
          [['diff', '--cached'], ['diff']];
  // No setting of the user changes the form of the output, which a program reads here.
  const options = ['-U0', '-M', '--inter-hunk-context=0', '--no-color', '--no-ext-diff', '--no-textconv', '--submodule=short'];
  const env = inSnapshot ? isolatedCopyGitEnv() : reviewGitEnv();
  const git = (args: string[], onLine?: (line: string) => void) =>
    runGit(args, cwd, abortSignal, reviewGitTimeout(context), undefined, context, env, onLine, MAX_DIFF_LINE_BYTES);
  for (const comparison of comparisons) {
    await git(['-c', 'core.quotePath=true', ...comparison, ...options, '--src-prefix=a/', '--dst-prefix=b/', '--', '.'], line =>
      sink.line(line),
    );
  }
  // The commit of a snapshot holds the untracked files.
  const untracked = inSnapshot ? [] : (scope.untracked?.files ?? []);
  if (!untracked.length) return;
  const prefix = (await git(['rev-parse', '--show-prefix'])).trim();
  for (const { path: file } of untracked) {
    assertNotExpired(abortSignal, context, 'Untracked file scan');
    const full = path.resolve(cwd, file);
    // Collection read it as a bounded regular file. A scan without it would look complete, so its loss fails the scan.
    let content: string | undefined;
    try {
      if ((await fs.lstat(full)).isFile()) content = await readBoundedFile(full, 256 * 1024);
    } catch {
      // The system's message would name the file by its absolute path.
    }
    if (content === undefined) throw new Error(`An untracked file can no longer be read: ${JSON.stringify(prefix + file)}`);
    sink.addedFile(prefix + file, content);
  }
}

/**
 * Names the reviewed snapshot for the State Envelope `SNAPSHOT` line, so the reviewer need not look it up.
 * @param scope - The collected scope.
 * @param workspaceCwd - Directory in the work tree.
 * @param abortSignalOrContext - Cancellation signal or read context.
 * @param explicitContext - Read context when the third argument is a signal.
 * @param answers - Git's answers shared with the collection of the scope.
 * @returns The short commit: HEAD with `+uncommitted` or `+staged` for working changes, the
 * reviewed commit, `<range>` for a range, `<base>...<HEAD>` for a branch, or `no-commit`.
 */
export async function snapshotId(
  scope: GitScopeInfo,
  workspaceCwd = process.cwd(),
  abortSignalOrContext?: AbortSignal | null | BackendReadContext,
  explicitContext?: BackendReadContext,
  answers?: GitAnswers,
): Promise<string> {
  const { abortSignal, context } = normalizeSignalAndContext(abortSignalOrContext, explicitContext);
  if (scope.type === 'range') return scope.revision as string;
  const { text } = answers ?? createGitAnswers(workspaceCwd, abortSignal, context);
  const short = async (rev: string) => (await text(['rev-parse', '--short', rev])).output.trim();
  // The commits resolved at collection name it, so a ref that moves since cannot change the name.
  if (scope.type === 'commit') return short(scope.head ?? (scope.revision as string));
  if (scope.type === 'branch' && scope.head) return `${scope.revision}...${await short(scope.head)}`;
  if (scope.base) return `${await short(scope.base)}+${scope.type}`;
  let head: string;
  try {
    head = await short('HEAD');
  } catch (err) {
    if (err instanceof ToolError && (err.code === 'ABORTED' || err.code === 'TIMEOUT')) {
      throw err;
    }
    // A repository without commits has no HEAD; any other failure is real.
    try {
      await text(['rev-parse', '--git-dir']);
      return 'no-commit';
    } catch (gitDirErr) {
      if (gitDirErr instanceof ToolError) throw gitDirErr;
      throw err;
    }
  }
  return scope.type === 'branch' ? `${scope.revision}...${head}` : `${head}+${scope.type}`;
}

/**
 * Added plus removed lines of a scope, binary and generated files not counted, for the user's
 * `review.maxDiffLines` (#282): Git's numstat of the scope's comparison, and for uncommitted
 * changes every line of each untracked text file.
 */
export async function countChangedLines(
  scope: GitScopeInfo,
  cwd: string,
  signalOrContext?: AbortSignal | null | BackendReadContext,
  explicitContext?: BackendReadContext,
): Promise<number> {
  const { abortSignal, context } = normalizeSignalAndContext(signalOrContext, explicitContext);
  // Reading untracked files stops at the call's cancellation and at its execution deadline.
  const stopSignal = combineSignals(combineSignals(abortSignal, context?.abortSignal), context?.budget?.executionSignal);
  // A count cut at the output bound would let a larger change through the user's limit.
  const git = (args: string[]) =>
    runGit(
      args,
      cwd,
      abortSignal,
      reviewGitTimeout(context),
      () => {
        throw new ToolError('INPUT_LIMIT', 'The change is too large to count against review.maxDiffLines. No model turn started.');
      },
      context,
      reviewGitEnv(),
    );
  const comparison =
    scope.type === 'uncommitted'
      ? scope.base
        ? ['diff', 'HEAD']
        : ['diff', '--cached']
      : scope.type === 'staged'
        ? ['diff', '--cached']
        : committedComparison(scope);
  // The comparison the reviewer's command shows: renames detected, generated files included.
  const options = ['--numstat', '-z', '--no-ext-diff', '--no-textconv', '--', '.'];
  const numstats = [await git([...comparison, ...options])];
  // Without a HEAD, unstaged edits of staged files are a second comparison.
  if (scope.type === 'uncommitted' && !scope.base) numstats.push(await git(['diff', ...options]));
  let total = 0;
  for (const entry of numstats.join('\0').split('\0')) {
    const match = /^(\d+)\t(\d+)\t/.exec(entry.replace(/^\n/, ''));
    if (match) total += Number(match[1]) + Number(match[2]);
  }
  if (scope.type !== 'uncommitted') return total;
  const root = await fs.realpath(cwd);
  const untracked = (await git(['ls-files', '-z', '--others', '--exclude-standard', '--', '.'])).split('\0').filter(Boolean);
  const textMode = await attributeTextModes(git, untracked);
  for (const file of untracked) {
    assertNotExpired(stopSignal, context, 'Counting changed lines');
    const full = path.resolve(root, file);
    const stat = await fs.lstat(full).catch(() => undefined);
    if (stat?.isFile() && textMode.get(file) !== 'binary')
      total += await countTextLines(
        full,
        () => assertNotExpired(stopSignal, context, 'Counting changed lines'),
        textMode.get(file) === 'text',
      );
    // Git shows a link as one line, its target.
    else if (stat?.isSymbolicLink()) total += 1;
  }
  return total;
}

/** Git's binary probe on a file's own bytes: a NUL among the first {@link GIT_BINARY_PROBE_BYTES}. */
async function startsBinary(file: string): Promise<boolean> {
  const handle = await fs.open(file, 'r');
  try {
    const probe = Buffer.alloc(GIT_BINARY_PROBE_BYTES);
    const { bytesRead } = await handle.read(probe, 0, probe.length, 0);
    return probe.subarray(0, bytesRead).includes(0);
  } finally {
    await handle.close();
  }
}

/**
 * Text or binary as Git's attributes decide it, for files relative to the directory `git` runs in:
 * \`diff\` makes a file text and \`-diff\` (or \`binary\`) binary; a named diff driver decides by its
 * \`diff.<name>.binary\` setting. A file missing from the map is decided by its content (Git's NUL probe).
 */
async function attributeTextModes(
  git: (args: string[]) => Promise<string>,
  files: readonly string[],
): Promise<Map<string, 'text' | 'binary'>> {
  const modes = new Map<string, 'text' | 'binary'>();
  const drivers = new Map<string, 'text' | 'binary' | undefined>();
  const driverMode = async (name: string) => {
    // Git allows any name but a control character; it is one argument, never a shell word.
    if (/[\0-\x1f\x7f]/.test(name)) return undefined;
    if (!drivers.has(name)) {
      const value = await git(['config', '--type=bool', '--get', `diff.${name}.binary`]).catch((err: unknown) => {
        if (err instanceof ToolError) throw err;
        return '';
      });
      drivers.set(name, value.trim() === 'true' ? 'binary' : value.trim() === 'false' ? 'text' : undefined);
    }
    return drivers.get(name);
  };
  for (let start = 0; start < files.length; start += 100) {
    const fields = (await git(['check-attr', '-z', 'diff', '--', ...files.slice(start, start + 100)])).split('\0');
    for (let i = 0; i + 2 < fields.length; i += 3) {
      const [file, , value] = [fields[i]!, fields[i + 1], fields[i + 2]!];
      const mode = value === 'set' ? 'text' : value === 'unset' ? 'binary' : value === 'unspecified' ? undefined : await driverMode(value);
      if (mode) modes.set(file, mode);
    }
  }
  return modes;
}

/** Lines of a text file, read in chunks; a file Git calls binary counts none, unless its attributes make it text. */
async function countTextLines(file: string, assertLive: () => void, forcedText = false): Promise<number> {
  const handle = await fs.open(file, 'r');
  try {
    const chunk = Buffer.alloc(64 * 1024);
    let lines = 0;
    let last = -1;
    let first = true;
    for (;;) {
      assertLive();
      const { bytesRead } = await handle.read(chunk, 0, chunk.length, null);
      if (bytesRead === 0) break;
      const view = chunk.subarray(0, bytesRead);
      if (first && !forcedText && view.subarray(0, GIT_BINARY_PROBE_BYTES).includes(0)) return 0;
      first = false;
      for (const byte of view) if (byte === 0x0a) lines++;
      last = view[bytesRead - 1]!;
    }
    // A last line without its newline is a line too.
    return last !== -1 && last !== 0x0a ? lines + 1 : lines;
  } finally {
    await handle.close();
  }
}

/**
 * Added plus removed lines of the change in a review snapshot, where HEAD is the reviewed state:
 * Git's numstat of exactly the comparison the reviewer's command shows, with the snapshot's own
 * attributes, renames detected and binary files as Git calls them (#282).
 */
export async function countSnapshotLines(
  base: string | undefined,
  snapshotCwd: string,
  signalOrContext?: AbortSignal | null | BackendReadContext,
  explicitContext?: BackendReadContext,
): Promise<number> {
  const { abortSignal, context } = normalizeSignalAndContext(signalOrContext, explicitContext);
  const comparison = base ? ['diff', base, 'HEAD'] : ['show', '--format=', 'HEAD'];
  const numstat = await runGit(
    [...comparison, '--numstat', '-z', '--no-ext-diff', '--no-textconv', '--', '.'],
    snapshotCwd,
    abortSignal,
    reviewGitTimeout(context),
    () => {
      throw new ToolError('INPUT_LIMIT', 'The change is too large to count against review.maxDiffLines. No model turn started.');
    },
    context,
    isolatedCopyGitEnv(),
  );
  let total = 0;
  for (const entry of numstat.split('\0')) {
    const match = /^(\d+)\t(\d+)\t/.exec(entry.replace(/^\n/, ''));
    if (match) total += Number(match[1]) + Number(match[2]);
  }
  return total;
}

/**
 * Added plus removed lines between the index and the work tree in the files that have staged
 * changes: the staged content a commit would record that the final state does not show, which an
 * uncommitted review also asks the reviewer to read (#282).
 */
export async function countStagedDrift(
  cwd: string,
  signalOrContext?: AbortSignal | null | BackendReadContext,
  explicitContext?: BackendReadContext,
): Promise<number> {
  const { abortSignal, context } = normalizeSignalAndContext(signalOrContext, explicitContext);
  const git = (args: string[]) =>
    runGit(
      args,
      cwd,
      abortSignal,
      reviewGitTimeout(context),
      () => {
        throw new ToolError('INPUT_LIMIT', 'The change is too large to count against review.maxDiffLines. No model turn started.');
      },
      context,
      reviewGitEnv(),
    );
  // The staged files whose final state differs from what is staged: the staged command shows a
  // change the final one does not, and its lines count. A staged deletion whose path is back as an
  // untracked file is one of them, though `git diff` does not compare the two.
  const staged = new Set((await git(['diff', '--cached', '--name-only', '-z', '--', '.'])).split('\0').filter(Boolean));
  const drifted = new Set((await git(['diff', '--name-only', '-z', '--', '.'])).split('\0').filter(file => staged.has(file)));
  const deleted = (await git(['diff', '--cached', '--name-only', '-z', '--diff-filter=D', '--', '.'])).split('\0').filter(Boolean);
  let top = deleted.length ? (await git(['rev-parse', '--show-toplevel'])).trim() : '';
  // Back as a file or a link: either differs from the staged deletion.
  const present = async (file: string) => {
    if (!top) top = (await git(['rev-parse', '--show-toplevel'])).trim();
    const stat = await fs.lstat(path.join(top, file)).catch(() => undefined);
    if (!stat?.isFile() && !stat?.isSymbolicLink()) return false;
    // An ignored file is no part of the reviewed final state, which then shows the deletion itself.
    const ignored = await git(['check-ignore', '-q', '--no-index', '--', path.join(top, file)]).then(
      () => true,
      (err: unknown) => {
        if (err instanceof ToolError) throw err;
        return false;
      },
    );
    return !ignored;
  };
  for (const file of deleted) if (await present(file)) drifted.add(file);
  // The whole staged comparison, as the staged command shows it (renames detected), then only its
  // drifted entries: with `-z`, an entry is `added\tdeleted\tpath`, or `added\tdeleted\t` then the
  // source and destination of a rename.
  const fields = (await git(['diff', '--cached', '--numstat', '-z', '--no-ext-diff', '--no-textconv', '--', '.'])).split('\0');
  let total = 0;
  for (let i = 0; i < fields.length; i++) {
    const match = /^(\d+|-)\t(\d+|-)\t([\s\S]*)$/.exec(fields[i]!.replace(/^\n/, ''));
    if (!match) continue;
    let paths = [match[3]!];
    if (!match[3]) {
      paths = [fields[i + 1] ?? '', fields[i + 2] ?? ''];
      i += 2;
    }
    // A rename whose source is back as an untracked file also differs from the final state.
    const recreatedSource = paths.length === 2 && (await present(paths[0]!));
    if ((recreatedSource || paths.some(file => drifted.has(file))) && match[1] !== '-') total += Number(match[1]) + Number(match[2]);
  }
  return total;
}

/**
 * Refuses a review when index flags hide working-file changes or, outside uncommitted scopes,
 * when direct file reads would see another tree.
 */
export async function assertReviewWorkspace(
  scope: GitScopeInfo,
  cwd: string,
  signalOrContext?: AbortSignal | null | BackendReadContext,
  explicitContext?: BackendReadContext,
): Promise<void> {
  const { abortSignal, context } = normalizeSignalAndContext(signalOrContext, explicitContext);
  if (scope.indexFlags ?? (await hasIndexFlags(cwd, abortSignal, context)))
    throw new ToolError(
      'POLICY_DENIED',
      'Index flags hide working-file changes (assume-unchanged or skip-worktree). Review cannot verify these files. No model turn started.',
    );
  if (scope.type === 'uncommitted') return;
  // The commit resolved when the scope was collected, so a moved branch name cannot change it.
  const target =
    scope.head ??
    (scope.type === 'commit' ? scope.revision! : scope.type === 'range' ? scope.revision!.split(/\.\.\.?/)[1] || 'HEAD' : 'HEAD');
  const args = scope.type === 'staged' ? [] : [sanitizeGitRef(target)];
  const git = (read: string[]) => runGit(read, cwd, abortSignal, reviewGitTimeout(context), undefined, context, reviewGitEnv());
  const [changed, untracked] = await settleReads([
    git(['diff', '--name-only', '--no-ext-diff', '--no-textconv', ...args, '--', '.']),
    git(['ls-files', '-z', '--others', '--exclude-standard', '--', '.']),
  ] as const);
  if (changed.trim() || untracked)
    throw new ToolError(
      'POLICY_DENIED',
      'Review target does not match the files in the current workspace. Review uncommitted changes instead. No model turn started.',
    );
}
