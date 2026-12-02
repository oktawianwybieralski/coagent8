/**
 * The reviewed state as a separate repository copy (#213): a reviewer runs its commands in a
 * lightweight clone of exactly what it reviews, not in the user's work tree.
 *
 * @remarks
 * Uncommitted changes become a commit built from a temporary index (a copy of the user's index
 * plus every untracked, non-ignored file within the review bounds); staged changes become a
 * commit of the index alone; committed scopes use their target revision. Each review allocates its
 * own directory (`<key>-<id>`) under the short temporary snapshot root (`c8wt`), preceded by an
 * ownership marker (`<snapshot root>/<name>.owner` JSON with `pid`, `token`, `workspaceKey`, and
 * `createdAt`, written exclusively first and removed last), and keeps active tokens of this
 * process in memory until cleanup finishes (#287, #290). Materialization clones the user's
 * repository with `git clone --shared --no-checkout --template=<empty>` so objects are borrowed
 * through alternates without copying the object store, applies the workspace's effective
 * checkout settings (`core.autocrlf`, `core.eol`, `core.symlinks`, `core.ignorecase`, and
 * `core.longpaths=true`), and runs `git -c core.hooksPath=<empty> checkout --detach <commit>`.
 * Short-lived pin refs in the user's repository (`refs/coagent8/review/<name>/head` and, when a
 * base exists, `refs/coagent8/review/<name>/base`) protect borrowed objects from garbage
 * collection for the review's duration; nothing is registered in `git worktree list`, and no
 * repository worktree lock or `git worktree prune` is used. After the review (also after
 * cancellation), cleanup deletes the pin refs, then the directory, then the `.owner` marker
 * within one monotonic teardown deadline; slow directory removal continues in the background while
 * keeping the active token and `.owner` marker until finished. At the start of a review, leftover
 * cleanup removes any legacy registered worktree at `<root>/<key>` and its `refs/coagent8/review/<key>`
 * ref once, and walks `<name>.owner` markers of this workspace to reclaim dead-PID or
 * inactive-own-token allocations in the same order (stopping before disk deletion on cancellation
 * or timeout). Unmarked entries and other live allocations are never touched. Any checkout filter
 * (such as Git LFS) in any attribute source, submodules/gitlinks, untracked files above the
 * bounds, or a revision missing the workspace's subdirectory keeps uncommitted/staged reviews in
 * the workspace with a warning and refuses committed scopes.
 *
 * @packageDocumentation
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { assertNotExpired, combineSignals, reviewGitTimeout, runGit, type GitScopeInfo } from '../workspace/git.js';
import { canonicalPath } from '../workspace/identity.js';
import type { BackendReadContext } from '../contracts/execution.js';
import { ToolError } from '../contracts/error.js';

/** Untracked bytes a snapshot hashes at most, per file and in total, as the review input does. */
export const SNAPSHOT_MAX_UNTRACKED_FILE_BYTES = 256 * 1024;
export const SNAPSHOT_MAX_UNTRACKED_TOTAL_BYTES = 3 * 1024 * 1024;

const SNAPSHOT_REF_PREFIX = 'refs/coagent8/review/';
const CHECKOUT_CONFIG_PATTERN = '^core\\.(autocrlf|eol|symlinks|ignorecase)$';

/** Tokens of snapshot allocations currently active in this server process. */
const activeSnapshotTokens = new Set<string>();

/** A materialized review state. */
export interface ReviewSnapshot {
  /** The separate repository copy root. */
  path: string;
  /** Where the reviewer runs: the workspace's place inside the snapshot copy. */
  cwd: string;
  /** The commit it shows. */
  commit: string;
  /** Warning when a preferred session snapshot directory was busy and a fresh one was used instead. */
  fallbackWarning?: string;
}

/** Options controlling snapshot allocation for a review call. */
export interface ReviewSnapshotOptions {
  /** Preferred snapshot directory name (`<key>-<id>` or legacy `<key>`) from an earlier turn of the same session. */
  preferredName?: string;
  /** Whether this review continues an existing session; without `preferredName`, reuses the legacy `<key>` directory. */
  followUp?: boolean;
}

/**
 * Why a snapshot no longer shows the reviewed state after a turn, if it does not: its HEAD moved
 * off the reviewed commit, index flags were set, or a tracked file in it changed. New untracked
 * files (such as test or build outputs) and ignored files do not count.
 * @param snapshot - The snapshot the reviewer ran in.
 * @param context - The call's read context.
 * @returns The reason, or undefined when the snapshot is as it was made.
 */
export async function snapshotChanged(snapshot: ReviewSnapshot, context?: BackendReadContext): Promise<string | undefined> {
  const git = (args: string[]) => runGit(args, snapshot.path, context, reviewGitTimeout(context));
  const head = (await git(['rev-parse', '--verify', 'HEAD^{commit}'])).trim();
  if (head !== snapshot.commit) return 'The reviewer moved the snapshot off the reviewed commit';
  // Index flags would hide an edit from status: a snapshot is made without any, so one is a change.
  const flags = await git(['ls-files', '-v', '-z']);
  if (flags.split('\0').some(entry => /^[a-zS] /.test(entry))) return 'The reviewer set index flags in the snapshot of the reviewed state';
  const status = await git(['status', '--porcelain=v1', '-z', '--untracked-files=no', '--ignore-submodules=none']);
  return status.length > 0 ? 'The reviewer changed files in the snapshot of the reviewed state' : undefined;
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

/** Whether a directory is the workspace or inside it, by their real paths; a missing one is outside. */
function insideWorkspace(dir: string, workspace: string): boolean {
  const realWorkspace = canonicalPath(workspace);
  // The directory may not exist yet: its nearest existing parent decides.
  let probe = path.resolve(dir);
  while (!fs.existsSync(probe) && path.dirname(probe) !== probe) probe = path.dirname(probe);
  const realDir = canonicalPath(probe);
  if (!realDir || !realWorkspace) return false;
  const relative = path.relative(realWorkspace, realDir);
  return relative === '' || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

/** Short 12-hex identifier for a canonical workspace path. */
function workspaceKey(workspace: string): string {
  return crypto.createHash('sha256').update(canonicalPath(workspace)).digest('hex').slice(0, 12);
}

/** Whether a directory or ref suffix belongs to `key` (per-review `<key>-<id>` or legacy `<key>`). */
function isWorkspaceSnapshotName(name: string, key: string): boolean {
  return name === key || name.startsWith(`${key}-`);
}

/**
 * Allocates a unique directory path under {@link snapshotRoot} for one review's snapshot copy.
 * @param workspace - The reviewed workspace path.
 * @param id - Optional suffix distinguishing concurrent reviews of the same workspace.
 * @returns The snapshot directory path.
 */
export function snapshotPath(workspace: string, id = crypto.randomBytes(4).toString('hex')): string {
  return path.join(snapshotRoot(), `${workspaceKey(workspace)}-${id}`);
}

function snapshotHeadRef(name: string): string {
  return `${SNAPSHOT_REF_PREFIX}${name}/head`;
}

function snapshotBaseRef(name: string): string {
  return `${SNAPSHOT_REF_PREFIX}${name}/base`;
}

interface OwnerMarker {
  pid: number;
  token: string;
  workspaceKey: string;
  createdAt?: string;
}

function ownerMarkerPath(target: string): string {
  return `${target}.owner`;
}

function writeOwnerMarker(markerPath: string, key: string, token: string, exclusive: boolean): void {
  fs.writeFileSync(markerPath, JSON.stringify({ pid: process.pid, token, workspaceKey: key, createdAt: new Date().toISOString() }), {
    flag: exclusive ? 'wx' : 'w',
  });
}

function readOwnerMarker(markerPath: string): OwnerMarker | null {
  let raw: string;
  try {
    raw = fs.readFileSync(markerPath, 'utf8');
  } catch {
    return null;
  }
  try {
    const parsed = JSON.parse(raw) as Partial<OwnerMarker>;
    if (
      typeof parsed.pid === 'number' &&
      Number.isSafeInteger(parsed.pid) &&
      parsed.pid > 0 &&
      typeof parsed.token === 'string' &&
      parsed.token.length > 0 &&
      typeof parsed.workspaceKey === 'string' &&
      parsed.workspaceKey.length > 0
    ) {
      return {
        pid: parsed.pid,
        token: parsed.token,
        workspaceKey: parsed.workspaceKey,
        ...(typeof parsed.createdAt === 'string' ? { createdAt: parsed.createdAt } : {}),
      };
    }
  } catch {
    /* Corrupt or half-written marker: do not claim ownership. */
  }
  return null;
}

function isProcessAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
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
 * @param fn - Gets the snapshot, or undefined and why there is none.
 * @param options - Optional snapshot allocation options (such as reusing a session's snapshot directory).
 * @returns What `fn` returns.
 */
export async function withReviewSnapshot<T>(
  info: GitScopeInfo,
  workspace: string,
  context: BackendReadContext | undefined,
  fn: (snapshot: ReviewSnapshot | undefined, skipped?: string) => Promise<T>,
  options?: ReviewSnapshotOptions,
): Promise<T> {
  // A snapshot or marker inside the reviewed work tree would add itself to the change it copies.
  if (insideWorkspace(snapshotRoot(), workspace)) {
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
  return runInSnapshot(info, workspace, context, fn, options);
}

interface SnapshotState {
  name: string;
  target: string;
  headRef: string;
  baseRef?: string;
  token: string;
  allocated: boolean;
}

async function runInSnapshot<T>(
  info: GitScopeInfo,
  workspace: string,
  context: BackendReadContext | undefined,
  fn: (snapshot: ReviewSnapshot | undefined, skipped?: string) => Promise<T>,
  options?: ReviewSnapshotOptions,
): Promise<T> {
  const git = (args: string[], env?: NodeJS.ProcessEnv, cwd = workspace) =>
    runGit(args, cwd, context, reviewGitTimeout(context), undefined, undefined, env);
  // A listing cut at the output bound is no inventory: whatever it would miss could not be checked.
  const list = (args: string[]) =>
    new Promise<string>((resolve, reject) => {
      let cut = false;
      runGit(args, workspace, context, reviewGitTimeout(context), () => {
        cut = true;
      }).then(out => (cut ? reject(new Error('a Git listing exceeded its output bound')) : resolve(out)), reject);
    });
  const key = workspaceKey(workspace);
  const requestedName = options?.preferredName ?? (options?.followUp ? key : undefined);
  const preferredName =
    requestedName &&
    isWorkspaceSnapshotName(requestedName, key) &&
    (requestedName === key || /^[a-f0-9]{12}-[a-zA-Z0-9_-]{1,32}$/.test(requestedName))
      ? requestedName
      : undefined;
  const state: SnapshotState = {
    name: '',
    target: '',
    headRef: '',
    token: '',
    allocated: false,
  };
  let snapshot: ReviewSnapshot | undefined;
  let skipped: string | undefined;
  try {
    const made = await materialize(info, workspace, git, list, key, context, state, preferredName);
    if (typeof made === 'string') skipped = made;
    else snapshot = made;
  } catch (err) {
    let handedOffToBackground = false;
    const allocatedToken = state.token;
    try {
      if (state.allocated) {
        handedOffToBackground = await cleanUp(workspace, state, context);
      }
    } finally {
      if (handedOffToBackground) {
        state.token = '';
      } else if (allocatedToken) {
        activeSnapshotTokens.delete(allocatedToken);
      }
    }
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
    let handedOffToBackground = false;
    try {
      if (snapshot) {
        handedOffToBackground = await cleanUp(workspace, state, context);
      }
    } finally {
      if (!handedOffToBackground && state.token) activeSnapshotTokens.delete(state.token);
    }
  }
}

/** Parses `git config --get-regexp -z` into effective `key -> value` entries (last wins). */
function parseCheckoutConfig(raw: string): Map<string, string> {
  const settings = new Map<string, string>();
  for (const entry of raw.split('\0')) {
    if (!entry) continue;
    const nl = entry.indexOf('\n');
    if (nl === -1) {
      settings.set(entry.toLowerCase(), 'true');
    } else {
      settings.set(entry.slice(0, nl).toLowerCase(), entry.slice(nl + 1));
    }
  }
  return settings;
}

/** Builds the snapshot, or says why it cannot be built; throws on a Git failure. */
async function materialize(
  info: GitScopeInfo,
  workspace: string,
  git: (args: string[], env?: NodeJS.ProcessEnv, cwd?: string) => Promise<string>,
  list: (args: string[]) => Promise<string>,
  key: string,
  context: BackendReadContext | undefined,
  state: SnapshotState,
  preferredName: string | undefined,
): Promise<ReviewSnapshot | string> {
  const revision = targetRevision(info);
  const none = Promise.resolve('');
  // Independent reads at once: each Git start costs time, on Windows most of all.
  const [where, untracked, head, targetCommit, systemAttributes, globalAttributes, checkoutConfigRaw] = await Promise.all([
    git(['rev-parse', '--show-toplevel', '--git-dir', '--git-common-dir', '--show-prefix', '--git-path', 'info/attributes']),
    info.type === 'uncommitted' ? list(['ls-files', '--others', '--exclude-standard', '-z', '--', ':(top)']) : none,
    revision
      ? none
      : git(['rev-parse', '--verify', '--quiet', 'HEAD^{commit}']).catch((err: unknown) => {
          if (err instanceof ToolError) throw err;
          return '';
        }),
    revision ? git(['rev-parse', '--verify', `${revision}^{commit}`]) : none,
    // Where Git itself reads system and global attributes, whatever this installation configured.
    git(['var', 'GIT_ATTR_SYSTEM']),
    git(['var', 'GIT_ATTR_GLOBAL']),
    git(['config', '--get-regexp', '-z', CHECKOUT_CONFIG_PATTERN]).catch((err: unknown) => {
      if (err instanceof ToolError) throw err;
      return '';
    }),
  ]);
  const [topLevelLine = '', gitDirLine = '', gitCommonDirLine = '', prefixLine = '', infoAttributesLine = ''] = where.split(/\r?\n/);
  const topLevel = path.resolve(workspace, topLevelLine.trim());
  const gitDir = path.resolve(workspace, gitDirLine.trim());
  const gitCommonDir = path.resolve(workspace, gitCommonDirLine.trim() || gitDirLine.trim());
  // Remove crashed-server leftovers and any legacy registered worktree before checking filters or allocating.
  await cleanLeftovers(workspace, git, gitCommonDir, key, context);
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
      const parent = head.trim();
      commit = (await git(['commit-tree', tree, ...(parent ? ['-p', parent] : []), '-m', 'CoAgent8 review snapshot'], COMMIT_ENV)).trim();
    } finally {
      fs.rmSync(temporary, { force: true });
    }
  }
  // A gitlink (a submodule, or a nested repository added without one) would be an empty directory
  // in the snapshot, not the reviewed content. One word per entry keeps the listing small.
  const types = await list(['ls-tree', '-r', '--full-tree', '--format=%(objecttype)', commit]);
  if (/^commit$/m.test(types)) return 'the repository has submodules or nested repositories, which a snapshot would leave empty';

  let fallbackWarning: string | undefined;
  const tryAllocate = (candidateName: string): boolean => {
    const target = path.join(snapshotRoot(), candidateName);
    if (fs.existsSync(target)) return false;
    const token = crypto.randomBytes(6).toString('hex');
    activeSnapshotTokens.add(token);
    try {
      writeOwnerMarker(ownerMarkerPath(target), key, token, true);
    } catch (err) {
      activeSnapshotTokens.delete(token);
      if ((err as NodeJS.ErrnoException).code === 'EEXIST') return false;
      throw err;
    }
    state.name = candidateName;
    state.target = target;
    state.headRef = snapshotHeadRef(candidateName);
    state.baseRef = info.base ? snapshotBaseRef(candidateName) : undefined;
    state.token = token;
    state.allocated = true;
    return true;
  };

  if (preferredName && !tryAllocate(preferredName)) {
    fallbackWarning =
      'The previous session snapshot directory is in use by another review; ran in a fresh snapshot directory, so native session resume may start fresh.';
  }
  for (let attempt = 0; !state.allocated && attempt < 8; attempt++) {
    tryAllocate(`${key}-${crypto.randomBytes(4).toString('hex')}`);
  }
  if (!state.allocated) {
    throw new Error('could not allocate a fresh snapshot directory');
  }

  // Pin reviewed commits in the user's repository so GC cannot prune objects borrowed through alternates.
  await git(['update-ref', state.headRef, commit]);
  if (state.baseRef && info.base) {
    await git(['update-ref', state.baseRef, info.base]);
  }

  const emptyDir = path.join(snapshotRoot(), 'no-hooks');
  fs.mkdirSync(emptyDir, { recursive: true });
  const checkoutSettings = parseCheckoutConfig(checkoutConfigRaw);
  checkoutSettings.set('core.longpaths', 'true');
  const configArgs = [...checkoutSettings.entries()].flatMap(([setting, value]) => ['-c', `${setting}=${value}`]);
  await git(['clone', '--shared', '--no-checkout', `--template=${emptyDir}`, ...configArgs, '--', topLevel, state.target]);
  await git(['-c', `core.hooksPath=${emptyDir}`, 'checkout', '--detach', commit], undefined, state.target);

  // A revision without the workspace's subdirectory has no place to run in.
  if (prefix && !fs.statSync(path.join(state.target, prefix), { throwIfNoEntry: false })?.isDirectory()) {
    throw new Error('the reviewed revision has no such subdirectory');
  }
  return {
    path: state.target,
    cwd: prefix ? path.join(state.target, prefix) : state.target,
    commit,
    ...(fallbackWarning ? { fallbackWarning } : {}),
  };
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
  if ((await Promise.all(searches)).some(found => found.trim())) return true;
  for (const file of attributeFiles.map(entry => entry.trim()).filter(Boolean)) {
    if (/(^|\s)filter=/m.test(readText(path.resolve(workspace, file)))) return true;
  }
  return false;
}

function readText(file: string): string {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return '';
  }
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

/** Removes the single legacy registered worktree (`<root>/<key>`) and its ref from develop once, if still registered. */
async function removeLegacyRegisteredWorktree(
  git: (args: string[]) => Promise<string>,
  gitCommonDir: string,
  key: string,
  beforeDelete: () => void,
): Promise<void> {
  const worktreesDir = path.join(gitCommonDir, 'worktrees');
  let hasWorktrees = false;
  try {
    hasWorktrees = fs.readdirSync(worktreesDir).length > 0;
  } catch {
    return;
  }
  if (!hasWorktrees) return;
  const legacyTarget = path.join(snapshotRoot(), key);
  const legacyCanonical = canonicalPath(legacyTarget);
  const listed = await git(['worktree', 'list', '--porcelain', '-z']);
  const isRegistered = listed
    .split('\0')
    .some(line => line.startsWith('worktree ') && canonicalPath(line.slice('worktree '.length)) === legacyCanonical);
  if (!isRegistered) return;
  const rethrowIfToolError = (err: unknown) => {
    if (err instanceof ToolError) throw err;
  };
  beforeDelete();
  await git(['worktree', 'remove', '--force', '--force', legacyTarget]).catch(rethrowIfToolError);
  beforeDelete();
  await git(['update-ref', '-d', `${SNAPSHOT_REF_PREFIX}${key}`]).catch(rethrowIfToolError);
}

/**
 * Reclaims allocations of this workspace whose `.owner` marker names a dead PID or an inactive
 * token of this process, and removes any legacy registered worktree at `<root>/<key>`.
 * Unmarked entries and live allocations are never touched.
 */
async function cleanLeftovers(
  workspace: string,
  git: (args: string[]) => Promise<string>,
  gitCommonDir: string,
  key: string,
  context: BackendReadContext | undefined,
): Promise<void> {
  const budgetSignal = context?.phase === 'teardown' ? context.budget?.teardownSignal : context?.budget?.executionSignal;
  const effectiveSignal = combineSignals(context?.abortSignal, budgetSignal);
  const assertBeforeDelete = () => assertNotExpired(effectiveSignal, context, 'Snapshot leftover cleanup');
  await removeLegacyRegisteredWorktree(git, gitCommonDir, key, assertBeforeDelete);

  const root = snapshotRoot();
  let items: fs.Dirent[];
  try {
    items = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    return;
  }

  const unhandedTokens = new Set<string>();
  const claimed: Array<{ name: string; target: string; markerPath: string; token: string }> = [];
  try {
    for (const item of items) {
      if (!item.isFile() || !item.name.endsWith('.owner')) continue;
      const name = item.name.slice(0, -'.owner'.length);
      if (!isWorkspaceSnapshotName(name, key)) continue;
      const markerPath = path.join(root, item.name);
      const owner = readOwnerMarker(markerPath);
      if (!owner || owner.workspaceKey !== key) continue;
      if (owner.pid === process.pid) {
        if (activeSnapshotTokens.has(owner.token)) continue;
      } else if (isProcessAlive(owner.pid)) {
        continue;
      }
      assertBeforeDelete();
      const reclaimToken = crypto.randomBytes(6).toString('hex');
      activeSnapshotTokens.add(reclaimToken);
      unhandedTokens.add(reclaimToken);
      writeOwnerMarker(markerPath, key, reclaimToken, false);
      claimed.push({ name, target: path.join(root, name), markerPath, token: reclaimToken });
    }
    if (claimed.length === 0) return;

    const leftoverCleanup = createCleanupContext(workspace, context, 'execution');
    const pendingRemovals: Array<{ target: string; token: string }> = [];
    for (const item of claimed) {
      let refsDeleted = false;
      try {
        assertBeforeDelete();
        await git(['update-ref', '-d', snapshotHeadRef(item.name)]);
        assertBeforeDelete();
        await git(['update-ref', '-d', snapshotBaseRef(item.name)]);
        refsDeleted = true;
      } catch (err) {
        if (err instanceof ToolError) throw err;
      }
      if (!refsDeleted) continue;
      assertBeforeDelete();
      if (fs.existsSync(item.target)) {
        pendingRemovals.push({ target: item.target, token: item.token });
      } else {
        await fs.promises.rm(item.markerPath, { force: true });
        activeSnapshotTokens.delete(item.token);
        unhandedTokens.delete(item.token);
      }
    }
    if (pendingRemovals.length > 0) {
      await Promise.all(
        pendingRemovals.map(item => {
          unhandedTokens.delete(item.token);
          return finishDirectoryRemoval(item.target, leftoverCleanup, item.token, effectiveSignal);
        }),
      );
      assertBeforeDelete();
    }
  } finally {
    for (const token of unhandedTokens) activeSnapshotTokens.delete(token);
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
      return runGit(args, workspace, ctx, left);
    }
    return runGit(args, workspace, null, left);
  };
  return { remainingMs, git };
}

/**
 * Deletes `target` and then its `.owner` marker, racing against remaining time; keeps `.owner`
 * and `activeToken` until background removal finishes (success or failure). Returns true when
 * ownership of `activeToken` was handled or handed off to the background task.
 */
async function finishDirectoryRemoval(
  target: string,
  cleanup: CleanupContext,
  activeToken?: string,
  abortSignal?: AbortSignal | null,
): Promise<boolean> {
  if (abortSignal?.aborted || cleanup.remainingMs() <= 0) {
    if (activeToken) activeSnapshotTokens.delete(activeToken);
    return false;
  }
  const markerPath = ownerMarkerPath(target);
  const rmWork = (async () => {
    if (fs.existsSync(target)) {
      await fs.promises.rm(target, { recursive: true, force: true, maxRetries: 3 });
    }
    if (!fs.existsSync(target)) {
      await fs.promises.rm(markerPath, { force: true });
    }
  })()
    .catch(() => {
      /* Marker remains until the directory is gone so a later review reclaims what is left. */
    })
    .finally(() => {
      if (activeToken) activeSnapshotTokens.delete(activeToken);
    });
  const left = cleanup.remainingMs();
  if (left <= 0 || abortSignal?.aborted) {
    return true;
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  await Promise.race([
    rmWork,
    new Promise<void>(resolve => {
      timer = setTimeout(resolve, left);
      timer.unref?.();
      if (abortSignal) {
        onAbort = resolve;
        abortSignal.addEventListener('abort', onAbort, { once: true });
      }
    }),
  ]).finally(() => {
    if (timer) clearTimeout(timer);
    if (abortSignal && onAbort) abortSignal.removeEventListener('abort', onAbort);
  });
  return true;
}

/**
 * Removes the snapshot's pin refs, directory and `.owner` marker under one monotonic cleanup
 * deadline bounded by the call's remaining teardown allowance; keeps `token` and `.owner` until
 * background removal completes. Returns true when `token` removal was handled or handed off.
 */
async function cleanUp(workspace: string, state: SnapshotState, context: BackendReadContext | undefined): Promise<boolean> {
  const cleanup = createCleanupContext(workspace, context, 'teardown');
  if (cleanup.remainingMs() <= 0) return false;
  try {
    await cleanup.git(['update-ref', '-d', state.headRef]);
    if (state.baseRef) {
      await cleanup.git(['update-ref', '-d', state.baseRef]);
    }
  } catch {
    // Teardown expired or ref deletion failed; leave marker and snapshot for a later review's leftover cleanup.
    return false;
  }
  return finishDirectoryRemoval(state.target, cleanup, state.token);
}
