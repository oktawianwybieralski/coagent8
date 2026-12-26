/**
 * What a retired database says about the export that retired it: one entry in its table `meta`.
 *
 * @packageDocumentation
 */
import path from 'node:path';
import { ToolError } from '../../contracts/error.js';
import { hasDatabase, moveDatabaseAside, openDatabase, type Database, type Prepare } from '../../storage/database.js';
import { isObject, isText } from './entry.js';
import type { LegacyKind } from './legacy-files.js';

const KEY = 'export';

/** Something that 0.8 gets in another form than the database has it. */
export interface ExportFinding {
  kind: LegacyKind;
  handle: string;
  reason:
    /** The record is damaged in the database, and its file is as well, so that the handle stays taken. */
    | 'damaged'
    /** The task is longer than 0.8 reads, so a note stands in place of its result. */
    | 'result-left-out'
    /** The record is longer than 0.8 reads, which takes it for damaged. */
    | 'too-long'
    /** The history is longer than 0.8 reads, so its first events are left out. */
    | 'events-left-out'
    /** The history has a message in several events, which 0.8 combines when it reads its log. */
    | 'events-combined';
  /** How many events are missing then. */
  events?: number;
}

/** What the folders of an export hold. */
export interface ExportContent {
  counts: Record<LegacyKind, number>;
  findings: ExportFinding[];
}

/** The export as the database holds it. */
export interface ExportEntry {
  schemaVersion: 1;
  /** The migration whose data is exported; a database is exported once, so this names the export too. */
  id: string;
  /** The call that works on the export: another one that goes on with it takes its place here. */
  attempt: string;
  /** Time at which the database was retired (ISO 8601). */
  exportedAt: string;
  /** The version of CoAgent8 that did it. */
  version: string;
  /** The version of the database before. */
  userVersion: number;
  /** The folder that gets the sessions. */
  sessionsDir: string;
  /** Present once all folders are written, compared and on the disk; only then one is put in its place. */
  content?: ExportContent;
}

function isExportEntry(value: unknown): value is ExportEntry {
  if (!isObject(value)) return false;
  const { schemaVersion, id, attempt, exportedAt, version, userVersion, sessionsDir, content } = value;
  return (
    schemaVersion === 1 &&
    [id, attempt, exportedAt, version].every(isText) &&
    Number.isSafeInteger(userVersion) &&
    isText(sessionsDir) &&
    path.isAbsolute(sessionsDir) &&
    (content === undefined || (isObject(content) && isObject(content.counts) && Array.isArray(content.findings)))
  );
}

/**
 * Reads the entry inside or outside of a transaction.
 * @returns The entry, or null when the database is not being exported.
 * @throws ToolError `PROTOCOL_ERROR` when it is not valid.
 */
export function readExportEntry(database: Database): ExportEntry | null {
  const row = database.readNow(prepare => prepare('SELECT value FROM meta WHERE key = ?').get(KEY));
  if (!row) return null;
  let entry: unknown;
  try {
    entry = JSON.parse(row.value as string);
  } catch {
    entry = undefined;
  }
  if (!isExportEntry(entry)) throw new ToolError('PROTOCOL_ERROR', `The export entry in "${database.file}" is not valid.`);
  return entry;
}

/** Stores the entry in place of the one before, or removes it, inside a transaction of the caller. */
export function replaceExportEntry(prepare: Prepare, entry: ExportEntry | null): void {
  if (!entry) prepare('DELETE FROM meta WHERE key = ?').run(KEY);
  else
    prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value').run(
      KEY,
      JSON.stringify(entry),
    );
}

/**
 * Moves the database of a finished export aside as `coagent8.db.retired-<id>`.
 * @param guard - Asked before each change; prevents it by throwing.
 * @returns Whether no database is left at its place. False while a program has it open on Windows.
 * @throws ToolError `PROTOCOL_ERROR` when the database there is not the exported one; it then stays.
 */
export async function moveRetiredAside(dataDir: string, id: string, guard: () => Promise<void>): Promise<boolean> {
  if (await hasDatabase(dataDir)) {
    const database = await openDatabase(dataDir, { create: false, acceptRetired: true });
    try {
      if (readExportEntry(database)?.id !== id) {
        throw new ToolError(
          'PROTOCOL_ERROR',
          `The database "${database.file}" is not the one whose data was exported by ${id}, as migration.json says. Nothing was changed. Move it away together with its -wal and -shm files, and try again.`,
        );
      }
    } finally {
      database.close();
    }
  }
  return moveDatabaseAside(dataDir, `retired-${id}`, guard);
}
