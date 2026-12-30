/**
 * Locates the Windows job helper, says why it is unavailable and reads its status line (WINDOWS-001).
 *
 * @packageDocumentation
 */

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { setTimeout as delay } from 'node:timers/promises';
import { ToolError, type ExecutionError, type MonotonicClock } from '../contracts/index.js';

/** Package name that identifies a source checkout of this project. */
const PACKAGE_NAME = 'coagent8';
/** Win32 errors that mean the program does not exist. */
const NOT_FOUND_ERRORS = new Set(['2', '3']);
/** SHA-256 digests per architecture of the helpers in this package; set by `tooling/scripts/build.cjs`. */
declare const __COAGENT8_JOB_HELPER_DIGESTS__: Readonly<Record<string, string>> | undefined;
const PACKAGED_DIGESTS: Readonly<Record<string, string>> =
  typeof __COAGENT8_JOB_HELPER_DIGESTS__ === 'undefined' ? {} : __COAGENT8_JOB_HELPER_DIGESTS__;

/** Whether a directory is a source checkout of this project, which alone holds Cargo output. */
function isSourceCheckout(root: string): boolean {
  try {
    const manifest = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')) as { name?: unknown };
    return manifest.name === PACKAGE_NAME && fs.statSync(path.join(root, 'native', 'coagent8-job', 'Cargo.toml')).isFile();
  } catch {
    return false;
  }
}

/** The source checkout whose `dist` or `src/execution` holds a module, or `undefined`. */
function checkoutRoot(moduleDir: string): string | undefined {
  const parent = path.dirname(moduleDir);
  const root =
    path.basename(moduleDir) === 'dist'
      ? parent
      : path.basename(moduleDir) === 'execution' && path.basename(parent) === 'src'
        ? path.dirname(parent)
        : undefined;
  return root && isSourceCheckout(root) ? root : undefined;
}

/**
 * Finds the helper for a module directory.
 * @remarks Looks beside the bundle (`dist/win32-<arch>/`), where a helper counts only when its
 * SHA-256 digest matches the one embedded in the bundle, then in the Cargo output of a source
 * checkout, which is built from the same checkout. The package root follows from where this code runs, `dist` or `src/execution`, so
 * nothing outside the package is searched: its parent can be `node_modules`, where anyone's
 * executable could lie.
 * @param moduleDir - Directory of the running bundle or source module.
 * @param arch - Processor architecture.
 * @param digests - Expected digests of the packaged helpers per architecture.
 * @returns The helper's path, or `undefined` when this installation has none.
 */
export function locateJobHelper(
  moduleDir: string,
  arch: string = process.arch,
  digests: Readonly<Record<string, string>> = PACKAGED_DIGESTS,
): string | undefined {
  const isFile = (file: string) => fs.statSync(file, { throwIfNoEntry: false })?.isFile() ?? false;
  const packaged = path.join(moduleDir, `win32-${arch}`, 'coagent8-job.exe');
  try {
    if (isFile(packaged)) {
      const digest = createHash('sha256').update(fs.readFileSync(packaged)).digest('hex');
      return digest === digests[arch] ? packaged : undefined;
    }
  } catch (err) {
    // A helper that cannot be read is an unavailable helper, which callers report or refuse.
    if ((err as NodeJS.ErrnoException).code) return undefined;
    throw err;
  }
  const root = checkoutRoot(moduleDir);
  if (!root) return undefined;
  const built = path.join(root, 'native', 'coagent8-job', 'target', 'release', 'coagent8-job.exe');
  return isFile(built) ? built : undefined;
}

/**
 * The job helper of this installation, checked anew for every launch, so a helper changed while
 * the server runs is refused. A change between this check and the spawn remains possible: Node
 * can only start a program by its path.
 * @returns The helper's path, or `undefined` off Windows and when it is not installed or fails
 * its digest check.
 */
export function jobHelperPath(): string | undefined {
  return process.platform === 'win32' ? locateJobHelper(__dirname) : undefined;
}

/**
 * Whether a bundle other than the running one finds a usable helper beside it. The running code's
 * digests do not describe that bundle, and not every program that runs this code embeds any.
 * A helper of the other architecture that the bundle names passes too: telling them apart would
 * rely on how the minifier writes the digests.
 * @param bundle - The bundle file, outside a source checkout.
 * @param arch - Processor architecture.
 * @returns Whether the helper beside it can be read and its SHA-256 digest stands in the bundle.
 */
export function hasUsableJobHelper(bundle: string, arch: string = process.arch): boolean {
  try {
    const helper = fs.readFileSync(path.join(path.dirname(bundle), `win32-${arch}`, 'coagent8-job.exe'));
    return fs.readFileSync(bundle, 'utf8').includes(createHash('sha256').update(helper).digest('hex'));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code) return false;
    throw err;
  }
}

/**
 * The way to get the file back when it cannot be restored, which depends on where the bundle
 * that lacks it lies.
 * @remarks Observed with npm 11.17.0 on Windows (2026-12-28): a global install of the same
 * version writes a deleted file again, a new `npx` run does not. `coagent8 repair` copies the
 * helper beside a runtime copy from the package it runs from, and nothing when that has none.
 */
function jobHelperReinstall(moduleDir: string, pinned?: 'current' | 'dev'): string {
  // A changed packaged file hides the Cargo output, and `npm run build` empties `dist`.
  if (checkoutRoot(moduleDir))
    return 'Otherwise run `cargo build --release` in native/coagent8-job and `npm run build`, then restart the client.';
  const parent = path.dirname(moduleDir);
  // `<home>/.coagent8/runtime/<sha256>`: the copy that setup registers with the clients.
  if (path.basename(parent) === 'runtime' && path.basename(path.dirname(parent)) === '.coagent8') {
    // Repair keeps a pinned copy selected, and without the pin still one that is not older than its package.
    if (pinned) {
      // The published package repairs `current` only: the dev namespace takes a dev build.
      const [newer, namespace, repair] =
        pinned === 'dev'
          ? ['a newer development build', ' --namespace=dev', '`repair` from that build']
          : ['a newer CoAgent8 version', '', '`npx -y coagent8 repair`'];
      return `This runtime copy is pinned, so repair from another build does not reach it: restore the file. With ${newer} you can instead run \`npx -y coagent8 runtime unpin${namespace}\`, then ${repair}.`;
    }
    return 'Otherwise run `npx -y coagent8 repair` and restart the client. If the file is still missing, run `npm install -g coagent8`, then `coagent8 repair`.';
  }
  if (moduleDir.split(path.sep).includes('_npx')) {
    return "Otherwise delete CoAgent8's folder under `_npx` in the npm cache, so that npx downloads it again, and restart the client.";
  }
  return 'Otherwise reinstall CoAgent8 and restart the client.';
}

/**
 * What every message about an unavailable helper says: the cause and what the user can do.
 * @param what - What happened to the file, as far as it is known.
 * @param moduleDir - Directory of the running bundle or source module.
 * @param pinned - The namespace whose pin selects the runtime copy.
 * @returns Whole sentences.
 */
export function jobHelperProblem(what = 'is missing or was changed', moduleDir: string = __dirname, pinned?: 'current' | 'dev'): string {
  return `The Windows job helper coagent8-job.exe ${what}. An antivirus program may have removed or blocked it. Look in its protection history, then restore or allow the file. ${jobHelperReinstall(moduleDir, pinned)}`;
}

/**
 * Refuses a role before its work starts when Windows has no usable helper.
 * @throws `SANDBOX_UNAVAILABLE`.
 */
export function assertJobHelper(role: string): void {
  if (process.platform === 'win32' && !jobHelperPath()) {
    throw new ToolError('SANDBOX_UNAVAILABLE', `${role} cannot run. ${jobHelperProblem()}`);
  }
}

/**
 * Longest wait for a file that goes shortly after its process; what the call has left for teardown
 * can shorten it, also to none. How long an antivirus program takes is not measured.
 */
const RECHECK_MS = 2000;
const RECHECK_POLL_MS = 100;

/**
 * Whether the helper can no longer be located, looking again for a short time.
 * @param allowanceMs - What the call still has for teardown.
 * @param options - The lookup, clock and wait; replaceable by tests.
 * @returns False when the helper is still there after the wait.
 */
export async function jobHelperDisappeared(
  allowanceMs: number,
  options: { locate?: () => string | undefined; clock?: MonotonicClock; sleep?: (ms: number) => Promise<unknown> } = {},
): Promise<boolean> {
  const { locate = jobHelperPath, clock = () => performance.now(), sleep = delay } = options;
  const deadline = clock() + Math.min(RECHECK_MS, Math.max(0, allowanceMs));
  while (locate()) {
    const left = deadline - clock();
    if (left <= 0) return false;
    await sleep(Math.min(RECHECK_POLL_MS, left));
  }
  return true;
}

/**
 * Whether the helper confirmed that the whole process tree has ended.
 * @param text - Everything the helper wrote to its status pipe.
 * @returns True only after its final `ended` line.
 */
export function jobTreeEnded(text: string): boolean {
  return /(?:^|\n)ended\n$/.test(text);
}

/**
 * Reads the helper's status text.
 * @param text - What the helper has written to its status pipe so far.
 * @returns The failure when the helper reports a failed start; otherwise `undefined`,
 * also while the line is incomplete.
 */
export function parseJobStatus(text: string): { code: ExecutionError['code']; message: string } | undefined {
  const match = /^error ([a-z-]+) (\d+)\n/.exec(text);
  if (!match) return undefined;
  const [, stage, win32Code] = match;
  return stage === 'process-create' && NOT_FOUND_ERRORS.has(win32Code)
    ? { code: 'CLI_NOT_FOUND', message: `The CLI program was not found (Windows error ${win32Code}).` }
    : { code: 'PROCESS_ERROR', message: `The job helper could not start the CLI at ${stage} (Windows error ${win32Code}).` };
}
