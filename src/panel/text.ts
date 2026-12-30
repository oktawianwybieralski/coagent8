/**
 * Texts of records, errors and arguments as the panel may show them.
 *
 * @packageDocumentation
 */
import { redactDiagnostic, stripTerminalSequences } from '../security/redaction.js';

/**
 * Without terminal sequences and control characters, for redaction to run on: one inside a credential hides
 * it from the patterns, and removing it afterwards would join the parts again. The C1 controls go too, so
 * that a later strip finds nothing left to remove.
 */
export function plainText(text: string): string {
  return stripTerminalSequences(text).replace(/[\x80-\x9f]/g, '');
}

/** The part of a task, root or session handle that tells it from the others on a screen. */
export const shortId = (id: string) => id.replace(/^(task|root|syn_sess)_/, '').slice(0, 8);

/** An error or an argument as a diagnostic: made plain, then redacted. */
export function redactedText(value: unknown, budget?: number): string {
  return redactDiagnostic(typeof value === 'string' ? plainText(value) : value, budget);
}
