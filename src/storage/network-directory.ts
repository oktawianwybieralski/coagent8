/**
 * Detection of directories that another machine or kernel can share.
 *
 * @remarks
 * A write-ahead log needs memory shared by all processes that use the database, so it "does not
 * work over a network filesystem" (https://www.sqlite.org/wal.html).
 *
 * @packageDocumentation
 */

import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import type { StorageWait } from './lock.js';

/**
 * Linux file system types (`include/uapi/linux/magic.h`, v6.12). 9p is how WSL mounts Windows drives.
 * FUSE is absent: one number stands for local drives (NTFS, encrypted folders) and remote ones (sshfs).
 */
const LINUX_NETWORK_TYPES: ReadonlyMap<number, string> = new Map([
  [0x6969, 'NFS'],
  [0x517b, 'SMB'],
  [0xff534d42, 'CIFS'],
  [0xfe534d42, 'SMB2'],
  [0x01021997, '9p'],
  [0x5346414f, 'AFS'],
  [0x6b414653, 'AFS'],
  [0x00c36400, 'Ceph'],
  [0x73757245, 'Coda'],
  [0x564c, 'NCP'],
]);

/**
 * Finds the network file system of a directory in the output of macOS `mount`.
 * @param mounts - Lines of the form `<source> on <mount point> (<type>, <flag>, ...)`; the flag
 * `local` marks a local file system (`prmount` in Apple's `diskdev_cmds`, `mount.c`).
 * @param directory - Canonical path of the directory.
 * @returns The type of its file system, or null when that is local or not listed.
 */
export function macNetworkType(mounts: string, directory: string): string | null {
  let best: { point: string; flags: string[] } | null = null;
  for (const line of mounts.split('\n')) {
    const match = /^.*? on (\/.*) \(([^()]*)\)$/.exec(line);
    if (!match) continue;
    const [, point, flags] = match;
    const inside = directory === point || directory.startsWith(point.endsWith('/') ? point : `${point}/`);
    // A later mount on the same point covers the earlier one.
    if (inside && (!best || point.length >= best.point.length)) best = { point, flags: flags.split(', ') };
  }
  return best && !best.flags.includes('local') ? best.flags[0] : null;
}

/** Longest wait for `mount`, which only prints what the kernel already knows. */
const MOUNT_TIMEOUT_MS = 5000;

/** The mounted file systems could not be listed, so it is unknown whether the directory is local. */
export class MountListError extends Error {}

/**
 * Lists the mounted file systems of macOS.
 * @param wait - Bounds of the call that needs the list.
 * @param command - The program to run and its arguments.
 * @returns The output of the program.
 * @throws The errors of `wait` when it ended first, otherwise {@link MountListError}.
 */
export async function listMounts(wait: StorageWait, [file, ...args]: readonly string[] = ['/sbin/mount']): Promise<string> {
  // A timeout of 0 refuses to wait for other processes, not to do the work of the first attempt.
  const timeout = wait.timeoutMs === 0 ? MOUNT_TIMEOUT_MS : Math.max(1, Math.min(MOUNT_TIMEOUT_MS, Math.ceil(wait.remainingMs())));
  try {
    return (await promisify(execFile)(file, args, { timeout, signal: wait.signal ?? undefined, windowsHide: true })).stdout;
  } catch (cause) {
    wait.throwIfCancelled();
    if (wait.timeoutMs > 0 && wait.remainingMs() <= 0) throw wait.expired();
    throw new MountListError(`${file} did not list the mounted file systems`, { cause });
  }
}

/**
 * Names the network file system a directory is on.
 * @param directory - An existing directory.
 * @param wait - Bounds of the call that needs the answer.
 * @returns A short name for an error text, or null when no network file system was recognized.
 * @throws The file system error when the directory cannot be read, or the errors of {@link listMounts}.
 */
export async function networkFilesystem(directory: string, wait: StorageWait): Promise<string | null> {
  // On Windows the canonical path of a mapped network drive is its UNC path.
  const canonical = await fs.realpath(directory);
  if (process.platform === 'win32') return path.parse(canonical).root.startsWith('\\\\') ? 'UNC path' : null;
  if (process.platform === 'darwin') {
    // The type numbers of macOS are assigned at run time, and Node.js does not expose the names.
    return macNetworkType(await listMounts(wait), canonical);
  }
  return LINUX_NETWORK_TYPES.get((await fs.statfs(canonical)).type >>> 0) ?? null;
}
