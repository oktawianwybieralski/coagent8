/**
 * The reviewed state as a separate work tree (#213): a reviewer runs its commands in a copy of
 * exactly what it reviews, not in the user's work tree.
 *
 * @remarks
 * Uncommitted changes become a commit built from a temporary index (a copy of the user's index
 * plus every untracked, non-ignored file within the review bounds); staged changes become a
 * commit of the index alone; committed scopes use their target revision. Each review gets its
 * own ref (`refs/coagent8/review/<key>-<id>`) and its own directory under the temporary snapshot
 * root (`c8wt`), checked out detached without hooks, preceded by an ownership marker
 * (`<snapshot root>/<name>.owner` JSON with `pid`, `token`, and workspace key, written first and
 * removed last), and created locked with `CoAgent8 review snapshot, pid <pid>, token <token>`
 * (falling back to add-then-lock only when Git rejects `--reason` on `worktree add`) so
 * repository cleanup hooks and `git worktree prune` skip active snapshots (#287, #290). An in-memory
 * set tracks active tokens of this process; ownership is decided by `.owner` markers rather than
 * Git lock reasons or registry state, and leftover cleanup walks this workspace's `.owner` markers
 * (skipping cleanup only if `<gitCommonDir>/worktrees/` itself is unreadable as a whole). A short
 * file lock per Git repository serializes only worktree registration, leftover cleanup and Git
 * unregistration so concurrent reviews of the same workspace run independently; fallback directory
 * removal runs off the repository lock and races against the remaining monotonic teardown allowance,
 * letting slow removals finish in the background while keeping `.owner` until the directory is gone.
 * At the start of a review, allocations of this workspace whose `.owner` marker names a dead PID
 * or an inactive token of this process have their Git registration and ref removed under the lock,
 * then their directory and marker removed off-lock (stopping before disk deletion on cancellation
 * or timeout, and never running `git worktree prune`). Unmarked entries are never touched. A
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

interface OwnerMarker {
  pid: number;
  token: string;
  workspaceKey: string;
}

function ownerMarkerPath(target: string): string {
  return `${target}.owner`;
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
      return { pid: parsed.pid, token: parsed.token, workspaceKey: parsed.workspaceKey };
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
  cleaningInBackground?: boolean;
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
    let handedOffToBackground = false;
    try {
      if (state.created) {
        handedOffToBackground = await cleanUp(workspace, state.lockPath, state.target, state.ref, state.token, state.gitCommonDir, context);
      }
    } finally {
      if (!handedOffToBackground && !state.cleaningInBackground) {
        activeSnapshotTokens.delete(state.token);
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
        handedOffToBackground = await cleanUp(workspace, state.lockPath, state.target, state.ref, state.token, state.gitCommonDir, context);
      }
    } finally {
      if (!handedOffToBackground) activeSnapshotTokens.delete(state.token);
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
  await cleanLeftovers(workspace, git, gitCommonDir, state.lockPath, key, context);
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
  let cleanupAfterLock: (() => Promise<void>) | undefined;
  try {
    await withWorktreeLock(state.lockPath, context, async () => {
      if (
        preferredTarget &&
        (fs.existsSync(preferredTarget) ||
          fs.existsSync(ownerMarkerPath(preferredTarget)) ||
          isRegisteredWorktree(gitCommonDir, preferredTarget))
      ) {
        state.target = snapshotPath(workspace);
        state.ref = snapshotRef(path.basename(state.target));
        fallbackWarning =
          'The previous session snapshot directory is in use by another review; ran in a fresh snapshot directory, so native session resume may start fresh.';
      }
      activeSnapshotTokens.add(state.token);
      fs.writeFileSync(ownerMarkerPath(state.target), JSON.stringify({ pid: process.pid, token: state.token, workspaceKey: key }));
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
        // Unregister the failed allocation while still holding the creation lock; delete any
        // leftover directory after the lock is released, keeping the token/marker until gone.
        const cleanup = createCleanupContext(workspace, context, 'teardown');
        let reservedForPostLock = false;
        if (cleanup.remainingMs() > 0) {
          const unregistered = await unregisterWorktree(cleanup.git, state.target, state.ref, state.token, state.gitCommonDir, () =>
            cleanup.assertTimeLeft('snapshot cleanup'),
          ).catch(() => false);
          if (unregistered) {
            reservedForPostLock = true;
            cleanupAfterLock = async () => {
              state.cleaningInBackground = await finishDirectoryRemoval(state.target, cleanup, state.token);
            };
          }
        }
        if (!reservedForPostLock) activeSnapshotTokens.delete(state.token);
        state.created = false;
        throw err;
      }
    });
  } catch (err) {
    if (cleanupAfterLock) await cleanupAfterLock();
    throw err;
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

/** Whether Git rejected `--reason` on `git worktree add` (Git older than 2.36). */
function isWorktreeAddReasonUnsupported(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  const msg = err.message;
  if (/unknown option\b[^\n]*\breason\b/i.test(msg)) return true;
  return /\bgit worktree add\b/i.test(msg) && !/--reason\b/i.test(msg);
}

interface WorktreeRegistryEntry {
  adminDir: string;
  adminName: string;
  wtPath?: string;
}

interface WorktreeRegistry {
  readable: boolean;
  entries: WorktreeRegistryEntry[];
}

/**
 * Reads `<gitCommonDir>/worktrees/` entries (`gitdir` when present), avoiding `git worktree list`
 * output bounds. Marks `readable` false only when `<gitCommonDir>/worktrees/` itself cannot be
 * read for a reason other than `ENOENT`.
 */
function readWorktreeRegistry(gitCommonDir: string): WorktreeRegistry {
  const worktreesDir = path.join(gitCommonDir, 'worktrees');
  let items: fs.Dirent[];
  try {
    items = fs.readdirSync(worktreesDir, { withFileTypes: true });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return { readable: true, entries: [] };
    }
    return { readable: false, entries: [] };
  }
  const entries: WorktreeRegistryEntry[] = [];
  for (const item of items) {
    const adminDir = path.join(worktreesDir, item.name);
    let isDir = item.isDirectory();
    if (!isDir && item.isSymbolicLink()) {
      try {
        isDir = fs.statSync(adminDir).isDirectory();
      } catch {
        isDir = false;
      }
    }
    if (!isDir) continue;
    let wtPath: string | undefined;
    try {
      const rawGitdir = fs.readFileSync(path.join(adminDir, 'gitdir'), 'utf8').trim();
      if (rawGitdir) wtPath = path.dirname(path.resolve(adminDir, rawGitdir));
    } catch {
      /* Missing or unreadable gitdir (e.g. interrupted registration): matched by adminDir name when reclaimed. */
    }
    entries.push({ adminDir, adminName: item.name, wtPath });
  }
  return { readable: true, entries };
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

/** Whether `target` appears in `<gitCommonDir>/worktrees/` (fails closed if the directory is unreadable). */
function isRegisteredWorktree(gitCommonDir: string, target: string): boolean {
  const registry = readWorktreeRegistry(gitCommonDir);
  if (!registry.readable) return true;
  const targetCanonical = canonicalPath(target);
  const name = path.basename(target);
  return registry.entries.some(entry => (entry.wtPath ? canonicalPath(entry.wtPath) === targetCanonical : entry.adminName === name));
}

/**
 * Reclaims allocations of this workspace whose `.owner` marker names a dead PID or an inactive
 * token of this process, regardless of what state Git left the worktree in. Skips cleanup only if
 * `<gitCommonDir>/worktrees/` is unreadable as a whole; unmarked entries are never touched.
 * Under the lock, only Git registration and ref are removed; any remaining directory deletion runs
 * off-lock, bounded by remaining time with ownership reserved until background completion.
 */
async function cleanLeftovers(
  workspace: string,
  git: (args: string[]) => Promise<string>,
  gitCommonDir: string,
  lockPath: string,
  key: string,
  context: BackendReadContext | undefined,
): Promise<void> {
  const budgetSignal = context?.phase === 'teardown' ? context.budget?.teardownSignal : context?.budget?.executionSignal;
  const effectiveSignal = combineSignals(context?.abortSignal, budgetSignal);
  const assertBeforeDelete = () => assertNotExpired(effectiveSignal, context, 'Snapshot leftover cleanup');
  const leftoverCleanup = createCleanupContext(workspace, context, 'execution');
  const pendingRemovals: Array<{ target: string; token: string }> = [];
  await withWorktreeLock(lockPath, context, async () => {
    const registry = readWorktreeRegistry(gitCommonDir);
    if (!registry.readable) return;
    const root = snapshotRoot();
    if (!fs.existsSync(root)) return;
    let items: fs.Dirent[];
    try {
      items = fs.readdirSync(root, { withFileTypes: true });
    } catch {
      return;
    }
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
      const target = path.join(root, name);
      await unregisterWorktree(git, target, snapshotRef(name), owner.token, gitCommonDir, assertBeforeDelete, registry.entries);
      if (fs.existsSync(target)) {
        const reclaimToken = crypto.randomBytes(6).toString('hex');
        activeSnapshotTokens.add(reclaimToken);
        try {
          fs.writeFileSync(markerPath, JSON.stringify({ pid: process.pid, token: reclaimToken, workspaceKey: key }));
        } catch (err) {
          activeSnapshotTokens.delete(reclaimToken);
          throw err;
        }
        pendingRemovals.push({ target, token: reclaimToken });
      } else {
        assertBeforeDelete();
        await fs.promises.rm(markerPath, { force: true });
      }
    }
  });
  if (pendingRemovals.length > 0) {
    await Promise.all(pendingRemovals.map(item => finishDirectoryRemoval(item.target, leftoverCleanup, item.token, effectiveSignal)));
    assertBeforeDelete();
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
  assertTimeLeft(phase: string): void;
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
  const startedAtMs = performance.now();
  const deadlineMs = startedAtMs + allowanceMs;
  const remainingMs = (): number => {
    const perfLeft = Math.ceil(Math.max(0, deadlineMs - performance.now()));
    if (context?.budget) {
      return Math.min(perfLeft, Math.max(0, reviewGitTimeout({ budget: context.budget, phase })));
    }
    return perfLeft;
  };
  const assertTimeLeft = (label: string): void => {
    if (remainingMs() <= 0) {
      throw new ToolError('TIMEOUT', `Teardown deadline expired during ${label}.`);
    }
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
  return { remainingMs, git, assertTimeLeft };
}

/**
 * Unregisters `target` and deletes `ref` while holding the repository worktree lock (removing only
 * this allocation's own admin directory under `<gitCommonDir>/worktrees/`, never `git worktree prune`).
 * Directory removal runs afterward outside the lock.
 */
async function unregisterWorktree(
  git: (args: string[]) => Promise<string>,
  target: string,
  ref: string,
  token: string,
  gitCommonDir: string | undefined,
  beforeDelete: () => void,
  registryEntries?: readonly WorktreeRegistryEntry[],
): Promise<boolean> {
  const marker = readOwnerMarker(ownerMarkerPath(target));
  if (marker && marker.token !== token) return false;
  const rethrowIfBudget = (err: unknown) => {
    if (err instanceof ToolError) throw err;
  };
  const entries = registryEntries ?? (gitCommonDir ? readWorktreeRegistry(gitCommonDir).entries : []);
  const targetCanonical = canonicalPath(target);
  const name = path.basename(target);
  const knownByGit = entries.filter(entry => entry.wtPath && canonicalPath(entry.wtPath) === targetCanonical);
  const interruptedAdmins = entries.filter(entry => !entry.wtPath && entry.adminName === name);

  if (knownByGit.length > 0 || !gitCommonDir) {
    await git(['worktree', 'unlock', target]).catch(rethrowIfBudget);
    if (fs.existsSync(target)) {
      await git(['worktree', 'remove', '--force', '--force', target]).catch(rethrowIfBudget);
    }
  }
  for (const entry of [...knownByGit, ...interruptedAdmins]) {
    if (fs.existsSync(entry.adminDir)) {
      beforeDelete();
      await fs.promises.rm(entry.adminDir, { recursive: true, force: true, maxRetries: 3 });
    }
  }
  await git(['update-ref', '-d', ref]).catch(rethrowIfBudget);
  return true;
}

/**
 * Deletes any remaining directory off the repository lock, racing against remaining time; keeps
 * `.owner` and `activeToken` until the background removal finishes (success or failure). Returns
 * true when ownership of `activeToken` was handled or handed off to the background task.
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
 * Removes the snapshot's ref, registration and work tree under one monotonic cleanup deadline
 * bounded by the call's remaining teardown allowance; deletes any leftover directory after
 * releasing the repository lock and keeps `token` + `.owner` until removal completes. Returns
 * true when `token` removal was handled or handed off to a background removal task.
 */
async function cleanUp(
  workspace: string,
  lockPath: string,
  target: string,
  ref: string,
  token: string,
  gitCommonDir: string | undefined,
  context: BackendReadContext | undefined,
): Promise<boolean> {
  const cleanup = createCleanupContext(workspace, context, 'teardown');
  const allowanceMs = cleanup.remainingMs();
  if (allowanceMs <= 0) return false;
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
  let unregistered = false;
  try {
    fs.mkdirSync(path.dirname(lockPath), { recursive: true });
    unregistered = await withFileLock(
      lockPath,
      () => unregisterWorktree(cleanup.git, target, ref, token, gitCommonDir, () => cleanup.assertTimeLeft('snapshot cleanup')),
      { timeoutMs: allowanceMs, abortSignal: lockSignal },
    );
  } catch {
    // Lock could not be taken in time, teardown expired, or unregistration failed; leave the
    // marker and snapshot for a later review's leftover cleanup instead of blocking past teardown.
  } finally {
    clearTimeout(lockTimer);
  }
  if (!unregistered) return false;
  return finishDirectoryRemoval(target, cleanup, token);
}
