/**
 * Writes the state of a retired database as the folders of 0.8, and compares them with the database.
 *
 * @remarks
 * 0.8.3 and 0.8.4 bound what they read: 64 KiB for a session, 8 MiB for a task or a root, 10 MiB for each file of
 * a history. They count the files of all histories up to 100 MiB and then remove the oldest histories.
 *
 * @packageDocumentation
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { setImmediate as nextLoop } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';
import { ToolError } from '../../contracts/error.js';
import type { ConversationEvent } from '../../contracts/index.js';
import type { Database } from '../../storage/database.js';
import { createDurably, storageWait, syncDirectory } from '../../storage/lock.js';
import { databaseStore } from '../database-store.js';
import { RECORD_FILES } from '../file-store.js';
import { parseHistoryLog } from '../history/file-reader.js';
import { historyHeader } from '../history/jsonl.js';
import { SESSION_LIMIT, TOTAL_LIMIT, type History } from '../history/types.js';
import { DamagedRecordError, type StateStore } from '../record-store.js';
import type { ExportContent, ExportFinding } from './export-entry.js';
import { historySteps, TABLES } from './import-item.js';
import type { LegacyKind } from './legacy-files.js';
import { readLegacyHistory } from './legacy-history.js';
import { IS_VALID, ROOTS, readLegacyState, type LegacyFolders, type LegacyHistory, type LegacyRecord } from './legacy.js';

/** No JSON, because 0.8.3 fails on a task file that holds `null`. */
const DAMAGED_TEXT = 'This record was damaged in the database of CoAgent8 before it was exported.\n';
const LEFT_OUT =
  'The result is too long for this version of CoAgent8, so the export left it out. The database of the export still has it. Inspect the work tree with git status and git diff.';

/** Room for the parts of a history file besides its events. */
const HISTORY_HEAD_BYTES = 1024;
const EVENTS_PER_COMPARISON = 500;

type RecordKind = LegacyRecord['kind'];

/** The file of a record. `record` is what a reader gets from it, or undefined when it takes the file for damaged. */
interface RecordFile {
  text: string;
  writtenAt: number;
  record?: unknown;
  finding?: ExportFinding;
}

/** The files of a history. */
interface HistoryText {
  history: History;
  log: string;
  snapshot: string;
  finding?: ExportFinding;
}

interface HistoryRow {
  handle: string;
  bytes: number;
  updated_at: number;
}

export interface ExportSource {
  database: Database;
  /** Time for a session whose record does not tell when it was used. */
  exportedAt: string;
  abortSignal?: AbortSignal;
}

/** One export of a database into folders. */
export class FolderExport {
  readonly #store: StateStore;

  constructor(
    private readonly source: ExportSource,
    private readonly folders: LegacyFolders,
  ) {
    this.#store = databaseStore(source.database);
  }

  /**
   * Writes the folders anew, whatever is there, and reads them back.
   * @returns What they hold, once all of it is on the disk.
   * @throws ToolError `PROTOCOL_ERROR` that names what came back different; `ABORTED` after a cancellation.
   */
  async write(): Promise<ExportContent> {
    await this.remove();
    const directories = [this.folders.sessions, this.folders.delegations, this.#directoryOf('root'), this.folders.history];
    for (const directory of directories) await fs.mkdir(directory, { mode: 0o700 });
    const findings: ExportFinding[] = [];
    const counts = { session: 0, task: 0, root: 0, history: 0 };
    for (const kind of ['session', 'task', 'root'] as const) {
      for (const handle of this.#handles(kind)) {
        const { text, writtenAt, finding } = this.#recordFile(kind, handle);
        await this.#create(path.join(this.#directoryOf(kind), `${handle}.json`), text, writtenAt);
        if (finding) findings.push(finding);
        counts[kind]++;
      }
    }
    const withSnapshot = this.#withSnapshot();
    for (const row of this.#histories()) {
      const { log, snapshot, finding } = await this.#historyText(row.handle);
      await this.#create(this.#historyFile(row.handle, '.jsonl'), log, row.updated_at);
      // The same time makes it the current one, by the rule of 0.8.
      if (withSnapshot.has(row.handle)) await this.#create(this.#historyFile(row.handle, '.json'), snapshot, row.updated_at);
      if (finding) findings.push(finding);
      counts.history++;
    }
    findings.push(...(await this.#compare(counts, withSnapshot)));
    for (const directory of [...directories, ...new Set(Object.values(this.folders).map(folder => path.dirname(folder)))]) {
      await syncDirectory(directory);
    }
    return { counts, findings };
  }

  async remove(): Promise<void> {
    for (const folder of Object.values(this.folders) as string[]) {
      await fs.rm(folder, { recursive: true, force: true, maxRetries: 5 });
    }
  }

  #directoryOf(kind: RecordKind): string {
    if (kind === 'session') return this.folders.sessions;
    return kind === 'task' ? this.folders.delegations : path.join(this.folders.delegations, ROOTS);
  }

  #historyFile(handle: string, extension: string): string {
    return path.join(this.folders.history, handle + extension);
  }

  #handles(kind: RecordKind): string[] {
    const rows = this.source.database.readNow(prepare => prepare(`SELECT handle FROM ${TABLES[kind]} ORDER BY handle`).all());
    return rows.map(row => row.handle as string);
  }

  #histories(): HistoryRow[] {
    const list = 'SELECT handle, bytes, updated_at FROM history_sessions WHERE handle IS NOT NULL ORDER BY updated_at DESC, handle';
    return this.source.database.readNow(prepare => prepare(list).all()) as unknown as HistoryRow[];
  }

  /** The histories that get a snapshot too: the newest ones, as far as 0.8 then has no reason to remove any. */
  #withSnapshot(): Set<string> {
    const rows = this.#histories();
    const sizeOf = ({ bytes }: HistoryRow) => bytes + HISTORY_HEAD_BYTES;
    let left = TOTAL_LIMIT - rows.reduce((sum, row) => sum + sizeOf(row), 0);
    const chosen = new Set<string>();
    for (const row of rows) {
      left -= sizeOf(row);
      if (left < 0) break;
      chosen.add(row.handle);
    }
    return chosen;
  }

  async #create(file: string, text: string, writtenAt: number): Promise<void> {
    storageWait({ abortSignal: this.source.abortSignal }).throwIfCancelled();
    await createDurably(file, text, writtenAt);
  }

  #recordFile(kind: RecordKind, handle: string): RecordFile {
    const table = TABLES[kind];
    let stored: unknown;
    try {
      stored = this.#store[table].read(handle);
    } catch (err) {
      if (!(err instanceof DamagedRecordError)) throw err;
    }
    const writtenAt = this.#writtenAt(kind, handle, stored);
    if (!stored) return { text: DAMAGED_TEXT, writtenAt, finding: { kind, handle, reason: 'damaged' } };
    const file = { text: JSON.stringify(stored), writtenAt };
    if (!IS_VALID[kind](stored, handle)) return { ...file, finding: { kind, handle, reason: 'damaged' } };
    const isTooLong = (text: string) => Buffer.byteLength(text) > RECORD_FILES[table].limit;
    if (!isTooLong(file.text)) return { ...file, record: stored };
    if (kind === 'task') {
      const { result } = stored as { result?: { isError?: boolean } };
      const record = { ...stored, result: { text: LEFT_OUT, isError: result?.isError === true } };
      const text = JSON.stringify(record);
      if (!isTooLong(text)) return { text, writtenAt, record, finding: { kind, handle, reason: 'result-left-out' } };
    }
    return { ...file, finding: { kind, handle, reason: 'too-long' } };
  }

  #writtenAt(kind: RecordKind, handle: string, stored: unknown): number {
    if (kind === 'session') {
      const usedAt = Date.parse(String((stored as { lastUsedAt?: unknown } | undefined)?.lastUsedAt));
      return Number.isFinite(usedAt) ? usedAt : Date.parse(this.source.exportedAt);
    }
    const row = this.source.database.readNow(prepare => prepare(`SELECT updated_at FROM ${TABLES[kind]} WHERE handle = ?`).get(handle));
    return row!.updated_at as number;
  }

  /** The history as 0.8 reads it: without the mark of an incomplete usage, which 0.8.3 refuses, and not longer than it allows. */
  async #historyText(handle: string): Promise<HistoryText> {
    let head: Omit<History, 'events'> | undefined;
    const events: ConversationEvent[] = [];
    const lines: string[] = [];
    let bytes = 0;
    for await (const { events: next, ...rest } of historySteps(this.#store.history, handle)) {
      head = rest;
      for (const stored of next) {
        const event = withoutIncomplete(stored);
        const line = JSON.stringify(event);
        events.push(event);
        lines.push(line);
        bytes += Buffer.byteLength(line) + 1;
      }
    }
    if (!head) throw new ToolError('PROTOCOL_ERROR', `The history of session ${handle} disappeared from the database during the export.`);
    // The log has to begin with the first event: 0.8 takes the events of a session from it once it writes to it.
    const header = historyHeader({ ...head, nextSequence: 1 });
    const start = JSON.stringify({ ...head, events: [] }).slice(0, -2);
    const headBytes = Math.max(Buffer.byteLength(header), Buffer.byteLength(start) + 2);
    let leftOut = 0;
    while (headBytes + bytes > SESSION_LIMIT && leftOut < lines.length) bytes -= Buffer.byteLength(lines[leftOut++]) + 1;
    const kept = lines.slice(leftOut);
    return {
      history: { ...head, events: events.slice(leftOut) },
      log: header + kept.map(line => `${line}\n`).join(''),
      snapshot: `${start}${kept.join(',')}]}`,
      ...(leftOut ? { finding: { kind: 'history', handle, reason: 'events-left-out', events: leftOut } } : {}),
    };
  }

  /**
   * Reads the folders as an import would, and compares each item with the database.
   * @returns The histories whose log gives fewer events.
   */
  async #compare(counts: ExportContent['counts'], withSnapshot: Set<string>): Promise<ExportFinding[]> {
    const findings: ExportFinding[] = [];
    const read = { session: 0, task: 0, root: 0, history: 0 };
    for await (const item of readLegacyState(this.folders)) {
      storageWait({ abortSignal: this.source.abortSignal }).throwIfCancelled();
      const { kind, handle } = item.type === 'history' ? { kind: 'history' as const, handle: item.handle } : item;
      let isSame = false;
      if (item.type === 'history') isSame = await this.#isHistorySame(item, withSnapshot.has(item.handle), findings);
      else if (kind && kind !== 'history' && handle) {
        const expected = this.#recordFile(kind, handle);
        isSame =
          item.writtenAt === expected.writtenAt &&
          (item.type === 'record'
            ? isDeepStrictEqual(item.record, expected.record)
            : item.reason === 'damaged' && expected.record === undefined);
      }
      if (!isSame || !kind) {
        const what = kind ? `${kind} ${handle}` : `file ${item.type === 'finding' ? item.file : handle}`;
        const cause = kind && handle && item.writtenAt !== undefined ? this.#coarseTimes(kind, handle, item.writtenAt) : '';
        throw new ToolError('PROTOCOL_ERROR', `The ${what} came back from the exported folders different from the database.${cause}`);
      }
      read[kind]++;
      await nextLoop();
    }
    if (!isDeepStrictEqual(read, counts)) {
      throw new ToolError(
        'PROTOCOL_ERROR',
        `The exported folders have ${JSON.stringify(read)} records and histories instead of ${JSON.stringify(counts)}.`,
      );
    }
    return findings;
  }

  /** What to add to the error about an item, when its file has a time in whole seconds and the database another one. */
  #coarseTimes(kind: LegacyKind, handle: string, writtenAt: number): string {
    const stored =
      kind === 'history' ? this.#histories().find(row => row.handle === handle)?.updated_at : this.#recordFile(kind, handle).writtenAt;
    if (writtenAt === stored || writtenAt % 1000 !== 0) return '';
    return ' The likely cause is a disk that keeps file times only in whole seconds, such as HFS+ or ext3. Move the data directory to a disk with exact times and export it there.';
  }

  async #isHistorySame({ handle, history, writtenAt }: LegacyHistory, hasSnapshot: boolean, findings: ExportFinding[]): Promise<boolean> {
    const { history: expected, log: logText } = await this.#historyText(handle);
    const { events, ...head } = expected;
    if (new Date(writtenAt).toISOString() !== head.updatedAt || history.workspace !== head.workspace) return false;
    const isFromLog = async (read: ConversationEvent[]) => {
      if (await areSame(read, events)) return true;
      // An imported snapshot can have a message twice, which every reader of a log combines.
      const combined = parseHistoryLog(logText, handle, writtenAt).history.events;
      if (!(await areSame(read, combined))) return false;
      findings.push({ kind: 'history', handle, reason: 'events-combined', events: events.length - combined.length });
      return true;
    };
    if (!hasSnapshot) return isFromLog(history.events);
    if (!(await areSame(history.events, events))) return false;
    if (history.revision !== head.revision || history.nextSequence !== head.nextSequence) return false;
    // The reader took the snapshot, and 0.8 goes on with the log.
    const log = await readLegacyHistory(this.folders.history, handle, { log: `${handle}.jsonl` });
    return !log.findings.length && log.history !== undefined && isFromLog(log.history.events);
  }
}

function withoutIncomplete(event: ConversationEvent): ConversationEvent {
  if (event.type !== 'turn_finished' || !event.usage?.incomplete) return event;
  const { incomplete: _incomplete, ...usage } = event.usage;
  return { ...event, usage };
}

/** Compares in steps, because long texts at once block the event loop. */
async function areSame(one: ConversationEvent[], other: ConversationEvent[]): Promise<boolean> {
  if (one.length !== other.length) return false;
  for (let from = 0; from < one.length; from += EVENTS_PER_COMPARISON) {
    const to = from + EVENTS_PER_COMPARISON;
    if (!isDeepStrictEqual(one.slice(from, to), other.slice(from, to))) return false;
    await nextLoop();
  }
  return true;
}
