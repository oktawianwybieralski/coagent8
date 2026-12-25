/**
 * Removal of the history files of one session on request, damaged ones too.
 *
 * @packageDocumentation
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { redactDiagnostic } from '../../security/index.js';
import { withFileLock, LockTimeoutError } from '../../storage/lock.js';
import { readBoundedFile } from '../../storage/read.js';
import { canonicalPath } from '../../workspace/identity.js';
import { invalidateHistoryCache } from './file-reader.js';
import { adjustCapacityMeta } from './retention.js';
import { SESSION_LIMIT, fileFor, getHistoryDir, logFileFor, statIfExists } from './types.js';

/** Bytes read to find a log's header: room for the longest Windows path (32,767 characters) in UTF-8. */
const LOG_HEAD_BYTES = 128 * 1024;

/** First non-blank line of a log, cut at `LOG_HEAD_BYTES`, whatever the size of the log. */
async function firstLogLine(file: string): Promise<string> {
  const fd = await fs.open(file, 'r');
  try {
    const head = Buffer.alloc(LOG_HEAD_BYTES);
    let filled = 0;
    while (filled < head.length) {
      const { bytesRead } = await fd.read(head, filled, head.length - filled, filled);
      if (!bytesRead) break;
      filled += bytesRead;
    }
    return head.toString('utf8', 0, filled).trimStart().split('\n', 1)[0];
  } finally {
    await fd.close();
  }
}

/**
 * Workspace that a stored history file names: the header line of a `.jsonl` log, or a `.json` snapshot.
 *
 * @returns Null when the file is missing, or its content is too damaged, or as a snapshot too large,
 * to say. Other I/O errors propagate: a file that cannot be read now may still name its workspace.
 */
async function storedWorkspace(file: string): Promise<string | null> {
  try {
    const isLog = file.endsWith('.jsonl');
    const parsed: unknown = JSON.parse(isLog ? await firstLogLine(file) : await readBoundedFile(file, SESSION_LIMIT));
    if (!parsed || typeof parsed !== 'object') return null;
    const { _type, workspace } = parsed as { _type?: unknown; workspace?: unknown };
    if (isLog && _type !== 'header') return null;
    return typeof workspace === 'string' && workspace ? workspace : null;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (err instanceof SyntaxError || code === 'ENOENT' || code === 'BUFFER_LIMIT') return null;
    throw err;
  }
}

/**
 * Permanently removes the history files (.jsonl log and .json snapshot) of a session, damaged ones
 * too, and takes their bytes off the directory total.
 *
 * @remarks
 * Ownership is decided from what can still be read, not from a full load, which refuses a damaged
 * history (#421). One source that names another workspace is enough to refuse. A file that names the
 * workspace goes after one that does not, and stays when that one could not be removed: what is left
 * can then still be told to belong to the caller on another try.
 *
 * @param handle - Session handle to delete.
 * @param workspace - Calling workspace path for verification.
 * @param recordedWorkspace - Workspace in the session's own record, when there is one.
 * @returns Names of the removed files; empty when none was stored.
 * @throws When the handle is invalid or the history belongs to another workspace. Also when nothing
 * says whose it is, a file cannot be read to tell, a storage lock stays held, or a file cannot be
 * removed: these errors name the files that stay. Any other I/O error passes through as it is,
 * before a file is removed.
 */
export async function removeHistoryFiles(handle: string, workspace: string, recordedWorkspace?: string | null): Promise<string[]> {
  const files = [fileFor(handle), logFileFor(handle)];
  const findStored = async () => {
    const found: Array<{ file: string; name: string; size: number }> = [];
    for (const file of files) {
      const stat = await statIfExists(file);
      if (stat) found.push({ file, name: path.basename(file), size: stat.size });
    }
    return found;
  };
  // Asked before the lock, since taking it would create a missing history directory.
  const present = await findStored();
  if (!present.length) return [];

  const dir = getHistoryDir();
  const stillIn = (names: string[]) => `Still in ${redactDiagnostic(dir)}: ${names.join(', ')}.`;
  try {
    return await withFileLock(path.join(dir, `${handle}.lock`), async () => {
      const stored = await findStored();
      if (!stored.length) return [];

      const caller = canonicalPath(workspace);
      const owners = recordedWorkspace ? [canonicalPath(recordedWorkspace)] : [];
      const naming: typeof stored = [];
      const silent: typeof stored = [];
      const unreadable: string[] = [];
      for (const entry of stored) {
        try {
          const owner = await storedWorkspace(entry.file);
          if (owner) owners.push(owner);
          (owner ? naming : silent).push(entry);
        } catch (err) {
          unreadable.push(`${entry.name} (${(err as NodeJS.ErrnoException).code ?? 'unknown error'})`);
        }
      }
      if (owners.some(owner => owner !== caller)) throw new Error('History workspace mismatch.');
      const allNames = stored.map(entry => entry.name);
      if (unreadable.length) {
        throw new Error(
          `Could not read which workspace the history belongs to: ${unreadable.join(', ')}. ${stillIn(allNames)} Try again, or delete these files yourself if the history is yours.`,
        );
      }
      if (!owners.length) {
        throw new Error(
          `The history is damaged and nothing readable says which workspace it belongs to. ${stillIn(allNames)} ` +
            'Delete these files yourself if the history is yours; otherwise CoAgent8 removes them after seven days without a change.',
        );
      }

      const removed: string[] = [];
      const kept: string[] = [];
      // Removed and accounted under one lock: a sweep in between would leave the files out of the
      // total, and their bytes would then be subtracted twice.
      await withFileLock(path.join(dir, '.capacity.lock'), async () => {
        let removedBytes = 0;
        const remove = async ({ file, name, size }: (typeof stored)[number]) => {
          try {
            await fs.rm(file, { force: true });
            removed.push(name);
            removedBytes += size;
          } catch (err) {
            kept.push(`${name} (${(err as NodeJS.ErrnoException).code ?? 'unknown error'})`);
          }
        };
        for (const entry of silent) await remove(entry);
        if (kept.length) kept.push(...naming.map(({ name }) => `${name} (kept to show whose history it is)`));
        else for (const entry of naming) await remove(entry);
        invalidateHistoryCache(handle);
        if (!removedBytes) return;
        try {
          await adjustCapacityMeta(path.join(dir, '.capacity.meta'), -removedBytes);
        } catch {
          // A total left high only makes the next eviction earlier, and the next sweep recomputes
          // it: the files are gone, which is what the caller asked for.
        }
      });
      if (kept.length) {
        throw new Error(
          `Some files could not be removed. ${stillIn(kept)}${removed.length ? ` Removed: ${removed.join(', ')}.` : ''} Try again, or delete them yourself.`,
        );
      }
      return removed;
    });
  } catch (err) {
    // Both locks are taken before the first removal.
    if (!(err instanceof LockTimeoutError)) throw err;
    throw new Error(
      `The history storage is busy, so nothing was removed. ${stillIn(present.map(entry => entry.name))} Try again shortly.`,
      {
        cause: err,
      },
    );
  }
}
