/**
 * Reads the history of a session from the store of its data directory.
 *
 * @remarks
 * Each event's `sequence` is its 1-based stored position. A message combined from streamed parts keeps
 * the position of the first one, so gaps are expected and do not indicate lost events.
 *
 * @packageDocumentation
 */

import { canonicalPath } from '../../workspace/identity.js';
import { openState, state } from '../state.js';
import { historyToJsonl } from './jsonl.js';
import { historyPageRange, paginateHistory } from './page.js';
import type { HistoryStore, ToolStarted } from './store.js';
import type { History, HistoryPage, HistoryPageOptions } from './types.js';

async function openHistory(): Promise<HistoryStore> {
  await openState();
  return state().history;
}

/** @throws When there is no history, or it belongs to another workspace; the caller learns only that. */
function owned<T extends { workspace: string }>(history: T | null, workspace: string): T {
  if (history?.workspace !== canonicalPath(workspace)) throw new Error('History not found in this workspace.');
  return history;
}

/**
 * Loads the complete conversation history for a given session handle.
 *
 * @param handle - Validated session handle string (e.g. `syn_sess_abc123`).
 * @returns History snapshot, or null if no history exists.
 * @throws When the stored history is damaged, in files beyond a torn last line, or cannot be read.
 */
export async function getHistory(handle: string): Promise<History | null> {
  return (await openHistory()).read(handle);
}

/**
 * Paginates through conversation history events for a given session handle.
 *
 * @remarks
 * `from: 'end'` gives the latest events, and `since` the events since a time. The database searches for
 * the place where the page begins and does not read the events on the way there.
 *
 * @param handle - Session handle to paginate.
 * @param workspace - Calling workspace path for ownership enforcement.
 * @param cursor - Optional opaque continuation cursor from a previous page.
 * @param limit - Page size limit (1..100, default 50).
 * @param options - Optional paging edge (`start` or `end`) and filters.
 * @returns Page object containing schemaVersion, sessionHandle, revision, events array, and nextCursor.
 */
export async function sessionHistory(
  handle: string,
  workspace: string,
  cursor?: string,
  limit = 50,
  options?: HistoryPageOptions,
): Promise<HistoryPage> {
  const range = historyPageRange(handle, cursor, limit, options);
  const history = owned(await (await openHistory()).read(handle, range), workspace);
  return paginateHistory(history, handle, cursor, limit, options);
}

/**
 * The tool a session runs now: the one its latest turn started last and has not finished.
 *
 * @param handle - Session handle to inspect.
 * @param workspace - Calling workspace path for ownership enforcement.
 * @returns The start of the tool, or null when none runs.
 */
export async function runningTool(handle: string, workspace: string): Promise<ToolStarted | null> {
  return owned(await (await openHistory()).runningTool(handle), workspace).tool;
}

/**
 * Exports the history of a session as JSON Lines, as it is stored: with redacted credentials, but not
 * with what is redacted from public output only, such as home paths.
 *
 * @param handle - Session handle to export.
 * @param workspace - Calling workspace path for ownership enforcement.
 * @returns A header line and one line for each event.
 */
export async function exportHistory(handle: string, workspace: string): Promise<string> {
  return historyToJsonl(owned(await getHistory(handle), workspace));
}

/**
 * Builds a mapping of turnId UUIDs to 1-based chronological turn sequence numbers.
 *
 * @param handle - Session handle to inspect.
 * @param workspace - Calling workspace path.
 * @returns Map from turnId string to 1-based turn number.
 */
export async function getTurnMapping(handle: string, workspace: string): Promise<Map<string, number>> {
  const h = await getHistory(handle);
  const map = new Map<string, number>();
  if (!h || h.workspace !== canonicalPath(workspace)) return map;
  let turn = 0;
  for (const e of h.events) {
    if (!map.has(e.turnId)) {
      turn++;
      map.set(e.turnId, turn);
    }
  }
  return map;
}
