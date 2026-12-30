/**
 * The one action of the panel: cancelling a selected task or root, after a question on the screen (#243).
 *
 * @packageDocumentation
 */
import { redactDiagnostic } from '../security/redaction.js';
import { cancelInDataDir } from '../sessions/cancellation.js';
import { cancelProgress, cancelQuestion, cancelRefusal, type PanelSelection } from './cancel-words.js';
import type { PanelReader } from './reader.js';

export { cancelProgress, cancelQuestion, cancelRefusal, type PanelSelection };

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

/** The cancel of the panel over the data directories of `reader`. */
export function createPanelCancel(reader: PanelReader): PanelCancel {
  return async ({ dataDir, handle }, signal) => {
    const dir = reader.dataDirOf(dataDir);
    if (!dir) throw new Error(`The data directory ${dataDir} cannot be told from the others; use --data-dir.`);
    return redactDiagnostic((await cancelInDataDir(dir, handle, { signal })).message);
  };
}
