/**
 * Tables of the SQLite database and the versioned steps that create them.
 *
 * @remarks
 * `user_version` is major x 1000 + minor. A minor step only adds, so older code of the same major
 * keeps working on the database; a step that breaks older code starts a new major. A released
 * step is never edited: a change is a new step.
 *
 * @packageDocumentation
 */

import type { DatabaseSync } from 'node:sqlite';

/** Marks the file as a CoAgent8 database: "COA8" in ASCII, stored as `application_id`. */
export const APPLICATION_ID = 0x434f4138;

/** The `user_version` of a database whose data was exported to an older version. */
export const RETIRED_VERSION = -1;

/** One change of the schema. */
export interface SchemaStep {
  /** The `user_version` after the step. */
  version: number;
  /** Makes the change, inside a transaction that also stores `version`. */
  apply(connection: DatabaseSync): void;
}

/** @returns The major part of a `user_version`. */
export function schemaMajor(version: number): number {
  return Math.floor(version / 1000);
}

/**
 * A record is JSON that its owner validates on read, so a new field needs no step. Columns
 * generated from it exist for what is queried, and cannot differ from it.
 */
const INITIAL_SCHEMA = `
CREATE TABLE meta (
  key TEXT PRIMARY KEY NOT NULL,
  value TEXT NOT NULL
) STRICT;

CREATE TABLE sessions (
  handle TEXT PRIMARY KEY NOT NULL,
  record TEXT NOT NULL,
  workspace TEXT GENERATED ALWAYS AS (json_extract(record, '$.workspace')) VIRTUAL
) STRICT;
CREATE INDEX sessions_workspace ON sessions (workspace);

-- The result is apart from the record, so a list of tasks does not load it.
CREATE TABLE tasks (
  handle TEXT PRIMARY KEY NOT NULL,
  record TEXT NOT NULL,
  result TEXT,
  updated_at INTEGER NOT NULL,
  session_handle TEXT GENERATED ALWAYS AS (json_extract(record, '$.sessionHandle')) VIRTUAL,
  native_session_id TEXT GENERATED ALWAYS AS (json_extract(record, '$.nativeSessionId')) VIRTUAL
) STRICT;
CREATE INDEX tasks_session_handle ON tasks (session_handle);
CREATE INDEX tasks_native_session_id ON tasks (native_session_id);

CREATE TABLE roots (
  handle TEXT PRIMARY KEY NOT NULL,
  record TEXT NOT NULL,
  updated_at INTEGER NOT NULL
) STRICT;

CREATE TABLE request_claims (
  handle TEXT PRIMARY KEY NOT NULL,
  pid INTEGER NOT NULL,
  identity TEXT,
  token TEXT NOT NULL,
  created_at INTEGER NOT NULL
) STRICT;

-- No foreign key to sessions: the history outlives the session record.
CREATE TABLE history_sessions (
  handle TEXT PRIMARY KEY NOT NULL,
  workspace TEXT NOT NULL,
  next_sequence INTEGER NOT NULL,
  revision TEXT NOT NULL,
  bytes INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
) STRICT;
CREATE INDEX history_sessions_updated_at ON history_sessions (updated_at);

CREATE TABLE history_events (
  id INTEGER PRIMARY KEY,
  handle TEXT NOT NULL,
  seq INTEGER NOT NULL,
  turn_id TEXT NOT NULL,
  type TEXT NOT NULL,
  at TEXT NOT NULL,
  tool_id TEXT,
  body TEXT NOT NULL
) STRICT;
CREATE UNIQUE INDEX history_events_handle_seq ON history_events (handle, seq);
CREATE INDEX history_events_handle_at ON history_events (handle, at);
CREATE INDEX history_events_tool ON history_events (handle, tool_id) WHERE tool_id IS NOT NULL;
`;

/** The steps in ascending order of `version`; the last one is the schema this code writes. */
export const SCHEMA_STEPS: readonly SchemaStep[] = [{ version: 1000, apply: connection => connection.exec(INITIAL_SCHEMA) }];
