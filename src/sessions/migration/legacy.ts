/**
 * Reads the state that 0.8 keeps in files, for its import into the database (#383).
 *
 * @remarks
 * It changes nothing on the disk and takes no lock, so an import needs that no server writes to the own folders meanwhile.
 * Records are given as they are stored: whoever reads them later validates and completes them, so a field
 * of a version not known here is kept. Expired ones are given too, since their time tells when they go.
 *
 * @packageDocumentation
 */
import path from 'node:path';
import { RECORD_FILES, type RecordFiles } from '../file-store.js';
import type { History } from '../history/types.js';
import { sanitizeHandle } from '../identity.js';
import { isRootShaped } from '../root-record.js';
import { parseSession } from '../session-record.js';
import { isTaskShaped } from '../task-record.js';
import { lastWrite, listFolder, readText, type LegacyFinding, type LegacyFolder, type LegacyKind } from './legacy-files.js';
import { readLegacyHistory, type HistoryFiles } from './legacy-history.js';

/** Where the old folders are; each can have another name than the one it was written under. */
export interface LegacyFolders {
  sessions: string;
  /** The task records, with the folder `roots` in it. */
  delegations: string;
  history: string;
}

/** The three folders of 0.8 in a data directory. */
export const ownFolders = (dataDir: string): LegacyFolders => ({
  sessions: path.join(dataDir, 'sessions'),
  delegations: path.join(dataDir, 'delegations'),
  history: path.join(dataDir, 'history'),
});

/** Another folder with session records, of which only those are read that were modified after a time in epoch milliseconds. */
export interface MoreSessions {
  directory: string;
  after?: number;
}

/** A valid session, task or root record. */
export interface LegacyRecord {
  type: 'record';
  kind: Exclude<LegacyKind, 'history'>;
  handle: string;
  /** The stored value, without anything added or left out. */
  record: object;
  /** Time of the last write in whole milliseconds. */
  writtenAt: number;
}

/** The history of a session, its streamed messages combined. */
export interface LegacyHistory {
  type: 'history';
  handle: string;
  history: History;
  /** Time of the last write in whole milliseconds, the later one of its files. */
  writtenAt: number;
}

/** One thing read from the old folders. */
export type LegacyItem = LegacyRecord | LegacyHistory | LegacyFinding;

export const ROOTS = 'roots';
/** What `randomUUID` gives, for a regular expression. */
export const UUID = '[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}';
const LOCK = new RegExp(`\\.lease(?:\\.(?:tmp|reclaim)\\.${UUID})?$`);
/** The end of the name that a file has until its write is complete. */
export const TEMPORARY = new RegExp(`\\.tmp\\.${UUID}$`);

/** The handle in the name of a record, or undefined when the name is none of this kind. */
export function handleIn(name: string, { extension, isHandle }: Pick<RecordFiles, 'extension' | 'isHandle'>): string | undefined {
  if (!name.endsWith(extension)) return undefined;
  const handle = name.slice(0, -extension.length);
  return isHandle(handle) ? handle : undefined;
}

/** Reports a file whose name is not the one of a record or history. */
function otherFile(folder: LegacyFolder, file: string): LegacyFinding {
  const finding = { type: 'finding', folder, file } as const;
  if (LOCK.test(file)) return { ...finding, reason: 'lock' };
  if (TEMPORARY.test(file)) return { ...finding, reason: 'temporary' };
  if (folder === 'history' && file === '.capacity.meta') return { ...finding, reason: 'size-cache' };
  const claimed = folder === 'delegations' ? handleIn(file, RECORD_FILES.claims) : undefined;
  return claimed ? { ...finding, reason: 'claim', kind: 'task', handle: claimed } : { ...finding, reason: 'unknown-name' };
}

/** Whether a stored value is a valid record, by its kind; other values are damaged. */
export const IS_VALID: Record<LegacyRecord['kind'], (value: unknown, handle: string) => boolean> = {
  session: (value, handle) => parseSession(value, handle) !== null,
  task: isTaskShaped,
  root: isRootShaped,
};

/** The records of one kind in one folder. */
interface RecordSource {
  kind: LegacyRecord['kind'];
  folder: LegacyFolder;
  directory: string;
  files: RecordFiles;
}

async function readRecord({ kind, folder, directory, files }: RecordSource, name: string, handle: string): Promise<LegacyItem> {
  const finding = { type: 'finding', folder, file: name, kind, handle } as const;
  const file = path.join(directory, name);
  const stats = await lastWrite(file);
  if (!stats) return { ...finding, reason: 'vanished' };
  const writtenAt = Math.round(stats.mtimeMs);
  if (stats.isDirectory()) return { ...finding, reason: 'not-a-file', writtenAt };
  const text = await readText(file, files.limit);
  if (text === undefined) return { ...finding, reason: 'vanished' };
  let record: unknown;
  try {
    record = text === null ? undefined : JSON.parse(text);
  } catch {
    record = undefined;
  }
  if (!record || !IS_VALID[kind](record, handle)) return { ...finding, reason: 'damaged', writtenAt };
  return { type: 'record', kind, handle, record, writtenAt };
}

async function* readRecords(source: RecordSource): AsyncGenerator<LegacyItem> {
  const { folder, directory, files } = source;
  for (const entry of await listFolder(directory)) {
    const { name } = entry;
    if (folder === 'delegations' && name === ROOTS && entry.isDirectory()) continue;
    const handle = handleIn(name, files);
    if (handle === undefined) yield otherFile(folder, name);
    else yield await readRecord(source, name, handle);
  }
}

/**
 * Reads the sessions of several folders. Of the files of one session the one modified last is given, on a tie that of the
 * first folder. The other folders are in use, so what vanishes there is passed over, and only their records are looked at.
 */
async function* readSessions(own: string, more: MoreSessions[]): AsyncGenerator<LegacyItem> {
  const files = RECORD_FILES.sessions;
  const sourceIn = (directory: string) => ({ kind: 'session', folder: 'sessions', directory, files }) as const;
  if (!more.length) return yield* readRecords(sourceIn(own));
  const found = new Map<string, { directory: string; name: string; mtimeMs: number }[]>();
  for (const { directory, after = -Infinity } of [{ directory: own }, ...more] as MoreSessions[]) {
    for (const { name } of await listFolder(directory)) {
      const handle = handleIn(name, files);
      if (handle === undefined) {
        if (directory === own) yield otherFile('sessions', name);
        continue;
      }
      const mtimeMs = (await lastWrite(path.join(directory, name)))?.mtimeMs ?? -Infinity;
      if (directory === own || mtimeMs > after) found.set(handle, [...(found.get(handle) ?? []), { directory, name, mtimeMs }]);
    }
  }
  for (const [handle, copies] of found) {
    let isGiven = false;
    // The sort keeps the order of the folders on a tie.
    for (const { directory, name } of copies.sort((a, b) => b.mtimeMs - a.mtimeMs)) {
      if (isGiven) {
        yield { type: 'finding', folder: 'sessions', file: name, reason: 'older-copy', kind: 'session', handle };
        continue;
      }
      const item = await readRecord(sourceIn(directory), name, handle);
      if (item.type === 'finding' && item.reason === 'vanished' && directory !== own) continue;
      yield item;
      isGiven = true;
    }
  }
}

async function* readHistories(directory: string): AsyncGenerator<LegacyItem> {
  const isHandle = (handle: string) => sanitizeHandle(handle) !== null;
  const histories = new Map<string, HistoryFiles>();
  for (const entry of await listFolder(directory)) {
    const { name } = entry;
    const ofSnapshot = handleIn(name, { extension: '.json', isHandle });
    const handle = ofSnapshot ?? handleIn(name, { extension: '.jsonl', isHandle });
    if (handle === undefined) yield otherFile('history', name);
    else if (entry.isDirectory()) yield { type: 'finding', folder: 'history', file: name, reason: 'not-a-file', kind: 'history', handle };
    else histories.set(handle, { ...histories.get(handle), [ofSnapshot ? 'snapshot' : 'log']: name });
  }
  for (const [handle, files] of histories) {
    const { history, writtenAt, findings } = await readLegacyHistory(directory, handle, files);
    yield* findings;
    if (history) yield { type: 'history', handle, history, writtenAt };
  }
}

/**
 * Reads everything in the old folders, one file or history after another: the sessions, the tasks, the
 * roots, then the histories. A folder that does not exist is empty.
 * @param more - Other folders with sessions.
 * @returns Each valid record and history once, and the findings about the files. Between two items that are read
 * from files the event loop goes on.
 * @throws ToolError `PROTOCOL_ERROR` with the path, when the system keeps refusing to read a folder or a file.
 */
export async function* readLegacyState(
  { sessions, delegations, history }: LegacyFolders,
  more: MoreSessions[] = [],
): AsyncGenerator<LegacyItem> {
  yield* readSessions(sessions, more);
  yield* readRecords({ kind: 'task', folder: 'delegations', directory: delegations, files: RECORD_FILES.tasks });
  yield* readRecords({
    kind: 'root',
    folder: 'delegations/roots',
    directory: path.join(delegations, ROOTS),
    files: RECORD_FILES.roots,
  });
  yield* readHistories(history);
}
