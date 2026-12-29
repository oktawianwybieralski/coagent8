/**
 * Messages this client adds to a running Claude Code turn (#330).
 *
 * @remarks
 * Claude Code takes a further user message from its stream-json input between two model requests of the
 * turn; one that no request took starts a turn of its own in the same process, with its own `result`
 * (Agent SDK reference "SDKUserMessage", `priority`). With `--replay-user-messages` it repeats each
 * message under the client's `uuid` when it enters the conversation, and a `result` lists those its turn
 * answered (`user_message_uuids`). A resumed session holds a replayed message even when an interrupt
 * followed at once, and does not hold one that an interrupt with `cancel_queued` or the end of the process
 * dropped (measured on 2.1.289 and 2.1.358, 2026-12-29).
 *
 * @packageDocumentation
 */
import { randomUUID } from 'node:crypto';
import type { SteerTurn } from '../../contracts/index.js';
import type { StdinChannel } from '../../execution/process.js';

/** Named in `system/init` by a CLI that can drop its waiting messages with an interrupt. */
const CANCEL_QUEUED_CAPABILITY = 'interrupt_cancel_queued_v1';
/**
 * Longest wait after a `result` for the turn of a message it did not answer; 2 to 5 ms measured. A hook of the
 * project can drop a message without a word. Closing stdin too early loses nothing: the CLI still runs what it holds.
 */
export const FURTHER_TURN_START_MS = 5_000;

/** What the stream of a turn says about the messages added to it. */
export interface ClaudeMessageEvents {
  /** `system/init`, which starts every turn of the process. */
  turnStarted(capabilities: readonly string[]): void;
  /** The CLI repeated a user message: it is in the conversation. */
  replayed(uuid: string): void;
  /** A `result`, with the messages its turn answered. */
  turnEnded(answered: readonly string[]): void;
  /** An interrupt dropped these waiting messages. */
  dropped(uuids: readonly string[]): void;
  /**
   * Whether an added message without a `result` is among `uuids`. A `result` that lists one is the only evidence
   * accepted for a further `result`: 2.1.289 and 2.1.358 list it also for an interrupted turn, while an `init`
   * can start a notification turn too.
   */
  hasUnanswered(uuids: readonly string[]): boolean;
}

export interface ClaudeSteeringOptions {
  onSteerable: (steer: SteerTurn) => void;
  /** Told when nothing more is waited for, so that stdin may close. */
  onIdle: () => void;
  /** Replaces {@link FURTHER_TURN_START_MS}. */
  startWaitMs?: number;
}

/** Creates the message side of one Claude Code process, whose prompt is sent with `promptUuid`. */
export function createClaudeSteering(options: ClaudeSteeringOptions) {
  const promptUuid = randomUUID();
  /** Messages without a `result`. */
  const unanswered = new Map<string, { heard: boolean; onDelivered: () => void }>();
  let channel: StdinChannel | undefined;
  let canDropWaiting = false,
    offered = false,
    interrupted = false,
    gaveUp = false,
    turnOpen = false;
  let timer: NodeJS.Timeout | undefined;

  const steer: SteerTurn = (text, onDelivered) => {
    if (interrupted || gaveUp || !channel) return Promise.resolve(false);
    const uuid = randomUUID();
    // `client_composed`: the text is no command and no `@path` of it is expanded.
    const sent = channel.send({ type: 'user', uuid, client_composed: true, message: { role: 'user', content: text } });
    if (sent) unanswered.set(uuid, { heard: false, onDelivered });
    return Promise.resolve(sent);
  };
  function hear(uuid: string) {
    const message = unanswered.get(uuid);
    if (!message || message.heard) return;
    message.heard = true;
    message.onDelivered();
  }
  function stopWaiting() {
    clearTimeout(timer);
    timer = undefined;
  }

  const events: ClaudeMessageEvents = {
    turnStarted(capabilities) {
      canDropWaiting = capabilities.includes(CANCEL_QUEUED_CAPABILITY);
      turnOpen = true;
      stopWaiting();
    },
    replayed(uuid) {
      if (uuid !== promptUuid) return hear(uuid);
      // The prompt's own replay shows that this CLI gives the signal.
      if (offered || interrupted || !canDropWaiting) return;
      offered = true;
      options.onSteerable(steer);
    },
    turnEnded(answered) {
      turnOpen = false;
      answered.forEach(hear);
      for (const [uuid, { heard }] of unanswered) if (heard) unanswered.delete(uuid);
      stopWaiting();
      if (!unanswered.size || interrupted) return;
      timer = setTimeout(() => {
        gaveUp = true;
        options.onIdle();
      }, options.startWaitMs ?? FURTHER_TURN_START_MS);
    },
    dropped(uuids) {
      for (const uuid of uuids) unanswered.delete(uuid);
    },
    hasUnanswered: uuids => uuids.some(uuid => unanswered.has(uuid)),
  };

  return {
    promptUuid,
    events,
    open(opened: StdinChannel) {
      channel = opened;
    },
    /** From now on no message is accepted, and no turn of a waiting one is waited for. */
    interrupt() {
      interrupted = true;
      stopWaiting();
    },
    /** Whether stdin must stay open for a turn that runs, or is about to, for an added message. */
    isWaiting: () => (interrupted ? turnOpen : unanswered.size > 0 && !gaveUp),
    /** To be called once the process ended. */
    end: stopWaiting,
  };
}
