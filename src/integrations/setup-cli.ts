import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setupClients, SETUP_CLIENTS, type SetupClient } from './setup.js';
import { cleanupClients } from './cleanup.js';
import {
  cleanupUnreferencedRuntimes,
  coagentRootForHome,
  readRuntimeStatus,
  rollbackOrPinRuntime,
  unpinRuntime,
} from './runtime-manager.js';
import { type RuntimeNamespace } from './runtime-version.js';
import { manageSkills, skillSelectionForAction } from './skill-management.js';
import { redactDiagnostic } from '../security/redaction.js';
import { runDataCli } from '../sessions/data-cli.js';
import { unsupportedNodeReason } from '../contracts/node-requirement.js';

function resolveSkillsDir(): string {
  const beside = path.resolve(__dirname, 'skills');
  if (fs.existsSync(beside)) return beside;
  return path.resolve(__dirname, '..', 'skills');
}

const CLIENTS = '[--clients=codex,claude,agy]';
const PREVIEW = 'Without --apply this is a preview; apply it with the same arguments and --apply=<preview token>';

const USAGE = {
  setup: `Usage: coagent8 setup ${CLIENTS}\nRegisters CoAgent8 with the native CLI hosts and reconciles the CoAgent8 skills.`,
  repair: `Usage: coagent8 repair ${CLIENTS}\nRestores missing or corrupted registrations and reconciles the CoAgent8 skills.`,
  status: `Usage: coagent8 status ${CLIENTS}\nChecks CLI readiness across the supported hosts.`,
  cleanup: `Usage: coagent8 cleanup ${CLIENTS} [--apply=<preview token>]\nRemoves owned registrations and skills. ${PREVIEW}.\nnpm uninstall runs no cleanup: run cleanup first.`,
  skills: `Usage: coagent8 skills status|install|uninstall|enable|disable ${CLIENTS} [--skills=coagent8-review,...] [--apply=<preview token>]\nManages the client skills; status takes only --clients. ${PREVIEW}, one client at a time.\nStart a new client chat to refresh skills.`,
  runtime: `Usage: coagent8 runtime status|unpin [--namespace=current|dev]\n       coagent8 runtime pin|rollback <sha256> [--version=<version>] [--reason=<text>] [--namespace=current|dev]\n       coagent8 runtime prune\nInspects, pins, rolls back or prunes the owned runtime copies.`,
};

/** What each action of `runtime` takes: the names of its `--name=value` flags and how many positional words. */
const RUNTIME_ACTIONS = {
  status: { flags: ['--namespace'], words: 0 },
  rollback: { flags: ['--namespace', '--version', '--reason'], words: 1 },
  pin: { flags: ['--namespace', '--version', '--reason'], words: 1 },
  unpin: { flags: ['--namespace'], words: 0 },
  prune: { flags: [], words: 0 },
};

/**
 * Reads the arguments of `runtime`. An argument that the action does not take is an error, because an action
 * that ran without it would change something the user did not ask for (#502).
 */
function parseRuntimeArguments([action, ...rest]: string[]) {
  if (!Object.hasOwn(RUNTIME_ACTIONS, action)) throw new Error(USAGE.runtime);
  const name = action as keyof typeof RUNTIME_ACTIONS;
  const taken: { flags: string[]; words: number } = RUNTIME_ACTIONS[name];
  const flags = new Map<string, string>();
  const words: string[] = [];
  for (const arg of rest) {
    if (!arg.startsWith('-')) {
      words.push(arg);
      continue;
    }
    const [, flag, value] = /^(--[a-z]+)=(.+)$/s.exec(arg) ?? [];
    if (!taken.flags.includes(flag) || flags.has(flag)) throw new Error(USAGE.runtime);
    flags.set(flag, value);
  }
  if (words.length !== taken.words || words.includes('')) throw new Error(USAGE.runtime);
  return { action: name, digest: words[0], flags };
}

async function runRuntimeCli(args: string[]): Promise<void> {
  const { action, digest, flags } = parseRuntimeArguments(args);
  const home = os.homedir();
  const namespace = (flags.get('--namespace') ?? 'current') as RuntimeNamespace;
  if (namespace !== 'current' && namespace !== 'dev') {
    throw new Error('Runtime namespace must be current or dev.');
  }
  if (action === 'status') {
    process.stdout.write(JSON.stringify(readRuntimeStatus(home, namespace), null, 2) + '\n');
    return;
  }
  if (action === 'pin' || action === 'rollback') {
    const version = flags.get('--version');
    const reason = flags.get('--reason') ?? action;
    const result = await rollbackOrPinRuntime({ home, namespace, digest, version, reason });
    process.stdout.write(JSON.stringify(result, null, 2) + '\n');
    return;
  }
  if (action === 'unpin') {
    const result = await unpinRuntime(home, namespace);
    process.stdout.write(JSON.stringify(result, null, 2) + '\n');
    return;
  }
  const result = await cleanupUnreferencedRuntimes(coagentRootForHome(home), home, process.env, { keepStableNamespaces: true });
  process.stdout.write(JSON.stringify(result, null, 2) + '\n');
  if (result.warnings?.length) {
    process.stderr.write(`Warning: ${redactDiagnostic(result.warnings.join('; '), 1024)}\n`);
  }
}

async function runSkillsCli(args: string[]): Promise<void> {
  const [action, ...flags] = args;
  if (!['status', 'install', 'uninstall', 'enable', 'disable'].includes(action)) throw new Error(USAGE.skills);
  const allowed = ['--clients=', '--skills=', '--apply='];
  if (
    flags.some(flag => !allowed.some(prefix => flag.startsWith(prefix))) ||
    allowed.some(prefix => flags.filter(flag => flag.startsWith(prefix)).length > 1)
  )
    throw new Error('Invalid skill arguments.');
  const clients = flags
    .find(flag => flag.startsWith('--clients='))
    ?.slice(10)
    .split(',') ?? [...SETUP_CLIENTS];
  const names = flags
    .find(flag => flag.startsWith('--skills='))
    ?.slice(9)
    .split(',');
  const apply = flags.find(flag => flag.startsWith('--apply='))?.slice(8);
  if (
    !clients.length ||
    !clients.every(client => SETUP_CLIENTS.includes(client as SetupClient)) ||
    new Set(clients).size !== clients.length ||
    (apply !== undefined && clients.length !== 1)
  )
    throw new Error('Choose known clients; apply one client preview at a time.');
  if (action === 'status' && (names || apply !== undefined)) throw new Error('Skill status takes only --clients.');
  const results = [];
  for (const client of clients as SetupClient[]) {
    const options = { client, skillsSource: resolveSkillsDir() };
    const current = await manageSkills(options);
    if (action === 'status') {
      results.push(current);
      continue;
    }
    const selected =
      names ?? (action === 'enable' || action === 'disable' ? current.selection.installed : current.skills.map(item => item.name));
    if (
      !selected.length ||
      new Set(selected).size !== selected.length ||
      selected.some(name => !current.skills.some(item => item.name === name))
    )
      throw new Error('Choose unique catalog skill names.');
    const selection = skillSelectionForAction(current.selection, selected, action as 'install' | 'uninstall' | 'enable' | 'disable');
    results.push(await manageSkills({ ...options, selection, apply }));
  }
  const publicResults = results.map(result => ({
    ...result,
    root: redactDiagnostic(result.root),
    disabledRoot: redactDiagnostic(result.disabledRoot),
    skills: result.skills.map(skill => ({ ...skill, message: redactDiagnostic(skill.message) })),
  }));
  process.stdout.write(JSON.stringify(publicResults, null, 2) + '\n');
  if (results.some(result => result.skills.some(skill => skill.state === 'conflict'))) process.exitCode = 1;
}

/** Handles explicit CLI setup commands; returns false for no arguments. */
export async function runSetupCli(args: string[]): Promise<boolean> {
  if (!args.length) return false;
  const [command, ...rest] = args;
  // Answered before any argument is read, so that asking for help never runs or changes anything.
  if (Object.hasOwn(USAGE, command) && rest.some(arg => arg === '--help' || arg === '-h')) {
    process.stdout.write(`${USAGE[command as keyof typeof USAGE]}\n`);
    return true;
  }
  if (command === 'skills') {
    await runSkillsCli(rest);
    return true;
  }
  if (command === 'data') {
    process.exitCode = await runDataCli(rest);
    return true;
  }
  if (command === 'runtime') {
    await runRuntimeCli(rest);
    return true;
  }
  if (!['setup', 'repair', 'status', 'cleanup'].includes(args[0])) throw new Error('Unknown setup command.');
  const selection = args.find(arg => arg.startsWith('--clients='));
  const apply = args.find(arg => arg.startsWith('--apply='));
  if (
    args.slice(1).some(arg => arg !== selection && (args[0] !== 'cleanup' || arg !== apply)) ||
    args.filter(arg => arg.startsWith('--clients=')).length > 1 ||
    args.filter(arg => arg.startsWith('--apply=')).length > 1
  )
    throw new Error('Invalid setup arguments.');
  const clients = selection?.slice('--clients='.length).split(',');
  if (clients && !clients.every(client => SETUP_CLIENTS.includes(client as SetupClient))) throw new Error('Unknown setup client.');
  // Refused before anything is written. The probe of the runtime checks the Node.js it is registered with.
  const refusal = args[0] === 'setup' || args[0] === 'repair' ? unsupportedNodeReason() : undefined;
  if (refusal) throw new Error(refusal);
  if (args[0] === 'cleanup') {
    const preview = await cleanupClients({ clients: clients as SetupClient[] | undefined, apply: apply?.slice('--apply='.length) });
    process.stdout.write(JSON.stringify(preview, null, 2) + '\n');
    if (preview.cleanupWarning) {
      process.stderr.write(`Warning: ${preview.cleanupWarning}\n`);
    }
    const kept = (action: string) => action === 'blocked' || action === 'preserved';
    if (preview.stateError || preview.results.some(result => kept(result.action) || result.skills?.some(skill => kept(skill.action))))
      process.exitCode = 1;
    return true;
  }
  // The bundle lives in the package's dist/; the skill catalog ships beside it.
  const results = await setupClients({
    clients: clients as SetupClient[] | undefined,
    statusOnly: args[0] === 'status',
    runtimeSource: path.resolve(__dirname, 'index.cjs'),
    skillsSource: resolveSkillsDir(),
  });
  process.stdout.write(JSON.stringify(results, null, 2) + '\n');
  const cleanupWarning = results.find(result => result.cleanupWarning)?.cleanupWarning;
  if (cleanupWarning) {
    process.stderr.write(`Warning: ${cleanupWarning}\n`);
  }
  const jobHelperWarning = results.find(result => result.jobHelperWarning)?.jobHelperWarning;
  if (jobHelperWarning) {
    process.stderr.write(`Warning: ${jobHelperWarning}\n`);
    // Repair promises a working installation; setup keeps what it registered.
    if (args[0] === 'repair') process.exitCode = 1;
  }
  if (
    args[0] === 'status'
      ? !results.some(result => result.ready)
      : results.some(
          result => result.action === 'blocked' || result.action === 'missing' || result.skills?.some(skill => skill.action === 'blocked'),
        )
  )
    process.exitCode = 1;
  return true;
}
