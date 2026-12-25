/**
 * History as files, two for each session: a `.jsonl` log that each write appends to, and a `.json`
 * snapshot of the combined events. The migration (#383) removes this store.
 *
 * @packageDocumentation
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { withFileLock, atomicWrite } from '../../storage/lock.js';
import { canonicalPath } from '../../workspace/identity.js';
import { ownProcessIdentity } from '../activity.js';
import { invalidateHistoryCache, load, tornTailOffset } from './file-reader.js';
import { removeHistoryFiles } from './file-removal.js';
import { historyHeader } from './jsonl.js';
import { adjustCapacityMeta, pruneHistoryFiles, releaseCapacity, reserveCapacity } from './retention.js';
import type { HistoryAppender, HistoryStore } from './store.js';
import {
  SESSION_LIMIT,
  fileFor,
  getHistoryDir,
  logFileFor,
  sizeIfExists,
  statIfExists,
  toConversationEvent,
  type HistoryTurn,
} from './types.js';
import { unfinishedTool } from './unfinished-tool.js';

/** Appends to the log of a session, and writes its snapshot when the turn ends, or a complete message comes while no answer streams. */
function fileAppender(turn: HistoryTurn): HistoryAppender {
  const { handle } = turn;
  const owner = canonicalPath(turn.workspace);
  let hasPruned = false;
  let headerWritten = false;
  let nextSeq = 1;
  let currentFileBytes = 0;

  return async (batch, isStreaming, wait) => {
    const dir = getHistoryDir();
    await fs.mkdir(dir, { recursive: true, mode: 0o700 });
    const sessionLockFile = path.join(dir, `${handle}.lock`);
    // The sweeps under these locks ask which sessions are active (#417).
    ownProcessIdentity();
    await withFileLock(
      sessionLockFile,
      async () => {
        if (!hasPruned) {
          hasPruned = true;
          await withFileLock(path.join(dir, '.capacity.lock'), () => pruneHistoryFiles(dir, handle), wait);
        }

        const logFile = logFileFor(handle);
        const jsonFile = fileFor(handle);

        // Initialize sequence counter and file size if not done
        if (!headerWritten) {
          let stat: Awaited<ReturnType<typeof fs.stat>> | null = null;
          try {
            stat = await fs.stat(logFile);
          } catch (err: unknown) {
            if (!(err && typeof err === 'object' && 'code' in err && err.code === 'ENOENT')) throw err;
          }

          if (stat) {
            currentFileBytes = stat.size;
            headerWritten = true;

            const existing = await load(handle);
            if (existing) {
              if (existing.workspace !== owner) throw new Error('History workspace mismatch.');
              nextSeq = existing.nextSequence;
            }

            // Inspect for torn tail from an abrupt crash and truncate only the invalid suffix
            const validBytes = await tornTailOffset(logFile, stat.size);
            if (validBytes !== null) {
              const truncatedBytes = stat.size - validBytes;
              await fs.truncate(logFile, validBytes);
              currentFileBytes = validBytes;
              if (truncatedBytes > 0) {
                const capLockFile = path.join(dir, '.capacity.lock');
                await withFileLock(
                  capLockFile,
                  async () => {
                    const metaFile = path.join(dir, '.capacity.meta');
                    await adjustCapacityMeta(metaFile, -truncatedBytes);
                  },
                  wait,
                );
              }
            }
          } else {
            // logFile does not exist yet. Check if jsonFile exists from earlier turn
            const existing = await load(handle);
            if (existing) {
              if (existing.workspace !== owner) throw new Error('History workspace mismatch.');
              nextSeq = existing.nextSequence;
            }
            const header = historyHeader({ sessionHandle: handle, workspace: owner, nextSequence: nextSeq });
            const headerBytes = Buffer.byteLength(header, 'utf8');

            await reserveCapacity(dir, headerBytes, handle, wait);
            try {
              await fs.appendFile(logFile, header, 'utf8');
              currentFileBytes = headerBytes;
              headerWritten = true;
            } catch (appendErr) {
              await releaseCapacity(dir, headerBytes);
              throw appendErr;
            }
          }
        }

        // Serialize the batch as JSONL; copying cost scales with serialized batch bytes.
        let appendLines = '';
        for (const event of batch) {
          appendLines += JSON.stringify(toConversationEvent(event, turn, nextSeq++)) + '\n';
        }

        let prefix = '';
        if (currentFileBytes > 0) {
          try {
            const fd = await fs.open(logFile, 'r');
            try {
              const stat = await fd.stat();
              if (stat.size > 0) {
                const buf = Buffer.alloc(1);
                await fd.read(buf, 0, 1, stat.size - 1);
                if (buf[0] !== 0x0a) {
                  prefix = '\n';
                }
              }
            } finally {
              await fd.close();
            }
          } catch (err) {
            // A log removed meanwhile needs no separator; any other read error stops the append.
            if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
          }
        }

        if (prefix) {
          appendLines = prefix + appendLines;
        }

        const appendBytes = Buffer.byteLength(appendLines, 'utf8');
        if (currentFileBytes + appendBytes > SESSION_LIMIT) throw new Error('History session limit reached.');

        await reserveCapacity(dir, appendBytes, handle);
        try {
          await fs.appendFile(logFile, appendLines, 'utf8');
          currentFileBytes += appendBytes;
        } catch (appendErr) {
          await releaseCapacity(dir, appendBytes);
          throw appendErr;
        }

        // Materialize/update consolidated JSON snapshot on turn finish or non-streaming user_message
        const isTurnFinished = batch.some(e => e.type === 'turn_finished');
        const shouldMaterialize =
          isTurnFinished || (!isStreaming && batch.some(e => e.type === 'user_message' || e.type === 'assistant_message'));
        if (shouldMaterialize) {
          const h = await load(handle, true);
          if (h) {
            h.updatedAt = new Date().toISOString();
            const text = JSON.stringify(h);
            const jsonBytes = Buffer.byteLength(text);
            const oldJsonBytes = await sizeIfExists(jsonFile);
            const deltaBytes = jsonBytes - oldJsonBytes;
            // A growing snapshot reserves its bytes before the write, like an append; a
            // shrinking one releases them after it (CUR-012).
            if (deltaBytes > 0) await reserveCapacity(dir, deltaBytes, handle);
            try {
              await atomicWrite(jsonFile, text);
            } catch (writeErr) {
              if (deltaBytes > 0) await releaseCapacity(dir, deltaBytes);
              throw writeErr;
            }
            if (deltaBytes < 0) {
              await withFileLock(path.join(dir, '.capacity.lock'), () => adjustCapacityMeta(path.join(dir, '.capacity.meta'), deltaBytes));
            }
          }
        }

        invalidateHistoryCache(handle);
      },
      wait,
    );
  };
}

/** The history files of the current data directory. */
export function openFileHistory(): HistoryStore {
  return {
    read: handle => load(handle),
    async runningTool(handle) {
      const history = await load(handle);
      if (!history) return null;
      const turn = history.events.filter(e => e.turnId === history.events.at(-1)?.turnId);
      const hasEnded = turn.some(e => e.type === 'turn_finished');
      return { workspace: history.workspace, tool: hasEnded ? null : unfinishedTool(turn).tool };
    },
    async turnIds(handle) {
      const history = await load(handle);
      return history && { workspace: history.workspace, turnIds: [...new Set(history.events.map(e => e.turnId))] };
    },
    appender: fileAppender,
    remove: removeHistoryFiles,
    async prune({ keep, wait } = {}) {
      const dir = getHistoryDir();
      // Taking the lock would create a missing directory.
      if (!(await statIfExists(dir))) return;
      // The sweep asks which sessions are active while it holds the lock (#417).
      ownProcessIdentity();
      await withFileLock(path.join(dir, '.capacity.lock'), () => pruneHistoryFiles(dir, keep), wait);
    },
  };
}
