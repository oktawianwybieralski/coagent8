/**
 * Removes the history of sessions: on request, and what is past its limits. Both work also with
 * `coagent8_HISTORY=off`, which stops new history only (#422).
 *
 * @packageDocumentation
 */

import { getDataDir } from '../../paths.js';
import { deleteFromBackups, type BackupDeletion } from '../migration/backups.js';
import { openState, state, usesDatabase } from '../state.js';
import type { PruneOptions } from './store.js';

/**
 * Permanently removes the history of a session.
 *
 * @param handle - Session handle to delete.
 * @param workspace - Calling workspace path for verification.
 * @param recordedWorkspace - Workspace in the session's own record, when there is one.
 * @returns Names of what was removed; empty when nothing was stored.
 * @throws When the handle is invalid, the history belongs to another workspace, or not everything could
 * be removed.
 */
export async function deleteHistory(handle: string, workspace: string, recordedWorkspace?: string | null): Promise<string[]> {
  await openState();
  return state().history.remove(handle, workspace, recordedWorkspace);
}

/**
 * Permanently removes a session, its record, its history and its tasks, from what the migration of its data directory left: the
 * backups of the old folders and the databases that an export retired. In files there is nothing of that. In the other sessions
 * folders it read, the record stays and is named.
 *
 * @param recordedWorkspace - Workspace in the session's own record, when there is one.
 * @returns What was removed, and what was not with the reason.
 * @throws When it cannot be told what there is.
 */
export async function deleteBackedUpSession(handle: string, workspace: string, recordedWorkspace?: string | null): Promise<BackupDeletion> {
  if (!usesDatabase()) return { removed: [], kept: [] };
  return deleteFromBackups(getDataDir(), handle, workspace, recordedWorkspace);
}

/**
 * Removes histories that have expired, and the oldest ones over the total limit; none of a session
 * whose turn runs.
 *
 * @throws When the limit is still exceeded.
 */
export async function pruneHistoryDirectory(options?: PruneOptions): Promise<void> {
  await openState();
  await state().history.prune(options);
}
