/**
 * The live panel's reader: snapshots of the agents of the data directories, and the history of an entry.
 *
 * @packageDocumentation
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { PanelEntry, PanelSnapshot } from '../contracts/panel.js';
import { redactPublicContent } from '../security/redaction.js';
import { isListedServerAlive } from '../sessions/activity.js';
import { getTurnMapping, sessionHistory, sessionHistoryBefore } from '../sessions/history/reader.js';
import type { PaginatedHistoryEvent } from '../sessions/history/types.js';
import { formatSessionHistoryText } from '../sessions/session-cli.js';
import { canonicalPath, isSameOrInside } from '../workspace/identity.js';
import { buildSnapshot, panelText, type PanelScope } from './snapshot.js';
import { createDataSource, quotable, type PanelDataSource } from './source.js';
import { plainText } from './text.js';

/** Events of one page of a history. */
const HISTORY_PAGE = 50;

/** What has been read of a history, from which the older events are read. */
export interface HistoryCursor {
  dataDir: string;
  handle: string;
  workspace: string;
  /** Oldest first; they are formatted together each time, so that they read as one text. */
  events: PaginatedHistoryEvent[];
  turns: Map<string, number>;
}

export interface HistoryLines {
  /** All that has been read, the latest last. */
  lines: string[];
  /** Continues toward older events. */
  olderCursor: HistoryCursor | null;
}

export interface PanelReader {
  snapshot(): Promise<PanelSnapshot>;
  /** The latest page of the history of an entry's session; with a cursor, one page more before what it holds. */
  history(entry: PanelEntry, cursor?: HistoryCursor): Promise<HistoryLines>;
  /** The data directory that a snapshot shows by this text; none when it could be several. */
  dataDirOf(shown: string): string | undefined;
  close(): void;
}

export interface PanelReaderOptions {
  /** A function is asked at each snapshot, and a directory it names for the first time is read from then on. */
  dataDirs: string[] | (() => string[]);
  root?: string;
  all?: boolean;
  /** The directory the panel was started in: inside a workspace, that workspace is shown; without it, all. */
  cwd?: string;
  /** The workspaces to show instead of the one `cwd` lies in: each as a panel started in it would. */
  workspaces?: string[];
  now?: () => number;
}

/** The canonical path of a recorded workspace; none when the system does not let it be told. */
function recordedPath(workspace: string): string[] {
  try {
    return [canonicalPath(workspace)];
  } catch {
    // It can lie where this user may not look: such a record names no workspace.
    return [];
  }
}

/** The nearest directory from `cwd` up that holds a `.git`, told without starting Git. */
function gitTop(cwd: string): string | undefined {
  for (let dir = path.resolve(cwd); ; dir = path.dirname(dir)) {
    if (fs.existsSync(path.join(dir, '.git'))) return dir;
    if (path.dirname(dir) === dir) return undefined;
  }
}

function historyLines(handle: string, events: PaginatedHistoryEvent[], turns: Map<string, number>): string[] {
  // Each text is made plain on its own: an unfinished terminal sequence must not take the later events with
  // it. The parts of a message are joined by now, and no page note belongs between them.
  const plain = events.map(event =>
    event.type === 'user_message' || event.type === 'assistant_message'
      ? { ...event, text: plainText(event.text), fragment: undefined }
      : quotable(event),
  );
  const text = formatSessionHistoryText(panelText(handle), { events: plain }, turns);
  return redactPublicContent(plainText(text)).split(/\r?\n/);
}

/** Puts an older page before the events held, joining the parts of a message that was split between them. */
function joined(older: PaginatedHistoryEvent[], held: PaginatedHistoryEvent[]): PaginatedHistoryEvent[] {
  const last = older.at(-1);
  const [first, ...rest] = held;
  if (!last || !first || last.sequence !== first.sequence) return [...older, ...held];
  // The fragment is that of the older part: it says from where the message is held now.
  const whole = 'text' in last && 'text' in first ? { ...last, text: last.text + first.text } : last;
  return [...older.slice(0, -1), whole, ...rest];
}

export function createPanelReader({ dataDirs, root, all, cwd, workspaces, now = Date.now }: PanelReaderOptions): PanelReader {
  const found = new Map<string, PanelDataSource>();
  let sources: PanelDataSource[] = [];
  /** Adds only: a directory that is gone stays, with its warning. */
  function findSources(): void {
    for (const dir of typeof dataDirs === 'function' ? dataDirs() : dataDirs) {
      if (!found.has(dir)) found.set(dir, createDataSource(dir));
    }
    sources = [...found.values()];
  }
  let scope: PanelScope | undefined;

  /**
   * The workspace a panel started in `dir` shows: its Git work tree, else the nearest recorded workspace that
   * contains it.
   */
  function workspaceAround(dir: string): string | undefined {
    const top = gitTop(dir);
    if (top) return canonicalPath(top);
    const here = canonicalPath(dir);
    const home = canonicalPath(os.homedir());
    const recorded = sources
      .flatMap(source => [...source.records().tasks.map(({ task }) => task), ...source.records().sessions])
      .flatMap(record => recordedPath(record.workspace))
      // A record of the home or a root directory would take in every project below it.
      .filter(candidate => isSameOrInside(here, candidate) && path.dirname(candidate) !== candidate && candidate !== home);
    return recorded.sort((a, b) => b.length - a.length)[0];
  }

  /** Chosen once, so that the panel does not change what it shows while it runs. */
  function chooseScope(): PanelScope {
    // A directory that was named stays the choice without either: it never widens to all.
    if (workspaces?.length) return { workspace: workspaces.map(dir => workspaceAround(dir) ?? canonicalPath(dir)), root, all };
    // A root names its tasks itself.
    return { workspace: cwd && !root ? workspaceAround(cwd) : undefined, root, all };
  }

  /** One page more before what a cursor holds. */
  async function earlier(cursor: HistoryCursor): Promise<HistoryLines> {
    const { dataDir, handle, workspace, events } = cursor;
    const store = found.get(dataDir)?.store();
    if (!store) throw new Error('The history cannot be read now.');
    const oldest = events[0]!;
    const offset = oldest.fragment?.offsetBytes;
    const part = offset && 'text' in oldest ? { offset, text: oldest.text } : undefined;
    const place = { sequence: oldest.sequence, turnId: oldest.turnId, part };
    const page = await sessionHistoryBefore(handle, workspace, place, HISTORY_PAGE, store.history);
    if (!page) {
      const gone = 'The history was removed or replaced meanwhile; older events cannot be read.';
      return { lines: [gone, '', ...historyLines(handle, events, cursor.turns)], olderCursor: null };
    }
    const all = joined(page.events, page.isReadAgain ? events.slice(1) : events);
    const turns = new Map([...cursor.turns, ...(await getTurnMapping(handle, workspace, store.history))]);
    return { lines: historyLines(handle, all, turns), olderCursor: page.hasEarlier ? { ...cursor, events: all, turns } : null };
  }

  return {
    async snapshot() {
      findSources();
      for (const source of sources) await source.refresh();
      scope ??= chooseScope();
      return buildSnapshot(
        sources.map(source => ({
          dataDir: source.dataDir,
          records: source.records(),
          warnings: source.warnings(),
          isAlive: (pid, identity) => isListedServerAlive(source.dataDir, pid, identity),
        })),
        scope,
        now(),
      );
    },
    async history(entry, cursor) {
      if (cursor) return earlier(cursor);
      for (const source of sources) {
        if (panelText(source.dataDir, 1024) !== entry.dataDir) continue;
        const store = source.store();
        const { tasks, sessions } = source.records();
        const record =
          entry.kind === 'task'
            ? tasks.find(stored => stored.handle === entry.id)?.task
            : sessions.find(session => session.sessionHandle === entry.id);
        if (!store || !record) break;
        const { sessionHandle: handle, workspace } = record;
        const page = await sessionHistory(handle, workspace, undefined, HISTORY_PAGE, { from: 'end' }, store.history);
        const turns = await getTurnMapping(handle, workspace, store.history);
        const read = { dataDir: source.dataDir, handle, workspace, events: page.events, turns };
        return { lines: historyLines(handle, page.events, turns), olderCursor: page.nextCursor === null ? null : read };
      }
      return { lines: ['No history of this entry can be read.'], olderCursor: null };
    },
    dataDirOf(shown) {
      const named = sources.filter(source => panelText(source.dataDir, 1024) === shown);
      return named.length === 1 ? named[0]!.dataDir : undefined;
    },
    close() {
      for (const source of sources) source.close();
    },
  };
}
