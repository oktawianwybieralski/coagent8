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

/** A record as a message names it. */
export type NamedRecord = { readonly name: string };

/**
 * Runs `step` for each record, whatever happened to the ones before it.
 * @returns The records whose step threw, in order.
 */
export function eachRecord<R extends NamedRecord>(records: readonly R[], step: (record: R) => void): RecordFailure[] {
  const failures: RecordFailure[] = [];
  for (const record of records) {
    try {
      step(record);
    } catch (err) {
      failures.push({ name: record.name, error: err as Error });
    }
  }
  return failures;
}

/**
 * Runs a removal for each record, one after another, and names in a warning each one that failed.
 * @param endsSweep - Tells an error that the removal of each further record would meet as well.
 * @returns Once each removal ended; a removal that throws or rejects does not reject it.
 * @throws The first error for which `endsSweep` returns true; the records after it are not tried.
 */
export async function sweepRecords<R extends NamedRecord>(
  records: readonly R[],
  remove: (record: R) => void | Promise<void>,
  endsSweep: (err: unknown) => boolean = () => false,
): Promise<void> {
  for (const record of records) {
    try {
      await remove(record);
    } catch (err) {
      if (endsSweep(err)) throw err;
      process.stderr.write(
        `CoAgent8: the stored record ${record.name} was left in place: ${redactDiagnostic((err as Error).message, 512)}\n`,
      );
    }
  }
}

/**
 * Runs a removal of old records as housekeeping: what the caller does next does not depend on it.
 * @param kind - Names the records in the warning, such as `tasks`.
 * @returns Once the removal ended; its failure is a warning.
 */
export async function sweepAsHousekeeping(kind: string, sweep: () => Promise<void>): Promise<void> {
  try {
    await sweep();
  } catch (err) {
    process.stderr.write(`CoAgent8: the removal of old ${kind} did not finish: ${redactDiagnostic((err as Error).message, 512)}\n`);
  }
}
