/**
 * What a key does on the panel's screen.
 *
 * @packageDocumentation
 */
import type { PanelEntry, PanelSnapshot } from '../contracts/panel.js';
import { entryKey, historyLines, panelRows, type ScreenSize, type ScreenState } from './view.js';

/** A key as `readline.emitKeypressEvents` reports it. */
export interface Key {
  name?: string;
  ctrl?: boolean;
  meta?: boolean;
}

export interface KeyOutcome {
  state: ScreenState;
  quit?: true;
  /** The history to read: of an entry, from `cursor` on for an older page. */
  read?: { entry: PanelEntry; cursor?: string };
}

const listed = (snapshot: PanelSnapshot, filter: string) =>
  panelRows(snapshot, filter).flatMap(row => ('entry' in row ? [row.entry] : []));

const STEPS: Record<string, (page: number) => number> = {
  up: () => -1,
  down: () => 1,
  pageup: page => -page,
  pagedown: page => page,
  home: () => -Infinity,
  end: () => Infinity,
};

function moved(snapshot: PanelSnapshot, state: ScreenState, step: number): ScreenState {
  const entries = listed(snapshot, state.filter);
  if (!entries.length) return state;
  const at = Math.max(
    0,
    entries.findIndex(entry => entryKey(entry) === state.selected),
  );
  const next = Math.max(0, Math.min(entries.length - 1, at + step));
  return { ...state, selected: entryKey(entries[next]!) };
}

function inHistory(snapshot: PanelSnapshot, state: ScreenState, key: Key, size: ScreenSize): KeyOutcome {
  const history = state.history!;
  if (key.name === 'escape' || key.name === 'backspace' || key.name === 'left') return { state: { ...state, history: null } };
  const step = STEPS[key.name ?? ''];
  if (!step || !history.lines) return { state };
  const page = Math.max(1, size.rows - 2);
  const top = Math.max(0, historyLines(history.lines, size.columns - 1).length - page);
  // Up is back in time: further from the latest line.
  const offset = Math.max(0, Math.min(top, history.offset - step(page)));
  const next = { ...state, history: { ...history, offset } };
  const entry = listed(snapshot, '').find(candidate => entryKey(candidate) === history.key);
  if (step(page) < 0 && history.offset >= top && history.olderCursor && !history.loading && entry) {
    return { state: { ...next, history: { ...next.history, loading: true } }, read: { entry, cursor: history.olderCursor } };
  }
  return { state: next };
}

/**
 * @param text - The characters the key types, if any.
 * @returns The new state and what the caller has to do for it.
 */
export function pressKey(
  snapshot: PanelSnapshot,
  state: ScreenState,
  text: string | undefined,
  key: Key,
  size: ScreenSize,
): KeyOutcome {
  if (key.ctrl && key.name === 'c') return { state, quit: true };
  const page = Math.max(1, size.rows - 10);
  if (state.filtering) {
    const filtered = (filter: string) => ({ state: { ...state, filter, selected: null } });
    if (key.name === 'escape') return { state: { ...state, filter: '', filtering: false } };
    if (key.name === 'return' || key.name === 'enter') return { state: { ...state, filtering: false } };
    if (key.name === 'backspace') return filtered([...state.filter].slice(0, -1).join(''));
    if (key.name === 'up' || key.name === 'down') return { state: moved(snapshot, state, STEPS[key.name]!(page)) };
    // A printable character; control keys and escape sequences start below the space.
    if (text && !key.ctrl && !key.meta && text >= ' ' && text !== '\x7f') return filtered(state.filter + text);
    return { state };
  }
  if (text === 'q') return { state, quit: true };
  if (state.history) return inHistory(snapshot, state, key, size);
  if (text === '/') return { state: { ...state, filtering: true } };
  if (key.name === 'escape') return { state: { ...state, filter: '' } };
  const step = STEPS[key.name ?? ''];
  if (step) return { state: moved(snapshot, state, step(page)) };
  if (key.name === 'return' || key.name === 'enter') {
    const entries = listed(snapshot, state.filter);
    const entry = entries.find(candidate => entryKey(candidate) === state.selected) ?? entries[0];
    if (!entry) return { state };
    const title = `History of ${entry.role ?? 'turn'} ${entry.id} (session ${entry.sessionHandle})`;
    return {
      state: {
        ...state,
        selected: entryKey(entry),
        history: { key: entryKey(entry), title, lines: null, olderCursor: null, loading: true, offset: 0 },
      },
      read: { entry },
    };
  }
  return { state };
}
