/**
 * What `migration.json` says about the result of a migration, so that it can be shown without opening the database.
 *
 * @packageDocumentation
 */
import { areFindings, isCount, isCounts, isObject, type MigrationEntry } from './entry.js';
import type { LegacyFinding, LegacyReason } from './legacy-files.js';
import type { LegacyFolders } from './legacy.js';

/** Keeps the file short, whatever the old folders held. */
const MAX_NAMED = 50;
const MERGED = 'merged-folder';

/** The result of a migration, with a bounded number of findings. */
export interface MigrationReport extends Pick<MigrationEntry, 'counts'> {
  findings: {
    /** How many findings there are of each reason. */
    byReason: Partial<Record<LegacyReason, number>>;
    /** The first findings with their file; those that an ordinary folder has are only counted. */
    named: LegacyFinding[];
  };
}

/** The report of an import. */
export function reportOf({ counts, findings: { routine, others } }: Pick<MigrationEntry, 'counts' | 'findings'>): MigrationReport {
  const byReason = { ...routine };
  for (const { reason } of others) byReason[reason] = (byReason[reason] ?? 0) + 1;
  return { counts, findings: { byReason, named: others.slice(0, MAX_NAMED) } };
}

/** The report with a folder that is merged into its backup: once, and before the other findings. */
export function withMerged(report: MigrationReport, folder: keyof LegacyFolders): MigrationReport {
  const { byReason, named } = report.findings;
  const merged: LegacyFinding = { type: 'finding', folder, file: folder, reason: MERGED };
  const all = [merged, ...named.filter(finding => finding.reason !== MERGED || finding.folder !== folder)];
  return {
    ...report,
    findings: {
      byReason: { ...byReason, [MERGED]: all.filter(({ reason }) => reason === MERGED).length },
      named: all.slice(0, MAX_NAMED),
    },
  };
}

/** Whether a stored value is a report. */
export function isReport(value: unknown): value is MigrationReport {
  if (!isObject(value)) return false;
  const { counts, findings } = value;
  return (
    isCounts(counts) &&
    isObject(findings) &&
    isObject(findings.byReason) &&
    Object.values(findings.byReason).every(isCount) &&
    areFindings(findings.named)
  );
}
