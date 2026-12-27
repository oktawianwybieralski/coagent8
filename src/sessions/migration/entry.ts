/**
 * What a database says about the import that filled it: one entry in its table `meta`.
 *
 * @packageDocumentation
 */
import path from 'node:path';
import { ToolError } from '../../contracts/error.js';
import type { Database, Prepare } from '../../storage/database.js';
import type { LegacyFinding, LegacyKind, LegacyReason } from './legacy-files.js';

const KEY = 'migration';
const MIGRATION_ID = /^[\w-]{1,80}$/;

/** A sessions folder outside the own ones of the data directory, by its real path. */
export interface OtherSessions {
  folder: string;
  /** Time just before the folder was listed (ISO 8601); absent until it was read. */
  readAt?: string;
}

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
  /** The other sessions folders that this migration or an earlier one of the data directory read. */
  others: OtherSessions[];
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

const isTime = (value: unknown) => isText(value) && Number.isFinite(Date.parse(value));

/** Whether a text can stand in the name of a backup. */
export const isMigrationId = (value: unknown): value is string => typeof value === 'string' && MIGRATION_ID.test(value);

export const areOthers = (value: unknown): value is OtherSessions[] =>
  Array.isArray(value) &&
  value.every(
    other =>
      isObject(other) && isText(other.folder) && path.isAbsolute(other.folder) && (other.readAt === undefined || isTime(other.readAt)),
  );

export const isCounts = (value: unknown): value is MigrationEntry['counts'] =>
  isObject(value) && [value.session, value.task, value.root, value.history].every(isCount);

/** Whether a stored value is a list of findings that name their file and reason. */
export const areFindings = (value: unknown): value is LegacyFinding[] =>
  Array.isArray(value) && value.every(finding => isObject(finding) && [finding.folder, finding.file, finding.reason].every(isText));

function isMigrationEntry(value: unknown): value is MigrationEntry {
  if (!isObject(value)) return false;
  const { schemaVersion, id, attempt, importedAt, version, others, counts, findings } = value;
  return (
    schemaVersion === 1 &&
    [id, attempt, version].every(isText) &&
    isTime(importedAt) &&
    areOthers(others) &&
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
