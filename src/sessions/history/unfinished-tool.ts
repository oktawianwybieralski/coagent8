/**
 * Which tool of a turn still runs, told from its events.
 *
 * @packageDocumentation
 */

import type { ConversationEvent } from '../../contracts/index.js';
import type { ToolStarted } from './store.js';

/**
 * Matches the starts and finishes of tools by their id only: of two starts of an id the later one
 * counts, and a finish ends both.
 * @param turn - Events of one turn, in their order.
 * @returns The tool that started last without a finish, and whether a finish had no start among them.
 */
export function unfinishedTool(turn: readonly ConversationEvent[]): { tool: ToolStarted | null; unmatched: boolean } {
  const open = new Map<string, ToolStarted>();
  let unmatched = false;
  for (const e of turn) {
    if (e.type === 'tool_started') {
      // A key that is set again keeps its old place.
      open.delete(e.toolId);
      open.set(e.toolId, e);
    } else if (e.type === 'tool_finished' && !open.delete(e.toolId)) unmatched = true;
  }
  return { tool: [...open.values()].at(-1) ?? null, unmatched };
}
