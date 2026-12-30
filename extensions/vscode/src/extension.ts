import * as vscode from 'vscode';
import { version } from '../../../package.json';
import {
  checkExecutable,
  clientSource,
  configuredExecutable,
  listInstallations,
  setupClients,
  readRegistrations,
  SETUP_CLIENTS,
  SETUP_PROVIDERS,
  resolveSetupClient,
  type ClientInstallation,
  type ClientSource,
  type RegistrationStatus,
  type SetupClient,
  type SetupStatus,
} from '../../../src/integrations/setup.js';
import { cleanupClients } from '../../../src/integrations/cleanup.js';
import { redactDiagnostic } from '../../../src/security/redaction.js';
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { withFileLock } from '../../../src/storage/lock.js';
import {
  readDefaultEffort,
  readGovernance,
  setBackendExecutable,
  setDefaultEffort,
  withDefaultModelLease,
  isUnwritableConfigError,
  setDefaultModel,
  setModelRule,
  setPriceRules,
  validateConfig,
} from '../../../src/config.js';
import {
  effortVariant,
  isReasoningEffort,
  isValidModelIdentifier,
  namesModelOrVariant,
  namesModelRun,
  type ReasoningEffort,
} from '../../../src/contracts/models.js';
import { runCommand } from '../../../src/execution/process.js';
import type { ModelReport } from '../../../src/diagnostics/doctor.js';
import type { ModelCandidate } from '../../../src/models/selection.js';
import type { ConsentBasis, ProviderId } from '../../../src/contracts/index.js';
import { copyJobHelperBeside } from '../../../src/integrations/runtime-files.js';
import {
  hasManualVscodeRegistration,
  hasWorkspaceVscodeRegistration,
  syncVscodeRegistration,
  type VscodeRegistration,
  type VscodeServer,
} from '../../../src/integrations/vscode-profile.js';
import { findNodeRefusal } from '../../../src/contracts/node-requirement.js';
import { clearCliResolverCache } from '../../../src/execution/cli-resolver.js';
import { EDITOR_SETTINGS, EDITOR_SETTINGS_ENV } from '../../../src/config-overrides.js';
import { VSCODE_EXTENSION_EXECUTABLE } from '../../../src/backends/executable.js';
import { resolveConfiguredEffort } from '../../../src/backends/effort.js';
import { GITHUB_BUG_REPORT_TEMPLATE_URL } from '../../../src/diagnostics/issue.js';
import {
  readInstallRecord,
  readSetupState,
  resetConfigurationFile,
  updateInstallList,
  updateSetupState,
  type StateLocation,
} from './configuration.js';
import { EXTENSION_ORIGIN } from '../../../src/integrations/setup-storage.js';
import {
  manageSkills,
  skillSelectionForAction,
  type ManagedSkill,
  type PreservedSkill,
  type SkillManagementResult,
  type SkillOverwrite,
} from '../../../src/integrations/skill-management.js';
import { readSkillCatalog } from '../../../src/integrations/skills.js';
import {
  enablePathIntegration,
  disablePathIntegration,
  syncPathShim,
  type PathSystemAdapter,
  DefaultWindowsPathAdapter,
} from '../../../src/integrations/vscode-path.js';
import {
  cleanupUnreferencedRuntimes,
  coagentRootForHome,
  markRuntimeLeaseCapable,
  installAndSelectVerifiedRuntime,
  readRuntimePointer,
  resolveRuntimeNamespace,
  type RuntimePointer,
} from '../../../src/integrations/runtime-manager.js';
import { compareSemver } from '../../../src/integrations/runtime-version.js';
import { hasActiveServerCalls } from '../../../src/sessions/activity.js';
import { canonicalPath } from '../../../src/workspace/identity.js';
import { createAgentsView } from './agents-view.js';

let customPathAdapter: PathSystemAdapter | undefined;

export function setPathAdapterForTest(adapter: PathSystemAdapter | undefined): void {
  customPathAdapter = adapter;
}

const DEFAULT_RUNTIME_SWITCH_POLL_MS = 2_000;
let runtimeSwitchPollMs = DEFAULT_RUNTIME_SWITCH_POLL_MS;

export function setRuntimeSwitchTimingsForTest(options?: { pollMs?: number }): void {
  runtimeSwitchPollMs = options?.pollMs ?? DEFAULT_RUNTIME_SWITCH_POLL_MS;
}

function activePathAdapter(): PathSystemAdapter {
  return customPathAdapter ?? new DefaultWindowsPathAdapter();
}

/** This extension's identifier, as published. */
const EXTENSION_ID = 'okidev.coagent8-mcp';
const LABELS: Record<SetupClient, string> = { codex: 'Codex CLI', claude: 'Claude Code CLI', agy: 'Antigravity CLI' };
/** Longest the model view may take: a first read probes each CLI and reads the price list. */
const MODEL_REPORT_TIMEOUT_MS = 90_000;
type ApprovalRule = 'allow' | 'ask' | 'deny';
type PriceRule = 'askAbovePrice' | 'priceMultiplier';
/** The rules the user can give one model, in the order Manage Model Approvals offers them. */
const RULE_ITEMS: (vscode.QuickPickItem & { rule: ApprovalRule | null })[] = [
  { label: '$(pass-filled) Allow', rule: 'allow', description: 'Runs without asking' },
  { label: '$(question) Ask Every Time', rule: 'ask', description: 'The approval form asks before each call' },
  { label: '$(circle-slash) Deny', rule: 'deny', description: 'Never runs' },
  { label: '$(law) Price Rules', rule: null, description: 'Asks only when the price rules say so' },
];
const RULE_TEXT: Record<ApprovalRule, string> = { allow: 'allow', ask: 'ask every time', deny: 'deny' };
/** Why the price rules ask for a model, as its line says. */
const PRICE_REASONS: Partial<Record<ConsentBasis, string>> = {
  'above-limit': 'above price',
  relative: 'above default price',
  unpriced: 'price unknown',
  approximate: 'approximate price',
  'no-price-list': 'no price list',
};
const PRICE_RULES: Record<PriceRule, { title: string; prompt: string; invalid: string }> = {
  askAbovePrice: {
    title: 'Ask Above Price',
    prompt: 'USD per million output tokens at or above which a model asks; leave empty to turn this rule off',
    invalid: 'Enter a price of 0 or more, or leave it empty.',
  },
  priceMultiplier: {
    title: 'Ask Above Default Price',
    prompt: "How many times the price of the backend's default model a model may cost before it asks",
    invalid: 'Enter a number greater than 1.',
  },
};
/** Extensions whose bundled CLI paths the runtime receives through `coagent8_EXTENSION_PATHS`. */
const EXTENSIONS = { codex: 'openai.chatgpt', claude: 'anthropic.claude-code' };
/** Vendor extensions offered as an installation method; Antigravity's downloads agy to `~/.gemini/bin`. */
const VENDOR_EXTENSIONS: Record<SetupClient, { id: string; name: string }> = {
  codex: { id: 'openai.chatgpt', name: 'Codex (OpenAI)' },
  claude: { id: 'anthropic.claude-code', name: 'Claude Code (Anthropic)' },
  agy: { id: 'google.google-antigravity', name: 'Google Antigravity' },
};
/** Where the Google Antigravity extension downloads agy; uninstalling the extension leaves it. */
const ANTIGRAVITY_DOWNLOAD = `~/.gemini/bin/${process.platform === 'win32' ? 'agy.exe' : 'agy'}`;
/** A new vendor extension can take minutes to appear or, for Antigravity, to download its CLI. */
const CLI_WAIT_MS = 180_000;
const CLI_POLL_MS = 2_000;

function extensionPathsSnapshot(): string {
  const locations: Record<string, string> = {};
  for (const [client, id] of Object.entries(EXTENSIONS)) {
    const extension = vscode.extensions.getExtension(id);
    if (extension?.extensionUri.scheme === 'file') locations[client] = extension.extensionPath;
  }
  return JSON.stringify(locations);
}

/**
 * Supplies actual installed paths to the independent runtime, never durable overrides.
 * @param storage - The extension's global storage, which VS Code deletes on uninstall; the
 * runtime keeps its sessions, history and caches there.
 */
function discoveryEnvironment(storage: string): NodeJS.ProcessEnv {
  return {
    ...process.env,
    coagent8_EXTENSION_PATHS: extensionPathsSnapshot(),
    coagent8_DIR: storage,
    coagent8_CONFIG: configurationFile(),
    [EDITOR_SETTINGS_ENV]: editorSettings(),
  };
}
/**
 * Environment for shared setup and skill management across external CLI chats.
 * Does not set `coagent8_DIR`, allowing external chats to share `~/.coagent8` instead of
 * being redirected to an individual VS Code profile's globalStorage.
 */
function setupEnvironment(): NodeJS.ProcessEnv {
  const locations: Record<string, string> = {};
  for (const [client, id] of Object.entries(EXTENSIONS)) {
    const extension = vscode.extensions.getExtension(id);
    if (extension?.extensionUri.scheme === 'file') locations[client] = extension.extensionPath;
  }
  return {
    ...process.env,
    coagent8_EXTENSION_PATHS: JSON.stringify(locations),
    coagent8_CONFIG: configurationFile(),
    [EDITOR_SETTINGS_ENV]: editorSettings(),
  };
}
/**
 * Serializes the backend, model and approval settings the user set explicitly. Only the user
 * value counts: defaults leave config.json in effect, and a workspace cannot change approval.
 */
function editorSettings(): string {
  const configuration = vscode.workspace.getConfiguration('coagent8');
  const values: Record<string, unknown> = {};
  for (const key of Object.keys(EDITOR_SETTINGS)) {
    const value = configuration.inspect(key)?.globalValue;
    if (value !== undefined) values[key] = value;
  }
  return JSON.stringify(values);
}
/**
 * Resolves the configuration file: the machine-scoped user setting (never a workspace
 * value), then `coagent8_CONFIG`, then `~/.coagent8/config.json`, shared with the CLI and other hosts.
 */
function configurationFile(): string {
  const selected = vscode.workspace.getConfiguration('coagent8').get<string>('configPath', '').trim();
  if (!selected) return path.resolve(process.env.coagent8_CONFIG || path.join(os.homedir(), '.coagent8', 'config.json'));
  const expanded = selected.startsWith('~/') || selected.startsWith('~\\') ? path.join(os.homedir(), selected.slice(2)) : selected;
  if (!path.isAbsolute(expanded))
    throw new Error('CoAgent8: coagent8.configPath must be an absolute path or start with ~/; leave it empty to use the default.');
  return path.normalize(expanded);
}
/** The Google extension is installed but has not downloaded agy yet; installing again would duplicate it. */
function antigravityDownloadPending(result: SetupStatus): boolean {
  return (
    result.client === 'agy' &&
    !result.installed &&
    result.action !== 'blocked' &&
    vscode.extensions.getExtension(VENDOR_EXTENSIONS.agy.id) !== undefined
  );
}
/** The CLI's state and whether CoAgent8 is in its chat, on one line. */
function describe(result: SetupStatus, registration: RegistrationStatus): string {
  const cli = result.ready
    ? `Ready${result.version ? ` ${result.version}` : ''}`
    : result.installed
      ? result.compatibility === 'supported'
        ? `Sign-in needed (${result.authentication})`
        : `Update needed - ${result.diagnostic}`
      : antigravityDownloadPending(result)
        ? 'Downloading - the Google Antigravity extension installs this CLI when its backend starts'
        : result.action === 'blocked'
          ? `Blocked - ${result.message}`
          : 'Not installed';
  const chat =
    registration.state === 'owned'
      ? registration.current
        ? 'in its chat'
        : registration.isNewer
          ? 'in its chat (newer version)'
          : 'in its chat for another version'
      : registration.state === 'manual'
        ? 'in its chat (manual entry, kept)'
        : registration.state === 'blocked'
          ? `chat configuration unreadable - ${registration.message}`
          : 'not in its chat';
  return `${cli} - ${chat}`;
}
/** Whether Manage Coding CLIs can install or sign in the CLI; ready, blocked and outdated CLIs need nothing it offers. */
function needsAction(result: SetupStatus): boolean {
  return result.installed ? result.compatibility === 'supported' && result.authentication !== 'authenticated' : result.action !== 'blocked';
}
function labels(clients: SetupClient[]): string {
  return clients.map(client => LABELS[client]).join(', ');
}
function quote(value: string): string {
  return process.platform === 'win32' ? `'${value.replace(/'/g, "''")}'` : `'${value.replace(/'/g, "'\\''")}'`;
}
/** Official standalone installers; each installs to its vendor's own location. */
function installCommand(client: SetupClient): string {
  const windows = process.platform === 'win32';
  return client === 'codex'
    ? 'npm install -g @openai/codex'
    : client === 'claude'
      ? windows
        ? 'irm https://claude.ai/install.ps1 | iex'
        : 'curl -fsSL https://claude.ai/install.sh | bash'
      : windows
        ? 'irm https://antigravity.google/cli/install.ps1 | iex'
        : 'curl -fsSL https://antigravity.google/cli/install.sh | bash';
}
/**
 * Folders the official Windows installers create; those left empty are deleted with their
 * user PATH entries. Inner folders come first.
 */
const INSTALLER_FOLDERS: Record<SetupClient, string[]> = {
  codex: [],
  claude: ['$env:USERPROFILE\\.local\\bin', '$env:USERPROFILE\\.local\\share'],
  agy: ['$env:LOCALAPPDATA\\agy\\bin', '$env:LOCALAPPDATA\\agy', '$env:USERPROFILE\\.gemini\\bin'],
};
/** What {@link removeCommand} removes for a client, for the removal confirmation. */
function removalSummary(client: SetupClient): string {
  if (client === 'codex') return 'npm uninstall -g @openai/codex';
  if (process.platform !== 'win32') return client === 'claude' ? '~/.local/bin/claude and ~/.local/share/claude' : '~/.local/bin/agy';
  return client === 'claude'
    ? '~/.local/bin/claude.exe, ~/.local/share/claude, the installer folders left empty and their PATH entries'
    : '%LOCALAPPDATA%\\agy\\bin (a link to ~/.gemini/bin), agy.exe, the installer folders left empty and their PATH entries';
}
/**
 * Removes what an official standalone installer installed: the global npm package that
 * setup installs for Codex, the files Claude Code's uninstall documentation names, and
 * the agy binary (its installer publishes no uninstall). On Windows the agy installer
 * links %LOCALAPPDATA%\agy\bin to ~/.gemini/bin, so the link itself is deleted, never its
 * target's other contents; ~/.gemini/bin/agy.exe stays while the Google Antigravity
 * extension, which downloads it there, is installed.
 * @param keepAgyDownload - The Google Antigravity extension is installed.
 */
function removeCommand(client: SetupClient, keepAgyDownload: boolean): string {
  const windows = process.platform === 'win32';
  if (client === 'codex') return 'npm uninstall -g @openai/codex';
  if (client === 'claude') {
    return windows
      ? 'Remove-Item -LiteralPath "$env:USERPROFILE\\.local\\bin\\claude.exe", "$env:USERPROFILE\\.local\\share\\claude" -Recurse -Force -ErrorAction SilentlyContinue'
      : 'rm -f ~/.local/bin/claude && rm -rf ~/.local/share/claude';
  }
  if (!windows) return 'rm -f ~/.local/bin/agy';
  return (
    '$agy = "$env:LOCALAPPDATA\\agy\\bin"; if ((Get-Item -LiteralPath $agy -Force -ErrorAction SilentlyContinue).LinkType) { [IO.Directory]::Delete($agy) } ' +
    'else { Remove-Item -LiteralPath "$agy\\agy.exe" -Force -ErrorAction SilentlyContinue }' +
    (keepAgyDownload ? '' : '; Remove-Item -LiteralPath "$env:USERPROFILE\\.gemini\\bin\\agy.exe" -Force -ErrorAction SilentlyContinue')
  );
}
/**
 * Deletes the installer folders left empty and removes their entries from the user PATH in
 * the registry, keeping the value's type and unexpanded variables. Windows only; on other
 * systems the installers' shell profile lines stay.
 */
function folderCleanupCommand(clients: SetupClient[]): string {
  const folders = clients.flatMap(client => INSTALLER_FOLDERS[client]);
  if (process.platform !== 'win32' || !folders.length) return '';
  return (
    '$folders = @(' +
    folders.map(folder => '"' + folder + '"').join(', ') +
    '); ' +
    'foreach ($folder in $folders) { if ((Test-Path -LiteralPath $folder) -and -not (Get-ChildItem -LiteralPath $folder -Force)) { Remove-Item -LiteralPath $folder -Force } }; ' +
    "$key = Get-Item -LiteralPath 'HKCU:\\Environment'; $path = $key.GetValue('Path', '', 'DoNotExpandEnvironmentNames'); " +
    "$kept = @($path -split ';' | Where-Object { $_ -and ((Test-Path -LiteralPath ([Environment]::ExpandEnvironmentVariables($_))) -or ($folders -notcontains [Environment]::ExpandEnvironmentVariables($_).TrimEnd('\\'))) }) -join ';'; " +
    "if ($path -and $kept -ne $path) { Set-ItemProperty -LiteralPath 'HKCU:\\Environment' -Name Path -Value $kept -Type $key.GetValueKind('Path') }"
  );
}
/**
 * Inserts an explicitly chosen action for review; the user presses Enter to run it.
 * @param context - Owns the terminal; omitted, the terminal outlives the extension.
 */
function offerTerminal(command: string, name: string, context?: vscode.ExtensionContext): void {
  const windows = process.platform === 'win32';
  const terminal = vscode.window.createTerminal({
    name,
    shellPath: windows ? 'powershell.exe' : '/bin/bash',
    shellArgs: windows ? ['-NoProfile'] : [],
  });
  context?.subscriptions.push(terminal);
  terminal.show();
  terminal.sendText(command, false);
}
/**
 * Waits until an installation the user started makes the CLI discoverable.
 * @param found - Re-resolves the CLI; called after clearing the resolver cache.
 * @returns False on timeout or cancellation; nothing is installed or retried here.
 */
async function waitForCli(title: string, found: () => boolean): Promise<boolean> {
  return vscode.window.withProgress(
    { location: vscode.ProgressLocation.Notification, title, cancellable: true },
    async (_progress, token) => {
      const deadline = Date.now() + CLI_WAIT_MS;
      while (!token.isCancellationRequested) {
        clearCliResolverCache();
        if (found()) return true;
        if (Date.now() >= deadline) return false;
        await new Promise<void>(resolve => {
          let settled = false;
          let listener: vscode.Disposable | undefined;
          const timer = setTimeout(done, CLI_POLL_MS);
          listener = token.onCancellationRequested(done);
          // A token may call the listener during subscription, before it is assigned.
          if (settled) listener.dispose();
          function done(): void {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            listener?.dispose();
            resolve();
          }
        });
      }
      return false;
    },
  );
}
/** Workspace state: the duplicate CoAgent8 registration notice was shown in this workspace. */
const DUPLICATE_NOTED = 'coagent8.workspaceDuplicateNoted';

/** Set of in-flight asynchronous lifecycle tasks. */
const inFlightTasks = new Set<Promise<unknown>>();
const deferredActivationTasks = new Set<Promise<unknown>>();
const runtimeSwitchCancellers = new Set<() => void>();
let isDeactivating = false;
let agentsView: ReturnType<typeof createAgentsView> | undefined;

function sleepCancellable(ms: number): Promise<void> {
  if (isDeactivating) return Promise.resolve();
  return new Promise<void>(resolve => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      runtimeSwitchCancellers.delete(finish);
      resolve();
    };
    const timer = setTimeout(finish, ms);
    runtimeSwitchCancellers.add(finish);
  });
}

function trackTask<T>(promise: Promise<T>): Promise<T> {
  inFlightTasks.add(promise);
  const cleanup = () => {
    inFlightTasks.delete(promise);
  };
  promise.then(cleanup, cleanup);
  return promise;
}

/**
 * Starts work that deactivation waits for. Refused once deactivation has begun, so a command
 * that resumes after a picker or notification cannot start new writes or processes.
 */
function startTracked<T>(work: () => Promise<T>): Promise<T> {
  if (isDeactivating) return Promise.reject(new Error('CoAgent8 is shutting down; the action was not started.'));
  return trackTask(work());
}

function trackDeferredActivation<T>(promise: Promise<T>): Promise<T> {
  deferredActivationTasks.add(promise);
  const cleanup = () => {
    deferredActivationTasks.delete(promise);
  };
  promise.then(cleanup, cleanup);
  return promise;
}

/**
 * Awaits all in-flight asynchronous tasks until none remain.
 */
export async function whenIdle(): Promise<void> {
  while (inFlightTasks.size > 0) {
    await Promise.allSettled(Array.from(inFlightTasks));
  }
}

/**
 * Deactivates the extension, preventing new background work and draining in-flight tasks.
 */
export async function deactivate(): Promise<void> {
  isDeactivating = true;
  for (const cancel of runtimeSwitchCancellers) cancel();
  runtimeSwitchCancellers.clear();
  await agentsView?.dispose();
  agentsView = undefined;
  await whenIdle();
  while (deferredActivationTasks.size > 0) {
    await Promise.allSettled(Array.from(deferredActivationTasks));
  }
}

/**
 * Registers the independent MCP provider and explicit onboarding/registration/cleanup actions.
 * @returns The first synchronization of the profile entry, which VS Code awaits.
 */
export function activate(context: vscode.ExtensionContext): Promise<void> {
  isDeactivating = false;
  const storage = context.globalStorageUri.fsPath;
  const location = (): StateLocation => ({ storage, home: os.homedir() });
  const changed = new vscode.EventEmitter<void>();
  context.subscriptions.push(changed);
  /** The server's command and environment, shared by the profile entry and the provider. */
  function server(): VscodeServer {
    const command = vscode.workspace.getConfiguration('coagent8').get<string>('nodePath', 'node').trim();
    if (!command) throw new Error('CoAgent8: configure coagent8.nodePath with a Node.js 24.15+ executable.');
    return {
      command,
      env: {
        coagent8_EXTENSION_PATHS: discoveryEnvironment(storage).coagent8_EXTENSION_PATHS!,
        coagent8_DIR: storage,
        coagent8_CONFIG: configurationFile(),
        [EDITOR_SETTINGS_ENV]: editorSettings(),
      },
    };
  }
  const folders = () => vscode.workspace.workspaceFolders?.map(folder => folder.uri.fsPath) ?? [];
  function installedExtensionBundle(): { bundlePath: string; bundleVersion: string } {
    const ext = vscode.extensions.getExtension(EXTENSION_ID);
    const extPath = ext && (!ext.extensionUri || ext.extensionUri.scheme === 'file') ? ext.extensionPath : context.extensionPath;
    const bundlePath = path.join(extPath, 'dist', 'index.cjs');
    const pkgVersion = (ext?.packageJSON as { version?: unknown } | undefined)?.version;
    const bundleVersion = typeof pkgVersion === 'string' && pkgVersion.trim() ? pkgVersion.trim() : version;
    return { bundlePath, bundleVersion };
  }
  function readBundleDigest(bundlePath: string): string | null {
    try {
      return createHash('sha256').update(fs.readFileSync(bundlePath)).digest('hex');
    } catch {
      return null;
    }
  }
  function readSelectedPointer(bundleVersion: string): RuntimePointer | null {
    try {
      const namespace = resolveRuntimeNamespace(bundleVersion);
      return readRuntimePointer(coagentRootForHome(os.homedir()), namespace);
    } catch {
      return null;
    }
  }
  function pointerPinKey(bundleVersion: string): string {
    const pointer = readSelectedPointer(bundleVersion);
    return pointer?.pinned ? `${pointer.pinned.digest}:${pointer.pinned.version}:${pointer.pinned.pinnedAt}` : '';
  }
  const initialBundle = installedExtensionBundle();
  let servingBundle: { bundlePath: string; bundleVersion: string; digest: string | null } = {
    bundlePath: initialBundle.bundlePath,
    bundleVersion: initialBundle.bundleVersion,
    digest: readBundleDigest(initialBundle.bundlePath),
  };
  function ensureStorageRuntimeCopy(bundlePath: string, digest: string | null): string | undefined {
    if (!digest) return undefined;
    const dir = path.join(storage, 'runtime', digest);
    const target = path.join(dir, 'index.cjs');
    const arch = process.arch;
    const sourceHelper = path.join(path.dirname(bundlePath), `win32-${arch}`, 'coagent8-job.exe');
    const targetHelper = path.join(dir, `win32-${arch}`, 'coagent8-job.exe');
    const verifyHelper = (): boolean => {
      if (!fs.existsSync(sourceHelper)) return true;
      const expectedHelperDigest = createHash('sha256').update(fs.readFileSync(sourceHelper)).digest('hex');
      copyJobHelperBeside(bundlePath, dir, arch);
      return (
        fs.existsSync(targetHelper) && createHash('sha256').update(fs.readFileSync(targetHelper)).digest('hex') === expectedHelperDigest
      );
    };
    try {
      if (fs.existsSync(target) && readBundleDigest(target) === digest) {
        return verifyHelper() ? target : undefined;
      }
      const content = fs.readFileSync(bundlePath);
      if (createHash('sha256').update(content).digest('hex') !== digest) return undefined;
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      const temp = `${target}.${randomUUID()}.tmp`;
      try {
        fs.writeFileSync(temp, content, { flag: 'wx', mode: 0o600 });
        fs.renameSync(temp, target);
      } finally {
        try {
          fs.rmSync(temp, { force: true });
        } catch {
          // Ignore temp cleanup failure.
        }
      }
      if (!verifyHelper()) return undefined;
      markRuntimeLeaseCapable(dir);
      return target;
    } catch {
      if (!fs.existsSync(target) || readBundleDigest(target) !== digest) return undefined;
      try {
        return verifyHelper() ? target : undefined;
      } catch {
        return undefined;
      }
    }
  }
  function immutableRuntimePath(digest: string | null, fallback: string): string {
    if (digest) {
      const storageCopy = path.join(storage, 'runtime', digest, 'index.cjs');
      if (fs.existsSync(storageCopy)) return storageCopy;
      const sharedCopy = path.join(coagentRootForHome(os.homedir()), 'runtime', digest, 'index.cjs');
      if (fs.existsSync(sharedCopy)) return sharedCopy;
      if (vscode.env.remoteName) {
        const copied = ensureStorageRuntimeCopy(fallback, digest);
        if (copied) return copied;
      }
    }
    return fallback;
  }
  function servingBundlePath(): string {
    return immutableRuntimePath(servingBundle.digest, servingBundle.bundlePath);
  }
  let refusedSwitch: { digest: string; pinKey: string; outcome: 'pinned-blocked' | 'downgrade-blocked' } | undefined;
  function isRefusedDigest(digest: string, bundleVersion: string): boolean {
    if (!refusedSwitch || refusedSwitch.digest !== digest) return false;
    return refusedSwitch.pinKey === pointerPinKey(bundleVersion);
  }
  /** The data directories whose unreadable activity folder the user was told about, until it can be read again. */
  const toldUnreadable = new Set<string>();
  /**
   * Whether CoAgent8 tasks run or may run: an activity folder that cannot be read does not say (#464).
   * @param notifyWait - Called when a task is known to run. When only an unreadable folder is the reason, a
   * warning names it instead, once until it can be read again.
   */
  function mayTasksRun(notifyWait?: () => void): boolean {
    let isRunning = false;
    const unreadable = new Map<string, unknown>();
    for (const root of new Set([storage, coagentRootForHome(os.homedir())])) {
      try {
        if (hasActiveServerCalls(root)) isRunning = true;
        toldUnreadable.delete(root);
      } catch (error) {
        unreadable.set(root, error);
      }
    }
    if (isRunning) {
      notifyWait?.();
      return true;
    }
    for (const [root, error] of unreadable) {
      if (toldUnreadable.has(root)) continue;
      toldUnreadable.add(root);
      const reason = redactDiagnostic(error instanceof Error ? error.message : 'The activity folder cannot be read.');
      void vscode.window.showWarningMessage(
        `CoAgent8: ${reason} CoAgent8 waits with its update or restart until it can read the folder, and then goes on by itself.`,
      );
    }
    return unreadable.size > 0;
  }
  async function waitForRunningTasksToFinish(notifyWait: () => void): Promise<boolean> {
    while (!isDeactivating && mayTasksRun(notifyWait)) await sleepCancellable(runtimeSwitchPollMs);
    return !isDeactivating;
  }
  let profileRegistration: VscodeRegistration | undefined;
  let runtimeInstall: Promise<boolean> = Promise.resolve(true);
  /**
   * Keeps CoAgent8 in the profile `mcp.json`, where VS Code lists installed MCP servers. When
   * that fails, the definition provider below still offers the server.
   */
  // Synchronizations run in order, each under the lease every window shares.
  type ProfileSyncOutcome = VscodeRegistration | 'error';
  let profileSync: Promise<ProfileSyncOutcome | undefined> = Promise.resolve(undefined);
  function syncProfile(
    restore = false,
    adopt = false,
    beforeWrite?: () => boolean | Promise<boolean>,
    showError = showLifecycleError,
  ): Promise<ProfileSyncOutcome | undefined> {
    if (isDeactivating) return Promise.resolve(undefined);
    profileSync = profileSync.then(async (): Promise<ProfileSyncOutcome | undefined> => {
      if (isDeactivating) return undefined;
      try {
        const reg = await syncVscodeRegistration({
          storagePath: storage,
          bundle: servingBundlePath(),
          server: server(),
          home: os.homedir(),
          installation: path.dirname(context.extensionPath),
          version: servingBundle.bundleVersion,
          adopt,
          folders: folders(),
          restore,
          beforeWrite,
          env: setupEnvironment(),
          onCleanupWarning: warning => report({ profileCleanupWarning: warning }),
        });
        if (reg !== 'deferred') {
          profileRegistration = reg;
          noteWorkspaceDuplicate();
        }
        return reg;
      } catch (error) {
        profileRegistration = undefined;
        showError(error);
        return 'error';
      }
    });
    trackTask(profileSync);
    return profileSync;
  }
  async function syncProfileForSwitch(
    nextBundle: { bundlePath: string; bundleVersion: string; digest: string | null },
    notifyWait: () => void,
    waitFirst = false,
  ): Promise<{ switched: boolean; wrote: boolean }> {
    if (waitFirst && !(await waitForRunningTasksToFinish(notifyWait))) return { switched: false, wrote: false };
    for (;;) {
      if (isDeactivating) return { switched: false, wrote: false };
      const prevBundle = servingBundle;
      servingBundle = nextBundle;
      const reg = await syncProfile(false, false, () => !isDeactivating && !mayTasksRun(notifyWait));
      if (isDeactivating) return { switched: false, wrote: false };
      if (reg === undefined || reg === 'error') {
        servingBundle = prevBundle;
        return { switched: false, wrote: false };
      }
      if (reg !== 'deferred') return { switched: true, wrote: reg === 'registered' };
      servingBundle = prevBundle;
      if (!(await waitForRunningTasksToFinish(notifyWait))) return { switched: false, wrote: false };
    }
  }
  /**
   * The profile entry serves every window, so a workspace that also registers CoAgent8 lists it
   * twice; the user chooses which to keep. Said once per workspace.
   */
  function noteWorkspaceDuplicate(): void {
    if (profileRegistration !== 'registered' && profileRegistration !== 'current') return;
    if (context.workspaceState.get<boolean>(DUPLICATE_NOTED) || !hasWorkspaceVscodeRegistration(folders())) return;
    void context.workspaceState.update(DUPLICATE_NOTED, true);
    void vscode.window.showInformationMessage(
      "CoAgent8 is registered in this workspace's .vscode/mcp.json and in your user MCP servers, so VS Code lists it twice. Remove one of them.",
    );
  }
  const beforeActivationWrite = () => !isDeactivating && !mayTasksRun();
  const activated = syncProfile(false, false, beforeActivationWrite, showActivationError).then(reg => {
    if (reg === 'deferred' && !isDeactivating) {
      const noWaitNotice = () => {};
      trackDeferredActivation(
        syncProfileForSwitch(servingBundle, noWaitNotice, true).then(async ({ switched, wrote }) => {
          if (!switched || !wrote || isDeactivating) return;
          if (!(await waitForRunningTasksToFinish(noWaitNotice)) || isDeactivating) return;
          changed.fire();
        }),
      );
    }
  });
  // Each listener returns its synchronization, so a caller can await the entry it writes.
  context.subscriptions.push(
    vscode.workspace.onDidChangeConfiguration(event => {
      if (!event.affectsConfiguration('coagent8')) return undefined;
      clearCliResolverCache();
      const synced = syncProfile(false, false, () => !isDeactivating && !mayTasksRun()).then(reg => {
        if (reg === 'deferred' && !isDeactivating) {
          void scheduleClientExtensionRefresh();
          return reg;
        }
        if (!isDeactivating && reg !== 'error') changed.fire();
        return reg;
      });
      trackTask(synced);
      return synced;
    }),
  );
  let lastExtensionPaths = extensionPathsSnapshot();
  let runtimeSwitch = Promise.resolve();
  async function applyClientExtensionRefresh(): Promise<void> {
    if (isDeactivating) return;
    let waitNotified = false;
    const notifyWait = () => {
      if (waitNotified || isDeactivating) return;
      waitNotified = true;
      void vscode.window.showInformationMessage(
        'A supported client extension changed; CoAgent8 restarts when the running CoAgent8 tasks finish.',
      );
    };
    const { switched } = await syncProfileForSwitch(servingBundle, notifyWait, true);
    if (!switched || isDeactivating) return;
    if (!(await waitForRunningTasksToFinish(notifyWait)) || isDeactivating) return;
    changed.fire();
  }
  function scheduleClientExtensionRefresh(): Promise<void> {
    runtimeSwitch = runtimeSwitch.then(() => applyClientExtensionRefresh());
    trackTask(runtimeSwitch);
    return runtimeSwitch;
  }
  function syncProfileGated(): Promise<void> {
    return syncProfile(false, false, () => !isDeactivating && !mayTasksRun()).then(reg => {
      if (reg === 'deferred' && !isDeactivating) {
        return scheduleClientExtensionRefresh();
      }
      return undefined;
    });
  }
  function handleExtensionsChanged(): Promise<void> {
    if (isDeactivating) return Promise.resolve();
    clearCliResolverCache();
    const currentExtensionPaths = extensionPathsSnapshot();
    const extensionPathsChanged = currentExtensionPaths !== lastExtensionPaths;
    lastExtensionPaths = currentExtensionPaths;
    if (vscode.env.remoteName) {
      const { bundlePath, bundleVersion } = installedExtensionBundle();
      const diskDigest = readBundleDigest(bundlePath);
      const bundleChanged = Boolean(diskDigest && diskDigest !== servingBundle.digest);
      if (!bundleChanged) {
        if (extensionPathsChanged) return scheduleClientExtensionRefresh();
        return syncProfileGated();
      }
      runtimeSwitch = runtimeSwitch.then(async () => {
        if (isDeactivating) return;
        let waitNotified = false;
        const notifyWait = () => {
          if (waitNotified || isDeactivating) return;
          waitNotified = true;
          void vscode.window.showInformationMessage('A new CoAgent8 build is installed; it starts when the running CoAgent8 tasks finish.');
        };
        if (!(await waitForRunningTasksToFinish(notifyWait)) || isDeactivating) return;
        const latest = installedExtensionBundle();
        const latestDigest = readBundleDigest(latest.bundlePath);
        if (!latestDigest || latestDigest === servingBundle.digest) return;
        const immutableCopy = ensureStorageRuntimeCopy(latest.bundlePath, latestDigest) ?? latest.bundlePath;
        const { switched } = await syncProfileForSwitch(
          { bundlePath: immutableCopy, bundleVersion: latest.bundleVersion, digest: latestDigest },
          notifyWait,
          true,
        );
        if (!switched || isDeactivating) return;
        if (!(await waitForRunningTasksToFinish(notifyWait)) || isDeactivating) return;
        changed.fire();
      });
      trackTask(runtimeSwitch);
      return runtimeSwitch;
    }
    const { bundlePath, bundleVersion } = installedExtensionBundle();
    const diskDigest = readBundleDigest(bundlePath);
    if (!diskDigest || diskDigest === servingBundle.digest || isRefusedDigest(diskDigest, bundleVersion)) {
      if (extensionPathsChanged) return scheduleClientExtensionRefresh();
      return syncProfileGated();
    }
    runtimeSwitch = runtimeSwitch.then(async () => {
      if (isDeactivating) return;
      await runtimeInstall;
      if (isDeactivating) return;
      const beforeWait = installedExtensionBundle();
      const beforeWaitDigest = readBundleDigest(beforeWait.bundlePath);
      if (!beforeWaitDigest || beforeWaitDigest === servingBundle.digest || isRefusedDigest(beforeWaitDigest, beforeWait.bundleVersion)) {
        if (extensionPathsChanged) await applyClientExtensionRefresh();
        return;
      }
      let waitNotified = false;
      const notifyWait = () => {
        if (waitNotified || isDeactivating) return;
        waitNotified = true;
        void vscode.window.showInformationMessage('A new CoAgent8 build is installed; it starts when the running CoAgent8 tasks finish.');
      };
      if (!(await waitForRunningTasksToFinish(notifyWait)) || isDeactivating) return;
      const latest = installedExtensionBundle();
      const latestDigest = readBundleDigest(latest.bundlePath);
      if (!latestDigest || latestDigest === servingBundle.digest || isRefusedDigest(latestDigest, latest.bundleVersion)) return;

      let switchedVersion: string;
      let switchedDigest: string;
      let switchedPath: string;
      const sharedPointer = readSelectedPointer(latest.bundleVersion);
      if (sharedPointer && sharedPointer.digest === latestDigest) {
        // Another window already installed and selected this digest; switch this window without reinstalling.
        switchedVersion = sharedPointer.version;
        switchedDigest = sharedPointer.digest;
        switchedPath = immutableRuntimePath(sharedPointer.digest, latest.bundlePath);
        report({ runtimeSwitch: { version: switchedVersion, digest: switchedDigest, action: 'adopted' } });
      } else {
        const nodePath = vscode.workspace.getConfiguration('coagent8').get<string>('nodePath', 'node').trim();
        if (!nodePath) {
          report({ runtimeSwitchError: 'Configure coagent8.nodePath with a Node.js 24.15+ executable.' });
          return;
        }
        try {
          const res = await installAndSelectVerifiedRuntime({
            home: os.homedir(),
            runtimeSource: latest.bundlePath,
            version: latest.bundleVersion,
            replaceEqualVersion: true,
            nodePath,
            env: setupEnvironment(),
            cwd: os.homedir(),
          });
          if (res.cleanupWarning) report({ runtimeCleanupWarning: res.cleanupWarning });
          if (res.action === 'downgrade-blocked' || res.action === 'pinned-blocked') {
            refusedSwitch = { digest: latestDigest, pinKey: pointerPinKey(latest.bundleVersion), outcome: res.action };
            report({ runtimeSelection: res });
            return;
          }
          if (res.action === 'kept-incumbent' || (res.action === 'noop' && res.digest !== latestDigest)) {
            report({ runtimeSelection: res });
            return;
          }
          switchedVersion = res.version;
          switchedDigest = res.digest;
          switchedPath = res.runtimePath;
          report({ runtimeSwitch: { version: res.version, digest: res.digest, action: res.action } });
        } catch (error) {
          report({ runtimeSwitchError: redactDiagnostic(error instanceof Error ? error.message : 'Runtime switch failed.') });
          if (error instanceof Error && findNodeRefusal(error.message)) showLifecycleError(error);
          return;
        }
      }

      refusedSwitch = undefined;
      const { switched } = await syncProfileForSwitch(
        { bundlePath: switchedPath, bundleVersion: switchedVersion, digest: switchedDigest },
        notifyWait,
        true,
      );
      if (!switched || isDeactivating) return;
      // Re-check once more right before firing changed so a task started during syncProfile is not interrupted.
      if (!(await waitForRunningTasksToFinish(notifyWait)) || isDeactivating) return;
      changed.fire();
      void vscode.window.showInformationMessage(
        `CoAgent8 switched to the newly installed build ${switchedVersion} (${switchedDigest.slice(0, 8)}).`,
      );
    });
    trackTask(runtimeSwitch);
    return runtimeSwitch;
  }
  context.subscriptions.push(vscode.extensions.onDidChange(() => handleExtensionsChanged()));
  context.subscriptions.push(
    vscode.lm.registerMcpServerDefinitionProvider('coagent8', {
      onDidChangeMcpServerDefinitions: changed.event,
      provideMcpServerDefinitions() {
        if (profileRegistration === 'declined' || hasManualVscodeRegistration(storage, folders())) return [];
        const { command, env } = server();
        const bundlePath = servingBundlePath();
        return [
          new vscode.McpStdioServerDefinition(
            'CoAgent8',
            command,
            [bundlePath, 'mcp'],
            env,
            `${servingBundle.bundleVersion}#${servingBundle.digest ?? readBundleDigest(bundlePath) ?? ''}`,
          ),
        ];
      },
    }),
  );
  const profileMcpFile = path.join(path.dirname(path.dirname(context.globalStorageUri.fsPath)), 'mcp.json');
  const mcpFiles = [
    profileMcpFile,
    ...(vscode.workspace.workspaceFolders?.map(folder => path.join(folder.uri.fsPath, '.vscode', 'mcp.json')) ?? []),
  ];
  let manualRegistration = false;
  try {
    manualRegistration = hasManualVscodeRegistration(storage, folders());
  } catch (error) {
    showLifecycleError(error);
  }
  async function registrationChanged(): Promise<void> {
    const declined = profileRegistration === 'declined';
    // Another window may have written the file: its complete entry is kept, not rewritten in turn.
    await syncProfile(false, true);
    try {
      const registered = hasManualVscodeRegistration(storage, folders());
      if (registered || manualRegistration || declined !== (profileRegistration === 'declined')) {
        changed.fire();
      }
      manualRegistration = registered;
    } catch (error) {
      showLifecycleError(error);
    }
  }
  for (const file of new Set(mcpFiles)) {
    const watcher = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(path.dirname(file), path.basename(file)));
    context.subscriptions.push(
      watcher,
      watcher.onDidChange(registrationChanged),
      watcher.onDidCreate(registrationChanged),
      watcher.onDidDelete(registrationChanged),
    );
  }
  function showLifecycleError(error: unknown): void {
    if (isDeactivating) return;
    void vscode.window.showErrorMessage(
      `CoAgent8: ${redactDiagnostic(error instanceof Error ? error.message : 'MCP configuration refresh failed.')}`,
    );
  }
  /**
   * Activation synchronizes the entry and installs the runtime side by side, and both meet an
   * unsupported Node.js; it says that once. Every later action reports for itself.
   */
  let activationRefusal: string | undefined;
  function showActivationError(error: unknown): void {
    const refusal = error instanceof Error ? findNodeRefusal(error.message) : undefined;
    if (refusal && refusal === activationRefusal) return;
    activationRefusal = refusal ?? activationRefusal;
    showLifecycleError(error);
  }
  let output: vscode.OutputChannel | undefined;
  /**
   * Records evidence in the CoAgent8 Setup channel.
   * @param reveal - Shows the channel without taking focus; an open picker loses focus otherwise and closes.
   */
  function report(value: unknown, reveal = false): void {
    if (!output) {
      output = vscode.window.createOutputChannel('CoAgent8 Setup');
      context.subscriptions.push(output);
    }
    output.appendLine(redactDiagnostic(JSON.stringify(value, null, 2)));
    if (reveal) output.show(true);
  }
  /**
   * The bundled runtime, Node.js and environment for reading local state: CLI installations,
   * registrations and the model view. Works in any window; a multi-root window reads from the
   * home directory.
   */
  function localOptions() {
    const nodePath = vscode.workspace.getConfiguration('coagent8').get<string>('nodePath', 'node').trim();
    if (!nodePath) throw new Error('Configure coagent8.nodePath with a Node.js 24.15+ executable.');
    const folders = vscode.workspace.workspaceFolders ?? [];
    clearCliResolverCache();
    return {
      runtimeSource: context.asAbsolutePath('dist/index.cjs'),
      skillsSource: context.asAbsolutePath('skills'),
      nodePath,
      home: os.homedir(),
      cwd: folders.length === 1 ? folders[0].uri.fsPath : os.homedir(),
      env: setupEnvironment(),
      origin: EXTENSION_ORIGIN,
      version,
    };
  }
  /** {@link localOptions} for setup, which checks the CLIs and project-level entries in the one workspace folder. */
  function options() {
    if ((vscode.workspace.workspaceFolders ?? []).length > 1)
      throw new Error('Open the intended workspace folder in its own window and run this command again.');
    return localOptions();
  }
  /** The data of this extension's server and that of the command line clients, each directory once. */
  function agentDataDirs(): string[] {
    const named = [storage, process.env.coagent8_DIR || coagentRootForHome(os.homedir())];
    return [...new Map(named.map(dir => [canonicalPath(dir), path.resolve(dir)])).values()];
  }
  agentsView = createAgentsView({
    subscriptions: context.subscriptions,
    workspaceState: context.workspaceState,
    runtime() {
      const { nodePath, runtimeSource, env, cwd } = localOptions();
      return { nodePath, runtimeSource, env, cwd };
    },
    dataDirs: agentDataDirs,
    track: startTracked,
  });
  let lastStatus: SetupStatus[] = [];
  /** One readable state per CLI; the full evidence is written only through Show Details. */
  function describeState(result: SetupStatus): string {
    const cli = result.ready
      ? 'ready'
      : !result.installed
        ? result.action === 'blocked'
          ? 'blocked'
          : 'not installed'
        : result.compatibility !== 'supported'
          ? `${result.compatibility} controls`
          : `sign-in ${result.authentication}`;
    return `${result.client}: ${cli}${result.registered ? ', added to its chat' : ''}`;
  }
  /**
   * Runs the bounded CLI checks and logs one summary line.
   * @param trigger - The action that ran the check, shown in the log.
   */
  async function status(trigger: string, clients: SetupClient[] = [...SETUP_CLIENTS]): Promise<SetupStatus[]> {
    const results = await startTracked(() => setupClients({ ...options(), clients, statusOnly: true }));
    if (!output) {
      output = vscode.window.createOutputChannel('CoAgent8 Setup');
      context.subscriptions.push(output);
    }
    output.appendLine(`[${new Date().toTimeString().slice(0, 8)}] ${trigger} - ${results.map(describeState).join('; ')}`);
    lastStatus = results;
    await reconcileInstallRecord(clients);
    return results;
  }
  /** Vendor extensions installed in this window, which the extension API can report later. */
  const installedHere = new Set<string>();
  /**
   * Keeps the record of what CoAgent8 installed current: a standalone installer it opened counts
   * once its CLI is found, also after a window reload, and a vendor extension removed in the
   * meantime leaves it. A standalone CLI leaves it only after its removal through this menu.
   */
  async function reconcileInstallRecord(clients: SetupClient[]): Promise<void> {
    const record = readInstallRecord(location());
    const found = clients.filter(client => record.pendingClis?.includes(client) && standaloneFound(client, inventory(client)));
    if (found.length) {
      await startTracked(() => updateInstallList(location(), 'installedClis', found));
      await startTracked(() => updateInstallList(location(), 'pendingClis', [], found));
    }
    const gone = clients
      .map(client => VENDOR_EXTENSIONS[client].id)
      .filter(id => record.installedExtensions?.includes(id) && !installedHere.has(id) && !vscode.extensions.getExtension(id));
    if (gone.length) await startTracked(() => updateInstallList(location(), 'installedExtensions', [], gone));
  }
  function showDetails(value: unknown = lastStatus): void {
    report(value, true);
  }
  /** Shows home paths as `~`. */
  function shownPath(value: string, home: string): string {
    const relative = path.relative(home, value);
    return relative && !relative.startsWith('..') && !path.isAbsolute(relative) ? path.join('~', relative) : value;
  }
  /** What kind of installation a source is, without its path. */
  function sourceName(client: SetupClient, source: ClientSource): string {
    const vendor = VENDOR_EXTENSIONS[client];
    // The official agy installer places its binary in the same folder the Google extension downloads to.
    if (source.kind === 'vscode-extension' && client === 'agy')
      return vscode.extensions.getExtension(vendor.id) ? `${vendor.name} VS Code extension` : 'Standalone CLI';
    if (source.kind === 'vscode-extension') return `${vendor.name} VS Code extension`;
    return source.kind === 'npm' ? 'npm package' : 'Standalone CLI';
  }
  /** Where a source is installed, for its path where the kind alone is ambiguous. */
  function sourcePath(client: SetupClient, source: ClientSource, home: string): string | undefined {
    if (source.kind !== 'vscode-extension') return shownPath(source.executable, home);
    return client === 'agy' && !vscode.extensions.getExtension(VENDOR_EXTENSIONS.agy.id) ? ANTIGRAVITY_DOWNLOAD : undefined;
  }
  function describeSource(client: SetupClient, source: ClientSource, home: string): string {
    const where = sourcePath(client, source, home);
    return `${sourceName(client, source)}${where ? ` - ${where}` : ''}`;
  }
  /** Whether an installation is a standalone or npm one rather than the vendor extension's copy. */
  function standaloneOnly(client: SetupClient, source: ClientSource): boolean {
    return source.kind !== 'vscode-extension' || (client === 'agy' && !vscode.extensions.getExtension(VENDOR_EXTENSIONS.agy.id));
  }
  /** Whether a standalone or npm installation is present; agy's installer and the Google extension share one binary. */
  function standaloneFound(client: SetupClient, installations: ClientInstallation[]): boolean {
    return installations.some(item => standaloneOnly(client, item));
  }
  function inventory(client: SetupClient): ClientInstallation[] {
    const opts = localOptions();
    return listInstallations(client, opts.home, opts.env, opts.nodePath);
  }
  /** What the menus show for one CLI. */
  interface ClientView {
    status: SetupStatus;
    registration: RegistrationStatus;
    /** Every installation found, the one in use included. */
    installations: ClientInstallation[];
    /** The installation the runtime starts; absent when the CLI is not installed. */
    inUse?: ClientInstallation;
    /** `backends.<id>.executable`, when set. */
    configured?: { value: string; found: boolean };
  }
  function clientView(result: SetupStatus, registration: RegistrationStatus): ClientView {
    const client = result.client,
      opts = options();
    const installations = listInstallations(client, opts.home, opts.env, opts.nodePath);
    const configured = configuredExecutable(client, opts.home, opts.env, opts.nodePath);
    const cli = result.installed ? resolveSetupClient(client, opts.home, opts.env, opts.nodePath) : null;
    let inUse: ClientInstallation | undefined;
    if (cli) {
      const source = clientSource(client, cli, opts.home, opts.env);
      inUse = installations.find(item => item.kind === source.kind && item.executable === source.executable);
      // An environment override can name a file outside the folders searched.
      if (!inUse)
        installations.unshift((inUse = { ...source, file: source.kind === 'vscode-extension' ? cli.command : source.executable }));
    }
    return { status: result, registration, installations, inUse, configured };
  }
  /** The notice after Yes; without the environment broadcast, Explorer and its terminals see the change after a sign-out. */
  function pathAddedMessage(environmentNotified: boolean): string {
    return environmentNotified
      ? "CoAgent8 has been added to your user PATH. Open a new terminal to run 'coagent8'."
      : "CoAgent8 has been added to your user PATH. Open a new terminal to run 'coagent8'; if it is not found, sign out of Windows and back in.";
  }
  let pathOfferInFlight: Promise<void> | undefined;
  async function offerPathIntegration(): Promise<void> {
    if (vscode.env.remoteName || isDeactivating) return;
    if (pathOfferInFlight) return pathOfferInFlight;
    const task = (async () => {
      let claimed = false;
      const statePath = path.join(storage, 'setup-state.json');
      await trackTask(
        withFileLock(statePath, async () => {
          if (isDeactivating) return;
          const state = readSetupState(storage);
          if (state.pathPrompt !== undefined) return;
          state.pathPrompt = 'dismissed';
          fs.mkdirSync(path.dirname(statePath), { recursive: true });
          const tmp = `${statePath}.tmp.${randomUUID()}`;
          try {
            fs.writeFileSync(tmp, JSON.stringify(state, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
            fs.renameSync(tmp, statePath);
          } finally {
            try {
              fs.rmSync(tmp, { force: true });
            } catch {}
          }
          claimed = true;
        }),
      );
      if (!claimed || isDeactivating) return;

      const pathChoice = await vscode.window.showInformationMessage(
        "Add 'coagent8' to your user PATH so you can run it from any terminal?",
        'Yes',
        'No',
      );
      if (isDeactivating) return;
      await trackTask(
        (async () => {
          if (isDeactivating) return;
          if (pathChoice === 'Yes') {
            const nodePath = vscode.workspace.getConfiguration('coagent8').get<string>('nodePath', 'node').trim();
            try {
              if (!nodePath) throw new Error('Configure coagent8.nodePath with a Node.js 24.15+ executable.');
              const res = await enablePathIntegration(
                {
                  home: os.homedir(),
                  storage,
                  installation: path.dirname(context.extensionPath),
                  bundle: context.asAbsolutePath('dist/index.cjs'),
                  nodePath,
                  version,
                  env: setupEnvironment(),
                  cwd: os.homedir(),
                },
                activePathAdapter(),
              );
              if (isDeactivating) return;
              if (res.action === 'enabled') {
                if (res.cleanupWarning) report({ pathCleanupWarning: res.cleanupWarning });
                await startTracked(() => updateSetupState(storage, { pathPrompt: 'accepted' }));
                if (!isDeactivating) void vscode.window.showInformationMessage(pathAddedMessage(res.environmentNotified));
              }
            } catch (err) {
              if (!isDeactivating) {
                const msg = redactDiagnostic(err instanceof Error ? err.message : String(err));
                void vscode.window.showErrorMessage(`Failed to add CoAgent8 to PATH: ${msg}`);
              }
            }
          } else if (pathChoice === 'No') {
            await startTracked(() => updateSetupState(storage, { pathPrompt: 'declined' }));
          } else {
            await startTracked(() => updateSetupState(storage, { pathPrompt: 'dismissed' }));
          }
        })(),
      );
    })();
    pathOfferInFlight = task.finally(() => {
      pathOfferInFlight = undefined;
    });
    return pathOfferInFlight;
  }
  /**
   * Shows the one closing notice for registration changes.
   * @param added - Setup results of the CLIs that should have CoAgent8 in their chat.
   * @param removed - Cleanup results of the CLIs whose CoAgent8 entry should be gone.
   * @remarks Vendor chat extensions load MCP servers only when they start, so a change
   * for a CLI whose extension is installed offers **Restart Extensions**.
   */
  async function announce(
    added: SetupStatus[],
    removed: { client: SetupClient; action: string; message: string }[],
    details: unknown,
  ): Promise<void> {
    const installed = added.filter(result => result.action === 'installed').map(result => result.client);
    const updated = added.filter(result => result.action === 'updated').map(result => result.client);
    const gone = removed.filter(result => result.action === 'removed').map(result => result.client);
    const failed = [
      ...added.filter(result => !installed.includes(result.client) && !updated.includes(result.client)),
      ...removed.filter(result => result.action !== 'removed'),
    ];
    const changed = [...installed, ...updated, ...gone];
    const jobHelperWarning = added.find(result => result.jobHelperWarning)?.jobHelperWarning;
    const restart = changed.some(client => vscode.extensions.getExtension(VENDOR_EXTENSIONS[client].id) !== undefined);
    const message = [
      // First, so that a shortened notice still shows that turns will not run.
      jobHelperWarning ?? '',
      installed.length ? `CoAgent8 added to the chats of ${labels(installed)}.` : '',
      updated.length ? `CoAgent8 updated in the chats of ${labels(updated)}.` : '',
      gone.length ? `CoAgent8 removed from the chats of ${labels(gone)}.` : '',
      failed.length ? `Not changed: ${failed.map(result => `${LABELS[result.client]} - ${result.message}`).join(' ')}` : '',
      !changed.length
        ? ''
        : restart
          ? 'Restart extensions so their VS Code chats load it; new terminal sessions have it already.'
          : 'New terminal sessions have it.',
    ]
      .filter(Boolean)
      .join(' ');
    const actions = [...(restart ? ['Restart Extensions'] : []), 'Show Details'];
    const choice =
      failed.length || jobHelperWarning
        ? await vscode.window.showWarningMessage(message, ...actions)
        : await vscode.window.showInformationMessage(message, ...actions);
    if (choice === 'Restart Extensions') await vscode.commands.executeCommand('workbench.action.restartExtensionHost');
    else if (choice === 'Show Details') showDetails(details);
  }
  /**
   * Adds CoAgent8 to the chats of the given CLIs or updates it there, and announces the outcome
   * without waiting for it: a notice moved to the notification center never answers.
   */
  async function connect(clients: SetupClient[]): Promise<void> {
    const added = await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: 'Updating CoAgent8 in CLI chats...' },
      () => startTracked(() => setupClients({ ...options(), clients })),
    );
    report({ added });
    void announce(added, [], { added }).catch(showLifecycleError);
    if (added.some(r => r.action === 'installed' || r.action === 'updated')) {
      void offerPathIntegration().catch(showLifecycleError);
    }
  }
  /** Removes the entries CoAgent8 wrote from the chats of the given CLIs; manual entries stay. */
  async function disconnect(clients: SetupClient[]): Promise<{ client: SetupClient; action: string; message: string }[]> {
    const opts = options();
    // The preview is applied at once: choosing the action was the confirmation.
    const preview = await startTracked(() => cleanupClients({ home: opts.home, env: opts.env, clients, actor: EXTENSION_ORIGIN }));
    const removed = (
      await startTracked(() => cleanupClients({ home: opts.home, env: opts.env, clients, actor: EXTENSION_ORIGIN, apply: preview.token }))
    ).results;
    report({ removed });
    return removed;
  }
  /**
   * Opens a single-choice picker at once and fills it when its bounded checks finish.
   * @param load - Runs the checks and returns the items; the title-bar Check Again button runs it again.
   * @param back - Adds the title-bar Back button.
   * @param shown - The placeholder while checking, the evidence Show Details writes (default: the last CLI status) and the step of a multi-step flow.
   * @returns The accepted item, `back`, or undefined when the picker was dismissed.
   */
  async function pick<T extends vscode.QuickPickItem>(
    title: string,
    load: (trigger: string) => Promise<{ items: T[]; placeholder: string; title?: string }>,
    back = false,
    shown: { busy?: string; details?: () => unknown; step?: [number, number] } = {},
  ): Promise<T | 'back' | undefined> {
    const picker = vscode.window.createQuickPick<T>();
    [picker.step, picker.totalSteps] = shown.step ?? [undefined, undefined];
    const again: vscode.QuickInputButton = { iconPath: new vscode.ThemeIcon('refresh'), tooltip: 'Check Again' };
    const details: vscode.QuickInputButton = { iconPath: new vscode.ThemeIcon('output'), tooltip: 'Show Details' };
    picker.title = title;
    // Notifications and terminals opened by earlier actions must not dismiss the choice.
    picker.ignoreFocusOut = true;
    picker.matchOnDescription = true;
    picker.buttons = [...(back ? [vscode.QuickInputButtons.Back] : []), again, details];
    let hidden = false;
    let result: T | 'back' | undefined;
    const closed = new Promise<void>(resolve => {
      picker.onDidAccept(() => {
        result = picker.selectedItems[0];
        if (result) resolve();
      });
      picker.onDidHide(() => {
        hidden = true;
        resolve();
      });
    });
    function checking(): void {
      picker.placeholder = shown.busy ?? 'Checking installed CLIs...';
      picker.busy = true;
      picker.enabled = false;
    }
    async function fill(trigger: string): Promise<void> {
      checking();
      const loaded = await load(trigger);
      if (hidden) return;
      picker.items = loaded.items;
      if (loaded.title) picker.title = loaded.title;
      picker.placeholder = loaded.placeholder;
      picker.busy = false;
      picker.enabled = true;
    }
    const failed = (error: unknown) => {
      picker.hide();
      if (!isDeactivating)
        void vscode.window.showErrorMessage(
          `CoAgent8 setup: ${redactDiagnostic(error instanceof Error ? error.message : 'Check failed.')}`,
        );
    };
    picker.onDidTriggerButton(button => {
      if (button === vscode.QuickInputButtons.Back) {
        result = 'back';
        picker.hide();
      } else if (button === details) showDetails(shown.details?.());
      else void fill(`${title} (Check Again)`).catch(failed);
    });
    // The picker appears busy before the checks start.
    checking();
    picker.show();
    try {
      await fill(title);
      await closed;
      return result;
    } finally {
      picker.dispose();
    }
  }
  /** Reports a CLI that did not appear in time; the user's installation itself may still finish. */
  async function waited(client: SetupClient, found: boolean): Promise<boolean> {
    if (!found) {
      await vscode.window.showWarningMessage(
        client === 'agy'
          ? `${LABELS[client]} is not available yet. Open the Antigravity view once so the extension starts its backend and downloads the CLI, then run CoAgent8: Manage Coding CLIs again.`
          : `${LABELS[client]} is not available yet. If the extension is not visible, reload the window, then run CoAgent8: Manage Coding CLIs again.`,
      );
    }
    return found;
  }
  /** Installs the vendor extension for a CLI and waits until its copy is found. */
  async function installVendorExtension(client: SetupClient): Promise<boolean> {
    const vendor = VENDOR_EXTENSIONS[client];
    const preinstalled = vscode.extensions.getExtension(vendor.id) !== undefined;
    // Machine-scoped: the CLI and its sign-in belong to this machine, and VS Code then installs
    // without asking whether Settings Sync should copy it to other devices (owner decision 2026-10-11).
    await vscode.commands.executeCommand('workbench.extensions.installExtension', vendor.id, { donotSync: true });
    // The command returns once the extension is installed (a cancellation throws); the
    // extension API can report it later, so it is not consulted here. Only an extension
    // this action added may later be offered for removal.
    if (!preinstalled) {
      installedHere.add(vendor.id);
      await startTracked(() => updateInstallList(location(), 'installedExtensions', [vendor.id]));
    }
    return waited(
      client,
      await waitForCli(`Waiting for ${LABELS[client]} from the ${vendor.name} extension...`, () =>
        inventory(client).some(item => item.kind === 'vscode-extension'),
      ),
    );
  }
  /**
   * Selects an installation that was just added when the CLI uses another one, after asking.
   * One that this window cannot otherwise start, such as a standalone CLI outside the PATH
   * this window inherited, is selected without asking.
   */
  async function offerUse(client: SetupClient, added: ClientInstallation): Promise<void> {
    const opts = options();
    clearCliResolverCache();
    const cli = resolveSetupClient(client, opts.home, opts.env, opts.nodePath);
    const current = cli ? clientSource(client, cli, opts.home, opts.env) : undefined;
    if (current && current.kind === added.kind && current.executable === added.executable) return;
    if (current) {
      const choice = await vscode.window.showInformationMessage(
        `${LABELS[client]} still uses ${describeSource(client, current, opts.home)}. Use ${describeSource(client, added, opts.home)} instead?`,
        'Use It',
        'Keep Current',
      );
      if (choice !== 'Use It') return;
    }
    // The runtime, VS Code chat and the CLI chats read this file on their next turn.
    await startTracked(() => setBackendExecutable(SETUP_PROVIDERS[client], added.executable, configurationFile()));
    clearCliResolverCache();
  }
  function register(name: string, action: () => Promise<void>, allowRemote = false): void {
    context.subscriptions.push(
      vscode.commands.registerCommand(name, async () => {
        if (!allowRemote && vscode.env.remoteName) {
          await vscode.window.showWarningMessage(
            'CoAgent8 commands are not available in a remote window. In a terminal on the remote machine, run npx -y coagent8 status (or setup, repair, skills, cleanup).',
          );
          return;
        }
        if (isDeactivating) return;
        try {
          await action();
        } catch (error) {
          if (!isDeactivating)
            await vscode.window.showErrorMessage(
              `CoAgent8 setup: ${redactDiagnostic(error instanceof Error ? error.message : 'Action failed or was cancelled; retry.')}`,
            );
        }
      }),
    );
  }
  register('coagent8.openSettings', async () => {
    await vscode.commands.executeCommand('workbench.action.openSettings', `@ext:${EXTENSION_ID}`);
  });
  register(
    'coagent8.openBugReport',
    async () => {
      await vscode.env.openExternal(vscode.Uri.parse(GITHUB_BUG_REPORT_TEMPLATE_URL));
    },
    true,
  );
  register('coagent8.manageMcpServers', async () => {
    if (profileRegistration === 'declined') {
      const choice = await vscode.window.showInformationMessage(
        'CoAgent8 was removed from your MCP servers. Add it again?',
        'Add CoAgent8',
      );
      if (choice === 'Add CoAgent8') {
        await syncProfile(true);
        changed.fire();
      }
    }
    await vscode.commands.executeCommand('workbench.mcp.listServer');
  });
  register('coagent8.addPath', async () => {
    const choice = await vscode.window.showInformationMessage(
      "Add 'coagent8' to your user PATH so you can run it from any terminal?",
      'Yes',
      'No',
    );
    if (isDeactivating) return;
    if (choice !== 'Yes') {
      if (choice === 'No') await startTracked(() => updateSetupState(storage, { pathPrompt: 'declined' }));
      return;
    }
    const nodePath = vscode.workspace.getConfiguration('coagent8').get<string>('nodePath', 'node').trim();
    try {
      if (!nodePath) throw new Error('Configure coagent8.nodePath with a Node.js 24.15+ executable.');
      const res = await trackTask(
        enablePathIntegration(
          {
            home: os.homedir(),
            storage,
            installation: path.dirname(context.extensionPath),
            bundle: context.asAbsolutePath('dist/index.cjs'),
            nodePath,
            version,
            env: setupEnvironment(),
            cwd: os.homedir(),
          },
          activePathAdapter(),
        ),
      );
      if (isDeactivating) return;
      if (res.action === 'enabled') {
        if (res.cleanupWarning) report({ pathCleanupWarning: res.cleanupWarning });
        await startTracked(() => updateSetupState(storage, { pathPrompt: 'accepted' }));
        if (!isDeactivating) void vscode.window.showInformationMessage(pathAddedMessage(res.environmentNotified));
      } else {
        if (!isDeactivating) void vscode.window.showInformationMessage('PATH integration is currently supported on Windows.');
      }
    } catch (err) {
      if (!isDeactivating) {
        const msg = redactDiagnostic(err instanceof Error ? err.message : String(err));
        void vscode.window.showErrorMessage(`Failed to add CoAgent8 to PATH: ${msg}`);
      }
    }
  });
  register('coagent8.removePath', async () => {
    const choice = await vscode.window.showInformationMessage("Remove 'coagent8' from your user PATH?", 'Remove', 'Cancel');
    if (isDeactivating || choice !== 'Remove') return;
    const res = await trackTask(
      disablePathIntegration(
        {
          home: os.homedir(),
          storage,
          installation: path.dirname(context.extensionPath),
          bundle: context.asAbsolutePath('dist/index.cjs'),
        },
        activePathAdapter(),
      ),
    );
    if (isDeactivating) return;
    if (res.action === 'removed') {
      void vscode.window.showInformationMessage(
        res.environmentNotified === false
          ? 'CoAgent8 has been removed from your user PATH. Terminals opened before signing out of Windows may still list it.'
          : 'CoAgent8 has been removed from your user PATH.',
      );
    } else if (res.action === 'preserved') {
      void vscode.window.showInformationMessage(res.message ? `CoAgent8 PATH integration: ${res.message}` : 'PATH integration preserved.');
    } else if (res.action === 'blocked') {
      void vscode.window.showWarningMessage(
        `CoAgent8 could not remove its PATH entry and kept it: ${redactDiagnostic(res.message ?? 'removal failed').replace(/\.$/, '')}. Run CoAgent8: Remove from PATH again.`,
      );
    } else {
      void vscode.window.showInformationMessage('No active CoAgent8 PATH integration was found.');
    }
  });
  /**
   * Opens a picker whose items are known, with an optional Back button in its title bar.
   * @param many - Lets several items be selected; items marked `picked` start selected, which
   * `createQuickPick` honors only through `selectedItems`.
   * @param step - The step of a multi-step flow and its total, shown in the title.
   * @returns The accepted items, `back`, or undefined when the picker was dismissed.
   */
  async function choose<T extends vscode.QuickPickItem>(options: {
    title: string;
    placeholder: string;
    items: T[];
    back?: boolean;
    many?: boolean;
    step?: [number, number];
  }): Promise<readonly T[] | 'back' | undefined> {
    const picker = vscode.window.createQuickPick<T>();
    picker.title = options.title;
    [picker.step, picker.totalSteps] = options.step ?? [undefined, undefined];
    picker.placeholder = options.placeholder;
    picker.ignoreFocusOut = true;
    picker.canSelectMany = options.many ?? false;
    picker.items = options.items;
    if (options.many) picker.selectedItems = options.items.filter(item => item.picked);
    if (options.back) picker.buttons = [vscode.QuickInputButtons.Back];
    try {
      return await new Promise<readonly T[] | 'back' | undefined>(resolve => {
        picker.onDidAccept(() => {
          if (options.many || picker.selectedItems.length) resolve(picker.selectedItems);
        });
        picker.onDidTriggerButton(button => {
          if (button === vscode.QuickInputButtons.Back) resolve('back');
        });
        picker.onDidHide(() => resolve(undefined));
        picker.show();
      });
    } finally {
      picker.dispose();
    }
  }
  /** A client's packages in one line, such as `5 enabled - 1 disabled - 1 update available`. */
  function skillSummary(skills: ManagedSkill[], removableCount = 0): string {
    const count = (state: ManagedSkill['state']) => skills.filter(item => item.state === state).length;
    const updates = skills.filter(item => item.updateAvailable).length;
    return [
      `${count('enabled')} enabled`,
      count('disabled') ? `${count('disabled')} disabled` : '',
      count('absent') ? `${count('absent')} not installed` : '',
      updates ? `${updates} update${updates > 1 ? 's' : ''} available` : '',
      removableCount ? `${removableCount} removed from catalog` : '',
      count('conflict') ? `${count('conflict')} changed outside CoAgent8` : '',
    ]
      .filter(Boolean)
      .join(' - ');
  }
  /** The packages each action can change; an action without any is not offered. */
  const SKILL_ACTIONS = [
    {
      label: '$(cloud-download) Install / Update',
      action: 'install' as const,
      count: 'to install or update',
      applies: (item: ManagedSkill) => item.state === 'absent' || item.state === 'conflict' || item.updateAvailable,
    },
    { label: '$(eye) Enable', action: 'enable' as const, count: 'disabled', applies: (item: ManagedSkill) => item.state === 'disabled' },
    {
      label: '$(eye-closed) Disable',
      action: 'disable' as const,
      count: 'enabled',
      applies: (item: ManagedSkill) => item.state === 'enabled',
    },
    {
      label: '$(trash) Uninstall',
      action: 'uninstall' as const,
      count: 'installed',
      applies: (item: ManagedSkill) => item.state !== 'absent',
    },
  ];
  /** A package's state as a short description. */
  function skillState(item: ManagedSkill): string {
    const state = item.state === 'absent' ? 'not installed' : item.state === 'conflict' ? 'changed outside CoAgent8' : item.state;
    return `${state}${item.updateAvailable ? ' - update available' : ''}`;
  }
  const separator = <T extends vscode.QuickPickItem>(label: string): T => ({ label, kind: vscode.QuickPickItemKind.Separator }) as T;
  const skillOptionsFor = (client: SetupClient) => ({
    client,
    home: os.homedir(),
    env: setupEnvironment(),
    skillsSource: context.asAbsolutePath('skills'),
    origin: EXTENSION_ORIGIN,
  });
  /** Hash of sorted bundled skill names and digests so activation offers an update once per catalog change. */
  function skillCatalogFingerprint(): string {
    const catalog = readSkillCatalog(context.asAbsolutePath('skills'));
    const entries = catalog.map(pkg => [pkg.name, pkg.digest]).sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
    return createHash('sha256').update(JSON.stringify(entries)).digest('hex');
  }
  type ClientSkillInspection = { client: SetupClient; result: SkillManagementResult } | { client: SetupClient; error: string };
  async function inspectAllClientSkills(clients: readonly SetupClient[] = SETUP_CLIENTS): Promise<ClientSkillInspection[]> {
    return Promise.all(
      clients.map(async (client): Promise<ClientSkillInspection> => {
        try {
          const result = await startTracked(() => manageSkills(skillOptionsFor(client)));
          return { client, result };
        } catch (error) {
          return {
            client,
            error: redactDiagnostic(error instanceof Error ? error.message : 'Skill inspection failed.'),
          };
        }
      }),
    );
  }
  const updateCountOf = (result: SkillManagementResult): number =>
    result.skills.filter(item => item.state !== 'conflict' && item.updateAvailable).length + result.removable.length;
  /** Compares confirmed per-root overwrite expectations against fresh observations and names any changed root. */
  function findChangedRoots(overwrite: SkillOverwrite[], observations: SkillOverwrite[]): string[] {
    const changed: string[] = [];
    for (const expected of overwrite) {
      const seen = observations.find(item => item.name === expected.name);
      if (!seen || seen.enabled !== expected.enabled) changed.push(`${expected.name} (enabled)`);
      if (!seen || seen.disabled !== expected.disabled) changed.push(`${expected.name} (disabled)`);
    }
    return changed;
  }
  /** Preserved copies affected by a catalog update (selected conflicts with a digest difference and edited dropped packages). */
  function affectedPreservedOf(result: SkillManagementResult): PreservedSkill[] {
    const updatedConflictNames = new Set(
      result.skills
        .filter(item => item.state === 'conflict' && item.updateAvailable && result.selection.installed.includes(item.name))
        .map(item => item.name),
    );
    const copies = preservedCopiesOf(result, updatedConflictNames);
    for (const dropped of result.preserved ?? []) {
      if (!copies.some(entry => entry.name === dropped.name && entry.location === dropped.location)) {
        copies.push(dropped);
      }
    }
    return copies;
  }
  type AnnotatedPreservedSkill = PreservedSkill & { foreign?: boolean };
  /** Lists each preserved copy by package name and root (`enabled` or `disabled`), marking foreign directories. */
  function preservedCopiesOf(result: SkillManagementResult, names?: Set<string>): AnnotatedPreservedSkill[] {
    const copies: AnnotatedPreservedSkill[] = [];
    const seen = new Set<string>();
    const isForeign = (name: string, location: 'enabled' | 'disabled') => {
      const obs = result.observations.find(entry => entry.name === name);
      return obs ? obs[location] === 'foreign' : false;
    };
    const add = (entry: AnnotatedPreservedSkill) => {
      if (names && !names.has(entry.name)) return;
      const key = `${entry.name}:${entry.location}`;
      if (seen.has(key)) return;
      seen.add(key);
      copies.push({ ...entry, ...(entry.foreign || isForeign(entry.name, entry.location) ? { foreign: true } : {}) });
    };
    for (const entry of result.preserved ?? []) add(entry);
    for (const item of result.skills) {
      if (item.state !== 'conflict') continue;
      const obs = result.observations.find(entry => entry.name === item.name);
      if (obs) {
        if (obs.enabled !== 'absent')
          add({ name: item.name, location: 'enabled', message: item.message, foreign: obs.enabled === 'foreign' });
        if (obs.disabled !== 'absent')
          add({ name: item.name, location: 'disabled', message: item.message, foreign: obs.disabled === 'foreign' });
      } else {
        add({ name: item.name, location: 'enabled', message: item.message });
      }
    }
    return copies;
  }
  const formatPreservedCopies = (entries: AnnotatedPreservedSkill[]) =>
    entries
      .map(entry =>
        entry.foreign
          ? `${entry.name} (${entry.location}) has other files or a link; remove or fix by hand to reinstall`
          : `${entry.name} (${entry.location})`,
      )
      .join(', ');
  interface BulkSkillOutcome {
    succeeded: { client: SetupClient; count: number; result: SkillManagementResult }[];
    preserved: { client: SetupClient; copies: AnnotatedPreservedSkill[] }[];
    failed: { client: SetupClient; error: string }[];
    skipped: SkillManagementResult[];
  }
  /** Reports one summary notification across clients after Update all or Reinstall all. */
  function announceBulkSkillsResult(mode: 'update' | 'reinstall', outcome: BulkSkillOutcome): void {
    const details = {
      mode,
      updated: outcome.succeeded.map(entry => ({ client: entry.client, count: entry.count, result: entry.result })),
      preserved: outcome.preserved,
      failed: outcome.failed,
      skipped: outcome.skipped,
    };
    report(details);
    if (isDeactivating) return;
    const verb = mode === 'update' ? 'Updated' : 'Reinstalled';
    const parts: string[] = [];
    if (outcome.succeeded.length) {
      parts.push(`${verb} CoAgent8 skills for ${outcome.succeeded.map(entry => `${LABELS[entry.client]} (${entry.count})`).join(', ')}.`);
    }
    if (outcome.preserved.length) {
      parts.push(
        `Left alone because changed outside CoAgent8: ${outcome.preserved
          .map(entry => `${LABELS[entry.client]} (${formatPreservedCopies(entry.copies)})`)
          .join('; ')}.`,
      );
    }
    if (outcome.failed.length) {
      parts.push(`Failed for ${outcome.failed.map(entry => `${LABELS[entry.client]} (${entry.error})`).join('; ')}.`);
    }
    if (!parts.length) {
      parts.push('CoAgent8 skills are already up to date.');
    } else if (outcome.succeeded.length) {
      parts.push('Start a new chat to refresh its skills.');
    }
    const message = parts.join(' ');
    const notice =
      outcome.failed.length || outcome.preserved.length
        ? vscode.window.showWarningMessage(message, 'Show Details')
        : vscode.window.showInformationMessage(message, 'Show Details');
    void notice.then(choice => {
      if (!isDeactivating && choice === 'Show Details') showDetails(details);
    });
  }
  const isSameSelection = (a: SkillManagementResult['selection'], b: SkillManagementResult['selection']) =>
    JSON.stringify({ installed: [...a.installed].sort(), disabled: [...a.disabled].sort() }) ===
    JSON.stringify({ installed: [...b.installed].sort(), disabled: [...b.disabled].sort() });
  const isSkillPreviewChanged = (error: unknown) => error instanceof Error && /Skill preview changed/.test(error.message);
  /** Applies each client's current skill selection unchanged to refresh outdated non-conflict packages and catalog removals. */
  async function updateAllSkills(expectedSelections?: Partial<Record<SetupClient, SkillManagementResult['selection']>>): Promise<void> {
    const outcome: BulkSkillOutcome = { succeeded: [], preserved: [], failed: [], skipped: [] };
    for (const client of SETUP_CLIENTS) {
      const skillOptions = skillOptionsFor(client);
      try {
        const current = await startTracked(() => manageSkills(skillOptions));
        const expected = expectedSelections?.[client] ?? current.selection;
        if (!isSameSelection(expected, current.selection)) {
          throw new Error('Skill selection changed; run it again.');
        }
        const outdatedCount = updateCountOf(current);
        if (!outdatedCount) {
          outcome.skipped.push(current);
          const copies = preservedCopiesOf(current);
          if (copies.length) outcome.preserved.push({ client, copies });
          continue;
        }
        const previewAndApply = async (selection: SkillManagementResult['selection']) => {
          const preview = await startTracked(() => manageSkills({ ...skillOptions, selection, expectedSelection: expected }));
          return startTracked(() => manageSkills({ ...skillOptions, selection, expectedSelection: expected, apply: preview.token }));
        };
        let appliedCount = outdatedCount;
        let result: SkillManagementResult;
        try {
          result = await previewAndApply(current.selection);
        } catch (applyError) {
          if (!isSkillPreviewChanged(applyError)) throw applyError;
          // Another VS Code window may have updated skills between preview and apply; re-inspect once before failing.
          const fresh = await startTracked(() => manageSkills(skillOptions));
          if (!isSameSelection(expected, fresh.selection)) {
            throw new Error('Skill selection changed; run it again.');
          }
          const freshOutdated = updateCountOf(fresh);
          if (!freshOutdated) {
            outcome.skipped.push(fresh);
            const copies = preservedCopiesOf(fresh);
            if (copies.length) outcome.preserved.push({ client, copies });
            continue;
          }
          appliedCount = freshOutdated;
          result = await previewAndApply(fresh.selection);
        }
        outcome.succeeded.push({ client, count: appliedCount, result });
        const copies = preservedCopiesOf(result);
        if (copies.length) outcome.preserved.push({ client, copies });
      } catch (error) {
        outcome.failed.push({
          client,
          error: redactDiagnostic(error instanceof Error ? error.message : 'Skill update failed.'),
        });
      }
    }
    announceBulkSkillsResult('update', outcome);
  }
  /** Rewrites every installed non-foreign CoAgent8 package across clients after modal confirmation for edited copies. */
  async function reinstallAllSkills(expectedSelections?: Partial<Record<SetupClient, SkillManagementResult['selection']>>): Promise<void> {
    const outcome: BulkSkillOutcome = { succeeded: [], preserved: [], failed: [], skipped: [] };
    const targets: {
      client: SetupClient;
      status: SkillManagementResult;
      overwriteNames: string[];
      conflictCopies: AnnotatedPreservedSkill[];
    }[] = [];
    const hasForeignRoot = (status: SkillManagementResult, name: string) => {
      const obs = status.observations.find(item => item.name === name);
      return obs ? obs.enabled === 'foreign' || obs.disabled === 'foreign' : false;
    };
    for (const client of SETUP_CLIENTS) {
      const skillOptions = skillOptionsFor(client);
      try {
        const current = await startTracked(() => manageSkills(skillOptions));
        const expected = expectedSelections?.[client];
        if (expected && !isSameSelection(expected, current.selection)) {
          throw new Error('Skill selection changed; run it again.');
        }
        const overwriteNames = current.selection.installed.filter(name => !hasForeignRoot(current, name));
        if (!overwriteNames.length) {
          outcome.skipped.push(current);
          const copies = preservedCopiesOf(current);
          if (copies.length) outcome.preserved.push({ client, copies });
          continue;
        }
        const overwriteSet = new Set(overwriteNames);
        const conflictCopies = preservedCopiesOf(current, overwriteSet);
        targets.push({ client, status: current, overwriteNames, conflictCopies });
      } catch (error) {
        outcome.failed.push({
          client,
          error: redactDiagnostic(error instanceof Error ? error.message : 'Skill inspection failed.'),
        });
      }
    }
    const conflicted = targets.filter(entry => entry.conflictCopies.length > 0);
    if (conflicted.length) {
      const conflictList = conflicted.map(entry => `${LABELS[entry.client]}: ${formatPreservedCopies(entry.conflictCopies)}`).join('; ');
      const choice = await vscode.window.showWarningMessage(
        `Overwrite packages changed outside CoAgent8 (${conflictList}) and reinstall all CoAgent8 skills?`,
        {
          modal: true,
          detail: `These packages changed outside CoAgent8 will be overwritten: ${conflictList}. Unchanged packages stay in their enabled or disabled location.`,
        },
        'Overwrite and Reinstall',
      );
      if (choice !== 'Overwrite and Reinstall' || isDeactivating) return;
    }
    for (const entry of targets) {
      const skillOptions = skillOptionsFor(entry.client);
      const overwrite: SkillOverwrite[] = entry.overwriteNames.map(name => {
        const obs = entry.status.observations.find(item => item.name === name);
        if (!obs) throw new Error(`Missing observation for ${name}.`);
        return obs;
      });
      try {
        const previewAndApplyReinstall = async () => {
          const preview = await startTracked(() =>
            manageSkills({
              ...skillOptions,
              selection: entry.status.selection,
              expectedSelection: entry.status.selection,
              overwrite,
            }),
          );
          // Verify every targeted package's enabled and disabled roots match what the user confirmed.
          const changedRoots = findChangedRoots(overwrite, preview.observations);
          if (changedRoots.length) {
            throw new Error(`Changed after confirmation: ${changedRoots.join(', ')}; run Reinstall all again.`);
          }
          return startTracked(() =>
            manageSkills({
              ...skillOptions,
              selection: entry.status.selection,
              expectedSelection: entry.status.selection,
              overwrite,
              apply: preview.token,
            }),
          );
        };
        let result: SkillManagementResult;
        try {
          result = await previewAndApplyReinstall();
        } catch (applyError) {
          if (!isSkillPreviewChanged(applyError)) throw applyError;
          // Re-inspect once when another window changes state between preview and apply.
          const fresh = await startTracked(() => manageSkills(skillOptions));
          if (!isSameSelection(entry.status.selection, fresh.selection)) {
            throw new Error('Skill selection changed; run it again.');
          }
          const changedBetween = findChangedRoots(overwrite, fresh.observations);
          if (changedBetween.length) {
            const allTargetsCurrent =
              fresh.removable.length === 0 &&
              entry.overwriteNames.every(name => {
                const item = fresh.skills.find(skill => skill.name === name);
                return Boolean(item && item.state === item.desired && !item.updateAvailable);
              });
            if (allTargetsCurrent) {
              outcome.skipped.push(fresh);
              const remainingCopies = preservedCopiesOf(fresh);
              if (remainingCopies.length) outcome.preserved.push({ client: entry.client, copies: remainingCopies });
              continue;
            }
            throw new Error(`Changed after confirmation: ${changedBetween.join(', ')}; run Reinstall all again.`);
          }
          result = await previewAndApplyReinstall();
        }
        outcome.succeeded.push({ client: entry.client, count: overwrite.length, result });
        const remainingCopies = preservedCopiesOf(result);
        if (remainingCopies.length) outcome.preserved.push({ client: entry.client, copies: remainingCopies });
      } catch (error) {
        outcome.failed.push({
          client: entry.client,
          error: redactDiagnostic(error instanceof Error ? error.message : 'Skill reinstall failed.'),
        });
      }
    }
    announceBulkSkillsResult('reinstall', outcome);
  }
  /**
   * Chooses an action, then packages, for one client's skills; Back returns one step.
   * @param chosenClient - The client was chosen in a step of this flow, which counts as its first.
   * @returns `back` when the user went back from the first step.
   */
  async function manageSkillsOf(client: SetupClient, chosenClient = false): Promise<'back' | void> {
    const first = chosenClient ? 2 : 1,
      total = first + 1;
    const skillOptions = skillOptionsFor(client);
    for (;;) {
      const current = await startTracked(() => manageSkills(skillOptions));
      const actions = SKILL_ACTIONS.filter(entry => current.skills.some(entry.applies));
      const chosen = await choose({
        title: `${LABELS[client]} Skills`,
        placeholder: skillSummary(current.skills),
        back: true,
        step: [first, total],
        items: actions.map(entry => ({
          label: entry.label,
          action: entry.action,
          description: `${current.skills.filter(entry.applies).length} ${entry.count}`,
        })),
      });
      if (chosen === 'back') return 'back';
      if (!chosen) return;
      const action = SKILL_ACTIONS.find(entry => entry.action === chosen[0].action)!;
      const candidates = current.skills.filter(action.applies);
      const packages = await choose({
        title: `${action.label.replace(/^\$\([^)]+\) /, '')}: ${LABELS[client]} Skills`,
        many: true,
        back: true,
        step: [total, total],
        placeholder: `Packages in ${redactDiagnostic(action.action === 'enable' ? current.disabledRoot : current.root)}; other tools reading it see the change`,
        items: candidates.map(item => ({ label: item.name, name: item.name, description: skillState(item), picked: true })),
      });
      if (packages === 'back') continue;
      if (!packages?.length) return;
      const selection = skillSelectionForAction(
        current.selection,
        packages.map(item => item.name),
        action.action,
      );
      const preview = await startTracked(() => manageSkills({ ...skillOptions, selection }));
      const result = await startTracked(() => manageSkills({ ...skillOptions, selection, apply: preview.token }));
      report(result);
      const preserved = preservedCopiesOf(result);
      const message = `${LABELS[client]} skill selection applied.${preserved.length ? ` Left alone because changed outside CoAgent8: ${formatPreservedCopies(preserved)}.` : ''} Start a new chat to refresh its skills. Native client visibility settings and other discovered copies still apply.`;
      const notice = preserved.length
        ? vscode.window.showWarningMessage(message, 'Show Details')
        : vscode.window.showInformationMessage(message, 'Show Details');
      void notice.then(choice => {
        if (choice === 'Show Details') showDetails(result);
      });
      return;
    }
  }
  register('coagent8.manageSkills', async () => {
    type SkillListItem = vscode.QuickPickItem & { client?: SetupClient; bulk?: 'updateAll' | 'reinstallAll' };
    for (;;) {
      const inspections = await inspectAllClientSkills();
      if (isDeactivating) return;
      const clientItems: SkillListItem[] = inspections.map(entry =>
        'result' in entry
          ? {
              label: `${entry.result.skills.some(item => item.state === 'enabled') ? '$(pass-filled)' : '$(circle-large-outline)'} ${LABELS[entry.client]}`,
              client: entry.client,
              description: skillSummary(entry.result.skills, entry.result.removable.length),
            }
          : {
              label: `$(error) ${LABELS[entry.client]}`,
              description: entry.error,
            },
      );
      const healthy = inspections.filter((entry): entry is { client: SetupClient; result: SkillManagementResult } => 'result' in entry);
      const updateCount = healthy.reduce((sum, { result }) => sum + updateCountOf(result), 0);
      const hasInstalled = healthy.some(({ result }) => result.selection.installed.length > 0);
      const bulkItems: SkillListItem[] = [
        ...(updateCount
          ? [
              {
                label: '$(sync) Update all',
                bulk: 'updateAll' as const,
                description: `${updateCount} update${updateCount === 1 ? '' : 's'} available`,
              },
            ]
          : []),
        ...(hasInstalled
          ? [
              {
                label: '$(refresh) Reinstall all',
                bulk: 'reinstallAll' as const,
                description: 'rewrite installed packages',
              },
            ]
          : []),
      ];
      const items = bulkItems.length ? [...clientItems, separator<SkillListItem>('All CLIs'), ...bulkItems] : clientItems;
      const chosen = await choose({ title: 'Manage Skills', placeholder: 'Choose a CLI', items, step: [1, 3] });
      if (!chosen || chosen === 'back') return;
      const selected = chosen[0];
      const expectedSelections = Object.fromEntries(healthy.map(entry => [entry.client, entry.result.selection]));
      if (selected.bulk === 'updateAll') {
        await updateAllSkills(expectedSelections);
        return;
      }
      if (selected.bulk === 'reinstallAll') {
        await reinstallAllSkills(expectedSelections);
        return;
      }
      if (!selected.client) continue;
      if ((await manageSkillsOf(selected.client, true)) !== 'back') return;
    }
  });
  /**
   * Reads the model view through the bundled runtime (`coagent8 models --json`), so it uses
   * the server's own caches and configuration file.
   */
  async function readModelReport(): Promise<ModelReport> {
    const opts = localOptions();
    const result = await startTracked(() =>
      runCommand(opts.nodePath, [opts.runtimeSource, 'models', '--json'], {
        cwd: opts.cwd,
        env: opts.env,
        timeoutMs: MODEL_REPORT_TIMEOUT_MS,
      }),
    );
    if (result.status !== 'completed' || result.exitCode !== 0) {
      throw new Error(`Reading the models failed: ${result.error?.message || result.stderr.trim() || `exit code ${result.exitCode}`}`);
    }
    return JSON.parse(result.stdout) as ModelReport;
  }
  const backendLabel = (id: ProviderId) => LABELS[SETUP_CLIENTS.find(client => SETUP_PROVIDERS[client] === id)!];
  /** A model's output price as the menu shows it: `~` approximate, or unknown. */
  function priceText(row: ModelCandidate): string {
    const { outputUsdPerMTok: output, match } = row.price;
    return output === null ? 'price unknown' : `${match === 'approximate' ? '~' : ''}${Number(output.toFixed(4))} USD`;
  }
  /** The user's rule for a model, if one of the lists names it. */
  function ruleOf(row: ModelCandidate): ApprovalRule | null {
    return row.approval.denied ? 'deny' : row.approval.basis === 'ask' || row.approval.basis === 'allow' ? row.approval.basis : null;
  }
  /** A model's icon and what decides it: the user's rule, or the price rules. */
  function approvalOf(row: ModelCandidate): { icon: string; text: string } {
    // The report evaluates a model with the configured default effort a turn runs it with (#294).
    const at = row.approval.effort ? ` at effort ${row.approval.effort}` : '';
    const rule = ruleOf(row);
    if (rule) return { icon: RULE_ITEMS.find(item => item.rule === rule)!.label.split(' ')[0]!, text: `${RULE_TEXT[rule]}${at}` };
    return row.approval.required
      ? { icon: '$(question)', text: `asks${at}: ${PRICE_REASONS[row.approval.basis] ?? row.approval.basis}` }
      : { icon: '$(circle-large-outline)', text: `runs without asking${at}` };
  }
  /** One backend's models in one line, such as `8 models - 2 ask - 1 deny`. */
  function modelSummary(rows: ModelCandidate[]): string {
    const asks = rows.filter(row => row.approval.required).length,
      denied = rows.filter(row => row.approval.denied).length;
    const allowed = rows.filter(row => ruleOf(row) === 'allow').length;
    return [
      `${rows.length} model${rows.length === 1 ? '' : 's'}`,
      asks ? `${asks} ask` : '',
      denied ? `${denied} deny` : '',
      allowed ? `${allowed} allow` : '',
    ]
      .filter(Boolean)
      .join(' - ');
  }
  /** The value a price rule's input means: a number, null for an empty `askAbovePrice`, else undefined (invalid). */
  function parsePriceRule(field: PriceRule, text: string): number | null | undefined {
    const trimmed = text.trim();
    if (field === 'askAbovePrice' && trimmed === '') return null;
    const value = Number(trimmed);
    if (trimmed === '' || !Number.isFinite(value)) return undefined;
    return field === 'askAbovePrice' ? (value >= 0 ? value : undefined) : value > 1 ? value : undefined;
  }
  async function editPriceRule(field: PriceRule): Promise<void> {
    const current = readGovernance(configurationFile())[field];
    const text = await vscode.window.showInputBox({
      title: PRICE_RULES[field].title,
      prompt: PRICE_RULES[field].prompt,
      value: current === null ? '' : String(current),
      ignoreFocusOut: true,
      validateInput: input => (parsePriceRule(field, input) === undefined ? PRICE_RULES[field].invalid : null),
    });
    if (text === undefined) return;
    const value = parsePriceRule(field, text);
    if (value === undefined) return;
    await startTracked(() =>
      setPriceRules(field === 'askAbovePrice' ? { askAbovePrice: value } : { priceMultiplier: value! }, configurationFile()),
    );
  }
  /**
   * Writes a backend's default model: updates a non-empty `coagent8.<id>.defaultModel` user
   * setting (which wins over config.json), otherwise writes `backends.<id>.defaultModel` in
   * config.json under its lock. Refuses any model on `governance.models.deny`.
   * @param effort - When given, `backends.<id>.defaultEffort` is set (null removes it) in config.json,
   * which has no VS Code setting (#294): in the same write as the model when the model goes to the
   * file, else before the setting under the same config lease; if the setting then fails, the effort
   * stays and the error says so.
   */
  async function writeDefaultModel(id: ProviderId, model: string, effort?: string | null, efforts: string[] = []): Promise<void> {
    if (!isValidModelIdentifier(model)) {
      throw new Error(`Invalid model identifier: '${redactDiagnostic(model, 64)}'`);
    }
    if (effort !== undefined && effort !== null && !isReasoningEffort(effort)) {
      throw new Error(`Invalid reasoning effort: '${redactDiagnostic(effort, 32)}'`);
    }
    const file = configurationFile();
    const where = shownPath(file, os.homedir());
    const effortText = effort === undefined ? '' : ` with default effort ${effort ?? 'CLI default'}`;
    const configuration = vscode.workspace.getConfiguration('coagent8');
    const settingKey = `${id}.defaultModel`;
    const editorValue = configuration.inspect<string>(settingKey)?.globalValue;
    if (typeof editorValue === 'string' && editorValue.trim() !== '') {
      // A non-empty VS Code setting wins over config.json, so keep the deny guard consistent and update the setting.
      if (readGovernance(file).models.deny.some(listed => namesModelOrVariant(listed, model))) {
        throw new Error(`Model '${redactDiagnostic(model, 64)}' is denied by the user and cannot be set as the default.`);
      }
      // The model goes to the VS Code setting as before (#238); the effort, which has no setting,
      // goes to config.json (deny checks for the model and the pair under its lease). The setting
      // is written while that lease is held (also without an effort choice, after the deny recheck),
      // so Set as Default in another window waits for both writes. A failed setting write is
      // reported; any written effort stays. Whether the effort changes is decided under the lease
      // so a concurrent writer cannot cause a stale skip; an unchanged effort is no config.json write.
      const chosen = effort as ReasoningEffort | null | undefined;
      const updateSetting = async () => {
        await configuration.update(settingKey, model, vscode.ConfigurationTarget.Global);
      };
      let effortWritten = false;
      let settingStarted = false;
      let effortNotSaved: unknown;
      // Without the lease (read-only config directory) config.json keeps its effort, so the new
      // default runs with the effort execution would apply to it: the configured one when the
      // model accepts it (as resolveConfiguredEffort decides for a turn), else none. A denied
      // (model, effort) pair is refused; otherwise the setting is written, with a warning only
      // when the chosen effort was not saved.
      const writeUnlocked = async (cause: unknown) => {
        const retained = configuredEffort(id);
        const catalog = { source: 'model report', models: [{ id: model, efforts }] };
        const applied = resolveConfiguredEffort(id, retained, undefined, model, catalog, id === 'agy').effort;
        const run = applied ? { effort: applied } : {};
        if (readGovernance(file).models.deny.some(listed => namesModelRun(listed, model, run))) {
          const what = applied
            ? `Model '${redactDiagnostic(model, 64)}' with the configured reasoning effort '${applied}'`
            : `Model '${redactDiagnostic(model, 64)}'`;
          throw new Error(
            `${what} is denied by the user, and ${where} cannot be written${chosen !== undefined && chosen !== (retained ?? null) ? ` to save the chosen effort ${chosen ?? 'CLI default'}` : ''}, so the default model stays as it was.`,
            { cause },
          );
        }
        if (chosen !== undefined && chosen !== (retained ?? null)) effortNotSaved = cause;
        await updateSetting();
      };
      try {
        await startTracked(async () => {
          if (chosen === undefined) return withDefaultModelLease(model, file, updateSetting, writeUnlocked);
          try {
            await setDefaultEffort(id, chosen, file, {
              model,
              skipIfUnchanged: true,
              afterWrite: ({ wrote }) => {
                effortWritten = wrote;
                settingStarted = true;
                return updateSetting();
              },
            });
          } catch (error) {
            // A read-only config directory: the setting is written as before #294, after the deny
            // check above; only a changed effort warns that it was not saved.
            if (settingStarted || !isUnwritableConfigError(error)) throw error;
            await writeUnlocked(error);
          }
        });
      } catch (error) {
        if (!effortWritten) throw error;
        throw new Error(
          `The default effort ${chosen ?? 'CLI default'} was saved in ${where}, but the VS Code setting coagent8.${settingKey} could not be written, so the default model stays as it was: ${error instanceof Error ? error.message : String(error)}`,
          { cause: error },
        );
      }
      if (effortNotSaved !== undefined) {
        void vscode.window.showWarningMessage(
          `${backendLabel(id)} default model set to ${model} in VS Code setting coagent8.${settingKey}, but the default effort ${chosen ?? 'CLI default'} was not saved, because ${where} cannot be written: ${effortNotSaved instanceof Error ? effortNotSaved.message : String(effortNotSaved)}`,
        );
        return;
      }
      void vscode.window.showInformationMessage(
        `${backendLabel(id)} default model set to ${model} in VS Code setting coagent8.${settingKey}${effort === undefined ? '' : `, default effort ${effort ?? 'CLI default'} in ${where}`}. New requests use it; running sessions keep theirs.`,
      );
      return;
    }
    await startTracked(() => setDefaultModel(id, model, file, effort === undefined ? {} : { effort: effort as ReasoningEffort | null }));
    void vscode.window.showInformationMessage(
      `${backendLabel(id)} default model set to ${model}${effortText} in ${where}. New requests use it; running sessions keep theirs.`,
    );
  }
  /** The configured default effort of a backend, or undefined when none is set or config.json cannot be read. */
  function configuredEffort(id: ProviderId): string | undefined {
    try {
      return readDefaultEffort(id, configurationFile());
    } catch {
      return undefined;
    }
  }
  type ModelActionItem = vscode.QuickPickItem & { rule?: ApprovalRule | null; setDefault?: boolean };
  type EffortItem = vscode.QuickPickItem & { effort: string | null };
  /**
   * Lists one backend's models, most expensive first, and sets the approval rule or default
   * model of the chosen one; the list is read again after each change.
   * @returns `back` when the user went back to the first step.
   */
  async function manageModelsOf(id: ProviderId): Promise<'back' | void> {
    let report: ModelReport | undefined;
    for (;;) {
      const chosen = await pick<vscode.QuickPickItem & { row?: ModelCandidate }>(
        `${backendLabel(id)} Models`,
        async () => {
          report = await readModelReport();
          const backendDefault = report.backends[id]?.defaultModel?.model;
          const rows = report.selection
            .filter(row => row.backend === id)
            .sort((a, b) => (b.price.outputUsdPerMTok ?? Infinity) - (a.price.outputUsdPerMTok ?? Infinity));
          return {
            placeholder: 'Choose a model to set its rule or default',
            items: rows.map(row => {
              const { icon, text } = approvalOf(row);
              const defaultEffort =
                row.defaultSource && row.effortRequired && backendDefault?.startsWith(`${row.model}-`)
                  ? backendDefault.slice(row.model.length + 1)
                  : undefined;
              const defaultText = row.defaultSource ? (defaultEffort ? `default (${defaultEffort})` : 'default') : '';
              return {
                label: `${icon} ${row.model}`,
                description: [priceText(row), defaultText, text].filter(Boolean).join(' - '),
                row,
              };
            }),
          };
        },
        true,
        { busy: 'Reading models and prices...', details: () => report, step: [2, 3] },
      );
      if (chosen === 'back') return 'back';
      if (!chosen?.row) return;
      // The actions change the model's own rule, as before #294; the configured effort is shown only
      // as information, with the rule of its variant where that still decides a turn.
      const { row } = chosen,
        current: ApprovalRule | null = row.approval.modelRule ?? null;
      const effortRule = row.approval.effortRule;
      const RULE_ORDER: ApprovalRule[] = ['deny', 'ask', 'allow'];
      const variantNote = (rule: ApprovalRule | null) =>
        effortRule && (rule === null || RULE_ORDER.indexOf(effortRule.rule) < RULE_ORDER.indexOf(rule))
          ? `; at effort ${row.approval.effort}: ${RULE_TEXT[effortRule.rule]} (${effortRule.entry})`
          : '';
      const deniedList = readGovernance(configurationFile()).models.deny;
      const isDeniedModel = (model: string) => deniedList.some(listed => namesModelOrVariant(listed, model));
      const requiresEffort = row.effortRequired === true && row.efforts.length > 0;
      // Codex and Claude Code take an optional effort beside the model: its default is CoAgent8's
      // backends.<id>.defaultEffort, or the CLI's own (#294). agy carries the effort in the name.
      const offersEffort = !requiresEffort && id !== 'agy' && row.efforts.length > 0;
      // A stored effort this model does not take is not used (turns run the CLI default): it is
      // shown as inactive and CLI default as current.
      const storedEffort = offersEffort ? configuredEffort(id) : undefined;
      const currentEffort = storedEffort && row.efforts.includes(storedEffort) ? storedEffort : undefined;
      const inactiveEffort = storedEffort && !currentEffort ? storedEffort : undefined;
      // An effort whose variant (`<model>-<effort>`) the user denies is not offered; a denial that
      // decides only the configured effort keeps the other efforts and CLI default selectable.
      const offeredEfforts = offersEffort
        ? row.efforts.filter(effort => !deniedList.some(listed => namesModelRun(listed, row.model, { effort })))
        : [];
      const allowedEfforts = requiresEffort ? row.efforts.filter(effort => !isDeniedModel(effortVariant(row.model, effort))) : [];
      // A denied current effort variant must not block switching to another allowed effort of the same model.
      const canSetDefault = requiresEffort
        ? !isDeniedModel(row.model) && allowedEfforts.length > 0
        : offersEffort
          ? !isDeniedModel(row.model)
          : !row.approval.denied && !isDeniedModel(row.model);
      const backendDefault = report?.backends[id]?.defaultModel?.model;
      const defaultEffort =
        row.defaultSource && row.effortRequired && backendDefault?.startsWith(`${row.model}-`)
          ? backendDefault.slice(row.model.length + 1)
          : undefined;
      const actionItems: ModelActionItem[] = [
        separator('Approval'),
        ...RULE_ITEMS.map(item => ({
          ...item,
          description: `${item.rule === current ? 'current - ' : ''}${item.description}${variantNote(item.rule)}`,
        })),
        ...(canSetDefault
          ? [
              separator<ModelActionItem>('Default'),
              {
                label: '$(star) Set as Default',
                setDefault: true,
                description: row.defaultSource
                  ? requiresEffort
                    ? `current${defaultEffort ? ` (${defaultEffort})` : ''} - choose effort for ${backendLabel(id)}`
                    : offersEffort
                      ? `current (effort: ${currentEffort ?? 'CLI default'}${inactiveEffort ? `; configured ${inactiveEffort} not taken` : ''}) - choose effort for ${backendLabel(id)}`
                      : `current - default for ${backendLabel(id)}`
                  : requiresEffort || offersEffort
                    ? `choose effort and use for ${backendLabel(id)}`
                    : `use for ${backendLabel(id)}`,
              },
            ]
          : []),
      ];
      for (;;) {
        const action = await choose<ModelActionItem>({
          title: row.model,
          step: [3, 3],
          back: true,
          placeholder: `${priceText(row)} per million output tokens - applies to every client that runs CoAgent8`,
          items: actionItems,
        });
        if (action === 'back') break;
        if (!action?.length) return;
        const picked = action[0]!;
        if (!picked.setDefault) {
          if (picked.rule === current) break;
          // The model's own entry, such as the variant a default runs as, is the one changed (as before #294).
          const target = row.approval.ruleEntry ?? row.model;
          await startTracked(() => setModelRule(target, picked.rule ?? null, configurationFile()));
          vscode.window.setStatusBarMessage(`CoAgent8: ${target} - ${picked.rule ? RULE_TEXT[picked.rule] : 'price rules'}`, 5000);
          break;
        }
        let targetModel = row.model;
        if (requiresEffort) {
          const effortChoice = await choose({
            title: `${row.model} - Default Effort`,
            step: [4, 4],
            back: true,
            placeholder: `Choose the reasoning effort for ${row.model} when used as default`,
            items: allowedEfforts.map(effort => ({
              label: effort,
              description: effort === defaultEffort ? 'current' : undefined,
            })),
          });
          if (effortChoice === 'back') continue;
          if (!effortChoice?.length) return;
          targetModel = effortVariant(row.model, effortChoice[0]!.label);
        }
        let targetEffort: string | null | undefined;
        if (offersEffort) {
          const items: EffortItem[] = [
            {
              label: 'CLI default',
              effort: null,
              description:
                currentEffort !== undefined
                  ? "the CLI's own setting"
                  : inactiveEffort
                    ? `current - configured ${inactiveEffort} is not taken by ${row.model}`
                    : 'current',
            },
            ...offeredEfforts.map(effort => ({ label: effort, effort, description: effort === currentEffort ? 'current' : undefined })),
          ];
          const effortChoice = await choose<EffortItem>({
            title: `${row.model} - Default Effort`,
            step: [4, 4],
            back: true,
            placeholder: `Choose the reasoning effort ${backendLabel(id)} uses when a request names none`,
            items,
          });
          if (effortChoice === 'back') continue;
          if (!effortChoice?.length) return;
          targetEffort = effortChoice[0]!.effort;
        }
        try {
          // The chosen effort, or its removal, is applied to the file as it is under the lease.
          await writeDefaultModel(id, targetModel, targetEffort, row.efforts);
        } catch (error) {
          if (isDeactivating) return;
          void vscode.window.showErrorMessage(
            `CoAgent8: ${redactDiagnostic(error instanceof Error ? error.message : 'Setting default model failed.')}`,
          );
        }
        break;
      }
    }
  }
  register('coagent8.manageModelApprovals', async () => {
    let report: ModelReport | undefined;
    for (;;) {
      const chosen = await pick<vscode.QuickPickItem & { backend?: ProviderId; price?: PriceRule }>(
        'Manage Model Approvals',
        async () => {
          report = await readModelReport();
          const governance = readGovernance(configurationFile());
          const backends = (Object.keys(report.backends) as ProviderId[]).filter(id => report!.selection.some(row => row.backend === id));
          return {
            placeholder: 'Rules apply to every client that runs CoAgent8',
            items: [
              separator('Price rules'),
              {
                label: '$(symbol-number) Ask Above Price',
                price: 'askAbovePrice' as const,
                description: governance.askAbovePrice === null ? 'off' : `${governance.askAbovePrice} USD per million output tokens`,
              },
              {
                label: '$(symbol-number) Ask Above Default Price',
                price: 'priceMultiplier' as const,
                description: `${governance.priceMultiplier}× the backend's default model`,
              },
              separator('Models'),
              ...backends.map(id => ({
                label: `$(server) ${backendLabel(id)}`,
                backend: id,
                description: modelSummary(report!.selection.filter(row => row.backend === id)),
              })),
            ],
          };
        },
        false,
        { busy: 'Reading models and prices...', details: () => report, step: [1, 3] },
      );
      if (!chosen || chosen === 'back') return;
      if (chosen.price) {
        await editPriceRule(chosen.price);
        continue;
      }
      if (chosen.backend && (await manageModelsOf(chosen.backend)) !== 'back') return;
    }
  });
  register('coagent8.resetConfiguration', async () => {
    const file = configurationFile();
    const dirty = vscode.workspace.textDocuments.some(
      document => document.uri.scheme === 'file' && path.resolve(document.uri.fsPath) === path.resolve(file) && document.isDirty,
    );
    if (dirty) throw new Error('Save or revert the configuration editor before resetting the file.');
    const choice = await vscode.window.showWarningMessage(
      `Reset ${file} to defaults? The current file will be saved as ${path.basename(file)}.backup, replacing an earlier backup. CoAgent8 settings in VS Code, CLI sign-ins and MCP registrations will be retained.`,
      { modal: true },
      'Reset Configuration',
    );
    if (choice !== 'Reset Configuration') return;
    const backup = await startTracked(() =>
      resetConfigurationFile(
        file,
        validateConfig({ $schema: vscode.Uri.file(context.asAbsolutePath('schemas/config.schema.json')).toString() }),
      ),
    );
    await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(vscode.Uri.file(file)));
    const next = await vscode.window.showInformationMessage(
      `CoAgent8 configuration reset.${backup ? ` Backup: ${backup}.` : ''} CoAgent8 settings set in VS Code still take precedence; reset them in Settings.`,
      'Open Settings',
    );
    if (next === 'Open Settings') await vscode.commands.executeCommand('coagent8.openSettings');
  });
  register('coagent8.openConfiguration', async () => {
    const file = configurationFile();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const defaults = validateConfig({ $schema: vscode.Uri.file(context.asAbsolutePath('schemas/config.schema.json')).toString() });
    try {
      fs.writeFileSync(file, JSON.stringify(defaults, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
    await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(vscode.Uri.file(file)));
  });

  /** A line of the list of CLIs: one CLI, or an action for several CLI chats at once. */
  type ListItem = vscode.QuickPickItem & { client?: SetupClient; clients?: SetupClient[] };
  type MenuAction =
    | 'use'
    | 'discovery'
    | 'installExtension'
    | 'installStandalone'
    | 'chooseExecutable'
    | 'signIn'
    | 'connect'
    | 'disconnect'
    | 'skills'
    | 'uninstallExtension'
    | 'uninstallStandalone';
  /** A line of one CLI's menu. */
  type MenuItem = vscode.QuickPickItem & { action?: MenuAction; installation?: ClientInstallation };
  /** A CLI's state at a glance: ready, needs something, not installed or blocked. */
  function stateIcon(result: SetupStatus): string {
    if (result.ready) return '$(pass-filled)';
    if (result.installed) return '$(warning)';
    return result.action === 'blocked' ? '$(error)' : '$(circle-slash)';
  }
  function listItems(results: SetupStatus[], registrations: RegistrationStatus[]): { items: ListItem[]; placeholder: string } {
    const registrationOf = (client: SetupClient) => registrations.find(item => item.client === client)!;
    const items: ListItem[] = results.map(result => {
      const registration = registrationOf(result.client),
        used = clientView(result, registration).inUse;
      return {
        label: `${stateIcon(result)} ${LABELS[result.client]}`,
        client: result.client,
        description: describe(result, registration),
        detail: used ? describeSource(result.client, used, options().home) : undefined,
      };
    });
    // Registration needs a compatible CLI, not a sign-in; manual entries stay as they are.
    const addable = results
      .filter(result => result.installed && result.compatibility === 'supported' && registrationOf(result.client).state === 'absent')
      .map(result => result.client);
    const outdated = registrations.filter(item => item.state === 'owned' && !item.current && !item.isNewer).map(item => item.client);
    const bulk: ListItem[] = [
      ...(addable.length ? [{ label: '$(plug) Add CoAgent8 to All CLI Chats', description: labels(addable), clients: addable }] : []),
      ...(outdated.length ? [{ label: '$(sync) Update CoAgent8 in All CLI Chats', description: labels(outdated), clients: outdated }] : []),
    ];
    return { items: bulk.length ? [...items, separator<ListItem>('All CLIs'), ...bulk] : items, placeholder: 'Choose a CLI' };
  }
  /**
   * One CLI's menu in sections: its installations, installation methods, its chat, its skills
   * and removals. Each line is an action with an icon and a short description.
   */
  function menuItems(view: ClientView): MenuItem[] {
    const { status: result, registration, installations, inUse, configured } = view;
    const client = result.client,
      vendor = VENDOR_EXTENSIONS[client],
      home = options().home;
    const record = readInstallRecord(location());
    const extensionInstalled = vscode.extensions.getExtension(vendor.id) !== undefined;
    const compatible = result.installed && result.compatibility === 'supported';
    const section = (label: string, lines: MenuItem[]): MenuItem[] => (lines.length ? [separator(label), ...lines] : []);
    const installed: MenuItem[] = installations.map(item =>
      item === inUse
        ? {
            label: `$(pass-filled) ${sourceName(client, item)}`,
            description: [sourcePath(client, item, home), configured?.found ? 'in use, selected' : 'in use'].filter(Boolean).join(' - '),
          }
        : {
            label: `$(circle-large-outline) ${sourceName(client, item)}`,
            description: sourcePath(client, item, home),
            action: 'use',
            installation: item,
          },
    );
    if (configured && !configured.found) {
      const unavailableHere = configured.value === VSCODE_EXTENSION_EXECUTABLE && !extensionInstalled;
      installed.push({
        label: unavailableHere ? '$(warning) Selected CLI unavailable here' : '$(warning) Selected CLI not found',
        description:
          configured.value === VSCODE_EXTENSION_EXECUTABLE ? `${vendor.name} VS Code extension` : shownPath(configured.value, home),
      });
    }
    // Clearing the selection matters when its file is gone or another installation exists.
    if (configured && (!configured.found || installations.length > 1))
      installed.push({ label: '$(discard) Use Automatic Discovery', description: 'clear the selection', action: 'discovery' });
    const install: MenuItem[] = [];
    if (!extensionInstalled)
      install.push({ label: '$(extensions) Install VS Code Extension', description: 'recommended', action: 'installExtension' });
    // The Google extension and agy's installer place the same binary in ~/.gemini/bin.
    if (client === 'agy' ? !installations.length && !extensionInstalled : !installations.some(item => item.kind !== 'vscode-extension')) {
      install.push({ label: '$(terminal) Install Standalone CLI', description: 'official installer', action: 'installStandalone' });
    }
    install.push({ label: '$(folder-opened) Choose Executable', description: 'from any folder', action: 'chooseExecutable' });
    const chat: MenuItem[] = [];
    if (compatible && result.authentication !== 'authenticated')
      chat.push({ label: '$(sign-in) Sign In', description: `sign-in ${result.authentication}`, action: 'signIn' });
    if (compatible && registration.state === 'absent') chat.push({ label: '$(plug) Add CoAgent8 to Its Chat', action: 'connect' });
    if (registration.state === 'owned' && !registration.current && !registration.isNewer)
      chat.push({ label: '$(sync) Update CoAgent8 in Its Chat', description: 'another CoAgent8 version', action: 'connect' });
    const removals: MenuItem[] = [];
    if (registration.state === 'owned')
      removals.push({ label: '$(debug-disconnect) Remove CoAgent8 from Its Chat', description: 'the CLI stays', action: 'disconnect' });
    if (record.installedExtensions?.includes(vendor.id) && extensionInstalled)
      removals.push({ label: '$(trash) Uninstall VS Code Extension', description: 'on its page', action: 'uninstallExtension' });
    if (record.installedClis?.includes(client) && standaloneFound(client, installations))
      removals.push({ label: '$(trash) Uninstall Standalone CLI', description: 'installed by CoAgent8', action: 'uninstallStandalone' });
    return [
      ...section('Installations', installed),
      ...section('Install', install),
      ...section('Chat', chat),
      ...section('Skills', [{ label: '$(book) Manage Skills', action: 'skills' }]),
      ...section('Remove', removals),
    ];
  }
  /** Why there is no installation yet, when the menu can say it; otherwise the usual prompt. */
  function menuPlaceholder(view: ClientView): string {
    if (!view.installations.length && view.status.client === 'agy' && vscode.extensions.getExtension(VENDOR_EXTENSIONS.agy.id))
      return 'The Google Antigravity extension downloads this CLI when its view first opens';
    return 'Choose an action';
  }
  /**
   * Runs one action of a CLI's menu.
   * @returns `close` when the menu must not reopen, as after an extension removal that needs a reload.
   */
  async function perform(item: MenuItem, view: ClientView): Promise<'close' | void> {
    const client = view.status.client,
      id = SETUP_PROVIDERS[client],
      vendor = VENDOR_EXTENSIONS[client],
      opts = options();
    switch (item.action) {
      case 'use':
        // The runtime, VS Code chat and the CLI chats read this file on their next turn.
        await startTracked(() => setBackendExecutable(id, item.installation!.executable, configurationFile()));
        clearCliResolverCache();
        report({ client, executable: item.installation!.executable });
        return;
      case 'discovery':
        await startTracked(() => setBackendExecutable(id, undefined, configurationFile()));
        clearCliResolverCache();
        report({ client, executable: null });
        return;
      case 'installExtension': {
        if (!(await installVendorExtension(client))) return;
        // Choosing the extension satisfies an unavailable preference for its copy.
        const added = inventory(client).find(entry => entry.kind === 'vscode-extension');
        if (added && view.inUse && client !== 'agy') await offerUse(client, added);
        return;
      }
      case 'installStandalone': {
        // Choosing a standalone installation replaces an unavailable extension preference.
        if (view.configured?.value === VSCODE_EXTENSION_EXECUTABLE && !view.configured.found) {
          await startTracked(() => setBackendExecutable(id, undefined, configurationFile()));
          clearCliResolverCache();
        }
        // The CLI is absent here, so a later check that finds it identifies this installation.
        await startTracked(() => updateInstallList(location(), 'pendingClis', [client]));
        offerTerminal(installCommand(client), `Install ${LABELS[client]}`, context);
        const next = await vscode.window.showInformationMessage(
          `Press Enter in the terminal to install ${LABELS[client]}. When it finishes, check it here.`,
          'Check Now',
          'Reload Window',
        );
        if (next === 'Reload Window') {
          await vscode.commands.executeCommand('workbench.action.reloadWindow');
          return 'close';
        }
        if (next !== 'Check Now') return;
        clearCliResolverCache();
        const known = new Set(view.installations.map(entry => entry.executable));
        const added = inventory(client).find(entry => standaloneOnly(client, entry) && !known.has(entry.executable));
        if (!added) {
          // An installer updates PATH for new processes only; this extension host keeps its old PATH.
          const reload = await vscode.window.showWarningMessage(
            `${LABELS[client]} was not found. Reload the window after the installer finishes, then run CoAgent8: Manage Coding CLIs again.`,
            'Reload Window',
          );
          if (reload === 'Reload Window') {
            await vscode.commands.executeCommand('workbench.action.reloadWindow');
            return 'close';
          }
          return;
        }
        await startTracked(() => updateInstallList(location(), 'installedClis', [client]));
        await startTracked(() => updateInstallList(location(), 'pendingClis', [], [client]));
        await offerUse(client, added);
        return;
      }
      case 'chooseExecutable': {
        const picked = await vscode.window.showOpenDialog({
          canSelectFiles: true,
          canSelectFolders: false,
          canSelectMany: false,
          title: `Choose the ${LABELS[client]} executable`,
          openLabel: 'Check and Use',
        });
        if (!picked?.length) return;
        const file = picked[0].fsPath;
        const checked = await vscode.window.withProgress(
          { location: vscode.ProgressLocation.Notification, title: `Checking ${path.basename(file)}...` },
          () => startTracked(() => checkExecutable(client, file, opts.home, opts.env, opts.nodePath, opts.cwd)),
        );
        await startTracked(() => setBackendExecutable(id, checked.source.executable, configurationFile()));
        clearCliResolverCache();
        report({ client, executable: checked.source.executable, readiness: checked.readiness });
        void vscode.window.showInformationMessage(
          `${LABELS[client]} now uses ${describeSource(client, checked.source, opts.home)}${checked.readiness.version ? ` ${checked.readiness.version}` : ''}.`,
        );
        if (checked.readiness.ready) void offerPathIntegration().catch(showLifecycleError);
        return;
      }
      case 'signIn': {
        const cli = resolveSetupClient(client, opts.home, opts.env, opts.nodePath);
        if (!cli) throw new Error('CLI disappeared; check again.');
        const args = client === 'codex' ? ['login'] : client === 'claude' ? ['auth', 'login'] : [];
        offerTerminal(
          `${process.platform === 'win32' ? '& ' : ''}${[cli.command, ...cli.argsPrefix, ...args].map(quote).join(' ')}`,
          `Sign in to ${LABELS[client]}`,
          context,
        );
        await vscode.window.showInformationMessage(
          `Press Enter in the terminal to sign in to ${LABELS[client]}. When it finishes, check it here.`,
          'Check Now',
        );
        return;
      }
      case 'connect':
        await connect([client]);
        return;
      case 'disconnect': {
        const removed = await disconnect([client]);
        void announce([], removed, { removed }).catch(showLifecycleError);
        return;
      }
      case 'skills':
        await manageSkillsOf(client);
        return;
      case 'uninstallExtension': {
        // VS Code's own Uninstall and Restart Extensions apply the removal to every running
        // extension, the chat included; no command offers that restart. The user removes the
        // extension there, and CoAgent8 finishes its part once the extension is gone. Its page
        // carries Uninstall; a search by ID would only list it.
        await startTracked(() =>
          updateSetupState(storage, {
            removingExtensions: [...new Set([...(readSetupState(storage).removingExtensions ?? []), vendor.id])],
          }),
        );
        await vscode.commands.executeCommand('extension.open', vendor.id);
        return 'close';
      }
      case 'uninstallStandalone': {
        const choice = await vscode.window.showWarningMessage(
          `Remove ${LABELS[client]}?`,
          {
            modal: true,
            detail: [
              `The removal commands are inserted in a terminal; press Enter there to run them. They remove ${removalSummary(client)}.`,
              'If CoAgent8 uses this installation, it then uses another one or none. Sign-ins and histories stay.',
            ].join(' '),
          },
          'Remove',
        );
        if (choice !== 'Remove') return;
        const keepAgyDownload = vscode.extensions.getExtension(VENDOR_EXTENSIONS.agy.id) !== undefined;
        const name = `Remove ${LABELS[client]}`;
        offerTerminal(
          [removeCommand(client, keepAgyDownload), folderCleanupCommand([client])]
            .filter(Boolean)
            .join(process.platform === 'win32' ? '; ' : ' && '),
          name,
          context,
        );
        const check = await vscode.window.showInformationMessage(
          `Press Enter in the "${name}" terminal. When it finishes, check it here.`,
          'Check Now',
        );
        if (check !== 'Check Now') return;
        clearCliResolverCache();
        // Another standalone installation, such as a package manager's, may stay; one of them must be gone.
        const remaining = inventory(client);
        const gone = view.installations.filter(
          entry =>
            standaloneOnly(client, entry) && !remaining.some(other => other.kind === entry.kind && other.executable === entry.executable),
        );
        if (!gone.length) {
          void vscode.window.showWarningMessage(
            `${LABELS[client]} is still installed. Run the commands in the "${name}" terminal, then check again.`,
          );
          return;
        }
        await startTracked(() => updateInstallList(location(), 'installedClis', [], [client]));
        // A configured path to the removed files must not stay selected.
        if (configuredExecutable(client, opts.home, opts.env, opts.nodePath)?.found === false) {
          await startTracked(() => setBackendExecutable(id, remaining[0]?.executable, configurationFile()));
          clearCliResolverCache();
        }
        return;
      }
    }
  }
  /**
   * One CLI's menu; it reopens after each action with fresh checks.
   * @param first - The checks the list of CLIs just ran, reused for the first fill.
   * @returns True when the user went back to the list of CLIs.
   */
  async function manageClient(
    client: SetupClient,
    first?: { results: SetupStatus[]; registrations: RegistrationStatus[] },
  ): Promise<boolean> {
    let view: ClientView | undefined;
    for (;;) {
      const chosen = await pick<MenuItem>(
        LABELS[client],
        async trigger => {
          const [result] = first ? first.results.filter(item => item.client === client) : await status(trigger, [client]);
          const registration = (first?.registrations ?? readRegistrations(options())).find(item => item.client === client)!;
          if (!first && result?.ready) void offerPathIntegration().catch(showLifecycleError);
          first = undefined;
          view = clientView(result, registration);
          return {
            title: `${LABELS[client]}: ${describe(result, registration)}`,
            items: menuItems(view),
            placeholder: menuPlaceholder(view),
          };
        },
        true,
      );
      if (chosen === 'back') return true;
      if (!chosen) return false;
      if (!chosen.action) continue;
      try {
        if ((await perform(chosen, view!)) === 'close') return false;
      } catch (error) {
        if (isDeactivating) return false;
        void vscode.window.showErrorMessage(
          `${LABELS[client]}: ${redactDiagnostic(error instanceof Error ? error.message : 'Action failed or was cancelled; retry.')}`,
        );
      }
    }
  }
  register('coagent8.manageClis', async () => {
    for (;;) {
      let checked: { results: SetupStatus[]; registrations: RegistrationStatus[] } | undefined;
      const chosen = await pick<ListItem>('Manage Coding CLIs', async trigger => {
        const results = await status(trigger);
        const registrations = readRegistrations(options());
        checked = { results, registrations };
        return listItems(results, registrations);
      });
      if (!chosen || chosen === 'back') return;
      if (chosen.clients) {
        await connect(chosen.clients);
        return;
      }
      if (!(await manageClient(chosen.client!, checked))) return;
    }
  });
  /** Checks the CLIs once per installation; later activations start no process. */
  async function showWelcome(): Promise<void> {
    if (vscode.env.remoteName || isDeactivating || readSetupState(storage).welcomed) return;
    const results = await trackTask(
      (async () => {
        if (isDeactivating) return [];
        const res = await status('Welcome CLI Check');
        if (!isDeactivating) await startTracked(() => updateSetupState(storage, { welcomed: true }));
        return res;
      })(),
    );
    if (isDeactivating || !results.length) return;
    const ready = results.filter(result => result.ready);
    if (ready.length) {
      // The other CLIs and the CLI chats are offered from the start, in the one menu.
      const missing = results.filter(needsAction).map(result => result.client);
      const unregistered = ready.filter(result => !result.registered).map(result => result.client);
      const offer = [
        missing.length ? `installs or signs in ${labels(missing)}` : '',
        unregistered.length ? `adds CoAgent8 to the chats of ${labels(unregistered)}` : '',
      ]
        .filter(Boolean)
        .join(' and ');
      const next = await vscode.window.showInformationMessage(
        `CoAgent8 is ready with ${labels(ready.map(result => result.client))}. Use its tools from VS Code chat; VS Code starts the server on first use.${offer ? ` Manage CLIs ${offer}.` : ''}`,
        ...(offer ? ['Manage CLIs'] : []),
        'Show MCP Servers',
      );
      if (isDeactivating) return;
      if (next === 'Manage CLIs') await vscode.commands.executeCommand('coagent8.manageClis');
      else if (next === 'Show MCP Servers') await vscode.commands.executeCommand('coagent8.manageMcpServers');
      if (isDeactivating) return;
      await offerPathIntegration();
      return;
    }
    const choice = await vscode.window.showInformationMessage(
      'CoAgent8 needs one compatible, signed-in coding CLI: Codex CLI, Claude Code CLI or Antigravity CLI.',
      'Manage CLIs',
    );
    if (isDeactivating) return;
    if (choice === 'Manage CLIs') {
      await vscode.commands.executeCommand('coagent8.manageClis');
    }
  }
  void showWelcome().catch(error => {
    if (!isDeactivating)
      void vscode.window.showErrorMessage(
        `CoAgent8 onboarding: ${redactDiagnostic(error instanceof Error ? error.message : 'Onboarding failed.')}`,
      );
  });
  /**
   * Finishes the removals started from a CLI menu once VS Code has removed the extension (after
   * Restart Extensions, or at the next start): the record of what CoAgent8 installed, a selection
   * of the removed copy and, for Google Antigravity, the agy it downloaded and leaves behind.
   * @param started - At activation an extension that is still installed was kept, so its removal
   * is forgotten.
   */
  async function finishRemovals(started: boolean): Promise<void> {
    if (vscode.env.remoteName || isDeactivating) return;
    const pending = readSetupState(storage).removingExtensions ?? [];
    const gone = pending.filter(id => !vscode.extensions.getExtension(id));
    const kept = started ? pending.filter(id => !gone.includes(id)) : [];
    if (!gone.length && !kept.length) return;
    for (const id of gone) {
      if (isDeactivating) return;
      const client = SETUP_CLIENTS.find(item => VENDOR_EXTENSIONS[item].id === id);
      if (client === 'agy') fs.rmSync(path.join(os.homedir(), ANTIGRAVITY_DOWNLOAD.slice(2)), { force: true });
      installedHere.delete(id);
      await startTracked(() => updateInstallList(location(), 'installedExtensions', [], [id]));
      if (!client || isDeactivating) continue;
      // A selection of the removed copy moves to the remaining installation or is cleared.
      const opts = localOptions();
      if (configuredExecutable(client, opts.home, opts.env, opts.nodePath)?.found === false) {
        await startTracked(() => setBackendExecutable(SETUP_PROVIDERS[client], inventory(client)[0]?.executable, configurationFile()));
        clearCliResolverCache();
      }
    }
    if (isDeactivating) return;
    const rest = pending.filter(id => !gone.includes(id) && !kept.includes(id));
    await startTracked(() => updateSetupState(storage, { removingExtensions: rest.length ? rest : undefined }));
  }
  const removalFailed = (error: unknown) => {
    if (!isDeactivating)
      void vscode.window.showErrorMessage(
        `CoAgent8: ${redactDiagnostic(error instanceof Error ? error.message : 'Finishing an extension removal failed.')}`,
      );
  };
  context.subscriptions.push(
    vscode.extensions.onDidChange(() => {
      if (!isDeactivating) trackTask(finishRemovals(false).catch(removalFailed));
    }),
  );
  trackTask(finishRemovals(true).catch(removalFailed));
  const activationPointer = vscode.env.remoteName ? null : readSelectedPointer(servingBundle.bundleVersion);
  const activationEqualVersionReplace = Boolean(
    !vscode.env.remoteName &&
    servingBundle.digest &&
    activationPointer &&
    !activationPointer.pinned &&
    activationPointer.digest !== servingBundle.digest &&
    compareSemver(servingBundle.bundleVersion, activationPointer.version) === 0,
  );
  let activationSelectedPointer: { bundlePath: string; bundleVersion: string; digest: string } | undefined;
  runtimeInstall = vscode.env.remoteName
    ? Promise.resolve(true)
    : trackTask(
        (async () => {
          const nodePath = vscode.workspace.getConfiguration('coagent8').get<string>('nodePath', 'node').trim();
          if (!nodePath) throw new Error('Configure coagent8.nodePath with a Node.js 24.15+ executable.');
          const res = await installAndSelectVerifiedRuntime({
            home: os.homedir(),
            runtimeSource: servingBundle.bundlePath,
            version: servingBundle.bundleVersion,
            ...(activationEqualVersionReplace ? { replaceEqualVersion: true } : {}),
            nodePath,
            env: setupEnvironment(),
            cwd: os.homedir(),
          });
          if (res.action === 'downgrade-blocked' || res.action === 'pinned-blocked') {
            if (servingBundle.digest) {
              refusedSwitch = {
                digest: servingBundle.digest,
                pinKey: pointerPinKey(servingBundle.bundleVersion),
                outcome: res.action,
              };
            }
            report({ runtimeSelection: res });
          } else if (res.action === 'kept-incumbent') {
            report({ runtimeSelection: res });
          } else if (res.action === 'installed' || res.action === 'updated') {
            activationSelectedPointer = { bundlePath: res.runtimePath, bundleVersion: res.version, digest: res.digest };
          }
          if (res.cleanupWarning) {
            report({ runtimeCleanupWarning: res.cleanupWarning });
          }
          return true;
        })().catch(error => {
          report({ runtimeInstallError: redactDiagnostic(error instanceof Error ? error.message : 'Runtime install failed.') });
          if (error instanceof Error && findNodeRefusal(error.message)) showActivationError(error);
          return false;
        }),
      );
  if (!vscode.env.remoteName) {
    trackDeferredActivation(
      runtimeInstall.then(async runtimeReady => {
        if (!runtimeReady || isDeactivating || !activationSelectedPointer) return;
        const noWaitNotice = () => {};
        const { switched, wrote } = await syncProfileForSwitch(activationSelectedPointer, noWaitNotice);
        if (!switched || !wrote || isDeactivating) return;
        if (!(await waitForRunningTasksToFinish(noWaitNotice)) || isDeactivating) return;
        changed.fire();
      }),
    );
  }
  /**
   * Migrates owned CLI chat registrations once from legacy `<sha256>` paths to the stable launcher.
   * Subsequent updates switch the pointer only and show no Update CLI Chats or Restart Extensions prompt.
   */
  async function migrateLegacyRegistrations(): Promise<void> {
    const runtimeReady = await runtimeInstall;
    if (!runtimeReady || vscode.env.remoteName || isDeactivating || !readSetupState(storage).welcomed) return;
    const runtime = `${version}#${createHash('sha256')
      .update(fs.readFileSync(context.asAbsolutePath('dist/index.cjs')))
      .digest('hex')}`;
    const offered = readSetupState(storage).updateOffered ?? {};
    const legacy = readRegistrations(localOptions())
      .filter(item => item.state === 'owned' && item.legacy && !item.isNewer && offered[item.client] !== runtime)
      .map(item => item.client);
    if (!legacy.length || isDeactivating) return;
    const migrated = await startTracked(() => setupClients({ ...localOptions(), clients: legacy, unattended: true }));
    report({ migrated });
    // Record completion only per successfully migrated client so failed or deferred clients retry on later activations.
    const completed: Partial<Record<SetupClient, string>> = {};
    for (const result of migrated) {
      if (result.action === 'updated') completed[result.client] = runtime;
    }
    if (Object.keys(completed).length > 0 && !isDeactivating) {
      await startTracked(() => updateSetupState(storage, { updateOffered: completed }));
    }
    if (migrated.some(result => result.action === 'updated' || result.jobHelperWarning) && !isDeactivating) {
      void announce(migrated, [], { migrated }).catch(showLifecycleError);
    }
  }
  const migrationTask = trackTask(
    migrateLegacyRegistrations().catch(error => {
      if (!isDeactivating)
        void vscode.window.showErrorMessage(
          `CoAgent8 migration: ${redactDiagnostic(error instanceof Error ? error.message : 'Registration migration failed.')}`,
        );
    }),
  );
  /**
   * Offers to update outdated CoAgent8 skills once per catalog fingerprint when installed
   * packages have non-conflict updates. Reads local files only and starts no process.
   */
  async function offerSkillsUpdate(): Promise<void> {
    if (vscode.env.remoteName || isDeactivating || !readSetupState(storage).welcomed) return;
    const home = os.homedir(),
      env = setupEnvironment();
    // Skill management only inspects the default local profile; skip custom profile roots quietly at startup.
    if (
      env.CODEX_CONFIG_PATH ||
      env.CLAUDE_CONFIG_DIR ||
      env.GEMINI_CLI_HOME ||
      (env.CODEX_HOME && path.resolve(env.CODEX_HOME) !== path.join(home, '.codex'))
    )
      return;
    const fingerprint = skillCatalogFingerprint();
    const offered = readSetupState(storage).skillsOffered ?? {};
    const pendingClients = SETUP_CLIENTS.filter(client => offered[client] !== fingerprint);
    if (!pendingClients.length || isDeactivating) return;
    const inspections = await inspectAllClientSkills(pendingClients);
    if (isDeactivating) return;
    const healthy = inspections.filter((entry): entry is { client: SetupClient; result: SkillManagementResult } => 'result' in entry);
    if (!healthy.length) return;
    const updatable = healthy.filter(({ result }) => updateCountOf(result) > 0).map(({ client }) => client);
    const preserved = healthy
      .map(({ client, result }) => ({ client, copies: affectedPreservedOf(result) }))
      .filter(entry => entry.copies.length > 0);
    if (!updatable.length && !preserved.length) return;
    // Record only clients whose inspection succeeded so a failing client is retried on the next activation.
    const newlyOffered: Partial<Record<SetupClient, string>> = {};
    for (const { client } of healthy) newlyOffered[client] = fingerprint;
    await startTracked(() => updateSetupState(storage, { skillsOffered: newlyOffered }));
    if (isDeactivating) return;
    const preservedSummary = preserved
      .map(entry => `${LABELS[entry.client]} (${entry.copies.map(copy => `${copy.name} (${copy.location})`).join(', ')})`)
      .join('; ');
    if (updatable.length) {
      const message = preserved.length
        ? `Newer CoAgent8 skills are available for ${labels(updatable)}. Left alone: ${preservedSummary}.`
        : `Newer CoAgent8 skills are available for ${labels(updatable)}.`;
      const next = await vscode.window.showInformationMessage(message, 'Update Skills');
      if (isDeactivating) return;
      if (next === 'Update Skills') await trackTask(updateAllSkills());
    } else {
      const next = await vscode.window.showInformationMessage(
        `CoAgent8 skills changed; edited copies left alone: ${preservedSummary}.`,
        'Manage Skills',
      );
      if (isDeactivating) return;
      if (next === 'Manage Skills') await vscode.commands.executeCommand('coagent8.manageSkills');
    }
  }
  void offerSkillsUpdate().catch(error => {
    if (!isDeactivating)
      void vscode.window.showErrorMessage(
        `CoAgent8 skill update check: ${redactDiagnostic(error instanceof Error ? error.message : 'Skill update check failed.')}`,
      );
  });
  const pathSync = vscode.env.remoteName
    ? Promise.resolve()
    : runtimeInstall
        .then(runtimeReady => {
          if (!runtimeReady) return;
          return syncPathShim(
            {
              home: os.homedir(),
              storage,
              installation: path.dirname(context.extensionPath),
              bundle: context.asAbsolutePath('dist/index.cjs'),
              nodePath: vscode.workspace.getConfiguration('coagent8').get<string>('nodePath', 'node').trim(),
              version,
              env: setupEnvironment(),
              cwd: os.homedir(),
            },
            activePathAdapter(),
          ).then(res => {
            if (res.cleanupWarning) report({ pathSyncCleanupWarning: res.cleanupWarning });
            return res;
          });
        })
        .catch(error => {
          report({ pathSyncError: redactDiagnostic(error instanceof Error ? error.message : 'PATH shim synchronization failed.') });
        });
  trackTask(pathSync);
  if (!vscode.env.remoteName) {
    trackTask(
      Promise.all([runtimeInstall, pathSync, migrationTask]).then(() => {
        if (isDeactivating) return;
        const homeDir = os.homedir();
        return cleanupUnreferencedRuntimes(coagentRootForHome(homeDir), homeDir, setupEnvironment(), {
          keepStableNamespaces: true,
        })
          .then(result => {
            if (result.warnings?.length) {
              report({ runtimeCleanupWarning: redactDiagnostic(result.warnings.join('; '), 1024) });
            }
          })
          .catch(error => {
            report({ runtimeCleanupError: redactDiagnostic(error instanceof Error ? error.message : 'Runtime cleanup failed.') });
          });
      }),
    );
  }
  return Promise.all([activated, pathSync]).then(() => undefined);
}
