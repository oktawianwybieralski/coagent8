/**
 * Sends an approval form to the client and names how the wait for it ended (#410). The forms differ
 * in what they ask and how they read an answer, not in what the end of the wait means.
 *
 * @packageDocumentation
 */
import type { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { ErrorCode, type ElicitResult } from '@modelcontextprotocol/sdk/types.js';
import { errorCodeOf, ToolError, type ExecutionBudget } from '../contracts/index.js';
import { isBudgetExpired } from '../sessions/session.js';
import { combineSignals } from '../storage/lock.js';

/** Time the user has to answer when the call has no budget of its own. */
const FORM_TIMEOUT_MS = 5 * 60 * 1000;

/** How {@link askForm} waits and how it words a failed request. */
export interface FormWait {
  /** What the form is, as errors name it: `The <name> failed`. */
  name: string;
  /** End the wait, besides the budget's own execution signal. */
  signals: Array<AbortSignal | null | undefined>;
  budget?: ExecutionBudget;
  /** Appended to the error of a request the client failed. */
  remedy?: string;
}

/**
 * The client's answer, only while the call still runs: an answer after the deadline or a
 * cancellation is not returned.
 * @throws `TIMEOUT` when the time of the call or of the request ran out, `ABORTED` when the call was
 * cancelled, `POLICY_DENIED` when the client failed the request.
 */
export async function askForm(
  server: Server,
  form: Parameters<Server['elicitInput']>[0],
  { name, signals, budget, remedy = '' }: FormWait,
): Promise<ElicitResult> {
  const signal = combineSignals(...signals, budget?.executionSignal);
  const assertLive = (phase: 'before' | 'while', cause?: unknown) => {
    // A task's budget can end before the call's: its signal then carries TIMEOUT.
    if (isBudgetExpired(budget) || (signal?.aborted && errorCodeOf(signal.reason) === 'TIMEOUT')) {
      const when = phase === 'before' ? 'before requesting' : 'while waiting for';
      throw new ToolError('TIMEOUT', `Execution budget expired ${when} user consent.`, { cause });
    }
    if (signal?.aborted) {
      const when = phase === 'before' ? 'before requesting user consent' : 'while waiting for the user';
      throw new ToolError('ABORTED', `Request cancelled ${when}.`, { cause });
    }
  };

  assertLive('before');
  let answer: ElicitResult;
  try {
    answer = await server.elicitInput(form, {
      signal: signal ?? undefined,
      timeout: budget?.remainingExecutionMs() ?? FORM_TIMEOUT_MS,
    });
  } catch (cause) {
    // First: the SDK reports an aborted signal as a request timeout too.
    assertLive('while', cause);
    const { code, message } = cause as Error & { code?: number };
    // The request's own timer can fire just before the budget's deadline.
    if (code === ErrorCode.RequestTimeout || /timed? ?out/i.test(message)) {
      throw new ToolError('TIMEOUT', `The ${name} timed out.`, { cause });
    }
    throw new ToolError('POLICY_DENIED', `The ${name} failed: ${message}${remedy}`, { cause });
  }
  assertLive('while');
  return answer;
}
