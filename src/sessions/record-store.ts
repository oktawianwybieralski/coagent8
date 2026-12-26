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

/** The system's code when it refused a read; undefined when the content is what is wrong. */
function refusedReadCode(cause: unknown): string | undefined {
  if (cause instanceof DamagedRecordError) return cause.refusedCode;
  // Our own byte limit: a file over it is no valid record, however often it is read.
  if (cause instanceof ToolError) return undefined;
  return (cause as NodeJS.ErrnoException | undefined)?.code;
}

/** One stored record cannot be interpreted, or the system refuses to read it; the others are not affected. */
export class DamagedRecordError extends ToolError {
  /** Why the system refused the read. The record itself can then be healthy; undefined when its content is wrong. */
  readonly refusedCode?: string;

  /**
   * @param what - Names the record in the message, such as `record <handle>`.
   * @param cause - What the read threw, or nothing when the value itself is not valid.
   */
  constructor(what: string, cause?: unknown) {
    const refusedCode = refusedReadCode(cause);
    super('PROTOCOL_ERROR', `The ${what} ${refusedCode ? `cannot be read (${refusedCode})` : 'is not valid'}.`, { cause });
    this.name = 'DamagedRecordError';
    this.refusedCode = refusedCode;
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
 * Narrows a list to records with these values. A store may ignore it, so the caller compares as well.
 * `sessionHandle` does not leave out a damaged record whose session cannot be told.
 */
export interface EntryFilter {
  sessionHandle?: string;
  nativeSessionId?: string;
}

/** The records of one kind, by handle. The caller has checked the handle's form. */
export interface RecordTable {
  /** The directory in which each record is a file with the name of its place; absent where records have no file of their own. */
  readonly directory?: () => string;
  /** Whether there is a record, also a damaged one. */
  has(handle: string): boolean;
  /**
   * The stored value, or undefined when there is none.
   * @throws {@link DamagedRecordError} when this record cannot be read or interpreted; another error is
   * about the store, where the store can tell.
   */
  read(handle: string): unknown;
  /** All records. The result of a task can be missing: a list does not need it. */
  entries(filter?: EntryFilter): StoredEntry[];
  /**
   * Stores a record that no other process changes, without a look at the one before.
   * @param options - Bounds and cancels the wait for other writers, where the store has one.
   */
  write(handle: string, record: object, options?: RecordWait): Promise<void>;
  /** Removes a record nobody else knows of. */
  remove(handle: string): Promise<void>;
  /**
   * The record's place for a change that depends on what is stored.
   * @param group - Keeps out every other change with this group instead of the changes of this record, so
   * that a decision to create a record can rest on others of the table. Only for a handle nobody else knows.
   */
  place(handle: string, group?: string): RecordPlace;
}

/** Records that are kept for a time after their last write. */
export interface AgingRecordTable extends RecordTable {
  /** When the record was last written, in epoch milliseconds, or undefined when there is none. */
  writtenAt(handle: string): number | undefined;
  /**
   * The handles of the records last written at `time` or before, and of each one whose time cannot be
   * read: whoever handles that record then learns why.
   */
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
  /** False when a further call has to open the state again, because it can be in another place by now. */
  isCurrent(): boolean;
  close(): void;
}
