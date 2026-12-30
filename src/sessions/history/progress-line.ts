/**
 * One history event as a line of progress.
 *
 * @packageDocumentation
 */
import { redactDiagnostic } from '../../security/redaction.js';
import type { PaginatedHistoryEvent } from './types.js';

/** An event as a progress view lists it. */
export interface ProgressEvent {
  at: string;
  type: PaginatedHistoryEvent['type'];
  text: string;
}

/** History-derived text for public output: redacted like every diagnostic, on one line. */
export function publicLine(text: string, max: number): string {
  const flat = redactDiagnostic(text, 16 * 1024)
    .replace(/\s+/g, ' ')
    .trim();
  return flat.length <= max ? flat : `${flat.slice(0, max)}...`;
}

/** What an event says about progress; a message is named by its size, not quoted. */
export function progressEvent(e: PaginatedHistoryEvent): ProgressEvent {
  const text = (() => {
    switch (e.type) {
      case 'tool_started':
        return `tool started: ${publicLine(e.name, 128)}`;
      case 'tool_finished':
        return `tool finished: ${publicLine(e.name, 128)} (${e.success ? 'ok' : e.reason ? `error: ${publicLine(e.reason, 200)}` : 'error'})`;
      case 'status':
        return `status: ${publicLine(e.message, 200)}`;
      case 'warning':
        return `warning: ${publicLine(e.message, 200)}`;
      case 'error':
        return `error ${e.error.code}: ${publicLine(e.error.message, 200)}`;
      case 'turn_started':
        return 'turn started';
      case 'turn_finished':
        return `turn finished: ${e.status}`;
      case 'user_message':
        return `user message (${e.fragment?.totalBytes ?? Buffer.byteLength(e.text)} bytes)`;
      default:
        return `assistant message (${e.fragment?.totalBytes ?? Buffer.byteLength(e.text)} bytes)`;
    }
  })();
  return { at: e.timestamp, type: e.type, text };
}
