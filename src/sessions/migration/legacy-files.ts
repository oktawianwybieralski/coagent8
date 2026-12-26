/**
 * Reads of the files that 0.8 keeps state in, and what is reported about them.
 *
 * @remarks
 * A refused read says nothing about the content, so it never counts as damage: it is tried again for a
 * short time, since a scanner or a backup program can hold a file on Windows, and is then an error.
 *
 * @packageDocumentation
 */
import type { Dirent } from 'node:fs';
import fs from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { ToolError } from '../../contracts/error.js';
import { redactDiagnostic } from '../../security/redaction.js';
import { BufferLimitError, readBoundedFile } from '../../storage/read.js';

/** Which of the old folders a file is in. */
export type LegacyFolder = 'sessions' | 'delegations' | 'delegations/roots' | 'history';

/** What a file holds that is named by a handle. */
export type LegacyKind = 'session' | 'task' | 'root' | 'history';

/** Why a file is not taken over as it is. */
export type LegacyReason =
  /** Its content is not valid, or it is too long. Nothing is given for the handle. */
  | 'damaged'
  /** The last line of the log was cut and is left out. */
  | 'torn-line'
  /** The history ends before this line of its log. */
  | 'damaged-line'
  /** The log is damaged, so the history is the one of the snapshot. */
  | 'snapshot-used'
  /** The snapshot is damaged, so the history is the one of the log. */
  | 'log-used'
  /** Events whose number was not greater than the one before got the numbers after it. */
  | 'renumbered'
  /** It was listed, and gone when it was read. */
  | 'vanished'
  /** A folder has the name of a record. */
  | 'not-a-file'
  /** A claim on a request id. */
  | 'claim'
  | 'lock'
  /** Left by a write that did not end. */
  | 'temporary'
  /** The counted size of all histories. */
  | 'size-cache'
  /** None of the names that 0.8 uses. */
  | 'unknown-name';

/** A file that is not taken over as it is. */
export interface LegacyFinding {
  type: 'finding';
  folder: LegacyFolder;
  /** Name of the file in its folder. */
  file: string;
  reason: LegacyReason;
  /** What the file should hold, and for which handle, when its name tells. */
  kind?: LegacyKind;
  handle?: string;
  /** Time of the last write in whole milliseconds: with `damaged`, and with `not-a-file` for a record. */
  writtenAt?: number;
  /** The line of the log that is torn or damaged, counted from 1. */
  line?: number;
  /**
   * Lines of the log that are known to be lost: with `damaged-line` from `line` to the end, with
   * `snapshot-used` those before `line` that the snapshot does not have.
   */
  lostLines?: number;
  /** How many events got another number, with `renumbered`. */
  events?: number;
}

/** Error codes of a refusal that can pass. */
const REFUSED = new Set(['EACCES', 'EPERM', 'EBUSY']);
const REFUSED_RETRY_MS = 2000;
const REFUSED_PAUSE_MS = 50;

/**
 * Asks the system about a path, again for a short time while it refuses.
 * @returns What `ask` gives, or undefined when nothing is at the path.
 * @throws BufferLimitError as `ask` throws it; for any other failure an error that names the path.
 */
async function askSystem<T>(target: string, ask: () => Promise<T>): Promise<T | undefined> {
  const retryUntil = performance.now() + REFUSED_RETRY_MS;
  for (;;) {
    try {
      return await ask();
    } catch (err) {
      if (err instanceof BufferLimitError) throw err;
      const code = (err as NodeJS.ErrnoException).code ?? 'unknown error';
      if (code === 'ENOENT') return undefined;
      if (!REFUSED.has(code) || performance.now() >= retryUntil) {
        const message = `The system did not let CoAgent8 read ${redactDiagnostic(target)} (${code}). Nothing says that its content is damaged: close the programs that use it, or check its permissions, and try again.`;
        throw new ToolError('PROTOCOL_ERROR', message, { cause: err });
      }
    }
    await delay(REFUSED_PAUSE_MS);
  }
}

/** The entries of a folder in the order of their names; none when there is no folder. */
export async function listFolder(directory: string): Promise<Dirent[]> {
  const entries = (await askSystem(directory, () => fs.readdir(directory, { withFileTypes: true }))) ?? [];
  return entries.sort((a, b) => (a.name < b.name ? -1 : 1));
}

/** The time of the last write as the system gives it, or undefined when the file is gone. */
export async function lastWrite(file: string): Promise<{ mtimeMs: number } | undefined> {
  return askSystem(file, () => fs.stat(file));
}

/** The text of a file, null when it is longer than `limit` bytes, or undefined when it is gone. */
export async function readText(file: string, limit: number): Promise<string | null | undefined> {
  try {
    return await askSystem(file, () => readBoundedFile(file, limit));
  } catch (err) {
    if (err instanceof BufferLimitError) return null;
    throw err;
  }
}
