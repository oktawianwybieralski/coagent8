/**
 * The one action of the panel: cancelling a selected task or root, after a question on the screen (#243).
 *
 * @packageDocumentation
 */
import type { PanelEntry, PanelRoot } from '../contracts/panel.js';
import { redactDiagnostic } from '../security/redaction.js';
import { cancelInDataDir, nothingToCancel } from '../sessions/cancellation.js';
import type { PanelReader } from './reader.js';
import { shortId } from './text.js';

/** What a line of the list stands for. */
export type PanelSelection = { entry: PanelEntry } | { root: PanelRoot };

export interface CancelTarget {
  /** As the snapshot shows it. */
  dataDir: string;
  /** Of a task or a root. */
  handle: string;
}

/** Cancels, and resolves to what was observed, in words. `signal` ends the wait for the end, not the cancel. */
export type PanelCancel = (target: CancelTarget, signal: AbortSignal) => Promise<string>;

export const cancelTargetOf = (selection: PanelSelection): CancelTarget =>
  'root' in selection
    ? { dataDir: selection.root.dataDir, handle: selection.root.rootHandle }
    : { dataDir: selection.entry.dataDir, handle: selection.entry.id };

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

export function cancelQuestion(selection: PanelSelection): string {
  const what =
    'root' in selection
      ? `${nameOf(selection)} with ${selection.root.runningTasks} running task(s)? No new task can start in it`
      : `${nameOf(selection)}? Changes it made so far stay`;
  return `Cancel ${what}. Press y to cancel, any other key to go back.`;
}

export const cancelProgress = (selection: PanelSelection) => `Cancelling ${nameOf(selection)}, waiting for its end...`;

/** The cancel of the panel over the data directories of `reader`. */
export function createPanelCancel(reader: PanelReader): PanelCancel {
  return async ({ dataDir, handle }, signal) => {
    const dir = reader.dataDirOf(dataDir);
    if (!dir) throw new Error(`The data directory ${dataDir} cannot be told from the others; use --data-dir.`);
    return redactDiagnostic((await cancelInDataDir(dir, handle, { signal })).message);
  };
}
