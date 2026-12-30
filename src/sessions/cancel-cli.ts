/**
 * `coagent8 session cancel`: cancels one task or root of a data directory, for a program that shows the live
 * panel's snapshots, which only read (#243).
 *
 * @packageDocumentation
 */
import os from 'node:os';
import path from 'node:path';
import { getDataDir } from '../paths.js';
import { redactDiagnostic, stripTerminalSequences } from '../security/redaction.js';
import { cancelInDataDir } from './cancellation.js';
import { isRootHandle, isTaskHandle } from './identity.js';

const CANCEL_USAGE = 'Usage: coagent8 session cancel <task_handle|root_handle> [--data-dir <dir>] [--json]';

/** @returns The arguments, or what is wrong with them. */
function parseArguments(args: string[]): { handle: string; dataDir: string; json: boolean } | string {
  let handle: string | undefined;
  let dataDir: string | undefined;
  let json = false;
  for (let i = 0; i < args.length; i++) {
    const [flag, inline] = args[i]!.split(/=(.*)/s, 2) as [string, string | undefined];
    if (flag === '--json' && inline === undefined) json = true;
    else if (flag === '--data-dir') {
      dataDir = inline ?? args[++i];
      if (!dataDir || (inline === undefined && dataDir.startsWith('--'))) return "Missing value for argument '--data-dir'.";
    } else if (handle === undefined && (isTaskHandle(args[i]!) || isRootHandle(args[i]!))) handle = args[i];
    else return `Unknown argument '${redactDiagnostic(args[i], 64)}'.`;
  }
  if (!handle) return 'Missing task or root handle.';
  return { handle, dataDir: dataDir ? path.resolve(dataDir.replace(/^~(?=$|[\\/])/, () => os.homedir())) : getDataDir(), json };
}

/**
 * @param args - What follows `coagent8 session cancel`.
 * @param signal - Ends the wait for the end; a request that was stored stays.
 * @returns The exit code: 0 with the state that was observed, also when no end was; 1 when the cancel was refused or
 * failed; 2 for a usage error; 130 when it was interrupted.
 */
export async function runCancelCli(
  args: string[],
  out: { write(text: string): unknown },
  err: { write(text: string): unknown },
  signal?: AbortSignal,
): Promise<number> {
  if (args.includes('--help') || args.includes('-h')) {
    out.write(`${CANCEL_USAGE}\n`);
    return 0;
  }
  const parsed = parseArguments(args);
  if (typeof parsed === 'string') {
    err.write(`${parsed} ${CANCEL_USAGE}\n`);
    return 2;
  }
  const interrupt = new AbortController();
  const onSigInt = () => interrupt.abort();
  if (!signal) process.once('SIGINT', onSigInt);
  const stop = signal ?? interrupt.signal;
  try {
    if (stop.aborted) return 130;
    const result = await cancelInDataDir(parsed.dataDir, parsed.handle, { signal: stop });
    const state = 'state' in result && result.state ? `\nState: ${result.state}` : '';
    out.write(parsed.json ? `${JSON.stringify({ schemaVersion: 1, ...result })}\n` : `${result.message}${state}\n`);
    return stop.aborted ? 130 : 0;
  } catch (error) {
    err.write(`Error: ${redactDiagnostic(stripTerminalSequences((error as Error).message))}\n`);
    return 1;
  } finally {
    process.removeListener('SIGINT', onSigInt);
  }
}
