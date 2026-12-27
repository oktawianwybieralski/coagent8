/**
 * `coagent8 data`: shows or runs the move of the data of 0.8 into the database, and exports it back.
 *
 * @packageDocumentation
 */
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { getDataDir } from '../paths.js';
import { redactDiagnostic, redactHomePath, stripTerminalSequences } from '../security/redaction.js';
import { DATABASE_FILE, hasDatabase } from '../storage/database.js';
import { getSessionsDir } from './activity.js';
import { hasRetiredDatabase } from './migration/backups.js';
import { keptLines, takenOverLines } from './migration/data-summary.js';
import type { ExportFinding } from './migration/export-entry.js';
import { exportLegacyState } from './migration/export.js';
import { BACKUP_DAYS } from './migration/fence.js';
import { readIntent } from './migration/intent.js';
import { ownFolders } from './migration/legacy.js';
import { migrateLegacyState } from './migration/migrate.js';
import { isUnknown } from './migration/others.js';
import { previewMigration, type MigrationPreview } from './migration/preview.js';
import { reportOf, type MigrationReport } from './migration/report.js';
import { countsText, dataCommand, dayOf, findingLines, otherLines } from './migration/texts.js';

const USAGE = `Usage: coagent8 data <migrate|export> [options]
  coagent8 data migrate [--apply] [--data-dir=<path>]
      Shows what moving the data of 0.8 into the database would do; --apply does it.
  coagent8 data export --to-0.8 [--data-dir=<path>]
      --to-0.8 writes the data of the database back to the old folders, so that version 0.8.3 or 0.8.4 can go on with it.`;

interface Command {
  name: 'migrate' | 'export';
  isApplied: boolean;
  dataDir?: string;
}

/** The command of these arguments, or what is wrong with them. */
function parse([name, ...rest]: string[]): Command | string {
  if (name === undefined) return 'Missing subcommand.';
  if (name !== 'migrate' && name !== 'export') return `Unknown subcommand '${redactDiagnostic(name, 64)}'.`;
  const consent = name === 'migrate' ? '--apply' : '--to-0.8';
  const command: Command = { name, isApplied: false };
  for (let index = 0; index < rest.length; index++) {
    const arg = rest[index]!;
    if (arg === consent) command.isApplied = true;
    else if (arg === '--data-dir' || arg.startsWith('--data-dir=')) {
      const value = arg === '--data-dir' ? rest[++index] : arg.slice('--data-dir='.length);
      if (!value || (arg === '--data-dir' && value.startsWith('--'))) return "Missing value for argument '--data-dir'.";
      // The texts show the home folder like this, and no shell replaces it inside quotes.
      command.dataDir = value.replace(/^~(?=$|[\\/])/, () => os.homedir());
    } else return `Unknown argument '${redactDiagnostic(arg, 64)}'.`;
  }
  if (name === 'export' && !command.isApplied) return 'Missing --to-0.8.';
  return command;
}

const sizeText = (bytes: number) => (bytes < 1024 * 1024 ? `${Math.ceil(bytes / 1024)} KiB` : `${(bytes / 1024 / 1024).toFixed(1)} MiB`);
const reportLines = (report: MigrationReport) => [`  ${countsText(report.counts)}`, ...findingLines(report.findings)];
const workLines = (work?: string) => (work ? [`It waits first, because ${work}.`] : []);
const NOTHING_CHANGED = 'Nothing was changed. To do it, repeat the command with --apply.';

/** What a preview says, without an error of a refusal. */
async function previewLines(dataDir: string, preview: Exclude<MigrationPreview, { next: 'refused' }>): Promise<string[]> {
  switch (preview.next) {
    case 'nothing':
      return [
        `Nothing to do: the data in ${dataDir} is in the database.`,
        ...reportLines(reportOf(preview.entry)),
        ...(await takenOverLines(preview.entry.others)),
      ];
    case 'create':
      return [
        `There is no data of 0.8 in ${dataDir}.`,
        ...otherLines(preview.others, false),
        'An empty database would be created.',
        NOTHING_CHANGED,
      ];
    case 'migrate':
      return [
        `This data of 0.8 in ${dataDir} would be moved into the database (${sizeText(preview.bytes)}):`,
        ...reportLines(reportOf(preview)),
        ...workLines(preview.work),
        ...otherLines(preview.others, false),
        `The old folders would be kept as backups for ${BACKUP_DAYS} days: ${Object.values(ownFolders(dataDir)).join(', ')}`,
        NOTHING_CHANGED,
      ];
    case 'continue':
      return [
        `The migration of the data in ${dataDir} is not complete and would go on.`,
        ...(preview.merged.length
          ? [
              `An older version of CoAgent8 has created these folders again, whose files would be moved into the backups and not into the database: ${preview.merged.join(', ')}`,
            ]
          : []),
        ...otherLines(preview.others, false),
        ...workLines(preview.work),
        NOTHING_CHANGED,
      ];
    case 'exported':
      return [
        `The data in ${dataDir} was exported to the files of 0.8 on ${dayOf(preview.exportedAt)} and stays there.`,
        'It would be moved into the database again, with what 0.8 changed since then.',
        ...otherLines(preview.others, false),
        // It can still be in its place, when a program had it open.
        ...((await hasDatabase(dataDir)) || (await hasRetiredDatabase(dataDir))
          ? [`The retired database, which alone holds what the export left out, would be removed ${BACKUP_DAYS} days after that.`]
          : []),
        NOTHING_CHANGED,
      ];
  }
}

async function migrate(dataDir: string, sessionsDir: string, abortSignal: AbortSignal): Promise<string[]> {
  const { entry, isNew, others } = await migrateLegacyState(dataDir, sessionsDir, { abortSignal, isAfterExport: true });
  // It has the folders that were merged later as well.
  const intent = await readIntent(dataDir);
  return [
    `The data in ${dataDir} ${isNew ? 'was moved into' : 'was already in'} the database:`,
    ...reportLines(intent?.report ?? reportOf(entry)),
    ...(others ? otherLines(others, true) : await takenOverLines(entry.others)),
    ...(intent ? await keptLines(dataDir, intent) : []),
  ];
}

const EXPORT_REASONS: Record<ExportFinding['reason'], string> = {
  damaged: 'damaged, also in the database',
  'result-left-out': 'result too long for 0.8, left out',
  'too-long': 'too long for 0.8, which takes it for damaged',
  'events-left-out': 'first events left out, because the history is too long for 0.8',
  'events-combined': 'events of one message combined',
};
const MAX_EXPORT_FINDINGS = 10;

/**
 * What to do about the variables that lead 0.8 to a sessions folder without the exported sessions; empty when none is known.
 * @param sessionsDir - The folder that the environment of this command names.
 * @param others - The folders that were read.
 */
function variableLines(dataDir: string, sessionsDir: string, others: string[]): string[] {
  const places = [
    ...(others.length ? [`${others.join(', ')}, and a later migration does not read that folder again`] : []),
    ...(isUnknown(dataDir, sessionsDir, others) ? [`${path.resolve(sessionsDir)}, where these sessions are missing`] : []),
  ];
  if (!places.length) return [];
  return [
    `All sessions are in ${ownFolders(dataDir).sessions}. Remove coagent8_SESSIONS_DIR and coagent8_SESSIONS from every client before you start 0.8. Otherwise 0.8 goes on in ${places.join('; or in ')}.`,
  ];
}

async function exportBack(dataDir: string, sessionsDir: string, abortSignal: AbortSignal): Promise<string[]> {
  const { id, counts, findings, others, isDatabaseMoved } = await exportLegacyState(dataDir, { abortSignal });
  const more = findings.length - MAX_EXPORT_FINDINGS;
  const database = path.join(dataDir, isDatabaseMoved ? `${DATABASE_FILE}.retired-${id}` : DATABASE_FILE);
  return [
    `The data in ${dataDir} was written back to the files of 0.8:`,
    `  ${countsText(counts)}`,
    ...(findings.length ? ['Not as in the database, which keeps the whole:'] : []),
    ...findings.slice(0, MAX_EXPORT_FINDINGS).map(({ kind, handle, reason }) => `  ${kind} ${handle}: ${EXPORT_REASONS[reason]}`),
    ...(more > 0 ? [`  and ${more} more`] : []),
    ...variableLines(dataDir, sessionsDir, others),
    ...(isDatabaseMoved ? [] : ['A program still has the old database open. It is no longer used and does no harm.']),
    'Next, go back to the older version: run "coagent8 runtime rollback <sha256>" ("coagent8 runtime status" lists the installed ones), or start version 0.8.3 or 0.8.4.',
    `To use the database again later, run '${dataCommand('migrate --apply', dataDir)}' with the new version.`,
    `The database is kept as ${database}. A later migration removes it after ${BACKUP_DAYS} days. You can delete it yourself once 0.8 works.`,
  ];
}

const isDirectory = (target: string) =>
  fs.stat(target).then(
    stats => stats.isDirectory(),
    () => false,
  );

/**
 * Runs `coagent8 data` with the arguments after the command name.
 * @param args - Arguments following `coagent8 data`.
 * @param out - Standard output stream.
 * @param err - Standard error stream.
 * @returns The process exit code: 0 for success and a preview that could go on, 1 for a refusal or failure, 2 for wrong
 * arguments, 130 when Ctrl+C cancelled it.
 */
export async function runDataCli(
  args: string[],
  out: Pick<NodeJS.WritableStream, 'write'> = process.stdout,
  err: Pick<NodeJS.WritableStream, 'write'> = process.stderr,
): Promise<number> {
  if (args.some(arg => arg === '--help' || arg === '-h')) {
    out.write(`${USAGE}\n`);
    return 0;
  }
  const command = parse(args);
  if (typeof command === 'string') {
    err.write(`${command} ${USAGE}\n`);
    return 2;
  }
  const print = (lines: string[]) => void out.write(`${stripTerminalSequences(redactHomePath(lines.join('\n')))}\n`);
  const fail = (error: unknown) => void err.write(`Error: ${redactDiagnostic(error)}\n`);

  const dataDir = path.resolve(command.dataDir ?? getDataDir());
  if (command.dataDir && !(await isDirectory(dataDir))) {
    fail(`There is no directory "${dataDir}". Nothing was created.`);
    return 1;
  }
  const sessionsDir = getSessionsDir(dataDir);
  const controller = new AbortController();
  const { signal } = controller;
  const onSigInt = () => controller.abort();
  process.once('SIGINT', onSigInt);
  try {
    if (command.isApplied) {
      print([`Moving the data in ${dataDir}. This can take a while; Ctrl+C cancels it.`]);
      print(await (command.name === 'migrate' ? migrate(dataDir, sessionsDir, signal) : exportBack(dataDir, sessionsDir, signal)));
      return 0;
    }
    const preview = await previewMigration(dataDir, sessionsDir, { abortSignal: signal });
    if (preview.next === 'refused') {
      fail(preview.error);
      return 1;
    }
    print(await previewLines(dataDir, preview));
    return 0;
  } catch (error) {
    fail(error);
    return (error as { code?: unknown }).code === 'ABORTED' ? 130 : 1;
  } finally {
    process.removeListener('SIGINT', onSigInt);
  }
}
