/**
 * Shared local-default-profile setup used by the CLI and VS Code onboarding.
 * @remarks
 * Existing manual entries are preserved. For a client whose host setup can call, a
 * managed update also needs a successful native-host check after replacement and,
 * unless the entry was broken, before it. No backend download, login, or background
 * synchronization occurs.
 * @packageDocumentation
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { modify, applyEdits } from 'jsonc-parser';
import { readBoundedFileSync } from '../storage/read.js';
import { runCommand } from '../execution/process.js';
import {
  CliResolutionError,
  resolveBundledClaude,
  resolveBundledCodex,
  resolveCliCommand,
  resolveManagedAgy,
  type CliCommand,
} from '../execution/cli-resolver.js';
import { backendCommand, environmentOverride, VSCODE_EXTENSION_EXECUTABLE } from '../backends/executable.js';
import { readBackendExecutable, recordBackendExecutable, readBackendSkills } from '../config.js';
import type { ProviderId } from '../contracts/index.js';
import { redactDiagnostic } from '../security/redaction.js';
import { withFileLock } from '../storage/lock.js';
import { object, withStdioRpc } from './rpc.js';
import { errorCodeOf } from '../contracts/index.js';
import { hasUsableJobHelper, jobHelperProblem } from '../execution/job-helper.js';

import { BRAND } from '../brand.js';
import {
  cleanupUnreferencedRuntimes,
  installAndSelectVerifiedRuntime,
  probeRuntime,
  readRuntimePointer,
  resolveRuntimeNamespace,
  resolveStableTarget,
  stableLauncherPath,
} from './runtime-manager.js';
import { compareSemver, type RuntimeNamespace } from './runtime-version.js';
import { SETUP_CLIENTS, type SetupClient } from './setup-clients.js';
export { SETUP_CLIENTS, type SetupClient } from './setup-clients.js';
import {
  read,
  hash,
  document,
  servers,
  registration,
  configPath,
  writeChecked,
  readSelection,
  serializeSelection,
  backupDirectory,
  entryOwnership,
  extractRuntimePath,
  extractRuntimeVersion,
  classifyRuntimePath,
  newerVersion,
  CODEX_TOOL_TIMEOUT_SEC,
  setupConfigFile,
  type Registration,
  type RegistrationOrigin,
} from './setup-storage.js';
import { findNodeRefusal } from '../contracts/node-requirement.js';
export { extractRuntimePath } from './setup-storage.js';
import { inspectCli, type CliReadiness } from './cli-readiness.js';
import { assertSkillRoot, describeSkills, readSkillCatalog, type SkillPackage, type SkillStatus } from './skills.js';
import { reconcileSkills, selectedSkills } from './skill-management.js';
import { recoverSkillTransaction } from './skill-transaction.js';
/** Separates registry, direct-runtime, and native-host evidence. No credentials are returned. */
export interface SetupStatus extends CliReadiness {
  client: SetupClient;
  installed: boolean;
  registered: boolean;
  runtimeCallable: boolean;
  hostCallable: boolean;
  tools: string[];
  /** Native-host registration outcome; `missing` means the CLI itself is absent. */
  action: 'preserved' | 'installed' | 'updated' | 'blocked' | 'missing' | 'not-registered';
  message: string;
  /** Skill packages synchronized after a working registration; absent without a catalog or registration. */
  skills?: SkillStatus[];
  /** Non-fatal cleanup diagnostic when post-selection or post-setup runtime cleanup reported warnings. */
  cleanupWarning?: string;
  /**
   * Windows: why the selected runtime refuses every turn and how to get its job helper back; absent
   * with a usable helper and after a status check.
   */
  jobHelperWarning?: string;
}
export interface SetupOptions {
  /** Explicit selections authorize setup; omitted selections reuse the saved list. */
  clients?: SetupClient[];
  /** Read-only status does not publish runtime, backups, or selections. */
  statusOnly?: boolean;
  /** Standalone built bundle, outside a versioned extension directory. */
  runtimeSource: string;
  /** Node executable supplied by VS Code; its extension host executable is not Node. */
  nodePath?: string;
  /** Local profile boundary. Used for isolated acceptance profiles. */
  home?: string;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  /** Records registrations as the VS Code extension's, which its uninstall hook removes. */
  origin?: RegistrationOrigin;
  /**
   * Data directory (`coagent8_DIR`) recorded in new registrations. Omitted, the runtime
   * uses `~/.coagent8`. External CLI registrations omit it to share user storage.
   */
  dataDirectory?: string;
  /**
   * Packaged skill catalog (`skills/` of the npm package or the VSIX). A client whose
   * registration works gets its packages; omitted, setup leaves skills unchanged.
   */
  skillsSource?: string;
  /**
   * Version of the running or candidate CoAgent8 installation.
   * Used for downgrade prevention; omitted, extracted from runtime or defaults to BRAND.SERVER_VERSION.
   */
  version?: string;
  /** Target runtime pointer namespace (`current` or `dev`). */
  namespace?: RuntimeNamespace;
  /** Explicitly permit a `-dev` version to update the `current` namespace. */
  allowDevInCurrent?: boolean;
  /** Explicitly pin the candidate as an intentional downgrade or rollback. */
  pin?: boolean;
  /** Clear an existing runtime pin before evaluating precedence. */
  unpin?: boolean;
  /**
   * A run the user did not ask for. It never rewrites a registration because of its Node.js;
   * the runtime pointer stays while the current runtime still starts that registration.
   */
  unattended?: boolean;
}
/** The runtime backend each setup client runs as. */
export const SETUP_PROVIDERS: Record<SetupClient, ProviderId> = { codex: 'codex', claude: 'claude', agy: 'agy' };
/** The configuration file a runtime started with this environment reads. */
export { setupConfigFile } from './setup-storage.js';
/**
 * Resolves an installed client the way the runtime does: environment override, then
 * `backends.<id>.executable`, then PATH and the vendor extensions' copies.
 * @param client - A supported standalone client, separate from backend readiness.
 * @param home - Local user's home/profile boundary.
 * @param env - PATH, explicit CLI overrides and the configuration file; explicit choices fail closed.
 * @param nodePath - Node executable for JavaScript launchers, supplied by the VSIX.
 * @returns A shell-free command, or null when no supported executable is installed,
 * including a missing copy selected with `vscode-extension`. Other explicit choices fail closed.
 */
export function resolveSetupClient(
  client: SetupClient,
  home = os.homedir(),
  env = process.env,
  nodePath = process.execPath,
): CliCommand | null {
  const id = SETUP_PROVIDERS[client];
  const override = environmentOverride(id, env);
  const configured = override ? undefined : readBackendExecutable(id, setupConfigFile(home, env));
  try {
    return resolveCliCommand(backendCommand(id, configured, env, home), { env: { ...env, HOME: home, USERPROFILE: home }, nodePath });
  } catch (error) {
    if (override) throw new Error('Configured client executable cannot be resolved.');
    if (configured === VSCODE_EXTENSION_EXECUTABLE && errorCodeOf(error) === 'CLI_NOT_FOUND') return null;
    if (configured)
      throw new Error(
        `backends.${id}.executable (${configured === VSCODE_EXTENSION_EXECUTABLE ? configured : 'configured path'}) cannot be resolved; change or remove it in config.json.`,
      );
    if (errorCodeOf(error) !== 'CLI_NOT_FOUND') throw new Error('Configured client executable cannot be resolved.');
  }
  return null;
}
/** Where a resolved client comes from, and the `backends.<id>.executable` value that keeps it. */
export interface ClientSource {
  kind: 'vscode-extension' | 'standalone' | 'npm';
  /** `vscode-extension` survives the versioned folders of extension updates; other sources keep their path. */
  executable: string;
}
/** One installation of a client on this machine. */
export interface ClientInstallation extends ClientSource {
  /** The file that runs: the vendor extension's current copy for `vscode-extension`, else the executable. */
  file: string;
}
/** The copy the vendor's VS Code extension provides; for agy, the binary in `~/.gemini/bin`. */
function extensionCopy(client: SetupClient, home: string, env: NodeJS.ProcessEnv): CliCommand | null {
  return client === 'codex'
    ? resolveBundledCodex(home, env)
    : client === 'claude'
      ? resolveBundledClaude(home, env)
      : resolveManagedAgy(home, env);
}
/**
 * Identifies a file for comparison: a link, such as the agy installer's junction to
 * `~/.gemini/bin`, is its target, and a path that cannot be resolved, such as a missing
 * file, compares as written.
 */
function fileIdentity(file: string): string {
  let real: string;
  try {
    real = fs.realpathSync.native(file);
  } catch {
    real = path.resolve(file);
  }
  return process.platform === 'win32' ? real.toLowerCase() : real;
}
/** Classifies a client that {@link resolveSetupClient} resolved. */
export function clientSource(client: SetupClient, cli: CliCommand, home = os.homedir(), env = process.env): ClientSource {
  const bundled = extensionCopy(client, home, env);
  if (bundled && fileIdentity(bundled.command) === fileIdentity(cli.command))
    return { kind: 'vscode-extension', executable: VSCODE_EXTENSION_EXECUTABLE };
  return cli.source === 'native'
    ? { kind: 'standalone', executable: path.resolve(cli.command) }
    : { kind: 'npm', executable: path.resolve(cli.argsPrefix[0] ?? cli.command) };
}
/**
 * Folders that official installers and package managers use and that may be missing from
 * the PATH of the process that asks, such as a window started before an installation.
 */
function installerFolders(home: string, env: NodeJS.ProcessEnv): string[] {
  if (process.platform === 'win32') {
    return [
      path.join(env.APPDATA || path.join(home, 'AppData', 'Roaming'), 'npm'),
      path.join(home, '.local', 'bin'),
      path.join(home, '.codex', 'bin'),
      path.join(env.LOCALAPPDATA || path.join(home, 'AppData', 'Local'), 'agy', 'bin'),
      path.join(env.SCOOP || path.join(home, 'scoop'), 'shims'),
    ];
  }
  return [path.join(home, '.local', 'bin'), path.join(home, '.codex', 'bin'), path.join(home, '.npm-global', 'bin')];
}
/**
 * Lists every installation of a client without starting any: the vendor extension's copy,
 * each PATH folder, the installer folders and a path set in `backends.<id>.executable`.
 * @returns One entry per distinct file, the extension's copy first.
 * @remarks A folder whose launcher cannot be resolved, such as an unsupported shim, holds no
 * usable installation and is left out; other failures propagate.
 */
export function listInstallations(
  client: SetupClient,
  home = os.homedir(),
  env = process.env,
  nodePath = process.execPath,
): ClientInstallation[] {
  const lookup = { env: { ...env, HOME: home, USERPROFILE: home }, nodePath };
  const found: ClientInstallation[] = [];
  const seen = new Set<string>();
  const add = (cli: CliCommand) => {
    const source = clientSource(client, cli, home, env);
    const file = source.kind === 'vscode-extension' ? cli.command : source.executable;
    const key = source.kind === 'vscode-extension' ? VSCODE_EXTENSION_EXECUTABLE : fileIdentity(file);
    if (seen.has(key)) return;
    seen.add(key);
    found.push({ ...source, file });
  };
  const bundled = extensionCopy(client, home, env);
  if (bundled) add(bundled);
  const searchPath = Object.entries(env).find(([key]) => key.toLowerCase() === 'path')?.[1] ?? '';
  const configured = configuredExecutable(client, home, env, nodePath);
  const candidates = [
    ...[...searchPath.split(path.delimiter), ...installerFolders(home, env)]
      .filter(Boolean)
      .map(folder => path.join(folder.replace(/^"|"$/g, ''), client)),
    ...(configured?.found && configured.value !== VSCODE_EXTENSION_EXECUTABLE
      ? [backendCommand(SETUP_PROVIDERS[client], configured.value, env, home)]
      : []),
  ];
  for (const candidate of candidates) {
    let cli: CliCommand;
    try {
      cli = resolveCliCommand(candidate, lookup);
    } catch (error) {
      if (error instanceof CliResolutionError) continue;
      throw error;
    }
    add(cli);
  }
  return found;
}
/**
 * The executable set in `backends.<id>.executable`, and whether it can be started.
 * @returns Undefined when none is set or an environment override replaces it.
 */
export function configuredExecutable(
  client: SetupClient,
  home = os.homedir(),
  env = process.env,
  nodePath = process.execPath,
): { value: string; found: boolean } | undefined {
  const id = SETUP_PROVIDERS[client];
  if (environmentOverride(id, env)) return undefined;
  const value = readBackendExecutable(id, setupConfigFile(home, env));
  if (value === undefined) return undefined;
  try {
    resolveCliCommand(backendCommand(id, value, env, home), { env: { ...env, HOME: home, USERPROFILE: home }, nodePath });
  } catch (error) {
    if (error instanceof CliResolutionError) return { value, found: false };
    throw error;
  }
  return { value, found: true };
}
/**
 * Checks a file the user chose as a client's executable, as setup checks the CLI it finds.
 * Starts the file for its version, help and sign-in metadata only.
 * @returns The `backends.<id>.executable` value that selects the file, and the CLI evidence.
 * @throws When the file cannot be started or is not a compatible CLI of this client.
 */
export async function checkExecutable(
  client: SetupClient,
  file: string,
  home = os.homedir(),
  env = process.env,
  nodePath = process.execPath,
  cwd = home,
): Promise<{ source: ClientSource; readiness: CliReadiness }> {
  let cli: CliCommand;
  try {
    cli = resolveCliCommand(path.resolve(file), { env: { ...env, HOME: home, USERPROFILE: home }, nodePath });
  } catch (error) {
    if (error instanceof CliResolutionError) throw new Error(`${path.basename(file)} cannot be started: ${error.message}`);
    throw error;
  }
  const readiness = await inspectCli(client, cli, env, cwd);
  if (readiness.compatibility !== 'supported')
    throw new Error(`${path.basename(file)} is not a compatible ${client} CLI: ${readiness.diagnostic}`);
  return { source: clientSource(client, cli, home, env), readiness };
}

function checkScopes(client: SetupClient, config: Record<string, unknown>, cwd: string, globalFile: string, home: string): void {
  const entries = servers(client, config);
  for (const [name, value] of Object.entries(entries)) {
    if (name === 'coagent8') continue;
    if (/coagent8/i.test(name) || /coagent8/i.test(JSON.stringify(value)))
      throw new Error('Possible duplicate CoAgent8 definition; resolve it in the host before setup.');
  }
  if (
    config.plugins &&
    Object.entries(object(config.plugins)).some(([name, value]) => /coagent8/i.test(name) && object(value).enabled !== false)
  ) {
    throw new Error('CoAgent8 plugin is configured; preserve native plugin ownership and verify it in the host.');
  }
  if (client === 'claude' && config.projects) {
    const local = object(config.projects)[cwd];
    if (local && object(local).mcpServers && Object.hasOwn(object(object(local).mcpServers), 'coagent8')) {
      throw new Error('Workspace-local Claude registration shadows user scope.');
    }
  }
  for (let dir = cwd; ; dir = path.dirname(dir)) {
    const file =
      client === 'codex'
        ? path.join(dir, '.codex', 'config.toml')
        : client === 'claude'
          ? path.join(dir, '.mcp.json')
          : path.join(dir, '.agents', 'mcp_config.json');
    const content = file === globalFile ? null : read(file);
    if (
      content &&
      Object.entries(servers(client, document(client, content))).some(
        ([name, value]) => /coagent8/i.test(name) || /coagent8/i.test(JSON.stringify(value)),
      )
    ) {
      throw new Error('Workspace/profile CoAgent8 registration conflicts with local default scope.');
    }
    if (dir === home || fs.existsSync(path.join(dir, '.git')) || path.dirname(dir) === dir) break;
  }
}

/** Verifies that Codex itself starts the registered server and discovers its tools, without a model turn. */
async function probeCodex(cli: CliCommand, env: NodeJS.ProcessEnv, cwd: string): Promise<boolean> {
  return withStdioRpc(
    cli.command,
    [...cli.argsPrefix, 'app-server'],
    async rpc => {
      await rpc.request('initialize', { clientInfo: { name: 'coagent8_setup', version: '1' }, capabilities: { experimentalApi: true } });
      rpc.notify('initialized');
      const started = object(await rpc.request('thread/start', { cwd, sandbox: 'read-only', approvalPolicy: 'never', ephemeral: true }));
      const threadId = object(started.thread).id;
      if (typeof threadId !== 'string') throw new Error('Codex omitted the probe thread.');
      const status = object(await rpc.request('mcpServerStatus/list', { threadId, serverName: 'coagent8' }));
      if (!Array.isArray(status.data)) throw new Error('Codex MCP discovery is unavailable.');
      const server = status.data.map(object).find(item => item.name === 'coagent8');
      if (!server || !object(server.tools).doctor) throw new Error('Codex did not discover CoAgent8 doctor.');
      return true;
    },
    { env, cwd },
  );
}
/**
 * Clients whose host can call CoAgent8 under setup's control; only their failed check is
 * evidence against a registration. Claude and agy offer no such call (owner decision
 * 2026-10-09: their owned entries update on the runtime check, as a first registration does).
 */
const HOST_CHECKED_CLIENTS: readonly SetupClient[] = ['codex'];
async function hostCallable(client: SetupClient, cli: CliCommand, env: NodeJS.ProcessEnv, cwd: string): Promise<boolean> {
  if (!HOST_CHECKED_CLIENTS.includes(client)) return false;
  try {
    return await probeCodex(cli, env, cwd);
  } catch {
    return false;
  } // Host versions without the direct-call API remain explicitly unverified.
}
export { CODEX_TOOL_TIMEOUT_SEC } from './setup-storage.js';

/**
 * Adds `tool_timeout_sec` to the CoAgent8 table that `codex mcp add` wrote, which has no option for it.
 * @remarks The line goes right after the table header, keeping the user's formatting and comments;
 * the parsed result must differ from the input by that key alone.
 */
export function withCodexToolTimeout(config: string): string {
  const written = servers('codex', document('codex', config)).coagent8;
  const header = /^\[mcp_servers\.coagent8\][^\S\r\n]*(?=\r?\n|$)/m.exec(config);
  if (written === undefined || !header) throw new Error('Native Codex registration wrote no [mcp_servers.coagent8] table.');
  const entry = object(written);
  if (entry.tool_timeout_sec !== undefined) return config;
  const eol = config.includes('\r\n') ? '\r\n' : '\n';
  const at = header.index + header[0].length;
  const edited = `${config.slice(0, at)}${eol}tool_timeout_sec = ${CODEX_TOOL_TIMEOUT_SEC}${config.slice(at)}`;
  const parsed = document('codex', edited);
  const added = object(servers('codex', parsed).coagent8);
  const { tool_timeout_sec: timeout, ...rest } = added;
  // Spread both sides: TOML tables have no prototype, the destructured rest has one.
  if (
    timeout !== CODEX_TOOL_TIMEOUT_SEC ||
    !isDeepStrictEqual(rest, { ...entry }) ||
    !isDeepStrictEqual({ ...parsed, mcp_servers: undefined }, { ...document('codex', config), mcp_servers: undefined })
  ) {
    throw new Error('Adding the Codex tool timeout changed other settings.');
  }
  return edited;
}

async function nativeCodexEdit(
  before: string | null,
  target: Registration | null,
  cli: CliCommand,
  backup: string,
  env: NodeJS.ProcessEnv,
  cwd: string,
): Promise<string> {
  const staging = path.join(backup, 'codex-staging-' + randomUUID());
  fs.mkdirSync(staging, { mode: 0o700 });
  let edited: Awaited<ReturnType<typeof runCommand>>, written: string | null;
  // The staging copy is temporary; only the backup beside it is kept.
  try {
    if (before !== null) fs.writeFileSync(path.join(staging, 'config.toml'), before, { mode: 0o600 });
    const envArgs = Object.entries(target?.env ?? {}).flatMap(([key, value]) => ['--env', `${key}=${value}`]);
    const args = target ? ['mcp', 'add', 'coagent8', ...envArgs, '--', target.command, ...target.args] : ['mcp', 'remove', 'coagent8'];
    edited = await runCommand(cli.command, [...cli.argsPrefix, ...args], { cwd, env: { ...env, CODEX_HOME: staging }, timeoutMs: 15_000 });
    written = read(path.join(staging, 'config.toml'));
  } finally {
    try {
      fs.rmSync(staging, { recursive: true, force: true });
    } catch {}
  }
  if (edited.status !== 'completed' || written === null) throw new Error('Native Codex registration failed.');
  const after = target ? withCodexToolTimeout(written) : written;
  const oldDoc = before === null ? {} : document('codex', before);
  const newDoc = document('codex', after);
  const strip = (data: Record<string, unknown>) => Object.fromEntries(Object.entries(data).filter(([key]) => key !== 'coagent8'));
  if (
    !isDeepStrictEqual(strip(servers('codex', oldDoc)), strip(servers('codex', newDoc))) ||
    !isDeepStrictEqual({ ...oldDoc, mcp_servers: undefined }, { ...newDoc, mcp_servers: undefined })
  ) {
    throw new Error('Native registration changed unrelated settings.');
  }
  return after;
}
async function restoreOwnedEntry(
  client: SetupClient,
  file: string,
  before: string | null,
  installed: unknown,
  cli: CliCommand,
  backup: string,
  env: NodeJS.ProcessEnv,
  cwd: string,
): Promise<void> {
  const current = read(file);
  if (current === null) throw new Error('Configuration was removed concurrently; backup retained.');
  const currentEntry = servers(client, document(client, current)).coagent8;
  if (!isDeepStrictEqual(currentEntry, installed))
    throw new Error('CoAgent8 entry changed independently; rollback preserves it and retains the private backup.');
  const original = before === null ? undefined : servers(client, document(client, before)).coagent8;
  const updated =
    client === 'codex'
      ? await nativeCodexEdit(current, original === undefined ? null : registration(original), cli, backup, env, cwd)
      : applyEdits(
          current,
          modify(current, ['mcpServers', 'coagent8'], original, { formattingOptions: { insertSpaces: true, tabSize: 2 } }),
        );
  if (!isDeepStrictEqual(servers(client, document(client, updated)).coagent8, original))
    throw new Error('Native rollback could not preserve original entry options; private backup retained.');
  writeChecked(file, current, updated);
}

/** Resolves the local default profile; custom client roots are refused before any read or write. */
function localProfile(options: Pick<SetupOptions, 'home' | 'cwd' | 'env'>) {
  const home = path.resolve(options.home || os.homedir());
  const cwd = path.resolve(options.cwd || process.cwd());
  const env = options.env || process.env;
  if (
    env.CODEX_CONFIG_PATH ||
    env.CLAUDE_CONFIG_DIR ||
    env.GEMINI_CLI_HOME ||
    (env.CODEX_HOME && path.resolve(env.CODEX_HOME) !== path.join(home, '.codex'))
  ) {
    throw new Error('Custom client/profile roots are unsupported; run setup in the local default profile.');
  }
  const root = path.join(home, '.coagent8');
  assertSkillRoot(root, home);
  return { home, cwd, env, root, stateFile: path.join(root, 'setup.json') };
}
/** The entry setup writes for the stable runtime launcher, Node executable, configuration file and data directory. */
function candidateRegistration(
  root: string,
  namespace: RuntimeNamespace,
  options: Pick<SetupOptions, 'nodePath' | 'dataDirectory'>,
  env: NodeJS.ProcessEnv,
  cwd: string,
): Registration {
  const runtime = stableLauncherPath(root, namespace);
  const node = resolveCliCommand(options.nodePath || process.execPath, { env, cwd });
  const variables = {
    ...(env.coagent8_CONFIG ? { coagent8_CONFIG: env.coagent8_CONFIG } : {}),
    ...(options.dataDirectory ? { coagent8_DIR: path.resolve(options.dataDirectory) } : {}),
  };
  return { command: node.command, args: [...node.argsPrefix, runtime, 'mcp'], env: Object.keys(variables).length ? variables : undefined };
}

/** A CoAgent8 entry in one host configuration, read without starting a process. */
export interface RegistrationStatus {
  client: SetupClient;
  /**
   * `owned`: written by setup and unchanged since, by its recorded fingerprint or its shape;
   * `manual`: any other CoAgent8 entry, which setup preserves.
   */
  state: 'absent' | 'owned' | 'manual' | 'blocked';
  /** The entry is what setup writes now: same stable launcher, active runtime, Node executable and configuration file. */
  current: boolean;
  message: string;
  /** Version of the registered runtime if extractable. */
  version?: string;
  /** Whether the registered runtime is strictly newer than the candidate version. */
  isNewer?: boolean;
  /** Whether an owned non-newer entry still points to a legacy content-addressed `<sha256>` path. */
  legacy?: boolean;
  /** Whether the stable pointer kept an incumbent build with the same version and a different hash. */
  incumbentConflict?: boolean;
}
/**
 * Reads the CoAgent8 registration of every client from its configuration file.
 * @remarks Starts no CLI, runtime or host; ownership uses the fingerprints setup recorded,
 * else the shape only setup writes.
 * @throws On a custom profile root or an unreadable setup state.
 */
export function readRegistrations(
  options: Pick<
    SetupOptions,
    'runtimeSource' | 'nodePath' | 'dataDirectory' | 'home' | 'cwd' | 'env' | 'version' | 'namespace' | 'allowDevInCurrent'
  >,
): RegistrationStatus[] {
  const { home, cwd, env, root, stateFile } = localProfile(options);
  const saved = readSelection(stateFile);
  const node = resolveCliCommand(options.nodePath || process.execPath, { env, cwd });
  const candidateBytes = fs.readFileSync(options.runtimeSource);
  const candidateDigest = hash(candidateBytes);
  const candidateVersion = options.version ?? extractRuntimeVersion(options.runtimeSource) ?? BRAND.SERVER_VERSION;
  const namespace = resolveRuntimeNamespace(candidateVersion, options);
  const candidate = candidateRegistration(root, namespace, options, env, cwd);
  const pointer = readRuntimePointer(root, namespace);
  const pointerTarget = resolveStableTarget(root, namespace);
  return SETUP_CLIENTS.map(client => {
    try {
      const text = read(configPath(client, home, env));
      const entry = text === null ? undefined : servers(client, document(client, text)).coagent8;
      if (entry === undefined) return { client, state: 'absent', current: false, message: 'No CoAgent8 entry.' };
      const entryMatches = isDeepStrictEqual(registration(entry), candidate);
      const isFingerprintMatch = saved.owned[client] === hash(JSON.stringify(entry));
      const entryObj = entry as { args?: unknown };
      const existingPrefix = isFingerprintMatch
        ? Array.isArray(entryObj.args) && (entryObj.args as string[]).at(-1) === 'mcp'
          ? (entryObj.args as string[]).slice(0, -2)
          : (entryObj.args as string[])?.slice(0, -1)
        : node.argsPrefix;
      const registeredPath = extractRuntimePath(entry, root, existingPrefix);
      const pathKind = registeredPath ? classifyRuntimePath(registeredPath) : null;
      const isLegacy = pathKind === 'legacy';
      let registeredVersion: string | undefined;
      let targetHealthy = false;
      if (pathKind === 'current' || pathKind === 'dev') {
        const nsTarget = pathKind === namespace ? pointerTarget : resolveStableTarget(root, pathKind);
        registeredVersion = nsTarget?.version;
        targetHealthy = Boolean(nsTarget?.exists);
      } else if (registeredPath) {
        registeredVersion = extractRuntimeVersion(registeredPath) ?? undefined;
        targetHealthy = fs.existsSync(registeredPath);
      }
      const isNewer = registeredVersion ? newerVersion(registeredVersion, candidateVersion) : false;
      const incumbentConflict = Boolean(
        (pathKind === 'current' || pathKind === 'dev') &&
        pathKind === namespace &&
        pointer &&
        compareSemver(pointer.version, candidateVersion) === 0 &&
        pointer.digest !== candidateDigest,
      );
      const pointerOutdated = Boolean(
        (pathKind === 'current' || pathKind === 'dev') &&
        pathKind === namespace &&
        (!pointer || compareSemver(pointer.version, candidateVersion) === -1),
      );
      const current = entryMatches && targetHealthy && !isNewer && !incumbentConflict && !pointerOutdated;
      const ownership = entryOwnership(client, entry, saved, root, options.nodePath, node.argsPrefix);
      if (!ownership.owned) {
        return {
          client,
          state: 'manual',
          current,
          message: 'Manual or independently edited entry; setup preserves it.',
          ...(registeredVersion ? { version: registeredVersion } : {}),
          ...(isNewer ? { isNewer: true } : {}),
        };
      }
      return {
        client,
        state: 'owned',
        current,
        message: current
          ? 'Registered by setup.'
          : isNewer
            ? `Registered by setup for a newer CoAgent8 version (${registeredVersion}); preserved.`
            : incumbentConflict && pointer
              ? `Registered by setup; incumbent ${pointer.version} (${pointer.digest.slice(0, 12)}) kept instead of different build hash.`
              : 'Registered by setup for another CoAgent8 version, configuration file or data directory.',
        ...(registeredVersion ? { version: registeredVersion } : {}),
        ...(isNewer ? { isNewer: true } : {}),
        ...(isLegacy && !isNewer ? { legacy: true } : {}),
        ...(incumbentConflict ? { incumbentConflict: true } : {}),
      };
    } catch (error) {
      return {
        client,
        state: 'blocked',
        current: false,
        message: redactDiagnostic(error instanceof Error ? error.message : 'Configuration is unreadable.'),
      };
    }
  });
}

/**
 * Installs missing selected registrations or safely repairs managed entries.
 * @param options - Local boundary, built runtime, explicit or remembered client selections.
 * @returns Per-client evidence and conflicts. A client that fails its own check is reported as
 * blocked without hiding the other results; a failed runtime selection throws instead.
 * @throws On setup-state, lock and runtime errors. A runtime selection can also fail after setup
 * replaced registrations whose Node.js the new runtime refuses; the error then names them.
 * @remarks
 * Private backups retain original bytes. Existing manual entries and independently
 * changed managed entries are never replaced. An owned entry is updated after the new
 * runtime starts and lists its tools; a client whose host setup can check also needs that
 * host's call. Failed candidate checks restore only
 * the owned entry, preserving concurrent unrelated edits. Restart/new chat is needed
 * for hosts caching tool catalogs. Remote scopes are intentionally unsupported here.
 * Status reads host files and CLI metadata only, without starting the runtime or a host.
 */
export async function setupClients(options: SetupOptions): Promise<SetupStatus[]> {
  const { home, cwd, env, root, stateFile } = localProfile(options);
  if (!options.statusOnly) fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  async function performSetup(): Promise<SetupStatus[]> {
    if (!options.statusOnly) recoverSkillTransaction(home);
    let stateBefore = read(stateFile);
    const saved = readSelection(stateFile, stateBefore);
    const selected = [...new Set(options.clients ?? (options.statusOnly ? SETUP_CLIENTS : saved.clients))];
    if (!selected.length && !options.statusOnly) throw new Error('Select clients with --clients=codex,claude,agy on first setup.');
    if (!selected.every(client => SETUP_CLIENTS.includes(client))) throw new Error('Unknown setup client.');
    let candidate: Registration | null = null;
    let catalog: SkillPackage[] | null = null;
    let candidateVersion = options.version ?? extractRuntimeVersion(options.runtimeSource) ?? BRAND.SERVER_VERSION;
    let pointerMessage: string | undefined;
    let selectedRuntime: string | undefined;
    let pinnedCopyOf: RuntimeNamespace | undefined;
    const cleanupWarnings: string[] = [];
    const pending = (client: SetupClient): SetupStatus => ({
      client,
      version: null,
      compatibility: 'unknown',
      authentication: 'unknown',
      ready: false,
      diagnostic: '',
      installed: false,
      registered: false,
      runtimeCallable: false,
      hostCallable: false,
      tools: [],
      action: 'blocked',
      message: '',
    });
    /** Registrations rewritten before the pointer moved, because their Node.js would not start the new runtime. */
    const replaced = new Map<SetupClient, SetupStatus>();
    const notReplaced: string[] = [];
    async function replaceRegistrations(stranded: { client: SetupClient; reason: string }[]): Promise<void> {
      for (const { client, reason } of stranded) {
        const result = pending(client);
        const origin = saved.origin[client];
        await check(result, reason);
        if (result.action !== 'updated') {
          notReplaced.push(`Setup could not replace the ${client} registration: ${result.message}`);
          continue;
        }
        replaced.set(client, result);
        // Replacing an entry the user did not select leaves who removes it on uninstall.
        if (!selected.includes(client)) {
          if (origin) saved.origin[client] = origin;
          else delete saved.origin[client];
        }
      }
    }
    if (!options.statusOnly) {
      // An invalid catalog is a package defect; it stops setup before any client changes.
      if (options.skillsSource) catalog = readSkillCatalog(options.skillsSource);
      const namespace = resolveRuntimeNamespace(candidateVersion, options);
      candidate = candidateRegistration(root, namespace, options, env, cwd);
      const installed = await installAndSelectVerifiedRuntime({
        home,
        runtimeSource: options.runtimeSource,
        version: candidateVersion,
        namespace,
        allowDevInCurrent: options.allowDevInCurrent,
        pin: options.pin,
        unpin: options.unpin,
        nodePath: options.nodePath,
        env,
        cwd,
        probeEnv: candidate.env,
        ...(options.unattended ? {} : { replaceRegistrations }),
      }).catch((error: unknown) => {
        // A replaced entry starts with either runtime; its ownership record must survive.
        if (replaced.size) writeChecked(stateFile, stateBefore, serializeSelection(saved));
        if (!replaced.size && !notReplaced.length) throw error;
        const changed = [...replaced.keys()].map(
          client => `Setup already replaced the ${client} registration, which now starts with a supported Node.js.`,
        );
        // The limit cuts the end, so the cause gets only the room that the sentences about changed files leave.
        const reason = redactDiagnostic(error instanceof Error ? error.message : 'Setup failed.', 1023 - changed.join(' ').length);
        throw new Error(redactDiagnostic([reason, ...changed, ...notReplaced].join(' '), 1024), { cause: error });
      });
      selectedRuntime = installed.runtimePath;
      // A noop on a pinned copy is the same build now, but the next version it is repaired from is not.
      if (installed.action === 'pinned-blocked' || (installed.action === 'noop' && installed.incumbent?.pinned)) {
        pinnedCopyOf = installed.namespace;
      }
      if (installed.action === 'kept-incumbent' || installed.action === 'downgrade-blocked' || installed.action === 'pinned-blocked') {
        pointerMessage = installed.message;
      }
      if (installed.cleanupWarning) {
        cleanupWarnings.push(redactDiagnostic(installed.cleanupWarning, 512));
      }
    }
    const results: SetupStatus[] = (selected.length ? selected : SETUP_CLIENTS).map(client => replaced.get(client) ?? pending(client));
    // Status checks only read, so clients run in parallel; setup writes stay serial under the lease.
    if (options.statusOnly) await Promise.all(results.map(result => check(result)));
    else
      for (const result of results) {
        if (!replaced.has(result.client)) await check(result);
        if (catalog && ['installed', 'updated', 'preserved'].includes(result.action)) {
          syncSkills(result, catalog);
          stateBefore = read(stateFile);
        }
      }
    for (const [client, result] of replaced) if (!selected.includes(client)) results.push(result);
    if (!options.statusOnly) {
      saved.clients = selected;
      writeChecked(stateFile, stateBefore, serializeSelection(saved));
      try {
        const pruneResult = await cleanupUnreferencedRuntimes(root, home, env, { keepStableNamespaces: true });
        if (pruneResult.warnings?.length) {
          for (const warning of pruneResult.warnings) {
            cleanupWarnings.push(redactDiagnostic(warning, 512));
          }
        }
      } catch (error) {
        // Preserve all copies if another host config or runtime lease is uncertain.
        cleanupWarnings.push(redactDiagnostic(error instanceof Error ? error.message : 'Runtime cleanup failed.', 512));
      }
      if (cleanupWarnings.length > 0) {
        const cleanupWarning = redactDiagnostic(cleanupWarnings.join('; '), 1024);
        for (const result of results) {
          result.cleanupWarning = cleanupWarning;
        }
      }
      if (process.platform === 'win32' && selectedRuntime && !hasUsableJobHelper(selectedRuntime)) {
        const problem = jobHelperProblem(undefined, path.dirname(selectedRuntime), pinnedCopyOf);
        for (const result of results) {
          result.jobHelperWarning = `${problem} Until it is back, consult, review and delegate refuse to run.`;
        }
      }
    }
    return results;
    /** Installs the catalog for a client whose registration works; skills never change the registration outcome. */
    function syncSkills(result: SetupStatus, packages: SkillPackage[]): void {
      const client = result.client;
      result.skills = reconcileSkills(
        client,
        home,
        packages,
        saved,
        selectedSkills(packages, readBackendSkills(client, setupConfigFile(home, env))),
        options.origin,
        stateBefore,
      );
      result.message += ' ' + describeSkills(client, result.skills);
    }
    async function check(result: SetupStatus, stranded?: string): Promise<void> {
      const client = result.client;
      try {
        let cli: CliCommand | null = null;
        let resolutionError: unknown;
        try {
          cli = resolveSetupClient(client, home, env, options.nodePath || process.execPath);
        } catch (error) {
          resolutionError = error;
        }
        if (cli) {
          result.installed = true;
          Object.assign(result, await inspectCli(client, cli, env, cwd));
        }
        const file = configPath(client, home, env);
        const before = read(file);
        const config = before === null ? {} : document(client, before);
        const entry = servers(client, config).coagent8;
        result.registered = entry !== undefined;
        if (resolutionError) throw resolutionError;
        if (!cli) {
          result.action = 'missing';
          result.message = 'CLI missing; any external registration is retained. Install/authenticate explicitly.';
          return;
        }
        if (!options.statusOnly && result.compatibility !== 'supported') {
          result.message = result.diagnostic;
          return;
        }
        checkScopes(client, config, cwd, file, home);
        let replacedNode: string | undefined;
        if (entry !== undefined) {
          const existing = registration(entry);
          result.action = 'preserved';
          // Status reads the host files only; starting the runtime and the host is setup/repair work.
          if (options.statusOnly) {
            result.message =
              'Registered. Status reads the host configuration only; CoAgent8: Manage Coding CLIs or npx -y coagent8 repair (coagent8 repair when installed globally) verifies the connection.';
            return;
          }
          const node = resolveCliCommand(options.nodePath || process.execPath, { env, cwd });
          const ownership = entryOwnership(client, entry, saved, root, options.nodePath, node.argsPrefix);
          const owned = ownership.owned;
          // An owned entry whose runtime copy is gone starts nothing, so there is no working
          // connection to verify or keep; the candidate written above replaces it.
          // For fingerprint-owned entries, validate using the entry's own args layout.
          const isFingerprintMatch = saved.owned[client] === hash(JSON.stringify(entry));
          const existingPrefix = isFingerprintMatch
            ? existing.args.at(-1) === 'mcp'
              ? existing.args.slice(0, -2)
              : existing.args.slice(0, -1)
            : node.argsPrefix;
          const existingRuntime = extractRuntimePath(existing, root, existingPrefix);
          const existingKind = existingRuntime ? classifyRuntimePath(existingRuntime) : null;
          let broken: boolean;
          let existingVersion: string | null = null;
          if (existingKind === 'current' || existingKind === 'dev') {
            const nsTarget = resolveStableTarget(root, existingKind);
            broken = owned && (!nsTarget || !nsTarget.exists);
            existingVersion = nsTarget?.version ?? null;
          } else {
            broken = owned && (!existingRuntime || !fs.existsSync(existingRuntime));
            existingVersion = existingRuntime ? extractRuntimeVersion(existingRuntime) : null;
          }
          const isNewer = existingVersion ? newerVersion(existingVersion, candidateVersion) : false;
          // A registration on a Node.js the runtime refuses is a broken connection. Explicit setup and
          // repair replace an owned, not newer one with the candidate, which names a supported one.
          let refused = stranded;
          broken ||= refused !== undefined;
          if (!broken) {
            try {
              result.tools = await probeRuntime(existing, env, cwd);
              result.runtimeCallable = true;
              result.hostCallable = await hostCallable(client, cli, env, cwd);
            } catch (error) {
              refused = error instanceof Error ? findNodeRefusal(error.message) : undefined;
              if (!refused || !owned || isNewer || options.unattended) throw error;
              broken = true;
            }
          }
          result.message = pointerMessage ?? 'Existing registration preserved. Start a new chat to refresh cached tools.';
          if (isDeepStrictEqual(existing, candidate) && !broken) {
            if (isNewer) {
              result.message = `Existing registration points to a newer CoAgent8 version (${existingVersion}); preserved.`;
            }
            return;
          }
          if (!owned) {
            result.message = 'Manual or independently changed registration preserved; migration requires native-host acceptance.';
            return;
          }
          if (isNewer) {
            result.message = `Existing registration points to a newer CoAgent8 version (${existingVersion}); preserved.`;
            return;
          }
          replacedNode = refused;
          if (!broken && HOST_CHECKED_CLIENTS.includes(client) && !result.hostCallable) {
            result.message =
              'Managed runtime update deferred: the native host did not call the current registration; old connection retained.';
            return;
          }
        } else if (options.statusOnly) {
          // Registration in the CLI's own configuration is optional; the CLI itself is present.
          result.action = 'not-registered';
          result.message =
            'CLI found; CoAgent8 is not registered in this client. Optional: CoAgent8: Manage Coding CLIs, or coagent8 setup.';
          return;
        }
        if (!candidate) throw new Error('Setup runtime is unavailable.');
        const backup = backupDirectory(root, options.origin);
        fs.writeFileSync(path.join(backup, client + '.config'), before ?? '', { flag: 'wx', mode: 0o600 });
        let after: string | null = null;
        let liveWritten = false;
        const previousEvidence = {
          registered: result.registered,
          runtimeCallable: result.runtimeCallable,
          hostCallable: result.hostCallable,
          tools: result.tools,
        };
        try {
          if (client === 'codex') {
            // Let the native CLI edit an isolated copy, then commit it with a conflict check.
            // Failed native serialization never touches the user's live registration.
            after = await nativeCodexEdit(before, candidate, cli, backup, env, cwd);
            if (entry !== undefined) {
              const otherFields = (value: unknown) => {
                const entryObject = object(value);
                const remainingEnv = Object.fromEntries(
                  Object.entries(entryObject.env === undefined ? {} : object(entryObject.env)).filter(
                    ([key]) => key !== 'coagent8_CONFIG' && key !== 'coagent8_DIR',
                  ),
                );
                return {
                  ...Object.fromEntries(Object.entries(entryObject).filter(([key]) => !['command', 'args', 'env'].includes(key))),
                  env: remainingEnv,
                };
              };
              if (!isDeepStrictEqual(otherFields(entry), otherFields(servers(client, document(client, after)).coagent8)))
                throw new Error('Native update would change existing registration options; preserve it.');
            }
            writeChecked(file, before, after);
          } else {
            const text = before ?? '{}\n';
            after = applyEdits(
              text,
              modify(text, ['mcpServers', 'coagent8'], candidate, {
                formattingOptions: { insertSpaces: true, tabSize: 2, eol: text.includes('\r\n') ? '\r\n' : '\n' },
              }),
            );
            writeChecked(file, before, after);
          }
          liveWritten = true;
          const installed = registration(servers(client, document(client, after)).coagent8);
          result.tools = await probeRuntime(installed, env, cwd);
          result.runtimeCallable = true;
          result.hostCallable = await hostCallable(client, cli, env, cwd);
          if (entry !== undefined && HOST_CHECKED_CLIENTS.includes(client) && !result.hostCallable)
            throw new Error('Replacement failed native-host acceptance.');
          const current = read(file);
          if (
            current === null ||
            !isDeepStrictEqual(servers(client, document(client, current)).coagent8, servers(client, document(client, after)).coagent8)
          ) {
            throw new Error('CoAgent8 entry changed during verification; ownership was not transferred.');
          }
          result.registered = true;
          result.action = entry === undefined ? 'installed' : 'updated';
          result.message = result.hostCallable
            ? 'Native host discovered the CoAgent8 tools. Start a new chat to refresh existing catalogs.'
            : 'Registered; the runtime starts and lists its tools. Native host discovery and icon presentation still need acceptance in a new chat.';
          if (entry !== undefined && !result.hostCallable)
            result.message += ' The previous runtime stays until cleanup; restart running chats to use this one.';
          if (replacedNode) result.message = `Replaced a registration whose Node.js is not supported. ${replacedNode} ${result.message}`;
          saved.owned[client] = hash(JSON.stringify(servers(client, document(client, after)).coagent8));
          if (options.origin) saved.origin[client] = options.origin;
          else delete saved.origin[client];
          // The first registration records the CLI it found; the user may change it afterwards.
          if (entry === undefined) {
            try {
              if (
                await recordBackendExecutable(
                  SETUP_PROVIDERS[client],
                  clientSource(client, cli, home, env).executable,
                  setupConfigFile(home, env),
                )
              ) {
                result.message += ` Recorded backends.${SETUP_PROVIDERS[client]}.executable in the configuration.`;
              }
            } catch (error) {
              result.message += ` The CLI was not recorded in the configuration: ${redactDiagnostic(error instanceof Error ? error.message : 'unknown error')}`;
            }
          }
        } catch (error) {
          // Restore exact original bytes only if no concurrent editor changed the file.
          if (liveWritten && after !== null && read(file) === after) {
            if (before === null) fs.rmSync(file);
            else writeChecked(file, after, before);
          } else if (liveWritten && after !== null) {
            await restoreOwnedEntry(client, file, before, servers(client, document(client, after)).coagent8, cli, backup, env, cwd);
          }
          Object.assign(result, previousEvidence);
          throw error;
        }
      } catch (error) {
        result.action = 'blocked';
        result.message = redactDiagnostic(error instanceof Error ? error.message : 'Setup failed.');
      }
    }
  }
  return options.statusOnly ? performSetup() : withFileLock(path.join(root, 'setup'), performSetup);
}
