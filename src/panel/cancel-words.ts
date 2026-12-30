/**
 * What the views of the panel say about cancelling a task or a root (#243).
 *
 * @packageDocumentation
 */
import type { PanelEntry, PanelRoot } from '../contracts/panel.js';
import { nothingToCancel } from '../sessions/cancellation.js';
import { shortId } from './text.js';

/** What a line of the list stands for. */
export type PanelSelection = { entry: PanelEntry } | { root: PanelRoot };

const nameOf = (selection: PanelSelection) =>
  'root' in selection
    ? `root ${shortId(selection.root.rootHandle)}`
    : `${selection.entry.role ?? 'agent'} task ${shortId(selection.entry.id)} on ${selection.entry.backend}`;

/** Why the selected line cannot be cancelled from the panel, or undefined when it can. */
export function cancelRefusal(selection: PanelSelection): string | undefined {
  if ('root' in selection) {
    const { root } = selection;
    return root.state === 'cancelled' && !root.runningTasks ? `The ${nameOf(selection)} is already cancelled.` : undefined;
  }
  const { entry } = selection;
  if (entry.kind === 'turn') return 'A synchronous turn cannot be cancelled here: only its server can stop it. Cancel it in its client.';
  return nothingToCancel(entry.id, entry)?.message;
}

/** What a cancel of the selection stops, as a question names it. */
export function cancelSubject(selection: PanelSelection): string {
  return 'root' in selection
    ? `${nameOf(selection)} with ${selection.root.runningTasks} running task(s)? No new task can start in it`
    : `${nameOf(selection)}? Changes it made so far stay`;
}

export const cancelQuestion = (selection: PanelSelection) =>
  `Cancel ${cancelSubject(selection)}. Press y to cancel, any other key to go back.`;

export const cancelProgress = (selection: PanelSelection) => `Cancelling ${nameOf(selection)}, waiting for its end...`;
