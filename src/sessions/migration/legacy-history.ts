/**
 * The history of one session from its 0.8 files, with as much of it as a damaged file leaves.
 *
 * @packageDocumentation
 */
import path from 'node:path';
import type { ConversationEvent } from '../../contracts/index.js';
import { parseHistoryLog, parseSnapshotEvents, type ParsedHistoryLog } from '../history/file-reader.js';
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

type LogRead = ParsedHistoryLog & { raw: string };

/** Lines of a log from this one on, without blank ones. */
const linesFrom = (raw: string, line: number) =>
  raw
    .split('\n')
    .slice(line - 1)
    .filter(text => text.trim()).length;

/** The lines of a log that its events come from: without a torn or damaged one and what follows it. */
function linesReplayed({ raw, tornLine, damage }: LogRead): string {
  const end = tornLine ?? damage?.line;
  return end === undefined ? raw : raw.split('\n', end - 1).join('\n');
}

/** What tells an event apart: one that later parts or a whole text replace keeps the number of the first part. */
function identityOf(event: ConversationEvent): string {
  const { type, turnId, sequence, eventId } = event;
  if (type === 'assistant_message') return JSON.stringify([type, turnId, sequence, event.messageId]);
  return JSON.stringify([type, turnId, sequence, ...(type === 'turn_finished' ? [] : [eventId])]);
}

const textOf = (event: ConversationEvent) => ('text' in event ? event.text : '');

/** The events of both files of a history. */
interface MergedEvents {
  events: ConversationEvent[];
  /** Whether the snapshot lacks one of them, or has an earlier state of it. */
  isMoreThanSnapshot: boolean;
}

/**
 * Puts the events of a log and of a snapshot together. Neither the times of the files nor the numbers of the
 * events tell which file goes on from the other: a file can be a restored copy, and two processes can number alike.
 * @param lines - The lines that `log` is replayed from.
 * @returns The events in the order of the log. Those that only the snapshot has follow the one before them there.
 */
function mergeEvents(snapshot: ConversationEvent[], log: ConversationEvent[], lines: string): MergedEvents {
  const places = new Map(log.map((event, index) => [identityOf(event), index]));
  const byId = Map.groupBy(snapshot, ({ eventId }) => eventId);
  const merged = log.map(event => [event]);
  const first: ConversationEvent[] = [];
  const matched = new Set<number>();
  let isLaterInLog = false;
  // Events that have none in common with the log before them come after it when their numbers do.
  let place = (snapshot[0]?.sequence ?? 0) > (log.at(-1)?.sequence ?? 0) ? log.length - 1 : -1;
  for (const event of snapshot) {
    const found = places.get(identityOf(event));
    if (found === undefined) {
      (merged[place] ?? first).push(event);
      continue;
    }
    place = found;
    matched.add(found);
    const other = log[found];
    const isReplaced = other.eventId !== event.eventId;
    const isLogLater =
      (isReplaced ? lines.includes(JSON.stringify(event.eventId)) : textOf(other).length > textOf(event).length) &&
      // A snapshot can have a message twice, which the log combines; it then has the later text as an event of its own.
      !byId.get(other.eventId)?.some(own => textOf(own) === textOf(other));
    if (isLogLater) isLaterInLog = true;
    else merged[found][0] = event;
  }
  return { events: [...first, ...merged.flat()], isMoreThanSnapshot: isLaterInLog || matched.size < log.length };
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
 * Reads a history from both of its files: every event that one of them gives is in it. The store of 0.8 makes the
 * snapshot from the log, so the snapshot is the history as long as the log has nothing more.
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
  const readLog = async (): Promise<FileRead<LogRead>> => {
    if (!logTime) return undefined;
    const raw = await textOf(files.log!);
    if (raw === undefined) return undefined;
    return raw === null ? {} : { content: { ...parseHistoryLog(raw, handle, logTime.mtimeMs), raw } };
  };

  const snapshot = await readSnapshot();
  const log = await readLog();
  const damagedLine = log?.content?.damage?.line;
  // A log that is damaged before it names its workspace or an event has nothing to give.
  const isLogUsable = damagedLine === undefined || log!.content!.history.workspace !== '' || log!.content!.history.events.length > 0;
  const replayed = isLogUsable ? log?.content : undefined;
  const stored = snapshot?.content;
  const merged = stored && replayed && mergeEvents(stored.events, replayed.history.events, linesReplayed(replayed));
  const isSnapshotEnough = stored !== undefined && !merged?.isMoreThanSnapshot;

  if (snapshot && !stored) report(files.snapshot!, replayed ? 'log-used' : 'damaged', replayed ? {} : { writtenAt });
  if (replayed?.tornLine !== undefined) report(files.log!, 'torn-line', { line: replayed.tornLine });
  if (log && (!replayed || damagedLine !== undefined)) {
    const damage = log.content ? { line: damagedLine, lostLines: linesFrom(log.content.raw, damagedLine!) } : {};
    // What is before the damaged line is in the snapshot then.
    if (isSnapshotEnough) report(files.log!, 'snapshot-used', damage);
    else if (replayed) report(files.log!, 'damaged-line', damage);
    else report(files.log!, 'damaged', { writtenAt });
  }

  if (isSnapshotEnough) return result(files.snapshot, stored);
  if (!merged) return result(files.log, replayed?.history);
  const { history } = replayed;
  return result(files.log, {
    ...history,
    workspace: history.workspace || stored.workspace,
    nextSequence: Math.max(history.nextSequence, stored.nextSequence),
    events: merged.events,
  });
}
