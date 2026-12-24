/**
 * The follow-up messages one running `delegate` task accepted (#330).
 *
 * @remarks
 * Accepting and closing are synchronous: the task closes the list in the same tick in which it
 * sees nothing waiting, so a message is either accepted and accounted for, or refused. An accepted
 * message joins the running turn when its CLI can take one, and otherwise waits for the next turn.
 *
 * @packageDocumentation
 */
import type { SteerTurn } from '../contracts/index.js';

/** Longest wait for the CLI's answer before a `send` call reports the message as waiting. */
const STEER_ANSWER_MS = 10_000;

/** One accepted message. */
export interface TaskMessage {
  readonly text: string;
  /** Identifies the `send` call by its `request_id`, so a repeat is not queued twice. */
  readonly requestKey?: string;
  /** The CLI accepted it for the running turn; until `delivered` it may still need its own. */
  steered: boolean;
  /** The worker got it, or may have: the running turn took it, or its own turn started and may have launched the CLI. */
  delivered: boolean;
}

/** The accepted messages of one running task, in order. */
export interface TaskMessages {
  /** Accepts a message, or returns nothing once the task takes none any more. */
  push(text: string, requestKey?: string): TaskMessage | undefined;
  /**
   * Adds an accepted message to the running turn, after every earlier one.
   * @returns Whether the CLI accepted it; otherwise it waits for the next turn.
   */
  steer(message: TaskMessage, onDelivered: () => void): Promise<boolean>;
  all(): readonly TaskMessage[];
  waiting(): TaskMessage[];
  /** No message is accepted from now on. */
  close(): void;
  /** Sets how the running turn takes a message; nothing between turns and for a CLI that cannot. */
  setTurn(steer: SteerTurn | undefined): void;
  /** Why the waiting messages could not get a turn; no further attempt is made. */
  refusal?: string;
}

/** Creates the empty, open message list of one task. */
export function createTaskMessages(): TaskMessages {
  const messages: TaskMessage[] = [];
  let closed = false;
  let turn: SteerTurn | undefined;
  /** One message after another, so a refused one is never overtaken. */
  let steering: Promise<unknown> = Promise.resolve();
  return {
    push(text, requestKey) {
      if (closed) return undefined;
      const message = { text, ...(requestKey ? { requestKey } : {}), steered: false, delivered: false };
      messages.push(message);
      return message;
    },
    steer(message, onDelivered) {
      const attempt = steering.then(async () => {
        const earlier = messages.slice(0, messages.indexOf(message));
        if (!turn || message.delivered || earlier.some(({ steered, delivered }) => !steered && !delivered)) return false;
        message.steered = await turn(message.text, () => {
          message.delivered = true;
          onDelivered();
        });
        return message.steered;
      });
      steering = attempt.catch(() => undefined);
      let timer: NodeJS.Timeout | undefined;
      const unanswered = new Promise<boolean>(resolve => {
        timer = setTimeout(() => resolve(false), STEER_ANSWER_MS);
      });
      return Promise.race([attempt, unanswered]).finally(() => clearTimeout(timer));
    },
    setTurn(steer) {
      turn = steer;
      // What the last turn accepted but never took waits like any other message.
      for (const message of messages) if (!message.delivered) message.steered = false;
    },
    all: () => messages,
    waiting: () => messages.filter(message => !message.delivered),
    close() {
      closed = true;
    },
  };
}
