/**
 * What sessions, tasks, roots and histories need from the place they are kept in.
 *
 * @remarks
 * A record is a JSON object. Whoever owns it validates it: a store refuses at most what it cannot
 * keep or interpret. Records are read synchronously, because decisions between two awaits rest on them; histories are not.
 *
 * @packageDocumentation
 */
import { ToolError } from '../contracts/error.js';
import type { HistoryStore } from './history/store.js';
import type { RecordPlace, RecordWait } from './record-update.js';

/** One stored record cannot be interpreted; the others are not affected. */
export class DamagedRecordError extends ToolError {
  /**
   * @param what - Names the record in the message, such as `record <handle>`.
   * @param cause - Why it cannot be interpreted, or nothing when the value itself is not valid.
   */
  constructor(what: string, cause?: unknown) {
    super('PROTOCOL_ERROR', `The ${what} is not valid.`, { cause });
    this.name = 'DamagedRecordError';
  }
}

/** A record of a list. `read` gives it as it was listed or as it is by then: undefined when it is gone. */
export interface StoredEntry {
  handle: string;
  /** Names the record in a message, like {@link RecordPlace.name}. */
  name: string;
  /** @throws {@link DamagedRecordError} */
  read(): unknown;
}

/**
 * Narrows a list to records with these values; of both, only `sessionHandle` counts. It does not
 * leave out a damaged record whose session cannot be told, so the caller compares as well.
 */
export interface EntryFilter {
  sessionHandle?: string;
  nativeSessionId?: string;
}

/** The records of one kind, by handle. The caller has checked the handle's form. */
export interface RecordTable {
  /** Whether there is a record, also a damaged one. */
  has(handle: string): boolean;
  /**
   * The stored value, or undefined when there is none.
   * @throws {@link DamagedRecordError} when this record cannot be interpreted; another error is about the store.
   */
  read(handle: string): unknown;
  /** All records. The result of a task can be missing: a list does not need it. */
  entries(filter?: EntryFilter): StoredEntry[];
  /**
   * Stores a record that no other process changes, without a look at the one before.
   * @param options - Bounds and cancels the wait for other writers.
   */
  write(handle: string, record: object, options?: RecordWait): Promise<void>;
  /** Removes a record nobody else knows of. */
  remove(handle: string): Promise<void>;
  /** The record's place for a change that depends on what is stored, also in other records: it keeps every other change out. */
  place(handle: string): RecordPlace;
}

/** Records that are kept for a time after their last write. */
export interface AgingRecordTable extends RecordTable {
  /** When the record was last written, in epoch milliseconds, or undefined when there is none. */
  writtenAt(handle: string): number | undefined;
  /** The handles of the records last written at `time` or before. */
  writtenUntil(time: number): string[];
}

/** The state of one data directory. */
export interface StateStore {
  readonly sessions: RecordTable;
  readonly tasks: AgingRecordTable;
  readonly roots: RecordTable;
  /** Claims on a request id, by the handle of the task it stands for. */
  readonly claims: AgingRecordTable;
  /** The events of the sessions' turns. */
  readonly history: HistoryStore;
  /**
   * Makes sure that content removed by earlier changes is not left on the disk.
   * @returns False when another process still kept it in use at the end of the wait.
   */
  eraseRemoved(): Promise<boolean>;
  /** Whether an error concerns the whole store, so that the same work on another record would fail as well. */
  isStoreFailure(err: unknown): boolean;
  /** False when a further call has to open the state again. */
  isCurrent(): boolean;
  close(): void;
}
