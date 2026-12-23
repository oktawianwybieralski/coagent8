/**
 * The follow-up messages one running `delegate` task accepted (#330).
 *
 * @remarks
 * Everything here is synchronous: the task closes the list in the same tick in which it sees
 * nothing waiting, so a message is either accepted and accounted for, or refused.
 *
 * @packageDocumentation
 */

/** One accepted message. */
export interface TaskMessage {
  readonly text: string;
  /** Identifies the `send` call by its `request_id`, so a repeat is not queued twice. */
  readonly requestKey?: string;
  /** The worker got it: its turn started. */
  delivered: boolean;
}

/** The accepted messages of one running task, in order. */
export interface TaskMessages {
  /** Accepts a message, or returns false once the task takes none any more. */
  push(text: string, requestKey?: string): boolean;
  all(): readonly TaskMessage[];
  waiting(): TaskMessage[];
  /** No message is accepted from now on. */
  close(): void;
  /** Why the waiting messages could not get a turn; no further attempt is made. */
  refusal?: string;
}

/** Creates the empty, open message list of one task. */
export function createTaskMessages(): TaskMessages {
  const messages: TaskMessage[] = [];
  let closed = false;
  return {
    push(text, requestKey) {
      if (closed) return false;
      messages.push({ text, ...(requestKey ? { requestKey } : {}), delivered: false });
      return true;
    },
    all: () => messages,
    waiting: () => messages.filter(message => !message.delivered),
    close() {
      closed = true;
    },
  };
}
