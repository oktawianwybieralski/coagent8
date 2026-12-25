/**
 * Prepares the events of a turn for the history store.
 *
 * @remarks
 * Streamed parts of a message are combined for each flush, and what is redacted is decided on the
 * message as a whole: an incomplete credential is held back with `computeSafeCommitPoint`.
 *
 * @packageDocumentation
 */

import { truncateToByteLength } from '../../execution/runtime/stream.js';
import { computeSafeCommitPoint, redactCredentialFormats, redactDiagnostic } from '../../security/index.js';
import type { AdapterEvent, ProviderId, BackendReadContext, ExecutionBudget } from '../../contracts/index.js';
import type { RecordWait } from '../record-update.js';
import { openState, state } from '../state.js';
import { pruneHistoryDirectory } from './removal.js';
import type { HistoryAppender } from './store.js';
import { validateEvent, sanitize } from './types.js';

/**
 * Creates an append-only history writer for an active conversation turn.
 *
 * @param handle - Valid session handle.
 * @param workspace - Absolute canonical workspace path.
 * @param provider - Execution provider ID (e.g. 'codex', 'agy', 'claude').
 * @param turnId - Unique turn UUID for event correlation.
 * @param options - Optional context, abort signal, or execution budget (`EXEC-001-T09c`).
 * @returns Object exposing `accept(event)`, `flush()`, and `disabled`.
 */
export function createHistoryWriter(
  handle: string,
  workspace: string,
  provider: ProviderId,
  turnId: string,
  options?: { context?: BackendReadContext; abortSignal?: AbortSignal; budget?: ExecutionBudget },
) {
  const pending: AdapterEvent[] = [];
  const rawAssembled = new Map<string, string>();
  const emittedRedactedText = new Map<string, string>();
  let chain = Promise.resolve();
  let writeError: Error | undefined;
  let writerDisabled = false;
  let hasStored = false;
  let append: HistoryAppender | undefined;
  const disabled = process.env.coagent8_HISTORY === 'off';
  let hasSwept = false;
  let isStreaming = false;

  function accept(event: AdapterEvent) {
    if (disabled || writerDisabled) return;
    validateEvent(event);
    if (event.type === 'assistant_delta') isStreaming = true;
    if (event.type === 'turn_finished') isStreaming = false;

    if (pending.length >= 10000) throw new Error('History event limit exceeded.');

    if (event.type === 'assistant_delta') {
      const prev = rawAssembled.get(event.messageId) || '';
      const bounded = truncateToByteLength(prev + event.text, 1024 * 1024);
      rawAssembled.set(event.messageId, bounded);
      const last = pending[pending.length - 1];
      if (last && last.type === 'assistant_delta' && last.messageId === event.messageId) {
        last.text += event.text;
      } else {
        pending.push({ ...event });
      }
    } else if (event.type === 'assistant_message') {
      const bounded = truncateToByteLength(event.text, 1024 * 1024);
      rawAssembled.set(event.messageId, bounded);
      const redacted = redactCredentialFormats(bounded);
      emittedRedactedText.set(event.messageId, redacted);
      const index = pending.findIndex(e => e.type === 'assistant_message' && e.messageId === event.messageId);
      const snapshot: AdapterEvent = { type: 'assistant_message', messageId: event.messageId, text: redacted };
      if (index >= 0) pending[index] = snapshot;
      else pending.push(snapshot);
    } else {
      pending.push(sanitize(event));
    }
  }

  /** Removes expired archives once per writer, as the first write does while archiving is on (#422). */
  async function sweepWhileDisabled() {
    if (hasSwept) return;
    hasSwept = true;
    try {
      await pruneHistoryDirectory({
        keep: handle,
        wait: options?.context ?? { abortSignal: options?.abortSignal, budget: options?.budget },
      });
    } catch (err) {
      // Nothing was to be saved, so a failed sweep is no history error of the turn.
      process.stderr.write(`Warning: history pruning failed: ${redactDiagnostic((err as Error).message)}\n`);
    }
  }

  async function flush() {
    if (disabled) return sweepWhileDisabled();
    if (writerDisabled) return;

    // Coalesce assistant_delta events in place to preserve chronological ordering
    const isTurnFinished = pending.some(e => e.type === 'turn_finished');
    const processedMessageIds = new Set<string>();
    const coalesced: AdapterEvent[] = [];

    const commitMessage = (messageId: string, isFinished: boolean) => {
      const rawText = rawAssembled.get(messageId) || '';
      const safePoint = computeSafeCommitPoint(rawText, isFinished);
      const rawToCommit = rawText.slice(0, safePoint);
      const redacted = redactCredentialFormats(rawToCommit);
      const previouslyEmitted = emittedRedactedText.get(messageId) || '';

      if (redacted.length > previouslyEmitted.length) {
        if (redacted.startsWith(previouslyEmitted)) {
          coalesced.push({
            type: 'assistant_delta',
            messageId,
            text: redacted.slice(previouslyEmitted.length),
          });
          emittedRedactedText.set(messageId, redacted);
        } else {
          // A boundary rewrite occurred; emit assistant_message, which replaces the stored message
          coalesced.push({
            type: 'assistant_message',
            messageId,
            text: redacted,
          });
          emittedRedactedText.set(messageId, redacted);
        }
      }
    };

    for (let i = 0; i < pending.length; i++) {
      const event = pending[i];
      if (event.type === 'assistant_delta') {
        if (processedMessageIds.has(event.messageId)) continue;

        const msgIndex = pending.findLastIndex(e => e.type === 'assistant_message' && e.messageId === event.messageId);
        if (msgIndex !== -1 && i < msgIndex) {
          continue;
        }

        processedMessageIds.add(event.messageId);
        commitMessage(event.messageId, isTurnFinished);
      } else if (event.type === 'turn_finished') {
        // Before finalizing turn, flush all uncommitted tails from rawAssembled
        for (const [msgId] of rawAssembled.entries()) {
          if (!processedMessageIds.has(msgId)) {
            processedMessageIds.add(msgId);
            commitMessage(msgId, true);
          }
        }
        coalesced.push(event);
      } else {
        coalesced.push(event);
      }
    }
    pending.length = 0;

    const batch = coalesced.map(sanitize);
    if (!batch.length) return;

    // The caller can still cancel the start of a turn; what the turn did afterwards is stored anyway.
    const wait: RecordWait | undefined =
      !hasStored && !isTurnFinished
        ? (options?.context ??
          (options?.abortSignal || options?.budget ? { abortSignal: options.abortSignal, budget: options.budget } : undefined))
        : undefined;

    chain = chain
      .then(async () => {
        if (!append) {
          await openState();
          append = state().history.appender({ handle, workspace, provider, turnId });
        }
        await append(batch, isStreaming, wait);
        hasStored = true;
      })
      .catch(err => {
        writeError = err;
        writerDisabled = true;
      });

    await chain;
    if (writeError) throw writeError;
  }

  return { accept, flush, disabled };
}
