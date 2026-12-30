/**
 * Which servers work, and whether a recorded process still runs.
 *
 * @remarks
 * The VS Code extension bundles this module, so nothing imported here may load `node:sqlite` (#379).
 *
 * @packageDocumentation
 */

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { getDataDir } from '../paths.js';
import { readBootId } from './host-clock.js';
import { readBoundedFileSync } from '../storage/read.js';
import { ToolError } from '../contracts/error.js';

/**
 * The folder in which 0.8 keeps the session records of a data directory.
 * @param dataDir - The data directory whose sessions are asked for, unless the environment names their folder.
 */
export function getSessionsDir(dataDir = getDataDir()): string {
  const explicit = process.env.coagent8_SESSIONS_DIR || process.env.coagent8_SESSIONS;
  return explicit
    ? explicit.endsWith('.json')
      ? path.join(path.dirname(explicit), 'sessions')
      : explicit
    : path.join(path.resolve(dataDir), 'sessions');
}

/**
 * Tests whether a system process ID is alive and accessible.
 *
 * @param pid - Process ID to check.
 * @returns True if the process exists and responds to signal 0.
 */
export function isProcessAlive(pid?: number | null): boolean {
  if (!pid || !Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** How long a read identity is used again: a waiter asks about the same process twice a second. */
const IDENTITY_CACHE_MS = 30 * 1000;
const identityCache = new Map<number, { at: number; identity: string | null }>();

function readLinuxIdentity(pid: number): string | null {
  // Ticks since boot with the boot's id: unlike a wall-clock time, no clock change moves them.
  const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
  const ticks = stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19];
  const boot = readBootId();
  return ticks && boot ? `${boot}:${ticks}` : null;
}

function readIdentity(pid: number): string | null {
  try {
    if (process.platform === 'linux') return readLinuxIdentity(pid);
    const ran =
      process.platform === 'win32'
        ? spawnSync(
            // System copies by full path: PATH must not choose what runs here.
            path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
            ['-NoProfile', '-NonInteractive', '-Command', `(Get-Process -Id ${pid}).StartTime.ToFileTimeUtc()`],
            { encoding: 'utf8', windowsHide: true, timeout: 5000 },
          )
        : spawnSync('/bin/ps', ['-o', 'lstart=', '-p', String(pid)], {
            encoding: 'utf8',
            timeout: 5000,
            env: { ...process.env, LC_ALL: 'C', TZ: 'UTC' },
          });
    return (ran.status === 0 && ran.stdout.trim()) || null;
  } catch {
    return null;
  }
}

/**
 * What tells one process from a later one with the same PID.
 * @param pid - Process ID.
 * @param fresh - Skips the short cache.
 * @returns An opaque text, or null when the system does not say.
 */
export function processIdentity(pid: number, fresh = false): string | null {
  const cached = identityCache.get(pid);
  // Monotonic: a clock set back must not keep an old answer.
  if (!fresh && cached && performance.now() - cached.at < IDENTITY_CACHE_MS) return cached.identity;
  const identity = readIdentity(pid);
  identityCache.set(pid, { at: performance.now(), identity });
  return identity;
}

let ownIdentity: string | null | undefined;

/**
 * This process's identity, stored beside its PID.
 * @returns The identity, or undefined when the system does not say: the record then holds the PID
 * alone. Read once per server.
 * @remarks The first read can block for seconds (PowerShell on Windows), so call this before taking a
 * storage lock whose critical section may need it (#417).
 */
export function ownProcessIdentity(): string | undefined {
  if (ownIdentity === undefined) ownIdentity = readIdentity(process.pid);
  return ownIdentity ?? undefined;
}

/**
 * Tests whether the process a record names still runs, also when its PID may have been reused.
 *
 * @param pid - The stored process ID.
 * @param identity - Its stored identity; a record without one is judged by the PID.
 * @param read - Reads a process's identity; replaceable by tests.
 * @param stored - The form `identity` was stored in, applied to a read identity before comparing.
 * @returns False when the PID is free or now names another process. When the identity cannot be
 * told, the answer is the PID alone: a record may then look busy, never free by mistake.
 */
export function isRecordedProcessAlive(
  pid: number | null | undefined,
  identity: string | null | undefined,
  read: (pid: number, fresh?: boolean) => string | null = processIdentity,
  stored: (identity: string) => string = current => current,
): boolean {
  if (!isProcessAlive(pid)) return false;
  if (typeof identity !== 'string') return true;
  if (pid === process.pid) return stored(ownProcessIdentity() ?? identity) === identity;
  const matches = (current: string | null) => current !== null && stored(current) === identity;
  if (matches(read(pid!))) return true;
  // A cached answer may be of the PID's previous process: dead is decided on a fresh read only.
  const current = read(pid!, true);
  return current === null || matches(current);
}

/**
 * Tests whether a POSIX process group still has members.
 *
 * @param groupId - Process group ID to check.
 * @returns True if a member exists; always false on Windows, which has no such groups.
 */
export function isProcessGroupAlive(groupId: number): boolean {
  if (process.platform === 'win32' || !Number.isSafeInteger(groupId) || groupId <= 0) return false;
  try {
    process.kill(-groupId, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** Sessions and tasks in the files of 0.8. */
export const FILES_FORMAT = 'files-0.8';
/** Sessions and tasks in the database, also while the data is still on its way there. */
const DATABASE_FORMAT = 'sqlite';

interface ServerActivityRecord {
  pid: number;
  identity: string | null;
  active: number;
  updatedAt: number;
  /**
   * Where the writing server keeps sessions and tasks. A record without it, from an earlier 0.8 server,
   * means {@link FILES_FORMAT}: servers of a later format need not wait for each other while the data is migrated
   * (#379).
   */
  storage: string;
}

let activeServerCalls = 0;
let activeActivityFile: string | null = null;
let exitHookRegistered = false;

function activityDirForDataDir(dataDir = getDataDir()): string {
  return path.join(path.resolve(dataDir), 'activity');
}

/** An identity as a file name holds it; applying it twice changes nothing. */
const identityInName = (identity: string) => identity.replace(/[^A-Za-z0-9._-]/g, '_');

function activityFilePath(dataDir = getDataDir()): string {
  const identity = ownProcessIdentity();
  const safeIdentity = identity ? identityInName(identity) : 'pid';
  return path.join(activityDirForDataDir(dataDir), `${process.pid}-${safeIdentity}.json`);
}

function removeActivityFileSync(): void {
  const file = activeActivityFile;
  activeActivityFile = null;
  if (!file) return;
  try {
    fs.rmSync(file, { force: true });
  } catch {
    // Ignore cleanup errors during shutdown.
  }
}

const RETRYABLE_RENAME_ERRORS = new Set(['EPERM', 'EBUSY']);
const RENAME_BACKOFF_MS = [5, 10, 20, 40];
const SLEEP_BUFFER = new Int32Array(new SharedArrayBuffer(4));

function renameWithRetrySync(temp: string, target: string): void {
  for (let attempt = 0; ; attempt++) {
    try {
      fs.renameSync(temp, target);
      return;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code ?? '';
      if (!RETRYABLE_RENAME_ERRORS.has(code) || attempt >= RENAME_BACKOFF_MS.length) {
        throw err;
      }
      Atomics.wait(SLEEP_BUFFER, 0, 0, RENAME_BACKOFF_MS[attempt]);
    }
  }
}

function syncServerActivityFile(): void {
  if (activeServerCalls <= 0) {
    removeActivityFileSync();
    return;
  }
  const file = activityFilePath();
  if (activeActivityFile && activeActivityFile !== file) {
    removeActivityFileSync();
  }
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const payload: ServerActivityRecord = {
    pid: process.pid,
    identity: ownProcessIdentity() ?? null,
    active: activeServerCalls,
    updatedAt: Date.now(),
    storage: DATABASE_FORMAT,
  };
  const temp = `${file}.${process.pid}.${Math.random().toString(36).slice(2, 10)}.tmp`;
  try {
    fs.writeFileSync(temp, JSON.stringify(payload) + '\n', { mode: 0o600 });
    renameWithRetrySync(temp, file);
    activeActivityFile = file;
  } finally {
    try {
      fs.rmSync(temp, { force: true });
    } catch {
      // Ignore temp cleanup failure.
    }
  }
  if (!exitHookRegistered) {
    exitHookRegistered = true;
    process.once('exit', removeActivityFileSync);
  }
}

/**
 * Records an admitted server tool call or background task in `<dataDir>/activity/<pid>-<identity>.json`.
 *
 * @param options - `required` for a call that can start a turn: work the file does not show could be
 * cut off by a runtime switch. Otherwise a failed write is ignored.
 * @returns Idempotent completion callback that decrements the active counter and deletes the file at zero.
 * @throws `PROCESS_ERROR` when `required` and the file cannot be written; nothing stays counted.
 */
export function beginServerActivity(options: { required?: boolean } = {}): () => void {
  let finished = false;
  const end = () => {
    if (finished) return;
    finished = true;
    activeServerCalls = Math.max(0, activeServerCalls - 1);
    try {
      syncServerActivityFile();
    } catch {
      // Best-effort cleanup.
    }
  };
  activeServerCalls += 1;
  try {
    syncServerActivityFile();
  } catch (cause) {
    if (options.required) {
      end();
      throw new ToolError(
        'PROCESS_ERROR',
        `The activity file in ${activityDirForDataDir()} cannot be written (${(cause as NodeJS.ErrnoException).code ?? 'unknown error'}), so no turn was started.`,
        { cause },
      );
    }
  }
  return end;
}

/** Waits between the tries of a read, 35 ms in total: a file is refused only briefly while it is replaced. */
const READ_BACKOFF_MS = [5, 10, 20];

const isMissing = (err: unknown) => (err as NodeJS.ErrnoException).code === 'ENOENT';

/** Runs `read` again for a short time while it fails, except with `ENOENT`. Throws its last error. */
function readWithRetrySync<T>(read: () => T): T {
  for (let attempt = 0; ; attempt++) {
    try {
      return read();
    } catch (err) {
      if (isMissing(err) || attempt >= READ_BACKOFF_MS.length) throw err;
    }
    Atomics.wait(SLEEP_BUFFER, 0, 0, READ_BACKOFF_MS[attempt]);
  }
}

type ActivityRead = { pid: number; identity: string | null; active: number; storage: string } | 'gone' | 'unreadable';

function readActivityRecord(file: string): ActivityRead {
  try {
    return readWithRetrySync(() => {
      const rec = JSON.parse(readBoundedFileSync(file, 4096)) as Partial<Record<keyof ServerActivityRecord, unknown>> | null;
      if (typeof rec?.pid !== 'number' || typeof rec.active !== 'number' || !Number.isFinite(rec.active)) {
        throw new Error('Not an activity record.');
      }
      const identity = typeof rec.identity === 'string' ? rec.identity : null;
      return { pid: rec.pid, identity, active: rec.active, storage: typeof rec.storage === 'string' ? rec.storage : FILES_FORMAT };
    });
  } catch (err) {
    return isMissing(err) ? 'gone' : 'unreadable';
  }
}

/** The names in an activity folder; none when there is no folder. Any other failure says nothing about work (#464). */
function listActivityFolder(dir: string): string[] {
  try {
    return readWithRetrySync(() => fs.readdirSync(dir));
  } catch (cause) {
    if (isMissing(cause)) return [];
    throw new ToolError(
      'PROCESS_ERROR',
      `The activity folder ${dir} cannot be read (${(cause as NodeJS.ErrnoException).code ?? 'unknown error'}), so CoAgent8 cannot tell whether a server works. Check the permissions of the folder and close the programs that hold it.`,
      { cause },
    );
  }
}

/** Whether the server an activity file is named after still runs; `pid` as the identity means none was read. */
function isNamedServerAlive(name: string): boolean {
  const named = /^(\d+)-(.+)\.json$/.exec(name);
  if (!named) return false;
  const identity = named[2] === 'pid' ? null : named[2];
  return isRecordedProcessAlive(Number(named[1]), identity, processIdentity, identityInName);
}

/**
 * The live servers of a data directory with active tool calls or background tasks. One whose record cannot
 * be read counts while the process in the name of the file lives: nothing else is known of its work (#379).
 */
function* activeServers(dataDir: string): Generator<{ pid: number; storage: string }> {
  const dir = activityDirForDataDir(dataDir);
  // A writer's `*.tmp` is not a record yet: the file it replaces, if any, still stands.
  for (const name of listActivityFolder(dir)) {
    if (!name.endsWith('.json')) continue;
    const record = readActivityRecord(path.join(dir, name));
    if (record === 'gone') continue;
    if (record === 'unreadable') {
      if (isNamedServerAlive(name)) yield { pid: Number.parseInt(name, 10), storage: FILES_FORMAT };
    } else if (record.active > 0 && isRecordedProcessAlive(record.pid, record.identity)) {
      yield { pid: record.pid, storage: record.storage };
    }
  }
}

/** How far the clock may move between a write and the reading of the uptime without a file looking older than the boot. */
const BOOT_MARGIN_MS = 60_000;

/**
 * Whether the server a record names works now, told without starting a program: its PID lives and the data
 * directory holds its activity file.
 *
 * @remarks Where the system names a process's start in a file (Linux) the identity is compared as well. Elsewhere
 * a file written before the boot does not count, since PIDs are reused after it. Within one boot, a file that a
 * killed server left counts while another process has its PID.
 * @param identity - The recorded identity; without one any file of the PID counts.
 * @param bootedAt - When the host started, in epoch milliseconds.
 * @returns False when the PID is free or no activity file is this server's.
 * @throws ToolError `PROCESS_ERROR` when the activity folder cannot be read.
 */
export function isListedServerAlive(
  dataDir: string,
  pid: number,
  identity: string | null | undefined,
  bootedAt = Date.now() - os.uptime() * 1000,
): boolean {
  if (!isProcessAlive(pid)) return false;
  if (process.platform === 'linux' && !isRecordedProcessAlive(pid, identity)) return false;
  const dir = activityDirForDataDir(dataDir);
  const own = identity ? `${pid}-${identityInName(identity)}.json` : undefined;
  return listActivityFolder(dir)
    .filter(name => (own ? name === own : name.startsWith(`${pid}-`) && name.endsWith('.json')))
    .some(name => {
      const written = fs.statSync(path.join(dir, name), { throwIfNoEntry: false })?.mtimeMs;
      return written !== undefined && written >= bootedAt - BOOT_MARGIN_MS;
    });
}

/**
 * Checks whether any live server process in `dataDir` has active tool calls or background tasks
 * recorded in `<dataDir>/activity`.
 *
 * @param dataDir - CoAgent8 data directory to inspect; defaults to {@link getDataDir}.
 * @returns True when at least one activity record reports `active > 0` for a live process, or cannot
 * be read while the process its name gives lives: this check reads no other record of that work (#379).
 * @throws ToolError `PROCESS_ERROR` that names the folder and the system's code when the folder exists and
 * cannot be listed: the answer is then not known (#464).
 */
export function hasActiveServerCalls(dataDir = getDataDir()): boolean {
  return !activeServers(dataDir).next().done;
}

/**
 * The process of another server of `dataDir` that works now, or undefined when there is none.
 * @param format - Leaves out the servers that keep sessions and tasks in another one.
 * @throws ToolError `PROCESS_ERROR` that names the folder and the system's code when the folder exists and
 * cannot be listed: the answer is then not known (#464).
 */
export function otherActiveServer(dataDir: string, format?: string): number | undefined {
  for (const { pid, storage } of activeServers(dataDir)) if (pid !== process.pid && (format ?? storage) === storage) return pid;
  return undefined;
}
