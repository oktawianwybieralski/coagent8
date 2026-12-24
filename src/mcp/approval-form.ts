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

/** How {@link askForm} waits and how it words a failed request. */
export interface FormWait {
  /** What the form is, as errors name it: `The <name> failed`. */
  name: string;
  /** End the wait, besides the budget's own execution signal. */
  signals: Array<AbortSignal | null | undefined>;
  /** Bounds the wait; its clock is read again when the answer arrives, since a timer can fire late. */
  budget: ExecutionBudget;
  /** Sentences that follow the error of a request the client failed. */
  remedy?: string;
}

/**
 * The client's answer, only while the budget runs and no signal ended the wait: a later answer is
 * not returned.
 * @throws `TIMEOUT` when the budget or the request ran out of time or a signal ended the wait with
 * `TIMEOUT`, `ABORTED` when the wait was cancelled, `POLICY_DENIED` when the client failed the request.
 */
export async function askForm(
  server: Server,
  form: Parameters<Server['elicitInput']>[0],
  { name, signals, budget, remedy }: FormWait,
): Promise<ElicitResult> {
  const signal = combineSignals(...signals, budget.executionSignal);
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
      timeout: budget.remainingExecutionMs(),
    });
  } catch (cause) {
    // First: the SDK reports an aborted signal as a request timeout too.
    assertLive('while', cause);
    const { code, message } = cause as Error & { code?: number };
    // The request's own timer can fire just before the budget's deadline.
    if (code === ErrorCode.RequestTimeout || /timed? ?out/i.test(message)) {
      throw new ToolError('TIMEOUT', `The ${name} timed out.`, { cause });
    }
    const failure = `The ${name} failed: ${message}`;
    const next = remedy ? `${/[.!?]$/.test(failure) ? '' : '.'} ${remedy}` : '';
    throw new ToolError('POLICY_DENIED', failure + next, { cause });
  }
  assertLive('while');
  return answer;
}
