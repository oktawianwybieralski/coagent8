/**
 * `coagent8 top`: arguments, and which view of the live panel they ask for.
 *
 * @packageDocumentation
 */
import os from 'node:os';
import { redactDiagnostic } from '../security/redaction.js';
import { isRootHandle } from '../sessions/identity.js';
import { createPanelCancel } from './cancel.js';
import { panelDataDirs } from './data-dirs.js';
import { createPanelReader } from './reader.js';
import { streamSnapshots } from './stream.js';
import { runPanel, type PanelInput, type PanelOutput } from './terminal.js';
import { renderPlain } from './view.js';

const USAGE = `Usage: coagent8 top [--root <handle>] [--all] [--data-dir <dir>] [--json] [--once]
  Shows the agents that run and those that ended in the last 10 minutes, of the current workspace
  inside one and of all otherwise. It only reads, except that c on the screen cancels the selected task
  or root after a question; coagent8 session cancel does that without the screen.
  --root <handle>   the tasks of one root
  --all             also entries that ended earlier
  --data-dir <dir>  only this data directory; without it the one of coagent8_DIR, when that is set
  --json            one snapshot per line on a change and as a heartbeat, until the input closes
  --once            print the state once`;

/** Width of a printed list when the output has none. */
const PLAIN_COLUMNS = 160;

export interface TopStreams {
  stdin: PanelInput & { isTTY?: boolean };
  stdout: PanelOutput & NodeJS.WritableStream & { isTTY?: boolean };
  stderr: { write(text: string): unknown };
}

interface TopArguments {
  root?: string;
  dataDir?: string;
  all: boolean;
  json: boolean;
  once: boolean;
}

/** @returns The arguments, or what is wrong with them. */
function parseArguments(args: string[]): TopArguments | string {
  const parsed: TopArguments = { all: false, json: false, once: false };
  for (let i = 0; i < args.length; i++) {
    const [flag, inline] = args[i]!.split(/=(.*)/s, 2) as [string, string | undefined];
    if ((flag === '--all' || flag === '--json' || flag === '--once') && inline === undefined) {
      parsed[flag.slice(2) as 'all' | 'json' | 'once'] = true;
    } else if (flag === '--root' || flag === '--data-dir') {
      const value = inline ?? args[++i];
      if (!value || (inline === undefined && value.startsWith('--'))) return `Missing value for argument '${flag}'.`;
      if (flag === '--data-dir') parsed.dataDir = value.replace(/^~(?=$|[\\/])/, () => os.homedir());
      else if (isRootHandle(value)) parsed.root = value;
      else return `Invalid root handle '${redactDiagnostic(value, 64)}'.`;
    } else return `Unknown argument '${redactDiagnostic(args[i], 64)}'.`;
  }
  return parsed;
}

/**
 * @param args - What follows `coagent8 top`.
 * @returns The exit code: 2 for a usage error, also for a screen without a terminal.
 */
export async function runTopCli(args: string[], streams: TopStreams = process, env: NodeJS.ProcessEnv = process.env): Promise<number> {
  const { stdin, stdout, stderr } = streams;
  if (args.includes('--help') || args.includes('-h')) {
    stdout.write(`${USAGE}\n`);
    return 0;
  }
  const parsed = parseArguments(args);
  if (typeof parsed === 'string') {
    stderr.write(`${parsed}\n${USAGE}\n`);
    return 2;
  }
  const { root, all, dataDir, json, once } = parsed;
  if (!json && !once && (!stdin.isTTY || !stdout.isTTY || env.TERM === 'dumb')) {
    stderr.write(
      'coagent8 top needs an interactive terminal: input and output on it, and TERM other than dumb. Use --json for a stream of snapshots or --once for one.\n',
    );
    return 2;
  }
  const reader = createPanelReader({ dataDirs: () => panelDataDirs(dataDir, undefined, env), root, all, cwd: process.cwd() });
  if (once) {
    try {
      const snapshot = await reader.snapshot();
      stdout.write(json ? `${JSON.stringify(snapshot)}\n` : `${renderPlain(snapshot, stdout.columns || PLAIN_COLUMNS).join('\n')}\n`);
      return 0;
    } catch (err) {
      stderr.write(`coagent8 top: ${redactDiagnostic((err as Error).message)}\n`);
      return 1;
    } finally {
      reader.close();
    }
  }
  if (json) return streamSnapshots({ input: stdin, output: stdout, errors: stderr, reader });
  return runPanel({ input: stdin, output: stdout, errors: stderr, reader, cancel: createPanelCancel(reader) });
}
