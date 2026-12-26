/**
 * The history of one session from its 0.8 files, with as much of it as a damaged file leaves.
 *
 * @packageDocumentation
 */
import path from 'node:path';
import { isSnapshotCurrent, parseHistoryLog, parseSnapshotEvents, type ParsedHistoryLog } from '../history/file-reader.js';
import { SESSION_LIMIT, type History } from '../history/types.js';
import { lastWrite, readText, type LegacyFinding } from './legacy-files.js';

/** The names of the files that a folder lists for one history. */
export interface HistoryFiles {
  log?: string;
  snapshot?: string;
}

/** A history as far as it can be read, and what is to be reported about its files. */
export interface LegacyHistoryRead {
  /** Absent when neither file gives one. */
  history?: History;
  /** The later time of the two files in whole milliseconds. */
  writtenAt: number;
  findings: LegacyFinding[];
}

/** A file that was read: with its content, or with none when that is damaged. Undefined when there is no file. */
type FileRead<T> = { content?: T } | undefined;

/** Lines of a log from this one on, without blank ones. */
const linesFrom = (raw: string, line: number) =>
  raw
    .split('\n')
    .slice(line - 1)
    .filter(text => text.trim()).length;

/** Whether a log goes back to the first event: one that was begun next to a snapshot holds only what came after it. */
function isLogFromStart(raw: string): boolean {
  try {
    const first = JSON.parse(raw.slice(0, raw.indexOf('\n'))) as { _type?: unknown; nextSequence?: unknown } | null;
    return first?._type === 'header' && first.nextSequence === 1;
  } catch {
    return false;
  }
}

/**
 * Gives each event that is not numbered after the one before it the next number. Two processes that wrote
 * to one session leave such events, and pages and the database need each number once.
 * @returns The history, itself when nothing had to change, and how many events got a new number.
 */
function numberInOrder(history: History): { history: History; changed: number } {
  let changed = 0;
  let last = 0;
  const events = history.events.map(event => {
    const sequence = event.sequence > last ? event.sequence : last + 1;
    last = sequence;
    if (sequence === event.sequence) return event;
    changed++;
    return { ...event, sequence };
  });
  if (!changed) return { history, changed };
  return { history: { ...history, nextSequence: Math.max(history.nextSequence, last + 1), events }, changed };
}

/**
 * Reads a history: the newer of its two files, as the file store does. When that one is damaged, the
 * other one if it is whole. The events before a damaged line of the log are used without a whole snapshot, or
 * when they are all from the first one on and reach further than the snapshot.
 * @throws When the system refuses to read a file.
 */
export async function readLegacyHistory(directory: string, handle: string, files: HistoryFiles): Promise<LegacyHistoryRead> {
  const findings: LegacyFinding[] = [];
  const report = (
    file: string,
    reason: LegacyFinding['reason'],
    more: Pick<LegacyFinding, 'writtenAt' | 'line' | 'lostLines' | 'events'> = {},
  ) => void findings.push({ type: 'finding', folder: 'history', file, reason, kind: 'history', handle, ...more });
  const timeOf = async (name: string | undefined) => {
    if (name === undefined) return null;
    const time = await lastWrite(path.join(directory, name));
    if (!time) report(name, 'vanished');
    return time ?? null;
  };
  const textOf = async (name: string) => {
    const text = await readText(path.join(directory, name), SESSION_LIMIT);
    if (text === undefined) report(name, 'vanished');
    return text;
  };

  const snapshotTime = await timeOf(files.snapshot);
  const logTime = await timeOf(files.log);
  const writtenAt = Math.round(Math.max(snapshotTime?.mtimeMs ?? 0, logTime?.mtimeMs ?? 0));
  const result = (file?: string, read?: History): LegacyHistoryRead => {
    if (!file || !read) return { writtenAt, findings };
    const { history, changed } = numberInOrder(read);
    if (changed) report(file, 'renumbered', { events: changed });
    return { history, writtenAt, findings };
  };

  const readSnapshot = async (): Promise<FileRead<History>> => {
    if (!snapshotTime) return undefined;
    const text = await textOf(files.snapshot!);
    if (text === undefined) return undefined;
    if (text === null) return {};
    try {
      const content = parseSnapshotEvents(text, handle);
      const last = content.events.at(-1)?.sequence ?? 0;
      return numberInOrder(content).changed || content.nextSequence > last ? { content } : {};
    } catch {
      // Whatever is wrong with it, the log is what can replace it.
      return {};
    }
  };
  const readLog = async (): Promise<FileRead<ParsedHistoryLog & { raw: string }>> => {
    if (!logTime) return undefined;
    const raw = await textOf(files.log!);
    if (raw === undefined) return undefined;
    return raw === null ? {} : { content: { ...parseHistoryLog(raw, handle, logTime.mtimeMs), raw } };
  };

  const isSnapshotFirst = isSnapshotCurrent(snapshotTime, logTime);
  let snapshot = isSnapshotFirst ? await readSnapshot() : undefined;
  if (snapshot?.content) return result(files.snapshot, snapshot.content);

  const log = await readLog();
  const replayed = log?.content;
  if (replayed && !replayed.damage) {
    if (snapshot) report(files.snapshot!, 'log-used');
    if (replayed.tornLine !== undefined) report(files.log!, 'torn-line', { line: replayed.tornLine });
    return result(files.log, replayed.history);
  }

  if (!isSnapshotFirst) snapshot = await readSnapshot();
  const damagedLine = replayed?.damage?.line;
  const isLogFurther =
    snapshot?.content !== undefined &&
    replayed !== undefined &&
    replayed.history.nextSequence > snapshot.content.nextSequence &&
    isLogFromStart(replayed.raw);
  if (snapshot?.content && !isLogFurther) {
    // Without a log there is nothing it stands in for.
    if (log) {
      const lostLines = replayed ? Math.max(0, replayed.history.nextSequence - snapshot.content.nextSequence) : undefined;
      report(files.log!, 'snapshot-used', replayed ? { line: damagedLine, lostLines } : {});
    }
    return result(files.snapshot, snapshot.content);
  }

  // A log that is damaged before it names its workspace or an event has nothing to give.
  const hasStart = replayed !== undefined && (replayed.history.workspace !== '' || replayed.history.events.length > 0);
  if (snapshot && !isLogFurther) report(files.snapshot!, hasStart ? 'log-used' : 'damaged', hasStart ? {} : { writtenAt });
  if (hasStart) report(files.log!, 'damaged-line', { line: damagedLine, lostLines: linesFrom(replayed.raw, damagedLine!) });
  else if (log) report(files.log!, 'damaged', { writtenAt });
  return result(files.log, hasStart ? replayed.history : undefined);
}
