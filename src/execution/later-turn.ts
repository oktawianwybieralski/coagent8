/**
 * The bounds of a turn a running task starts after its first one.
 *
 * @packageDocumentation
 */
import { ToolError } from '../contracts/index.js';
import type { TaskOptions } from './controller.js';
import { createExecutionBudget } from './runtime/budget.js';

/** What a turn after the first one runs with. */
export interface LaterTurn {
  budget: NonNullable<TaskOptions['budget']>;
  context: NonNullable<TaskOptions['context']>;
  /** Pass to the turn, so it runs just before each backend turn of the round. */
  onTurnStart: (() => Promise<void>) | undefined;
  /** Pass to the turn too, for a recovery turn its adapter starts. */
  beforeExtraTurn: (() => Promise<void>) | undefined;
}

/** What the later turns of one task share. */
export interface LaterTurnBounds {
  /** The task's budget; without one only a turn's own bound counts. */
  budget?: TaskOptions['budget'];
  signal?: AbortSignal | null;
  clock?: TaskOptions['clock'];
  /** Runs just before every backend turn; a refusal fails that turn before it starts. */
  beforeRound?: () => Promise<void>;
}

/**
 * Runs one later turn under a budget of its own, within what is left of the task's.
 * @param maxMs - The turn's own bound.
 * @throws `TIMEOUT` when the task's budget has ended.
 */
export async function runLaterTurn<T>(bounds: LaterTurnBounds, maxMs: number, run: (round: LaterTurn) => Promise<T>): Promise<T> {
  const remainingMs = Math.min(maxMs, bounds.budget?.remainingExecutionMs() ?? Number.POSITIVE_INFINITY);
  if (remainingMs <= 0) throw new ToolError('TIMEOUT', 'The task budget ended before the next turn.');
  const budget = createExecutionBudget({ totalBudgetMs: remainingMs, parentSignal: bounds.signal ?? undefined, clock: bounds.clock });
  try {
    return await run({
      budget,
      context: { abortSignal: budget.executionSignal, budget, timeoutMs: budget.remainingExecutionMs() },
      onTurnStart: bounds.beforeRound,
      beforeExtraTurn: bounds.beforeRound,
    });
  } finally {
    budget.dispose();
  }
}
