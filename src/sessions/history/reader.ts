/**
 * Reads the history of a session from the store of its data directory.
 *
 * @remarks
 * Each event's `sequence` is its 1-based stored position. A message combined from streamed parts keeps
 * the position of the first one, so a gap does not by itself indicate lost events.
 *
 * @packageDocumentation
 */

import { ToolError } from '../../contracts/index.js';
import { canonicalPath } from '../../workspace/identity.js';
import { openState, state } from '../state.js';
import { historyToJsonl } from './jsonl.js';
import { historyPageRange, historyRangeBefore, paginateBefore, paginateHistory, type EarlierEvents, type HistoryPlace } from './page.js';
import type { HistoryStore, ToolStarted } from './store.js';
import type { History, HistoryPage, HistoryPageOptions } from './types.js';

async function openHistory(): Promise<HistoryStore> {
  await openState();
  return state().history;
}

/** @throws When there is no history, or it belongs to another workspace; the caller learns only that. */
function owned<T extends { workspace: string }>(history: T | null, workspace: string): T {
  if (history?.workspace !== canonicalPath(workspace)) throw new ToolError('SESSION_INVALID', 'History not found in this workspace.');
  return history;
}

/**
 * Loads the complete conversation history for a given session handle.
 *
 * @param handle - Validated session handle string (e.g. `syn_sess_abc123`).
 * @returns History snapshot, or null if no history exists.
 * @throws When the stored history is damaged or cannot be read.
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
 * @param from - The history to read, for a caller with a store of its own; by default that of the open state.
 * @returns Page object containing schemaVersion, sessionHandle, revision, events array, and nextCursor.
 */
export async function sessionHistory(
  handle: string,
  workspace: string,
  cursor?: string,
  limit = 50,
  options?: HistoryPageOptions,
  from?: HistoryStore,
): Promise<HistoryPage> {
  const store = from ?? (await openHistory());
  let range = historyPageRange(handle, undefined, limit, options);
  try {
    range = historyPageRange(handle, cursor, limit, options);
  } catch (err) {
    // Without a history of this workspace, that is what the caller learns, not what is wrong with the cursor.
    owned(await store.read(handle, range), workspace);
    throw err;
  }
  return paginateHistory(owned(await store.read(handle, range), workspace), handle, cursor, limit, options);
}

/**
 * The events before a place, also after the history got a new revision, for a reader that keeps what it
 * has read and so cannot start over with each batch that a running turn stores.
 *
 * @param from - As for {@link sessionHistory}.
 * @returns Null when the history of this workspace was removed or replaced.
 */
export async function sessionHistoryBefore(
  handle: string,
  workspace: string,
  place: HistoryPlace,
  limit: number,
  from?: HistoryStore,
): Promise<EarlierEvents | null> {
  const history = await (from ?? (await openHistory())).read(handle, historyRangeBefore(place, limit));
  if (history?.workspace !== canonicalPath(workspace)) return null;
  return paginateBefore(history, handle, place, limit);
}

/**
 * The tool that the latest turn of a session started last and has not finished.
 *
 * @param handle - Session handle to inspect.
 * @param workspace - Calling workspace path for ownership enforcement.
 * @returns The start of the tool, or null when there is none or the turn has ended.
 */
export async function runningTool(handle: string, workspace: string): Promise<ToolStarted | null> {
  return owned(await (await openHistory()).runningTool(handle), workspace).tool;
}

/**
 * Exports the history of a session as JSON Lines, as it is stored: with redacted credentials, but
 * with the home paths in the texts of messages.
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
 * @param from - As for {@link sessionHistory}.
 * @returns Map from turnId string to 1-based turn number.
 */
export async function getTurnMapping(handle: string, workspace: string, from?: HistoryStore): Promise<Map<string, number>> {
  const turns = await (from ?? (await openHistory())).turnIds(handle);
  if (turns?.workspace !== canonicalPath(workspace)) return new Map();
  return new Map(turns.turnIds.map((turnId, index) => [turnId, index + 1]));
}
