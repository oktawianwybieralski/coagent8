/**
 * What a database says about the import that filled it: one entry in its table `meta`.
 *
 * @packageDocumentation
 */
import path from 'node:path';
import { ToolError } from '../../contracts/error.js';
import type { Database, Prepare } from '../../storage/database.js';
import type { LegacyFinding, LegacyKind, LegacyReason } from './legacy-files.js';
import type { LegacyFolders } from './legacy.js';

const KEY = 'migration';

/** The report of an import, stored with the data it brought. */
export interface MigrationEntry {
  schemaVersion: 1;
  /** The migration this database belongs to. */
  id: string;
  /** Tells this import from another one of the same migration. */
  attempt: string;
  /** Time of the import (ISO 8601). */
  importedAt: string;
  /** The version of CoAgent8 that did it. */
  version: string;
  /** Absolute paths of the folders the data was read from. */
  folders: LegacyFolders;
  /**
   * The migration of another data directory that had already moved the shared sessions folder; the sessions
   * were read from its backup. With `isBackupMissing` that was gone, and there are none.
   */
  sharedSessions?: { migration: string; isBackupMissing: boolean };
  /** How many of each kind are stored, those of a damaged record included. */
  counts: Record<LegacyKind, number>;
  findings: {
    /** Numbers of the files that an ordinary folder holds besides its records, by their reason. */
    routine: Partial<Record<LegacyReason, number>>;
    /** Every other file that was not taken over as it is. */
    others: LegacyFinding[];
  };
}

export const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
export const isText = (value: unknown): value is string => typeof value === 'string' && value !== '';
export const isCount = (value: unknown) => Number.isSafeInteger(value) && (value as number) >= 0;

/** Whether a stored value names the three folders by absolute paths. */
export const isFolders = (value: unknown): value is LegacyFolders =>
  isObject(value) && [value.sessions, value.delegations, value.history].every(folder => isText(folder) && path.isAbsolute(folder));

export const isCounts = (value: unknown): value is MigrationEntry['counts'] =>
  isObject(value) && [value.session, value.task, value.root, value.history].every(isCount);

export const isSharedSessions = (value: unknown): value is MigrationEntry['sharedSessions'] =>
  isObject(value) && isText(value.migration) && typeof value.isBackupMissing === 'boolean';

/** Whether a stored value is a list of findings that name their file and reason. */
export const areFindings = (value: unknown): value is LegacyFinding[] =>
  Array.isArray(value) && value.every(finding => isObject(finding) && [finding.folder, finding.file, finding.reason].every(isText));

function isMigrationEntry(value: unknown): value is MigrationEntry {
  if (!isObject(value)) return false;
  const { schemaVersion, id, attempt, importedAt, version, folders, sharedSessions, counts, findings } = value;
  return (
    schemaVersion === 1 &&
    [id, attempt, version].every(isText) &&
    isText(importedAt) &&
    Number.isFinite(Date.parse(importedAt)) &&
    isFolders(folders) &&
    (sharedSessions === undefined || isSharedSessions(sharedSessions)) &&
    isCounts(counts) &&
    isObject(findings) &&
    isObject(findings.routine) &&
    Object.values(findings.routine).every(isCount) &&
    areFindings(findings.others)
  );
}

/**
 * Reads the entry of a database.
 * @returns The entry, or null when no import filled this database.
 * @throws ToolError `PROTOCOL_ERROR` when it is not valid, and what {@link Database.readNow} throws.
 */
export function readMigrationEntry(database: Database): MigrationEntry | null {
  const row = database.readNow(prepare => prepare('SELECT value FROM meta WHERE key = ?').get(KEY));
  if (!row) return null;
  let entry: unknown;
  try {
    entry = JSON.parse(row.value as string);
  } catch {
    entry = undefined;
  }
  if (!isMigrationEntry(entry)) throw new ToolError('PROTOCOL_ERROR', `The migration entry in "${database.file}" is not valid.`);
  return entry;
}

/**
 * Stores the entry of a database that has none, inside a transaction of the caller.
 * @throws When {@link readMigrationEntry} would refuse it.
 */
export function storeMigrationEntry(prepare: Prepare, entry: MigrationEntry): void {
  if (!isMigrationEntry(entry)) throw new Error('The migration entry is not valid.');
  prepare('INSERT INTO meta (key, value) VALUES (?, ?)').run(KEY, JSON.stringify(entry));
}
