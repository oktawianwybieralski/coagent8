/**
 * What `migration.json` says about the result of a migration, so that it can be shown without opening the database.
 *
 * @packageDocumentation
 */
import path from 'node:path';
import { areFindings, isCount, isCounts, isObject, isSharedSessions, type MigrationEntry } from './entry.js';
import type { LegacyFinding, LegacyReason } from './legacy-files.js';
import type { LegacyFolders } from './legacy.js';

/** Keeps the file short, whatever the old folders held. */
const MAX_NAMED = 50;
const MERGED = 'merged-folder';

/** The result of a migration, with a bounded number of findings. */
export interface MigrationReport extends Pick<MigrationEntry, 'counts' | 'sharedSessions'> {
  findings: {
    /** How many findings there are of each reason. */
    byReason: Partial<Record<LegacyReason, number>>;
    /** The first findings with their file; those that an ordinary folder has are only counted. */
    named: LegacyFinding[];
  };
}

/** The report of an import. */
export function reportOf({ counts, sharedSessions, findings: { routine, others } }: MigrationEntry): MigrationReport {
  const byReason = { ...routine };
  for (const { reason } of others) byReason[reason] = (byReason[reason] ?? 0) + 1;
  return { counts, ...(sharedSessions ? { sharedSessions } : {}), findings: { byReason, named: others.slice(0, MAX_NAMED) } };
}

/** The report with the folders that are merged into their backups, each once and before the other findings. */
export function withMerged(report: MigrationReport, folders: LegacyFolders, names: (keyof LegacyFolders)[]): MigrationReport {
  const { byReason, named } = report.findings;
  const merged = names.map((folder): LegacyFinding => ({ type: 'finding', folder, file: path.basename(folders[folder]), reason: MERGED }));
  const others = named.filter(({ folder, reason }) => reason !== MERGED || !merged.some(finding => finding.folder === folder));
  const all = [...merged, ...others];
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
  const { counts, sharedSessions, findings } = value;
  return (
    isCounts(counts) &&
    (sharedSessions === undefined || isSharedSessions(sharedSessions)) &&
    isObject(findings) &&
    isObject(findings.byReason) &&
    Object.values(findings.byReason).every(isCount) &&
    areFindings(findings.named)
  );
}
