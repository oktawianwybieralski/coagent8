/**
 * Messages this client adds to a running Claude Code turn (#330).
 *
 * @remarks
 * Claude Code takes a further user message from its stream-json input between two model requests of the
 * turn; one that no request took starts a turn of its own in the same process, with its own `result`
 * (Agent SDK reference "SDKUserMessage", `priority`). With `--replay-user-messages` it repeats each
 * message under the client's `uuid` when it enters the conversation, and a `result` lists those its turn
 * was for (`user_message_uuids`). These are two facts: only the first is a delivery. A message whose turn a
 * hook blocks, or on 2.1.358 an interrupt ends before it began, is listed without a replay and is then not in
 * the conversation; a resumed session holds a replayed one even when an interrupt followed at once
 * (measured on 2.1.289 and 2.1.358, 2026-12-29).
 *
 * @packageDocumentation
 */
import { randomUUID } from 'node:crypto';
import type { SteerTurn } from '../../contracts/index.js';
import type { StdinChannel } from '../../execution/process.js';

/** Named in `system/init` by a CLI that can drop its waiting messages with an interrupt. */
const CANCEL_QUEUED_CAPABILITY = 'interrupt_cancel_queued_v1';
/**
 * Longest wait for the turn of a message no turn took; 2 to 5 ms measured, plus the project's `UserPromptSubmit`
 * hooks. Such a hook can also drop a message without a word, so the wait has to end. Closing stdin then loses
 * nothing: the CLI still runs what it holds. An interrupt instead would end that turn with a failed `result`.
 */
const FURTHER_TURN_START_MS = 5_000;

/** What the stream of a turn says about the messages added to it. */
export interface ClaudeMessageEvents {
  /** `system/init`, which starts every turn of the process. */
  turnStarted(capabilities: readonly string[]): void;
  /** The CLI repeated a user message: it is in the conversation. */
  replayed(uuid: string): void;
  /** A `result`, with the messages it lists. */
  turnEnded(listed: readonly string[]): void;
  /** An interrupt dropped these waiting messages. */
  dropped(uuids: readonly string[]): void;
  /**
   * Whether an added message that no `result` listed yet is among `uuids`. A `result` that lists one is the only evidence
   * accepted for a further `result`: 2.1.289 and 2.1.358 list it also for an interrupted turn, while an `init`
   * can start a notification turn too.
   */
  hasUnanswered(uuids: readonly string[]): boolean;
}

export interface ClaudeSteeringOptions {
  onSteerable: (steer: SteerTurn) => void;
  /** Told when nothing more is waited for, so that stdin may close. */
  onIdle: () => void;
  /** Milliseconds to wait for the turn of a message no turn took, in place of the default. */
  startWaitMs?: number;
}

/** Creates the message side of one Claude Code process, whose prompt is sent with `promptUuid`. */
export function createClaudeSteering(options: ClaudeSteeringOptions) {
  const promptUuid = randomUUID();
  /** Messages that no `result` listed and no interrupt dropped, whether heard or not. */
  const unlisted = new Map<string, { heard: boolean; onDelivered: () => void }>();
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
    if (sent) unlisted.set(uuid, { heard: false, onDelivered });
    if (!turnOpen) waitForTurn();
    return Promise.resolve(sent);
  };
  function hear(uuid: string) {
    const message = unlisted.get(uuid);
    if (!message || message.heard) return;
    message.heard = true;
    message.onDelivered();
  }
  function stopWaiting() {
    clearTimeout(timer);
    timer = undefined;
  }
  /** Waits for the turn of a message that is not heard; nothing is lost when a heard one gets no further turn. */
  function waitForTurn() {
    stopWaiting();
    if (interrupted || gaveUp || [...unlisted.values()].every(({ heard }) => heard)) return;
    timer = setTimeout(() => {
      timer = undefined;
      gaveUp = true;
      options.onIdle();
    }, options.startWaitMs ?? FURTHER_TURN_START_MS);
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
    turnEnded(listed) {
      turnOpen = false;
      for (const uuid of listed) unlisted.delete(uuid);
      waitForTurn();
    },
    dropped(uuids) {
      for (const uuid of uuids) unlisted.delete(uuid);
    },
    hasUnanswered: uuids => uuids.some(uuid => unlisted.has(uuid)),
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
    /** Whether stdin must stay open: a turn runs, or one is expected for an added message. */
    isWaiting: () => turnOpen || timer !== undefined,
    /** Whether the CLI may still run a turn for an added message, also after stdin closed. */
    hasPendingTurn: () => unlisted.size > 0,
    /** To be called once the process ended. */
    end: stopWaiting,
  };
}
