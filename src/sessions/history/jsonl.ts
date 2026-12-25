/**
 * The history of a session as JSON Lines: a header, then one line for each event.
 *
 * @packageDocumentation
 */

import type { History } from './types.js';

/** The first line; readers of 0.8 take the workspace and the next sequence from it. */
export function historyHeader({
  sessionHandle,
  workspace,
  nextSequence,
}: Pick<History, 'sessionHandle' | 'workspace' | 'nextSequence'>): string {
  const header = { _type: 'header', schemaVersion: 1, sessionHandle, workspace, createdAt: new Date().toISOString(), nextSequence };
  return `${JSON.stringify(header)}\n`;
}

/**
 * The whole history. As the log of its session, it gives a server of 0.8.4 the same events; 0.8.0 to
 * 0.8.3 refuse it when a token usage in it is marked `incomplete`.
 */
export function historyToJsonl(history: History): string {
  return historyHeader(history) + history.events.map(event => `${JSON.stringify(event)}\n`).join('');
}
