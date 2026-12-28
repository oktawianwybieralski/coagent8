/**
 * The turns of the messages a running task accepted (#330, #494), and the end of its message list.
 *
 * @remarks
 * A later turn gets no consent form: the call that could show one has ended, so a model that needs
 * approval is refused. The list is closed in the same tick in which nothing is left to run, also when a turn throws,
 * so a message is either accepted and accounted for, or refused.
 *
 * @packageDocumentation
 */
import { errorCodeOf, terminalStatusOf, type ExecutionError, type TaskExecutionResult } from '../contracts/index.js';
import type { TaskOptions } from './controller.js';
import { runLaterTurn, type LaterTurn, type LaterTurnBounds } from './later-turn.js';
import type { TaskMessages } from './message-queue.js';

/** Why a turn ended the task before its CLI started. */
export type StoppedBeforeTurn = Pick<ExecutionError, 'code' | 'message'>;

/** What a role gives to run the messages of its task. */
export interface MessageTurnSteps {
  messages: TaskMessages;
  bounds: LaterTurnBounds;
  /** The task's first turn. */
  first: () => Promise<TaskExecutionResult>;
  /**
   * One more turn after `last`, with these messages together. It calls `round.onTurnStart` just before its adapter runs.
   */
  turn: (texts: readonly string[], round: LaterTurn, last: TaskExecutionResult) => Promise<TaskExecutionResult>;
  /** The task's result after that turn, with what it keeps of `last`. */
  join: (last: TaskExecutionResult, next: TaskExecutionResult) => TaskExecutionResult;
  /** The task's result when it was cancelled or ran out of time before the CLI of a further turn started; default: `last` with that status. */
  stopped?: (last: TaskExecutionResult, status: 'cancelled' | 'timed_out', error: StoppedBeforeTurn) => TaskExecutionResult;
  /** Whether no further turn may start, whatever the last one returned. */
  isBlocked?: () => boolean;
  /** Told when messages are marked delivered or the mark is taken back. */
  onDelivered?: () => Promise<void>;
  /**
   * Judges the work after the first turn and again after messages changed it; `runMessages` runs those that wait
   * before that. `final` ends the task even when messages wait.
   */
  supervise?: (
    last: TaskExecutionResult,
    runMessages: (last: TaskExecutionResult) => Promise<TaskExecutionResult>,
  ) => Promise<{ result: TaskExecutionResult; final: boolean }>;
}

/** Runs a turn that takes messages while it runs, when its CLI can. */
export async function runSteerable<T>(
  messages: TaskMessages | undefined,
  run: (options: Pick<TaskOptions, 'onSteerable'>) => Promise<T>,
): Promise<T> {
  try {
    return await run(messages ? { onSteerable: messages.setTurn } : {});
  } finally {
    messages?.setTurn(undefined);
  }
}

/**
 * Runs a task's first turn and then, together, the messages that wait after each completed turn.
 * @returns The task's result. `messages` is then closed; what it still holds as waiting was not delivered.
 */
export async function runWithMessages(steps: MessageTurnSteps): Promise<TaskExecutionResult> {
  const { messages, supervise } = steps;
  const isDue = (last: TaskExecutionResult) =>
    messages.waiting().length > 0 &&
    !messages.refusal &&
    Boolean(last.sessionHandle) &&
    !steps.isBlocked?.() &&
    !steps.bounds.signal?.aborted &&
    !last.isError &&
    last.result.status === 'completed';
  const runMessages = async (from: TaskExecutionResult) => {
    let last = from;
    while (isDue(last)) last = await runWaiting(steps, last);
    return last;
  };
  try {
    let last = await steps.first();
    for (;;) {
      if (supervise) {
        const { result, final } = await supervise(last, runMessages);
        if (final) return result;
        last = result;
      }
      // Returning closes the list in the tick of this check.
      if (!isDue(last)) return last;
      const [next] = messages.waiting();
      last = await runMessages(last);
      // Refused before its CLI started: the work and its evidence are what they were.
      if (!next!.delivered) return last;
    }
  } finally {
    messages.close();
  }
}

/** Runs the waiting messages as one turn; a refusal before its CLI started keeps `last` and is noted in the list. */
async function runWaiting(steps: MessageTurnSteps, last: TaskExecutionResult): Promise<TaskExecutionResult> {
  const { messages, onDelivered } = steps;
  const batch = messages.waiting();
  let started = false;
  let refused: StoppedBeforeTurn | undefined;
  try {
    const next = await runLaterTurn(steps.bounds, Number.POSITIVE_INFINITY, round =>
      steps.turn(
        batch.map(message => message.text),
        {
          ...round,
          onTurnStart: async () => {
            await round.onTurnStart?.();
            if (started) return;
            started = true;
            for (const message of batch) message.delivered = true;
            await onDelivered?.();
          },
        },
        last,
      ),
    );
    if (started && !next.result.notLaunched) return steps.join(last, next);
    refused = next.result.error;
  } catch (err) {
    if (started) throw err;
    refused = { code: errorCodeOf(err), message: (err as Error).message };
  }
  // Marked before the adapter, so a server that dies in the turn leaves them as possibly heard (#330).
  if (started) {
    for (const message of batch) message.delivered = false;
    await onDelivered?.();
  }
  // The earlier result stands, and the messages are named as not delivered (#439).
  messages.refusal = refused?.message ?? 'its turn could not start';
  const status = refused ? terminalStatusOf(refused.code) : 'failed';
  if (!refused || status === 'failed') return last;
  if (steps.stopped) return steps.stopped(last, status, refused);
  return {
    ...last,
    isError: true,
    result: { ...last.result, status, isError: true },
    ...(last.loop ? { loop: { ...last.loop, outcome: status } } : {}),
  };
}
