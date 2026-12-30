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
import { getTurnMapping, sessionHistory } from '../sessions/history/reader.js';
import { formatSessionHistoryText } from '../sessions/session-cli.js';
import { canonicalPath, isSameOrInside } from '../workspace/identity.js';
import { buildSnapshot, panelText, type PanelScope } from './snapshot.js';
import { createDataSource, type PanelDataSource } from './source.js';
import { plainText } from './text.js';

/** Events of one page of a history. */
const HISTORY_PAGE = 50;

export interface HistoryLines {
  lines: string[];
  /** Continues toward older events. */
  olderCursor: string | null;
}

export interface PanelReader {
  snapshot(): Promise<PanelSnapshot>;
  /** A page of the history of an entry's session, the latest one without a cursor. */
  history(entry: PanelEntry, cursor?: string): Promise<HistoryLines>;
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

  /** Chosen once, so that the panel does not change what it shows while it runs. */
  function chooseScope(): PanelScope {
    if (workspaces?.length) return { workspace: workspaces.map(dir => canonicalPath(gitTop(dir) ?? dir)), root, all };
    let workspace: string | undefined;
    // A root names its tasks itself.
    if (cwd && !root) {
      const here = canonicalPath(cwd);
      const home = canonicalPath(os.homedir());
      const top = gitTop(cwd);
      const recorded = sources
        .flatMap(source => [...source.records().tasks.map(({ task }) => task), ...source.records().sessions])
        .flatMap(record => recordedPath(record.workspace))
        // A record of the home or a root directory would take in every project below it.
        .filter(candidate => isSameOrInside(here, candidate) && path.dirname(candidate) !== candidate && candidate !== home);
      workspace = top ? canonicalPath(top) : recorded.sort((a, b) => b.length - a.length)[0];
    }
    return { workspace, root, all };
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
      for (const source of sources) {
        if (panelText(source.dataDir, 1024) !== entry.dataDir) continue;
        const store = source.store();
        const { tasks, sessions } = source.records();
        const record =
          entry.kind === 'task'
            ? tasks.find(stored => stored.handle === entry.id)?.task
            : sessions.find(session => session.sessionHandle === entry.id);
        if (!store || !record) break;
        const page = await sessionHistory(record.sessionHandle, record.workspace, cursor, HISTORY_PAGE, { from: 'end' }, store.history);
        const turns = await getTurnMapping(record.sessionHandle, record.workspace, store.history);
        const text = formatSessionHistoryText(panelText(record.sessionHandle), { events: page.events }, turns);
        return { lines: redactPublicContent(plainText(text)).split(/\r?\n/), olderCursor: page.nextCursor };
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
