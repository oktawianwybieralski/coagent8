/**
 * Non-blocking detection of paths in the `task` of a review that are missing from the reviewer's copy (#333).
 *
 * @remarks
 * Inspects path-like tokens lazily via async metadata probes under one short overall deadline
 * (never reading file contents), skips `.env` files and paths already in the reviewed diff, guards
 * against Windows UNC/device paths, symlinks/junctions and unallowed drives before following links,
 * warns on up to three missing files as written (redacted). An error or the timeout names no file it left
 * unchecked; files found before a timeout are still named.
 *
 * @packageDocumentation
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { redactPublicContent } from '../security/redaction.js';

/** Maximum number of distinct path-like candidates checked per review call. */
export const MAX_INSTRUCTION_PATH_CANDIDATES = 50;

/** Maximum character length of a single path-like candidate after stripping wrappers. */
export const MAX_INSTRUCTION_PATH_LENGTH = 512;

/** Maximum number of missing paths named in a single warning. */
export const MAX_WARNED_INSTRUCTION_PATHS = 3;

/** Default overall wall-clock deadline in milliseconds for all instruction-path probes. */
export const INSTRUCTION_PATHS_TIMEOUT_MS = 1000;

const MAX_RAW_TOKEN_LENGTH = MAX_INSTRUCTION_PATH_LENGTH + 64;
/** Parsing is synchronous, so the text it reads and the wrapper layers it removes per word are bounded. */
const MAX_SCANNED_CHARS = 64 * 1024;
const MAX_WRAPPER_LAYERS = 8;
const BRACKET_PAIRS: ReadonlyArray<readonly [string, string]> = [
  ['(', ')'],
  ['[', ']'],
  ['{', '}'],
  ['<', '>'],
];
const URL_PATTERN = /^(?:[A-Za-z][A-Za-z0-9+.-]+:\/\/|(?:mailto|data|tel|urn|javascript):)/i;
const LINE_SUFFIX_PATTERN = /(?::L?\d+(?:[:-]L?\d+){0,3})$/;
const EXTENSION_PATTERN = /\.(?=[A-Za-z0-9]{1,16}$)(?=.*[A-Za-z])[A-Za-z0-9]+$/;
const WINDOWS_DRIVE_PATTERN = /^([A-Za-z]):[\\/]/;

/** Asynchronous metadata probe interface used for host and snapshot checks. */
export interface InstructionPathProbe {
  /** Returns file stats for an existing path, or null when missing (`ENOENT` / `ENOTDIR`). */
  stat(targetPath: string): Promise<{ isFile(): boolean } | null>;
  /** Returns link-preserving stats, or null when missing (`ENOENT` / `ENOTDIR`). */
  lstat?(targetPath: string): Promise<{ isSymbolicLink(): boolean } | null>;
  /** Resolves the canonical real path of an existing path. */
  realpath(targetPath: string): Promise<string>;
}

/** Context used by {@link resolveSafeCandidatePaths} to resolve and guard host probe paths. */
export interface CandidateResolutionContext {
  /** Workspace directory where relative instruction paths are resolved. */
  workspaceCwd: string;
  /** User home directory used to expand `~/` and `~\` prefixes. */
  homeDir: string;
  /** Allowed lowercase Windows drive letters (for example `'c'`). */
  allowedDrives?: ReadonlySet<string>;
  /** Target platform (`process.platform` by default). */
  platform?: NodeJS.Platform;
}

/** Options for {@link findMissingInstructionPaths} and {@link warnMissingInstructionPaths}. */
export interface MissingInstructionPathsOptions {
  /** Snapshot repository root (`ReviewSnapshot.path`), or undefined when running in the workspace. */
  snapshotRoot?: string;
  /** Source repository top-level directory matching `snapshotRoot`; defaults to `workspaceCwd`. */
  repoRoot?: string;
  /** Repository-relative paths in the reviewed diff; missing files listed here do not warn. */
  reviewedPaths?: Iterable<string>;
  /** Overall wall-clock deadline in milliseconds (defaults to {@link INSTRUCTION_PATHS_TIMEOUT_MS}). */
  timeoutMs?: number;
  /** Optional filesystem probe implementation (for deterministic testing). */
  probe?: InstructionPathProbe;
}

async function statOrNull(fn: (target: string) => Promise<fs.Stats>, targetPath: string): Promise<fs.Stats | null> {
  try {
    return await fn(targetPath);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return null;
    throw err;
  }
}

const DEFAULT_PROBE: Required<InstructionPathProbe> = {
  stat: targetPath => statOrNull(fs.promises.stat, targetPath),
  lstat: targetPath => statOrNull(fs.promises.lstat, targetPath),
  realpath: targetPath => fs.promises.realpath(targetPath),
};

const foldCase = (value: string, platform: NodeJS.Platform = process.platform) => (platform === 'win32' ? value.toLowerCase() : value);
const windowsDriveLetter = (filePath: string) => WINDOWS_DRIVE_PATTERN.exec(filePath)?.[1].toLowerCase() ?? null;

function isEnvFile(filePath: string): boolean {
  const base = path.posix.basename(filePath.replace(/\\/g, '/')).toLowerCase();
  return base === '.env' || base.startsWith('.env.');
}

function isInsideDirectory(canonTarget: string, canonRoot: string, pathApi: typeof path = path): boolean {
  const relative = pathApi.relative(canonRoot, canonTarget);
  return relative !== '' && relative !== '..' && !relative.startsWith(`..${pathApi.sep}`) && !pathApi.isAbsolute(relative);
}

function normalizeCandidate(raw: string): string {
  let value = raw;
  for (let layer = 0; layer < MAX_WRAPPER_LAYERS; layer++) {
    const before = value;
    value = value.replace(/[.,;!?]+$/, '');
    if (value.endsWith(':') && !/^[A-Za-z]:$/.test(value)) value = value.slice(0, -1);
    if (!value) return '';

    if (value.startsWith('[') && value.endsWith(')')) {
      const split = value.indexOf('](');
      if (split > 0 && !value.slice(1, split).includes(']')) value = value.slice(split + 2, -1);
    }

    value = value.replace(/^["'`*]+|["'`*]+$/g, '');
    for (const [open, close] of BRACKET_PAIRS) {
      if (value.startsWith(open) && value.endsWith(close)) value = value.slice(1, -1);
      else if (value.startsWith(open) && !value.includes(close)) value = value.slice(1);
      else if (value.endsWith(close) && !value.includes(open)) value = value.slice(0, -1);
    }
    if (!value || URL_PATTERN.test(value)) return '';

    const lineMatch = LINE_SUFFIX_PATTERN.exec(value);
    if (lineMatch && lineMatch.index > 0) value = value.slice(0, lineMatch.index);

    if (value === before) break;
  }
  return value;
}

/**
 * Lazily extracts bounded, deduplicated path-like words from the `task` of a review without
 * splitting large inputs into an unbounded array or normalizing oversized words.
 *
 * @param instructions - The `task` of the review.
 * @returns Up to {@link MAX_INSTRUCTION_PATH_CANDIDATES} normalized path-like candidates.
 */
export function extractInstructionPathCandidates(instructions: string): string[] {
  if (!instructions) return [];
  const candidates: string[] = [];
  const seen = new Set<string>();
  const text = instructions.slice(0, MAX_SCANNED_CHARS);
  const wordPattern = /\S+/g;
  let match: RegExpExecArray | null;
  while ((match = wordPattern.exec(text)) !== null) {
    if (match[0].length > MAX_RAW_TOKEN_LENGTH) continue;
    const candidate = normalizeCandidate(match[0]);
    if (!candidate || candidate.length > MAX_INSTRUCTION_PATH_LENGTH || /^[./\\]+$/.test(candidate)) continue;
    if (!candidate.includes('/') && !candidate.includes('\\') && !EXTENSION_PATTERN.test(candidate)) continue;
    if (seen.has(candidate)) continue;
    seen.add(candidate);
    candidates.push(candidate);
    if (candidates.length >= MAX_INSTRUCTION_PATH_CANDIDATES) break;
  }
  return candidates;
}

/**
 * Checks whether a resolved absolute path is safe to probe with `stat`, rejecting NUL bytes,
 * Windows UNC/device paths after resolution, and Windows drives outside `allowedDrives`.
 *
 * @param resolvedPath - Absolute path returned by `path.resolve`.
 * @param allowedDrives - Allowed lowercase Windows drive letters; omitted allows any local drive.
 * @param platform - Target platform (`process.platform` by default).
 * @returns `true` when probing `resolvedPath` cannot trigger UNC/device or unallowed-drive I/O.
 */
export function isSafeProbePath(
  resolvedPath: string,
  allowedDrives?: ReadonlySet<string>,
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (!resolvedPath || resolvedPath.includes('\0')) return false;
  if (platform !== 'win32') return true;
  if (resolvedPath.startsWith('\\\\') || resolvedPath.startsWith('//')) return false;
  const drive = windowsDriveLetter(resolvedPath);
  return Boolean(drive && (!allowedDrives || allowedDrives.has(drive)));
}

/**
 * Resolves a normalized candidate token to host paths safe to probe with `stat`, enforcing
 * {@link isSafeProbePath} immediately after `path.resolve`.
 *
 * @param candidate - Normalized path-like token.
 * @param context - Workspace, home directory, allowed Windows drives and target platform.
 * @returns Zero or more resolved absolute paths safe to probe.
 */
export function resolveSafeCandidatePaths(candidate: string, context: CandidateResolutionContext): string[] {
  if (!candidate || candidate.includes('\0')) return [];
  const platform = context.platform ?? process.platform;
  const pathApi = platform === 'win32' ? path.win32 : path.posix;
  const isTilde = candidate.startsWith('~/') || candidate.startsWith('~\\');
  if (!isTilde && platform !== 'win32' && WINDOWS_DRIVE_PATTERN.test(candidate)) return [];

  const base = isTilde ? context.homeDir : context.workspaceCwd;
  const target = isTilde ? candidate.slice(2) : candidate;
  const rawPaths = [pathApi.resolve(base, target)];
  if (platform !== 'win32' && target.includes('\\')) rawPaths.push(pathApi.resolve(base, target.replace(/\\/g, '/')));

  return rawPaths.filter(resolved => isSafeProbePath(resolved, context.allowedDrives, platform));
}

type TimedResult<T> = { timedOut: true } | { timedOut: false; value: T };

function createDeadlineRunner(timeoutMs: number) {
  let expired = timeoutMs <= 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = expired
    ? Promise.resolve<'timeout'>('timeout')
    : new Promise<'timeout'>(resolve => {
        timer = setTimeout(() => {
          expired = true;
          resolve('timeout');
        }, timeoutMs);
        timer.unref?.();
      });

  return {
    async run<T>(op: () => Promise<T>, fallback: T): Promise<TimedResult<T>> {
      if (expired) return { timedOut: true };
      const work = Promise.resolve()
        .then(op)
        .then(
          value => ({ timedOut: false as const, value }),
          () => ({ timedOut: false as const, value: fallback }),
        );
      return Promise.race([work, deadline.then(() => ({ timedOut: true as const }))]);
    },
    dispose() {
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
    },
  };
}

/**
 * On Windows, walks each path component below its deepest containing base (or drive root) with
 * `lstat` so a symbolic link or junction is skipped before any link-following probe runs.
 */
async function checkWindowsComponents(
  targetPath: string,
  bases: readonly string[],
  lstat: NonNullable<InstructionPathProbe['lstat']>,
  runner: ReturnType<typeof createDeadlineRunner>,
): Promise<TimedResult<'ok' | 'missing' | 'skip'>> {
  if (process.platform !== 'win32') return { timedOut: false, value: 'ok' };
  const resolved = path.win32.resolve(targetPath);
  const canonResolved = resolved.toLowerCase();
  let startBase = path.win32.parse(resolved).root;
  for (const base of bases) {
    if (!base) continue;
    const resolvedBase = path.win32.resolve(base);
    if (isInsideDirectory(canonResolved, resolvedBase.toLowerCase(), path.win32) && resolvedBase.length > startBase.length) {
      startBase = resolvedBase;
    }
  }
  let current = startBase;
  for (const segment of path.win32.relative(startBase, resolved).split(path.win32.sep)) {
    if (!segment) continue;
    current = path.win32.join(current, segment);
    const res = await runner.run<'ok' | 'missing' | 'skip'>(async () => {
      const stat = await lstat(current);
      if (!stat) return 'missing';
      return stat.isSymbolicLink() ? 'skip' : 'ok';
    }, 'skip');
    if (res.timedOut || res.value !== 'ok') return res;
  }
  return { timedOut: false, value: 'ok' };
}

/**
 * Asynchronously finds existing regular files named in the `task` of a review that the reviewer will
 * not see in its working copy, bounded by one overall deadline.
 *
 * @param instructions - The `task` of the review.
 * @param workspaceCwd - Original workspace directory.
 * @param options - Snapshot/repository roots, reviewed diff paths, deadline and probe overrides.
 * @returns Deduplicated redacted caller-written paths for missing files.
 */
export async function findMissingInstructionPaths(
  instructions: string,
  workspaceCwd: string,
  options: MissingInstructionPathsOptions = {},
): Promise<string[]> {
  const candidates = extractInstructionPathCandidates(instructions);
  if (candidates.length === 0) return [];

  const probe = options.probe ?? DEFAULT_PROBE;
  const lstat = probe.lstat ?? DEFAULT_PROBE.lstat;
  const runner = createDeadlineRunner(options.timeoutMs ?? INSTRUCTION_PATHS_TIMEOUT_MS);

  try {
    const realWsRes = await runner.run(() => probe.realpath(workspaceCwd), null);
    if (realWsRes.timedOut || !realWsRes.value) return [];
    const realWorkspace = realWsRes.value;
    const canonWorkspace = foldCase(realWorkspace);

    const repoInput = options.repoRoot ?? workspaceCwd;
    const realRepoRes = repoInput === workspaceCwd ? realWsRes : await runner.run(() => probe.realpath(repoInput), null);
    if (realRepoRes.timedOut || !realRepoRes.value) return [];
    const realRepoRoot = realRepoRes.value;
    const canonRepoRoot = foldCase(realRepoRoot);

    let realSnapshot: string | undefined;
    let canonSnapshot: string | undefined;
    if (options.snapshotRoot) {
      const realSnapRes = await runner.run(() => probe.realpath(options.snapshotRoot!), null);
      if (realSnapRes.timedOut || !realSnapRes.value) return [];
      realSnapshot = realSnapRes.value;
      canonSnapshot = foldCase(realSnapshot);
    }

    const hasDistinctSnapshot = Boolean(realSnapshot && canonSnapshot && canonSnapshot !== canonRepoRoot);
    const realCompareRoot = hasDistinctSnapshot ? realRepoRoot : realWorkspace;
    const canonCompareRoot = hasDistinctSnapshot ? canonRepoRoot : canonWorkspace;
    const reviewedSet = new Set(Array.from(options.reviewedPaths ?? [], entry => foldCase(entry.replace(/\\/g, '/'))));

    const homeDir = os.homedir();
    const hostBases = [workspaceCwd, realWorkspace, repoInput, realRepoRoot, homeDir];
    const allowedDrives =
      process.platform === 'win32'
        ? new Set(hostBases.map(p => windowsDriveLetter(path.win32.resolve(p))).filter((d): d is string => Boolean(d)))
        : undefined;
    const resolutionContext: CandidateResolutionContext = { workspaceCwd, homeDir, allowedDrives };

    const missing: string[] = [];
    const seenFiles = new Set<string>();

    for (const candidate of candidates) {
      if (isEnvFile(candidate)) continue;

      let hostPath: string | null = null;
      let timedOut = false;
      for (const resolved of resolveSafeCandidatePaths(candidate, resolutionContext)) {
        const comp = await checkWindowsComponents(resolved, hostBases, lstat, runner);
        if (comp.timedOut) {
          timedOut = true;
          break;
        }
        if (comp.value !== 'ok') continue;
        const statRes = await runner.run(async () => Boolean((await probe.stat(resolved))?.isFile()), false);
        if (statRes.timedOut) {
          timedOut = true;
          break;
        }
        if (statRes.value) {
          hostPath = resolved;
          break;
        }
      }
      if (timedOut) break;
      if (!hostPath) continue;

      const realHostRes = await runner.run(() => probe.realpath(hostPath), null);
      if (realHostRes.timedOut) break;
      if (!realHostRes.value) continue;

      const realHost = realHostRes.value;
      const canonHost = foldCase(realHost);
      if (seenFiles.has(canonHost)) continue;
      seenFiles.add(canonHost);
      if (isEnvFile(realHost)) continue;

      if (isInsideDirectory(canonHost, canonCompareRoot)) {
        if (!hasDistinctSnapshot) continue;
        const relative = path.relative(realCompareRoot, realHost);
        if (reviewedSet.has(foldCase(relative.replace(/\\/g, '/')))) continue;
        const snapTarget = path.join(realSnapshot!, relative);
        const snapComp = await checkWindowsComponents(snapTarget, [realSnapshot!], lstat, runner);
        if (snapComp.timedOut) break;
        if (snapComp.value === 'skip') continue;
        if (snapComp.value === 'missing') {
          missing.push(redactPublicContent(candidate));
          continue;
        }
        const snapRes = await runner.run(async () => {
          try {
            const stat = await probe.stat(snapTarget);
            if (!stat || !stat.isFile()) return 'missing' as const;
            return isInsideDirectory(foldCase(await probe.realpath(snapTarget)), canonSnapshot!)
              ? ('present' as const)
              : ('missing' as const);
          } catch (err) {
            const code = (err as NodeJS.ErrnoException).code;
            return code === 'ENOENT' || code === 'ENOTDIR' ? ('missing' as const) : ('error' as const);
          }
        }, 'error' as const);
        if (snapRes.timedOut) break;
        if (snapRes.value === 'missing') missing.push(redactPublicContent(candidate));
      } else {
        missing.push(redactPublicContent(candidate));
      }
    }

    return missing;
  } finally {
    runner.dispose();
  }
}

/**
 * Formats a non-blocking warning naming at most {@link MAX_WARNED_INSTRUCTION_PATHS} missing files
 * and suggesting that the caller pass their text inline if the reviewer needs it.
 *
 * @param missingPaths - Display paths returned by {@link findMissingInstructionPaths}.
 * @returns Warning text, or undefined when `missingPaths` is empty.
 */
export function formatMissingInstructionPathsWarning(missingPaths: readonly string[]): string | undefined {
  if (missingPaths.length === 0) return undefined;
  const shown = missingPaths.slice(0, MAX_WARNED_INSTRUCTION_PATHS);
  const extra = missingPaths.length - shown.length;
  const suffix = extra > 0 ? ` (and ${extra} more)` : '';
  const noun = missingPaths.length === 1 ? 'a file' : 'files';
  const pronoun = missingPaths.length === 1 ? 'its' : 'their';
  return `The task of this review mentions ${noun} not in the reviewer's copy; if the reviewer needs ${pronoun} content, pass the text inline: ${shown.join(', ')}${suffix}.`;
}

/**
 * Checks the `task` of a review for references to existing regular files absent from the reviewer's
 * copy and returns a non-blocking warning when any are found.
 *
 * @param instructions - The `task` of the review.
 * @param workspaceCwd - Original workspace directory.
 * @param options - Snapshot/repository roots, reviewed diff paths, deadline and probe overrides.
 * @returns Warning text naming at most {@link MAX_WARNED_INSTRUCTION_PATHS} paths, or undefined.
 */
export async function warnMissingInstructionPaths(
  instructions: string,
  workspaceCwd: string,
  options: MissingInstructionPathsOptions = {},
): Promise<string | undefined> {
  return formatMissingInstructionPathsWarning(await findMissingInstructionPaths(instructions, workspaceCwd, options));
}
