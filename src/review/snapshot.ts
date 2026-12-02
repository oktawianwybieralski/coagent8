/**
 * The reviewed state as a separate repository copy (#213): a reviewer runs its commands in a
 * lightweight clone of exactly what it reviews, not in the user's work tree.
 *
 * @remarks
 * Uncommitted changes become a commit built from a temporary index (a copy of the user's index
 * plus every untracked, non-ignored file within the review bounds); staged changes become a
 * commit of the index alone; committed scopes use their target revision. Each review allocates its
 * own directory (`<key>-<id>`) under the short temporary snapshot root (`c8wt`), preceded by an
 * exclusive ownership marker (`<snapshot root>/<name>.owner` JSON with `pid`, `token`,
 * `workspaceKey`, `createdAt`, `headSha`, and optional `baseSha`) and an exclusive directory
 * creation (`fs.mkdirSync` without `recursive`), keeping active tokens of this process in memory
 * until cleanup finishes (#287, #290). Materialization clones the user's repository with
 * `git clone --shared --no-checkout --template=<empty>` (stripping repository-local Git routing
 * environment variables such as `GIT_DIR` and `GIT_INDEX_FILE` and verifying the copy's own git
 * directory), copies `info/attributes` and effective checkout/attribute settings (`core.autocrlf`,
 * `core.eol`, `core.symlinks`, `core.ignorecase`, `core.attributesFile`, and
 * `core.longpaths=true`), checks attributes in the clone before checkout so no checkout filter
 * (such as Git LFS) can run, and runs `git -c core.hooksPath=<empty> checkout --detach <commit>`.
 * Replace objects (`GIT_NO_REPLACE_OBJECTS=1` / `--no-replace-objects`) are disabled across
 * collection, materialization, verification, and reviewer commands so source and copy always see
 * identical commits and patches. Short-lived pin refs in the user's repository
 * (`refs/coagent8/review/<name>/head` and, when a base exists, `refs/coagent8/review/<name>/base`)
 * are created create-only (`update-ref --no-deref <ref> <sha> ""`) and deleted with their expected
 * SHA (`update-ref --no-deref -d <ref> <sha>`). Cleanup deletes pin refs, then the created
 * directory, then the marker within one monotonic teardown deadline, continuing slow directory
 * removals in the background while keeping the active token and marker until done. Leftover
 * cleanup atomically claims stale `.owner` / `.reclaim-*` files by rename before revalidating and
 * removing them, and removes a legacy registered worktree at `<root>/<key>` only when verified
 * clean, detached, and matching `refs/coagent8/review/<key>` (removing a lone unreferenced legacy
 * ref idempotently).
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
  isolatedCopyGitEnv,
  reviewGitEnv,
  reviewGitTimeout,
  runGit,
  type GitScopeInfo,
} from '../workspace/git.js';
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
  /** SHA-256 of `<copy>/.git/info/attributes` at materialization, or `null` when absent. */
  infoAttributesDigest?: string | null;
}

/** Options controlling snapshot allocation for a review call. */
export interface ReviewSnapshotOptions {
  /** Preferred snapshot directory name (`<key>-<id>` or legacy `<key>`) from an earlier turn of the same session. */
  preferredName?: string;
  /** Whether this review continues an existing session; without `preferredName`, reuses the legacy `<key>` directory. */
  followUp?: boolean;
}

function fileSha256(file: string): string | null {
  try {
    return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
  } catch {
    return null;
  }
}

/**
 * Why a snapshot no longer shows the reviewed state after a turn, if it does not: its HEAD moved
 * off the reviewed commit, index flags were set, a tracked file changed, or `.gitattributes` /
 * `info/attributes` was added or modified. Ordinary new untracked files (such as test or build
 * outputs) and ignored files do not count.
 * @param snapshot - The snapshot the reviewer ran in.
 * @param context - The call's read context.
 * @returns The reason, or undefined when the snapshot is as it was made.
 */
export async function snapshotChanged(snapshot: ReviewSnapshot, context?: BackendReadContext): Promise<string | undefined> {
  const copyEnv = isolatedCopyGitEnv();
  const git = (args: string[]) => runGit(args, snapshot.path, context, reviewGitTimeout(context), undefined, undefined, copyEnv);
  const head = (await git(['rev-parse', '--verify', 'HEAD^{commit}'])).trim();
  if (head !== snapshot.commit) return 'The reviewer moved the snapshot off the reviewed commit';
  // Index flags would hide an edit from status: a snapshot is made without any, so one is a change.
  const flags = await git(['ls-files', '-v', '-z']);
  if (flags.split('\0').some(entry => /^[a-zS] /.test(entry))) return 'The reviewer set index flags in the snapshot of the reviewed state';
  const status = await git(['status', '--porcelain=v1', '-z', '--untracked-files=no', '--ignore-submodules=none']);
  if (status.length > 0) return 'The reviewer changed files in the snapshot of the reviewed state';
  // An untracked or ignored `.gitattributes`, or a modified `info/attributes`, alters how Git reads the patch.
  const untrackedAttrs = await git(['ls-files', '--others', '-z', '--', ':(top,glob)**/.gitattributes']);
  if (untrackedAttrs.length > 0) return 'The reviewer changed attributes in the snapshot of the reviewed state';
  const gitDir = (await git(['rev-parse', '--git-dir'])).trim();
  const currentInfoDigest = fileSha256(path.resolve(snapshot.path, gitDir, 'info', 'attributes'));
  const expectedInfoDigest = snapshot.infoAttributesDigest === undefined ? null : snapshot.infoAttributesDigest;
  if (currentInfoDigest !== expectedInfoDigest) return 'The reviewer changed attributes in the snapshot of the reviewed state';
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
  headSha?: string;
  baseSha?: string;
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
      return {
        pid: parsed.pid,
        token: parsed.token,
        workspaceKey: parsed.workspaceKey,
        ...(typeof parsed.createdAt === 'string' ? { createdAt: parsed.createdAt } : {}),
        ...(typeof parsed.headSha === 'string' && /^[0-9a-f]{40,64}$/i.test(parsed.headSha) ? { headSha: parsed.headSha } : {}),
        ...(typeof parsed.baseSha === 'string' && /^[0-9a-f]{40,64}$/i.test(parsed.baseSha) ? { baseSha: parsed.baseSha } : {}),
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
  markerPath: string;
  headRef: string;
  baseRef?: string;
  headSha?: string;
  baseSha?: string;
  token: string;
  allocated: boolean;
  dirCreated: boolean;
}

async function releaseAllocated(workspace: string, state: SnapshotState, context: BackendReadContext | undefined): Promise<void> {
  let handedOffToBackground = false;
  const allocatedToken = state.token;
  try {
    if (state.allocated) {
      handedOffToBackground = await cleanUp(workspace, state, context);
    }
  } finally {
    state.allocated = false;
    if (handedOffToBackground) {
      state.token = '';
    } else if (allocatedToken) {
      activeSnapshotTokens.delete(allocatedToken);
      state.token = '';
    }
  }
}

async function runInSnapshot<T>(
  info: GitScopeInfo,
  workspace: string,
  context: BackendReadContext | undefined,
  fn: (snapshot: ReviewSnapshot | undefined, skipped?: string) => Promise<T>,
  options?: ReviewSnapshotOptions,
): Promise<T> {
  const git = (args: string[], env?: NodeJS.ProcessEnv, cwd = workspace) =>
    runGit(args, cwd, context, reviewGitTimeout(context), undefined, undefined, reviewGitEnv(env));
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
    markerPath: '',
    headRef: '',
    token: '',
    allocated: false,
    dirCreated: false,
  };
  let snapshot: ReviewSnapshot | undefined;
  let skipped: string | undefined;
  try {
    const made = await materialize(info, workspace, git, copyGit, list, key, context, state, preferredName);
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
  copyGit: (args: string[], cwd: string) => Promise<string>,
  list: (args: string[]) => Promise<string>,
  key: string,
  context: BackendReadContext | undefined,
  state: SnapshotState,
  preferredName: string | undefined,
): Promise<ReviewSnapshot | string> {
  const revision = targetRevision(info);
  const none = Promise.resolve('');
  const ignoreMissing = (err: unknown) => {
    if (err instanceof ToolError) throw err;
    return '';
  };
  // Independent reads at once: each Git start costs time, on Windows most of all.
  const [where, untracked, head, targetCommit, systemAttributes, globalAttributes, checkoutConfigRaw, attributesFileRaw] =
    await Promise.all([
      git(['rev-parse', '--show-toplevel', '--git-dir', '--git-common-dir', '--show-prefix', '--git-path', 'info/attributes']),
      info.type === 'uncommitted' ? list(['ls-files', '--others', '--exclude-standard', '-z', '--', ':(top)']) : none,
      revision ? none : git(['rev-parse', '--verify', '--quiet', 'HEAD^{commit}']).catch(ignoreMissing),
      revision ? git(['rev-parse', '--verify', `${revision}^{commit}`]) : none,
      // Where Git itself reads system and global attributes, whatever this installation configured.
      git(['var', 'GIT_ATTR_SYSTEM']),
      git(['var', 'GIT_ATTR_GLOBAL']),
      git(['config', '--get-regexp', '-z', CHECKOUT_CONFIG_PATTERN]).catch(ignoreMissing),
      git(['config', '--path', '--get', 'core.attributesFile']).catch(ignoreMissing),
    ]);
  const [topLevelLine = '', gitDirLine = '', gitCommonDirLine = '', prefixLine = '', infoAttributesLine = ''] = where.split(/\r?\n/);
  const topLevel = path.resolve(workspace, topLevelLine.trim());
  const gitDir = path.resolve(workspace, gitDirLine.trim());
  const gitCommonDir = path.resolve(workspace, gitCommonDirLine.trim() || gitDirLine.trim());
  // Remove crashed-server leftovers and any legacy registered worktree before checking filters or allocating.
  await cleanLeftovers(workspace, git, copyGit, gitCommonDir, key, context);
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

  let legacyRefBlocksKey = false;
  if (preferredName === key) {
    const existingLegacyRef = (
      await git(['rev-parse', '--verify', '--quiet', `${SNAPSHOT_REF_PREFIX}${key}^{commit}`]).catch(ignoreMissing)
    ).trim();
    legacyRefBlocksKey = existingLegacyRef.length > 0;
  }

  let fallbackWarning: string | undefined;
  const tryAllocate = (candidateName: string): boolean => {
    const target = path.join(snapshotRoot(), candidateName);
    const markerPath = ownerMarkerPath(target);
    const token = crypto.randomBytes(6).toString('hex');
    activeSnapshotTokens.add(token);
    try {
      fs.writeFileSync(
        markerPath,
        JSON.stringify({
          pid: process.pid,
          token,
          workspaceKey: key,
          createdAt: new Date().toISOString(),
          headSha: commit,
          ...(info.base ? { baseSha: info.base } : {}),
        }),
        { flag: 'wx' },
      );
    } catch (err) {
      activeSnapshotTokens.delete(token);
      if ((err as NodeJS.ErrnoException).code === 'EEXIST') return false;
      throw err;
    }
    try {
      // Exclusive directory creation: never adopt or later delete a directory created outside CoAgent8.
      fs.mkdirSync(target);
    } catch (err) {
      fs.rmSync(markerPath, { force: true });
      activeSnapshotTokens.delete(token);
      if ((err as NodeJS.ErrnoException).code === 'EEXIST') return false;
      throw err;
    }
    state.name = candidateName;
    state.target = target;
    state.markerPath = markerPath;
    state.headRef = snapshotHeadRef(candidateName);
    state.baseRef = info.base ? snapshotBaseRef(candidateName) : undefined;
    state.token = token;
    state.allocated = true;
    state.dirCreated = true;
    return true;
  };

  if (preferredName && (legacyRefBlocksKey || !tryAllocate(preferredName))) {
    fallbackWarning =
      'The previous session snapshot directory is in use by another review; ran in a fresh snapshot directory, so native session resume may start fresh.';
  }
  for (let attempt = 0; !state.allocated && attempt < 8; attempt++) {
    tryAllocate(`${key}-${crypto.randomBytes(4).toString('hex')}`);
  }
  if (!state.allocated) {
    throw new Error('could not allocate a fresh snapshot directory');
  }

  // Pin reviewed commits create-only in the user's repository so GC cannot prune borrowed objects.
  await git(['update-ref', '--no-deref', state.headRef, commit, '']);
  state.headSha = commit;
  if (state.baseRef && info.base) {
    await git(['update-ref', '--no-deref', state.baseRef, info.base, '']);
    state.baseSha = info.base;
  }

  const emptyDir = path.join(snapshotRoot(), 'no-hooks');
  fs.mkdirSync(emptyDir, { recursive: true });
  const checkoutSettings = parseCheckoutConfig(checkoutConfigRaw);
  const resolvedAttrFile = attributesFileRaw.trim();
  if (resolvedAttrFile) {
    checkoutSettings.set(
      'core.attributesfile',
      path.isAbsolute(resolvedAttrFile) ? resolvedAttrFile : path.resolve(topLevel, resolvedAttrFile),
    );
  }
  checkoutSettings.set('core.longpaths', 'true');
  const configArgs = [...checkoutSettings.entries()].flatMap(([setting, value]) => ['-c', `${setting}=${value}`]);
  await copyGit(
    ['clone', '--shared', '--no-checkout', `--template=${emptyDir}`, ...configArgs, '--', topLevel, state.target],
    snapshotRoot(),
  );

  // Verify the copy uses its own `.git` directory before modifying config, attributes, or checking out.
  const cloneGitDirRaw = (await copyGit(['rev-parse', '--git-dir'], state.target)).trim();
  const cloneGitDir = path.resolve(state.target, cloneGitDirRaw);
  if (canonicalPath(cloneGitDir) !== canonicalPath(path.join(state.target, '.git'))) {
    throw new Error('snapshot clone did not resolve its own git directory');
  }

  const sourceInfoAttributes = infoAttributesLine.trim() ? path.resolve(workspace, infoAttributesLine.trim()) : '';
  const cloneInfoAttributes = path.join(cloneGitDir, 'info', 'attributes');
  if (sourceInfoAttributes && fs.statSync(sourceInfoAttributes, { throwIfNoEntry: false })?.isFile()) {
    fs.mkdirSync(path.dirname(cloneInfoAttributes), { recursive: true });
    fs.copyFileSync(sourceInfoAttributes, cloneInfoAttributes);
  }
  const infoAttributesDigest = fileSha256(cloneInfoAttributes);

  // Check filters against the exact attribute sources the clone will use before checkout runs.
  const [cloneSystemAttributes, cloneGlobalAttributes, cloneCommittedFilter] = await Promise.all([
    copyGit(['var', 'GIT_ATTR_SYSTEM'], state.target),
    copyGit(['var', 'GIT_ATTR_GLOBAL'], state.target),
    copyGit(['grep', '-l', '-I', '-e', 'filter=', commit, '--', ':(top,glob)**/.gitattributes'], state.target).catch((err: unknown) => {
      if ((err as Error).message === 'Git exited with code 1') return '';
      throw err;
    }),
  ]);
  if (
    Boolean(cloneCommittedFilter.trim()) ||
    hasFilterAttribute([cloneInfoAttributes, cloneSystemAttributes, cloneGlobalAttributes], state.target)
  ) {
    return 'the repository names a checkout filter (such as Git LFS) in its attributes';
  }

  await copyGit(['-c', `core.hooksPath=${emptyDir}`, 'checkout', '--detach', commit], state.target);

  // A revision without the workspace's subdirectory has no place to run in.
  if (prefix && !fs.statSync(path.join(state.target, prefix), { throwIfNoEntry: false })?.isDirectory()) {
    throw new Error('the reviewed revision has no such subdirectory');
  }
  return {
    path: state.target,
    cwd: prefix ? path.join(state.target, prefix) : state.target,
    commit,
    infoAttributesDigest,
    ...(fallbackWarning ? { fallbackWarning } : {}),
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
  if ((await Promise.all(searches)).some(found => found.trim())) return true;
  return hasFilterAttribute(attributeFiles, workspace);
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

interface WorktreeEntry {
  path: string;
  head?: string;
  detached: boolean;
}

function parseWorktreeList(raw: string): WorktreeEntry[] {
  const entries: WorktreeEntry[] = [];
  for (const stanza of raw.split('\0\0')) {
    const fields = stanza.split('\0').filter(Boolean);
    const wtField = fields.find(f => f.startsWith('worktree '));
    if (!wtField) continue;
    const headField = fields.find(f => f.startsWith('HEAD '));
    entries.push({
      path: wtField.slice('worktree '.length),
      head: headField?.slice('HEAD '.length),
      detached: fields.includes('detached'),
    });
  }
  return entries;
}

/**
 * Removes the legacy registered worktree (`<root>/<key>`) once only when ownership is verified
 * (`refs/coagent8/review/<key>` exists and matches its detached, clean HEAD), and removes a lone
 * unreferenced legacy ref idempotently so `<key>/head` is not blocked by a ref D/F conflict.
 */
async function removeLegacyRegisteredWorktree(
  git: (args: string[]) => Promise<string>,
  copyGit: (args: string[], cwd: string) => Promise<string>,
  gitCommonDir: string,
  key: string,
  beforeDelete: () => void,
): Promise<void> {
  const legacyRef = `${SNAPSHOT_REF_PREFIX}${key}`;
  const legacyRefSha = (
    await git(['rev-parse', '--verify', '--quiet', `${legacyRef}^{commit}`]).catch((err: unknown) => {
      if (err instanceof ToolError) throw err;
      return '';
    })
  ).trim();
  const worktreesDir = path.join(gitCommonDir, 'worktrees');
  let hasWorktrees = false;
  try {
    hasWorktrees = fs.readdirSync(worktreesDir).length > 0;
  } catch {
    hasWorktrees = false;
  }
  if (!hasWorktrees && !legacyRefSha) return;

  const legacyTarget = path.join(snapshotRoot(), key);
  const legacyCanonical = canonicalPath(legacyTarget);
  const worktrees = parseWorktreeList(await git(['worktree', 'list', '--porcelain', '-z']));
  const legacyEntry = worktrees.find(entry => canonicalPath(entry.path) === legacyCanonical);
  const rethrowIfToolError = (err: unknown) => {
    if (err instanceof ToolError) throw err;
  };

  if (legacyEntry) {
    if (!legacyRefSha || !legacyEntry.detached || legacyEntry.head !== legacyRefSha || fs.existsSync(ownerMarkerPath(legacyTarget))) {
      return;
    }
    if (fs.existsSync(legacyTarget)) {
      let ownGitDir = '';
      let ownHead = '';
      let status = 'dirty';
      try {
        ownGitDir = (await copyGit(['rev-parse', '--git-dir'], legacyTarget)).trim();
        ownHead = (await copyGit(['rev-parse', '--verify', 'HEAD^{commit}'], legacyTarget)).trim();
        status = await copyGit(['status', '--porcelain=v1', '-z', '--untracked-files=all', '--ignore-submodules=none'], legacyTarget);
      } catch (err) {
        if (err instanceof ToolError) throw err;
        return;
      }
      const resolvedGitDir = canonicalPath(path.resolve(legacyTarget, ownGitDir));
      const worktreesCanonical = canonicalPath(worktreesDir);
      if (!resolvedGitDir.startsWith(worktreesCanonical + path.sep) || ownHead !== legacyRefSha || status.length > 0) {
        return;
      }
    }
    beforeDelete();
    await git(['worktree', 'remove', '--force', '--force', legacyTarget]).catch(rethrowIfToolError);
    beforeDelete();
    await git(['update-ref', '--no-deref', '-d', legacyRef, legacyRefSha]).catch(rethrowIfToolError);
    return;
  }

  // Interrupted legacy cleanup can leave the old ref after the worktree is gone; remove it if unreferenced.
  if (legacyRefSha && !worktrees.some(entry => entry.head === legacyRefSha)) {
    beforeDelete();
    await git(['update-ref', '--no-deref', '-d', legacyRef, legacyRefSha]).catch(rethrowIfToolError);
  }
}

/** Deletes a pin ref only if its current commit matches `expectedSha` (or resolves cleanly when `expectedSha` is absent). */
async function deletePinnedRef(git: (args: string[]) => Promise<string>, ref: string, expectedSha?: string): Promise<void> {
  if (expectedSha) {
    try {
      await git(['update-ref', '--no-deref', '-d', ref, expectedSha]);
    } catch (err) {
      if (err instanceof ToolError) throw err;
      // Missing ref or a ref moved by another actor is left alone rather than forcing deletion.
    }
    return;
  }
  const current = (
    await git(['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]).catch((err: unknown) => {
      if (err instanceof ToolError) throw err;
      return '';
    })
  ).trim();
  if (!current) return;
  await git(['update-ref', '--no-deref', '-d', ref, current]);
}

function parseLeftoverEntryName(fileName: string): { name: string; reclaimerPid?: number; reclaimerToken?: string } | null {
  if (fileName.endsWith('.owner')) {
    return { name: fileName.slice(0, -'.owner'.length) };
  }
  const reclaimMatch = /^(.+)\.reclaim-(\d+)-([a-zA-Z0-9_-]+)$/.exec(fileName);
  if (!reclaimMatch) return null;
  return { name: reclaimMatch[1]!, reclaimerPid: Number(reclaimMatch[2]), reclaimerToken: reclaimMatch[3] };
}

/**
 * Reclaims allocations of this workspace whose `.owner` (or abandoned `.reclaim-*`) marker names a
 * dead PID or an inactive token of this process by atomically renaming the marker to an exclusive
 * claim file and revalidating before deleting pin refs, directory, and claim file.
 */
async function cleanLeftovers(
  workspace: string,
  git: (args: string[]) => Promise<string>,
  copyGit: (args: string[], cwd: string) => Promise<string>,
  gitCommonDir: string,
  key: string,
  context: BackendReadContext | undefined,
): Promise<void> {
  const budgetSignal = context?.phase === 'teardown' ? context.budget?.teardownSignal : context?.budget?.executionSignal;
  const effectiveSignal = combineSignals(context?.abortSignal, budgetSignal);
  const assertBeforeDelete = () => assertNotExpired(effectiveSignal, context, 'Snapshot leftover cleanup');
  await removeLegacyRegisteredWorktree(git, copyGit, gitCommonDir, key, assertBeforeDelete);

  const root = snapshotRoot();
  let items: fs.Dirent[];
  try {
    items = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    return;
  }

  const unhandedTokens = new Set<string>();
  const claimed: Array<{ name: string; target: string; claimPath: string; token: string; owner: OwnerMarker }> = [];
  try {
    for (const item of items) {
      if (!item.isFile()) continue;
      const parsedEntry = parseLeftoverEntryName(item.name);
      if (!parsedEntry || !isWorkspaceSnapshotName(parsedEntry.name, key)) continue;
      const entryPath = path.join(root, item.name);
      const owner = readOwnerMarker(entryPath);
      if (!owner || owner.workspaceKey !== key) continue;
      const holderPid = parsedEntry.reclaimerPid ?? owner.pid;
      const holderToken = parsedEntry.reclaimerToken ?? owner.token;
      if (holderPid === process.pid) {
        if (activeSnapshotTokens.has(holderToken)) continue;
      } else if (isProcessAlive(holderPid)) {
        continue;
      }
      assertBeforeDelete();
      const reclaimToken = crypto.randomBytes(6).toString('hex');
      const claimPath = path.join(root, `${parsedEntry.name}.reclaim-${process.pid}-${reclaimToken}`);
      activeSnapshotTokens.add(reclaimToken);
      unhandedTokens.add(reclaimToken);
      try {
        fs.renameSync(entryPath, claimPath);
      } catch (err) {
        activeSnapshotTokens.delete(reclaimToken);
        unhandedTokens.delete(reclaimToken);
        const code = (err as NodeJS.ErrnoException).code;
        if (code === 'ENOENT' || code === 'EPERM' || code === 'EACCES') continue;
        throw err;
      }
      const revalidated = readOwnerMarker(claimPath);
      if (
        !revalidated ||
        revalidated.workspaceKey !== key ||
        (revalidated.pid === process.pid ? activeSnapshotTokens.has(revalidated.token) : isProcessAlive(revalidated.pid))
      ) {
        activeSnapshotTokens.delete(reclaimToken);
        unhandedTokens.delete(reclaimToken);
        continue;
      }
      claimed.push({
        name: parsedEntry.name,
        target: path.join(root, parsedEntry.name),
        claimPath,
        token: reclaimToken,
        owner: revalidated,
      });
    }
    if (claimed.length === 0) return;

    const leftoverCleanup = createCleanupContext(workspace, context, 'execution');
    const pendingRemovals: Array<{ target: string; claimPath: string; token: string }> = [];
    for (const item of claimed) {
      let refsDeleted = false;
      try {
        assertBeforeDelete();
        let expectedHeadSha = item.owner.headSha;
        if (!expectedHeadSha && fs.existsSync(path.join(item.target, '.git'))) {
          expectedHeadSha = (await copyGit(['rev-parse', '--verify', '--quiet', 'HEAD^{commit}'], item.target).catch(() => '')).trim();
        }
        await deletePinnedRef(git, snapshotHeadRef(item.name), expectedHeadSha);
        assertBeforeDelete();
        if (item.owner.baseSha || !item.owner.headSha) {
          await deletePinnedRef(git, snapshotBaseRef(item.name), item.owner.baseSha);
        }
        refsDeleted = true;
      } catch (err) {
        if (err instanceof ToolError) throw err;
      }
      if (!refsDeleted) continue;
      assertBeforeDelete();
      if (fs.existsSync(item.target)) {
        pendingRemovals.push({ target: item.target, claimPath: item.claimPath, token: item.token });
      } else {
        await fs.promises.rm(item.claimPath, { force: true });
        activeSnapshotTokens.delete(item.token);
        unhandedTokens.delete(item.token);
      }
    }
    if (pendingRemovals.length > 0) {
      await Promise.all(
        pendingRemovals.map(item => {
          unhandedTokens.delete(item.token);
          return finishDirectoryRemoval(item.target, leftoverCleanup, item.token, effectiveSignal, item.claimPath);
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
      return runGit(args, workspace, ctx, left, undefined, undefined, reviewGitEnv());
    }
    return runGit(args, workspace, null, left, undefined, undefined, reviewGitEnv());
  };
  return { remainingMs, git };
}

/**
 * Deletes `target` and then `markerPath`, racing against remaining time; keeps `markerPath`
 * and `activeToken` until background removal finishes (success or failure). Returns true when
 * ownership of `activeToken` was handled or handed off to the background task.
 */
async function finishDirectoryRemoval(
  target: string,
  cleanup: CleanupContext,
  activeToken?: string,
  abortSignal?: AbortSignal | null,
  markerPath = ownerMarkerPath(target),
): Promise<boolean> {
  if (abortSignal?.aborted || cleanup.remainingMs() <= 0) {
    if (activeToken) activeSnapshotTokens.delete(activeToken);
    return false;
  }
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
 * Removes the snapshot's pin refs, created directory, and `.owner` marker under one monotonic
 * cleanup deadline bounded by the call's remaining teardown allowance; keeps `token` and `.owner`
 * until background removal completes. Returns true when `token` removal was handled or handed off.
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
  } catch {
    // Teardown expired or ref deletion failed; leave marker and snapshot for a later review's leftover cleanup.
    return false;
  }
  if (!state.dirCreated) {
    await fs.promises.rm(state.markerPath, { force: true }).catch(() => undefined);
    return false;
  }
  return finishDirectoryRemoval(state.target, cleanup, state.token, undefined, state.markerPath);
}
