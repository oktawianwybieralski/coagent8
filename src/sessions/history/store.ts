/**
 * What the history of sessions needs from the place it is kept in.
 *
 * @remarks
 * A store keeps the events it is given: they are redacted before, and it numbers and dates them. It combines the
 * parts of a streamed message.
 *
 * @packageDocumentation
 */

import type { AdapterEvent, ConversationEvent } from '../../contracts/index.js';
import type { RecordWait } from '../record-update.js';
import type { HistoryPageRange } from './page.js';
import type { History, HistoryTurn } from './types.js';

/** The start of a tool call. */
export type ToolStarted = Extract<ConversationEvent, { type: 'tool_started' }>;

/**
 * Stores events of a turn in their order. The first call also removes what has expired of other sessions.
 * @param events - An `assistant_delta` continues the message with its id; an `assistant_message` replaces
 * the one with its id in the same turn, a `turn_finished` the one of its turn.
 * @param wait - Bounds the wait for access to the history; a later wait of the same write can be outside of it.
 * @throws When a size limit is reached, or the events cannot be stored.
 */
export type HistoryAppender = (events: AdapterEvent[], wait?: RecordWait) => Promise<void>;

/** What a removal of old histories spares, and how long it may wait. */
export interface PruneOptions {
  /** Session whose history stays, whatever its age. */
  keep?: string;
  /** Bounds the wait for other processes. */
  wait?: RecordWait;
}

/** The histories of one data directory. */
export interface HistoryStore {
  /**
   * The history of a session, or null when there is none.
   * @param range - The events the caller needs; there can be more.
   */
  read(handle: string, range?: HistoryPageRange): Promise<History | null>;
  /**
   * The tool the latest turn started last and has not finished, with the workspace of the history. A
   * finish ends every start of its id, and no tool runs in a turn that has a `turn_finished`.
   */
  runningTool(handle: string): Promise<{ workspace: string; tool: ToolStarted | null } | null>;
  /** The turns of a history in the order of their first events, with the workspace of the history. */
  turnIds(handle: string): Promise<{ workspace: string; turnIds: string[] } | null>;
  appender(turn: HistoryTurn): HistoryAppender;
  /**
   * Removes a history with all its content, also what an earlier removal of it left.
   * @param workspace - The caller's workspace.
   * @param recordedWorkspace - Workspace in the session's own record, when there is one.
   * @returns Names of what was removed; empty when nothing was stored.
   * @throws When what is stored, or the session's record, names another workspace, or when not everything
   * could be removed; the message then says what stays.
   */
  remove(handle: string, workspace: string, recordedWorkspace?: string | null): Promise<string[]>;
  /**
   * Removes histories that have expired, and the oldest ones over the total limit, but none whose
   * session has a running turn.
   * @throws When the limit is still exceeded.
   */
  prune(options?: PruneOptions): Promise<void>;
}
