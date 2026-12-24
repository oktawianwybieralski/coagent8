/**
 * Whether an adapter's turn reached the launch of its CLI.
 *
 * @packageDocumentation
 */
import { errorCodeOf, terminalStatusOf, type TerminalExecutionResult } from '../contracts/index.js';
import type { RunCommandResult } from '../execution/process.js';
import { redactDiagnostic } from '../security/redaction.js';

/** Wraps the run of the turn's CLI. */
export type Launch = (run: Promise<RunCommandResult>) => Promise<RunCommandResult>;

/**
 * Runs an adapter's turn and marks its result `notLaunched` when the turn ended without its CLI
 * having started.
 * @param turn - The turn; it passes the run of its CLI through `launch`.
 * @returns The turn's result. An error thrown before the launch becomes a marked result, since an
 * error cannot carry the mark.
 * @throws What the turn throws after its CLI started.
 */
export async function trackLaunch(turn: (launch: Launch) => Promise<TerminalExecutionResult>): Promise<TerminalExecutionResult> {
  let launched = false;
  const launch: Launch = async run => {
    const before = launched;
    launched = true;
    const result = await run;
    if (result.notLaunched) launched = before;
    return result;
  };
  try {
    const result = await turn(launch);
    return launched ? result : { ...result, notLaunched: true };
  } catch (err) {
    if (launched) throw err;
    const code = errorCodeOf(err);
    return {
      status: terminalStatusOf(code),
      isError: true,
      output: '',
      error: { code, message: redactDiagnostic((err as Error).message), retryable: false },
      truncated: code === 'BUFFER_LIMIT',
      continuationAvailable: false,
      notLaunched: true,
    };
  }
}
