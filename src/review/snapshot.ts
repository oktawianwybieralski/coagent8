/**
 * The reviewed state as a separate work tree (#213): a reviewer runs its commands in a copy of
 * exactly what it reviews, not in the user's work tree.
 *
 * @remarks
 * Uncommitted changes become a commit built from a temporary index (a copy of the user's index
 * plus every untracked, non-ignored file within the review bounds); staged changes become a
 * commit of the index alone; committed scopes use their target revision. Each review gets its
 * own ref (`refs/coagent8/review/<key>-<id>`) and its own directory under the temporary snapshot
 * root (`c8wt`), checked out detached without hooks and created locked with
 * `CoAgent8 review snapshot, pid <pid>, token <token>` (falling back to add-then-lock only when
 * Git rejects `--reason` on `worktree add`) so repository cleanup hooks and `git worktree prune` do
 * not treat an active snapshot as abandoned (#287, #290). An in-memory set tracks active tokens of
 * this process, and both leftover cleanup and per-snapshot checks inspect `<gitCommonDir>/worktrees/`
 * directly without relying on `git worktree list` (skipping leftover cleanup when any registry read
 * fails), running under one monotonic teardown deadline bounded by the call's remaining teardown
 * allowance. A short file lock per Git repository serializes only worktree registration, leftover
 * cleanup and removal so concurrent reviews of the same workspace run independently. At the start
 * of a review, snapshots of this workspace whose lock names a process that is no longer running,
 * whose PID is this process with an inactive token, or that are unlocked are removed with their
 * refs (stopping before deleting directories on cancellation or timeout). A
 * repository whose attributes name any filter (such as Git LFS) is not materialized: neither its
 * clean nor its smudge filter runs; nor is one with submodules. Uncommitted and staged reviews
 * fall back to running in the workspace when a snapshot cannot be materialized; commit, branch
 * and range scopes are refused instead. The snapshot is a working directory, not a boundary.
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
import { withFileLock } from '../storage/lock.js';

/** Untracked bytes a snapshot hashes at most, per file and in total, as the review input does. */
export const SNAPSHOT_MAX_UNTRACKED_FILE_BYTES = 256 * 1024;
export const SNAPSHOT_MAX_UNTRACKED_TOTAL_BYTES = 3 * 1024 * 1024;

/** Prefix of Git's worktree lock reason for active review snapshots (#287). */
const SNAPSHOT_LOCK_REASON_PREFIX = 'CoAgent8 review snapshot, pid ';
const SNAPSHOT_REF_PREFIX = 'refs/coagent8/review/';

/** Tokens of snapshot allocations currently active in this server process. */
const activeSnapshotTokens = new Set<string>();

/** A materialized review state. */
export interface ReviewSnapshot {
  /** The separate work tree. */
  path: string;
  /** Where the reviewer runs: the workspace's place inside the work tree. */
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

/** The short root of every snapshot work tree; short, because Windows paths have a limit. */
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

/** Short 12-hex identifier for a canonical path. */
function pathKey(target: string): string {
  return crypto.createHash('sha256').update(canonicalPath(target)).digest('hex').slice(0, 12);
}

/** The workspace's key: snapshots and refs for this workspace start with this prefix. */
function workspaceKey(workspace: string): string {
  return pathKey(workspace);
}

/** Whether a directory or ref suffix belongs to `key` (per-review `<key>-<id>` or legacy `<key>`). */
function isWorkspaceSnapshotName(name: string, key: string): boolean {
  return name === key || name.startsWith(`${key}-`);
}

/**
 * Allocates a unique directory path under {@link snapshotRoot} for one review's snapshot work tree.
 * @param workspace - The reviewed workspace path.
 * @param id - Optional suffix distinguishing concurrent reviews of the same workspace.
 * @returns The snapshot directory path.
 */
export function snapshotPath(workspace: string, id = crypto.randomBytes(4).toString('hex')): string {
  return path.join(snapshotRoot(), `${workspaceKey(workspace)}-${id}`);
}

function snapshotRef(name: string): string {
  return `${SNAPSHOT_REF_PREFIX}${name}`;
}

function snapshotLockReason(pid = process.pid, token?: string): string {
  return token ? `${SNAPSHOT_LOCK_REASON_PREFIX}${pid}, token ${token}` : `${SNAPSHOT_LOCK_REASON_PREFIX}${pid}`;
}

function parseSnapshotLockPid(reason: string | undefined): number | null {
  if (!reason || !reason.startsWith(SNAPSHOT_LOCK_REASON_PREFIX)) return null;
  const match = /^(\d+)\b/.exec(reason.slice(SNAPSHOT_LOCK_REASON_PREFIX.length));
  if (!match) return null;
  const pid = Number(match[1]);
  return Number.isSafeInteger(pid) && pid > 0 ? pid : null;
}

function parseSnapshotLockToken(reason: string | undefined): string | null {
  if (!reason || !reason.startsWith(SNAPSHOT_LOCK_REASON_PREFIX)) return null;
  const match = /,\s*token\s+([a-f0-9]+)\b/.exec(reason);
  return match ? match[1]! : null;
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
  // A snapshot, or its lock, inside the reviewed work tree would add itself to the change it copies.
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

interface WorktreeState {
  lockPath: string;
  gitCommonDir?: string;
  target: string;
  ref: string;
  token: string;
  created: boolean;
}

async function runInSnapshot<T>(
  info: GitScopeInfo,
  workspace: string,
  context: BackendReadContext | undefined,
  fn: (snapshot: ReviewSnapshot | undefined, skipped?: string) => Promise<T>,
  options?: ReviewSnapshotOptions,
): Promise<T> {
  const git = (args: string[], env?: NodeJS.ProcessEnv) =>
    runGit(args, workspace, context, reviewGitTimeout(context), undefined, undefined, env);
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
  const preferredTarget =
    requestedName &&
    isWorkspaceSnapshotName(requestedName, key) &&
    (requestedName === key || /^[a-f0-9]{12}-[a-zA-Z0-9_-]{1,32}$/.test(requestedName))
      ? path.join(snapshotRoot(), requestedName)
      : undefined;
  const initialTarget = preferredTarget ?? snapshotPath(workspace);
  const state: WorktreeState = {
    lockPath: path.join(snapshotRoot(), `${key}.lock`),
    target: initialTarget,
    ref: snapshotRef(path.basename(initialTarget)),
    token: crypto.randomBytes(6).toString('hex'),
    created: false,
  };
  let snapshot: ReviewSnapshot | undefined;
  let skipped: string | undefined;
  try {
    const made = await materialize(info, workspace, git, list, key, context, state, preferredTarget);
    if (typeof made === 'string') skipped = made;
    else snapshot = made;
  } catch (err) {
    try {
      if (state.created) {
        await cleanUp(workspace, state.lockPath, state.target, state.ref, state.token, state.gitCommonDir, context);
      }
    } finally {
      activeSnapshotTokens.delete(state.token);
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
    try {
      if (snapshot) await cleanUp(workspace, state.lockPath, state.target, state.ref, state.token, state.gitCommonDir, context);
    } finally {
      activeSnapshotTokens.delete(state.token);
    }
  }
}

/** Builds the snapshot, or says why it cannot be built; throws on a Git failure. */
async function materialize(
  info: GitScopeInfo,
  workspace: string,
  git: (args: string[], env?: NodeJS.ProcessEnv) => Promise<string>,
  list: (args: string[]) => Promise<string>,
  key: string,
  context: BackendReadContext | undefined,
  state: WorktreeState,
  preferredTarget: string | undefined,
): Promise<ReviewSnapshot | string> {
  const revision = targetRevision(info);
  const none = Promise.resolve('');
  // Independent reads at once: each Git start costs time, on Windows most of all.
  const [where, untracked, head, targetCommit, systemAttributes, globalAttributes] = await Promise.all([
    git(['rev-parse', '--git-dir', '--git-common-dir', '--show-prefix', '--git-path', 'info/attributes']),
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
  ]);
  const [gitDirLine = '', gitCommonDirLine = '', prefixLine = '', infoAttributesLine = ''] = where.split(/\r?\n/);
  const gitDir = path.resolve(workspace, gitDirLine.trim());
  const gitCommonDir = path.resolve(workspace, gitCommonDirLine.trim() || gitDirLine.trim());
  state.gitCommonDir = gitCommonDir;
  state.lockPath = path.join(snapshotRoot(), `${pathKey(gitCommonDir)}.lock`);
  // Remove crashed-server leftovers for this workspace before checking filters or creating a new worktree.
  await cleanLeftovers(git, gitCommonDir, state.lockPath, key, context);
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
  const hooks = path.join(snapshotRoot(), 'no-hooks');
  fs.mkdirSync(hooks, { recursive: true });
  let fallbackWarning: string | undefined;
  await withWorktreeLock(state.lockPath, context, async () => {
    if (preferredTarget && (fs.existsSync(preferredTarget) || isRegisteredWorktree(gitCommonDir, preferredTarget))) {
      state.target = snapshotPath(workspace);
      state.ref = snapshotRef(path.basename(state.target));
      fallbackWarning =
        'The previous session snapshot directory is in use by another review; ran in a fresh snapshot directory, so native session resume may start fresh.';
    }
    activeSnapshotTokens.add(state.token);
    state.created = true;
    try {
      await git(['update-ref', state.ref, commit]);
      const reason = snapshotLockReason(process.pid, state.token);
      const addBase = ['-c', `core.hooksPath=${hooks}`, '-c', 'core.longpaths=true', 'worktree', 'add', '--detach', '--force'];
      try {
        await git([...addBase, '--lock', '--reason', reason, state.target, commit]);
      } catch (err) {
        if (err instanceof ToolError || !isWorktreeAddReasonUnsupported(err)) throw err;
        await git([...addBase, state.target, commit]);
        await git(['worktree', 'lock', '--reason', reason, state.target]);
      }
      // A revision without the workspace's subdirectory has no place to run in.
      if (prefix && !fs.statSync(path.join(state.target, prefix), { throwIfNoEntry: false })?.isDirectory()) {
        throw new Error('the reviewed revision has no such subdirectory');
      }
    } catch (err) {
      // Clean up the failed allocation while still holding the creation lock so another review
      // cannot allocate the same path in the gap.
      const cleanup = createCleanupContext(workspace, context);
      if (cleanup.remainingMs() > 0) {
        await performCleanUp(cleanup.git, state.target, state.ref, state.token, state.gitCommonDir, () =>
          cleanup.assertTimeLeft('snapshot cleanup'),
        ).catch(() => undefined);
      }
      activeSnapshotTokens.delete(state.token);
      state.created = false;
      throw err;
    }
  });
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

/** Whether Git rejected `--reason` on `git worktree add` (Git older than 2.36). */
function isWorktreeAddReasonUnsupported(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  const msg = err.message;
  if (/unknown option\b[^\n]*\breason\b/i.test(msg)) return true;
  return /\bgit worktree add\b/i.test(msg) && !/--reason\b/i.test(msg);
}

interface WorktreeEntry {
  path: string;
  locked: boolean;
  reason?: string;
}

interface WorktreeRegistry {
  complete: boolean;
  entries: WorktreeEntry[];
}

/**
 * Reads registered linked worktrees directly from `<gitCommonDir>/worktrees/<name>/` (`gitdir`
 * and optional `locked` files), avoiding `git worktree list` output bounds. Marks `complete`
 * false if the directory or any entry's `gitdir` cannot be read so cleanup fails closed.
 */
function readWorktreeRegistry(gitCommonDir: string): WorktreeRegistry {
  const worktreesDir = path.join(gitCommonDir, 'worktrees');
  let items: fs.Dirent[];
  try {
    items = fs.readdirSync(worktreesDir, { withFileTypes: true });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return { complete: true, entries: [] };
    }
    return { complete: false, entries: [] };
  }
  let complete = true;
  const entries: WorktreeEntry[] = [];
  for (const item of items) {
    const adminDir = path.join(worktreesDir, item.name);
    let isDir = item.isDirectory();
    if (!isDir && item.isSymbolicLink()) {
      try {
        isDir = fs.statSync(adminDir).isDirectory();
      } catch {
        complete = false;
        continue;
      }
    }
    if (!isDir) continue;
    let rawGitdir: string;
    try {
      rawGitdir = fs.readFileSync(path.join(adminDir, 'gitdir'), 'utf8').trim();
    } catch {
      complete = false;
      continue;
    }
    if (!rawGitdir) {
      complete = false;
      continue;
    }
    const dotGit = path.resolve(adminDir, rawGitdir);
    const wtPath = path.dirname(dotGit);
    const lockedFile = path.join(adminDir, 'locked');
    try {
      const reason = fs.readFileSync(lockedFile, 'utf8').trim();
      entries.push({ path: wtPath, locked: true, reason });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        entries.push({ path: wtPath, locked: false });
      } else {
        // Unreadable lock file: treat as locked with unknown reason so cleanup never touches it.
        entries.push({ path: wtPath, locked: true });
      }
    }
  }
  return { complete, entries };
}

/** Serializes shared repository worktree/ref mutations briefly without blocking concurrent reviews. */
async function withWorktreeLock<T>(lockPath: string, context: BackendReadContext | undefined, fn: () => Promise<T>): Promise<T> {
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  return withFileLock(
    lockPath,
    fn,
    context ? { timeoutMs: reviewGitTimeout(context), abortSignal: context.abortSignal, budget: context.budget, context } : 15000,
  );
}

/** Whether `target` appears in `<gitCommonDir>/worktrees/` (fails closed when unreadable). */
function isRegisteredWorktree(gitCommonDir: string, target: string): boolean {
  const registry = readWorktreeRegistry(gitCommonDir);
  if (!registry.complete) return true;
  const targetCanonical = canonicalPath(target);
  return registry.entries.some(entry => canonicalPath(entry.path) === targetCanonical);
}

/**
 * Removes snapshots and refs left behind for this workspace by crashed servers (dead PID in lock
 * reason, inactive own-PID token, unlocked worktrees, or orphaned directories/refs), keeping live
 * reviews and unrecognized locks untouched. Fails closed (deletes nothing) when the worktree
 * registry cannot be read completely, and propagates cancellation/timeout before any deletion.
 */
async function cleanLeftovers(
  git: (args: string[]) => Promise<string>,
  gitCommonDir: string,
  lockPath: string,
  key: string,
  context: BackendReadContext | undefined,
): Promise<void> {
  const budgetSignal = context?.phase === 'teardown' ? context.budget?.teardownSignal : context?.budget?.executionSignal;
  const effectiveSignal = combineSignals(context?.abortSignal, budgetSignal);
  const assertBeforeDelete = () => assertNotExpired(effectiveSignal, context, 'Snapshot leftover cleanup');
  await withWorktreeLock(lockPath, context, async () => {
    const registry = readWorktreeRegistry(gitCommonDir);
    if (!registry.complete) return;
    const root = snapshotRoot();
    const rootCanonical = canonicalPath(root);
    const liveBases = new Set<string>();
    for (const entry of registry.entries) {
      const rel = path.relative(rootCanonical, canonicalPath(entry.path));
      if (!rel || rel === '.' || rel === '..' || rel.includes(path.sep) || rel.includes('/') || path.isAbsolute(rel)) continue;
      if (!isWorkspaceSnapshotName(rel, key)) continue;
      const base = path.basename(entry.path);
      if (entry.locked) {
        const pid = parseSnapshotLockPid(entry.reason);
        if (pid === null) {
          // Unrecognized lock reason: never touch.
          liveBases.add(base);
          continue;
        }
        if (pid === process.pid) {
          const token = parseSnapshotLockToken(entry.reason);
          if (token !== null && activeSnapshotTokens.has(token)) {
            liveBases.add(base);
            continue;
          }
        } else if (isProcessAlive(pid)) {
          liveBases.add(base);
          continue;
        }
      }
      await removeWorkTree(git, entry.path, assertBeforeDelete);
      await git(['update-ref', '-d', snapshotRef(base)]).catch((err: unknown) => {
        if (err instanceof ToolError) throw err;
      });
    }
    assertBeforeDelete();
    let removedUnregistered = false;
    if (fs.existsSync(root)) {
      for (const item of fs.readdirSync(root, { withFileTypes: true })) {
        if (!item.isDirectory() || !isWorkspaceSnapshotName(item.name, key) || liveBases.has(item.name)) continue;
        assertBeforeDelete();
        await fs.promises.rm(path.join(root, item.name), { recursive: true, force: true, maxRetries: 3 });
        removedUnregistered = true;
      }
    }
    if (removedUnregistered) {
      await git(['worktree', 'prune']).catch((err: unknown) => {
        if (err instanceof ToolError) throw err;
      });
    }
    const refsOut = await git(['for-each-ref', '--format=%(refname)', SNAPSHOT_REF_PREFIX]).catch((err: unknown) => {
      if (err instanceof ToolError) throw err;
      return '';
    });
    for (const refName of refsOut.split(/\r?\n/).filter(Boolean)) {
      const base = refName.slice(SNAPSHOT_REF_PREFIX.length);
      if (!isWorkspaceSnapshotName(base, key) || liveBases.has(base)) continue;
      await git(['update-ref', '-d', refName]).catch((err: unknown) => {
        if (err instanceof ToolError) throw err;
      });
    }
  });
}

function cleanupAllowanceMs(context: BackendReadContext | undefined): number {
  if (context?.budget) {
    return reviewGitTimeout({ budget: context.budget, phase: 'teardown' });
  }
  if (context?.timeoutMs !== undefined && Number.isFinite(context.timeoutMs)) {
    return Math.max(0, Math.min(15000, context.timeoutMs));
  }
  return 15000;
}

interface CleanupContext {
  remainingMs(): number;
  git(args: string[]): Promise<string>;
  assertTimeLeft(phase: string): void;
}

/**
 * Tracks one monotonic cleanup deadline from `performance.now()` (also honoring the call
 * budget's monotonic remaining teardown time when available, including after caller abort).
 */
function createCleanupContext(workspace: string, context: BackendReadContext | undefined): CleanupContext {
  const allowanceMs = cleanupAllowanceMs(context);
  const startedAtMs = performance.now();
  const deadlineMs = startedAtMs + allowanceMs;
  const remainingMs = (): number => {
    const perfLeft = Math.ceil(Math.max(0, deadlineMs - performance.now()));
    if (context?.budget) {
      return Math.min(perfLeft, Math.max(0, reviewGitTimeout({ budget: context.budget, phase: 'teardown' })));
    }
    return perfLeft;
  };
  const assertTimeLeft = (phase: string): void => {
    if (remainingMs() <= 0) {
      throw new ToolError('TIMEOUT', `Teardown deadline expired during ${phase}.`);
    }
  };
  const git = (args: string[]): Promise<string> => {
    const left = remainingMs();
    if (left <= 0) {
      return Promise.reject(new ToolError('TIMEOUT', 'Teardown deadline expired during snapshot cleanup.'));
    }
    if (context?.budget && !context.budget.isCallerAborted()) {
      const teardownCtx: BackendReadContext = { budget: context.budget, phase: 'teardown', timeoutMs: left };
      return runGit(args, workspace, teardownCtx, left);
    }
    return runGit(args, workspace, null, left);
  };
  return { remainingMs, git, assertTimeLeft };
}

type WorktreeLockState = { status: 'locked'; reason: string } | { status: 'unlocked' } | { status: 'unreadable' };

/**
 * Inspects a snapshot worktree's own `<gitdir>/locked` file directly (from `<target>/.git` or
 * `<gitCommonDir>/worktrees/<name>`), without needing `git worktree list`.
 */
function readWorktreeLockReason(target: string, gitCommonDir: string | undefined): WorktreeLockState {
  let wtGitDir: string | undefined;
  const dotGit = path.join(target, '.git');
  try {
    if (fs.statSync(dotGit, { throwIfNoEntry: false })?.isFile()) {
      const match = /^gitdir:\s*(.+)$/im.exec(fs.readFileSync(dotGit, 'utf8'));
      if (match?.[1]) wtGitDir = path.resolve(target, match[1].trim());
    }
  } catch {
    return { status: 'unreadable' };
  }
  if (!wtGitDir && gitCommonDir) {
    const candidate = path.join(gitCommonDir, 'worktrees', path.basename(target));
    if (fs.existsSync(candidate)) {
      const gitdirFile = path.join(candidate, 'gitdir');
      try {
        if (!fs.existsSync(gitdirFile) || canonicalPath(fs.readFileSync(gitdirFile, 'utf8').trim()) === canonicalPath(dotGit)) {
          wtGitDir = candidate;
        }
      } catch {
        return { status: 'unreadable' };
      }
    }
  }
  if (!wtGitDir) return { status: 'unlocked' };
  const lockedFile = path.join(wtGitDir, 'locked');
  try {
    return { status: 'locked', reason: fs.readFileSync(lockedFile, 'utf8').trim() };
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { status: 'unlocked' };
    return { status: 'unreadable' };
  }
}

/**
 * Removes `target` and `ref` only if `target` is either unregistered, unlocked, or locked with
 * this allocation's `token`. Caller must hold the repository worktree lock.
 */
async function performCleanUp(
  git: (args: string[]) => Promise<string>,
  target: string,
  ref: string,
  token: string,
  gitCommonDir: string | undefined,
  beforeDeleteDir: () => void,
): Promise<void> {
  const lockState = readWorktreeLockReason(target, gitCommonDir);
  if (lockState.status === 'unreadable') return;
  if (lockState.status === 'locked' && parseSnapshotLockToken(lockState.reason) !== token) return;
  await removeWorkTree(git, target, beforeDeleteDir);
  await git(['update-ref', '-d', ref]).catch((err: unknown) => {
    if (err instanceof ToolError) throw err;
  });
}

/**
 * Removes the snapshot's ref and work tree under one monotonic cleanup deadline bounded by the
 * call's remaining teardown allowance; leaves the snapshot for later leftover cleanup if busy or
 * out of time.
 */
async function cleanUp(
  workspace: string,
  lockPath: string,
  target: string,
  ref: string,
  token: string,
  gitCommonDir: string | undefined,
  context: BackendReadContext | undefined,
): Promise<void> {
  const cleanup = createCleanupContext(workspace, context);
  const allowanceMs = cleanup.remainingMs();
  if (allowanceMs <= 0) return;
  const lockController = new AbortController();
  const lockTimer = setTimeout(
    () => lockController.abort(new ToolError('TIMEOUT', 'Teardown deadline expired waiting for snapshot lock.')),
    allowanceMs,
  );
  lockTimer.unref?.();
  const lockSignal =
    context?.budget && !context.budget.isCallerAborted()
      ? (combineSignals(lockController.signal, context.budget.teardownSignal) ?? lockController.signal)
      : lockController.signal;
  try {
    fs.mkdirSync(path.dirname(lockPath), { recursive: true });
    await withFileLock(
      lockPath,
      () => performCleanUp(cleanup.git, target, ref, token, gitCommonDir, () => cleanup.assertTimeLeft('snapshot cleanup')),
      { timeoutMs: allowanceMs, abortSignal: lockSignal },
    );
  } catch {
    // Lock could not be taken in time, teardown expired, or directory inaccessible; leave the locked
    // snapshot for a later review's leftover cleanup instead of blocking past teardown.
  } finally {
    clearTimeout(lockTimer);
  }
}

/**
 * Removes a snapshot work tree and its registration; propagates `ToolError` (`ABORTED`/`TIMEOUT`)
 * before touching the directory on disk.
 */
async function removeWorkTree(git: (args: string[]) => Promise<string>, target: string, beforeDeleteDir: () => void): Promise<void> {
  const rethrowIfBudget = (err: unknown) => {
    if (err instanceof ToolError) throw err;
  };
  await git(['worktree', 'unlock', target]).catch(rethrowIfBudget);
  let removed = false;
  if (fs.existsSync(target)) {
    removed = await git(['worktree', 'remove', '--force', target]).then(
      () => true,
      err => {
        rethrowIfBudget(err);
        return false;
      },
    );
  }
  // A directory Git no longer knows, or one already removed from disk: clean it and prune its registration.
  if (fs.existsSync(target)) {
    beforeDeleteDir();
    await fs.promises.rm(target, { recursive: true, force: true, maxRetries: 3 });
    removed = false;
  }
  if (!removed) {
    await git(['worktree', 'prune']).catch(rethrowIfBudget);
  }
}
