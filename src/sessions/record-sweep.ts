/**
 * Work on stored records one at a time, so that one that fails does not keep it from the others (#412).
 *
 * @packageDocumentation
 */
import { redactDiagnostic } from '../security/redaction.js';

/** A record whose step failed. */
export interface RecordFailure {
  name: string;
  error: Error;
}

/**
 * Runs `step` for each record, whatever happened to the ones before it.
 * @returns The records whose step threw, in order.
 */
export function eachRecord(names: readonly string[], step: (name: string) => void): RecordFailure[] {
  const failures: RecordFailure[] = [];
  for (const name of names) {
    try {
      step(name);
    } catch (err) {
      failures.push({ name, error: err as Error });
    }
  }
  return failures;
}

/** Runs a removal for each record and names every one that failed in a warning; it never throws for a record. */
export function sweepRecords(names: readonly string[], remove: (name: string) => void): void {
  for (const { name, error } of eachRecord(names, remove)) {
    process.stderr.write(`CoAgent8: the stored record ${name} was left in place: ${redactDiagnostic(error.message, 512)}\n`);
  }
}
