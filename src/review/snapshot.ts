/**
 * The reviewed state as a separate repository copy (#213): a reviewer runs its commands in a
 * lightweight clone of exactly what it reviews, not in the user's work tree.
 *
 * @remarks
 * Uncommitted changes become a commit built from a temporary index (a copy of the user's index
 * plus every untracked, non-ignored file within the review bounds); staged changes become a
 * commit of the index alone; committed scopes use their target revision. Each review allocates a
 * brand-new unique directory (`<key>-<id>`) under the short temporary snapshot root (`c8wt`) via
 * exclusive non-recursive `fs.mkdirSync` (never reused), and writes an owner record
 * (`.coagent8-owner.json` with `pid`, `pidIdentity` when the system tells it, `serverId`,
 * `startedAt`, `workspaceKey`, and pin ref names and expected SHAs) inside that freshly created
 * directory (#287, #290). Empty Git template, hooks, and `core.attributesFile` paths are created
 * inside the allocation directory (copying the
 * source's effective `GIT_ATTR_GLOBAL` / `core.attributesFile` content into the snapshot-owned
 * file), and the copy is initialized into `<allocation>/repo` with
 * `git init --object-format=<fmt> --template=<tpl>` (stripping repository-local Git routing
 * environment variables such as `GIT_DIR` and `GIT_INDEX_FILE`), verified with
 * `git rev-parse --absolute-git-dir --show-toplevel` to resolve inside the allocation, linked to
 * the source repository's object store (and any source alternates) via `objects/info/alternates`
 * plus a copy of `shallow` when present so shallow repositories work, configured with the
 * workspace's checkout settings and snapshot-owned `core.attributesFile`, given a copy of the
 * source's `info/attributes`, checked for checkout filters, and checked out detached with
 * `git -c core.hooksPath=<hooks> checkout --detach <commit>`.
 * replace objects are disabled across collection, materialization, verification, and reviewer
 * commands so source and copy always see identical commits and patches. Short-lived pin refs in
 * the user's repository (`refs/coagent8/review/<rootHash8>/<name>/head` and, when a base exists,
 * `refs/coagent8/review/<rootHash8>/<name>/base`) are created create-only
 * in one transaction (`update-ref --no-deref --stdin`) and deleted with their expected SHA
 * (`update-ref --no-deref -d <ref> <sha>`). Cleanup deletes pin refs then the allocation directory
 * within one monotonic teardown deadline (continuing slow removals in the background); failures are
 * logged, not thrown. Best-effort stale cleanup starts in the background at the start of a review
 * (without blocking materialization) and removes allocations of dead owners (or empty unowned
 * directories older than 24 h) and sweeps orphaned `refs/coagent8/review/<rootHash8>/` pin refs
 * belonging to this snapshot root. Registered worktrees from older versions are never touched.
 *
 * @packageDocumentation
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  assertNotExpired,
  combineSignals,
  hasIndexFlags,
  isolatedCopyGitEnv,
  reviewGitEnv,
  reviewGitTimeout,
  runGit,
  settleReads,
  type GitScopeInfo,
} from '../workspace/git.js';
import { canonicalPath } from '../workspace/identity.js';
import { unquotedPathBytes } from '../workspace/quoted-path.js';
import type { BackendReadContext } from '../contracts/execution.js';
import { ToolError } from '../contracts/error.js';
import { redactDiagnostic } from '../security/redaction.js';

/** Untracked bytes a snapshot hashes at most, per file and in total, as the review input does. */
export const SNAPSHOT_MAX_UNTRACKED_FILE_BYTES = 256 * 1024;
export const SNAPSHOT_MAX_UNTRACKED_TOTAL_BYTES = 3 * 1024 * 1024;

/** Name of the owner record JSON file written inside each snapshot allocation directory. */
export const SNAPSHOT_OWNER_FILE = '.coagent8-owner.json';

const SNAPSHOT_REF_PREFIX = 'refs/coagent8/review/';
/** The settings a copy keeps: how files are checked out, and `diff.<driver>.binary`, never textconv or command. */
const COPIED_CONFIG_PATTERN = '^(core\\.(autocrlf|eol|symlinks|ignorecase)|diff\\..*\\.binary)$';
const MAX_WATCHED_FILE_BYTES = 1024 * 1024;
const LSTAT_CONCURRENCY = 64;
const STALE_UNOWNED_MAX_AGE_MS = 24 * 60 * 60 * 1000;

/** Unique identity of this server process instance, recorded in each owner record. */
const SERVER_ID = crypto.randomUUID();

/** Allocation directory names currently active (or being removed in background) in this process. */
const liveAllocations = new Set<string>();

/** In-flight background stale cleanups keyed by `<rootKey>:<workspaceKey>`. */
const activeStaleCleanups = new Map<string, Promise<void>>();

/**
 * Waits for any in-flight background stale cleanups to settle (used by tests that assert
 * stale pins or directories were swept).
 */
export async function whenStaleCleanupIdle(): Promise<void> {
  while (activeStaleCleanups.size > 0) {
    await Promise.allSettled([...activeStaleCleanups.values()]);
  }
}

/** A materialized review state. */
export interface ReviewSnapshot {
  /** Unique allocation directory name (`<key>-<id>`) under {@link snapshotRoot}. */
  name: string;
  /** The separate repository copy root (`<allocation>/repo`). */
  path: string;
  /** Where the reviewer runs: the workspace's place inside the snapshot copy. */
  cwd: string;
  /** Top-level directory of the source repository whose copy {@link path} holds. */
  sourceRoot?: string;
  /** The commit it shows. */
  commit: string;
  /**
   * Directories of the reviewed patch, relative to {@link path} and as Git prints them, that held no `.gitattributes` when
   * the snapshot was made; one that appears there later changes how Git shows the patch (#306).
   */
  attributeFreeDirs: readonly string[];
  /** SHA-256 of `<copy>/.git/info/attributes` at materialization, or `null` when absent. */
  infoAttributesDigest?: string | null;
  /** Snapshot-owned `core.attributesFile` inside the allocation directory. */
  attributesFilePath?: string;
  /** SHA-256 of {@link attributesFilePath} at materialization, or `null` when absent. */
  attributesFileDigest?: string | null;
  /** SHA-256 of `<copy>/.git/config` at materialization. */
  gitConfigDigest?: string;
}

type FileDigestResult = { ok: true; digest: string | null } | { ok: false };

/**
 * Hashes a regular file with a 1 MiB cap, failing closed on symlinks, directories, oversized
 * files, or any error other than `ENOENT`.
 */
function readFileDigest(file: string): FileDigestResult {
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(file);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { ok: true, digest: null };
    return { ok: false };
  }
  if (!stat.isFile() || stat.size > MAX_WATCHED_FILE_BYTES) return { ok: false };
  try {
    const content = fs.readFileSync(file);
    if (content.byteLength > MAX_WATCHED_FILE_BYTES) return { ok: false };
    return { ok: true, digest: crypto.createHash('sha256').update(content).digest('hex') };
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { ok: true, digest: null };
    return { ok: false };
  }
}

/**
 * Splits `dirs` by whether they hold a `.gitattributes`, asking the file system itself: ignore
 * rules, letter case, Unicode forms and nested repositories cannot hide one.
 * @returns The directories without one, with one, and those that could not be read.
 */
async function partitionAttributeDirs(
  repoPath: string,
  dirs: readonly string[],
  context: BackendReadContext | undefined,
): Promise<{ free: string[]; holding: string[]; unreadable: string[] }> {
  const free: string[] = [];
  const holding: string[] = [];
  const unreadable: string[] = [];
  for (let i = 0; i < dirs.length; i += LSTAT_CONCURRENCY) {
    assertNotExpired(context?.abortSignal, context, 'Snapshot check');
    await Promise.all(
      dirs.slice(i, i + LSTAT_CONCURRENCY).map(async dir => {
        const bytes = unquotedPathBytes(dir);
        // Node lengthens long Windows paths only when they are strings; a name there is always Unicode.
        const file =
          process.platform === 'win32'
            ? path.join(repoPath, bytes.toString(), '.gitattributes')
            : Buffer.concat([Buffer.from(`${repoPath}/`), bytes, Buffer.from('/.gitattributes')]);
        const found = await fs.promises.lstat(file).then(
          () => holding,
          (err: NodeJS.ErrnoException) => (err.code === 'ENOENT' || err.code === 'ENOTDIR' ? free : unreadable),
        );
        found.push(dir);
      }),
    );
  }
  return { free, holding, unreadable };
}

/**
 * The directories whose `.gitattributes` Git applies to the reviewed patch: the root and every
 * directory of the reviewed commit and of its base, which holds the deleted and renamed-away ones.
 * @returns Paths as Git prints them with `core.quotePath`, so a name that is no valid UTF-8 keeps its bytes.
 */
async function patchDirectories(
  eachLine: (args: string[], onLine: (line: string) => void) => Promise<unknown>,
  commits: readonly string[],
): Promise<string[]> {
  const dirs = new Set<string>(['']);
  await settleReads(
    commits.map(commit =>
      eachLine(['-c', 'core.quotePath=true', 'ls-tree', '-r', '-d', '--full-tree', commit], line => {
        // `<mode> <type> <object>\t<path>`; a submodule (type `commit`) has attributes of its own.
        if (line.startsWith('040000 ')) dirs.add(line.slice(line.indexOf('\t') + 1));
      }),
    ),
  );
  return [...dirs];
}

/**
 * Why a snapshot no longer shows the reviewed state after a turn, if it does not: its HEAD moved
 * off the reviewed commit, its local Git configuration changed, index flags were set, a tracked
 * file changed, or `.gitattributes` / `info/attributes` / the snapshot's `core.attributesFile` was
 * added or modified. An ignored `.gitattributes` counts when it appears in a directory of the
 * reviewed patch ({@link ReviewSnapshot.attributeFreeDirs}, #306); elsewhere (such as installed
 * packages in `node_modules`) it cannot affect the patch and does not count, like ordinary new
 * untracked files (such as test or build outputs).
 * @param snapshot - The snapshot the reviewer ran in.
 * @param context - The call's read context.
 * @returns The reason, or undefined when the snapshot is as it was made.
 */
export async function snapshotChanged(snapshot: ReviewSnapshot, context?: BackendReadContext): Promise<string | undefined> {
  if (snapshot.gitConfigDigest !== undefined) {
    const currentConfig = readFileDigest(path.join(snapshot.path, '.git', 'config'));
    if (!currentConfig.ok || currentConfig.digest !== snapshot.gitConfigDigest) {
      return 'The reviewer changed Git configuration in the snapshot of the reviewed state';
    }
  }
  const copyEnv = isolatedCopyGitEnv();
  const git = (args: string[]) => runGit(args, snapshot.path, context, reviewGitTimeout(context), undefined, undefined, copyEnv);
  // A new `.gitattributes`, or a modified `info/attributes` or `core.attributesFile`, alters how Git
  // reads the patch: any one that Git does not ignore, and an ignored one that applies to the patch.
  const attrPathspec =
    process.platform === 'win32' || process.platform === 'darwin' ? ':(top,glob,icase)**/.gitattributes' : ':(top,glob)**/.gitattributes';
  const [where, flagged, status, untrackedAttrs] = await settleReads([
    git(['rev-parse', '--git-dir', '--verify', 'HEAD^{commit}']),
    hasIndexFlags(snapshot.path, undefined, context, copyEnv),
    git(['status', '--porcelain=v1', '-z', '--untracked-files=no', '--ignore-submodules=none']),
    git(['ls-files', '--others', '--exclude-standard', '-z', '--', attrPathspec]),
  ] as const);
  const [gitDir = '', head = ''] = where.split(/\r?\n/).map(line => line.trim());
  if (head !== snapshot.commit) return 'The reviewer moved the snapshot off the reviewed commit';
  // Index flags would hide an edit from status: a snapshot is made without any, so one is a change.
  if (flagged) {
    return 'The reviewer set index flags in the snapshot of the reviewed state';
  }
  if (status.length > 0) return 'The reviewer changed files in the snapshot of the reviewed state';
  const attributes = await partitionAttributeDirs(snapshot.path, snapshot.attributeFreeDirs, context);
  if (untrackedAttrs.length > 0 || attributes.holding.length > 0 || attributes.unreadable.length > 0) {
    return 'The reviewer changed attributes in the snapshot of the reviewed state';
  }
  const currentInfo = readFileDigest(path.resolve(snapshot.path, gitDir, 'info', 'attributes'));
  const expectedInfoDigest = snapshot.infoAttributesDigest === undefined ? null : snapshot.infoAttributesDigest;
  if (!currentInfo.ok || currentInfo.digest !== expectedInfoDigest) {
    return 'The reviewer changed attributes in the snapshot of the reviewed state';
  }
  if (snapshot.attributesFilePath) {
    const currentAttrs = readFileDigest(snapshot.attributesFilePath);
    const expectedAttrsDigest = snapshot.attributesFileDigest === undefined ? null : snapshot.attributesFileDigest;
    if (!currentAttrs.ok || currentAttrs.digest !== expectedAttrsDigest) {
      return 'The reviewer changed attributes in the snapshot of the reviewed state';
    }
  }
  return undefined;
}

/** A fixed identity for the snapshot commit, which no one but the review sees. */
const COMMIT_ENV = {
  GIT_AUTHOR_NAME: 'CoAgent8',
  GIT_AUTHOR_EMAIL: 'coagent8@localhost',
  GIT_AUTHOR_DATE: '2000-01-01T00:00:00Z',
  GIT_COMMITTER_NAME: 'CoAgent8',
  GIT_COMMITTER_EMAIL: 'coagent8@localhost',
  GIT_COMMITTER_DATE: '2000-01-01T00:00:00Z',
};

/** The short root of every snapshot copy; short, because Windows paths have a limit. */
export function snapshotRoot(): string {
  return path.join(os.tmpdir(), 'c8wt');
}

/** Whether `dir` is `parent` or strictly inside it, by their real paths; a missing one is outside. */
function insideDirectory(dir: string, parent: string): boolean {
  const realParent = canonicalPath(parent);
  // The directory may not exist yet: its nearest existing parent decides.
  let probe = path.resolve(dir);
  while (!fs.existsSync(probe) && path.dirname(probe) !== probe) probe = path.dirname(probe);
  const realDir = canonicalPath(probe);
  if (!realDir || !realParent) return false;
  const relative = path.relative(realParent, realDir);
  return relative === '' || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

/** Short 12-hex identifier for a canonical workspace path. */
function workspaceKey(workspace: string): string {
  return crypto.createHash('sha256').update(canonicalPath(workspace)).digest('hex').slice(0, 12);
}

/** Short 8-hex identifier for a canonical snapshot root path. */
export function snapshotRootKey(root = snapshotRoot()): string {
  return crypto.createHash('sha256').update(canonicalPath(root)).digest('hex').slice(0, 8);
}

/**
 * Allocates a unique allocation directory path under {@link snapshotRoot} for one review's snapshot.
 * @param workspace - The reviewed workspace path.
 * @param id - Optional suffix distinguishing concurrent reviews of the same workspace.
 * @returns The snapshot allocation directory path.
 */
export function snapshotPath(workspace: string, id = crypto.randomBytes(6).toString('hex')): string {
  return path.join(snapshotRoot(), `${workspaceKey(workspace)}-${id}`);
}

function snapshotHeadRef(name: string, rootKey = snapshotRootKey()): string {
  return `${SNAPSHOT_REF_PREFIX}${rootKey}/${name}/head`;
}

function snapshotBaseRef(name: string, rootKey = snapshotRootKey()): string {
  return `${SNAPSHOT_REF_PREFIX}${rootKey}/${name}/base`;
}

/** Process liveness, supplied by the caller: review/ does not import sessions/. */
export interface ProcessLiveness {
  /** May block for seconds on its first call (#417). */
  ownProcessIdentity(): string | undefined;
  /** A record without an identity is judged by its PID. */
  isRecordedProcessAlive(pid: number, identity: string | undefined): boolean;
}

interface OwnerRecord {
  pid: number;
  pidIdentity?: string;
  serverId: string;
  startedAt: string;
  workspaceKey: string;
  headRef?: string;
  baseRef?: string;
  headSha?: string;
  baseSha?: string;
}

function ownerRecordPath(allocDir: string): string {
  return path.join(allocDir, SNAPSHOT_OWNER_FILE);
}

function readOwnerRecord(allocDir: string): OwnerRecord | null {
  let raw: string;
  try {
    raw = fs.readFileSync(ownerRecordPath(allocDir), 'utf8');
  } catch {
    return null;
  }
  try {
    const parsed = JSON.parse(raw) as Partial<OwnerRecord>;
    if (
      typeof parsed.pid === 'number' &&
      Number.isSafeInteger(parsed.pid) &&
      parsed.pid > 0 &&
      typeof parsed.serverId === 'string' &&
      parsed.serverId.length > 0 &&
      typeof parsed.startedAt === 'string' &&
      parsed.startedAt.length > 0 &&
      typeof parsed.workspaceKey === 'string' &&
      parsed.workspaceKey.length > 0
    ) {
      return {
        pid: parsed.pid,
        ...(typeof parsed.pidIdentity === 'string' && parsed.pidIdentity ? { pidIdentity: parsed.pidIdentity } : {}),
        serverId: parsed.serverId,
        startedAt: parsed.startedAt,
        workspaceKey: parsed.workspaceKey,
        ...(typeof parsed.headRef === 'string' && parsed.headRef.startsWith(SNAPSHOT_REF_PREFIX) ? { headRef: parsed.headRef } : {}),
        ...(typeof parsed.baseRef === 'string' && parsed.baseRef.startsWith(SNAPSHOT_REF_PREFIX) ? { baseRef: parsed.baseRef } : {}),
        ...(typeof parsed.headSha === 'string' && /^[0-9a-f]{40,64}$/i.test(parsed.headSha) ? { headSha: parsed.headSha } : {}),
        ...(typeof parsed.baseSha === 'string' && /^[0-9a-f]{40,64}$/i.test(parsed.baseSha) ? { baseSha: parsed.baseSha } : {}),
      };
    }
  } catch {
    /* Corrupt or half-written owner record: do not claim ownership. */
  }
  return null;
}

function isOwnerDead(name: string, owner: OwnerRecord, processes: ProcessLiveness): boolean {
  if (owner.pid === process.pid && owner.serverId === SERVER_ID) {
    return !liveAllocations.has(name);
  }
  // Also for this PID under another server id: the identity tells a dead server's record.
  return !processes.isRecordedProcessAlive(owner.pid, owner.pidIdentity);
}

function logCleanupFailure(detail: string, err?: unknown): void {
  const suffix = err ? `: ${redactDiagnostic(err instanceof Error ? err.message : String(err), 256)}` : '';
  process.stderr.write(`Warning: snapshot cleanup ${detail}${suffix}\n`);
}

/**
 * The revision a committed scope reviews.
 * @returns The target revision, or null for the uncommitted and staged scopes.
 */
export function targetRevision(info: Pick<GitScopeInfo, 'type' | 'revision' | 'head'>): string | null {
  if (info.type === 'uncommitted' || info.type === 'staged') return null;
  // The commit resolved at collection: a branch name that moved since must not change the snapshot.
  if (info.head) return info.head;
  if (info.type === 'commit') return info.revision ?? null;
  if (info.type === 'branch') return 'HEAD';
  if (info.type === 'range') {
    const parts = (info.revision ?? '').split(/\.{2,3}/);
    return parts[1] || 'HEAD';
  }
  return null;
}

/**
 * Whether a scope targets the current workspace and may fall back to it without a snapshot.
 * Checked from the scope type alone so no Git working-tree comparison can trigger a clean filter.
 */
function canFallbackToWorkspace(info: Pick<GitScopeInfo, 'type'>): boolean {
  return info.type === 'uncommitted' || info.type === 'staged';
}

/**
 * Runs `fn` with the reviewed state materialized, or in the workspace for uncommitted and staged
 * scopes when a snapshot cannot be materialized. Refuses commit, branch and range scopes when a
 * snapshot cannot be materialized.
 * @param info - The collected review scope.
 * @param workspace - The user's work tree.
 * @param context - The call's read context; its budget bounds the Git commands that build the snapshot.
 * @param processes - Identifies this process in the owner record and judges other records' owners.
 * @param fn - Gets the snapshot, or undefined and why there is none.
 * @returns What `fn` returns.
 */
export async function withReviewSnapshot<T>(
  info: GitScopeInfo,
  workspace: string,
  context: BackendReadContext | undefined,
  processes: ProcessLiveness,
  fn: (snapshot: ReviewSnapshot | undefined, skipped?: string) => Promise<T>,
): Promise<T> {
  // A snapshot inside the reviewed work tree would add itself to the change it copies.
  if (insideDirectory(snapshotRoot(), workspace)) {
    const reason = 'the temporary directory for snapshots lies inside the workspace';
    if (!canFallbackToWorkspace(info)) {
      throw new ToolError('POLICY_DENIED', `Cannot review ${info.label} without a snapshot work tree: ${reason}. No model turn started.`);
    }
    return fn(undefined, reason);
  }
  try {
    fs.mkdirSync(snapshotRoot(), { recursive: true });
  } catch (err) {
    const reason = `the snapshot directory could not be created: ${(err as Error).message.slice(0, 200)}`;
    if (!canFallbackToWorkspace(info)) {
      throw new ToolError('POLICY_DENIED', `Cannot review ${info.label} without a snapshot work tree: ${reason}. No model turn started.`);
    }
    return fn(undefined, reason);
  }
  return runInSnapshot(info, workspace, context, processes, fn);
}

interface SnapshotState {
  name: string;
  allocDir: string;
  headRef: string;
  baseRef?: string;
  headSha?: string;
  baseSha?: string;
  allocated: boolean;
}

async function releaseAllocated(workspace: string, state: SnapshotState, context: BackendReadContext | undefined): Promise<void> {
  let handedOffToBackground = false;
  const allocatedName = state.name;
  try {
    if (state.allocated) {
      handedOffToBackground = await cleanUp(workspace, state, context);
    }
  } finally {
    state.allocated = false;
    if (!handedOffToBackground && allocatedName) {
      liveAllocations.delete(allocatedName);
    }
  }
}

async function runInSnapshot<T>(
  info: GitScopeInfo,
  workspace: string,
  context: BackendReadContext | undefined,
  processes: ProcessLiveness,
  fn: (snapshot: ReviewSnapshot | undefined, skipped?: string) => Promise<T>,
): Promise<T> {
  const git = (args: string[], env?: NodeJS.ProcessEnv, input?: string) =>
    runGit(args, workspace, context, reviewGitTimeout(context), undefined, undefined, reviewGitEnv(env), undefined, undefined, input);
  const copyGit = (args: string[], cwd: string) =>
    runGit(args, cwd, context, reviewGitTimeout(context), undefined, undefined, isolatedCopyGitEnv());
  // A listing cut at the output bound is no inventory: whatever it would miss could not be checked.
  const list = (args: string[]) =>
    new Promise<string>((resolve, reject) => {
      let cut = false;
      runGit(
        args,
        workspace,
        context,
        reviewGitTimeout(context),
        () => {
          cut = true;
        },
        undefined,
        reviewGitEnv(),
      ).then(out => (cut ? reject(new Error('a Git listing exceeded its output bound')) : resolve(out)), reject);
    });
  const eachLine = (args: string[], onLine: (line: string) => void) =>
    runGit(args, workspace, context, reviewGitTimeout(context), undefined, undefined, reviewGitEnv(), onLine);
  const key = workspaceKey(workspace);
  const state: SnapshotState = {
    name: '',
    allocDir: '',
    headRef: '',
    allocated: false,
  };
  let snapshot: ReviewSnapshot | undefined;
  let skipped: string | undefined;
  try {
    const made = await materialize(info, workspace, git, copyGit, list, eachLine, key, context, processes, state);
    if (typeof made === 'string') {
      skipped = made;
      if (state.allocated) await releaseAllocated(workspace, state, context);
    } else {
      snapshot = made;
    }
  } catch (err) {
    await releaseAllocated(workspace, state, context);
    if (err instanceof ToolError && (err.code === 'TIMEOUT' || err.code === 'ABORTED')) throw err;
    skipped = `the snapshot could not be prepared: ${(err as Error).message.slice(0, 200)}`;
  }
  if (!snapshot && !canFallbackToWorkspace(info)) {
    throw new ToolError(
      'POLICY_DENIED',
      `Cannot review ${info.label} without a snapshot work tree: ${skipped ?? 'the snapshot could not be prepared'}. No model turn started.`,
    );
  }
  try {
    return await fn(snapshot, skipped);
  } finally {
    if (snapshot) {
      await releaseAllocated(workspace, state, context);
    }
  }
}

/**
 * Parses `git config --get-regexp -z` into effective `key -> value` entries (last wins). Git
 * prints a key in lower case except its subsection, which is case-sensitive.
 */
function parseConfigEntries(raw: string): Map<string, string> {
  const settings = new Map<string, string>();
  for (const entry of raw.split('\0')) {
    if (!entry) continue;
    const nl = entry.indexOf('\n');
    settings.set(nl === -1 ? entry : entry.slice(0, nl), nl === -1 ? 'true' : entry.slice(nl + 1));
  }
  return settings;
}

/**
 * Settings as text of a Git configuration file, so that one write replaces one `git config` per
 * setting (#492). Quoting follows git-config(1), "Syntax".
 * @param settings - Values by key, `<section>.<name>` or `<section>.<subsection>.<name>`.
 */
function formatConfig(settings: ReadonlyMap<string, string>): string {
  const escape = (text: string) => text.replace(/[\\"]/g, '\\$&');
  let text = '';
  for (const [key, value] of settings) {
    const first = key.indexOf('.');
    const last = key.lastIndexOf('.');
    const subsection = last > first ? ` "${escape(key.slice(first + 1, last))}"` : '';
    const quoted = escape(value).replace(/\n/g, '\\n').replace(/\t/g, '\\t');
    text += `[${key.slice(0, first)}${subsection}]\n\t${key.slice(last + 1)} = "${quoted}"\n`;
  }
  return text;
}

/** Builds the snapshot, or says why it cannot be built; throws on a Git failure. */
async function materialize(
  info: GitScopeInfo,
  workspace: string,
  git: (args: string[], env?: NodeJS.ProcessEnv, input?: string) => Promise<string>,
  copyGit: (args: string[], cwd: string) => Promise<string>,
  list: (args: string[]) => Promise<string>,
  eachLine: (args: string[], onLine: (line: string) => void) => Promise<unknown>,
  key: string,
  context: BackendReadContext | undefined,
  processes: ProcessLiveness,
  state: SnapshotState,
): Promise<ReviewSnapshot | string> {
  const revision = targetRevision(info);
  const none = Promise.resolve('');
  const ignoreMissing = (err: unknown) => {
    if (err instanceof ToolError) throw err;
    return '';
  };
  // Independent reads at once: each Git start costs time, on Windows most of all.
  const [where, topLevelRaw, untracked, targetCommit, systemAttributes, globalAttributes, copiedConfigRaw] = await settleReads([
    git([
      'rev-parse',
      '--git-dir',
      '--show-prefix',
      '--git-path',
      'info/attributes',
      '--git-path',
      'objects',
      '--git-path',
      'shallow',
      '--show-object-format',
    ]),
    // Alone, because it fails in a repository without a work tree.
    git(['rev-parse', '--show-toplevel']).catch(ignoreMissing),
    info.type === 'uncommitted' ? list(['ls-files', '--others', '--exclude-standard', '-z', '--', ':(top)']) : none,
    // The collection resolved the reviewed commit to its full id.
    revision && revision !== info.head ? git(['rev-parse', '--verify', `${revision}^{commit}`]) : (info.head ?? ''),
    // Where Git itself reads system and global attributes, whatever this installation configured.
    git(['var', 'GIT_ATTR_SYSTEM']),
    git(['var', 'GIT_ATTR_GLOBAL']),
    git(['config', '--get-regexp', '-z', COPIED_CONFIG_PATTERN]).catch(ignoreMissing),
  ] as const);
  const [gitDirLine = '', prefixLine = '', infoAttributesLine = '', objectsDirLine = '', shallowFileLine = '', objectFormatLine = ''] =
    where.split(/\r?\n/);
  const gitDir = path.resolve(workspace, gitDirLine.trim());
  const topLevelLine = topLevelRaw.replace(/\r?\n$/, '');
  const sourceRoot = topLevelLine ? path.resolve(workspace, topLevelLine) : undefined;
  const sourceObjectsDir = path.resolve(workspace, objectsDirLine.trim());
  const sourceShallowFile = shallowFileLine.trim() ? path.resolve(workspace, shallowFileLine.trim()) : '';
  // Not awaited, so materialization does not wait for the removals; never fails the review.
  startBackgroundStaleCleanup(git, key, context, processes);
  // Exactly as Git prints it, without its trailing slash: a directory name may start with a space.
  const prefix = prefixLine.replace(/\/+$/, '');
  // Any filter in any attribute source keeps the review in the workspace, before a filter could run.
  if (await namesFilter(git, info.type, revision, workspace, [infoAttributesLine, systemAttributes, globalAttributes])) {
    return 'the repository names a checkout filter (such as Git LFS) in its attributes';
  }
  let commit = targetCommit.trim();
  if (!revision) {
    const overBounds = untrackedOverBounds(untracked, workspace);
    if (overBounds) return overBounds;
    const index = path.join(gitDir, 'index');
    const temporary = path.join(gitDir, `coagent8-index-${crypto.randomBytes(6).toString('hex')}`);
    try {
      // A copy of the user's index: its staged entries and flags stay, and the user's index is never written.
      if (fs.existsSync(index)) {
        fs.copyFileSync(index, temporary);
        // The copy keeps the index's time: Git compares an entry's time with it to tell a file changed
        // in the same second as it was staged ("racily clean"), and a newer copy would hide that change.
        const { atime, mtime } = fs.statSync(index);
        fs.utimesSync(temporary, atime, mtime);
      }
      const env = { GIT_INDEX_FILE: temporary };
      if (info.type === 'uncommitted') await git(['-c', 'core.autocrlf=false', 'add', '-A', '--', ':(top)'], env);
      const tree = (await git(['write-tree'], env)).trim();
      // The base the reviewer compares with, also when HEAD moved since the collection.
      commit = (
        await git(['commit-tree', tree, ...(info.base ? ['-p', info.base] : []), '-m', 'CoAgent8 review snapshot'], COMMIT_ENV)
      ).trim();
    } finally {
      fs.rmSync(temporary, { force: true });
    }
  }
  // A gitlink (a submodule, or a nested repository added without one) would be an empty directory
  // in the snapshot, not the reviewed content. One word per entry keeps the listing small.
  const types = await list(['ls-tree', '-r', '--full-tree', '--format=%(objecttype)', commit]);
  if (/^commit$/m.test(types)) return 'the repository has submodules or nested repositories, which a snapshot would leave empty';

  // Exclusive allocation: every review gets a new unique name, never reused.
  for (let attempt = 0; !state.allocated && attempt < 8; attempt++) {
    const candidateName = `${key}-${crypto.randomBytes(6).toString('hex')}`;
    const allocDir = path.join(snapshotRoot(), candidateName);
    liveAllocations.add(candidateName);
    try {
      fs.mkdirSync(allocDir);
    } catch (err) {
      liveAllocations.delete(candidateName);
      if ((err as NodeJS.ErrnoException).code === 'EEXIST') continue;
      throw err;
    }
    const rootKey = snapshotRootKey();
    const headRef = snapshotHeadRef(candidateName, rootKey);
    const baseRef = info.base ? snapshotBaseRef(candidateName, rootKey) : undefined;
    state.name = candidateName;
    state.allocDir = allocDir;
    state.headRef = headRef;
    state.baseRef = baseRef;
    state.allocated = true;
    const ownerRecord: OwnerRecord = {
      pid: process.pid,
      pidIdentity: processes.ownProcessIdentity(),
      serverId: SERVER_ID,
      startedAt: new Date().toISOString(),
      workspaceKey: key,
      headRef,
      headSha: commit,
      ...(baseRef && info.base ? { baseRef, baseSha: info.base } : {}),
    };
    fs.writeFileSync(ownerRecordPath(allocDir), JSON.stringify(ownerRecord), { flag: 'wx' });
  }
  if (!state.allocated) {
    throw new Error('could not allocate a fresh snapshot directory');
  }

  // Pin reviewed commits create-only in the user's repository so GC cannot prune borrowed objects:
  // one transaction creates both pins or none.
  const pins = [`create ${state.headRef} ${commit}\n`];
  if (state.baseRef && info.base) pins.push(`create ${state.baseRef} ${info.base}\n`);
  await git(['update-ref', '--no-deref', '--stdin'], undefined, pins.join(''));
  state.headSha = commit;
  if (state.baseRef && info.base) state.baseSha = info.base;

  // Empty template, hooks, and snapshot-owned attributes file created exclusively inside the allocation directory.
  const templateDir = path.join(state.allocDir, 'tpl');
  const hooksDir = path.join(state.allocDir, 'hooks');
  const attrsFile = path.join(state.allocDir, 'attrs');
  const repoDir = path.join(state.allocDir, 'repo');
  fs.mkdirSync(templateDir);
  fs.mkdirSync(hooksDir);
  const sourceGlobalAttributes = globalAttributes.trim() ? path.resolve(workspace, globalAttributes.trim()) : '';
  if (sourceGlobalAttributes && fs.statSync(sourceGlobalAttributes, { throwIfNoEntry: false })?.isFile()) {
    fs.writeFileSync(attrsFile, fs.readFileSync(sourceGlobalAttributes), { flag: 'wx' });
  } else {
    fs.writeFileSync(attrsFile, '', { flag: 'wx' });
  }
  const attrsDigestResult = readFileDigest(attrsFile);
  if (!attrsDigestResult.ok) {
    throw new Error('snapshot attributes file could not be verified');
  }

  const checkoutSettings = parseConfigEntries(copiedConfigRaw);
  checkoutSettings.set('core.attributesfile', attrsFile);
  checkoutSettings.set('core.longpaths', 'true');
  const objectFormat = objectFormatLine.trim();
  // Initialize directly instead of `git clone --shared`, which falls back to a non-local fetch
  // without alternates in shallow repositories and would miss unreachable snapshot commits.
  await copyGit(
    ['init', '-q', ...(objectFormat ? [`--object-format=${objectFormat}`] : []), `--template=${templateDir}`, repoDir],
    state.allocDir,
  );

  // Verify the copy's git-dir and top-level both resolve inside this allocation before modifying or checking out.
  const clonePathsRaw = await copyGit(['rev-parse', '--absolute-git-dir', '--show-toplevel'], repoDir);
  const [cloneGitDirLine = '', cloneTopLevelLine = ''] = clonePathsRaw.split(/\r?\n/);
  const cloneGitDir = path.resolve(repoDir, cloneGitDirLine.trim());
  const cloneTopLevel = path.resolve(repoDir, cloneTopLevelLine.trim());
  if (
    !insideDirectory(cloneGitDir, state.allocDir) ||
    !insideDirectory(cloneTopLevel, state.allocDir) ||
    canonicalPath(cloneTopLevel) !== canonicalPath(repoDir) ||
    canonicalPath(cloneGitDir) !== canonicalPath(path.join(repoDir, '.git'))
  ) {
    throw new Error('snapshot clone did not resolve inside its allocation directory');
  }

  // Borrow objects from the source repository (and any alternates it uses) and copy shallow boundaries if present.
  const alternateLines = readSourceAlternates(sourceObjectsDir).map(dir => (process.platform === 'win32' ? dir.replace(/\\/g, '/') : dir));
  const cloneAlternatesFile = path.join(cloneGitDir, 'objects', 'info', 'alternates');
  fs.mkdirSync(path.dirname(cloneAlternatesFile), { recursive: true });
  fs.writeFileSync(cloneAlternatesFile, `${alternateLines.join('\n')}\n`);
  if (sourceShallowFile && fs.statSync(sourceShallowFile, { throwIfNoEntry: false })?.isFile()) {
    fs.copyFileSync(sourceShallowFile, path.join(cloneGitDir, 'shallow'));
  }
  // After the settings `git init` wrote: the last value of a setting counts.
  fs.appendFileSync(path.join(cloneGitDir, 'config'), formatConfig(checkoutSettings));

  const sourceInfoAttributes = infoAttributesLine.trim() ? path.resolve(workspace, infoAttributesLine.trim()) : '';
  const cloneInfoAttributes = path.join(cloneGitDir, 'info', 'attributes');
  if (sourceInfoAttributes && fs.statSync(sourceInfoAttributes, { throwIfNoEntry: false })?.isFile()) {
    fs.mkdirSync(path.dirname(cloneInfoAttributes), { recursive: true });
    fs.copyFileSync(sourceInfoAttributes, cloneInfoAttributes);
  }
  const infoDigestResult = readFileDigest(cloneInfoAttributes);
  if (!infoDigestResult.ok) {
    throw new Error('snapshot info/attributes could not be verified');
  }

  // Check filters against the exact attribute sources the clone will use before checkout runs.
  const [cloneSystemAttributes, cloneGlobalAttributes, cloneCommittedFilter] = await settleReads([
    copyGit(['var', 'GIT_ATTR_SYSTEM'], repoDir),
    copyGit(['var', 'GIT_ATTR_GLOBAL'], repoDir),
    copyGit(['grep', '-l', '-I', '-e', 'filter=', commit, '--', ':(top,glob)**/.gitattributes'], repoDir).catch((err: unknown) => {
      if ((err as Error).message === 'Git exited with code 1') return '';
      throw err;
    }),
  ] as const);
  if (
    Boolean(cloneCommittedFilter.trim()) ||
    hasFilterAttribute([cloneInfoAttributes, cloneSystemAttributes, cloneGlobalAttributes], repoDir)
  ) {
    return 'the repository names a checkout filter (such as Git LFS) in its attributes';
  }

  await copyGit(['-c', `core.hooksPath=${hooksDir}`, 'checkout', '--detach', commit], repoDir);

  // A revision without the workspace's subdirectory has no place to run in.
  if (prefix && !fs.statSync(path.join(repoDir, prefix), { throwIfNoEntry: false })?.isDirectory()) {
    throw new Error('the reviewed revision has no such subdirectory');
  }
  const configDigestResult = readFileDigest(path.join(cloneGitDir, 'config'));
  if (!configDigestResult.ok || configDigestResult.digest === null) {
    throw new Error('snapshot Git configuration could not be verified');
  }
  const attributes = await partitionAttributeDirs(
    repoDir,
    await patchDirectories(eachLine, [commit, ...(info.base ? [info.base] : [])]),
    context,
  );
  return {
    name: state.name,
    path: repoDir,
    cwd: prefix ? path.join(repoDir, prefix) : repoDir,
    ...(sourceRoot ? { sourceRoot } : {}),
    commit,
    // One that could not be read stays watched: after the turn it must be readable and free.
    attributeFreeDirs: [...attributes.free, ...attributes.unreadable],
    infoAttributesDigest: infoDigestResult.digest,
    attributesFilePath: attrsFile,
    attributesFileDigest: attrsDigestResult.digest,
    gitConfigDigest: configDigestResult.digest,
  };
}

function hasFilterAttribute(attributeFiles: readonly string[], baseDir: string): boolean {
  for (const file of attributeFiles.map(entry => entry.trim()).filter(Boolean)) {
    if (/(^|\s)filter=/m.test(readText(path.resolve(baseDir, file)))) return true;
  }
  return false;
}

/** Whether any attribute source of the reviewed state names a filter. */
async function namesFilter(
  git: (args: string[]) => Promise<string>,
  type: GitScopeInfo['type'],
  revision: string | null,
  workspace: string,
  attributeFiles: readonly string[],
): Promise<boolean> {
  const pathspec = ['--', ':(top,glob)**/.gitattributes'];
  // The attribute files the snapshot will contain: the working tree's (tracked or not), the index's, or the revision's.
  // `git grep` exits 1 for no match; any other failure leaves an attribute file unread, which ends
  // the snapshot (the caller then runs in the workspace).
  const grep = (args: string[], tree?: string) =>
    git(['grep', ...args, '-l', '-I', '-e', 'filter=', ...(tree ? [tree] : []), ...pathspec]).catch((err: unknown) => {
      if ((err as Error).message === 'Git exited with code 1') return '';
      throw err;
    });
  // The working tree's (tracked or not, ignored too) and the index's: Git falls back to the index
  // for an attribute file missing from the working tree. Staged: the index's. Committed: the revision's.
  const searches =
    type === 'uncommitted'
      ? [grep(['--untracked', '--no-exclude-standard']), grep(['--cached'])]
      : type === 'staged'
        ? [grep(['--cached'])]
        : [grep([], revision ?? 'HEAD')];
  if ((await settleReads(searches)).some(found => found.trim())) return true;
  return hasFilterAttribute(attributeFiles, workspace);
}

function readText(file: string): string {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return '';
  }
}

/**
 * Resolves the source repository's objects directory plus any lines in its own
 * `objects/info/alternates` to absolute paths for the snapshot copy's alternates file.
 */
function readSourceAlternates(sourceObjectsDir: string): string[] {
  const alternates: string[] = [sourceObjectsDir];
  const seen = new Set<string>([canonicalPath(sourceObjectsDir)]);
  let raw: string;
  try {
    raw = fs.readFileSync(path.join(sourceObjectsDir, 'info', 'alternates'), 'utf8');
  } catch {
    return alternates;
  }
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const unquoted = trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2 ? trimmed.slice(1, -1) : trimmed;
    const resolved = path.resolve(sourceObjectsDir, unquoted);
    const canon = canonicalPath(resolved);
    if (!seen.has(canon)) {
      seen.add(canon);
      alternates.push(resolved);
    }
  }
  return alternates;
}

/** The reason to skip a snapshot whose untracked files exceed the review bounds, if any. */
function untrackedOverBounds(listing: string, workspace: string): string | null {
  let total = 0;
  for (const file of listing.split('\0').filter(Boolean)) {
    const size = fs.statSync(path.join(workspace, file), { throwIfNoEntry: false })?.size ?? 0;
    if (size > SNAPSHOT_MAX_UNTRACKED_FILE_BYTES) return `untracked file ${file} is larger than the review bounds`;
    total += size;
    if (total > SNAPSHOT_MAX_UNTRACKED_TOTAL_BYTES) return 'untracked files are larger than the review bounds';
  }
  return null;
}

/** Deletes a pin ref only if its current commit matches `expectedSha`. */
async function deletePinnedRef(git: (args: string[]) => Promise<string>, ref: string, expectedSha?: string): Promise<void> {
  if (!expectedSha) return;
  await git(['update-ref', '--no-deref', '-d', ref, expectedSha]);
}

/**
 * Renames a stale allocation out of the way (when possible) and starts its recursive removal in the
 * background while keeping it tracked in `liveAllocations`; never awaited in the review path.
 */
function startBackgroundRemoval(allocDir: string, name: string): void {
  const removingName = `${name}.removing-${crypto.randomBytes(4).toString('hex')}`;
  const removingDir = path.join(path.dirname(allocDir), removingName);
  let targetDir = allocDir;
  let trackedName = name;
  liveAllocations.add(name);
  liveAllocations.add(removingName);
  try {
    fs.renameSync(allocDir, removingDir);
    targetDir = removingDir;
    trackedName = removingName;
    liveAllocations.delete(name);
  } catch (err) {
    liveAllocations.delete(removingName);
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      liveAllocations.delete(name);
      return;
    }
    // Rename failed (for example, locked on Windows): still remove in background under original name.
  }
  void fs.promises
    .rm(targetDir, { recursive: true, force: true, maxRetries: 3 })
    .catch(err => {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
        logCleanupFailure(`could not remove stale directory ${trackedName}`, err);
      }
    })
    .finally(() => {
      liveAllocations.delete(trackedName);
    });
}

/**
 * Starts best-effort stale cleanup without awaiting it. Reading the identity of another owner's
 * process may block for seconds first (#417). Tracked in {@link activeStaleCleanups}; failures are
 * logged.
 */
function startBackgroundStaleCleanup(
  git: (args: string[]) => Promise<string>,
  key: string,
  context: BackendReadContext | undefined,
  processes: ProcessLiveness,
): void {
  const root = snapshotRoot();
  const rootKey = snapshotRootKey(root);
  const cleanupKey = `${rootKey}:${key}`;
  if (activeStaleCleanups.has(cleanupKey)) return;
  const work = cleanStaleSnapshots(git, key, context, processes, root, rootKey)
    .catch(err => {
      logCleanupFailure('could not complete background stale cleanup', err);
    })
    .finally(() => {
      activeStaleCleanups.delete(cleanupKey);
    });
  activeStaleCleanups.set(cleanupKey, work);
}

/**
 * Best-effort stale cleanup at the start of a review; never fails the review.
 * Deletes pin refs of dead-owner snapshots with expected SHAs, starts background removal of stale
 * directories (dead owners or empty unowned directories older than 24 h) without awaiting them,
 * and sweeps orphaned `refs/coagent8/review/<rootHash8>/<name>/head|base` pins for this snapshot
 * root in the source repository.
 */
async function cleanStaleSnapshots(
  git: (args: string[]) => Promise<string>,
  key: string,
  context: BackendReadContext | undefined,
  processes: ProcessLiveness,
  root: string,
  rootKey: string,
): Promise<void> {
  const budgetSignal = context?.phase === 'teardown' ? context.budget?.teardownSignal : context?.budget?.executionSignal;
  const effectiveSignal = combineSignals(context?.abortSignal, budgetSignal);
  const stopped = () => Boolean(effectiveSignal?.aborted || (context?.budget && reviewGitTimeout(context) <= 0));
  const handledNames = new Set<string>();

  try {
    let items: fs.Dirent[] = [];
    try {
      items = fs.readdirSync(root, { withFileTypes: true });
    } catch {
      items = [];
    }

    const now = Date.now();
    for (const item of items) {
      if (stopped()) return;
      if (!item.isDirectory() || !item.name.startsWith(`${key}-`)) continue;
      if (liveAllocations.has(item.name)) continue;
      const allocDir = path.join(root, item.name);
      const owner = readOwnerRecord(allocDir);
      if (owner) {
        if (owner.workspaceKey !== key) continue;
        if (!isOwnerDead(item.name, owner, processes)) continue;
        handledNames.add(item.name);
        if (owner.headSha) {
          await deletePinnedRef(git, owner.headRef ?? snapshotHeadRef(item.name, rootKey), owner.headSha).catch(() => undefined);
        }
        if (stopped()) return;
        if (owner.baseSha) {
          await deletePinnedRef(git, owner.baseRef ?? snapshotBaseRef(item.name, rootKey), owner.baseSha).catch(() => undefined);
        }
        if (stopped()) return;
        startBackgroundRemoval(allocDir, item.name);
        continue;
      }

      // No valid owner record: only clean if older than 24 h AND empty; a non-empty directory
      // with a missing or invalid owner record is left alone.
      let stat: fs.Stats;
      try {
        stat = fs.lstatSync(allocDir);
      } catch {
        continue;
      }
      if (!stat.isDirectory() || now - stat.mtimeMs < STALE_UNOWNED_MAX_AGE_MS) continue;
      let entries: string[];
      try {
        entries = fs.readdirSync(allocDir);
      } catch {
        continue;
      }
      if (entries.length !== 0) continue;
      startBackgroundRemoval(allocDir, item.name);
    }

    if (stopped()) return;
    // Sweep orphaned pin refs under this snapshot root whose directory is missing or whose owner process is dead.
    const rootRefPrefix = `${SNAPSHOT_REF_PREFIX}${rootKey}/`;
    const refListing = await git(['for-each-ref', '--format=%(refname) %(objectname)', rootRefPrefix]).catch(() => '');
    for (const line of refListing.split(/\r?\n/)) {
      if (stopped()) return;
      if (!line) continue;
      const space = line.indexOf(' ');
      if (space === -1) continue;
      const refName = line.slice(0, space);
      const sha = line.slice(space + 1).trim();
      if (!refName.startsWith(rootRefPrefix)) continue;
      const match = /^([^/]+)\/(head|base)$/.exec(refName.slice(rootRefPrefix.length));
      if (!match || !sha) continue;
      const name = match[1]!;
      const kind = match[2] as 'head' | 'base';
      if (handledNames.has(name) || liveAllocations.has(name)) continue;
      const allocDir = path.join(root, name);
      if (!fs.existsSync(allocDir)) {
        await deletePinnedRef(git, refName, sha).catch(() => undefined);
        continue;
      }
      const owner = readOwnerRecord(allocDir);
      if (owner && isOwnerDead(name, owner, processes)) {
        const expected = kind === 'head' ? (owner.headSha ?? sha) : (owner.baseSha ?? sha);
        await deletePinnedRef(git, refName, expected).catch(() => undefined);
      }
    }
  } catch {
    /* Best-effort stale cleanup never fails the review. */
  }
}

function cleanupAllowanceMs(context: BackendReadContext | undefined, phase: 'execution' | 'teardown' = 'teardown'): number {
  if (context?.budget) {
    return reviewGitTimeout({ budget: context.budget, phase });
  }
  if (context?.timeoutMs !== undefined && Number.isFinite(context.timeoutMs)) {
    return Math.max(0, Math.min(15000, context.timeoutMs));
  }
  return 15000;
}

interface CleanupContext {
  remainingMs(): number;
  git(args: string[]): Promise<string>;
}

/**
 * Tracks one monotonic cleanup deadline from `performance.now()` (also honoring the call
 * budget's monotonic remaining time when available, including teardown after caller abort).
 */
function createCleanupContext(
  workspace: string,
  context: BackendReadContext | undefined,
  phase: 'execution' | 'teardown' = 'teardown',
): CleanupContext {
  const allowanceMs = cleanupAllowanceMs(context, phase);
  const deadlineMs = performance.now() + allowanceMs;
  const remainingMs = (): number => {
    const perfLeft = Math.ceil(Math.max(0, deadlineMs - performance.now()));
    if (context?.budget) {
      return Math.min(perfLeft, Math.max(0, reviewGitTimeout({ budget: context.budget, phase })));
    }
    return perfLeft;
  };
  const git = (args: string[]): Promise<string> => {
    const left = remainingMs();
    if (left <= 0) {
      return Promise.reject(new ToolError('TIMEOUT', 'Teardown deadline expired during snapshot cleanup.'));
    }
    if (context?.budget && !context.budget.isCallerAborted()) {
      const ctx: BackendReadContext = { budget: context.budget, phase, timeoutMs: left };
      return runGit(args, workspace, ctx, left, undefined, undefined, reviewGitEnv());
    }
    return runGit(args, workspace, null, left, undefined, undefined, reviewGitEnv());
  };
  return { remainingMs, git };
}

/**
 * Removes `allocDir`, racing against remaining teardown time; continues slow directory removals
 * in the background while keeping `name` in `liveAllocations` until done. Logs failures, never throws.
 */
async function finishDirectoryRemoval(allocDir: string, name: string, cleanup: CleanupContext): Promise<boolean> {
  if (cleanup.remainingMs() <= 0) {
    return false;
  }
  const rmWork = fs.promises
    .rm(allocDir, { recursive: true, force: true, maxRetries: 3 })
    .catch(err => {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
        logCleanupFailure(`could not remove directory ${name}`, err);
      }
    })
    .finally(() => {
      liveAllocations.delete(name);
    });
  const left = cleanup.remainingMs();
  if (left <= 0) {
    return true;
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([
    rmWork,
    new Promise<void>(resolve => {
      timer = setTimeout(resolve, left);
      timer.unref?.();
    }),
  ]).finally(() => {
    if (timer) clearTimeout(timer);
  });
  return true;
}

/**
 * Removes the snapshot's pin refs then its allocation directory under one monotonic cleanup
 * deadline bounded by the call's remaining teardown allowance; failures are logged, not thrown.
 */
async function cleanUp(workspace: string, state: SnapshotState, context: BackendReadContext | undefined): Promise<boolean> {
  const cleanup = createCleanupContext(workspace, context, 'teardown');
  if (cleanup.remainingMs() <= 0) return false;
  try {
    if (state.headSha) {
      await deletePinnedRef(cleanup.git, state.headRef, state.headSha);
    }
    if (state.baseRef && state.baseSha) {
      await deletePinnedRef(cleanup.git, state.baseRef, state.baseSha);
    }
  } catch (err) {
    // Teardown expired or ref deletion failed; log and leave for a later review's stale cleanup.
    logCleanupFailure(`could not delete pin refs for ${state.name}`, err);
    return false;
  }
  return finishDirectoryRemoval(state.allocDir, state.name, cleanup);
}
