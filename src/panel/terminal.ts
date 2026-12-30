/**
 * The panel on a terminal: the alternate screen, keys, resizing, and the terminal given back on every way out.
 *
 * @packageDocumentation
 */
import { emitKeypressEvents } from 'node:readline';
import type { PanelSnapshot } from '../contracts/panel.js';
import { redactDiagnostic } from '../security/redaction.js';
import type { CancelTarget, PanelCancel } from './cancel.js';
import { pressKey, type Key } from './keys.js';
import type { PanelReader } from './reader.js';
import { initialState, render } from './view.js';

/** Alternate screen on, cursor off, autowrap off: a wide character is clipped instead of moving the lines. */
const ENTER = '\x1b[?1049h\x1b[?25l\x1b[?7l\x1b[2J';
const LEAVE = '\x1b[?7h\x1b[?25h\x1b[?1049l';

export const SIGNAL_EXIT_CODES = { SIGHUP: 129, SIGINT: 130, SIGQUIT: 131, SIGTERM: 143, SIGBREAK: 149 } as const;

/* Aliases, so that the API documentation does not take over the members of Node's streams. */
export type PanelInput = NodeJS.ReadableStream & { setRawMode?(raw: boolean): unknown };

export type PanelOutput = NodeJS.EventEmitter & { columns?: number; rows?: number; write(text: string): unknown };

export interface PanelTerminal {
  input: PanelInput;
  output: PanelOutput;
  errors: { write(text: string): unknown };
  reader: PanelReader;
  /** Carries a confirmed cancel out. */
  cancel: PanelCancel;
  /** Where signals and uncaught errors arrive. */
  host?: NodeJS.EventEmitter;
  /** Milliseconds between two looks at the data. */
  interval?: number;
}

/** Shows the panel until it is left. Resolves to the exit code, with the terminal as it was. */
export function runPanel({ input, output, errors, reader, cancel, host = process, interval = 1000 }: PanelTerminal): Promise<number> {
  return new Promise(resolve => {
    let snapshot: PanelSnapshot | undefined;
    let takenAt = 0;
    let state = initialState();
    let painted = '';
    let entered = false;
    let done = false;
    let isReading = false;
    let isBlocked = false;
    /** Which opening of a history is shown, so that a page asked for an earlier one is dropped. */
    let opening = 0;
    let timer: NodeJS.Timeout | undefined;
    /** The cancel that runs; leaving the panel ends its wait, and a request being stored is completed. */
    let cancelling: Promise<void> | undefined;
    const leaving = new AbortController();
    const listeners: [NodeJS.EventEmitter, string, (...args: any[]) => void][] = [];
    const listen = (source: NodeJS.EventEmitter, event: string, listener: (...args: any[]) => void) => {
      source.on(event, listener);
      listeners.push([source, event, listener]);
    };

    const size = () => ({ columns: output.columns || 80, rows: output.rows || 24 });

    function restore(): void {
      if (!entered) return;
      entered = false;
      // Each step on its own: a closed output must not leave the input raw.
      for (const step of [() => output.write(LEAVE), () => input.setRawMode?.(false), () => input.pause()]) {
        try {
          step();
        } catch {
          // Nothing is left to give back through this stream.
        }
      }
    }

    function finish(code: number, error?: unknown): void {
      if (done) return;
      done = true;
      clearInterval(timer);
      restore();
      for (const [source, event, listener] of listeners) source.removeListener(event, listener);
      // A terminal that is gone reports the failed restore later; unheard, that ends the process.
      for (const stream of [input, output]) stream.on('error', () => {});
      reader.close();
      if (error !== undefined) errors.write(`coagent8 top: ${redactDiagnostic((error as Error)?.message ?? error)}\n`);
      leaving.abort();
      if (cancelling) void cancelling.finally(() => resolve(code));
      else resolve(code);
    }
    const fail = (error: unknown) => finish(1, error);

    /** One write for each frame that differs from the last; the screen is never cleared in between. */
    function paint(): void {
      // A terminal that does not keep up gets the latest frame later, not a queue of older ones.
      if (done || !snapshot || isBlocked) return;
      try {
        const { columns, rows } = size();
        // The last column stays free, where erasing the rest of a line would take the character with it.
        const lines = render(snapshot, { columns: columns - 1, rows }, state, performance.now() - takenAt);
        const frame = `\x1b[H${lines.map(line => `${line}\x1b[K`).join('\r\n')}\x1b[J`;
        if (frame === painted) return;
        painted = frame;
        isBlocked = output.write(frame) === false;
      } catch (err) {
        fail(err);
      }
    }

    function look(): void {
      if (done || isReading) return;
      isReading = true;
      reader
        .snapshot()
        .then(next => {
          isReading = false;
          snapshot = next;
          takenAt = performance.now();
          if (done) return;
          if (!entered) enter();
          paint();
        })
        .catch(fail);
    }

    function read(wanted: NonNullable<ReturnType<typeof pressKey>['read']>): void {
      if (!wanted.cursor) opening++;
      const asked = opening;
      reader
        .history(wanted.entry, wanted.cursor)
        // A failed older page leaves what was read in place.
        .catch((err: Error) => ({
          lines: [redactDiagnostic(err.message), ...((wanted.cursor && state.history?.lines) || [])],
          olderCursor: null,
        }))
        .then(page => {
          // Left or replaced meanwhile.
          if (done || asked !== opening || !state.history) return;
          state = {
            ...state,
            history: {
              ...state.history,
              lines: page.lines,
              olderCursor: page.olderCursor,
              loading: false,
            },
          };
          paint();
        })
        .catch(fail);
    }

    function cancelTarget(target: CancelTarget): void {
      cancelling = cancel(target, leaving.signal)
        .catch((err: Error) => `The cancel failed: ${redactDiagnostic(err.message)}`)
        .then(notice => {
          cancelling = undefined;
          if (done) return;
          state = { ...state, cancelling: null, notice };
          look();
          paint();
        })
        .catch(fail);
    }

    function enter(): void {
      entered = true;
      input.setRawMode?.(true);
      output.write(ENTER);
      emitKeypressEvents(input);
      listen(input, 'keypress', (text: string | undefined, key: Key = {}) => {
        if (!snapshot) return;
        try {
          const outcome = pressKey(snapshot, state, text, key, size());
          state = outcome.state;
          if (outcome.quit) return finish(0);
          if (outcome.read) read(outcome.read);
          paint();
          if (outcome.cancel) cancelTarget(outcome.cancel);
        } catch (err) {
          fail(err);
        }
      });
      listen(output, 'resize', () => {
        painted = '';
        paint();
      });
      input.resume();
    }

    listen(output, 'error', fail);
    listen(input, 'error', fail);
    // A closed terminal can end a stream without an end or an error, also before the first read.
    listen(input, 'end', () => finish(0));
    listen(input, 'close', () => finish(0));
    listen(output, 'close', () => finish(0));
    listen(output, 'drain', () => {
      isBlocked = false;
      paint();
    });
    for (const [signal, code] of Object.entries(SIGNAL_EXIT_CODES)) listen(host, signal, () => finish(code));
    listen(host, 'uncaughtException', fail);
    listen(host, 'unhandledRejection', fail);
    listen(host, 'exit', restore);
    timer = setInterval(() => {
      look();
      paint();
    }, interval);
    look();
  });
}
