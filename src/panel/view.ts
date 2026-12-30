/**
 * The panel's screen as lines of text, in plain keyboard characters.
 *
 * @packageDocumentation
 */
import { formatDuration, formatUsd } from '../contracts/format.js';
import type { PanelEntry, PanelRoot, PanelSnapshot } from '../contracts/panel.js';
import { stripTerminalSequences } from '../security/redaction.js';
import { cancelQuestion, type PanelSelection } from './cancel-words.js';
import type { HistoryCursor } from './reader.js';
import { shortId } from './text.js';

export interface ScreenSize {
  columns: number;
  rows: number;
}

/** What the screen shows besides the snapshot. */
export interface ScreenState {
  /** {@link selectionKey} of the selected entry or root. */
  selected: string | null;
  filter: string;
  /** Whether typing goes into the filter. */
  filtering: boolean;
  history: {
    /** As it was listed at the opening: it can leave the list while its history is read. */
    entry: PanelEntry;
    title: string;
    /** Null while the first page is read. */
    lines: string[] | null;
    olderCursor: HistoryCursor | null;
    loading: boolean;
    /** Lines scrolled up from the latest one. */
    offset: number;
  } | null;
  /** {@link selectionKey} of what the screen asks to cancel. */
  confirm: string | null;
  /** What is told while a cancel waits for its end. */
  cancelling: string | null;
  /** What came of a cancel or why nothing is asked, until the next key on the list. */
  notice: string | null;
}

export const initialState = (): ScreenState => ({
  selected: null,
  filter: '',
  filtering: false,
  history: null,
  confirm: null,
  cancelling: null,
  notice: null,
});

/** Width from which the table has a column for model, effort, cost, workspace and progress. */
const WIDE_COLUMNS = 100;

export const entryKey = (entry: PanelEntry) => `${entry.dataDir} ${entry.id}`;

export const selectionKey = (selection: PanelSelection) =>
  'root' in selection ? `${selection.root.dataDir} ${selection.root.rootHandle}` : entryKey(selection.entry);

/** A heading, that of a root with the root, or an entry at a depth of its tree. */
export type PanelRow = { heading: string } | { heading: string; root: PanelRoot } | { entry: PanelEntry; depth: number };

/** A row the arrows stop at. */
export type SelectableRow = Exclude<PanelRow, { heading: string }> | Extract<PanelRow, { root: PanelRoot }>;

export const selectableRows = (rows: PanelRow[]) => rows.filter((row): row is SelectableRow => 'entry' in row || 'root' in row);

/** The row with this key, else the first entry, or the first root when there is no entry. */
export const selectedRow = (rows: SelectableRow[], key: string | null) =>
  rows.find(row => selectionKey(row) === key) ?? rows.find(row => 'entry' in row) ?? rows[0];

/** A line that fits `width`, without anything a terminal would act on. */
function cut(text: string, width: number): string {
  const characters = [...stripTerminalSequences(text).replace(/[\x00-\x1f\x7f-\x9f]/g, ' ')];
  if (characters.length <= width) return characters.join('');
  return width < 4 ? characters.slice(0, width).join('') : `${characters.slice(0, width - 3).join('')}...`;
}

const column = (text: string, width: number) => cut(text, width).padEnd(width);

export const folderName = (workspace: string) => workspace.split(/[\\/]/).filter(Boolean).at(-1) ?? workspace;

export const elapsedText = (entry: PanelEntry) => (entry.elapsedMs === null ? '-' : formatDuration(entry.elapsedMs));

export const costText = (entry: PanelEntry) => (entry.cost ? `~$${formatUsd(entry.cost.usd)}` : 'unavailable');

export function usageText(entry: PanelEntry): string {
  const { inputTokens, outputTokens } = entry.usage ?? {};
  if (inputTokens === undefined && outputTokens === undefined) return 'unavailable';
  return `${inputTokens ?? '?'} in, ${outputTokens ?? '?'} out${entry.usage?.incomplete ? ' (incomplete)' : ''}`;
}

function matches(entry: PanelEntry, filter: string): boolean {
  return [entry.id, entry.role, entry.backend, entry.model, entry.state, entry.workspace, entry.progress]
    .join(' ')
    .toLowerCase()
    .includes(filter);
}

/** The entries of a tree that match or have a match below, in the order they are listed. */
function entryRows(entries: PanelEntry[], filter: string, depth: number): PanelRow[] {
  return entries.flatMap(entry => {
    const below = entryRows(entry.children, filter, depth + 1);
    return below.length || !filter || matches(entry, filter) ? [{ entry, depth }, ...below] : [];
  });
}

export function rootHeading(root: PanelRoot, extraMs: number): string {
  const spent = root.runningMs + (root.running ? extraMs : 0);
  const grace = root.graceMs ? ` (+${formatDuration(root.graceMs)} grace)` : '';
  return `Root ${shortId(root.rootHandle)} ${root.state}: ran ${formatDuration(spent)} of ${formatDuration(root.limitMs)}${grace}, calls ${root.calls}/${root.maxCalls}`;
}

/**
 * The list of the screen.
 * @param extraMs - Time since the snapshot, which running timers add.
 */
export function panelRows(snapshot: PanelSnapshot, filter = '', extraMs = 0): PanelRow[] {
  const wanted = filter.toLowerCase();
  const group = (heading: PanelRow, entries: PanelEntry[], within = wanted): PanelRow[] => {
    const rows = entryRows(entries, within, 0);
    return rows.length ? [heading, ...rows] : [];
  };
  return [
    ...snapshot.roots.flatMap(root => {
      const heading = { heading: rootHeading(root, extraMs), root };
      // From its start only: a few letters inside a handle match by chance.
      const isNamed = !!wanted && [root.rootHandle, shortId(root.rootHandle)].some(handle => handle.startsWith(wanted));
      const rows = group(heading, root.tasks, isNamed ? '' : wanted);
      // A root that was asked for is told about also without a task to list.
      const isAskedFor = isNamed || (!wanted && snapshot.roots.length === 1);
      return rows.length || !isAskedFor ? rows : [heading];
    }),
    ...group({ heading: 'Tasks without a root' }, snapshot.tasks),
    ...group({ heading: 'Synchronous turns (only their server can stop them)' }, snapshot.turns),
  ];
}

/** What a key stands for in the whole list, whatever the filter; undefined when it is no longer listed. */
export const findSelection = (snapshot: PanelSnapshot, key: string): PanelSelection | undefined =>
  selectableRows(panelRows(snapshot)).find(row => selectionKey(row) === key);

/** An entry with the time that passed since the snapshot. */
const ticked = (entry: PanelEntry, extraMs: number): PanelEntry =>
  entry.state === 'running' && entry.elapsedMs !== null ? { ...entry, elapsedMs: entry.elapsedMs + extraMs } : entry;

function entryLine(entry: PanelEntry, depth: number, width: number): string {
  const name = `${'  '.repeat(Math.min(depth, 4))}${depth ? '- ' : ''}${entry.role ?? 'turn'}`;
  const first = `${column(entry.state, 12)} ${column(name, 14)} ${column(entry.backend, 6)}`;
  if (width < WIDE_COLUMNS) return `${first} ${column(elapsedText(entry), 8)} ${entry.model ?? ''}`;
  return `${first} ${column(entry.model ?? 'unavailable', 22)} ${column(entry.effort ?? '-', 7)} ${column(elapsedText(entry), 8)} ${column(entry.cost ? costText(entry) : '-', 9)} ${column(folderName(entry.workspace), 16)} ${entry.progress ?? ''}`;
}

/** What the lines of the list leave out about an entry or a root. */
function details(selection: PanelSelection): string[] {
  if ('root' in selection) {
    const { rootHandle, state, runningTasks, dataDir } = selection.root;
    return [`root ${rootHandle} | ${state} | ${runningTasks} running task(s)`, `data ${dataDir}`];
  }
  const { entry } = selection;
  return [
    `${entry.kind} ${entry.id} | ${entry.role ?? 'turn'} | ${entry.backend} | model ${entry.model ?? 'unavailable'} | effort ${entry.effort ?? 'unavailable'}`,
    `${entry.state} ${elapsedText(entry)} | usage ${usageText(entry)} | cost ${costText(entry)}${entry.cost ? ` (${entry.cost.source})` : ''}`,
    `workspace ${entry.workspace}`,
    `progress ${entry.progress ?? 'unavailable'} | data ${entry.dataDir}`,
  ];
}

function headerLines(snapshot: PanelSnapshot): string[] {
  const running = panelRows(snapshot).filter(row => 'entry' in row && row.entry.state === 'running').length;
  return [
    `CoAgent8 agents: ${running} running | ${snapshot.workspace ? `workspace ${snapshot.workspace}` : 'all workspaces'}`,
    `Data: ${snapshot.sources.map(source => source.dataDir).join('; ')}`,
    ...snapshot.sources.flatMap(source =>
      source.warnings.map(warning => `Warning (${warning.kind}) ${source.dataDir}: ${warning.message}`),
    ),
  ];
}

/** Breaks a long line, so that a history is read whole. */
function wrap(line: string, width: number): string[] {
  const characters = [...stripTerminalSequences(line)];
  const parts: string[] = [];
  for (let start = 0; start === 0 || start < characters.length; start += width) parts.push(characters.slice(start, start + width).join(''));
  return parts;
}

/** Breaks a text between words. */
function wrapWords(text: string, width: number): string[] {
  const lines = [''];
  for (const word of text.split(' ')) {
    const last = lines.at(-1)!;
    if (last && last.length + 1 + word.length > width) lines.push(word);
    else lines[lines.length - 1] = last ? `${last} ${word}` : word;
  }
  return lines.flatMap(line => wrap(line, width));
}

/** The lines of a history at a width. */
export const historyLines = (lines: string[], width: number) => lines.flatMap(line => wrap(line, Math.max(1, width)));

function historyScreen(history: NonNullable<ScreenState['history']>, width: number, height: number): string[] {
  const all = history.lines ? historyLines(history.lines, width) : ['Reading the history...'];
  const body = Math.max(1, height - 2);
  const offset = Math.min(history.offset, Math.max(0, all.length - body));
  const end = all.length - offset;
  const shown = all.slice(Math.max(0, end - body), end);
  const older = history.loading ? ' | reading...' : history.olderCursor ? ' | older events: scroll up' : '';
  return [history.title + older, ...shown, ...Array(body - shown.length).fill(''), 'arrows and PageUp/PageDown scroll, Esc back, q quit'];
}

/**
 * The screen: at most `size.rows` lines of at most `size.columns` characters.
 * @param extraMs - Time since the snapshot, which running timers add.
 */
export function render(snapshot: PanelSnapshot, size: ScreenSize, state: ScreenState, extraMs = 0): string[] {
  const width = Math.max(1, size.columns);
  const height = Math.max(1, size.rows);
  const fit = (lines: string[]) => lines.slice(0, height).map(line => cut(line, width));
  if (state.history) return fit(historyScreen(state.history, width, height));

  const header = headerLines(snapshot);
  const rows = panelRows(snapshot, state.filter, extraMs);
  const selected = selectedRow(selectableRows(rows), state.selected);
  const asked = state.confirm === null ? undefined : findSelection(snapshot, state.confirm);
  const told = asked ? cancelQuestion(asked) : (state.notice ?? state.cancelling);
  const footer = state.filtering
    ? `filter: ${state.filter}_  (Enter keeps, Esc clears)`
    : 'arrows move, / filter, Enter history, c cancel, q quit';
  const about = selected && 'entry' in selected ? { entry: ticked(selected.entry, extraMs) } : selected;
  const detail = told ? ['', ...wrapWords(told, width)] : about && height >= 14 ? ['', ...details(about)] : [];
  const body = Math.max(1, height - header.length - detail.length - 1);
  const list = rows.map(row =>
    'heading' in row
      ? `${row === selected ? '> ' : ''}${row.heading}`
      : `${row === selected ? '>' : ' '} ${entryLine(ticked(row.entry, extraMs), row.depth, width)}`,
  );
  if (!list.length) list.push(state.filter ? 'No entry matches the filter.' : 'No agents to show. --all includes older ones.');
  // The selected entry stays in view, in the middle where the list is longer than its room.
  const at = selected ? rows.indexOf(selected) : 0;
  const top = Math.max(0, Math.min(at - Math.floor(body / 2), list.length - body));
  const shown = list.slice(top, top + body);
  const lines = [...header, ...shown, ...Array(body - shown.length).fill(''), ...detail, footer];
  // On a screen that is too short, a question or an answer stays rather than the header.
  return fit(told ? lines.slice(-height) : lines);
}

/** The whole list without a screen around it, for one look without a terminal. */
export function renderPlain(snapshot: PanelSnapshot, columns: number): string[] {
  const rows = panelRows(snapshot);
  const list = rows.map(row => ('heading' in row ? row.heading : `  ${entryLine(row.entry, row.depth, columns)}`));
  return [...headerLines(snapshot), ...(list.length ? list : ['No agents to show. --all includes older ones.'])].map(line =>
    cut(line, columns).trimEnd(),
  );
}
