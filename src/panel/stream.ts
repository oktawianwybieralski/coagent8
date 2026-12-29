/**
 * Snapshots as lines of JSON, for a program that shows them.
 *
 * @packageDocumentation
 */
import type { PanelSnapshot } from '../contracts/panel.js';
import { redactDiagnostic } from '../security/redaction.js';
import type { PanelReader } from './reader.js';
import { SIGNAL_EXIT_CODES } from './terminal.js';

/** How long at most no line is written, so that a reader can tell the panel from a hung one. */
export const HEARTBEAT_MS = 10_000;

/** A snapshot without what changes by the passing of time alone. */
const content = (snapshot: PanelSnapshot) =>
  JSON.stringify(snapshot, (key, value: unknown) =>
    key === 'generatedAt' || key === 'elapsedMs' || key === 'runningMs' ? undefined : value,
  );

export interface SnapshotStream {
  input: NodeJS.ReadableStream;
  output: NodeJS.WritableStream;
  errors: { write(text: string): unknown };
  reader: PanelReader;
  host?: NodeJS.EventEmitter;
  interval?: number;
  heartbeat?: number;
}

/**
 * Writes one line for each change and as a heartbeat until the input ends, which it does when the reading
 * program ends.
 * @returns The exit code.
 */
export function streamSnapshots(options: SnapshotStream): Promise<number> {
  const { input, output, errors, reader, host = process, interval = 1000, heartbeat = HEARTBEAT_MS } = options;
  return new Promise(resolve => {
    let done = false;
    let isReading = false;
    let isBlocked = false;
    let written = '';
    let writtenAt = 0;
    let timer: NodeJS.Timeout | undefined;
    const listeners: [NodeJS.EventEmitter, string, (...args: any[]) => void][] = [];
    const listen = (source: NodeJS.EventEmitter, event: string, listener: (...args: any[]) => void) => {
      source.on(event, listener);
      listeners.push([source, event, listener]);
    };

    function finish(code: number, error?: unknown): void {
      if (done) return;
      done = true;
      clearInterval(timer);
      for (const [source, event, listener] of listeners) source.removeListener(event, listener);
      // A write that waits can still fail, when the reading program is gone; unheard, that ends the process.
      output.on('error', () => {});
      input.pause();
      reader.close();
      if (error !== undefined) errors.write(`coagent8 top: ${redactDiagnostic((error as Error).message)}\n`);
      resolve(code);
    }

    function look(): void {
      // A reader that does not keep up gets the latest state later, not a queue of older ones.
      if (done || isReading || isBlocked) return;
      isReading = true;
      reader
        .snapshot()
        .then(snapshot => {
          isReading = false;
          if (done) return;
          const next = content(snapshot);
          if (next === written && performance.now() - writtenAt < heartbeat) return;
          written = next;
          writtenAt = performance.now();
          if (output.write(`${JSON.stringify(snapshot)}\n`) === false) {
            isBlocked = true;
            output.once('drain', () => (isBlocked = false));
          }
        })
        .catch(err => finish(1, err));
    }

    listen(output, 'error', () => finish(0));
    listen(output, 'close', () => finish(0));
    listen(input, 'end', () => finish(0));
    listen(input, 'close', () => finish(0));
    listen(input, 'error', () => finish(0));
    for (const [signal, code] of Object.entries(SIGNAL_EXIT_CODES)) listen(host, signal, () => finish(code));
    // What the input says is not used; reading it shows its end.
    listen(input, 'data', () => {});
    timer = setInterval(look, interval);
    look();
  });
}
