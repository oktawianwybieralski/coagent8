#!/usr/bin/env node

/**
 * CoAgent8 entry point: command dispatch and MCP stdio server launcher.
 *
 * Dispatches public CLI subcommands, handles root flags (--help, --version), and
 * provides Option D transport routing for bare and unrecognized invocations.
 *
 * @packageDocumentation
 */

import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { withFileLock } from './storage/lock.js';
import { redactDiagnostic } from './security/redaction.js';
import { BRAND } from './brand.js';
import { serveStdio } from './mcp/stdio-server.js';
import { runModelsCli } from './diagnostics/models-cli.js';
import { runDoctorCli } from './diagnostics/doctor-cli.js';
import { runSessionCli } from './sessions/session-cli.js';
import { dataSummary } from './sessions/migration/data-summary.js';
import { closeState, stopOpening } from './sessions/state.js';
import { runWaitCli } from './sessions/wait-cli.js';
import { runIssueCli } from './diagnostics/issue-cli.js';

/** Standard stream interfaces for CLI execution. */
export interface CliStreams {
  stdin: { isTTY?: boolean };
  stdout: { isTTY?: boolean; write(chunk: string): boolean | void };
  stderr: { write(chunk: string): boolean | void };
}

/** Dependencies that can be injected for hermetic testing. */
export interface CliDependencies {
  serveStdio?: () => Promise<void>;
  runModelsCli?: (args: string[], out?: NodeJS.WritableStream, err?: NodeJS.WritableStream, signal?: AbortSignal) => Promise<number>;
  runDoctorCli?: typeof runDoctorCli;
  runSessionCli?: (
    args: string[],
    out?: NodeJS.WritableStream,
    err?: NodeJS.WritableStream,
    signal?: AbortSignal,
    workspace?: string,
  ) => Promise<number>;
  runIssueCli?: (args: string[], out?: NodeJS.WritableStream, err?: NodeJS.WritableStream, signal?: AbortSignal) => Promise<number>;
  loadSetupCli?: () => Promise<{ runSetupCli(args: string[]): Promise<boolean> }>;
  runTopCli?: (args: string[]) => Promise<number>;
}

/** Matches flag names commonly used for passing credentials or sensitive values. */
const SENSITIVE_FLAG = /^--?(password|passwd|token|api[-_]?key|secret|auth|access[-_]?key)$/i;

/**
 * Redacts diagnostic tokens and sensitive flag/value pairs from CLI arguments.
 *
 * @param args - Raw CLI arguments.
 * @returns Array of sanitized strings.
 */
function redactCliArguments(args: string[]): string[] {
  const redacted: string[] = [];
  let expectSensitiveValue = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (expectSensitiveValue) {
      if (SENSITIVE_FLAG.test(arg)) {
        redacted.push(redactDiagnostic(arg));
        expectSensitiveValue = true;
      } else {
        redacted.push('***[REDACTED]***');
        expectSensitiveValue = false;
      }
    } else if (SENSITIVE_FLAG.test(arg)) {
      redacted.push(redactDiagnostic(arg));
      expectSensitiveValue = true;
    } else {
      redacted.push(redactDiagnostic(arg));
    }
  }
  return redacted;
}

/**
 * Formats the root CLI help text.
 * @returns Human-readable usage text.
 */
export function formatRootHelp(): string {
  return [
    'CoAgent8 - Cross-Agent CLI Bridge',
    '',
    'Usage:',
    '  coagent8 [command] [options]',
    '  coagent8 mcp                     Start the standard MCP stdio JSON-RPC server',
    '  coagent8                         Live panel of agents in a terminal, or legacy MCP over stdio pipe',
    '',
    'Commands:',
    '  mcp                              Start the standard MCP JSON-RPC server over stdio',
    '  models [--backend <name>] [--json]',
    '                                   List models, output prices and governance approvals',
    '  doctor [--scope models|health] [--backend <name>] [--json]',
    '                                   Run diagnostics (cached model view or full health checks)',
    '  session list [--json]            List active sessions in current workspace',
    '  session history <handle> [--cursor <cursor>] [--limit <limit>] [--json]',
    '                                   Inspect paginated session turn history',
    '  session cancel <task_handle|root_handle> [--data-dir <dir>] [--json]',
    '                                   Cancel a task or a root, also of another server process',
    '  wait <task_handle> [--data-dir <dir>] [--timeout-ms <ms>]  Wait for a task and print its result',
    '  top [--root <handle>] [--all] [--data-dir <dir>] [--json] [--once]',
    '                                   Show running and just finished agents live',
    '  issue [--title <t>] [text...]    Open the GitHub bug report form filled in with the text and environment',
    '  setup [--clients=...]            Register CoAgent8 with native CLI hosts',
    '  repair [--clients=...]           Restore missing or corrupted host registrations',
    '  status [--clients=...]           Check CLI readiness across supported hosts',
    '  cleanup [--clients=...] [--apply=<token>]',
    '                                   Preview or apply removal of owned registrations',
    '  skills <action> [...]            Manage client skills (status|install|uninstall|enable|disable)',
    '  runtime <status|rollback|pin|unpin|prune> [...]',
    '                                   Inspect, pin/rollback, or prune owned runtime copies',
    '  data migrate [--apply] [--data-dir=<path>]',
    '                                   Preview or apply moving the data of 0.8 into the database',
    '  data export --to-0.8 [--data-dir=<path>]',
    '                                   Write the data back to the files of 0.8',
    '',
    'Global Options:',
    '  --help, -h                       Show command usage',
    '  --version, -v                    Show version number',
    '  --json                           Output structured JSON where supported',
    '',
    'Notes:',
    '  setup, repair, runtime pin|rollback|unpin|prune and data export --to-0.8 write at once.',
    '  cleanup, skills install|uninstall|enable|disable and data migrate show a preview first:',
    '  apply cleanup and skills with --apply=<preview token>, data migrate with --apply.',
    '  npm uninstall runs no cleanup: run cleanup first.',
    '',
  ].join('\n');
}

/**
 * Formats the help text for `coagent8 mcp`.
 * @returns Human-readable usage text for the mcp subcommand.
 */
export function formatMcpHelp(): string {
  return [
    'Usage: coagent8 mcp',
    '',
    'Starts the standard MCP JSON-RPC server over stdio. Protocol traffic uses stdout;',
    'diagnostics and operational logging use stderr.',
    '',
  ].join('\n');
}

/**
 * Runs the live panel. Its modules are part of the bundle and are evaluated at this call only; the
 * specifier is a literal so that static analysis can tell what is loaded.
 */
async function runTop(args: string[]): Promise<number> {
  const panel: typeof import('./panel/top-cli.js') = require('./panel/top-cli.js');
  return await panel.runTopCli(args);
}

const RUNTIME_LEASE_SYMBOL = Symbol.for('coagent8.runtimeLease');
const DIRECT_SHA256_RE = /^[a-f0-9]{64}$/;

function readSelfLinuxStartTime(): string | undefined {
  if (process.platform !== 'linux') return undefined;
  try {
    const raw = fs.readFileSync('/proc/self/stat', 'utf8');
    const idx = raw.lastIndexOf(')');
    if (idx < 0) return undefined;
    return raw.slice(idx + 2).split(' ')[19] || undefined;
  } catch {
    return undefined;
  }
}

/**
 * Registers a per-process runtime lease when running directly from an immutable `<sha256>/index.cjs`
 * (for example `wait` child commands or unmigrated legacy registrations) without the stable launcher.
 * Acquires the shared runtime lock and publishes the lease before starting; fails safely if impossible.
 */
async function ensureDirectRuntimeLease(): Promise<void> {
  const globals = globalThis as Record<symbol, unknown>;
  if (globals[RUNTIME_LEASE_SYMBOL]) return;
  const candidate = path.resolve(__filename);
  if (path.basename(candidate) !== 'index.cjs') return;
  const shaDir = path.dirname(candidate);
  const digest = path.basename(shaDir);
  const runtimeRoot = path.dirname(shaDir);
  if (!DIRECT_SHA256_RE.test(digest) || path.basename(runtimeRoot) !== 'runtime') return;

  const coagentRoot = path.dirname(runtimeRoot);
  const lockResource = path.join(coagentRoot, 'runtime-lock');
  const leasesDir = path.join(runtimeRoot, 'leases');
  try {
    await withFileLock(
      lockResource,
      async () => {
        const stat = fs.statSync(candidate, { throwIfNoEntry: false });
        if (!stat || !stat.isFile()) {
          throw new Error(`Direct runtime copy missing: ${digest}`);
        }
        fs.mkdirSync(leasesDir, { recursive: true, mode: 0o700 });
        const leaseToken = randomUUID();
        const leaseFile = path.join(leasesDir, `${process.pid}-${leaseToken}.json`);
        const linuxStartTime = readSelfLinuxStartTime();
        const lease = {
          schemaVersion: 1,
          pid: process.pid,
          token: leaseToken,
          digest,
          execPath: process.execPath,
          createdAt: Date.now(),
          ...(linuxStartTime ? { linuxStartTime } : {}),
        };
        fs.writeFileSync(leaseFile, JSON.stringify(lease) + '\n', { flag: 'wx', mode: 0o600 });
        const release = () => {
          try {
            fs.rmSync(leaseFile, { force: true });
          } catch {
            // Best-effort cleanup on exit.
          }
        };
        process.once('exit', release);
        const timer = setInterval(() => {
          try {
            const now = new Date();
            fs.utimesSync(leaseFile, now, now);
          } catch {
            // Ignore if lease was removed during shutdown.
          }
        }, 15_000);
        timer.unref();
        globals[RUNTIME_LEASE_SYMBOL] = { leaseFile, digest, release };
      },
      5_000,
    );
  } catch (error) {
    throw new Error(
      `Failed to acquire runtime lease for ${digest.slice(0, 12)}: ${redactDiagnostic(error instanceof Error ? error.message : String(error))}`,
    );
  }
}

/**
 * Executes CLI command dispatch per Option D specification.
 *
 * @param args - CLI arguments after node/binary.
 * @param streams - Standard I/O streams.
 * @param deps - Injected execution dependencies.
 * @returns Process exit code: 0 for success, 2 for a syntax or usage error, another one for a failure or an interruption.
 * A wrong argument of `setup`, `repair`, `status`, `cleanup`, `skills` or `runtime` ends with 1 instead, since
 * scripts may read the code (#510).
 */
export async function runCli(
  args: string[] = process.argv.slice(2),
  streams: CliStreams = { stdin: process.stdin, stdout: process.stdout, stderr: process.stderr },
  deps: CliDependencies = {},
): Promise<number> {
  const isTty = Boolean(streams.stdin.isTTY && streams.stdout.isTTY);

  // 1. Root --help / -h
  if (args.length >= 1 && (args[0] === '--help' || args[0] === '-h')) {
    streams.stdout.write(formatRootHelp());
    return 0;
  }

  // 2. Root --version / -v
  if (args.length >= 1 && (args[0] === '--version' || args[0] === '-v')) {
    streams.stdout.write(`${BRAND.SERVER_VERSION}\n`);
    return 0;
  }

  // 3. Bare invocation (Option D)
  if (args.length === 0) {
    if (isTty) {
      // A dumb terminal cannot draw the panel (owner note 2026-11-27, #243).
      if (process.env.TERM !== 'dumb') return await (deps.runTopCli ?? runTop)([]);
      streams.stdout.write(formatRootHelp());
      return 0;
    }
    if (!deps.serveStdio) await ensureDirectRuntimeLease();
    const serve = deps.serveStdio ?? serveStdio;
    await serve();
    return 0;
  }

  const [cmd, ...rest] = args;

  // 4. Explicit mcp
  if (cmd === 'mcp') {
    if (rest.length === 0) {
      if (!deps.serveStdio) await ensureDirectRuntimeLease();
      const serve = deps.serveStdio ?? serveStdio;
      await serve();
      return 0;
    }
    if (rest[0] === '--help' || rest[0] === '-h') {
      streams.stdout.write(formatMcpHelp());
      return 0;
    }
    streams.stderr.write(`Unknown argument '${redactDiagnostic(rest[0])}'. Usage: coagent8 mcp\n`);
    return 2;
  }

  // 5. Models command
  if (cmd === 'models') {
    const runModels = deps.runModelsCli ?? runModelsCli;
    return await runModels(rest, streams.stdout as unknown as NodeJS.WritableStream, streams.stderr as unknown as NodeJS.WritableStream);
  }

  // 6. Doctor command
  if (cmd === 'doctor') {
    const runDoctor = deps.runDoctorCli ?? runDoctorCli;
    return await runDoctor(
      rest,
      streams.stdout as unknown as NodeJS.WritableStream,
      streams.stderr as unknown as NodeJS.WritableStream,
      undefined,
      () => dataSummary(),
    );
  }

  // 7. Session command
  if (cmd === 'session') {
    const runSession = deps.runSessionCli ?? runSessionCli;
    return await runSession(
      rest,
      streams.stdout as unknown as NodeJS.WritableStream,
      streams.stderr as unknown as NodeJS.WritableStream,
    ).finally(async () => {
      await stopOpening();
      closeState();
    });
  }

  if (cmd === 'top') return await (deps.runTopCli ?? runTop)(rest);

  // Blocks until a delegation finishes; a client runs it as a background command.
  if (cmd === 'wait') {
    // A call for the usage writes nothing, so it takes no lease.
    if (!rest.some(arg => arg === '--help' || arg === '-h')) await ensureDirectRuntimeLease();
    return await runWaitCli(
      rest,
      streams.stdout as unknown as NodeJS.WritableStream,
      streams.stderr as unknown as NodeJS.WritableStream,
    ).finally(closeState);
  }

  // 8. Issue command
  if (cmd === 'issue') {
    const runIssue = deps.runIssueCli ?? runIssueCli;
    return await runIssue(rest, streams.stdout as unknown as NodeJS.WritableStream, streams.stderr as unknown as NodeJS.WritableStream);
  }

  // 9. Management commands (lazily loaded setup bundle)
  if (['setup', 'repair', 'status', 'cleanup', 'skills', 'runtime', 'data'].includes(cmd)) {
    const loadSetup =
      deps.loadSetupCli ??
      (async () => {
        // Optional installation code is a bundle of its own, loaded at this call. The specifier is a
        // literal so that static analysis can tell what is loaded.
        const setup: typeof import('./integrations/setup-cli.js') = require('./setup.cjs');
        return setup;
      });
    const setup = await loadSetup();
    await setup.runSetupCli(args);
    return typeof process.exitCode === 'number' ? process.exitCode : 0;
  }

  // 7. Unrecognized command / arguments (Option D)
  if (isTty) {
    streams.stderr.write(`Unknown command or option '${redactDiagnostic(cmd)}'. Run 'coagent8 --help' for usage.\n`);
    return 2;
  }

  // Non-TTY fallback: warn to stderr and start legacy MCP stdio server
  streams.stderr.write(
    `Warning: unrecognized arguments [${redactCliArguments(args).join(', ')}] ignored; starting legacy MCP stdio server.\n`,
  );
  if (!deps.serveStdio) await ensureDirectRuntimeLease();
  const serve = deps.serveStdio ?? serveStdio;
  await serve();
  return 0;
}

function isDirectExecution(): boolean {
  if (!require.main) return false;
  if (require.main === module) return true;
  const mainFile = require.main.filename ?? '';
  if (path.basename(mainFile) === 'index.js' || path.basename(mainFile) === 'index.cjs') {
    return true;
  }
  const argv1 = process.argv[1] ?? '';
  if (/([\\/]index\.[ct]js|[\\/]coagent8(\.cmd)?)$/.test(argv1)) {
    return true;
  }
  return false;
}

async function run(): Promise<void> {
  const exitCode = await runCli(process.argv.slice(2));
  if (exitCode !== 0) {
    process.exitCode = exitCode;
  }
}

if (isDirectExecution() && process.env.COAGENT8_DISABLE_AUTORUN !== '1') {
  run().catch(error => {
    process.stderr.write(`Fatal error in main(): ${redactDiagnostic(error?.message)}\n`);
    process.exit(1);
  });
}
