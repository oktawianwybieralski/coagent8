/**
 * The count of what a migration takes over from the old folders and what it finds wrong there.
 *
 * @packageDocumentation
 */
import type { MigrationEntry } from './entry.js';
import type { ImportedRecord } from './import-item.js';
import type { LegacyFinding, LegacyReason } from './legacy-files.js';
import type { LegacyHistory, LegacyItem } from './legacy.js';

/** Files of which nothing has to be kept. */
export const ROUTINE: ReadonlySet<LegacyReason> = new Set(['claim', 'lock', 'temporary', 'size-cache']);

/** The damaged record a finding stands for, or undefined when it stands for none. */
function damagedRecord({ kind, handle, reason, writtenAt }: LegacyFinding): ImportedRecord | undefined {
  const isDamaged = reason === 'damaged' || reason === 'not-a-file';
  if (!isDamaged || !kind || kind === 'history' || handle === undefined || writtenAt === undefined) return undefined;
  return { type: 'record', kind, handle, record: null, writtenAt };
}

/** The counts and findings of the items given to it. */
export class Tally {
  readonly counts: MigrationEntry['counts'] = { session: 0, task: 0, root: 0, history: 0 };
  readonly findings: MigrationEntry['findings'] = { routine: {}, others: [] };

  /**
   * Counts an item.
   * @returns What the database gets for it, or undefined for nothing.
   */
  add(item: LegacyItem): ImportedRecord | LegacyHistory | undefined {
    if (item.type === 'finding') {
      const { routine, others } = this.findings;
      if (ROUTINE.has(item.reason)) routine[item.reason] = (routine[item.reason] ?? 0) + 1;
      else others.push(item);
    }
    const stored = item.type === 'finding' ? damagedRecord(item) : item;
    if (stored) this.counts[stored.type === 'history' ? 'history' : stored.kind]++;
    return stored;
  }
}
