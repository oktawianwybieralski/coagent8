/**
 * The panel's screen as lines of text, in plain keyboard characters.
 *
 * @packageDocumentation
 */
import { formatDuration, formatUsd } from '../contracts/format.js';
import type { PanelEntry, PanelRoot, PanelSnapshot } from '../contracts/panel.js';
import { stripTerminalSequences } from '../security/redaction.js';

export interface ScreenSize {
  columns: number;
  rows: number;
}

/** What the screen shows besides the snapshot. */
export interface ScreenState {
  /** {@link entryKey} of the selected entry. */
  selected: string | null;
  filter: string;
  /** Whether typing goes into the filter. */
  filtering: boolean;
  history: {
    key: string;
    title: string;
    /** Null while the first page is read. */
    lines: string[] | null;
    olderCursor: string | null;
    loading: boolean;
    /** Lines scrolled up from the latest one. */
    offset: number;
  } | null;
}

export const initialState = (): ScreenState => ({ selected: null, filter: '', filtering: false, history: null });

/** Width from which the table has a column for model, effort, cost, workspace and progress. */
const WIDE_COLUMNS = 100;

export const entryKey = (entry: PanelEntry) => `${entry.dataDir} ${entry.id}`;

/** A heading, or an entry at a depth of its tree. */
export type PanelRow = { heading: string } | { entry: PanelEntry; depth: number };

/** A line that fits `width`, without anything a terminal would act on. */
function cut(text: string, width: number): string {
  const characters = [...stripTerminalSequences(text).replace(/[\x00-\x1f\x7f-\x9f]/g, ' ')];
  if (characters.length <= width) return characters.join('');
  return width < 4 ? characters.slice(0, width).join('') : `${characters.slice(0, width - 3).join('')}...`;
}

const column = (text: string, width: number) => cut(text, width).padEnd(width);

const shortId = (id: string) => id.replace(/^(task|root|syn_sess)_/, '').slice(0, 8);

const folderName = (workspace: string) => workspace.split(/[\\/]/).filter(Boolean).at(-1) ?? workspace;

const elapsedText = (entry: PanelEntry) => (entry.elapsedMs === null ? '-' : formatDuration(entry.elapsedMs));

const costText = (entry: PanelEntry) => (entry.cost ? `~$${formatUsd(entry.cost.usd)}` : 'unavailable');

function usageText(entry: PanelEntry): string {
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

function rootHeading(root: PanelRoot, extraMs: number): string {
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
  const group = (heading: string, entries: PanelEntry[]): PanelRow[] => {
    const rows = entryRows(entries, wanted, 0);
    return rows.length ? [{ heading }, ...rows] : [];
  };
  return [
    ...snapshot.roots.flatMap(root => {
      const rows = group(rootHeading(root, extraMs), root.tasks);
      // A root that was asked for is told about also without a task to list.
      return rows.length || wanted || snapshot.roots.length > 1 ? rows : [{ heading: rootHeading(root, extraMs) }];
    }),
    ...group('Tasks without a root', snapshot.tasks),
    ...group('Synchronous turns (only their server can stop them)', snapshot.turns),
  ];
}

/** An entry with the time that passed since the snapshot. */
const ticked = (entry: PanelEntry, extraMs: number): PanelEntry =>
  entry.state === 'running' && entry.elapsedMs !== null ? { ...entry, elapsedMs: entry.elapsedMs + extraMs } : entry;

function entryLine(entry: PanelEntry, depth: number, width: number): string {
  const name = `${'  '.repeat(Math.min(depth, 4))}${depth ? '- ' : ''}${entry.role ?? 'turn'}`;
  const first = `${column(entry.state, 12)} ${column(name, 14)} ${column(entry.backend, 6)}`;
  if (width < WIDE_COLUMNS) return `${first} ${column(elapsedText(entry), 8)} ${entry.model ?? ''}`;
  return `${first} ${column(entry.model ?? 'unavailable', 22)} ${column(entry.effort ?? '-', 7)} ${column(elapsedText(entry), 8)} ${column(entry.cost ? costText(entry) : '-', 9)} ${column(folderName(entry.workspace), 16)} ${entry.progress ?? ''}`;
}

/** What the lines of the list leave out about an entry. */
function details(entry: PanelEntry): string[] {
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
  const entries = rows.flatMap(row => ('entry' in row ? [row] : []));
  const selected = entries.find(row => entryKey(row.entry) === state.selected) ?? entries[0];
  const footer = state.filtering ? `filter: ${state.filter}_  (Enter keeps, Esc clears)` : 'arrows move, / filter, Enter history, q quit';
  const detail = selected && height >= 14 ? ['', ...details(ticked(selected.entry, extraMs))] : [];
  const body = Math.max(1, height - header.length - detail.length - 1);
  const list = rows.map(row =>
    'heading' in row
      ? row.heading
      : `${row.entry === selected?.entry ? '>' : ' '} ${entryLine(ticked(row.entry, extraMs), row.depth, width)}`,
  );
  if (!list.length) list.push(state.filter ? 'No entry matches the filter.' : 'No agents to show. --all includes older ones.');
  // The selected entry stays in view, in the middle where the list is longer than its room.
  const at = selected ? rows.findIndex(row => 'entry' in row && row.entry === selected.entry) : 0;
  const top = Math.max(0, Math.min(at - Math.floor(body / 2), list.length - body));
  const shown = list.slice(top, top + body);
  return fit([...header, ...shown, ...Array(body - shown.length).fill(''), ...detail, footer]);
}

/** The whole list without a screen around it, for one look without a terminal. */
export function renderPlain(snapshot: PanelSnapshot, columns: number): string[] {
  const rows = panelRows(snapshot);
  const list = rows.map(row => ('heading' in row ? row.heading : `  ${entryLine(row.entry, row.depth, columns)}`));
  return [...headerLines(snapshot), ...(list.length ? list : ['No agents to show. --all includes older ones.'])].map(line =>
    cut(line, columns).trimEnd(),
  );
}
