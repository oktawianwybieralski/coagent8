/**
 * File and data directory path resolution (`EXEC-001-T03a`).
 *
 * @remarks
 * ## Precedence and Freshness
 * - Data directory resolution honors `coagent8_DIR` environment variable over
 *   default home directory path (`~/.coagent8`).
 * - Custom overrides are captured in configuration snapshots to explain
 *   custom environments and legacy tool registration paths.
 * - Workspace choice and canonical workspace identity moved to `src/workspace/` (SIMPLIFY-001 S1).
 *
 * @packageDocumentation
 */

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * Resolves the root data directory for CoAgent8 state, caches, and default configuration.
 *
 * @param env - The environment whose `coagent8_DIR` names the directory.
 * @param home - The home folder that holds the default one.
 * @returns Absolute canonical path to the active CoAgent8 data directory.
 */
export function getDataDir(env: NodeJS.ProcessEnv = process.env, home?: string): string {
  return path.resolve(env.coagent8_DIR || path.join(home ?? os.homedir(), '.coagent8'));
}

/**
 * Replaces a leading `~` with the home folder: printed paths show it so, and no shell replaces it inside quotes.
 *
 * @returns The path; one without a leading `~` as it was given.
 */
export function expandHome(value: string): string {
  return value.replace(/^~(?=$|[\\/])/, () => os.homedir());
}

/** What stands at the place of a `--data-dir` flag. */
export interface DataDirArgument {
  /** The directory with a leading `~` expanded; undefined when none follows, also when another flag does. */
  value: string | undefined;
  /** The index of the last argument that belongs to the flag. */
  end: number;
}

/**
 * Reads `--data-dir <dir>` or `--data-dir=<dir>` at a place of the arguments of a command.
 *
 * @returns Nothing when another argument stands there.
 */
export function readDataDirArgument(args: readonly string[], index: number): DataDirArgument | undefined {
  const match = /^--data-dir(?:=(.*))?$/s.exec(args[index]!);
  if (!match) return undefined;
  const inline = match[1];
  const end = inline === undefined ? index + 1 : index;
  const given = inline ?? args[end];
  return { value: given && (inline || !given.startsWith('--')) ? expandHome(given) : undefined, end };
}

/**
 * Resolves the agy profile directory CoAgent8 owns: on Windows agy turns, their recovery and
 * resume, and the profile check before them get it as `USERPROFILE`, so agy loads none of the
 * user's own MCP servers and plugins (#224).
 *
 * @returns Absolute path to `<data directory>/agy-profile`; the directory may not exist yet.
 */
export function getAgyProfileDir(): string {
  return path.join(getDataDir(), 'agy-profile');
}

const RUNTIME_PATH_SYMBOL = Symbol.for('coagent8.runtimePath');

/**
 * Resolves the active runtime script or bundle path executing CoAgent8.
 *
 * @remarks
 * When launched in-process through the stable runtime launcher (`~/.coagent8/runtime/current/index.cjs`),
 * `require.main.filename` points at the launcher; the launcher sets `Symbol.for('coagent8.runtimePath')`
 * so child commands such as `wait` and diagnostics preserve the resolved immutable `<sha256>/index.cjs` path.
 *
 * @returns Absolute normalized path to the running entrypoint file.
 */
export function getRuntimePath(): string {
  const resolved = (globalThis as Record<symbol, unknown>)[RUNTIME_PATH_SYMBOL];
  if (typeof resolved === 'string' && resolved.length > 0) {
    return path.resolve(resolved);
  }
  if (require.main?.filename) {
    return path.resolve(require.main.filename);
  }
  if (process.argv[1]) {
    return path.resolve(process.argv[1]);
  }
  return path.resolve(__filename);
}

const MAX_RUNTIME_HASH_BYTES = 16 * 1024 * 1024;

/** Label reported by diagnostics when the running bundle changed on disk before its digest was computed (#295). */
export const RUNTIME_BUILD_REPLACED_LABEL = 'build replaced on disk; restart to see';

interface RuntimeStatSnapshot {
  size: number;
  mtimeMs: number;
  ctimeMs: number;
  birthtimeMs?: number;
}

function readRuntimeStat(runtimePath: string): RuntimeStatSnapshot | undefined {
  try {
    const stat = fs.statSync(runtimePath);
    if (!stat.isFile() || stat.size > MAX_RUNTIME_HASH_BYTES) return undefined;
    return {
      size: stat.size,
      mtimeMs: stat.mtimeMs,
      ctimeMs: stat.ctimeMs,
      ...(Number.isFinite(stat.birthtimeMs) && stat.birthtimeMs > 0 ? { birthtimeMs: stat.birthtimeMs } : {}),
    };
  } catch {
    return undefined;
  }
}

function computeRuntimeBuildDigest(runtimePath: string): string | undefined {
  try {
    const stat = fs.statSync(runtimePath);
    if (!stat.isFile() || stat.size > MAX_RUNTIME_HASH_BYTES) return undefined;
    return createHash('sha256').update(fs.readFileSync(runtimePath)).digest('hex').slice(0, 8);
  } catch {
    return undefined;
  }
}

const runtimeBuildDigestCache = new Map<string, string | undefined>();
let startupRuntimePath = getRuntimePath();
let startupRuntimeStat = readRuntimeStat(startupRuntimePath);

/**
 * Resets the startup runtime stat snapshot and digest cache for tests that simulate
 * a different running bundle path or replacement lifecycle.
 *
 * @param runtimePath - Runtime entrypoint path to snapshot; defaults to {@link getRuntimePath}.
 */
export function resetRuntimeBuildTrackingForTest(runtimePath = getRuntimePath()): void {
  startupRuntimePath = path.resolve(runtimePath);
  startupRuntimeStat = readRuntimeStat(startupRuntimePath);
  runtimeBuildDigestCache.clear();
}

/**
 * Returns the short SHA-256 digest (first 8 hex characters) of the running runtime file,
 * computed lazily on first use and cached. If the startup bundle's size or mtime changed
 * on disk before the digest was computed, returns {@link RUNTIME_BUILD_REPLACED_LABEL}
 * instead of hashing the replacement file (#295).
 *
 * @param runtimePath - Path to the runtime entrypoint; defaults to {@link getRuntimePath}.
 */
export function getRuntimeBuildDigest(runtimePath?: string): string | undefined {
  const target = runtimePath ? path.resolve(runtimePath) : getRuntimePath();
  if (runtimeBuildDigestCache.has(target)) return runtimeBuildDigestCache.get(target);
  if (target === startupRuntimePath && startupRuntimeStat) {
    const current = readRuntimeStat(target);
    if (
      !current ||
      current.size !== startupRuntimeStat.size ||
      current.mtimeMs !== startupRuntimeStat.mtimeMs ||
      current.ctimeMs !== startupRuntimeStat.ctimeMs ||
      current.birthtimeMs !== startupRuntimeStat.birthtimeMs
    ) {
      runtimeBuildDigestCache.set(target, RUNTIME_BUILD_REPLACED_LABEL);
      return RUNTIME_BUILD_REPLACED_LABEL;
    }
  }
  const digest = computeRuntimeBuildDigest(target);
  runtimeBuildDigestCache.set(target, digest);
  return digest;
}

// Compatibility re-exports for workspace functions and types
export { resolveWorkspacePath, type WorkspaceSource, type ResolvedWorkspace, chooseWorkspace } from './workspace/workspace.js';
