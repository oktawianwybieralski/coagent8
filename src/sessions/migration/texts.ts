/**
 * The result of a migration in words, for the command and for doctor.
 *
 * @packageDocumentation
 */
import { stripTerminalSequences } from '../../security/redaction.js';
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
  'other-copy': 'in several folders, of which another file was taken',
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

const readVerb = (isDone: boolean) => (isDone ? 'were read' : 'will be read');

/**
 * What became, or would become, of the sessions in a folder that a migration only reads.
 * @param isDone - Whether they were read.
 */
export const readLine = (folder: string, isDone: boolean): string =>
  `The sessions of ${folder} ${readVerb(isDone)}. Its files stay; what 0.8 writes there after that is not in the database. Delete them once no older version uses them.`;

/**
 * The same for a folder that another data directory has moved into its own database.
 * @param backup - The backup they are read from, when that is known.
 */
export const movedLine = (folder: string, isDone: boolean, backup?: string): string =>
  `The sessions of ${folder} ${readVerb(isDone)}${backup ? ` from the backup ${backup}` : ''}. Another data directory has moved them into its own database, so newer states there are not taken over. Leave the files there as they are.`;

/** The same for the folders of one migration, of which those without a path were read by an earlier one. */
export const otherLines = (others: { folder: string; path?: string }[], isDone: boolean): string[] =>
  others.map(({ folder, path }) =>
    path
      ? path === folder
        ? readLine(folder, isDone)
        : movedLine(folder, isDone, path)
      : `${folder} is not read again: an earlier migration took over its sessions. What was written there since then is not taken over.`,
  );
