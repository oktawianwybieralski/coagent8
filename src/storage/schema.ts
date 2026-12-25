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
-- A history that is being removed has its handle in removed_handle only: it is gone for readers at once,
-- and its content is deleted in steps. A new history of the same session gets an id of its own.
CREATE TABLE history_sessions (
  id INTEGER PRIMARY KEY,
  handle TEXT UNIQUE,
  removed_handle TEXT,
  workspace TEXT NOT NULL,
  next_sequence INTEGER NOT NULL,
  revision TEXT NOT NULL,
  bytes INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
) STRICT;
CREATE INDEX history_sessions_updated_at ON history_sessions (updated_at);

-- item_id is the message or the tool call an event belongs to. The body has no value of a column.
CREATE TABLE history_events (
  history_id INTEGER NOT NULL,
  seq INTEGER NOT NULL,
  turn_id TEXT NOT NULL,
  type TEXT NOT NULL,
  at TEXT NOT NULL,
  item_id TEXT,
  body TEXT NOT NULL,
  PRIMARY KEY (history_id, seq)
) STRICT, WITHOUT ROWID;
CREATE INDEX history_events_at ON history_events (history_id, at);
-- The events that a later one of their turn can continue or replace. The type is in the key although
-- there are two: without it, the planner searches the primary key for the whole history.
CREATE INDEX history_events_merged ON history_events (history_id, turn_id, type, item_id)
  WHERE type IN ('assistant_message', 'turn_finished');

-- The text of a message in the parts it was streamed in, each the content of a JSON string. In one
-- column, every part would write the whole message again.
CREATE TABLE history_texts (
  id INTEGER PRIMARY KEY,
  history_id INTEGER NOT NULL,
  seq INTEGER NOT NULL,
  part INTEGER NOT NULL,
  text TEXT NOT NULL
) STRICT;
CREATE UNIQUE INDEX history_texts_part ON history_texts (history_id, seq, part);
`;

/** The steps in ascending order of `version`; the last one is the schema this code writes. */
export const SCHEMA_STEPS: readonly SchemaStep[] = [{ version: 1000, apply: connection => connection.exec(INITIAL_SCHEMA) }];
