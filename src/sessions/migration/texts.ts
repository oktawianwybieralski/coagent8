/**
 * The result of a migration in words, for the command and for doctor.
 *
 * @packageDocumentation
 */
import { stripTerminalSequences } from '../../security/redaction.js';
import type { MigrationEntry } from './entry.js';
import type { LegacyKind, LegacyReason } from './legacy-files.js';
import type { MigrationReport } from './report.js';
import { ROUTINE } from './tally.js';

/** Findings that are shown with their file. */
const MAX_NAMED = 10;
/** Longest shown name of a file, with its folder; that of a history fits. */
const MAX_NAME = 80;

const KINDS: [LegacyKind, string, string][] = [
  ['session', 'session', 'sessions'],
  ['task', 'task', 'tasks'],
  ['root', 'root', 'roots'],
  ['history', 'history', 'histories'],
];

const REASONS: Record<LegacyReason, string> = {
  damaged: 'damaged',
  'torn-line': 'with a cut last line',
  'damaged-line': 'with a damaged line',
  'snapshot-used': 'read from the snapshot, because the log is damaged',
  'log-used': 'read from the log, because the snapshot is damaged',
  renumbered: 'with events that got new numbers',
  vanished: 'gone before it was read',
  'not-a-file': 'a folder in the place of a file',
  'merged-folder': 'created again by an older version and moved into the backup, not into the database',
  claim: 'start of a task',
  lock: 'lock',
  temporary: 'temporary file',
  'size-cache': 'size cache',
  'unknown-name': 'with a name that CoAgent8 does not use',
};

/** A `coagent8 data` command for a person to run. It names the data directory, since a shell can lack the variable a client sets. */
export const dataCommand = (args: string, dataDir: string): string => `coagent8 data ${args} --data-dir="${dataDir}"`;

/** The day of a time, in UTC. */
export const dayOf = (time: string | number): string => {
  const date = new Date(time);
  return Number.isNaN(date.getTime()) ? 'an unknown day' : date.toISOString().slice(0, 10);
};

/** How many records of each kind there are. */
export const countsText = (counts: Record<LegacyKind, number>): string =>
  KINDS.map(([kind, one, many]) => `${counts[kind]} ${counts[kind] === 1 ? one : many}`).join(', ');

/** The numbers of the findings that are not routine, and the first of them with their file; empty without one. */
export function findingLines({ byReason, named }: MigrationReport['findings']): string[] {
  // Of a routine file nothing has to be kept, so it would read like a loss.
  const numbers = Object.entries(byReason).filter(([reason, count]) => count && !ROUTINE.has(reason as LegacyReason));
  if (!numbers.length) return [];
  const lines = [`Not taken over as they were: ${numbers.map(([reason, count]) => `${count} ${wordsFor(reason)}`).join(', ')}.`];
  const total = numbers.reduce((sum, [, count]) => sum + count, 0);
  const shown = named.slice(0, MAX_NAMED).map(({ folder, file, reason }) => {
    const name = stripTerminalSequences(reason === 'merged-folder' ? file : `${folder}/${file}`).replace(/\s+/g, ' ');
    return name.length > MAX_NAME ? `${name.slice(0, MAX_NAME)}...` : name;
  });
  if (shown.length) lines.push(`  ${shown.join(', ')}${total > shown.length ? `, and ${total - shown.length} more` : ''}`);
  return lines;
}
/** A reason of a newer version has no words here. */
const wordsFor = (reason: string) => (REASONS as Record<string, string>)[reason] ?? reason;

/** What became of sessions whose folder another data directory had moved; empty without one. */
export const sharedLines = ({ sharedSessions }: Pick<MigrationEntry, 'sharedSessions'>): string[] =>
  sharedSessions
    ? [
        sharedSessions.isBackupMissing
          ? 'The sessions folder is shared with another data directory, which moved it before and whose backup has ended, so there are no sessions to take over.'
          : 'The sessions come from the backup of another data directory, which shares the sessions folder and moved it before.',
      ]
    : [];
