const { test } = require('node:test');
const { oldNodeOptions, registerOnOldNode, REFUSAL } = require('../helpers/old-node.cjs');
const assert = require('node:assert/strict');
const path = require('node:path');
const vm = require('node:vm');
const esbuild = require('esbuild');
const fs = require('node:fs');
const os = require('node:os');
const { bundleOptions } = require('../../tooling/scripts/build-vscode.cjs');

/** A configuration change event with VS Code's semantics: a section matches itself and its parents. */
// Windows can refuse a directory read for a moment while another test process holds it (#119).
async function buildRetryingLock(options) {
  for (let attempt = 1; ; attempt++) {
    try {
      return await esbuild.build(options);
    } catch (err) {
      if (attempt === 3 || !/Cannot read directory/.test(err.message)) throw err;
      await new Promise(resolve => setTimeout(resolve, 250 * attempt));
    }
  }
}

// Another test file can have migrated the data directory that all files share.
const ownDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent8-extension-data-'));
process.env.coagent8_DIR = ownDataDir;
test.after(() => fs.rmSync(ownDataDir, { recursive: true, force: true, maxRetries: 5 }));

function affects(...changed) {
  return {
    affectsConfiguration(section) {
      return changed.some(key => key === section || key.startsWith(section + '.'));
    },
  };
}

/** An activity record for this live process, with no process identity and no `storage`. */
function activityRecord() {
  return { pid: process.pid, identity: null, active: 1, updatedAt: Date.now() };
}

/** Marks work as running in a data directory; the returned function ends it. */
function writeActivity(dataDir) {
  const file = path.join(dataDir, 'activity', `${process.pid}-test.json`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(activityRecord()));
  return () => fs.rmSync(file);
}

const LABELS = { codex: 'Codex CLI', claude: 'Claude Code CLI', agy: 'Antigravity CLI' };
const VENDORS = { codex: 'openai.chatgpt', claude: 'anthropic.claude-code', agy: 'google.google-antigravity' };
const SEPARATOR = -1;

class MockPathAdapter {
  constructor(initialPath = 'C:\\Tools', initialKind = 'REG_SZ', isWin = true) {
    this.pathValue = initialPath;
    this.pathKind = initialKind;
    this.win = isWin;
    this.writes = [];
    this.broadcasts = [];
  }
  isWindows() {
    return this.win;
  }
  ownsHome() {
    return true;
  }
  async readUserPath() {
    if (this.pathValue === null) return null;
    return { value: this.pathValue, kind: this.pathKind };
  }
  async writeUserPath(value, kind) {
    this.writes.push({ value, kind });
    this.pathValue = value;
    this.pathKind = kind;
  }
  async broadcastEnvironmentChange(timeoutMs) {
    this.broadcasts.push(timeoutMs);
    return true;
  }
}

/**
 * Puts a file where the activity folder of a data directory belongs: every system refuses to list it, also for root.
 * @returns `looks` counts the refused listings; `end` lets the folder be read again.
 */
function blockActivity(t, dataDir) {
  const folder = path.join(dataDir, 'activity');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(folder, '');
  const list = fs.readdirSync;
  let looks = 0;
  const { mock } = t.mock.method(fs, 'readdirSync', (target, ...rest) => {
    if (path.resolve(String(target)) === path.resolve(folder)) looks++;
    return list(target, ...rest);
  });
  return {
    looks: () => looks,
    end() {
      mock.restore();
      fs.rmSync(folder);
    },
  };
}

/** Waits until `isTrue`; the limit is far above what a loaded machine needs. */
async function waitUntil(isTrue, what) {
  for (const deadline = Date.now() + 15_000; !isTrue();) {
    assert.ok(Date.now() < deadline, `not in time: ${what}`);
    await new Promise(resolve => setTimeout(resolve, 10));
  }
}

const aboutActivity = warnings => warnings.filter(message => /activity/.test(message));
const aboutRunningTasks = notifications => notifications.filter(({ message }) => /running CoAgent8 tasks/.test(message));
/** More listings than one look with its repeated tries makes, so that several polls have passed. */
const SEVERAL_LOOKS = 16;

/**
 * Activates the bundled extension against a scripted VS Code API and runs one command.
 * @param steps - Answers for the pickers in order: `{ client }`, `{ action }` or `{ label }` (a
 * string or RegExp) accepts that line, `{ names }` accepts those packages of a multi-select
 * picker, `{ button }` presses a title-bar button by tooltip, and `null` or the end of the
 * list dismisses the picker.
 * @param skillProfile - Points the client roots at `home`, for checks that write skill packages.
 * @param nativeRemoval - Vendor extensions the user removes in the Extensions view after the
 * command, followed by Restart Extensions, which tells the extension API they are gone.
 * @param action - Answers for notices and confirmations: each takes the first offered choice listed.
 * @param installed - CLIs installed before the command; `discoverable` CLIs are found once
 * installed, also by an installation the command starts.
 * @param registrations - Registration state per client: `owned`, `outdated` (owned for another
 * version), `manual` or `blocked`; others are absent.
 * @param extraInstallations - Installations besides the one in use, per client; one with
 * `requires` appears once that vendor extension is installed.
 */
async function runExtension({
  installed = ['codex', 'claude', 'agy'],
  steps = [],
  action,
  command = 'coagent8.manageClis',
  failInstall = false,
  blocked = [],
  jobHelperWarning,
  signedOut = [],
  vendorExtensions = [],
  discoverable = installed,
  welcomed = true,
  activationOnly = false,
  configPath = '',
  savedMcp = false,
  settingsChanged = false,
  dirtyFiles = [],
  legacyState = {},
  storedState,
  installs,
  home,
  awaitState = false,
  awaitNotifications = 0,
  awaitWarnings = 0,
  registrations = {},
  extensionApiLags = false,
  commands = {},
  extraInstallations = {},
  missingConfigured = [],
  openDialog,
  executableChecks = {},
  removalRuns = true,
  skillProfile = false,
  skillsSource = path.resolve(__dirname, '../../skills'),
  nativeRemoval = [],
  inputs = [],
  workspaceFolders = [],
  remoteName,
  deactivateOn,
  onWarning,
  onBeforeSkillApply,
  pathAdapter = new MockPathAdapter('C:\\Tools', 'REG_SZ'),
  editorSettings = {},
  extraAgyModels = [],
  codexEfforts = [],
  failSettingUpdate = false,
  onSettingUpdate,
  runtimeBundle,
  jobHelper,
  extensionVersion,
  useRealSetup = false,
  deferredClients = [],
  blockedClients = [],
  envOverrides = {},
  nodePath = 'node',
  awaitTimeoutMs,
  runtimeSwitchTimings,
  onAfterActivate,
} = {}) {
  const handlers = {},
    registrationsWritten = [],
    requests = [],
    errors = [],
    terminals = [],
    reports = [],
    progress = [],
    warnings = [],
    warningDetails = [],
    events = [],
    reveals = [],
    pickers = [];
  const inputBoxes = [],
    statusMessages = [],
    modelRuns = [],
    openedUrls = [],
    settingUpdates = [];
  const editorValues = { ...editorSettings };
  // Each prompt answers with the first scripted action it offers.
  const answer = offered => [].concat(action ?? []).find(choice => offered.includes(choice));
  const cleanupCalls = [];
  const notifications = [],
    legacyUpdates = [],
    openedFiles = [];
  const legacy = new Map(Object.entries(legacyState));
  const started = new Set(),
    removed = new Set(),
    extensionListeners = [],
    removedVendors = new Set();
  let savedListener, configurationListener, mcpProvider;
  let definitionChanges = 0;
  let selfExtension;
  const dispose = () => {};
  const vscode = {
    RelativePattern: class {
      constructor(base, pattern) {
        Object.assign(this, { base, pattern });
      }
    },
    ThemeIcon: class {
      constructor(id) {
        this.id = id;
      }
    },
    QuickInputButtons: { Back: { tooltip: 'Back' } },
    QuickPickItemKind: { Separator: SEPARATOR, Default: 0 },
    ConfigurationTarget: { Global: 1, Workspace: 2, WorkspaceFolder: 3 },
    Uri: {
      file(file) {
        return {
          fsPath: file,
          toString() {
            return require('node:url').pathToFileURL(file).href;
          },
        };
      },
      parse(uri) {
        return {
          fsPath: uri,
          toString() {
            return uri;
          },
        };
      },
    },
    env: {
      ...(remoteName ? { remoteName } : {}),
      openExternal: async uri => {
        openedUrls.push(typeof uri === 'string' ? uri : uri.toString());
        return true;
      },
    },
    extensions: {
      getExtension(id) {
        if (id === 'okidev.coagent8-mcp') return selfExtension;
        return vendorExtensions.includes(id) ? { extensionPath: path.resolve('vendor', id), extensionUri: { scheme: 'file' } } : undefined;
      },
      onDidChange(listener) {
        extensionListeners.push(listener);
        return { dispose };
      },
    },
    ProgressLocation: { Notification: 15 },
    EventEmitter: class {
      event = () => {};
      fire() {
        definitionChanges++;
      }
      dispose() {}
    },
    McpStdioServerDefinition: class {
      constructor(label, command, args, env, version) {
        Object.assign(this, { label, command, args, env, version });
      }
    },
    workspace: {
      async openTextDocument(uri) {
        return { uri, text: fs.readFileSync(uri.fsPath, 'utf8') };
      },
      onDidChangeConfiguration(listener) {
        configurationListener = listener;
        return { dispose };
      },
      onDidChangeWorkspaceFolders() {
        return { dispose };
      },
      createFileSystemWatcher() {
        return {
          dispose,
          onDidChange(listener) {
            savedListener = listener;
            return { dispose };
          },
          onDidCreate() {
            return { dispose };
          },
          onDidDelete() {
            return { dispose };
          },
        };
      },
      getConfiguration() {
        return {
          get(key, fallback) {
            return key === 'nodePath' ? nodePath : key === 'configPath' ? configPath : fallback;
          },
          inspect(key) {
            return Object.hasOwn(editorValues, key) ? { globalValue: editorValues[key] } : {};
          },
          async update(key, value, target) {
            if (failSettingUpdate) throw new Error('fixture: settings are read-only');
            if (onSettingUpdate) await onSettingUpdate(key, value);
            settingUpdates.push({ key, value, target });
            if (value === undefined) delete editorValues[key];
            else editorValues[key] = value;
            if (configurationListener) await configurationListener(affects(`coagent8.${key}`));
          },
        };
      },
      workspaceFolders: workspaceFolders.map(folder => ({ uri: { fsPath: folder } })),
      textDocuments: dirtyFiles.map(file => ({ uri: { scheme: 'file', fsPath: file }, isDirty: true })),
    },
    lm: {
      registerMcpServerDefinitionProvider(_id, provider) {
        mcpProvider = provider;
        return { dispose };
      },
    },
    commands: {
      registerCommand(name, handler) {
        handlers[name] = handler;
        return { dispose };
      },
      async executeCommand(...args) {
        // A copy in this realm: option objects from the extension compare like plain values.
        requests.push(JSON.parse(JSON.stringify(args)));
        if (failInstall) throw new Error('fixture installation cancelled');
        if (args[0] === 'workbench.extensions.installExtension') {
          started.add(Object.keys(VENDORS).find(client => VENDORS[client] === args[1]));
          if (!extensionApiLags && !vendorExtensions.includes(args[1])) vendorExtensions = [...vendorExtensions, args[1]];
        }
        if (args[0] === 'workbench.extensions.uninstallExtension') vendorExtensions = vendorExtensions.filter(id => id !== args[1]);
      },
    },
    window: {
      // The view of running agents stays hidden here; vscode-agents-view.test.js covers it.
      createTreeView() {
        const event = () => ({ dispose });
        return { visible: false, onDidChangeVisibility: event, onDidCollapseElement: event, onDidExpandElement: event, dispose };
      },
      // Pickers open at once; one that loads its items is answered once it is enabled.
      createQuickPick() {
        const listeners = {};
        let enabled = true,
          fills = 0;
        const snapshot = { fills: 0 };
        pickers.push(snapshot);
        function respond(picker) {
          assert.equal(picker.ignoreFocusOut, true);
          assert.equal(picker.busy, false);
          Object.assign(snapshot, {
            title: picker.title,
            step: picker.step && `${picker.step}/${picker.totalSteps}`,
            placeholder: picker.placeholder,
            fills: ++fills,
            many: picker.canSelectMany,
            buttons: Array.from(picker.buttons, button => button.tooltip),
            items: Array.from(picker.items, item => ({
              client: item.client,
              label: item.label,
              description: item.description,
              detail: item.detail,
              action: item.action,
              separator: item.kind === SEPARATOR,
              ...(item.name ? { name: item.name, picked: Array.from(picker.selectedItems).includes(item) } : {}),
            })),
          });
          const step = steps.shift();
          if (!step) {
            listeners.hide();
            return;
          }
          if (step.before) step.before();
          if (step.button) {
            const button = picker.buttons.find(entry => entry.tooltip === step.button);
            assert.ok(button, `no ${step.button} button`);
            listeners.button(button);
            if (step.button === 'Show Details') picker.enabled = true;
            return;
          }
          if (step.names) {
            assert.equal(picker.canSelectMany, true);
            picker.selectedItems = picker.items.filter(entry => step.names.includes(entry.name));
            listeners.accept();
            return;
          }
          const item = picker.items.find(
            entry =>
              entry.kind !== SEPARATOR &&
              (step.client
                ? entry.client === step.client
                : step.action
                  ? entry.action === step.action
                  : step.label instanceof RegExp
                    ? step.label.test(entry.label)
                    : entry.label === step.label),
          );
          assert.ok(item, `no line for ${JSON.stringify(step)} in ${JSON.stringify(picker.items.map(entry => entry.label))}`);
          picker.selectedItems = [item];
          listeners.accept();
        }
        return {
          items: [],
          selectedItems: [],
          busy: false,
          ignoreFocusOut: false,
          canSelectMany: false,
          matchOnDescription: false,
          buttons: [],
          dispose,
          show() {
            events.push('show');
            // A picker with known items is answered at once; a loading one once it is enabled.
            if (this.busy) assert.equal(enabled, false);
            else setImmediate(() => respond(this));
          },
          hide() {
            listeners.hide();
          },
          onDidAccept(listener) {
            listeners.accept = listener;
            return { dispose };
          },
          onDidHide(listener) {
            listeners.hide = listener;
            return { dispose };
          },
          onDidTriggerButton(listener) {
            listeners.button = listener;
            return { dispose };
          },
          onDidTriggerItemButton(listener) {
            listeners.itemButton = listener;
            return { dispose };
          },
          get enabled() {
            return enabled;
          },
          set enabled(value) {
            enabled = value;
            if (value) setImmediate(() => respond(this));
          },
        };
      },
      async showOpenDialog() {
        events.push('open-dialog');
        return openDialog === undefined ? undefined : [{ fsPath: openDialog }];
      },
      async showInformationMessage(message, ...actions) {
        notifications.push({ message, actions });
        // VS Code deactivates while the notice is open; the command resumes afterwards.
        if (deactivateOn?.test(message)) void module.exports.deactivate();
        return answer(actions);
      },
      async showTextDocument(document) {
        openedFiles.push(document);
      },
      async showWarningMessage(message, ...rest) {
        warnings.push(message);
        if (deactivateOn?.test(message)) void module.exports.deactivate();
        warningDetails.push(rest.find(item => typeof item === 'object')?.detail);
        const choice = answer(rest.filter(item => typeof item === 'string'));
        if (onWarning) await onWarning({ message, choice });
        return choice;
      },
      // The user cancels a wait that does not succeed on its first check.
      async withProgress(options, task) {
        progress.push(options.title);
        let cancelled = false;
        return task(
          { report() {} },
          {
            get isCancellationRequested() {
              return cancelled;
            },
            onCancellationRequested(listener) {
              setImmediate(() => {
                cancelled = true;
                listener();
              });
              return { dispose };
            },
          },
        );
      },
      createTerminal(options) {
        // An installer or removal opened here counts as run by the user.
        const target = Object.keys(LABELS).find(
          client => options.name === `Install ${LABELS[client]}` || options.name === `Remove ${LABELS[client]}`,
        );
        if (target && options.name.startsWith('Install')) started.add(target);
        if (target && options.name.startsWith('Remove') && removalRuns) removed.add(target);
        const terminal = {
          options,
          dispose,
          show() {},
          sendText(command, execute) {
            Object.assign(this, { command, execute });
          },
        };
        terminals.push(terminal);
        return terminal;
      },
      createOutputChannel() {
        return {
          dispose,
          appendLine(line) {
            reports.push(line);
          },
          show(preserveFocus) {
            reveals.push(preserveFocus);
          },
        };
      },
      // Each input box takes the next scripted answer; undefined or the end of the list cancels it.
      async showInputBox(options) {
        const value = inputs.shift();
        inputBoxes.push({
          title: options.title,
          value: options.value,
          valid: value === undefined ? undefined : options.validateInput(value) === null,
        });
        return value;
      },
      setStatusBarMessage(message) {
        statusMessages.push(message);
        return { dispose };
      },
      async showErrorMessage(message) {
        errors.push(message);
      },
    },
  };
  const output = await buildRetryingLock({
    entryPoints: [path.resolve(__dirname, '../..', 'extensions/vscode/src/extension.ts')],
    bundle: true,
    write: false,
    platform: 'node',
    target: 'node24',
    format: 'cjs',
    external: ['vscode'],
    mainFields: ['module', 'main'],
    plugins: [
      {
        name: 'isolated-setup',
        setup(build) {
          build.onLoad({ filter: /[\\/]integrations[\\/]cleanup\.ts$/ }, () => ({
            contents:
              "export async function cleanupClients(options) { globalThis.setupFixture.recordCleanup({ clients: options.clients, apply: options.apply, origin: options.origin, uninstall: options.uninstall, actor: options.actor }); return { token: 'fixture-preview', results: (options.clients ?? ['codex', 'claude', 'agy']).map(client => ({ client, action: options.apply ? 'removed' : 'remove', message: 'fixture' })) }; } export function pruneUnreferencedRuntimes() {}",
            loader: 'js',
          }));
          if (!useRealSetup) {
            build.onLoad({ filter: /[\\/]integrations[\\/]setup\.ts$/ }, () => ({
              contents: fs.readFileSync(path.resolve(__dirname, '../fixtures/vscode-extension/setup.js'), 'utf8'),
              loader: 'js',
            }));
          }
          if (extensionVersion) {
            build.onLoad({ filter: /[\\/]package\.json$/ }, () => ({
              contents: JSON.stringify({ version: extensionVersion }),
              loader: 'json',
            }));
          }
          // The extension's own subprocess runs the bundled runtime's `models --json`.
          build.onResolve({ filter: /execution[\\/]process\.js$/ }, args =>
            args.importer.endsWith('extension.ts') ? { path: 'model-runtime', namespace: 'fixture' } : undefined,
          );
          build.onLoad({ filter: /^model-runtime$/, namespace: 'fixture' }, () => ({
            contents:
              'export function runCommand(command, args, options) { return globalThis.setupFixture.runModels(command, args, options); }',
            loader: 'js',
          }));
        },
      },
    ],
  });
  const module = { exports: {} };
  const found = client => discoverable.includes(client) && (installed.includes(client) || started.has(client)) && !removed.has(client);
  const fixture = {
    commands,
    extraInstallations,
    missingConfigured,
    executableChecks,
    registrationStates: registrations,
    deferredClients,
    blockedClients,
    vendorRoots: Object.values(VENDORS).map(id => path.resolve('vendor', id)),
    installedVendors: () => vendorExtensions,
    found,
    // The standalone file of a CLI whose removal ran is gone.
    removedFile: (client, file) => removed.has(client) && file === path.resolve('fixture-' + client),
    // The vendor extension's copy is gone once the extension was removed.
    vendorGone: client => removedVendors.has(VENDORS[client]),
    statusOf(client) {
      const present = installed.includes(client) && !removed.has(client),
        signedIn = !signedOut.includes(client);
      const status = {
        client,
        installed: present,
        compatibility: present ? 'supported' : 'unknown',
        authentication: signedIn ? 'authenticated' : 'unauthenticated',
        ready: present && signedIn,
        registered: registrations[client] !== undefined,
        action: blocked.includes(client) ? 'blocked' : 'missing',
        message: 'fixture',
        ...(jobHelperWarning ? { jobHelperWarning } : {}),
      };
      // A CLI installed during the command is found, compatible and not yet signed in.
      return !present && found(client)
        ? { ...status, installed: true, compatibility: 'supported', authentication: 'unknown', ready: false }
        : status;
    },
    recordClients(clients) {
      registrationsWritten.push(Array.from(clients));
    },
    recordCleanup(call) {
      cleanupCalls.push({
        clients: call.clients && Array.from(call.clients),
        apply: call.apply,
        ...(call.uninstall ? { origin: call.origin, uninstall: true } : {}),
        ...(call.actor ? { actor: call.actor } : {}),
      });
    },
    recordEvent(name) {
      events.push(name);
    },
    async runModels(command, args, options) {
      modelRuns.push({
        args: Array.from(args).slice(1),
        config: options.env.coagent8_CONFIG,
        editorSettings: options.env.coagent8_EDITOR_SETTINGS ? JSON.parse(options.env.coagent8_EDITOR_SETTINGS) : {},
      });
      return {
        status: 'completed',
        exitCode: 0,
        stdout: JSON.stringify(
          fixtureModelReport(options.env.coagent8_CONFIG, options.env.coagent8_EDITOR_SETTINGS, extraAgyModels, codexEfforts),
        ),
        stderr: '',
      };
    },
  };
  vm.runInNewContext(output.outputFiles[0].text, {
    module,
    exports: module.exports,
    __dirname: path.resolve(__dirname, '../../dist'),
    __filename: path.resolve(__dirname, '../../dist/extension.js'),
    process,
    Buffer,
    setupFixture: fixture,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    setImmediate,
    performance,
    require(name) {
      if (name === 'vscode') return vscode;
      if (name === 'node:fs/promises' && onBeforeSkillApply) {
        const fsp = require('node:fs/promises');
        return {
          ...fsp,
          async link(src, dst) {
            if (typeof dst === 'string' && dst.endsWith(path.join('.coagent8', 'setup.lease'))) {
              await onBeforeSkillApply(dst);
            }
            return fsp.link(src, dst);
          },
        };
      }
      return require(name);
    },
  });
  if (typeof module.exports.setPathAdapterForTest === 'function') {
    module.exports.setPathAdapterForTest(pathAdapter);
  }
  if (typeof module.exports.setRuntimeSwitchTimingsForTest === 'function') {
    module.exports.setRuntimeSwitchTimingsForTest(runtimeSwitchTimings);
  }
  const extensionRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent8-extension-'));
  selfExtension = {
    extensionPath: extensionRoot,
    extensionUri: { scheme: 'file' },
    packageJSON: { version: extensionVersion ?? require('../../package.json').version },
  };
  // os.homedir() follows these; the real profile's ~/.coagent8 must never be touched.
  const homeDir = home ?? path.join(extensionRoot, 'home');
  const savedHome = {
    HOME: process.env.HOME,
    USERPROFILE: process.env.USERPROFILE,
    ...Object.fromEntries(Object.keys(envOverrides).map(k => [k, process.env[k]])),
    ...(skillProfile
      ? {
          CODEX_HOME: process.env.CODEX_HOME,
          coagent8_CONFIG: process.env.coagent8_CONFIG,
          CODEX_CONFIG_PATH: process.env.CODEX_CONFIG_PATH,
          CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR,
          GEMINI_CLI_HOME: process.env.GEMINI_CLI_HOME,
        }
      : {}),
  };
  process.env.HOME = homeDir;
  process.env.USERPROFILE = homeDir;
  for (const [k, v] of Object.entries(envOverrides)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  if (skillProfile) {
    process.env.CODEX_HOME = path.join(homeDir, '.codex');
    process.env.coagent8_CONFIG = path.join(homeDir, '.coagent8/config.json');
    delete process.env.CODEX_CONFIG_PATH;
    delete process.env.CLAUDE_CONFIG_DIR;
    delete process.env.GEMINI_CLI_HOME;
  }
  // What CoAgent8 installed lives in ~/.coagent8, which survives an uninstall.
  const installsFile = path.join(homeDir, '.coagent8', 'installs.json');
  if (installs) {
    fs.mkdirSync(path.dirname(installsFile), { recursive: true });
    fs.writeFileSync(installsFile, JSON.stringify(installs));
  }
  // Onboarding state lives in the extension's global storage, which VS Code deletes on uninstall.
  const storage = path.join(extensionRoot, 'User/globalStorage/okidev.coagent8-mcp');
  const stateFile = path.join(storage, 'setup-state.json');
  const seeded = storedState ?? (welcomed ? { welcomed: true, pathPrompt: 'accepted' } : undefined);
  if (seeded) {
    fs.mkdirSync(storage, { recursive: true });
    fs.writeFileSync(stateFile, JSON.stringify(seeded));
  }
  const readState = () => (fs.existsSync(stateFile) ? fs.readFileSync(stateFile, 'utf8') : undefined);
  const initialState = readState();
  fs.mkdirSync(path.join(extensionRoot, 'dist'));
  fs.cpSync(skillsSource, path.join(extensionRoot, 'skills'), { recursive: true });
  const defaultFixtureRuntime = [
    "const rl = require('node:readline').createInterface({ input: process.stdin });",
    "rl.on('line', line => {",
    '  if (!line.trim()) return;',
    '  const msg = JSON.parse(line);',
    "  if (msg.method === 'initialize') process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { serverInfo: { name: 'coagent8' } } }) + '\\n');",
    "  else if (msg.method === 'tools/list') process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { tools: [{ name: 'doctor' }] } }) + '\\n');",
    '});',
  ].join('\n');
  fs.writeFileSync(path.join(extensionRoot, 'dist/index.cjs'), runtimeBundle ?? defaultFixtureRuntime);
  if (jobHelper) {
    const helper = path.join(extensionRoot, 'dist', `win32-${process.arch}`, 'coagent8-job.exe');
    fs.mkdirSync(path.dirname(helper), { recursive: true });
    fs.writeFileSync(helper, jobHelper);
  }
  const context = {
    subscriptions: [],
    globalStorageUri: { fsPath: storage },
    extensionPath: extensionRoot,
    globalState: {
      get(key) {
        return legacy.get(key);
      },
      async update(key, value) {
        legacyUpdates.push({ key, value });
        if (value === undefined) legacy.delete(key);
        else legacy.set(key, value);
      },
    },
    workspaceState: {
      get() {
        return undefined;
      },
      async update() {},
    },
    asAbsolutePath(relative) {
      return path.join(extensionRoot, relative);
    },
  };
  try {
    // VS Code awaits activation, which includes the first synchronization of the profile entry.
    await module.exports.activate(context);
    if (onAfterActivate) {
      await onAfterActivate({
        extensionRoot,
        homeDir,
        storage,
        fireExtensionsChange: () => Promise.all(extensionListeners.map(listener => listener())),
        fireConfigurationChange: (section = 'coagent8.configPath') => configurationListener(affects(section)),
        provideMcpServerDefinitions: () => mcpProvider?.provideMcpServerDefinitions() ?? [],
        whenIdle: () => module.exports.whenIdle(),
        getDefinitionChanges: () => definitionChanges,
        notifications,
        warnings,
        reports,
        setInstalledExtension(next) {
          selfExtension = next;
        },
        setVendorExtensions(next) {
          vendorExtensions = next;
        },
      });
    }
    if (!activationOnly) await handlers[command]();
    if (nativeRemoval.length) {
      for (const id of nativeRemoval) removedVendors.add(id);
      vendorExtensions = vendorExtensions.filter(id => !nativeRemoval.includes(id));
      await Promise.all(extensionListeners.map(listener => listener()));
    }
    if (settingsChanged) await configurationListener(affects('coagent8.configPath'));
    if (savedMcp) {
      const mcp = path.join(extensionRoot, 'User/mcp.json');
      fs.mkdirSync(path.dirname(mcp), { recursive: true });
      fs.writeFileSync(mcp, JSON.stringify({ servers: { coagent8: { command: 'fixture' } } }));
      await savedListener();
    }
    // Notices the extension does not wait for settle before the results are read.
    for (let turn = 0; turn < 5; turn++) await new Promise(resolve => setImmediate(resolve));
    // The welcome runs after activation; its locked state write completes asynchronously.
    const removing = () => (readState() ?? '').includes('removingExtensions');
    for (
      const deadline = Date.now() + (awaitTimeoutMs ?? (useRealSetup ? 15_000 : 2_000));
      (awaitState && readState() === initialState) ||
      (nativeRemoval.length && removing()) ||
      notifications.length < awaitNotifications ||
      warnings.length < awaitWarnings;
    ) {
      assert.ok(
        Date.now() < deadline,
        `the onboarding state or notification did not arrive: ${JSON.stringify({ errors, warnings, notifications, reports, state: readState() })}`,
      );
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    if (typeof module.exports.whenIdle === 'function') {
      await module.exports.whenIdle();
    }
    assert.deepEqual(steps, [], 'every scripted picker step was used');
    const finalState = readState();
    const state = finalState === undefined ? undefined : JSON.parse(finalState);
    const storageFiles = fs.existsSync(storage) ? fs.readdirSync(storage) : [];
    const installRecord = fs.existsSync(installsFile) ? JSON.parse(fs.readFileSync(installsFile, 'utf8')) : undefined;
    const configFile = configPath || path.join(homeDir, '.coagent8', 'config.json');
    // The parsed file; a test that writes malformed JSON reads its text instead.
    const configText = fs.existsSync(configFile) ? fs.readFileSync(configFile, 'utf8') : undefined;
    let config = configText;
    try {
      if (configText !== undefined) config = JSON.parse(configText);
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
    }
    const menus = pickers;
    return {
      inputBoxes,
      statusMessages,
      modelRuns,
      installs: installRecord,
      config,
      registrations: registrationsWritten,
      terminals,
      requests,
      errors,
      reports,
      cleanupCalls,
      progress,
      warnings,
      warningDetails,
      events,
      reveals,
      notifications,
      pickers,
      menus,
      state,
      stateChanged: finalState !== initialState,
      legacyUpdates,
      legacy,
      openedFiles,
      definitionChanges,
      storageFiles,
      pathAdapter,
      openedUrls,
      settingUpdates,
      editorValues,
    };
  } finally {
    if (typeof module.exports.setPathAdapterForTest === 'function') {
      module.exports.setPathAdapterForTest(undefined);
    }
    if (typeof module.exports.setRuntimeSwitchTimingsForTest === 'function') {
      module.exports.setRuntimeSwitchTimingsForTest(undefined);
    }
    for (const [key, value] of Object.entries(savedHome)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    for (const sub of context.subscriptions) {
      if (typeof sub?.dispose === 'function') {
        try {
          sub.dispose();
        } catch {}
      }
    }
    if (typeof module.exports.deactivate === 'function') {
      try {
        await module.exports.deactivate();
      } catch {}
    }
    fs.rmSync(extensionRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
}
/**
 * The model view `coagent8 models --json` returns for a configuration file: two Codex models
 * and one agy model, tagged by the file's lists, else by a 20 USD price rule.
 */
function fixtureModelReport(configFile, editorSettingsRaw, extraAgyModels = [], codexEfforts = []) {
  const parsed = fs.existsSync(configFile) ? JSON.parse(fs.readFileSync(configFile, 'utf8')) : {};
  const governance = parsed.governance ?? {};
  const editor = editorSettingsRaw ? JSON.parse(editorSettingsRaw) : {};
  const models = { allow: [], ask: [], deny: [], ...governance.models };
  const configuredDefault = id => {
    const fromEditor = editor[`${id}.defaultModel`];
    if (typeof fromEditor === 'string' && fromEditor !== '') return { model: fromEditor, source: 'editor' };
    const fromFile = parsed.backends?.[id]?.defaultModel;
    return fromFile ? { model: fromFile, source: 'config' } : undefined;
  };
  const codexDefault = configuredDefault('codex');
  const agyDefault = configuredDefault('agy');
  const agyCatalog = [{ model: 'gemini-3.8-flash', output: 3.75, defaultRuns: 'gemini-3.8-flash-low' }, ...extraAgyModels];
  const agyMatched = agyDefault
    ? agyCatalog.find(item => agyDefault.model === item.model || agyDefault.model.startsWith(`${item.model}-`))
    : agyCatalog[0];
  // `runs`: the name a default model runs as (agy's `<id>-<effort>`), which its rules see.
  // Like the real report, a codex row is evaluated at the configured default effort it accepts (#294).
  const codexConfiguredEffort = parsed.backends?.codex?.defaultEffort;
  const row = (backend, model, output, { runs, efforts = [], effortRequired = false, ...extra } = {}) => {
    const effort = backend === 'codex' && efforts.includes(codexConfiguredEffort) ? codexConfiguredEffort : undefined;
    const ownNames = [runs ?? model, model];
    const names = [...(effort ? [`${model}-${effort}`] : []), ...ownNames];
    const rule = ['deny', 'ask', 'allow'].find(name => models[name].some(listed => names.includes(listed)));
    // The model's own rule (the entry the actions change) and a rule naming only the effort variant.
    const modelRule = ['deny', 'ask', 'allow'].find(name => models[name].some(listed => ownNames.includes(listed)));
    const ruleEntry = modelRule && models[modelRule].find(listed => ownNames.includes(listed));
    const variantRule = effort && ['deny', 'ask', 'allow'].find(name => models[name].includes(`${model}-${effort}`));
    const required = rule
      ? rule === 'ask'
      : output === null || output >= (governance.askAbovePrice === undefined ? 20 : (governance.askAbovePrice ?? Infinity));
    const basis = rule ?? (output === null ? 'unpriced' : required ? 'above-limit' : 'priced');
    return {
      backend,
      model,
      efforts,
      ...(effortRequired ? { effortRequired } : {}),
      price: { outputUsdPerMTok: output, match: output === null ? 'unknown' : 'exact' },
      approval: {
        required,
        denied: rule === 'deny',
        basis,
        reason: 'fixture',
        rememberable: false,
        ...(ruleEntry ? { ruleEntry, modelRule } : {}),
        ...(variantRule ? { effortRule: { rule: variantRule, entry: `${model}-${effort}` } } : {}),
        ...(effort ? { effort } : {}),
      },
      ...extra,
    };
  };
  return {
    scope: 'models',
    prices: null,
    recommendations: [],
    backends: {
      codex: {
        installed: true,
        allowed: true,
        defaultModel: codexDefault ?? { model: 'gpt-6-luna', source: 'catalog' },
      },
      claude: { installed: false, allowed: true },
      agy: {
        installed: true,
        allowed: true,
        defaultModel: agyDefault ?? { model: 'gemini-3.8-flash-low', source: 'catalog' },
      },
    },
    selection: [
      row('codex', 'gpt-6-luna', 0.5, {
        efforts: codexEfforts,
        ...(codexDefault
          ? codexDefault.model === 'gpt-6-luna'
            ? { defaultSource: codexDefault.source }
            : {}
          : { defaultSource: 'catalog' }),
      }),
      row('codex', 'gpt-6-astra', 50, {
        efforts: codexEfforts,
        ...(codexDefault?.model === 'gpt-6-astra' ? { defaultSource: codexDefault.source } : {}),
      }),
      row('codex', 'gpt-7-nova', null, {
        efforts: codexEfforts,
        ...(codexDefault?.model === 'gpt-7-nova' ? { defaultSource: codexDefault.source } : {}),
      }),
      ...agyCatalog.map(item => {
        const isDefault = item === agyMatched;
        const runs = isDefault ? (agyDefault?.model ?? item.defaultRuns) : undefined;
        return row('agy', item.model, item.output, {
          efforts: item.efforts ?? [],
          effortRequired: item.effortRequired ?? false,
          ...(isDefault ? { defaultSource: agyDefault ? agyDefault.source : 'catalog', ...(runs ? { runs } : {}) } : {}),
        });
      }),
    ],
  };
}
/** The actions of a menu's lines, information lines and separators left out. */
const actionsOf = menu => menu.items.filter(item => item.action).map(item => item.action);

test('the first activation checks the CLIs once and shows one notice; later activations start nothing', async () => {
  const none = await runExtension({ installed: [], welcomed: false, activationOnly: true, awaitState: true, awaitNotifications: 1 });
  assert.equal(none.notifications.length, 1);
  assert.deepEqual(none.notifications[0].actions, ['Manage CLIs']);
  assert.deepEqual(none.state, { welcomed: true }, 'recorded before the notice is answered');
  const ready = await runExtension({
    installed: ['codex'],
    welcomed: false,
    activationOnly: true,
    awaitState: true,
    awaitNotifications: 1,
  });
  assert.match(
    ready.notifications[0].message,
    /^CoAgent8 is ready with Codex CLI\. .* Manage CLIs installs or signs in Claude Code CLI, Antigravity CLI and adds CoAgent8 to the chats of Codex CLI\.$/,
  );
  assert.deepEqual(
    ready.notifications[0].actions,
    ['Manage CLIs', 'Show MCP Servers'],
    'one menu covers the missing CLIs and the CLI chats',
  );
  assert.equal(ready.terminals.length, 0);
  assert.equal(ready.reveals.length, 0);
  const registered = await runExtension({
    welcomed: false,
    activationOnly: true,
    awaitNotifications: 1,
    registrations: { codex: 'owned', claude: 'owned', agy: 'owned' },
  });
  assert.deepEqual(registered.notifications[0].actions, ['Show MCP Servers'], 'nothing to offer when every CLI is ready and in its chat');
  const manage = await runExtension({
    installed: ['codex'],
    welcomed: false,
    activationOnly: true,
    awaitNotifications: 1,
    action: 'Manage CLIs',
  });
  assert.deepEqual(manage.requests, [['coagent8.manageClis']]);
  for (const storedState of [{ welcomed: true }]) {
    const later = await runExtension({ installed: [], activationOnly: true, storedState });
    assert.equal(later.notifications.length, 0, JSON.stringify(storedState));
    assert.deepEqual(
      later.events,
      ['registrations'],
      'no CLI check after the first activation; only the chat configuration files are read',
    );
    assert.equal(later.stateChanged, false);
  }
});

test('activation migrates legacy CLI chat registrations once, then future updates show no Update CLI Chats or Restart Extensions prompt', async () => {
  // 1. Legacy registrations migrate automatically once; with a vendor extension, Restart Extensions is offered once.
  const migratedWithVendor = await runExtension({
    activationOnly: true,
    registrations: { codex: 'owned', claude: 'legacy', agy: 'legacy' },
    vendorExtensions: ['anthropic.claude-code'],
    awaitState: true,
    awaitNotifications: 1,
    action: 'Restart Extensions',
  });
  assert.equal(migratedWithVendor.warnings.length, 0, 'never shows Update CLI Chats warning');
  assert.deepEqual(migratedWithVendor.registrations, [['claude', 'agy']], 'only legacy owned clients migrated');
  assert.match(migratedWithVendor.notifications.at(-1).message, /^CoAgent8 updated in the chats of Claude Code CLI, Antigravity CLI\./);
  assert.deepEqual(migratedWithVendor.notifications.at(-1).actions, ['Restart Extensions', 'Show Details']);
  assert.deepEqual(migratedWithVendor.requests, [['workbench.action.restartExtensionHost']]);
  assert.equal(Object.keys(migratedWithVendor.state.updateOffered).length, 2);
  assert.match(migratedWithVendor.state.updateOffered.claude, /#[0-9a-f]{64}$/);
  assert.match(migratedWithVendor.state.updateOffered.agy, /#[0-9a-f]{64}$/);
  assert.equal(migratedWithVendor.state.updateOffered.codex, undefined);

  // 2. Without vendor chat extensions, migration informs without Restart Extensions.
  const migratedTerminalOnly = await runExtension({
    activationOnly: true,
    registrations: { claude: 'legacy' },
    awaitState: true,
    awaitNotifications: 1,
  });
  assert.equal(migratedTerminalOnly.warnings.length, 0);
  assert.deepEqual(migratedTerminalOnly.registrations, [['claude']]);
  assert.deepEqual(migratedTerminalOnly.notifications.at(-1).actions, ['Show Details']);

  // 3. After migration, activating a newer extension version with stable registrations changes nothing and shows no prompts.
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent8-ext-update-'));
  try {
    const first = await runExtension({
      home,
      activationOnly: true,
      registrations: { codex: 'owned', claude: 'owned', agy: 'owned' },
      vendorExtensions: ['anthropic.claude-code', 'openai.chatgpt'],
    });
    assert.deepEqual(first.warnings, []);
    assert.deepEqual(first.notifications, []);
    assert.deepEqual(first.registrations, []);
    assert.deepEqual(first.requests, []);
    const pointerFile = path.join(home, '.coagent8', 'runtime', 'current', 'pointer.json');
    assert.ok(fs.existsSync(pointerFile), 'stable pointer installed on activation');
    const launcherFile = path.join(home, '.coagent8', 'runtime', 'current', 'index.cjs');
    assert.ok(fs.existsSync(launcherFile), 'stable launcher installed on activation');
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }

  // 4. Multi-root window also migrates legacy entries cleanly.
  const roots = await runExtension({
    activationOnly: true,
    workspaceFolders: [path.resolve('one'), path.resolve('two')],
    registrations: { claude: 'legacy' },
    awaitNotifications: 1,
  });
  assert.deepEqual(roots.errors, [], 'a multi-root window migrates legacy registrations too');
  assert.deepEqual(roots.registrations, [['claude']]);
});

test('activation migrates legacy CLI registration, then newer real bundle updates pointer/launcher with zero registration byte changes or prompts', async t => {
  const cp = require('node:child_process');
  const { createHash } = require('node:crypto');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent8-ext-real-update-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));

  const distBundle = path.resolve(__dirname, '../../dist/index.cjs');
  const baseBytes = fs.readFileSync(distBundle, 'utf8');
  // A packaged bundle names the digest of the job helper beside it; setup warns without such a pair.
  const jobHelper = 'synthetic job helper';
  const named = createHash('sha256').update(jobHelper).digest('hex');
  const bundleV1 = baseBytes + `\n// real bundle v1 ${named}\n`;
  const bundleV2 = baseBytes + `\n// real bundle v2 ${named}\n`;
  const digestV1 = createHash('sha256').update(bundleV1).digest('hex');
  const digestV2 = createHash('sha256').update(bundleV2).digest('hex');

  const legacyRuntime = path.join(home, '.coagent8', 'runtime', digestV1, 'index.cjs');
  fs.mkdirSync(path.dirname(legacyRuntime), { recursive: true });
  fs.writeFileSync(legacyRuntime, bundleV1);
  const claudeFile = path.join(home, '.claude.json');
  const legacyEntry = { command: process.execPath, args: [legacyRuntime] };
  fs.writeFileSync(claudeFile, JSON.stringify({ mcpServers: { coagent8: legacyEntry } }, null, 2));

  const cliFixture = path.resolve(__dirname, '../fixtures/setup-cli/client.cjs');
  const envOverrides = {
    CODEX_PATH: cliFixture,
    CLAUDE_PATH: cliFixture,
    AGY_PATH: cliFixture,
    SETUP_FIXTURE_HOME: home,
    CODEX_HOME: undefined,
    CODEX_CONFIG_PATH: undefined,
    CLAUDE_CONFIG_DIR: undefined,
    GEMINI_CLI_HOME: undefined,
    coagent8_CONFIG: undefined,
    coagent8_DIR: undefined,
  };

  // 1. First activation migrates legacy claude registration to stable launcher at v0.7.0
  const first = await runExtension({
    home,
    activationOnly: true,
    useRealSetup: true,
    extensionVersion: '0.7.0',
    runtimeBundle: bundleV1,
    jobHelper,
    nodePath: process.execPath,
    envOverrides,
    awaitState: true,
    awaitNotifications: 1,
  });
  assert.deepEqual(first.errors, []);
  assert.deepEqual(first.warnings, []);
  assert.equal(first.notifications.length, 1);
  assert.match(first.notifications[0].message, /CoAgent8 updated in the chats of Claude Code CLI\./);
  assert.match(first.state.updateOffered.claude, new RegExp(`^0\\.7\\.0#${digestV1}$`));

  const migratedBytes = fs.readFileSync(claudeFile, 'utf8');
  const launcherFile = path.join(home, '.coagent8', 'runtime', 'current', 'index.cjs');
  const pointerFile = path.join(home, '.coagent8', 'runtime', 'current', 'pointer.json');
  assert.equal(JSON.parse(migratedBytes).mcpServers.coagent8.args[0], launcherFile);
  assert.equal(JSON.parse(fs.readFileSync(pointerFile, 'utf8')).digest, digestV1);

  const childEnv = {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    coagent8_DIR: path.join(home, 'data'),
    coagent8_CONFIG: path.join(home, 'config.json'),
  };
  const docV1 = cp.spawnSync(process.execPath, [launcherFile, 'doctor', '--scope', 'health', '--json'], {
    env: childEnv,
    encoding: 'utf8',
    windowsHide: true,
    timeout: 15_000,
  });
  assert.equal(docV1.status, 0, docV1.stderr);
  assert.equal(JSON.parse(docV1.stdout).runtime_path, path.join('~', '.coagent8', 'runtime', digestV1, 'index.cjs'));

  // 2. Second activation with a newer real runtime bundle leaves registration bytes unchanged, shows no prompts, and switches launcher to v2
  const second = await runExtension({
    home,
    activationOnly: true,
    useRealSetup: true,
    extensionVersion: '0.8.0',
    runtimeBundle: bundleV2,
    jobHelper,
    nodePath: process.execPath,
    storedState: first.state,
    envOverrides,
  });
  assert.deepEqual(second.errors, []);
  assert.deepEqual(second.warnings, []);
  assert.deepEqual(second.notifications, []);
  assert.deepEqual(second.requests, []);
  assert.equal(fs.readFileSync(claudeFile, 'utf8'), migratedBytes, 'registration bytes unchanged on update');
  const pointerV2 = JSON.parse(fs.readFileSync(pointerFile, 'utf8'));
  assert.equal(pointerV2.version, '0.8.0');
  assert.equal(pointerV2.digest, digestV2);

  const docV2 = cp.spawnSync(process.execPath, [launcherFile, 'doctor', '--scope', 'health', '--json'], {
    env: childEnv,
    encoding: 'utf8',
    windowsHide: true,
    timeout: 15_000,
  });
  assert.equal(docV2.status, 0, docV2.stderr);
  assert.equal(
    JSON.parse(docV2.stdout).runtime_path,
    path.join('~', '.coagent8', 'runtime', digestV2, 'index.cjs'),
    'stable launcher now starts the newer runtime',
  );
});

/** A bundle that answers the probe as a CoAgent8 server does; `marker` sets its digest. */
function respondingBundle(marker) {
  return [
    `// ${marker}`,
    "const rl = require('node:readline').createInterface({ input: process.stdin });",
    "rl.on('line', line => {",
    '  if (!line.trim()) return;',
    '  const msg = JSON.parse(line);',
    "  if (msg.method === 'initialize') process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { serverInfo: { name: 'coagent8' } } }) + '\\n');",
    "  else if (msg.method === 'tools/list') process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { tools: [{ name: 'doctor' }] } }) + '\\n');",
    '});',
  ].join('\n');
}

test('activation probes candidate before switching pointer and preserves incumbent on failure', async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent8-ext-probe-fail-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));

  const first = await runExtension({
    home,
    activationOnly: true,
    extensionVersion: '0.7.0',
    registrations: { codex: 'owned', claude: 'owned', agy: 'owned' },
  });
  assert.deepEqual(first.errors, []);
  const pointerFile = path.join(home, '.coagent8', 'runtime', 'current', 'pointer.json');
  const incumbent = JSON.parse(fs.readFileSync(pointerFile, 'utf8'));
  assert.equal(incumbent.version, '0.7.0');

  // Activating a newer broken candidate that fails MCP probe keeps the incumbent pointer
  const broken = await runExtension({
    home,
    activationOnly: true,
    extensionVersion: '0.8.0',
    runtimeBundle: 'process.exit(1);',
    registrations: { codex: 'owned', claude: 'owned', agy: 'owned' },
  });
  assert.deepEqual(broken.errors, ['CoAgent8: Probe process exited before completion.'], 'the unchanged entry is explained');
  const after = JSON.parse(fs.readFileSync(pointerFile, 'utf8'));
  assert.equal(after.version, '0.7.0');
  assert.equal(after.digest, incumbent.digest, 'incumbent pointer kept when candidate probe fails');
  assert.ok(
    broken.reports.some(line => line.includes('runtimeInstallError')),
    'probe failure recorded in setup log',
  );
});

test('migration records updateOffered per successfully migrated client and retries failed or deferred clients on later activation', async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent8-ext-retry-migration-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));

  // First activation: claude migrates, codex is deferred (preserved), agy is blocked; legacy string updateOffered is ignored
  const first = await runExtension({
    home,
    activationOnly: true,
    registrations: { codex: 'legacy', claude: 'legacy', agy: 'legacy' },
    deferredClients: ['codex'],
    blockedClients: ['agy'],
    storedState: { welcomed: true, pathPrompt: 'accepted', updateOffered: '0.7.0#legacy-string' },
    awaitState: true,
    awaitWarnings: 1,
  });
  assert.deepEqual(first.registrations, [['codex', 'claude', 'agy']]);
  assert.equal(first.state.updateOffered.codex, undefined, 'deferred client not marked complete');
  assert.equal(first.state.updateOffered.agy, undefined, 'blocked client not marked complete');
  assert.match(first.state.updateOffered.claude, /#[0-9a-f]{64}$/);

  // Second activation with same bundle: only codex and agy are retried, claude skipped
  const second = await runExtension({
    home,
    activationOnly: true,
    registrations: { codex: 'legacy', claude: 'legacy', agy: 'legacy' },
    storedState: first.state,
    awaitState: true,
    awaitNotifications: 1,
  });
  assert.deepEqual(second.registrations, [['codex', 'agy']], 'only previously deferred/failed clients retried');
  assert.match(second.state.updateOffered.codex, /#[0-9a-f]{64}$/);
  assert.match(second.state.updateOffered.agy, /#[0-9a-f]{64}$/);
  assert.match(second.state.updateOffered.claude, /#[0-9a-f]{64}$/);
});

test('an activation with a newer CLI chat registration offers no update or downgrade (FEEDBACK-061b2)', async () => {
  const result = await runExtension({ activationOnly: true, registrations: { codex: 'owned', claude: 'newer', agy: 'owned' } });
  assert.equal(result.warnings.length, 0, 'no update warning or downgrade offer shown for newer registration');
  assert.equal(result.state?.updateOffered, undefined);

  // Manage Coding CLIs describes newer version and does not offer bulk or single update for it
  const manage = await runExtension({ registrations: { codex: 'owned', claude: 'newer', agy: 'owned' }, command: 'coagent8.manageClis' });
  const claudeItem = manage.pickers[0].items.find(item => item.client === 'claude');
  assert.ok(claudeItem, 'Claude item listed');
  assert.match(claudeItem.description, /newer version/);
  assert.ok(
    !manage.pickers[0].items.some(item => item.label && item.label.includes('Update CoAgent8 in All CLI Chats')),
    'no bulk update offered',
  );
});

test('Update CoAgent8 in All CLI Chats updates only outdated clients leaving others untouched (FEEDBACK-061b)', async () => {
  const updated = await runExtension({
    registrations: { codex: 'owned', claude: 'outdated', agy: 'owned' },
    command: 'coagent8.manageClis',
    steps: [{ label: /\$\(sync\) Update CoAgent8 in All CLI Chats/ }],
  });
  assert.deepEqual(updated.registrations, [['claude']], 'only outdated client claude was passed to setupClients');
});

test('the extension keeps no state in globalState, which VS Code keeps after uninstall', async () => {
  const result = await runExtension({
    installed: ['codex'],
    welcomed: false,
    activationOnly: true,
    awaitNotifications: 1,
    legacyState: { unrelated: 'kept' },
  });
  assert.deepEqual(result.legacyUpdates, []);
  assert.deepEqual([...result.legacy], [['unrelated', 'kept']]);
});

test('Open Configuration creates defaults only when absent and opens malformed existing JSON unchanged', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent8-config-editor-'));
  const file = path.join(directory, 'custom', 'config.json');
  const previous = process.env.coagent8_CONFIG;
  process.env.coagent8_CONFIG = file;
  try {
    const created = await runExtension({ command: 'coagent8.openConfiguration' });
    assert.equal(created.errors.length, 0);
    assert.equal(created.openedFiles[0].uri.fsPath, file);
    const defaults = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.match(defaults.$schema, /schemas\/config.schema.json$/);
    delete defaults.$schema;
    assert.deepEqual(defaults, require('../../src/config.ts').validateConfig({}));
    fs.writeFileSync(file, '{ malformed existing configuration');
    const existing = await runExtension({ command: 'coagent8.openConfiguration' });
    assert.equal(existing.openedFiles[0].text, '{ malformed existing configuration');
    assert.equal(fs.readFileSync(file, 'utf8'), existing.openedFiles[0].text);
  } finally {
    if (previous === undefined) delete process.env.coagent8_CONFIG;
    else process.env.coagent8_CONFIG = previous;
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('Reset Configuration needs confirmation, keeps one backup and refuses unsaved edits', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent8-config-reset-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const file = path.join(directory, 'config.json');
  const first = '{ "schemaVersion": 1, "defaultBackend": "codex" }\n';
  fs.writeFileSync(file, first);
  const options = { command: 'coagent8.resetConfiguration', configPath: file };
  const cancelled = await runExtension(options);
  assert.equal(fs.readFileSync(file, 'utf8'), first);
  assert.equal(fs.existsSync(file + '.backup'), false);
  assert.match(cancelled.warnings[0], /config\.json\.backup, replacing an earlier backup/);
  const stopped = await runExtension({ ...options, action: 'Reset Configuration', deactivateOn: /^Reset / });
  assert.deepEqual(stopped.errors, []);
  assert.equal(fs.readFileSync(file, 'utf8'), first, 'a reset confirmed after deactivation began is not started');
  assert.equal(fs.existsSync(file + '.backup'), false);
  const dirty = await runExtension({ ...options, action: 'Reset Configuration', dirtyFiles: [file] });
  assert.match(dirty.errors[0], /Save or revert/);
  assert.equal(fs.readFileSync(file, 'utf8'), first);
  const reset = await runExtension({ ...options, action: ['Reset Configuration', 'Open Settings'] });
  assert.deepEqual(reset.errors, []);
  assert.equal(fs.readFileSync(file + '.backup', 'utf8'), first);
  const defaults = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.match(defaults.$schema, /schemas\/config\.schema\.json$/);
  delete defaults.$schema;
  assert.deepEqual(defaults, require('../../src/config.ts').validateConfig({}));
  assert.equal(reset.openedFiles[0].uri.fsPath, file);
  assert.deepEqual(reset.requests, [['coagent8.openSettings']]);
  const second = fs.readFileSync(file, 'utf8');
  await runExtension({ ...options, action: 'Reset Configuration' });
  assert.equal(fs.readFileSync(file + '.backup', 'utf8'), second, 'the next reset replaces the single backup');
  assert.deepEqual(
    fs.readdirSync(directory).sort(),
    ['config.json', 'config.json.backup'],
    'no lock, temporary or extra backup files remain',
  );
});

test('settings and MCP server commands open the native VS Code views', async () => {
  assert.deepEqual((await runExtension({ command: 'coagent8.openSettings' })).requests, [
    ['workbench.action.openSettings', '@ext:okidev.coagent8-mcp'],
  ]);
  assert.deepEqual((await runExtension({ command: 'coagent8.manageMcpServers' })).requests, [['workbench.mcp.listServer']]);
});

test('coagent8.openBugReport explicitly opens the GitHub bug report form URL and never opens automatically', async () => {
  const result = await runExtension({ command: 'coagent8.openBugReport' });
  assert.equal(result.openedUrls.length, 1);
  assert.equal(result.openedUrls[0], 'https://github.com/oktawianwybieralski/coagent8/issues/new?template=bug_report.yml');

  const remote = await runExtension({ command: 'coagent8.openBugReport', remoteName: 'ssh-remote' });
  assert.equal(remote.openedUrls.length, 1, 'openBugReport works in remote windows');
  assert.equal(remote.openedUrls[0], 'https://github.com/oktawianwybieralski/coagent8/issues/new?template=bug_report.yml');
  assert.equal(remote.warnings.length, 0, 'openBugReport emits no remote-window warning');

  const activationOnly = await runExtension({ activationOnly: true });
  assert.equal(activationOnly.openedUrls.length, 0, 'activation never opens external URLs automatically');

  const settings = await runExtension({ command: 'coagent8.openSettings' });
  assert.equal(settings.openedUrls.length, 0, 'routine commands never open external URLs automatically');
});

test('every registered command is contributed with a title and every contributed command is registered', () => {
  const source = fs.readFileSync(path.resolve(__dirname, '../../extensions/vscode/src/extension.ts'), 'utf8');
  const view = fs.readFileSync(path.resolve(__dirname, '../../extensions/vscode/src/agents-view.ts'), 'utf8');
  const registered = [
    ...[...source.matchAll(/register\(\s*'(coagent8\.[A-Za-z]+)'/g)].map(match => match[1]),
    ...[...view.matchAll(/register\('([A-Za-z]+)'/g)].map(match => `coagent8.agents.${match[1]}`),
  ].sort();
  const contributed = require('../../extensions/vscode/package.json').contributes.commands;
  assert.deepEqual(contributed.map(item => item.command).sort(), registered);
  // The Command Palette shows the category as a prefix: CoAgent8: Manage Coding CLIs.
  assert.ok(contributed.every(item => item.category === 'CoAgent8' && !item.title.startsWith('CoAgent8')));
});

test('the user configPath setting overrides the environment for editing and rejects relative paths', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent8-config-setting-'));
  const file = path.join(directory, 'custom configuration.json');
  const previous = process.env.coagent8_CONFIG;
  process.env.coagent8_CONFIG = path.join(directory, 'environment configuration.json');
  try {
    const result = await runExtension({ command: 'coagent8.openConfiguration', configPath: file });
    assert.equal(result.errors.length, 0);
    assert.equal(result.openedFiles[0].uri.fsPath, file);
    assert.equal(fs.existsSync(process.env.coagent8_CONFIG), false, 'the environment override must not be created instead');
    fs.writeFileSync(file, '{ malformed preserved');
    const existing = await runExtension({ command: 'coagent8.openConfiguration', configPath: file });
    assert.equal(existing.openedFiles[0].text, '{ malformed preserved');
    const invalid = await runExtension({ command: 'coagent8.openConfiguration', configPath: 'relative/config.json' });
    assert.match(invalid.errors[0], /absolute path/);
  } finally {
    if (previous === undefined) delete process.env.coagent8_CONFIG;
    else process.env.coagent8_CONFIG = previous;
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('settings and filesystem MCP changes invalidate provider definitions without restarting the window or other extensions', async () => {
  const settings = await runExtension({ activationOnly: true, settingsChanged: true });
  assert.equal(settings.definitionChanges, 1);
  assert.deepEqual(settings.requests, []);
  const saved = await runExtension({ activationOnly: true, savedMcp: true });
  assert.equal(saved.definitionChanges, 1, 'filesystem writes from the MCP UI also invalidate the provider');
  assert.deepEqual(saved.requests, []);
  assert.equal(saved.terminals.length, 0);
});

test('the CLI list opens before its checks and shows each CLI with its state and chat', async () => {
  const result = await runExtension({ signedOut: ['claude'], registrations: { codex: 'owned', agy: 'manual' } });
  assert.equal(result.events[0], 'registrations', 'activation reads the chat configuration files once');
  assert.deepEqual(result.events.slice(1, 4), ['show', 'status', 'registrations'], 'feedback appears before the bounded checks finish');
  const [list] = result.menus;
  assert.equal(list.title, 'Manage Coding CLIs');
  assert.deepEqual(
    list.items.map(item => [item.label, item.description]),
    [
      ['$(pass-filled) Codex CLI', 'Ready - in its chat'],
      ['$(warning) Claude Code CLI', 'Sign-in needed (unauthenticated) - not in its chat'],
      ['$(pass-filled) Antigravity CLI', 'Ready - in its chat (manual entry, kept)'],
      ['All CLIs', undefined],
      ['$(plug) Add CoAgent8 to All CLI Chats', 'Claude Code CLI'],
    ],
    'a compatible CLI needs no sign-in to be added; a manual entry stays',
  );
  assert.equal(list.items[0].detail, `Standalone CLI - ${path.resolve('fixture-codex')}`, 'the installation in use is under each CLI');
  const missing = await runExtension({ installed: [] });
  assert.ok(missing.menus[0].items.every(item => item.label.startsWith('$(circle-slash) ') && item.detail === undefined));
  assert.deepEqual(list.buttons, ['Check Again', 'Show Details'], 'the list has no Back button');
  assert.match(list.placeholder, /^Choose a CLI/);
  assert.deepEqual(result.notifications, [], 'a dismissed list changes nothing');
  assert.deepEqual(result.registrations, []);
  assert.deepEqual(result.cleanupCalls, []);
  assert.deepEqual(result.terminals, []);
  assert.ok(
    result.reveals.every(preserveFocus => preserveFocus === true),
    'revealing setup output must not dismiss the picker',
  );
  const all = await runExtension({ registrations: { codex: 'owned', claude: 'owned', agy: 'owned' } });
  assert.equal(all.menus[0].items.length, 3, 'no action for several chats when none has anything to do');
  assert.match(
    all.reports[0],
    /^\[\d\d:\d\d:\d\d\] Manage Coding CLIs - codex: ready, added to its chat; claude: ready, added to its chat; agy: ready, added to its chat$/,
  );
});
test('a CLI menu lists its installations first, the one in use marked, others as actions', async () => {
  const codex = path.join(path.resolve('vendor', 'openai.chatgpt'), 'bin', 'codex.exe');
  const extension = await runExtension({ commands: { codex }, vendorExtensions: ['openai.chatgpt'], steps: [{ client: 'codex' }] });
  assert.equal(extension.menus[0].items[0].detail, 'Codex (OpenAI) VS Code extension');
  assert.deepEqual(
    extension.menus[1].items.slice(0, 2).map(item => [item.label, item.description, item.action]),
    [
      ['Installations', undefined, undefined],
      ['$(pass-filled) Codex (OpenAI) VS Code extension', 'in use', undefined],
    ],
  );
  const npm = path.resolve('npm-claude.js');
  const two = await runExtension({
    extraInstallations: { claude: [{ kind: 'npm', executable: npm, file: npm }] },
    steps: [{ client: 'claude' }],
  });
  assert.deepEqual(
    two.menus[1].items.slice(1, 3).map(item => [item.label, item.description, item.action]),
    [
      ['$(pass-filled) Standalone CLI', `${path.resolve('fixture-claude')} - in use`, undefined],
      ['$(circle-large-outline) npm package', npm, 'use'],
    ],
  );
});
test('the title-bar buttons check again and show details without closing the list', async () => {
  const result = await runExtension({ steps: [{ button: 'Show Details' }, { button: 'Check Again' }] });
  assert.deepEqual(result.reveals, [true], 'details are revealed without taking focus');
  assert.equal(JSON.parse(result.reports[1]).length, 3, 'full evidence follows the summary line');
  assert.equal(result.events.filter(event => event === 'status').length, 2);
  assert.match(result.reports[2], /Manage Coding CLIs \(Check Again\) - /);
  assert.equal(result.menus[0].fills, 3, 'shown, re-enabled after Show Details, refilled by Check Again');
});
test('the actions for several CLI chats add or update every one at once without a modal', async () => {
  const added = await runExtension({
    steps: [{ label: '$(plug) Add CoAgent8 to All CLI Chats' }],
    signedOut: ['agy'],
    registrations: { codex: 'manual' },
    vendorExtensions: ['anthropic.claude-code'],
    action: 'Restart Extensions',
  });
  assert.deepEqual(added.registrations, [['claude', 'agy']]);
  assert.deepEqual(added.warnings, [], 'choosing the action is the confirmation');
  assert.deepEqual(added.progress, ['Updating CoAgent8 in CLI chats...']);
  assert.match(
    added.notifications.at(-1).message,
    /^CoAgent8 added to the chats of Claude Code CLI, Antigravity CLI\. Restart extensions so their VS Code chats load it/,
  );
  assert.deepEqual(added.requests, [['workbench.action.restartExtensionHost']]);
  assert.equal(added.menus.length, 1, 'the action closes the list');
  const updated = await runExtension({
    steps: [{ label: '$(sync) Update CoAgent8 in All CLI Chats' }],
    registrations: { codex: 'owned', claude: 'outdated', agy: 'owned' },
  });
  assert.equal(updated.menus[0].items.at(-1).description, 'Claude Code CLI');
  assert.deepEqual(updated.registrations, [['claude']]);
  assert.match(
    updated.notifications.at(-1).message,
    /^CoAgent8 updated in the chats of Claude Code CLI\. New terminal sessions have it\.$/,
  );
  assert.deepEqual(updated.notifications.at(-1).actions, ['Show Details'], 'no restart without a vendor chat extension');
});
test('a CLI menu reuses the list checks and offers only the actions its state allows', async () => {
  const ready = await runExtension({ steps: [{ client: 'codex' }], registrations: { codex: 'owned' } });
  const menu = ready.menus[1];
  assert.equal(menu.title, 'Codex CLI: Ready - in its chat');
  assert.deepEqual(menu.buttons, ['Back', 'Check Again', 'Show Details']);
  assert.ok(
    menu.items.every(item => item.detail === undefined),
    'no second lines',
  );
  assert.deepEqual(
    menu.items.map(item => (item.separator ? `-- ${item.label}` : item.label)),
    [
      '-- Installations',
      `$(pass-filled) Standalone CLI`,
      '-- Install',
      '$(extensions) Install VS Code Extension',
      '$(folder-opened) Choose Executable',
      '-- Skills',
      '$(book) Manage Skills',
      '-- Remove',
      '$(debug-disconnect) Remove CoAgent8 from Its Chat',
    ],
    'sections with icons; a section without actions is left out',
  );
  assert.equal(ready.events.filter(event => event === 'status').length, 1, 'the menu reuses the checks the list ran');
  const missing = await runExtension({ installed: ['claude'], steps: [{ client: 'codex' }] });
  assert.equal(missing.menus[1].title, 'Codex CLI: Not installed - not in its chat');
  assert.deepEqual(actionsOf(missing.menus[1]), ['installExtension', 'installStandalone', 'chooseExecutable', 'skills']);
  assert.ok(!missing.menus[1].items.some(item => item.separator && item.label === 'Installations'), 'no empty section');
  assert.equal(missing.menus[1].placeholder, 'Choose an action');
  const outdated = await runExtension({ signedOut: ['claude'], registrations: { claude: 'outdated' }, steps: [{ client: 'claude' }] });
  assert.deepEqual(actionsOf(outdated.menus[1]), ['installExtension', 'chooseExecutable', 'signIn', 'connect', 'skills', 'disconnect']);
  assert.equal(outdated.menus[1].items.find(item => item.action === 'connect').label, '$(sync) Update CoAgent8 in Its Chat');
  const manual = await runExtension({ registrations: { agy: 'manual' }, steps: [{ client: 'agy' }] });
  assert.deepEqual(
    actionsOf(manual.menus[1]),
    ['installExtension', 'chooseExecutable', 'skills'],
    'a manual entry is never replaced or removed',
  );
});
test('Back returns from a CLI menu to the list, which checks again; Check Again checks only that CLI', async () => {
  const result = await runExtension({ steps: [{ client: 'claude' }, { button: 'Check Again' }, { button: 'Back' }] });
  assert.equal(result.menus.length, 3);
  assert.equal(result.menus[1].fills, 2);
  assert.equal(result.menus[2].title, 'Manage Coding CLIs');
  assert.ok(result.reports.some(line => /\] Claude Code CLI \(Check Again\) - claude: ready$/.test(line)));
  assert.equal(result.events.filter(event => event === 'status').length, 3, 'list, Check Again, list again');
});
test('Add CoAgent8 to Its Chat registers the CLI and offers to restart its extension; the menu reopens', async () => {
  const result = await runExtension({
    steps: [{ client: 'claude' }, { action: 'connect' }],
    vendorExtensions: ['anthropic.claude-code'],
    action: 'Restart Extensions',
  });
  assert.deepEqual(result.registrations, [['claude']]);
  assert.deepEqual(result.cleanupCalls, []);
  assert.deepEqual(result.warnings, [], 'choosing the action is the confirmation');
  assert.match(
    result.notifications.at(-1).message,
    /^CoAgent8 added to the chats of Claude Code CLI\. Restart extensions so their VS Code chats load it/,
  );
  assert.deepEqual(result.notifications.at(-1).actions, ['Restart Extensions', 'Show Details']);
  assert.deepEqual(result.requests, [['workbench.action.restartExtensionHost']]);
  assert.deepEqual(result.reveals, [], 'the outcome is logged without opening the output');
  assert.equal(result.menus.length, 3, 'the menu reopens with fresh checks');
  const terminalOnly = await runExtension({ steps: [{ client: 'claude' }, { action: 'connect' }] });
  assert.match(
    terminalOnly.notifications.at(-1).message,
    /^CoAgent8 added to the chats of Claude Code CLI\. New terminal sessions have it\.$/,
  );
});
test('a missing Windows job helper is shown first, as a warning, with the setup outcome (#516)', async () => {
  const result = await runExtension({
    steps: [{ client: 'claude' }, { action: 'connect' }],
    jobHelperWarning: 'The job helper is missing: fixture.',
  });
  assert.equal(result.warnings.length, 1);
  assert.match(result.warnings[0], /^The job helper is missing: fixture\. CoAgent8 added to the chats of Claude Code CLI\./);
});
test('Remove CoAgent8 from Its Chat removes only the entry CoAgent8 wrote, tagged as the extension', async () => {
  const result = await runExtension({ registrations: { codex: 'owned' }, steps: [{ client: 'codex' }, { action: 'disconnect' }] });
  assert.deepEqual(result.cleanupCalls, [
    { clients: ['codex'], apply: undefined, actor: 'vscode-extension' },
    { clients: ['codex'], apply: 'fixture-preview', actor: 'vscode-extension' },
  ]);
  assert.match(result.notifications.at(-1).message, /^CoAgent8 removed from the chats of Codex CLI\. New terminal sessions have it\.$/);
  assert.deepEqual(result.registrations, []);
});
test('Sign In opens the sign-in command for review and checks again on request', async () => {
  const result = await runExtension({ signedOut: ['codex'], steps: [{ client: 'codex' }, { action: 'signIn' }], action: 'Check Now' });
  assert.equal(result.terminals.length, 1);
  assert.match(result.terminals[0].options.name, /^Sign in to Codex CLI/);
  assert.match(result.terminals[0].command, /'fixture-codex' 'login'$/);
  assert.equal(result.terminals[0].execute, false);
  assert.deepEqual(result.registrations, [], 'signing in never registers');
  assert.equal(result.events.filter(event => event === 'status').length, 2, 'the menu checks again after Check Now');
});
test('Install VS Code Extension installs the vendor extension for this machine and records it', async () => {
  const codex = path.join(path.resolve('vendor', 'openai.chatgpt'), 'bin', 'codex.exe');
  const result = await runExtension({
    installed: [],
    discoverable: ['codex'],
    commands: { codex },
    steps: [{ client: 'codex' }, { action: 'installExtension' }],
  });
  assert.deepEqual(
    result.requests,
    [['workbench.extensions.installExtension', 'openai.chatgpt', { donotSync: true }]],
    'machine-scoped: VS Code asks nothing about Settings Sync',
  );
  assert.deepEqual(result.installs, { installedExtensions: ['openai.chatgpt'] }, 'kept in ~/.coagent8, which survives an uninstall');
  assert.match(result.progress[0], /^Waiting for Codex CLI from the Codex \(OpenAI\) extension/);
  assert.deepEqual(result.registrations, [], 'installation never registers');
  assert.equal(result.menus[2].title, 'Codex CLI: Sign-in needed (unknown) - not in its chat', 'the menu reopens on the next steps');
  assert.deepEqual(actionsOf(result.menus[2]), [
    'installStandalone',
    'chooseExecutable',
    'signIn',
    'connect',
    'skills',
    'uninstallExtension',
  ]);
  const lagging = await runExtension({
    installed: [],
    discoverable: ['claude'],
    commands: { claude: path.resolve('vendor', 'anthropic.claude-code', 'claude.exe') },
    steps: [{ client: 'claude' }, { action: 'installExtension' }],
    extensionApiLags: true,
  });
  assert.deepEqual(
    lagging.installs,
    { installedExtensions: ['anthropic.claude-code'] },
    'recorded although the extension API does not list it yet',
  );
  const failed = await runExtension({ installed: [], steps: [{ client: 'codex' }, { action: 'installExtension' }], failInstall: true });
  // The fixture's error comes from another realm, so the extension shows its generic text.
  assert.deepEqual(failed.errors, ['Codex CLI: Action failed or was cancelled; retry.']);
  assert.equal(failed.installs, undefined);
  assert.equal(failed.menus.length, 3, 'the menu stays open to retry');
});
test('an extension copy installed beside a standalone CLI is selected only when the user chooses it', async () => {
  const extraInstallations = {
    codex: [
      {
        kind: 'vscode-extension',
        executable: 'vscode-extension',
        file: path.resolve('vendor', 'openai.chatgpt', 'bin', 'codex.exe'),
        requires: 'openai.chatgpt',
      },
    ],
  };
  const options = { extraInstallations, steps: [{ client: 'codex' }, { action: 'installExtension' }] };
  const used = await runExtension({ ...options, action: 'Use It' });
  const offer = used.notifications.find(item => /still uses/.test(item.message));
  assert.match(offer.message, /^Codex CLI still uses Standalone CLI - .*fixture-codex\. Use Codex \(OpenAI\) VS Code extension instead\?$/);
  assert.deepEqual(offer.actions, ['Use It', 'Keep Current']);
  assert.equal(used.config.backends.codex.executable, 'vscode-extension', 'the runtime uses the extension copy from now on');
  assert.deepEqual(used.installs, { installedExtensions: ['openai.chatgpt'] });
  const kept = await runExtension({ ...options, steps: [{ client: 'codex' }, { action: 'installExtension' }], action: 'Keep Current' });
  assert.equal(kept.config, undefined, 'the CLI in use stays');
});
test('a command that resumes after deactivation starts no new write and shows no error', async () => {
  const extraInstallations = {
    codex: [
      {
        kind: 'vscode-extension',
        executable: 'vscode-extension',
        file: path.resolve('vendor', 'openai.chatgpt', 'bin', 'codex.exe'),
        requires: 'openai.chatgpt',
      },
    ],
  };
  const stopped = await runExtension({
    extraInstallations,
    steps: [{ client: 'codex' }, { action: 'installExtension' }],
    action: 'Use It',
    deactivateOn: /still uses/,
  });
  assert.ok(
    stopped.notifications.some(item => /still uses/.test(item.message)),
    'the question was asked',
  );
  assert.equal(stopped.config, undefined, 'the executable choice is not written after deactivation');
  assert.deepEqual(stopped.errors, []);
});
test('Install Standalone CLI inserts the official installer for review and counts it once a check finds the CLI', async () => {
  const opened = await runExtension({
    installed: ['claude'],
    discoverable: ['claude'],
    steps: [{ client: 'agy' }, { action: 'installStandalone' }],
  });
  assert.equal(opened.terminals.length, 1);
  assert.equal(opened.terminals[0].options.name, 'Install Antigravity CLI');
  assert.match(opened.terminals[0].command, /https:\/\/antigravity\.google\/cli\/install\.(ps1|sh)/);
  assert.equal(opened.terminals[0].execute, false);
  assert.equal(opened.terminals[0].options.shellPath, process.platform === 'win32' ? 'powershell.exe' : '/bin/bash');
  assert.deepEqual(opened.notifications[0].actions, ['Check Now', 'Reload Window']);
  assert.deepEqual(opened.installs, { pendingClis: ['agy'] }, 'not installed until a check finds it');
  assert.deepEqual(opened.registrations, []);
  const found = await runExtension({
    installed: [],
    discoverable: ['claude'],
    steps: [{ client: 'claude' }, { action: 'installStandalone' }],
    action: 'Check Now',
  });
  assert.deepEqual(found.installs, { installedClis: ['claude'] });
  assert.equal(found.config, undefined, 'the only installation needs no selection');
  assert.ok(actionsOf(found.menus[2]).includes('uninstallStandalone'), 'the menu reopens with the removal of what it installed');
  const stale = await runExtension({
    installed: [],
    discoverable: [],
    steps: [{ client: 'claude' }, { action: 'installStandalone' }],
    action: 'Check Now',
  });
  assert.match(stale.warnings.at(-1), /^Claude Code CLI was not found\. Reload the window/);
  assert.deepEqual(stale.requests, []);
  const reloaded = await runExtension({
    installed: [],
    discoverable: [],
    steps: [{ client: 'claude' }, { action: 'installStandalone' }],
    action: ['Check Now', 'Reload Window'],
  });
  assert.deepEqual(reloaded.requests, [['workbench.action.reloadWindow']]);
  assert.equal(reloaded.menus.length, 2, 'a reload closes the menu');
});
test('an installer CoAgent8 opened counts once a later check finds its CLI, also after a reload', async () => {
  const reloaded = await runExtension({ installs: { pendingClis: ['claude', 'agy'] }, installed: ['claude'] });
  assert.deepEqual(reloaded.installs, { pendingClis: ['agy'], installedClis: ['claude'] });
  const legacy = await runExtension({ storedState: { welcomed: true, pendingClis: ['claude'] }, installed: ['claude'] });
  assert.deepEqual(
    legacy.installs,
    { installedClis: ['claude'] },
    'a list an earlier version kept in the extension storage moves to ~/.coagent8',
  );
  assert.deepEqual(legacy.state, { welcomed: true });
  const removed = await runExtension({
    installs: { installedExtensions: ['openai.chatgpt', 'anthropic.claude-code'] },
    vendorExtensions: ['anthropic.claude-code'],
  });
  assert.deepEqual(
    removed.installs,
    { installedExtensions: ['anthropic.claude-code'] },
    'a vendor extension removed in the meantime leaves the record',
  );
});
test('an unavailable preference for the extension copy is shown and replaced only by a standalone choice', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent8-missing-extension-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const client of ['claude', 'agy']) {
    const config = path.join(root, client + '.json');
    const content = JSON.stringify({ backends: { [client]: { executable: 'vscode-extension' } } });
    fs.writeFileSync(config, content);
    const options = { configPath: config, installed: [], discoverable: [], missingConfigured: [client] };
    const shown = await runExtension({ ...options, steps: [{ client }] });
    assert.match(
      shown.menus[1].items.find(item => item.label === '$(warning) Selected CLI unavailable here').description,
      / VS Code extension$/,
    );
    assert.ok(
      !shown.menus[1].items.some(item => item.label === '$(warning) Selected CLI not found'),
      'not reported as Selected CLI not found',
    );
    assert.ok(actionsOf(shown.menus[1]).includes('discovery'));
    await runExtension({ ...options, steps: [{ client }, { action: 'installExtension' }] });
    assert.equal(fs.readFileSync(config, 'utf8'), content, 'extension installation keeps the preference');
    const standalone = await runExtension({ ...options, steps: [{ client }, { action: 'installStandalone' }] });
    assert.equal(standalone.terminals.length, 1);
    assert.equal(
      JSON.parse(fs.readFileSync(config, 'utf8')).backends[client].executable,
      undefined,
      'standalone choice restores discovery',
    );
    assert.deepEqual(standalone.errors, []);
  }
});
test('a selection with the vendor extension installed or a custom path reports Selected CLI not found', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent8-missing-cli-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const extConfig = path.join(root, 'claude-ext.json');
  fs.writeFileSync(extConfig, JSON.stringify({ backends: { claude: { executable: 'vscode-extension' } } }));
  const extShown = await runExtension({
    configPath: extConfig,
    installed: [],
    discoverable: [],
    missingConfigured: ['claude'],
    vendorExtensions: ['anthropic.claude-code'],
    steps: [{ client: 'claude' }],
  });
  assert.ok(
    extShown.menus[1].items.some(item => item.label === '$(warning) Selected CLI not found'),
    'vendor extension installed reports Selected CLI not found',
  );
  assert.ok(
    !extShown.menus[1].items.some(item => item.label === '$(warning) Selected CLI unavailable here'),
    'vendor extension installed does not report unavailable here',
  );

  const pathConfig = path.join(root, 'claude-path.json');
  fs.writeFileSync(pathConfig, JSON.stringify({ backends: { claude: { executable: path.join(root, 'missing-claude') } } }));
  const pathShown = await runExtension({
    configPath: pathConfig,
    installed: [],
    discoverable: [],
    missingConfigured: ['claude'],
    steps: [{ client: 'claude' }],
  });
  assert.ok(
    pathShown.menus[1].items.some(item => item.label === '$(warning) Selected CLI not found'),
    'custom path reports Selected CLI not found',
  );
  assert.ok(
    !pathShown.menus[1].items.some(item => item.label === '$(warning) Selected CLI unavailable here'),
    'custom path does not report unavailable here',
  );
});
test('the Google Antigravity extension without its download yet offers no second installation', async () => {
  const result = await runExtension({
    installed: [],
    discoverable: [],
    vendorExtensions: ['google.google-antigravity'],
    steps: [{ client: 'agy' }],
  });
  assert.match(result.menus[0].items.find(item => item.client === 'agy').description, /^Downloading - /);
  assert.deepEqual(actionsOf(result.menus[1]), ['chooseExecutable', 'skills']);
  assert.match(result.menus[1].placeholder, /downloads this CLI when its view first opens$/);
  const downloaded = await runExtension({
    discoverable: ['agy'],
    commands: { agy: path.resolve('vendor', 'google.google-antigravity', 'agy.exe') },
    steps: [{ client: 'agy' }],
  });
  assert.match(
    downloaded.menus[0].items.find(item => item.client === 'agy').detail,
    /^Standalone CLI - ~\/\.gemini\/bin\/agy/,
    'without the Google extension its binary is a standalone CLI',
  );
});
test('another installation is selected in config.json from its line; automatic discovery removes the choice', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent8-executable-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  const file = path.join(directory, 'config.json');
  const extraInstallations = {
    claude: [
      { kind: 'vscode-extension', executable: 'vscode-extension', file: path.resolve('vendor', 'anthropic.claude-code', 'claude.exe') },
    ],
  };
  const used = await runExtension({
    configPath: file,
    extraInstallations,
    steps: [{ client: 'claude' }, { label: /Claude Code \(Anthropic\) VS Code extension$/ }],
  });
  const line = used.menus[1].items.find(item => item.action === 'use');
  assert.equal(line.label, '$(circle-large-outline) Claude Code (Anthropic) VS Code extension');
  assert.equal(line.description, undefined, 'an extension copy needs no path');
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).backends.claude.executable, 'vscode-extension');
  assert.ok(actionsOf(used.menus[2]).includes('discovery'), 'the menu reopens with the choice set');
  assert.match(used.menus[2].items[1].description, /in use, selected$/);
  const single = await runExtension({ configPath: file, steps: [{ client: 'claude' }] });
  assert.ok(!actionsOf(single.menus[1]).includes('discovery'), 'with one installation the selection changes nothing');
  const discovery = await runExtension({ configPath: file, extraInstallations, steps: [{ client: 'claude' }, { action: 'discovery' }] });
  assert.deepEqual(discovery.errors, []);
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).backends.claude.executable, undefined);
});
test('Choose Executable uses a file only after the compatibility check accepts it', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent8-choose-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const chosen = path.join(directory, 'tools', 'codex.exe');
  const accepted = await runExtension({
    configPath: path.join(directory, 'accepted.json'),
    openDialog: chosen,
    steps: [{ client: 'codex' }, { action: 'chooseExecutable' }],
  });
  assert.equal(accepted.config.backends.codex.executable, chosen);
  assert.ok(accepted.progress.includes('Checking codex.exe...'));
  assert.match(accepted.notifications.at(-1).message, /^Codex CLI now uses Standalone CLI - .*codex\.exe 9\.9\.9\.$/);
  const refused = await runExtension({
    configPath: path.join(directory, 'refused.json'),
    openDialog: chosen,
    executableChecks: { [chosen]: 'codex.exe is not a compatible codex CLI: Required CLI controls are missing.' },
    steps: [{ client: 'codex' }, { action: 'chooseExecutable' }],
  });
  assert.match(refused.errors[0], /^Codex CLI: codex\.exe is not a compatible codex CLI/);
  assert.equal(refused.config, undefined, 'config.json is not changed');
  assert.equal(refused.menus.length, 3, 'the menu reopens');
  const cancelled = await runExtension({
    configPath: path.join(directory, 'cancelled.json'),
    steps: [{ client: 'codex' }, { action: 'chooseExecutable' }],
  });
  assert.ok(cancelled.events.includes('open-dialog'));
  assert.ok(!cancelled.events.includes('check-executable'));
  assert.equal(cancelled.config, undefined);
});
test('Manage Skills installs and toggles only selected packages; picker cancellation keeps persisted bytes', async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent8-ui-skills-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const file = path.join(home, '.gemini/config/skills/coagent8-review/SKILL.md');
  const archived = path.join(home, '.coagent8/disabled-skills/agy/coagent8-review/SKILL.md');
  const options = { home, skillProfile: true, command: 'coagent8.manageSkills' };
  const run = (action, extra = {}) =>
    runExtension({ ...options, steps: [{ client: 'agy' }, { action }, { names: ['coagent8-review'] }], ...extra });
  const installed = await run('install');
  assert.deepEqual(installed.errors, []);
  assert.equal(
    installed.menus[0].items.find(item => item.client === 'agy').description,
    '0 enabled - 9 not installed',
    'each CLI shows its packages',
  );
  assert.deepEqual(
    installed.menus[1].items.map(item => item.action),
    ['install'],
    'only actions with packages to change are offered',
  );
  assert.deepEqual(
    installed.menus[1].items.map(item => [item.label, item.description]),
    [['$(cloud-download) Install / Update', '9 to install or update']],
    'an icon and the number of packages it changes',
  );
  assert.equal(installed.menus[0].items.find(item => item.client === 'agy').label, '$(circle-large-outline) Antigravity CLI');
  assert.equal(installed.menus[1].placeholder, '0 enabled - 9 not installed');
  assert.ok(installed.menus[2].many && installed.menus[2].items.every(item => item.picked), 'every package starts selected');
  assert.equal(fs.existsSync(file), true);
  assert.deepEqual(fs.readdirSync(path.dirname(path.dirname(file))), ['coagent8-review']);
  assert.deepEqual(installed.registrations, [], 'skill management never changes MCP registration');
  const config = fs.readFileSync(path.join(home, '.coagent8/config.json'));
  const state = fs.readFileSync(path.join(home, '.coagent8/setup.json'));
  for (const steps of [[], [{ client: 'agy' }], [{ client: 'agy' }, { action: 'disable' }]]) {
    const cancelled = await runExtension({ ...options, steps });
    assert.deepEqual(cancelled.errors, []);
    assert.deepEqual(fs.readFileSync(path.join(home, '.coagent8/config.json')), config);
    assert.deepEqual(fs.readFileSync(path.join(home, '.coagent8/setup.json')), state);
  }
  const disabled = await run('disable');
  assert.deepEqual(disabled.errors, []);
  assert.deepEqual(
    disabled.menus[2].items.map(item => item.name),
    ['coagent8-review'],
    'only packages the action changes are listed',
  );
  assert.equal(fs.existsSync(file), false);
  assert.equal(fs.existsSync(archived), true);
  assert.deepEqual(
    disabled.menus[1].items.map(item => item.label),
    ['$(cloud-download) Install / Update', '$(eye-closed) Disable', '$(trash) Uninstall'],
  );
  assert.equal(disabled.menus[0].items.find(item => item.client === 'agy').label, '$(pass-filled) Antigravity CLI');
  const enabled = await run('enable');
  assert.equal(enabled.menus[1].placeholder, '0 enabled - 1 disabled - 8 not installed');
  assert.equal(fs.existsSync(file), true);
  assert.equal(fs.existsSync(archived), false);
  await run('uninstall');
  assert.equal(fs.existsSync(file), false);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(home, '.coagent8/config.json'))).backends.agy.skills, {
    installed: [],
    disabled: [],
  });
});
test('Back in Manage Skills returns one step: packages to actions, actions to the list of CLIs', async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent8-skills-back-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const result = await runExtension({
    home,
    skillProfile: true,
    command: 'coagent8.manageSkills',
    steps: [{ client: 'agy' }, { button: 'Back' }, { client: 'codex' }, { action: 'install' }, { button: 'Back' }],
  });
  assert.deepEqual(
    result.menus.map(menu => menu.title),
    [
      'Manage Skills',
      'Antigravity CLI Skills',
      'Manage Skills',
      'Codex CLI Skills',
      'Install / Update: Codex CLI Skills',
      'Codex CLI Skills',
    ],
  );
  assert.deepEqual(
    result.menus.map(menu => menu.buttons.length),
    [0, 1, 0, 1, 1, 1],
    'every step after the list of CLIs has Back',
  );
  assert.deepEqual(
    result.menus.map(menu => menu.step),
    ['1/3', '2/3', '1/3', '2/3', '3/3', '2/3'],
    'the title counts the steps',
  );
  assert.deepEqual(result.errors, []);
  assert.equal(fs.existsSync(path.join(home, '.coagent8/config.json')), false, 'going back changes nothing');
});
test('Manage Skills from a CLI menu manages that CLI without asking for it again; Back returns to the CLI menu', async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent8-menu-skills-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  const back = await runExtension({ home, skillProfile: true, steps: [{ client: 'agy' }, { action: 'skills' }, { button: 'Back' }] });
  assert.deepEqual(
    back.menus.map(menu => menu.title.replace(/:.*/, '')),
    ['Manage Coding CLIs', 'Antigravity CLI', 'Antigravity CLI Skills', 'Antigravity CLI'],
  );
  assert.equal(back.menus[2].step, '1/2', 'from a CLI menu the CLI is already chosen');
  const installed = await runExtension({
    home,
    skillProfile: true,
    steps: [{ client: 'agy' }, { action: 'skills' }, { action: 'install' }, { names: ['coagent8-review'] }],
  });
  assert.deepEqual(installed.errors, []);
  assert.ok(fs.existsSync(path.join(home, '.gemini/config/skills/coagent8-review/SKILL.md')));
  assert.deepEqual(
    installed.menus.map(menu => menu.title.replace(/:.*/, '')),
    ['Manage Coding CLIs', 'Antigravity CLI', 'Antigravity CLI Skills', 'Install / Update', 'Antigravity CLI'],
    'the CLI menu reopens after the change',
  );
});

test('Manage Model Approvals lists price rules and backends, then models by price, and writes one rule per model to config.json', async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent8-approvals-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  const command = 'coagent8.manageModelApprovals';
  const allowed = await runExtension({
    home,
    command,
    steps: [{ label: /Codex CLI$/ }, { label: /gpt-6-astra$/ }, { label: '$(pass-filled) Allow' }],
  });
  assert.deepEqual(allowed.errors, []);
  const [list, models, rule, again] = allowed.menus;
  assert.deepEqual(
    [list.title, list.step, list.placeholder],
    ['Manage Model Approvals', '1/3', 'Rules apply to every client that runs CoAgent8'],
  );
  assert.deepEqual(
    list.items.map(item => (item.separator ? `-- ${item.label}` : [item.label, item.description])),
    [
      '-- Price rules',
      ['$(symbol-number) Ask Above Price', '20 USD per million output tokens'],
      ['$(symbol-number) Ask Above Default Price', "2× the backend's default model"],
      '-- Models',
      ['$(server) Codex CLI', '3 models - 2 ask'],
      ['$(server) Antigravity CLI', '1 model'],
    ],
    'price rules first, then each backend that lists models with its counts',
  );
  assert.deepEqual([models.title, models.step, models.buttons.includes('Back')], ['Codex CLI Models', '2/3', true]);
  assert.deepEqual(
    models.items.map(item => [item.label, item.description]),
    [
      ['$(question) gpt-7-nova', 'price unknown - asks: price unknown'],
      ['$(question) gpt-6-astra', '50 USD - asks: above price'],
      ['$(circle-large-outline) gpt-6-luna', '0.5 USD - default - runs without asking'],
    ],
    'an unknown price first, then the most expensive',
  );
  assert.deepEqual([rule.title, rule.step], ['gpt-6-astra', '3/3']);
  assert.deepEqual(
    rule.items.filter(item => !item.separator).map(item => item.label),
    ['$(pass-filled) Allow', '$(question) Ask Every Time', '$(circle-slash) Deny', '$(law) Price Rules', '$(star) Set as Default'],
  );
  assert.equal(
    rule.items.find(item => item.label === '$(law) Price Rules').description,
    'current - Asks only when the price rules say so',
    'the rule in force is marked',
  );
  assert.deepEqual(allowed.config.governance.models, { allow: ['gpt-6-astra'], ask: [], deny: [] });
  assert.equal(again.title, 'Codex CLI Models', 'the list of models reopens, read again');
  assert.equal(again.items.find(item => item.label.endsWith('gpt-6-astra')).description, '50 USD - allow');
  assert.deepEqual(allowed.statusMessages, ['CoAgent8: gpt-6-astra - allow']);
  assert.ok(
    allowed.modelRuns.every(
      run => JSON.stringify(run.args) === '["models","--json"]' && run.config === path.join(home, '.coagent8/config.json'),
    ),
    'the bundled runtime reads the file the server uses',
  );

  // A new rule replaces the earlier one; Price Rules removes the model from every list.
  const denied = await runExtension({
    home,
    command,
    steps: [{ label: /Codex CLI$/ }, { label: /gpt-6-astra$/ }, { label: '$(circle-slash) Deny' }],
  });
  assert.deepEqual(denied.config.governance.models, { allow: [], ask: [], deny: ['gpt-6-astra'] });
  assert.equal(denied.menus[2].items.find(item => item.label === '$(pass-filled) Allow').description, 'current - Runs without asking');
  assert.equal(denied.menus[3].items.find(item => item.label.endsWith('gpt-6-astra')).label, '$(circle-slash) gpt-6-astra');
  const priced = await runExtension({
    home,
    command,
    steps: [{ label: /Codex CLI$/ }, { label: /gpt-6-astra$/ }, { label: '$(law) Price Rules' }],
  });
  assert.deepEqual(priced.config.governance.models, { allow: [], ask: [], deny: [] });

  // Choosing the rule in force, Back or Escape writes nothing.
  const before = fs.readFileSync(path.join(home, '.coagent8/config.json'));
  for (const steps of [
    [],
    [{ label: /Codex CLI$/ }, { button: 'Back' }],
    [{ label: /Codex CLI$/ }, { label: /gpt-6-luna$/ }, { label: '$(law) Price Rules' }],
    [{ label: /Codex CLI$/ }, { label: /gpt-6-luna$/ }, { button: 'Back' }],
  ]) {
    const unchanged = await runExtension({ home, command, steps });
    assert.deepEqual(unchanged.errors, []);
    assert.deepEqual(fs.readFileSync(path.join(home, '.coagent8/config.json')), before);
  }
  const back = await runExtension({ home, command, steps: [{ label: /Codex CLI$/ }, { button: 'Back' }] });
  assert.deepEqual(
    back.menus.map(menu => menu.title),
    ['Manage Model Approvals', 'Codex CLI Models', 'Manage Model Approvals'],
    'Back returns one step',
  );

  // A rule on the variant a default model runs as is the one the menu changes.
  fs.writeFileSync(
    path.join(home, '.coagent8/config.json'),
    JSON.stringify({ governance: { models: { allow: ['gemini-3.8-flash-low'], ask: [], deny: [] } } }),
  );
  const variant = await runExtension({
    home,
    command,
    steps: [{ label: /Antigravity CLI$/ }, { label: /gemini-3.8-flash$/ }, { label: '$(law) Price Rules' }],
  });
  assert.deepEqual(variant.errors, []);
  assert.equal(
    variant.menus[2].items.find(item => item.label === '$(pass-filled) Allow').description,
    'current - Runs without asking',
    'the rule on the variant is shown as the rule in force',
  );
  assert.deepEqual(variant.config.governance.models, { allow: [], ask: [], deny: [] }, 'Price Rules removes the rule that decided it');
  assert.deepEqual(variant.statusMessages, ['CoAgent8: gemini-3.8-flash-low - price rules']);
});

test('a model-only default for the VS Code setting is still written when the config lock file cannot be created', async t => {
  const fsp = require('node:fs/promises');
  const writeFile = fsp.writeFile;
  t.after(() => {
    fsp.writeFile = writeFile;
  });
  const extraAgyModels = [{ model: 'gemini-4-hydrogen', output: 10, efforts: ['high', 'xhigh', 'medium', 'low'], effortRequired: true }];
  const steps = [{ label: /Antigravity CLI$/ }, { label: /gemini-4-hydrogen$/ }, { label: '$(star) Set as Default' }, { label: 'high' }];
  // One run with creating config.json's lock file refused with `code`, as in a read-only config directory.
  const runWithLockDenied = async (code, codex) => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent8-default-readonly-'));
    t.after(() => fs.rmSync(home, { recursive: true, force: true }));
    const configFile = path.join(home, '.coagent8/config.json');
    fs.mkdirSync(path.dirname(configFile), { recursive: true });
    fs.writeFileSync(
      configFile,
      JSON.stringify({
        ...(codex?.stored ? { backends: { codex: { defaultEffort: codex.stored } } } : {}),
        governance: { models: { allow: [], ask: [], deny: codex?.deny ?? [] } },
      }),
    );
    let before = fs.readFileSync(configFile, 'utf8');
    fsp.writeFile = (file, ...rest) =>
      String(file).includes('config.json.lease.tmp.')
        ? Promise.reject(Object.assign(new Error(`${code}: lock file not writable`), { code }))
        : writeFile.call(fsp, file, ...rest);
    try {
      const run = await runExtension({
        home,
        command: 'coagent8.manageModelApprovals',
        ...(codex
          ? {
              codexEfforts: ['low', 'medium', 'high', 'xhigh'],
              editorSettings: { 'codex.defaultModel': 'gpt-6-luna' },
              steps: [
                { label: /Codex CLI$/ },
                { label: /gpt-6-astra$/ },
                { label: '$(star) Set as Default' },
                {
                  label: codex.pick,
                  ...(codex.before
                    ? {
                        before: () => {
                          codex.before(configFile);
                          before = fs.readFileSync(configFile, 'utf8');
                        },
                      }
                    : {}),
                },
              ],
            }
          : {
              extraAgyModels,
              editorSettings: { 'agy.defaultModel': 'gemini-3.8-flash-low' },
              steps: [...steps], // the harness consumes its steps
            }),
      });
      assert.equal(fs.readFileSync(configFile, 'utf8'), before, `${code}: config.json is not touched`);
      return run;
    } finally {
      fsp.writeFile = writeFile;
    }
  };
  for (const code of ['EACCES', 'EPERM', 'EROFS']) {
    const written = await runWithLockDenied(code);
    assert.deepEqual(written.errors, [], code);
    assert.deepEqual(written.settingUpdates, [{ key: 'agy.defaultModel', value: 'gemini-4-hydrogen-high', target: 1 }], code);
  }
  // Another lock failure still fails the command, and the setting is not written.
  const failed = await runWithLockDenied('EIO');
  assert.equal(failed.errors.length, 1);
  assert.match(failed.errors[0], /Setting default model failed/);
  assert.deepEqual(failed.settingUpdates, []);

  // Codex, whose picker always yields an effort: an unchanged effort (CLI default with none
  // stored, or the stored one) is no config.json write, so the setting is written as before.
  const astra = [{ key: 'codex.defaultModel', value: 'gpt-6-astra', target: 1 }];
  for (const codex of [{ pick: 'CLI default' }, { pick: 'medium', stored: 'medium' }]) {
    const unchanged = await runWithLockDenied('EACCES', codex);
    assert.deepEqual(unchanged.errors, [], JSON.stringify(codex));
    assert.deepEqual(unchanged.warnings, [], JSON.stringify(codex));
    assert.deepEqual(unchanged.settingUpdates, astra, JSON.stringify(codex));
  }
  // A changed effort that cannot be saved: the setting is written as before, and a warning says
  // plainly that the effort was not saved.
  for (const codex of [{ pick: 'high' }, { pick: 'CLI default', stored: 'medium' }]) {
    const notSaved = await runWithLockDenied('EROFS', codex);
    assert.deepEqual(notSaved.errors, [], JSON.stringify(codex));
    assert.deepEqual(notSaved.settingUpdates, astra, JSON.stringify(codex));
    assert.equal(notSaved.warnings.length, 1);
    assert.match(
      notSaved.warnings[0],
      new RegExp(
        `default model set to gpt-6-astra in VS Code setting coagent8\\.codex\\.defaultModel, but the default effort ${codex.pick} was not saved, because .*config\\.json cannot be written: (Error: )?EROFS`,
      ),
    );
  }
  // The effort that stays configured is checked with the new model: with `high` stored and
  // `gpt-6-astra-high` denied, picking `low` that cannot be saved is refused, not run as high.
  const deniedRetained = await runWithLockDenied('EACCES', { pick: 'low', stored: 'high', deny: ['gpt-6-astra-high'] });
  assert.equal(deniedRetained.errors.length, 1);
  assert.match(
    deniedRetained.errors[0],
    /Model 'gpt-6-astra' with the configured reasoning effort 'high' is denied by the user, and .*config\.json cannot be written to save the chosen effort low, so the default model stays as it was/,
  );
  assert.deepEqual(deniedRetained.settingUpdates, []);
  assert.deepEqual(deniedRetained.warnings, []);
  // The same check when the chosen effort is the retained one: a pair denied after the picker
  // opened is refused, not written.
  const denyHigh = configFile => {
    const current = JSON.parse(fs.readFileSync(configFile, 'utf8'));
    current.governance.models.deny = ['gpt-6-astra-high'];
    fs.writeFileSync(configFile, JSON.stringify(current));
  };
  const deniedMeanwhile = await runWithLockDenied('EACCES', { pick: 'high', stored: 'high', before: denyHigh });
  assert.equal(deniedMeanwhile.errors.length, 1);
  assert.match(
    deniedMeanwhile.errors[0],
    /Model 'gpt-6-astra' with the configured reasoning effort 'high' is denied by the user, and .*config\.json cannot be written, so the default model stays as it was/,
  );
  assert.deepEqual(deniedMeanwhile.settingUpdates, []);
  // A retained effort the model does not accept does not apply at execution (resolveConfiguredEffort),
  // so its denied variant does not block the model: the setting is written, with a warning that
  // CLI default was not saved.
  const notAccepted = await runWithLockDenied('EACCES', { pick: 'CLI default', stored: 'max', deny: ['gpt-6-astra-max'] });
  assert.deepEqual(notAccepted.errors, []);
  assert.deepEqual(notAccepted.settingUpdates, astra);
  assert.equal(notAccepted.warnings.length, 1);
  assert.match(notAccepted.warnings[0], /but the default effort CLI default was not saved/);
  // Another lock failure on an effort change still fails, and the setting is not written.
  const effortFailed = await runWithLockDenied('EIO', { pick: 'high' });
  assert.equal(effortFailed.errors.length, 1);
  assert.deepEqual(effortFailed.settingUpdates, []);
});

test('Manage Model Approvals sets default models in config.json or VS Code settings, picks required efforts, and blocks denied models', async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent8-default-models-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const command = 'coagent8.manageModelApprovals';

  // 1. Without a VS Code setting (or with an empty one), setting a default writes config.json and refreshes the list.
  const fileDefault = await runExtension({
    home,
    command,
    editorSettings: { 'codex.defaultModel': '' },
    steps: [{ label: /Codex CLI$/ }, { label: /gpt-6-astra$/ }, { label: '$(star) Set as Default' }],
  });
  assert.deepEqual(fileDefault.errors, []);
  assert.equal(fileDefault.config.backends.codex.defaultModel, 'gpt-6-astra');
  assert.deepEqual(fileDefault.settingUpdates, [], 'empty VS Code setting leaves the write in config.json');
  assert.equal(fileDefault.notifications.length, 1);
  assert.match(fileDefault.notifications[0].message, /gpt-6-astra/);
  assert.match(fileDefault.notifications[0].message, /config\.json/);
  assert.match(fileDefault.notifications[0].message, /New requests use it; running sessions keep theirs\./);
  const reopenedCodex = fileDefault.menus[3];
  assert.equal(reopenedCodex.title, 'Codex CLI Models');
  assert.equal(reopenedCodex.items.find(item => item.label.endsWith('gpt-6-astra')).description, '50 USD - default - asks: above price');
  assert.equal(reopenedCodex.items.find(item => item.label.endsWith('gpt-6-luna')).description, '0.5 USD - runs without asking');

  // 2. When coagent8.<backend>.defaultModel is non-empty, it updates the global VS Code setting instead of config.json.
  const configBefore = fs.readFileSync(path.join(home, '.coagent8/config.json'), 'utf8');
  const editorDefault = await runExtension({
    home,
    command,
    editorSettings: { 'codex.defaultModel': 'gpt-6-luna' },
    steps: [{ label: /Codex CLI$/ }, { label: /gpt-6-astra$/ }, { label: '$(star) Set as Default' }],
  });
  assert.deepEqual(editorDefault.errors, []);
  assert.deepEqual(editorDefault.settingUpdates, [{ key: 'codex.defaultModel', value: 'gpt-6-astra', target: 1 }]);
  assert.equal(editorDefault.editorValues['codex.defaultModel'], 'gpt-6-astra');
  assert.equal(fs.readFileSync(path.join(home, '.coagent8/config.json'), 'utf8'), configBefore, 'config.json is untouched');
  assert.match(editorDefault.notifications[0].message, /gpt-6-astra/);
  assert.match(editorDefault.notifications[0].message, /coagent8\.codex\.defaultModel/);
  assert.equal(
    editorDefault.menus[3].items.find(item => item.label.endsWith('gpt-6-astra')).description,
    '50 USD - default - asks: above price',
  );

  // 3. Models requiring an effort open an effort picker, Back returns one step, and picking an effort stores <id>-<effort>.
  const extraAgyModels = [{ model: 'gemini-4-hydrogen', output: 10, efforts: ['high', 'xhigh', 'medium', 'low'], effortRequired: true }];
  const effortPick = await runExtension({
    home,
    command,
    extraAgyModels,
    steps: [
      { label: /Antigravity CLI$/ },
      { label: /gemini-4-hydrogen$/ },
      { label: '$(star) Set as Default' },
      { button: 'Back' },
      { label: '$(star) Set as Default' },
      { label: 'high' },
    ],
  });
  assert.deepEqual(effortPick.errors, []);
  assert.equal(effortPick.config.backends.agy.defaultModel, 'gemini-4-hydrogen-high');
  assert.deepEqual(
    [effortPick.menus[3].title, effortPick.menus[3].step, effortPick.menus[3].buttons.includes('Back')],
    ['gemini-4-hydrogen - Default Effort', '4/4', true],
  );
  assert.equal(effortPick.menus[4].title, 'gemini-4-hydrogen', 'Back from effort picker returns to the model action menu');
  assert.equal(
    effortPick.menus[6].items.find(item => item.label.endsWith('gemini-4-hydrogen')).description,
    '10 USD - default (high) - runs without asking',
  );

  // 4. Denied base models do not offer Set as Default; denying only the current effort variant still lets the user switch to an allowed effort.
  const configFile = path.join(home, '.coagent8/config.json');
  fs.writeFileSync(
    configFile,
    JSON.stringify({
      backends: { codex: { defaultModel: 'gpt-6-luna' }, agy: { defaultModel: 'gemini-4-hydrogen-high' } },
      governance: { models: { allow: [], ask: [], deny: ['gpt-6-astra', 'gemini-4-hydrogen-high'] } },
    }),
  );
  const deniedModel = await runExtension({
    home,
    command,
    steps: [{ label: /Codex CLI$/ }, { label: /gpt-6-astra$/ }],
  });
  assert.deepEqual(deniedModel.errors, []);
  assert.equal(
    deniedModel.menus[2].items.some(item => item.label === '$(star) Set as Default'),
    false,
    'a denied model is not offered Set as Default',
  );

  // Even when the current default variant gemini-4-hydrogen-high is denied (so the row shows denied),
  // Set as Default stays offered for allowed efforts and the effort picker lists only allowed efforts.
  const switchFromDeniedEffort = await runExtension({
    home,
    command,
    extraAgyModels,
    steps: [{ label: /Antigravity CLI$/ }, { label: /gemini-4-hydrogen$/ }, { label: '$(star) Set as Default' }, { label: 'low' }],
  });
  assert.deepEqual(switchFromDeniedEffort.errors, []);
  assert.equal(
    switchFromDeniedEffort.menus[2].items.some(item => item.label === '$(star) Set as Default'),
    true,
    'Set as Default is offered when the base model and at least one effort are allowed',
  );
  assert.deepEqual(
    switchFromDeniedEffort.menus[3].items.map(item => item.label),
    ['xhigh', 'medium', 'low'],
    'effort picker omits the denied variant',
  );
  assert.equal(switchFromDeniedEffort.config.backends.agy.defaultModel, 'gemini-4-hydrogen-low');
  assert.equal(
    switchFromDeniedEffort.menus[4].items.find(item => item.label.endsWith('gemini-4-hydrogen')).description,
    '10 USD - default (low) - runs without asking',
  );

  // When the base model (or every effort) is denied, Set as Default is omitted.
  fs.writeFileSync(
    configFile,
    JSON.stringify({
      backends: { agy: { defaultModel: 'gemini-3.8-flash-low' } },
      governance: { models: { allow: [], ask: [], deny: ['gemini-4-hydrogen'] } },
    }),
  );
  const deniedBaseEffortModel = await runExtension({
    home,
    command,
    extraAgyModels,
    steps: [{ label: /Antigravity CLI$/ }, { label: /gemini-4-hydrogen$/ }],
  });
  assert.equal(
    deniedBaseEffortModel.menus[2].items.some(item => item.label === '$(star) Set as Default'),
    false,
    'when the base model is denied, Set as Default is omitted',
  );

  fs.writeFileSync(
    configFile,
    JSON.stringify({
      backends: { agy: { defaultModel: 'gemini-3.8-flash-low' } },
      governance: {
        models: {
          allow: [],
          ask: [],
          deny: ['gemini-4-hydrogen-high', 'gemini-4-hydrogen-xhigh', 'gemini-4-hydrogen-medium', 'gemini-4-hydrogen-low'],
        },
      },
    }),
  );
  const allEffortsDenied = await runExtension({
    home,
    command,
    extraAgyModels,
    steps: [{ label: /Antigravity CLI$/ }, { label: /gemini-4-hydrogen$/ }],
  });
  assert.equal(
    allEffortsDenied.menus[2].items.some(item => item.label === '$(star) Set as Default'),
    false,
    'when every effort variant is denied, Set as Default is omitted',
  );

  // If a variant becomes denied after the effort picker opened, both write paths still refuse it.
  const denyLow = () =>
    fs.writeFileSync(
      configFile,
      JSON.stringify({
        backends: { agy: { defaultModel: 'gemini-3.8-flash-low' } },
        governance: { models: { allow: [], ask: [], deny: ['gemini-4-hydrogen-low'] } },
      }),
    );
  fs.writeFileSync(
    configFile,
    JSON.stringify({
      backends: { agy: { defaultModel: 'gemini-3.8-flash-low' } },
      governance: { models: { allow: [], ask: [], deny: [] } },
    }),
  );
  const concurrentDeniedFile = await runExtension({
    home,
    command,
    extraAgyModels,
    steps: [
      { label: /Antigravity CLI$/ },
      { label: /gemini-4-hydrogen$/ },
      { label: '$(star) Set as Default' },
      { label: 'low', before: denyLow },
    ],
  });
  assert.equal(concurrentDeniedFile.errors.length, 1);
  assert.match(concurrentDeniedFile.errors[0], /denied by the user and cannot be set as the default/);
  assert.equal(concurrentDeniedFile.config.backends.agy.defaultModel, 'gemini-3.8-flash-low');

  fs.writeFileSync(
    configFile,
    JSON.stringify({
      backends: { agy: { defaultModel: 'gemini-3.8-flash-low' } },
      governance: { models: { allow: [], ask: [], deny: [] } },
    }),
  );
  const concurrentDeniedEditor = await runExtension({
    home,
    command,
    extraAgyModels,
    editorSettings: { 'agy.defaultModel': 'gemini-3.8-flash-low' },
    steps: [
      { label: /Antigravity CLI$/ },
      { label: /gemini-4-hydrogen$/ },
      { label: '$(star) Set as Default' },
      { label: 'low', before: denyLow },
    ],
  });
  assert.equal(concurrentDeniedEditor.errors.length, 1);
  assert.match(concurrentDeniedEditor.errors[0], /denied by the user and cannot be set as the default/);
  assert.deepEqual(concurrentDeniedEditor.settingUpdates, [], 'denied variant is refused before updating VS Code setting');
});
test('Manage Model Approvals offers a default effort for Codex models that take an optional one (#294)', async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent8-default-effort-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const command = 'coagent8.manageModelApprovals';
  const codexEfforts = ['low', 'medium', 'high', 'xhigh'];
  const configFile = path.join(home, '.coagent8/config.json');

  // 1. Choosing an effort writes defaultModel and defaultEffort; Back from the effort picker returns one step.
  const chosen = await runExtension({
    home,
    command,
    codexEfforts,
    steps: [
      { label: /Codex CLI$/ },
      { label: /gpt-6-astra$/ },
      { label: '$(star) Set as Default' },
      { button: 'Back' },
      { label: '$(star) Set as Default' },
      { label: 'high' },
    ],
  });
  assert.deepEqual(chosen.errors, []);
  assert.equal(
    chosen.menus[2].items.find(item => item.label === '$(star) Set as Default').description,
    'choose effort and use for Codex CLI',
  );
  assert.deepEqual(
    [chosen.menus[3].title, chosen.menus[3].step, chosen.menus[3].buttons.includes('Back')],
    ['gpt-6-astra - Default Effort', '4/4', true],
  );
  assert.deepEqual(
    chosen.menus[3].items.map(item => [item.label, item.description]),
    [
      ['CLI default', 'current'],
      ['low', undefined],
      ['medium', undefined],
      ['high', undefined],
      ['xhigh', undefined],
    ],
    'the model efforts plus CLI default, which is current while none is configured',
  );
  assert.equal(chosen.menus[4].title, 'gpt-6-astra', 'Back from the effort picker returns to the model action menu');
  assert.deepEqual(chosen.config.backends.codex, { defaultModel: 'gpt-6-astra', defaultEffort: 'high' });
  const defaultNotices = run => run.notifications.filter(notice => /default model set to/.test(notice.message));
  assert.equal(defaultNotices(chosen).length, 1, 'one write, one notice');
  assert.match(defaultNotices(chosen)[0].message, /default model set to gpt-6-astra with default effort high in .*config\.json/);

  // 2. The picker shows the configured effort as current; CLI default removes it, also when another
  // window wrote a different effort while the picker was open.
  const cleared = await runExtension({
    home,
    command,
    codexEfforts,
    steps: [
      { label: /Codex CLI$/ },
      { label: /gpt-6-astra$/ },
      { label: '$(star) Set as Default' },
      {
        label: 'CLI default',
        before: () => {
          const current = JSON.parse(fs.readFileSync(configFile, 'utf8'));
          current.backends.codex.defaultEffort = 'xhigh';
          fs.writeFileSync(configFile, JSON.stringify(current));
        },
      },
    ],
  });
  assert.deepEqual(cleared.errors, []);
  assert.equal(
    cleared.menus[2].items.find(item => item.label === '$(star) Set as Default').description,
    'current (effort: high) - choose effort for Codex CLI',
  );
  assert.equal(cleared.menus[3].items.find(item => item.label === 'high').description, 'current');
  assert.equal(cleared.menus[3].items.find(item => item.label === 'CLI default').description, "the CLI's own setting");
  assert.deepEqual(cleared.config.backends.codex, { defaultModel: 'gpt-6-astra' }, 'the effort written meanwhile is removed too');
  assert.match(defaultNotices(cleared)[0].message, /with default effort CLI default/);

  // 3. With a VS Code defaultModel setting the model goes there; the effort still goes to config.json,
  // and one notice names both after both writes.
  const editor = await runExtension({
    home,
    command,
    codexEfforts,
    editorSettings: { 'codex.defaultModel': 'gpt-6-luna' },
    steps: [{ label: /Codex CLI$/ }, { label: /gpt-6-astra$/ }, { label: '$(star) Set as Default' }, { label: 'medium' }],
  });
  assert.deepEqual(editor.errors, []);
  assert.deepEqual(editor.settingUpdates, [{ key: 'codex.defaultModel', value: 'gpt-6-astra', target: 1 }]);
  assert.equal(JSON.parse(fs.readFileSync(configFile, 'utf8')).backends.codex.defaultEffort, 'medium');
  assert.equal(defaultNotices(editor).length, 1);
  assert.match(defaultNotices(editor)[0].message, /coagent8\.codex\.defaultModel, default effort medium in .*config\.json/);

  // 3b. When the VS Code setting cannot be written, it is reported plainly; the effort stays as written.
  const failed = await runExtension({
    home,
    command,
    codexEfforts,
    failSettingUpdate: true,
    editorSettings: { 'codex.defaultModel': 'gpt-6-luna' },
    steps: [{ label: /Codex CLI$/ }, { label: /gpt-6-astra$/ }, { label: '$(star) Set as Default' }, { label: 'low' }],
  });
  assert.equal(failed.errors.length, 1);
  assert.match(
    failed.errors[0],
    /The default effort low was saved in .*config\.json, but the VS Code setting coagent8\.codex\.defaultModel could not be written, so the default model stays as it was/,
  );
  assert.equal(defaultNotices(failed).length, 0);
  assert.equal(JSON.parse(fs.readFileSync(configFile, 'utf8')).backends.codex.defaultEffort, 'low', 'no rollback');

  // 3c. Set as Default in another window waits until this one has written both config.json and the
  // VS Code setting: the config lease is held across both writes.
  const { setDefaultEffort } = require('../../src/config.ts');
  const order = [];
  let second;
  const serialized = await runExtension({
    home,
    command,
    codexEfforts,
    editorSettings: { 'codex.defaultModel': 'gpt-6-luna' },
    onSettingUpdate: async () => {
      assert.equal(JSON.parse(fs.readFileSync(configFile, 'utf8')).backends.codex.defaultEffort, 'high', 'the effort is written first');
      second = setDefaultEffort('codex', 'xhigh', configFile, { model: 'gpt-6-luna' }).then(() => order.push('second window'));
      await new Promise(resolve => setTimeout(resolve, 300));
      order.push('first window setting');
    },
    steps: [{ label: /Codex CLI$/ }, { label: /gpt-6-astra$/ }, { label: '$(star) Set as Default' }, { label: 'high' }],
  });
  assert.deepEqual(serialized.errors, []);
  await second;
  assert.deepEqual(order, ['first window setting', 'second window'], 'the second write waits for both writes of the first');
  assert.equal(JSON.parse(fs.readFileSync(configFile, 'utf8')).backends.codex.defaultEffort, 'xhigh');

  // 3d. Without an effort choice (a model with no efforts) the setting is written under the same
  // lease too, after the deny recheck: another window's Set as Default waits for it.
  const noEffortOrder = [];
  let otherWindow;
  const noEffortSerialized = await runExtension({
    home,
    command,
    editorSettings: { 'codex.defaultModel': 'gpt-6-astra' },
    onSettingUpdate: async () => {
      otherWindow = setDefaultEffort('codex', 'low', configFile, { model: 'gpt-6-astra' }).then(() => noEffortOrder.push('second window'));
      await new Promise(resolve => setTimeout(resolve, 300));
      noEffortOrder.push('first window setting');
    },
    steps: [{ label: /Codex CLI$/ }, { label: /gpt-6-luna$/ }, { label: '$(star) Set as Default' }],
  });
  assert.deepEqual(noEffortSerialized.errors, []);
  await otherWindow;
  assert.deepEqual(noEffortOrder, ['first window setting', 'second window'], 'the other window waits for the setting write');
  assert.deepEqual(noEffortSerialized.settingUpdates, [{ key: 'codex.defaultModel', value: 'gpt-6-luna', target: 1 }]);
  // A deny written by another window before the lease is taken is rechecked under it.
  const { setModelRule } = require('../../src/config.ts');
  const denyLuna = () => {
    const current = JSON.parse(fs.readFileSync(configFile, 'utf8'));
    current.governance = { ...current.governance, models: { allow: [], ask: [], deny: ['gpt-6-luna'] } };
    fs.writeFileSync(configFile, JSON.stringify(current));
  };
  const deniedMeanwhile = await runExtension({
    home,
    command,
    editorSettings: { 'codex.defaultModel': 'gpt-6-astra' },
    steps: [{ label: /Codex CLI$/ }, { label: /gpt-6-luna$/ }, { label: '$(star) Set as Default', before: denyLuna }],
  });
  assert.equal(deniedMeanwhile.errors.length, 1);
  assert.match(deniedMeanwhile.errors[0], /'gpt-6-luna' is denied by the user/);
  assert.deepEqual(deniedMeanwhile.settingUpdates, []);
  await setModelRule('gpt-6-luna', null, configFile);

  const reset = JSON.parse(fs.readFileSync(configFile, 'utf8'));
  reset.backends.codex.defaultEffort = 'medium';
  fs.writeFileSync(configFile, JSON.stringify(reset));

  // 3e. On the VS Code setting path, deciding whether the effort changed happens under the config
  // lease: an unchanged effort skips writing config.json, while another writer changing the effort
  // between the picker and taking the lease is noticed under the lease and overwritten.
  const fsp = require('node:fs/promises');
  const originalWriteFile = fsp.writeFile;
  const nonLeaseWrites = [];
  let unchangedEditor;
  try {
    fsp.writeFile = (file, ...rest) => {
      if (!String(file).includes('.lease')) nonLeaseWrites.push(String(file));
      return originalWriteFile.call(fsp, file, ...rest);
    };
    unchangedEditor = await runExtension({
      home,
      command,
      codexEfforts,
      editorSettings: { 'codex.defaultModel': 'gpt-6-luna' },
      steps: [{ label: /Codex CLI$/ }, { label: /gpt-6-astra$/ }, { label: '$(star) Set as Default' }, { label: 'medium' }],
    });
  } finally {
    fsp.writeFile = originalWriteFile;
  }
  assert.deepEqual(unchangedEditor.errors, []);
  assert.deepEqual(unchangedEditor.settingUpdates, [{ key: 'codex.defaultModel', value: 'gpt-6-astra', target: 1 }]);
  assert.deepEqual(nonLeaseWrites, [], 'unchanged effort skips writing config.json');

  const { withFileLock } = require('../../src/storage/lock.ts');
  let enteredLease;
  let releaseLease;
  const leaseHeld = new Promise(resolve => (enteredLease = resolve));
  const otherWriter = withFileLock(configFile, async () => {
    enteredLease();
    await new Promise(resolve => (releaseLease = resolve));
    const current = JSON.parse(fs.readFileSync(configFile, 'utf8'));
    current.backends.codex.defaultEffort = 'high';
    fs.writeFileSync(configFile, JSON.stringify(current));
  });
  await leaseHeld;
  const racedEditor = await runExtension({
    home,
    command,
    codexEfforts,
    editorSettings: { 'codex.defaultModel': 'gpt-6-luna' },
    steps: [
      { label: /Codex CLI$/ },
      { label: /gpt-6-astra$/ },
      { label: '$(star) Set as Default' },
      {
        label: 'medium',
        before: () => {
          setTimeout(() => releaseLease(), 150);
        },
      },
    ],
  });
  await otherWriter;
  assert.deepEqual(racedEditor.errors, []);
  assert.deepEqual(racedEditor.settingUpdates, [{ key: 'codex.defaultModel', value: 'gpt-6-astra', target: 1 }]);
  assert.equal(
    JSON.parse(fs.readFileSync(configFile, 'utf8')).backends.codex.defaultEffort,
    'medium',
    'the effort chosen in this window is written even when another writer changed it before the lease',
  );

  // 4. A model without efforts sets the default with no effort step.
  const noEfforts = await runExtension({
    home,
    command,
    steps: [{ label: /Codex CLI$/ }, { label: /gpt-6-luna$/ }, { label: '$(star) Set as Default' }],
  });
  assert.deepEqual(noEfforts.errors, []);
  assert.equal(noEfforts.config.backends.codex.defaultModel, 'gpt-6-luna');
  assert.equal(noEfforts.config.backends.codex.defaultEffort, 'medium', 'the configured effort stays');
  assert.equal(noEfforts.menus[3].title, 'Codex CLI Models', 'no effort picker');

  // 5. A stored effort the model does not take is shown as inactive, and CLI default as current.
  fs.writeFileSync(configFile, JSON.stringify({ backends: { codex: { defaultModel: 'gpt-6-astra', defaultEffort: 'max' } } }));
  const inactive = await runExtension({
    home,
    command,
    codexEfforts,
    steps: [{ label: /Codex CLI$/ }, { label: /gpt-6-astra$/ }, { label: '$(star) Set as Default' }],
  });
  assert.deepEqual(inactive.errors, []);
  assert.equal(
    inactive.menus[2].items.find(item => item.label === '$(star) Set as Default').description,
    'current (effort: CLI default; configured max not taken) - choose effort for Codex CLI',
  );
  assert.deepEqual(
    inactive.menus[3].items.filter(item => /current/.test(item.description ?? '')).map(item => [item.label, item.description]),
    [['CLI default', 'current - configured max is not taken by gpt-6-astra']],
  );
});

test('Manage Model Approvals does not offer or save a denied model-effort pair, and keeps other efforts of a model denied at the configured one (#294)', async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent8-default-effort-deny-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const command = 'coagent8.manageModelApprovals';
  const codexEfforts = ['low', 'medium', 'high', 'xhigh'];
  const configFile = path.join(home, '.coagent8/config.json');
  const write = config => {
    fs.mkdirSync(path.dirname(configFile), { recursive: true });
    fs.writeFileSync(configFile, JSON.stringify(config));
  };

  // 1. A denied variant is not offered.
  write({
    backends: { codex: { defaultModel: 'gpt-6-luna' } },
    governance: { models: { allow: [], ask: [], deny: ['gpt-6-astra-high'] } },
  });
  const offered = await runExtension({
    home,
    command,
    codexEfforts,
    steps: [{ label: /Codex CLI$/ }, { label: /gpt-6-astra$/ }, { label: '$(star) Set as Default' }],
  });
  assert.deepEqual(offered.errors, []);
  assert.deepEqual(
    offered.menus[3].items.map(item => item.label),
    ['CLI default', 'low', 'medium', 'xhigh'],
  );

  // 2. A pair denied after the picker opened is refused before either value is written, on both write paths.
  const denyMedium = () =>
    write({
      backends: { codex: { defaultModel: 'gpt-6-luna' } },
      governance: { models: { allow: [], ask: [], deny: ['gpt-6-astra-medium'] } },
    });
  for (const editorSettings of [{}, { 'codex.defaultModel': 'gpt-6-luna' }]) {
    write({ backends: { codex: { defaultModel: 'gpt-6-luna' } }, governance: { models: { allow: [], ask: [], deny: [] } } });
    const refused = await runExtension({
      home,
      command,
      codexEfforts,
      editorSettings,
      steps: [
        { label: /Codex CLI$/ },
        { label: /gpt-6-astra$/ },
        { label: '$(star) Set as Default' },
        { label: 'medium', before: denyMedium },
      ],
    });
    assert.equal(refused.errors.length, 1, JSON.stringify(editorSettings));
    assert.match(refused.errors[0], /'gpt-6-astra' with reasoning effort 'medium' is denied/);
    assert.deepEqual(JSON.parse(fs.readFileSync(configFile, 'utf8')).backends.codex, { defaultModel: 'gpt-6-luna' });
    assert.deepEqual(refused.settingUpdates, []);
  }

  // 2b. CLI default for a model denied after the picker opened is refused too, on both write paths.
  const denyAstra = () =>
    write({
      backends: { codex: { defaultModel: 'gpt-6-luna', defaultEffort: 'low' } },
      governance: { models: { allow: [], ask: [], deny: ['gpt-6-astra'] } },
    });
  for (const editorSettings of [{}, { 'codex.defaultModel': 'gpt-6-luna' }]) {
    write({
      backends: { codex: { defaultModel: 'gpt-6-luna', defaultEffort: 'low' } },
      governance: { models: { allow: [], ask: [], deny: [] } },
    });
    const refused = await runExtension({
      home,
      command,
      codexEfforts,
      editorSettings,
      steps: [
        { label: /Codex CLI$/ },
        { label: /gpt-6-astra$/ },
        { label: '$(star) Set as Default' },
        { label: 'CLI default', before: denyAstra },
      ],
    });
    assert.equal(refused.errors.length, 1, JSON.stringify(editorSettings));
    assert.match(refused.errors[0], /'gpt-6-astra' is denied by the user/);
    assert.deepEqual(
      JSON.parse(fs.readFileSync(configFile, 'utf8')).backends.codex,
      { defaultModel: 'gpt-6-luna', defaultEffort: 'low' },
      'the effort is not cleared',
    );
    assert.deepEqual(refused.settingUpdates, []);
  }

  // 3. A model allowed as such but denied at the configured effort is shown denied at that effort, and
  // Set as Default still offers its permitted efforts and CLI default.
  write({
    backends: { codex: { defaultModel: 'gpt-6-astra', defaultEffort: 'low' } },
    governance: { models: { allow: ['gpt-6-astra'], ask: [], deny: ['gpt-6-astra-low'] } },
  });
  const atEffort = await runExtension({
    home,
    command,
    codexEfforts,
    steps: [{ label: /Codex CLI$/ }, { label: /gpt-6-astra$/ }, { label: '$(star) Set as Default' }, { label: 'high' }],
  });
  assert.deepEqual(atEffort.errors, []);
  assert.match(atEffort.menus[1].items.find(item => item.label.endsWith('gpt-6-astra')).description, / at effort low$/);
  assert.ok(atEffort.menus[1].items.find(item => item.label.endsWith('gpt-6-astra')).label.startsWith('$(circle-slash)'), 'shown denied');
  assert.deepEqual(
    atEffort.menus[3].items.map(item => item.label),
    ['CLI default', 'medium', 'high', 'xhigh'],
  );
  assert.deepEqual(JSON.parse(fs.readFileSync(configFile, 'utf8')).backends.codex, { defaultModel: 'gpt-6-astra', defaultEffort: 'high' });

  // 4. Allow/Ask/Deny change the model's own rule, as before #294, and say when the configured
  // effort's variant rule still decides: the list afterwards shows what execution decides.
  write({
    backends: { codex: { defaultModel: 'gpt-6-luna', defaultEffort: 'high' } },
    governance: { models: { allow: [], ask: ['gpt-6-astra'], deny: ['gpt-6-astra-high'] } },
  });
  const allowed = await runExtension({
    home,
    command,
    codexEfforts,
    steps: [{ label: /Codex CLI$/ }, { label: /gpt-6-astra$/ }, { label: '$(pass-filled) Allow' }],
  });
  assert.deepEqual(allowed.errors, []);
  const actions = allowed.menus[2].items;
  assert.equal(actions.find(item => item.label === '$(question) Ask Every Time').description.startsWith('current - '), true);
  assert.equal(
    actions.find(item => item.label === '$(pass-filled) Allow').description,
    'Runs without asking; at effort high: deny (gpt-6-astra-high)',
  );
  assert.equal(actions.find(item => item.label === '$(circle-slash) Deny').description, 'Never runs');
  const rules = JSON.parse(fs.readFileSync(configFile, 'utf8')).governance.models;
  assert.deepEqual(rules, { allow: ['gpt-6-astra'], ask: [], deny: ['gpt-6-astra-high'] }, "the model's own rule moved");
  const { decideConsent } = require('../../src/models/governance.ts');
  const settings = { priceMultiplier: 2, askAbovePrice: 20, models: rules };
  assert.equal(decideConsent('gpt-6-astra', 'gpt-6-luna', undefined, settings, { effort: 'high' }).deny, true, 'execution denies at high');
  const after = allowed.menus[3].items.find(item => item.label.endsWith('gpt-6-astra'));
  assert.ok(after.label.startsWith('$(circle-slash)'), 'the list shows it denied');
  assert.match(after.description, /deny at effort high$/);
  // Without the variant rule, Allow does what it says.
  write({
    backends: { codex: { defaultModel: 'gpt-6-luna', defaultEffort: 'high' } },
    governance: { models: { allow: [], ask: ['gpt-6-astra'], deny: [] } },
  });
  const plainAllow = await runExtension({
    home,
    command,
    codexEfforts,
    steps: [{ label: /Codex CLI$/ }, { label: /gpt-6-astra$/ }, { label: '$(pass-filled) Allow' }],
  });
  assert.equal(plainAllow.menus[2].items.find(item => item.label === '$(pass-filled) Allow').description, 'Runs without asking');
  const plainRules = JSON.parse(fs.readFileSync(configFile, 'utf8')).governance.models;
  assert.equal(decideConsent('gpt-6-astra', 'gpt-6-luna', undefined, { ...settings, models: plainRules }, { effort: 'high' }).ask, false);
  assert.match(plainAllow.menus[3].items.find(item => item.label.endsWith('gpt-6-astra')).description, /allow at effort high$/);
});
test('Manage Model Approvals opens in a multi-root window, where setup asks for one workspace', async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent8-approvals-roots-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const roots = await runExtension({
    home,
    command: 'coagent8.manageModelApprovals',
    workspaceFolders: [path.join(home, 'one'), path.join(home, 'two')],
  });
  assert.deepEqual(roots.errors, []);
  assert.deepEqual(
    roots.menus[0].items.filter(item => !item.separator).map(item => item.label),
    ['$(symbol-number) Ask Above Price', '$(symbol-number) Ask Above Default Price', '$(server) Codex CLI', '$(server) Antigravity CLI'],
  );
  assert.equal(roots.modelRuns.length, 1, 'the model report is read');
});
test('Manage Model Approvals edits the price rules: an empty price turns that rule off, invalid values are refused', async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent8-price-rules-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const command = 'coagent8.manageModelApprovals';
  const off = await runExtension({ home, command, steps: [{ label: /Ask Above Price$/ }], inputs: [''] });
  assert.deepEqual(off.errors, []);
  assert.deepEqual(off.inputBoxes, [{ title: 'Ask Above Price', value: '20', valid: true }]);
  assert.equal(off.config.governance.askAbovePrice, null);
  assert.equal(
    off.menus[1].items.find(item => item.label.endsWith('Ask Above Price')).description,
    'off',
    'the list reopens with the new value',
  );
  assert.equal(
    off.menus[1].items.find(item => item.label.endsWith('Codex CLI')).description,
    '3 models - 1 ask',
    'only the unknown price still asks',
  );
  const multiplier = await runExtension({ home, command, steps: [{ label: /Ask Above Default Price$/ }], inputs: ['3.5'] });
  assert.equal(multiplier.config.governance.priceMultiplier, 3.5);
  const invalid = await runExtension({
    home,
    command,
    steps: [{ label: /Ask Above Default Price$/ }, { label: /Ask Above Price$/ }],
    inputs: ['1', '-2'],
  });
  assert.deepEqual(
    invalid.inputBoxes.map(box => box.valid),
    [false, false],
    'a multiplier of 1 or a negative price is refused',
  );
  assert.deepEqual(
    [invalid.config.governance.priceMultiplier, invalid.config.governance.askAbovePrice],
    [3.5, null],
    'and changes nothing',
  );
  const cancelled = await runExtension({ home, command, steps: [{ label: /Ask Above Price$/ }], inputs: [] });
  assert.equal(cancelled.config.governance.askAbovePrice, null, 'a cancelled input changes nothing');
});

test('Uninstall VS Code Extension opens the extension page, where VS Code removes and restarts it', async () => {
  const codex = path.join(path.resolve('vendor', 'openai.chatgpt'), 'bin', 'codex.exe');
  const notOffered = await runExtension({ commands: { codex }, vendorExtensions: ['openai.chatgpt'], steps: [{ client: 'codex' }] });
  assert.ok(!actionsOf(notOffered.menus[1]).includes('uninstallExtension'), 'an extension the user installed is never offered');
  const options = {
    commands: { codex },
    vendorExtensions: ['openai.chatgpt'],
    installs: { installedExtensions: ['openai.chatgpt'] },
    registrations: { codex: 'owned' },
  };
  const steps = () => [{ client: 'codex' }, { action: 'uninstallExtension' }];
  const shown = await runExtension({ ...options, steps: steps() });
  // The page, not a search by ID (FEEDBACK-060b): its Uninstall and Restart Extensions apply the removal to every running extension.
  assert.deepEqual(
    shown.requests,
    [['extension.open', 'openai.chatgpt']],
    'the native Uninstall and Restart Extensions apply the removal to every running extension',
  );
  assert.deepEqual([shown.warnings, shown.notifications], [[], []], 'no dialog or notice of its own');
  assert.equal(shown.menus.length, 2, 'the menu closes on the Extensions view');
  assert.deepEqual(shown.state, { welcomed: true, pathPrompt: 'accepted', removingExtensions: ['openai.chatgpt'] });
  assert.deepEqual(shown.installs, { installedExtensions: ['openai.chatgpt'] }, 'nothing is recorded as removed before VS Code removes it');
  const finished = await runExtension({ ...options, steps: steps(), nativeRemoval: ['openai.chatgpt'] });
  assert.equal(finished.installs, undefined, 'the removed extension leaves the record');
  assert.deepEqual(finished.state, { welcomed: true, pathPrompt: 'accepted' });
  assert.deepEqual(finished.cleanupCalls, [], 'the chat entry stays; it works again with another installation');
});
test('a removal finished while VS Code restarts its extensions moves a selection of the removed copy to the other installation', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent8-uninstall-switch-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const file = path.join(directory, 'config.json');
  fs.writeFileSync(file, JSON.stringify({ backends: { codex: { executable: 'vscode-extension' } } }));
  await runExtension({
    configPath: file,
    vendorExtensions: ['openai.chatgpt'],
    installs: { installedExtensions: ['openai.chatgpt'] },
    steps: [{ client: 'codex' }, { action: 'uninstallExtension' }],
    nativeRemoval: ['openai.chatgpt'],
  });
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).backends.codex.executable, path.resolve('fixture-codex'));
});
test('at the next start a removed Antigravity extension is finished, deleting the agy it downloaded; a kept extension is forgotten', async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent8-home-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const agy = path.join(home, '.gemini', 'bin', process.platform === 'win32' ? 'agy.exe' : 'agy');
  fs.mkdirSync(path.dirname(agy), { recursive: true });
  fs.writeFileSync(agy, 'fixture');
  fs.writeFileSync(path.join(path.dirname(agy), 'other'), 'kept');
  const removed = await runExtension({
    home,
    activationOnly: true,
    awaitState: true,
    storedState: { welcomed: true, removingExtensions: ['google.google-antigravity'] },
    installs: { installedExtensions: ['google.google-antigravity'] },
  });
  assert.equal(fs.existsSync(agy), false);
  assert.ok(fs.existsSync(path.join(path.dirname(agy), 'other')), 'only the downloaded agy is deleted');
  assert.equal(removed.installs, undefined);
  assert.deepEqual(removed.state, { welcomed: true });
  fs.writeFileSync(agy, 'fixture');
  const kept = await runExtension({
    home,
    activationOnly: true,
    awaitState: true,
    vendorExtensions: ['google.google-antigravity'],
    storedState: { welcomed: true, removingExtensions: ['google.google-antigravity'] },
    installs: { installedExtensions: ['google.google-antigravity'] },
  });
  assert.ok(fs.existsSync(agy), 'an extension still installed after a start was kept');
  assert.deepEqual(kept.installs, { installedExtensions: ['google.google-antigravity'] });
  assert.deepEqual(kept.state, { welcomed: true });
  const roots = await runExtension({
    home,
    activationOnly: true,
    awaitState: true,
    workspaceFolders: [path.join(home, 'one'), path.join(home, 'two')],
    storedState: { welcomed: true, removingExtensions: ['google.google-antigravity'] },
    installs: { installedExtensions: ['google.google-antigravity'] },
  });
  assert.deepEqual(roots.errors, [], 'a multi-root window finishes the removal too');
  assert.equal(fs.existsSync(agy), false);
  assert.deepEqual(roots.state, { welcomed: true });
});
test('Uninstall Standalone CLI inserts reviewed removal commands and leaves the record once the CLI is gone', async t => {
  const notOffered = await runExtension({ steps: [{ client: 'claude' }] });
  assert.ok(!actionsOf(notOffered.menus[1]).includes('uninstallStandalone'), 'a CLI the user installed is never offered');
  const steps = () => [{ client: 'claude' }, { action: 'uninstallStandalone' }];
  const options = { installs: { installedClis: ['claude'] } };
  const declined = await runExtension({ ...options, steps: steps() });
  assert.deepEqual(declined.warnings, ['Remove Claude Code CLI?']);
  assert.equal(declined.terminals.length, 0);
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent8-remove-cli-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const file = path.join(directory, 'config.json');
  fs.writeFileSync(file, JSON.stringify({ backends: { claude: { executable: path.resolve('fixture-claude') } } }));
  const accepted = await runExtension({
    ...options,
    configPath: file,
    steps: steps(),
    action: ['Remove', 'Check Now'],
    extraInstallations: {
      claude: [
        { kind: 'vscode-extension', executable: 'vscode-extension', file: path.resolve('vendor', 'anthropic.claude-code', 'claude.exe') },
      ],
    },
  });
  assert.match(
    accepted.warningDetails[0],
    /^The removal commands are inserted in a terminal; press Enter there to run them\. They remove .*\. If CoAgent8 uses this installation, it then uses another one or none\./,
  );
  assert.equal(accepted.terminals[0].options.name, 'Remove Claude Code CLI');
  assert.equal(accepted.terminals[0].execute, false, 'the user reviews and runs the commands');
  // The files of Claude Code's uninstall documentation, then the installer folders left empty.
  if (process.platform === 'win32') {
    assert.ok(
      accepted.terminals[0].command.startsWith(
        String.raw`Remove-Item -LiteralPath "$env:USERPROFILE\.local\bin\claude.exe", "$env:USERPROFILE\.local\share\claude" -Recurse -Force`,
      ),
    );
    assert.ok(accepted.terminals[0].command.includes(String.raw`'HKCU:\Environment'`), 'and their user PATH entries');
  } else assert.equal(accepted.terminals[0].command, 'rm -f ~/.local/bin/claude && rm -rf ~/.local/share/claude');
  assert.equal(accepted.installs, undefined, 'the removed CLI leaves the record');
  assert.equal(
    JSON.parse(fs.readFileSync(file, 'utf8')).backends.claude.executable,
    'vscode-extension',
    'the removed path does not stay selected',
  );
  assert.match(accepted.menus[2].title, /^Claude Code CLI: Not installed/);
  const notRun = await runExtension({ ...options, steps: steps(), action: ['Remove', 'Check Now'], removalRuns: false });
  assert.match(notRun.warnings.at(-1), /^Claude Code CLI is still installed\./);
  assert.deepEqual(notRun.installs, { installedClis: ['claude'] });
});
test(
  'the Windows removal commands delete the installer link, not its target, and only the PATH entries of folders they emptied',
  { skip: process.platform !== 'win32' && 'PowerShell and junctions are Windows-specific' },
  async t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent8-remove-'));
    const profile = path.join(root, 'profile'),
      local = path.join(root, 'local');
    // A registry key of its own stands in for HKCU\Environment; the user's PATH is never read or written.
    const key = `HKCU:\\Software\\CoAgent8Test\\${require('node:crypto').randomUUID()}`;
    const powershell = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    const run = script =>
      require('node:child_process').spawnSync(powershell, ['-NoProfile', '-NonInteractive', '-Command', script], {
        env: { ...process.env, USERPROFILE: profile, LOCALAPPDATA: local },
        encoding: 'utf8',
        windowsHide: true,
        timeout: 60_000,
      });
    t.after(() => {
      run(
        `Remove-Item -LiteralPath '${key}' -Recurse -Force -ErrorAction SilentlyContinue; ` +
          `if (-not (Get-ChildItem -LiteralPath '${path.win32.dirname(key)}' -ErrorAction SilentlyContinue)) { Remove-Item -LiteralPath '${path.win32.dirname(key)}' -Force -ErrorAction SilentlyContinue }`,
      );
      fs.rmSync(root, { recursive: true, force: true });
    });
    // The official installers' layout: agy behind a junction, Claude Code in ~/.local.
    const write = (file, text = 'fixture') => {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, text);
    };
    write(path.join(profile, '.gemini', 'bin', 'agy.exe'));
    write(path.join(profile, '.gemini', 'bin', 'kept.txt'));
    fs.mkdirSync(path.join(local, 'agy'), { recursive: true });
    fs.symlinkSync(path.join(profile, '.gemini', 'bin'), path.join(local, 'agy', 'bin'), 'junction');
    write(path.join(profile, '.local', 'bin', 'claude.exe'));
    write(path.join(profile, '.local', 'share', 'claude', 'versions', '1.0.0'));
    const entries = [
      path.join(local, 'agy', 'bin'),
      path.join(profile, '.local', 'bin'),
      path.join(profile, '.gemini', 'bin'),
      'C:\\Kept',
      '%SystemRoot%\\kept',
    ];
    const created = run(
      `New-Item -Path '${key}' -Force | Out-Null; New-ItemProperty -LiteralPath '${key}' -Name Path -PropertyType ExpandString -Value '${entries.join(';')}' | Out-Null`,
    );
    assert.equal(created.status, 0, created.stderr || String(created.error));
    for (const client of ['claude', 'agy']) {
      const result = await runExtension({
        installs: { installedClis: [client] },
        steps: [{ client }, { action: 'uninstallStandalone' }],
        action: 'Remove',
      });
      const command = result.terminals[0].command;
      assert.equal(command.split(String.raw`'HKCU:\Environment'`).length, 3, 'the registry key appears in the read and the write');
      const removal = run(command.split(String.raw`'HKCU:\Environment'`).join(`'${key}'`));
      assert.equal(removal.status, 0, removal.stderr || String(removal.error));
    }
    assert.equal(fs.existsSync(path.join(local, 'agy')), false, 'the junction and its emptied parent are gone');
    assert.equal(fs.existsSync(path.join(profile, '.gemini', 'bin', 'agy.exe')), false);
    assert.ok(fs.existsSync(path.join(profile, '.gemini', 'bin', 'kept.txt')), 'the junction target keeps its other files');
    assert.equal(fs.existsSync(path.join(profile, '.local', 'bin')), false);
    assert.equal(fs.existsSync(path.join(profile, '.local', 'share')), false);
    const after = run(
      `$k = Get-Item -LiteralPath '${key}'; $k.GetValueKind('Path'); $k.GetValue('Path', '', 'DoNotExpandEnvironmentNames')`,
    );
    assert.deepEqual(
      after.stdout.trim().split(/\r?\n/),
      ['ExpandString', [path.join(profile, '.gemini', 'bin'), 'C:\\Kept', '%SystemRoot%\\kept'].join(';')],
      'entries of removed folders go; the rest, its order, type and unexpanded variables stay',
    );
  },
);

test('the profile mcp.json entry starts the bundled server, follows configuration and build identity; the provider is the fallback', async t => {
  const errors = [];
  let provider,
    providerId,
    configurationListener,
    extensionListener,
    nodePath = 'node',
    configPath = '';
  const inspected = {};
  const notices = [];
  let workspaceFolders;
  let extensionPath;
  let changes = 0,
    disposed = 0;
  const disposable = () => ({
    dispose() {
      disposed++;
    },
  });
  const vscode = {
    RelativePattern: class {
      constructor(base, pattern) {
        Object.assign(this, { base, pattern });
      }
    },
    env: { remoteName: 'isolated-test' },
    window: {
      createTreeView() {
        const event = () => ({ dispose() {} });
        return { visible: false, onDidChangeVisibility: event, onDidCollapseElement: event, onDidExpandElement: event, dispose() {} };
      },
      showErrorMessage(message) {
        errors.push(message);
      },
      async showInformationMessage(message) {
        notices.push(message);
      },
    },
    extensions: {
      getExtension(id) {
        return id === 'openai.chatgpt' && extensionPath ? { extensionPath, extensionUri: { scheme: 'file' } } : undefined;
      },
      // The provider and the removal follow-up both listen; a change reaches every listener.
      onDidChange(listener) {
        const previous = extensionListener;
        extensionListener = () => Promise.all([previous?.(), listener()]);
        return disposable();
      },
    },
    commands: {
      registerCommand() {
        return disposable();
      },
    },
    EventEmitter: class {
      event = () => disposable();
      fire() {
        changes++;
      }
      dispose() {
        disposed++;
      }
    },
    workspace: {
      get workspaceFolders() {
        return workspaceFolders;
      },
      onDidChangeConfiguration(listener) {
        configurationListener = listener;
        return disposable();
      },
      onDidChangeWorkspaceFolders() {
        return { dispose() {} };
      },
      createFileSystemWatcher() {
        return { ...disposable(), onDidChange: disposable, onDidCreate: disposable, onDidDelete: disposable };
      },
      getConfiguration(section) {
        assert.equal(section, 'coagent8');
        return {
          get(key, fallback) {
            return key === 'configPath' ? configPath : (nodePath ?? fallback);
          },
          inspect(key) {
            return inspected[key];
          },
        };
      },
    },
    lm: {
      registerMcpServerDefinitionProvider(id, implementation) {
        providerId = id;
        provider = implementation;
        return disposable();
      },
    },
    McpStdioServerDefinition: class {
      constructor(label, command, args, env, version) {
        Object.assign(this, { label, command, args, env, version });
      }
    },
  };
  const [extensionBundle] = bundleOptions(path.resolve(__dirname, '../..'), os.tmpdir());
  const output = esbuild.buildSync({ ...extensionBundle, write: false }).outputFiles[0].text;
  const module = { exports: {} };
  vm.runInNewContext(output, {
    module,
    exports: module.exports,
    process,
    Buffer,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    setImmediate,
    performance,
    require(name) {
      return name === 'vscode' ? vscode : require(name);
    },
  });
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'extension path with spaces '));
  const savedHome = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
  process.env.HOME = process.env.USERPROFILE = path.join(root, 'home');
  t.after(() => {
    for (const [key, value] of Object.entries(savedHome))
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    fs.rmSync(root, { recursive: true, force: true });
  });
  fs.mkdirSync(path.join(root, 'dist'));
  fs.writeFileSync(path.join(root, 'dist/index.cjs'), respondingBundle('fixture bundle'));
  const storage = path.join(root, 'User/globalStorage/okidev.coagent8-mcp');
  const workspaceState = new Map();
  const context = {
    subscriptions: [],
    globalStorageUri: { fsPath: storage },
    extensionPath: root,
    globalState: {
      get() {
        return undefined;
      },
    },
    workspaceState: {
      get(key) {
        return workspaceState.get(key);
      },
      async update(key, value) {
        workspaceState.set(key, value);
      },
    },
    asAbsolutePath(relative) {
      return path.join(root, relative);
    },
  };
  await module.exports.activate(context);
  const mcpFile = path.join(root, 'User/mcp.json');
  // VS Code lists only mcp.json entries as installed MCP servers.
  const entry = () => JSON.parse(fs.readFileSync(mcpFile, 'utf8')).servers.CoAgent8;
  assert.equal(providerId, require('../../extensions/vscode/package.json').contributes.mcpServerDefinitionProviders[0].id);
  assert.equal(provider.provideMcpServerDefinitions().length, 0, 'the profile entry provides the server; the provider adds no second one');
  const definition = entry();
  assert.equal(definition.type, 'stdio');
  assert.equal(definition.command, 'node');
  assert.equal(definition.args.length, 2);
  assert.deepEqual(definition.args, [definition.args[0], 'mcp'], 'the profile entry passes explicit mcp');
  assert.ok(
    definition.args[0].startsWith(path.join(storage, 'runtime')),
    'a copy in global storage outlives the extension folder of an update',
  );
  assert.equal(fs.readFileSync(definition.args[0], 'utf8'), respondingBundle('fixture bundle'));
  assert.deepEqual(JSON.parse(definition.env.coagent8_EXTENSION_PATHS), {});
  assert.equal(definition.env.coagent8_DIR, storage, 'runtime data lives in storage VS Code deletes on uninstall');
  assert.equal(
    definition.env.coagent8_CONFIG,
    path.resolve(process.env.coagent8_CONFIG || path.join(os.homedir(), '.coagent8', 'config.json')),
    'the configuration file is shared with the CLI and other hosts',
  );
  nodePath = ` ${process.execPath} `;
  await configurationListener(affects('coagent8.nodePath'));
  assert.equal(changes, 1);
  assert.equal(entry().command, nodePath.trim());
  await configurationListener({
    affectsConfiguration() {
      return false;
    },
  });
  assert.equal(changes, 1);
  nodePath = ' ';
  await configurationListener(affects('coagent8.nodePath'));
  assert.match(errors.at(-1), /Node\.js 24\.15\+/);
  assert.equal(entry().command, process.execPath, 'an invalid setting leaves the working entry');
  nodePath = 'node';
  extensionPath = path.join(root, 'custom extension root', 'openai-current');
  await extensionListener();
  assert.equal(JSON.parse(entry().env.coagent8_EXTENSION_PATHS).codex, extensionPath);
  extensionPath = undefined;
  await extensionListener();
  assert.deepEqual(JSON.parse(entry().env.coagent8_EXTENSION_PATHS), {});
  configPath = path.join(root, 'custom configuration.json');
  await configurationListener(affects('coagent8.configPath'));
  assert.equal(entry().env.coagent8_CONFIG, configPath);
  assert.equal(
    require('../../extensions/vscode/package.json').contributes.configuration.properties['coagent8.configPath'].scope,
    'machine',
  );
  assert.equal(definition.env.coagent8_EDITOR_SETTINGS, '{}', 'contributed defaults leave config.json in effect');
  Object.assign(inspected, {
    'routing.allowedBackends': { defaultValue: ['codex', 'claude', 'agy'], globalValue: ['codex'], workspaceValue: ['agy'] },
    defaultBackend: { defaultValue: 'auto', workspaceValue: 'agy', workspaceFolderValue: 'agy' },
    'claude.defaultModel': { globalValue: 'opus' },
  });
  const before = changes;
  await configurationListener(affects('coagent8.routing.allowedBackends'));
  assert.equal(changes, before + 1, 'a backend, model or routing setting refreshes the server definition');
  assert.deepEqual(
    JSON.parse(entry().env.coagent8_EDITOR_SETTINGS),
    { 'routing.allowedBackends': ['codex'], 'claude.defaultModel': 'opus' },
    'only user values; a workspace cannot change backends or models',
  );
  const firstCopy = entry().args[0];
  fs.writeFileSync(path.join(root, 'dist/index.cjs'), respondingBundle('changed bundle, same package version'));
  await extensionListener();
  assert.notEqual(entry().args[0], firstCopy, 'a replacement development VSIX starts a new copy despite unchanged SemVer');
  assert.equal(fs.existsSync(firstCopy), false);
  // A workspace that registers CoAgent8 too: the profile entry stays for the other windows, and
  // the user hears once that VS Code lists both.
  const workspace = path.join(root, 'workspace');
  fs.mkdirSync(path.join(workspace, '.vscode'), { recursive: true });
  fs.writeFileSync(
    path.join(workspace, '.vscode/mcp.json'),
    JSON.stringify({ servers: { coagent8: { command: 'node', args: ['C:/tools/coagent8/index.cjs'] } } }),
  );
  workspaceFolders = [{ uri: { fsPath: workspace } }];
  const kept = entry();
  await configurationListener(affects('coagent8.nodePath'));
  await configurationListener(affects('coagent8.nodePath'));
  assert.deepEqual(entry(), kept);
  assert.deepEqual(notices, [
    "CoAgent8 is registered in this workspace's .vscode/mcp.json and in your user MCP servers, so VS Code lists it twice. Remove one of them.",
  ]);
  workspaceFolders = undefined;
  // When the entry cannot be kept, the provider still offers the server.
  fs.writeFileSync(path.join(root, 'home/.coagent8/vscode-mcp.json'), '{');
  fs.rmSync(mcpFile);
  await configurationListener(affects('coagent8.nodePath'));
  assert.match(errors.at(-1), /Malformed/);
  const [fallback] = provider.provideMcpServerDefinitions();
  assert.equal(fallback.args.length, 2);
  assert.ok(
    fallback.args[0].startsWith(path.join(storage, 'runtime') + path.sep) && fallback.args[0].endsWith(path.sep + 'index.cjs'),
    'remote provider uses immutable storage runtime copy',
  );
  assert.equal(fallback.args[1], 'mcp');
  assert.ok(fallback.version.startsWith(require('../../package.json').version + '#'));
  fs.writeFileSync(path.join(root, 'dist/index.cjs'), respondingBundle('another bundle'));
  await extensionListener();
  assert.equal(provider.provideMcpServerDefinitions()[0].version, fallback.version, 'failed sync keeps previous serving build');
  fs.rmSync(path.join(root, 'home/.coagent8/vscode-mcp.json'));
  await extensionListener();
  assert.notEqual(entry().args[0], firstCopy, 'retry after fixing vscode-mcp.json switches to new build');
  context.subscriptions.forEach(subscription => subscription.dispose());
  assert.equal(disposed, 29);
});

test('remote and multi-root windows guide the user without assuming a global coagent8 CLI', async () => {
  const remote = await runExtension({ remoteName: 'ssh-remote' });
  assert.deepEqual(remote.warnings, [
    'CoAgent8 commands are not available in a remote window. In a terminal on the remote machine, run npx -y coagent8 status (or setup, repair, skills, cleanup).',
  ]);
  assert.equal(remote.menus.length, 0);
  const multiRoot = await runExtension({ workspaceFolders: [path.resolve('workspace-a'), path.resolve('workspace-b')] });
  assert.deepEqual(multiRoot.errors, ['CoAgent8 setup: Open the intended workspace folder in its own window and run this command again.']);
});

test('VS Code extension PATH opt-in prompt lifecycle and explicit commands', async () => {
  // Scenario 1: User accepts the PATH prompt after welcome onboarding
  const accepted = await runExtension({
    installed: ['codex'],
    welcomed: false,
    activationOnly: true,
    action: ['Manage CLIs', 'Yes'],
    awaitNotifications: 2,
    awaitState: true,
  });
  const promptNotice = accepted.notifications.find(n => n.message.includes("Add 'coagent8' to your user PATH"));
  assert.ok(promptNotice, 'PATH prompt offered');
  assert.deepEqual(promptNotice.actions, ['Yes', 'No']);
  assert.equal(accepted.state.pathPrompt, 'accepted', 'accepted state recorded');
  assert.ok(accepted.pathAdapter.writes.length > 0, 'adapter writeUserPath called');
  assert.ok(accepted.pathAdapter.broadcasts.length > 0, 'adapter broadcastEnvironmentChange called');
  const confirmNotice = accepted.notifications.find(n => n.message.includes('CoAgent8 has been added to your user PATH'));
  assert.ok(confirmNotice, 'confirmation notice shown on success');

  // Second activation with accepted state never prompts again
  const second = await runExtension({
    activationOnly: true,
    storedState: { welcomed: true, pathPrompt: 'accepted' },
  });
  assert.equal(second.notifications.length, 0, 'never prompts again after acceptance');

  // Scenario 2: User chooses No on PATH prompt
  const declined = await runExtension({
    installed: ['codex'],
    welcomed: false,
    activationOnly: true,
    action: ['Manage CLIs', 'No'],
    awaitNotifications: 2,
    awaitState: true,
  });
  assert.equal(declined.state.pathPrompt, 'declined');

  // Scenario 3: User dismisses notification
  const dismissed = await runExtension({
    installed: ['codex'],
    welcomed: false,
    activationOnly: true,
    action: ['Manage CLIs'],
    awaitNotifications: 2,
    awaitState: true,
  });
  assert.equal(dismissed.state.pathPrompt, 'dismissed');

  // Scenario 4: Command coagent8.addPath manually enables and coagent8.removePath removes
  const manualHome = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent8-manual-path-'));
  try {
    const manualAdd = await runExtension({
      home: manualHome,
      command: 'coagent8.addPath',
      storedState: { welcomed: true, pathPrompt: 'declined' },
      action: 'Yes',
      awaitNotifications: 2,
    });
    assert.equal(manualAdd.state.pathPrompt, 'accepted');
    assert.ok(manualAdd.pathAdapter.writes.length > 0, 'manualAdd wrote to PATH');

    const failing = new MockPathAdapter('C:\\Tools', 'REG_SZ');
    failing.readUserPath = async () => {
      throw new Error('Simulated registry read failure');
    };
    const blockedRemove = await runExtension({
      home: manualHome,
      command: 'coagent8.removePath',
      storedState: { welcomed: true, pathPrompt: 'accepted' },
      action: 'Remove',
      pathAdapter: failing,
      awaitWarnings: 1,
    });
    assert.match(blockedRemove.warnings[0], /^CoAgent8 could not remove its PATH entry and kept it: .*Simulated registry read failure/);
    assert.equal(blockedRemove.notifications.length, 1, 'a blocked removal is not reported as removed or missing');

    const manualRemove = await runExtension({
      home: manualHome,
      command: 'coagent8.removePath',
      storedState: { welcomed: true, pathPrompt: 'accepted' },
      action: 'Remove',
    });
    assert.equal(manualRemove.notifications.length, 2);
    assert.match(manualRemove.notifications[0].message, /Remove 'coagent8' from your user PATH\?/);
    assert.equal(manualRemove.notifications[1].message, 'CoAgent8 has been removed from your user PATH.');

    // Scenario 5: coagent8.addPath refuses to publish an unverified bundle and preserves incumbent pointer
    const {
      installAndSelectVerifiedRuntime,
      readRuntimePointer,
      coagentRootForHome,
    } = require('../../src/integrations/runtime-manager.ts');
    const healthyBundle = path.join(manualHome, 'healthy-v1.cjs');
    fs.writeFileSync(
      healthyBundle,
      [
        "const rl = require('node:readline').createInterface({ input: process.stdin });",
        "rl.on('line', line => {",
        '  if (!line.trim()) return;',
        '  const msg = JSON.parse(line);',
        "  if (msg.method === 'initialize') process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { serverInfo: { name: 'coagent8' } } }) + '\\n');",
        "  else if (msg.method === 'tools/list') process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { tools: [{ name: 'doctor' }] } }) + '\\n');",
        '});',
      ].join('\n'),
    );
    const incumbent = await installAndSelectVerifiedRuntime({
      home: manualHome,
      runtimeSource: healthyBundle,
      version: '0.7.0',
      nodePath: process.execPath,
    });
    const failedAdd = await runExtension({
      home: manualHome,
      command: 'coagent8.addPath',
      storedState: { welcomed: true, pathPrompt: 'declined' },
      action: 'Yes',
      extensionVersion: '0.8.0',
      runtimeBundle: 'process.exit(1);\n',
      nodePath: process.execPath,
      awaitNotifications: 1,
    });
    assert.equal(failedAdd.state.pathPrompt, 'declined', 'pathPrompt stays declined on verification failure');
    assert.equal(failedAdd.pathAdapter.writes.length, 0, 'PATH not modified on verification failure');
    assert.deepEqual(readRuntimePointer(coagentRootForHome(manualHome), 'current').digest, incumbent.digest, 'incumbent pointer kept');
    assert.ok(
      failedAdd.errors.some(msg => /^Failed to add CoAgent8 to PATH: Runtime verification failed:/.test(msg)),
      `expected clear PATH verification error, got ${JSON.stringify(failedAdd.errors)}`,
    );
  } finally {
    fs.rmSync(manualHome, { recursive: true, force: true });
  }
});

test('activation skill update notice appears once per catalog fingerprint, updates every client, and skips clients without installed skills', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent8-skills-notice-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, 'home');
  const catalogV1 = path.join(root, 'catalog-v1');
  const catalogV2 = path.join(root, 'catalog-v2');
  const catalogV3 = path.join(root, 'catalog-v3');
  const sourceCatalog = path.resolve(__dirname, '../../skills');
  fs.cpSync(sourceCatalog, catalogV1, { recursive: true });
  fs.cpSync(sourceCatalog, catalogV2, { recursive: true });
  fs.appendFileSync(path.join(catalogV2, 'coagent8-review', 'SKILL.md'), '\nRevision 2.\n');
  fs.appendFileSync(path.join(catalogV2, 'coagent8-doctor', 'SKILL.md'), '\nRevision 2.\n');
  fs.cpSync(catalogV2, catalogV3, { recursive: true });
  fs.appendFileSync(path.join(catalogV3, 'coagent8-review', 'SKILL.md'), '\nRevision 3.\n');

  // Before any client has installed skills, no skill update notice is shown.
  const empty = await runExtension({ home, skillProfile: true, skillsSource: catalogV2, activationOnly: true });
  assert.deepEqual(empty.notifications, []);
  assert.equal(empty.state?.skillsOffered, undefined);

  // Install v1 skills on claude (enabled) and agy (disabled); leave codex without installed skills.
  const { manageSkills, skillSelectionForAction } = require('../../src/integrations/skill-management.ts');
  const { readSkillCatalog, skillRoot, disabledSkillRoot } = require('../../src/integrations/skills.ts');
  const fingerprint = require('node:crypto')
    .createHash('sha256')
    .update(
      JSON.stringify(
        readSkillCatalog(catalogV2)
          .map(pkg => [pkg.name, pkg.digest])
          .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0)),
      ),
    )
    .digest('hex');
  const installFor = async (client, names, disable = false) => {
    const env = {
      ...process.env,
      HOME: home,
      USERPROFILE: home,
      CODEX_HOME: path.join(home, '.codex'),
      coagent8_CONFIG: path.join(home, '.coagent8/config.json'),
    };
    delete env.CODEX_CONFIG_PATH;
    delete env.CLAUDE_CONFIG_DIR;
    delete env.GEMINI_CLI_HOME;
    const opts = { client, home, env, skillsSource: catalogV1 };
    let cur = await manageSkills(opts);
    let sel = skillSelectionForAction(cur.selection, names, 'install');
    if (disable) sel = skillSelectionForAction(sel, names, 'disable');
    const prev = await manageSkills({ ...opts, selection: sel });
    await manageSkills({ ...opts, selection: sel, apply: prev.token });
  };
  await installFor('claude', ['coagent8-review']);
  await installFor('agy', ['coagent8-doctor'], true);

  // Activation with v2 offers Update Skills once, naming only clients with installed skills.
  const declined = await runExtension({
    home,
    skillProfile: true,
    skillsSource: catalogV2,
    activationOnly: true,
    awaitState: true,
    awaitNotifications: 1,
  });
  assert.equal(declined.notifications.length, 1);
  assert.equal(declined.notifications[0].message, 'Newer CoAgent8 skills are available for Claude Code CLI, Antigravity CLI.');
  assert.deepEqual(declined.notifications[0].actions, ['Update Skills']);
  assert.match(declined.state.skillsOffered.claude, /^[0-9a-f]{64}$/);
  assert.match(declined.state.skillsOffered.codex, /^[0-9a-f]{64}$/);
  assert.match(declined.state.skillsOffered.agy, /^[0-9a-f]{64}$/);
  assert.deepEqual(declined.legacyUpdates, [], 'nothing is stored in globalState');

  // Re-activating with the same v2 catalog does not show the notice again.
  const sameAgain = await runExtension({
    home,
    skillProfile: true,
    skillsSource: catalogV2,
    activationOnly: true,
    storedState: declined.state,
  });
  assert.deepEqual(sameAgain.notifications, []);

  // Re-activating after catalog changes to v3 shows the notice again, and clicking Update Skills updates every client.
  const accepted = await runExtension({
    home,
    skillProfile: true,
    skillsSource: catalogV3,
    activationOnly: true,
    storedState: declined.state,
    action: 'Update Skills',
    awaitNotifications: 2,
  });
  assert.equal(accepted.notifications[0].message, 'Newer CoAgent8 skills are available for Claude Code CLI, Antigravity CLI.');
  assert.match(accepted.notifications[1].message, /Updated CoAgent8 skills for Claude Code CLI \(1\), Antigravity CLI \(1\)\./);
  assert.match(accepted.notifications[1].message, /Start a new chat to refresh its skills/);
  assert.deepEqual(
    fs.readFileSync(path.join(skillRoot('claude', home), 'coagent8-review', 'SKILL.md'), 'utf8'),
    fs.readFileSync(path.join(catalogV3, 'coagent8-review', 'SKILL.md'), 'utf8'),
  );
  assert.deepEqual(
    fs.readFileSync(path.join(disabledSkillRoot('agy', home), 'coagent8-doctor', 'SKILL.md'), 'utf8'),
    fs.readFileSync(path.join(catalogV3, 'coagent8-doctor', 'SKILL.md'), 'utf8'),
    'disabled packages are updated in disabled storage without being enabled',
  );
  assert.equal(fs.existsSync(path.join(skillRoot('agy', home), 'coagent8-doctor', 'SKILL.md')), false);
});

test('Manage Skills Update all and Reinstall all update across clients and require confirmation for conflicts', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent8-bulk-skills-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, 'home');
  const catalogV1 = path.join(root, 'catalog-v1');
  const catalogV2 = path.join(root, 'catalog-v2');
  const sourceCatalog = path.resolve(__dirname, '../../skills');
  fs.cpSync(sourceCatalog, catalogV1, { recursive: true });
  fs.cpSync(sourceCatalog, catalogV2, { recursive: true });
  fs.appendFileSync(path.join(catalogV2, 'coagent8-review', 'SKILL.md'), '\nBulk revision 2.\n');
  fs.appendFileSync(path.join(catalogV2, 'coagent8-doctor', 'SKILL.md'), '\nBulk revision 2.\n');

  const { manageSkills, skillSelectionForAction } = require('../../src/integrations/skill-management.ts');
  const { readSkillCatalog, skillRoot, disabledSkillRoot } = require('../../src/integrations/skills.ts');
  const fingerprint = require('node:crypto')
    .createHash('sha256')
    .update(
      JSON.stringify(
        readSkillCatalog(catalogV2)
          .map(pkg => [pkg.name, pkg.digest])
          .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0)),
      ),
    )
    .digest('hex');
  const install = async (client, enabled, disabled = []) => {
    const env = {
      ...process.env,
      HOME: home,
      USERPROFILE: home,
      CODEX_HOME: path.join(home, '.codex'),
      coagent8_CONFIG: path.join(home, '.coagent8/config.json'),
    };
    delete env.CODEX_CONFIG_PATH;
    delete env.CLAUDE_CONFIG_DIR;
    delete env.GEMINI_CLI_HOME;
    const opts = { client, home, env, skillsSource: catalogV1 };
    let cur = await manageSkills(opts);
    let sel = skillSelectionForAction(cur.selection, [...enabled, ...disabled], 'install');
    if (disabled.length) sel = skillSelectionForAction(sel, disabled, 'disable');
    const prev = await manageSkills({ ...opts, selection: sel });
    await manageSkills({ ...opts, selection: sel, apply: prev.token });
  };

  // Without installed skills, neither Update all nor Reinstall all is offered.
  const none = await runExtension({ home, skillProfile: true, command: 'coagent8.manageSkills' });
  assert.ok(!none.menus[0].items.some(item => item.separator || /Update all|Reinstall all/.test(item.label)));

  // Install v1: claude has coagent8-review (enabled) and coagent8-issue (conflict), agy has coagent8-doctor (disabled), codex is up to date on v2.
  await install('claude', ['coagent8-review', 'coagent8-issue']);
  await install('agy', [], ['coagent8-doctor']);
  {
    const env = {
      ...process.env,
      HOME: home,
      USERPROFILE: home,
      CODEX_HOME: path.join(home, '.codex'),
      coagent8_CONFIG: path.join(home, '.coagent8/config.json'),
    };
    delete env.CODEX_CONFIG_PATH;
    delete env.CLAUDE_CONFIG_DIR;
    delete env.GEMINI_CLI_HOME;
    const opts = { client: 'codex', home, env, skillsSource: catalogV2 };
    const cur = await manageSkills(opts);
    const sel = skillSelectionForAction(cur.selection, ['coagent8-session'], 'install');
    const prev = await manageSkills({ ...opts, selection: sel });
    await manageSkills({ ...opts, selection: sel, apply: prev.token });
  }
  const conflictFile = path.join(skillRoot('claude', home), 'coagent8-issue', 'SKILL.md');
  fs.writeFileSync(conflictFile, 'custom external edit');

  // Mark skillsOffered with the v2 fingerprint so activation notice stays quiet while testing Manage Skills command.
  const setupState = {
    welcomed: true,
    pathPrompt: 'accepted',
    skillsOffered: { codex: fingerprint, claude: fingerprint, agy: fingerprint },
  };

  // Update all updates claude and agy, skips codex, keeps agy disabled, and preserves + names coagent8-issue.
  const updatedAll = await runExtension({
    home,
    skillProfile: true,
    skillsSource: catalogV2,
    storedState: setupState,
    command: 'coagent8.manageSkills',
    steps: [{ label: '$(sync) Update all' }],
    action: 'Show Details',
  });
  assert.deepEqual(updatedAll.notifications, [], 'no extra activation notice or info notice when warning is shown');
  const bulkSection = updatedAll.menus[0].items.slice(-3);
  assert.deepEqual(
    bulkSection.map(item => (item.separator ? `-- ${item.label}` : [item.label, item.description])),
    ['-- All CLIs', ['$(sync) Update all', '2 updates available'], ['$(refresh) Reinstall all', 'rewrite installed packages']],
  );
  assert.deepEqual(
    fs.readFileSync(path.join(skillRoot('claude', home), 'coagent8-review', 'SKILL.md'), 'utf8'),
    fs.readFileSync(path.join(catalogV2, 'coagent8-review', 'SKILL.md'), 'utf8'),
  );
  assert.deepEqual(
    fs.readFileSync(path.join(disabledSkillRoot('agy', home), 'coagent8-doctor', 'SKILL.md'), 'utf8'),
    fs.readFileSync(path.join(catalogV2, 'coagent8-doctor', 'SKILL.md'), 'utf8'),
  );
  assert.equal(fs.existsSync(path.join(skillRoot('agy', home), 'coagent8-doctor', 'SKILL.md')), false);
  assert.equal(fs.readFileSync(conflictFile, 'utf8'), 'custom external edit');
  assert.match(updatedAll.warnings.at(-1), /Updated CoAgent8 skills for Claude Code CLI \(1\), Antigravity CLI \(1\)\./);
  assert.match(updatedAll.warnings.at(-1), /coagent8-issue/);
  assert.match(updatedAll.warnings.at(-1), /Start a new chat to refresh its skills/);
  assert.ok(updatedAll.reveals.length > 0, 'Show Details reveals output channel');

  // Reinstall all without confirmation writes nothing and modal names conflicting package.
  const configBefore = fs.readFileSync(path.join(home, '.coagent8/config.json'));
  const stateBefore = fs.readFileSync(path.join(home, '.coagent8/setup.json'));
  const cancelledReinstall = await runExtension({
    home,
    skillProfile: true,
    skillsSource: catalogV2,
    storedState: setupState,
    command: 'coagent8.manageSkills',
    steps: [{ label: '$(refresh) Reinstall all' }],
  });
  assert.ok(!cancelledReinstall.menus[0].items.some(item => item.label === '$(sync) Update all'), 'Update all hidden when up to date');
  assert.match(cancelledReinstall.warnings.at(-1), /Claude Code CLI: coagent8-issue \(enabled\)/);
  assert.match(cancelledReinstall.warningDetails.at(-1), /will be overwritten/);
  assert.equal(fs.readFileSync(conflictFile, 'utf8'), 'custom external edit');
  assert.deepEqual(fs.readFileSync(path.join(home, '.coagent8/config.json')), configBefore);
  assert.deepEqual(fs.readFileSync(path.join(home, '.coagent8/setup.json')), stateBefore);

  // If a copy appears in the other root after confirmation, Reinstall all rejects that client before applying.
  const hiddenDisabledConflict = path.join(disabledSkillRoot('claude', home), 'coagent8-issue', 'SKILL.md');
  const otherRootAppeared = await runExtension({
    home,
    skillProfile: true,
    skillsSource: catalogV2,
    storedState: setupState,
    command: 'coagent8.manageSkills',
    steps: [{ label: '$(refresh) Reinstall all' }],
    action: 'Overwrite and Reinstall',
    onWarning: ({ message }) => {
      if (message.includes('coagent8-issue')) {
        fs.mkdirSync(path.dirname(hiddenDisabledConflict), { recursive: true });
        fs.writeFileSync(hiddenDisabledConflict, 'newly appeared disabled conflict');
      }
    },
  });
  assert.match(otherRootAppeared.warnings.at(-1), /Failed for Claude Code CLI \(Changed after confirmation: coagent8-issue \(disabled\)/);
  assert.equal(fs.readFileSync(conflictFile, 'utf8'), 'custom external edit');
  assert.equal(fs.readFileSync(hiddenDisabledConflict, 'utf8'), 'newly appeared disabled conflict');
  fs.rmSync(path.dirname(hiddenDisabledConflict), { recursive: true, force: true });

  // Unselected conflicting package outside selection.installed does not block Reinstall all and is named as preserved.
  const unselectedConflict = path.join(skillRoot('claude', home), 'coagent8-doctor', 'SKILL.md');
  fs.mkdirSync(path.dirname(unselectedConflict), { recursive: true });
  fs.writeFileSync(unselectedConflict, 'unselected external skill');

  // Reinstall all with confirmation overwrites coagent8-issue, leaves unselected coagent8-doctor alone and names it.
  const confirmedReinstall = await runExtension({
    home,
    skillProfile: true,
    skillsSource: catalogV2,
    storedState: setupState,
    command: 'coagent8.manageSkills',
    steps: [{ label: '$(refresh) Reinstall all' }],
    action: 'Overwrite and Reinstall',
  });
  assert.deepEqual(fs.readFileSync(conflictFile, 'utf8'), fs.readFileSync(path.join(catalogV2, 'coagent8-issue', 'SKILL.md'), 'utf8'));
  assert.equal(fs.readFileSync(unselectedConflict, 'utf8'), 'unselected external skill');
  assert.match(
    confirmedReinstall.warnings.at(-1),
    /Reinstalled CoAgent8 skills for Codex CLI \(1\), Claude Code CLI \(2\), Antigravity CLI \(1\)\./,
  );
  assert.match(
    confirmedReinstall.warnings.at(-1),
    /Left alone because changed outside CoAgent8: Claude Code CLI \(coagent8-doctor \(enabled\)\)\./,
  );
  fs.rmSync(path.dirname(unselectedConflict), { recursive: true, force: true });

  // A package changed between Reinstall all preview and apply is preserved and named with its root in the failure message.
  const reviewFile = path.join(skillRoot('claude', home), 'coagent8-review', 'SKILL.md');
  let lockCalls = 0;
  const changedBetweenPreviewAndApply = await runExtension({
    home,
    skillProfile: true,
    skillsSource: catalogV2,
    storedState: setupState,
    command: 'coagent8.manageSkills',
    steps: [{ label: '$(refresh) Reinstall all' }],
    onBeforeSkillApply: () => {
      lockCalls++;
      // 1st setup.lease is codex apply; 2nd is claude apply after claude preview succeeded.
      if (lockCalls === 2) {
        fs.writeFileSync(reviewFile, 'race edit between preview and apply');
      }
    },
  });
  assert.ok(lockCalls >= 2);
  assert.equal(fs.readFileSync(reviewFile, 'utf8'), 'race edit between preview and apply');
  assert.match(
    changedBetweenPreviewAndApply.warnings.at(-1),
    /Failed for Claude Code CLI \(Changed after confirmation: coagent8-review \(enabled\)/,
  );
  // Restore coagent8-review for the partial-failure test below.
  fs.writeFileSync(reviewFile, fs.readFileSync(path.join(catalogV2, 'coagent8-review', 'SKILL.md'), 'utf8'));

  // Foreign copies are excluded from overwrite and modal, never block other clients, and instruct manual cleanup.
  const foreignDir = path.join(skillRoot('codex', home), 'coagent8-session', 'extra.txt');
  fs.writeFileSync(foreignDir, 'foreign');
  const foreignOnly = await runExtension({
    home,
    skillProfile: true,
    skillsSource: catalogV2,
    storedState: setupState,
    command: 'coagent8.manageSkills',
    steps: [{ label: '$(refresh) Reinstall all' }],
  });
  assert.match(foreignOnly.warnings.at(-1), /Reinstalled CoAgent8 skills for Claude Code CLI \(2\), Antigravity CLI \(1\)\./);
  assert.match(
    foreignOnly.warnings.at(-1),
    /Codex CLI \(coagent8-session \(enabled\) has other files or a link; remove or fix by hand to reinstall\)/,
  );
  assert.ok(
    !/Overwrite packages changed outside CoAgent8/.test(foreignOnly.warnings.join('\n')),
    'no modal shown for foreign-only conflicts',
  );
  assert.ok(!/Reinstalled CoAgent8 skills for[^.]*Codex CLI/.test(foreignOnly.warnings.at(-1)));

  // When a client has both a healthy package and a foreign package, Reinstall all reinstalls the healthy one and names the foreign one.
  {
    const env = {
      ...process.env,
      HOME: home,
      USERPROFILE: home,
      CODEX_HOME: path.join(home, '.codex'),
      coagent8_CONFIG: path.join(home, '.coagent8/config.json'),
    };
    delete env.CODEX_CONFIG_PATH;
    delete env.CLAUDE_CONFIG_DIR;
    delete env.GEMINI_CLI_HOME;
    const opts = { client: 'codex', home, env, skillsSource: catalogV2 };
    const cur = await manageSkills(opts);
    const sel = skillSelectionForAction(cur.selection, ['coagent8-review'], 'install');
    const prev = await manageSkills({ ...opts, selection: sel });
    await manageSkills({ ...opts, selection: sel, apply: prev.token });
  }
  const mixedForeign = await runExtension({
    home,
    skillProfile: true,
    skillsSource: catalogV2,
    storedState: setupState,
    command: 'coagent8.manageSkills',
    steps: [{ label: '$(refresh) Reinstall all' }],
  });
  assert.match(
    mixedForeign.warnings.at(-1),
    /Reinstalled CoAgent8 skills for Codex CLI \(1\), Claude Code CLI \(2\), Antigravity CLI \(1\)\./,
  );
  assert.match(
    mixedForeign.warnings.at(-1),
    /Codex CLI \(coagent8-session \(enabled\) has other files or a link; remove or fix by hand to reinstall\)/,
  );

  // A client failure during Reinstall all is named in Failed without claiming success for that client.
  const outsideCodex = path.join(root, 'outside-codex');
  fs.mkdirSync(outsideCodex, { recursive: true });
  fs.rmSync(skillRoot('codex', home), { recursive: true, force: true });
  fs.symlinkSync(outsideCodex, skillRoot('codex', home), process.platform === 'win32' ? 'junction' : 'dir');
  const partialFailure = await runExtension({
    home,
    skillProfile: true,
    skillsSource: catalogV2,
    storedState: setupState,
    command: 'coagent8.manageSkills',
    steps: [{ label: '$(refresh) Reinstall all' }],
  });
  assert.match(partialFailure.warnings.at(-1), /Reinstalled CoAgent8 skills for Claude Code CLI \(2\), Antigravity CLI \(1\)\./);
  assert.match(partialFailure.warnings.at(-1), /Failed for Codex CLI \(/);
  assert.ok(!/Reinstalled CoAgent8 skills for[^.]*Codex CLI/.test(partialFailure.warnings.at(-1)));
});

test('Manage Skills and activation tolerate one failing client and reconcile catalog-only removals', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent8-skills-resilience-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, 'home');
  const catalogFull = path.resolve(__dirname, '../../skills');
  const catalogReduced = path.join(root, 'catalog-reduced');
  fs.mkdirSync(catalogReduced, { recursive: true });
  for (const name of ['coagent8-review', 'coagent8-doctor']) {
    fs.cpSync(path.join(catalogFull, name), path.join(catalogReduced, name), { recursive: true });
  }

  const { manageSkills, skillSelectionForAction } = require('../../src/integrations/skill-management.ts');
  const { skillRoot } = require('../../src/integrations/skills.ts');
  const install = async (client, names) => {
    const env = {
      ...process.env,
      HOME: home,
      USERPROFILE: home,
      CODEX_HOME: path.join(home, '.codex'),
      coagent8_CONFIG: path.join(home, '.coagent8/config.json'),
    };
    delete env.CODEX_CONFIG_PATH;
    delete env.CLAUDE_CONFIG_DIR;
    delete env.GEMINI_CLI_HOME;
    const opts = { client, home, env, skillsSource: catalogFull };
    const cur = await manageSkills(opts);
    const sel = skillSelectionForAction(cur.selection, names, 'install');
    const prev = await manageSkills({ ...opts, selection: sel });
    await manageSkills({ ...opts, selection: sel, apply: prev.token });
  };
  await install('claude', ['coagent8-issue']);
  await install('agy', ['coagent8-session']);
  fs.writeFileSync(path.join(skillRoot('agy', home), 'coagent8-session', 'SKILL.md'), 'edited dropped skill');

  // Make codex fail inspection with a redirected skill root.
  const outside = path.join(root, 'outside');
  fs.mkdirSync(outside, { recursive: true });
  fs.mkdirSync(path.join(home, '.agents'), { recursive: true });
  fs.symlinkSync(outside, path.join(home, '.agents', 'skills'), process.platform === 'win32' ? 'junction' : 'dir');

  // Activation ignores the failing codex client and still offers Update Skills for claude's removable dropped package while naming agy's edited dropped copy.
  const notice = await runExtension({
    home,
    skillProfile: true,
    skillsSource: catalogReduced,
    activationOnly: true,
    awaitState: true,
    awaitNotifications: 1,
  });
  assert.deepEqual(notice.errors, []);
  assert.equal(
    notice.notifications[0].message,
    'Newer CoAgent8 skills are available for Claude Code CLI. Left alone: Antigravity CLI (coagent8-session (enabled)).',
  );
  assert.deepEqual(notice.notifications[0].actions, ['Update Skills']);
  assert.equal(notice.state.skillsOffered.codex, undefined, 'failed client is not recorded as offered');

  // When codex becomes healthy on the next activation with the same catalog, only codex is retried.
  fs.rmSync(path.join(home, '.agents', 'skills'), { recursive: true, force: true });
  await install('codex', ['coagent8-issue']);
  const retriedCodex = await runExtension({
    home,
    skillProfile: true,
    skillsSource: catalogReduced,
    storedState: notice.state,
    activationOnly: true,
    awaitState: true,
    awaitNotifications: 1,
  });
  assert.equal(retriedCodex.notifications[0].message, 'Newer CoAgent8 skills are available for Codex CLI.');
  assert.match(retriedCodex.state.skillsOffered.codex, /^[0-9a-f]{64}$/);
  // Reset codex back to failing for the Manage Skills picker test below.
  fs.rmSync(path.join(home, '.agents', 'skills'), { recursive: true, force: true });
  fs.symlinkSync(outside, path.join(home, '.agents', 'skills'), process.platform === 'win32' ? 'junction' : 'dir');

  // Manage Skills picker lists failing Codex CLI with its reason, keeps Update all for Claude, and clicking Update all removes claude's dropped skill and reports agy's edited dropped copy.
  const updated = await runExtension({
    home,
    skillProfile: true,
    skillsSource: catalogReduced,
    storedState: retriedCodex.state,
    command: 'coagent8.manageSkills',
    steps: [{ label: '$(error) Codex CLI' }, { label: '$(sync) Update all' }],
  });
  const codexItem = updated.menus[0].items.find(item => item.label === '$(error) Codex CLI');
  assert.ok(codexItem && /Linked skill root/.test(codexItem.description));
  assert.equal(codexItem.client, undefined);
  assert.ok(updated.menus[0].items.some(item => item.label === '$(sync) Update all' && item.description === '1 update available'));
  assert.equal(fs.existsSync(path.join(skillRoot('claude', home), 'coagent8-issue')), false);
  assert.equal(fs.readFileSync(path.join(skillRoot('agy', home), 'coagent8-session', 'SKILL.md'), 'utf8'), 'edited dropped skill');
  assert.match(updated.warnings.at(-1), /Updated CoAgent8 skills for Claude Code CLI \(1\)\./);
  assert.match(updated.warnings.at(-1), /Left alone because changed outside CoAgent8: Antigravity CLI \(coagent8-session \(enabled\)\)\./);
  assert.match(updated.warnings.at(-1), /Failed for Codex CLI \(/);
});

test('activation notice for preserved-only catalog changes names copies, offers Manage Skills, and ignores legacy string skillsOffered', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent8-skills-preserved-notice-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, 'home');
  const catalogV1 = path.join(root, 'catalog-v1');
  const catalogV2 = path.join(root, 'catalog-v2');
  const sourceCatalog = path.resolve(__dirname, '../../skills');
  fs.cpSync(sourceCatalog, catalogV1, { recursive: true });
  fs.cpSync(sourceCatalog, catalogV2, { recursive: true });
  fs.appendFileSync(path.join(catalogV2, 'coagent8-review', 'SKILL.md'), '\nPreserved conflict v2.\n');

  const { manageSkills, skillSelectionForAction } = require('../../src/integrations/skill-management.ts');
  const { skillRoot } = require('../../src/integrations/skills.ts');
  const env = {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    CODEX_HOME: path.join(home, '.codex'),
    coagent8_CONFIG: path.join(home, '.coagent8/config.json'),
  };
  delete env.CODEX_CONFIG_PATH;
  delete env.CLAUDE_CONFIG_DIR;
  delete env.GEMINI_CLI_HOME;
  const opts = { client: 'claude', home, env, skillsSource: catalogV1 };
  const cur = await manageSkills(opts);
  const sel = skillSelectionForAction(cur.selection, ['coagent8-review'], 'install');
  const prev = await manageSkills({ ...opts, selection: sel });
  await manageSkills({ ...opts, selection: sel, apply: prev.token });
  fs.writeFileSync(path.join(skillRoot('claude', home), 'coagent8-review', 'SKILL.md'), 'edited by user');

  // Legacy string skillsOffered is treated as no record, and preserved-only change offers Manage Skills.
  const notice = await runExtension({
    home,
    skillProfile: true,
    skillsSource: catalogV2,
    storedState: { welcomed: true, pathPrompt: 'accepted', skillsOffered: 'legacy-string' },
    activationOnly: true,
    action: 'Manage Skills',
    awaitState: true,
    awaitNotifications: 1,
  });
  assert.equal(notice.notifications.length, 1);
  assert.equal(
    notice.notifications[0].message,
    'CoAgent8 skills changed; edited copies left alone: Claude Code CLI (coagent8-review (enabled)).',
  );
  assert.deepEqual(notice.notifications[0].actions, ['Manage Skills']);
  assert.deepEqual(notice.requests, [['coagent8.manageSkills']]);
  assert.equal(typeof notice.state.skillsOffered, 'object');

  // Same fingerprint is not offered again.
  const second = await runExtension({
    home,
    skillProfile: true,
    skillsSource: catalogV2,
    storedState: notice.state,
    activationOnly: true,
  });
  assert.deepEqual(second.notifications, []);
});

test('bulk actions refuse intervening selection changes and notice/Manage Skills name outdated foreign copies', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent8-skills-round3-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, 'home');
  const catalogV1 = path.join(root, 'catalog-v1');
  const catalogV2 = path.join(root, 'catalog-v2');
  const sourceCatalog = path.resolve(__dirname, '../../skills');
  fs.cpSync(sourceCatalog, catalogV1, { recursive: true });
  fs.cpSync(sourceCatalog, catalogV2, { recursive: true });
  fs.appendFileSync(path.join(catalogV2, 'coagent8-review', 'SKILL.md'), '\nRound 3 revision.\n');
  fs.appendFileSync(path.join(catalogV2, 'coagent8-doctor', 'SKILL.md'), '\nRound 3 revision.\n');

  const { manageSkills, skillSelectionForAction } = require('../../src/integrations/skill-management.ts');
  const { readSkillCatalog, skillRoot, disabledSkillRoot } = require('../../src/integrations/skills.ts');
  const { setBackendSkills } = require('../../src/config.ts');
  const fingerprintV2 = require('node:crypto')
    .createHash('sha256')
    .update(
      JSON.stringify(
        readSkillCatalog(catalogV2)
          .map(pkg => [pkg.name, pkg.digest])
          .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0)),
      ),
    )
    .digest('hex');
  const install = async (client, enabled, disabled = []) => {
    const env = {
      ...process.env,
      HOME: home,
      USERPROFILE: home,
      CODEX_HOME: path.join(home, '.codex'),
      coagent8_CONFIG: path.join(home, '.coagent8/config.json'),
    };
    delete env.CODEX_CONFIG_PATH;
    delete env.CLAUDE_CONFIG_DIR;
    delete env.GEMINI_CLI_HOME;
    const opts = { client, home, env, skillsSource: catalogV1 };
    const cur = await manageSkills(opts);
    let sel = skillSelectionForAction(cur.selection, [...enabled, ...disabled], 'install');
    if (disabled.length) sel = skillSelectionForAction(sel, disabled, 'disable');
    const prev = await manageSkills({ ...opts, selection: sel });
    await manageSkills({ ...opts, selection: sel, apply: prev.token });
  };

  // Foreign copies (extra file in directory) on enabled claude skill and disabled agy skill.
  await install('claude', ['coagent8-review']);
  await install('agy', [], ['coagent8-doctor']);
  fs.writeFileSync(path.join(skillRoot('claude', home), 'coagent8-review', 'extra.txt'), 'foreign active');
  fs.writeFileSync(path.join(disabledSkillRoot('agy', home), 'coagent8-doctor', 'extra.txt'), 'foreign disabled');

  // With unchanged v1 catalog, no notice is shown for foreign copies.
  const quietV1 = await runExtension({ home, skillProfile: true, skillsSource: catalogV1, activationOnly: true });
  assert.deepEqual(quietV1.notifications, []);

  // With v2 catalog changing those packages, activation notice names both foreign copies with their locations and offers Manage Skills.
  const noticeV2 = await runExtension({
    home,
    skillProfile: true,
    skillsSource: catalogV2,
    activationOnly: true,
    awaitState: true,
    awaitNotifications: 1,
  });
  assert.equal(
    noticeV2.notifications[0].message,
    'CoAgent8 skills changed; edited copies left alone: Claude Code CLI (coagent8-review (enabled)); Antigravity CLI (coagent8-doctor (disabled)).',
  );
  assert.deepEqual(noticeV2.notifications[0].actions, ['Manage Skills']);

  // A foreign copy moved to the other root (enabled ownership moved into disabled root) is also detected and named with its location.
  fs.rmSync(path.join(skillRoot('claude', home), 'coagent8-review'), { recursive: true, force: true });
  const movedClaudeDisabled = path.join(disabledSkillRoot('claude', home), 'coagent8-review');
  fs.mkdirSync(movedClaudeDisabled, { recursive: true });
  fs.writeFileSync(path.join(movedClaudeDisabled, 'extra.txt'), 'moved foreign');
  const movedNotice = await runExtension({
    home,
    skillProfile: true,
    skillsSource: catalogV2,
    activationOnly: true,
    awaitState: true,
    awaitNotifications: 1,
  });
  assert.match(movedNotice.notifications[0].message, /Claude Code CLI \(coagent8-review \(disabled\)\)/);
  fs.rmSync(movedClaudeDisabled, { recursive: true, force: true });
  fs.mkdirSync(path.join(skillRoot('claude', home), 'coagent8-review'), { recursive: true });
  fs.writeFileSync(
    path.join(skillRoot('claude', home), 'coagent8-review', 'SKILL.md'),
    fs.readFileSync(path.join(catalogV1, 'coagent8-review', 'SKILL.md'), 'utf8'),
  );
  fs.writeFileSync(path.join(skillRoot('claude', home), 'coagent8-review', 'extra.txt'), 'foreign active');

  // Single-client Manage Skills action also names the preserved foreign copy with its location.
  const singleClient = await runExtension({
    home,
    skillProfile: true,
    skillsSource: catalogV2,
    storedState: noticeV2.state,
    command: 'coagent8.manageSkills',
    steps: [{ client: 'claude' }, { action: 'install' }, { names: ['coagent8-issue'] }],
  });
  assert.match(
    singleClient.warnings.at(-1),
    /Left alone because changed outside CoAgent8: coagent8-review \(enabled\) has other files or a link; remove or fix by hand to reinstall\./,
  );

  // Set up clean outdated codex + claude with an edited conflict and test Reinstall all refusing an intervening selection change.
  fs.rmSync(path.join(skillRoot('claude', home), 'coagent8-review', 'extra.txt'));
  fs.rmSync(path.join(disabledSkillRoot('agy', home), 'coagent8-doctor', 'extra.txt'));
  await install('codex', ['coagent8-review']);
  const claudeIssue = path.join(skillRoot('claude', home), 'coagent8-issue', 'SKILL.md');
  fs.writeFileSync(claudeIssue, 'external edit for modal');
  const configFile = path.join(home, '.coagent8', 'config.json');
  const offeredV2 = {
    welcomed: true,
    pathPrompt: 'accepted',
    skillsOffered: { codex: fingerprintV2, claude: fingerprintV2, agy: fingerprintV2 },
  };
  const modifiedClaudeSelection = { installed: ['coagent8-issue', 'coagent8-review'], disabled: ['coagent8-review'] };
  const reinstallChangedSelection = await runExtension({
    home,
    skillProfile: true,
    skillsSource: catalogV2,
    storedState: offeredV2,
    command: 'coagent8.manageSkills',
    steps: [{ label: '$(refresh) Reinstall all' }],
    action: 'Overwrite and Reinstall',
    onWarning: async ({ message }) => {
      if (message.includes('coagent8-issue')) {
        await setBackendSkills('claude', modifiedClaudeSelection, configFile);
      }
    },
  });
  assert.match(reinstallChangedSelection.warnings.at(-1), /Failed for Claude Code CLI \(Skill selection changed; run it again\.\)/);
  assert.deepEqual(JSON.parse(fs.readFileSync(configFile, 'utf8')).backends.claude.skills, modifiedClaudeSelection);
  assert.equal(fs.readFileSync(claudeIssue, 'utf8'), 'external edit for modal');

  // Test Update all refusing to overwrite an intervening selection change between preview and apply.
  const freshClaude = { installed: ['coagent8-review'], disabled: [] };
  await setBackendSkills('claude', freshClaude, configFile);
  let updateLockCalls = 0;
  const intervenedSelection = { installed: ['coagent8-review'], disabled: ['coagent8-review'] };
  const updateChangedSelection = await runExtension({
    home,
    skillProfile: true,
    skillsSource: catalogV2,
    storedState: offeredV2,
    command: 'coagent8.manageSkills',
    steps: [{ label: '$(sync) Update all' }],
    onBeforeSkillApply: async () => {
      updateLockCalls++;
      // codex is already up to date on v2, so 1st setup.lease is claude apply after claude preview succeeded.
      if (updateLockCalls === 1) {
        await setBackendSkills('claude', intervenedSelection, configFile);
      }
    },
  });
  assert.ok(updateLockCalls >= 1);
  assert.match(updateChangedSelection.warnings.at(-1), /Failed for Claude Code CLI \(Skill selection changed; run it again\.\)/);
  assert.deepEqual(JSON.parse(fs.readFileSync(configFile, 'utf8')).backends.claude.skills, intervenedSelection);
});

test('bulk skill Update all and Reinstall all handle concurrent updates between preview and apply', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent8-skills-concurrent-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, 'home');
  const catalogV1 = path.join(root, 'catalog-v1');
  const catalogV2 = path.join(root, 'catalog-v2');
  const sourceCatalog = path.resolve(__dirname, '../../skills');
  fs.cpSync(sourceCatalog, catalogV1, { recursive: true });
  fs.cpSync(sourceCatalog, catalogV2, { recursive: true });
  fs.appendFileSync(path.join(catalogV2, 'coagent8-review', 'SKILL.md'), '\nConcurrent v2.\n');

  const { manageSkills, skillSelectionForAction } = require('../../src/integrations/skill-management.ts');
  const { readSkillCatalog, skillRoot } = require('../../src/integrations/skills.ts');
  const fingerprintV2 = require('node:crypto')
    .createHash('sha256')
    .update(
      JSON.stringify(
        readSkillCatalog(catalogV2)
          .map(pkg => [pkg.name, pkg.digest])
          .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0)),
      ),
    )
    .digest('hex');
  const offeredV2 = {
    welcomed: true,
    pathPrompt: 'accepted',
    skillsOffered: { codex: fingerprintV2, claude: fingerprintV2, agy: fingerprintV2 },
  };
  const envForHome = () => {
    const env = {
      ...process.env,
      HOME: home,
      USERPROFILE: home,
      CODEX_HOME: path.join(home, '.codex'),
      coagent8_CONFIG: path.join(home, '.coagent8/config.json'),
    };
    delete env.CODEX_CONFIG_PATH;
    delete env.CLAUDE_CONFIG_DIR;
    delete env.GEMINI_CLI_HOME;
    return env;
  };
  const install = async (client, catalog, names) => {
    const opts = { client, home, env: envForHome(), skillsSource: catalog };
    const cur = await manageSkills(opts);
    const sel = skillSelectionForAction(cur.selection, names, 'install');
    const prev = await manageSkills({ ...opts, selection: sel });
    await manageSkills({ ...opts, selection: sel, apply: prev.token });
  };
  const concurrentUpdate = async (client, catalog) => {
    const opts = { client, home, env: envForHome(), skillsSource: catalog };
    const cur = await manageSkills(opts);
    const prev = await manageSkills({ ...opts, selection: cur.selection });
    await manageSkills({ ...opts, selection: cur.selection, apply: prev.token });
  };

  // 1. Update all: another window updates Codex CLI between preview and apply; Codex is counted as up to date (skipped) and Claude Code CLI updates.
  await install('codex', catalogV1, ['coagent8-review']);
  await install('claude', catalogV1, ['coagent8-review']);
  let call1 = 0;
  const sameClientAlreadyUpdated = await runExtension({
    home,
    skillProfile: true,
    skillsSource: catalogV2,
    storedState: offeredV2,
    command: 'coagent8.manageSkills',
    steps: [{ label: '$(sync) Update all' }],
    onBeforeSkillApply: async () => {
      call1++;
      // 1st setup.lease is codex apply after codex preview.
      if (call1 === 1) await concurrentUpdate('codex', catalogV2);
    },
  });
  assert.equal(
    sameClientAlreadyUpdated.warnings.length,
    0,
    `no false failure warning: ${JSON.stringify(sameClientAlreadyUpdated.warnings)}`,
  );
  assert.match(sameClientAlreadyUpdated.notifications.at(-1).message, /^Updated CoAgent8 skills for Claude Code CLI \(1\)\./);
  assert.deepEqual(
    fs.readFileSync(path.join(skillRoot('codex', home), 'coagent8-review', 'SKILL.md'), 'utf8'),
    fs.readFileSync(path.join(catalogV2, 'coagent8-review', 'SKILL.md'), 'utf8'),
  );
  assert.deepEqual(
    fs.readFileSync(path.join(skillRoot('claude', home), 'coagent8-review', 'SKILL.md'), 'utf8'),
    fs.readFileSync(path.join(catalogV2, 'coagent8-review', 'SKILL.md'), 'utf8'),
  );

  // 2. Update all: when all remaining clients were already updated concurrently, notice says already up to date.
  await install('codex', catalogV1, ['coagent8-review']);
  await concurrentUpdate('claude', catalogV2);
  let call2 = 0;
  const allAlreadyUpdated = await runExtension({
    home,
    skillProfile: true,
    skillsSource: catalogV2,
    storedState: offeredV2,
    command: 'coagent8.manageSkills',
    steps: [{ label: '$(sync) Update all' }],
    onBeforeSkillApply: async () => {
      call2++;
      if (call2 === 1) await concurrentUpdate('codex', catalogV2);
    },
  });
  assert.equal(allAlreadyUpdated.warnings.length, 0);
  assert.equal(allAlreadyUpdated.notifications.at(-1).message, 'CoAgent8 skills are already up to date.');

  // 3. Update all: another window updates Claude between Codex's preview and apply (Codex still outdated -> retries once and succeeds).
  await install('codex', catalogV1, ['coagent8-review']);
  await install('claude', catalogV1, ['coagent8-review']);
  let call3 = 0;
  const otherClientUpdated = await runExtension({
    home,
    skillProfile: true,
    skillsSource: catalogV2,
    storedState: offeredV2,
    command: 'coagent8.manageSkills',
    steps: [{ label: '$(sync) Update all' }],
    onBeforeSkillApply: async () => {
      call3++;
      if (call3 === 1) await concurrentUpdate('claude', catalogV2);
    },
  });
  assert.equal(otherClientUpdated.warnings.length, 0, `no failure on single retry: ${JSON.stringify(otherClientUpdated.warnings)}`);
  assert.match(otherClientUpdated.notifications.at(-1).message, /^Updated CoAgent8 skills for Codex CLI \(1\)\./);
  assert.deepEqual(
    fs.readFileSync(path.join(skillRoot('codex', home), 'coagent8-review', 'SKILL.md'), 'utf8'),
    fs.readFileSync(path.join(catalogV2, 'coagent8-review', 'SKILL.md'), 'utf8'),
  );

  // 4. Update all: a second preview mismatch on retry is reported as a failure.
  await install('codex', catalogV1, ['coagent8-review']);
  await install('claude', catalogV1, ['coagent8-review']);
  await install('agy', catalogV1, ['coagent8-review']);
  let call4 = 0;
  const secondMismatch = await runExtension({
    home,
    skillProfile: true,
    skillsSource: catalogV2,
    storedState: offeredV2,
    command: 'coagent8.manageSkills',
    steps: [{ label: '$(sync) Update all' }],
    onBeforeSkillApply: async () => {
      call4++;
      if (call4 === 1) await concurrentUpdate('claude', catalogV2);
      else if (call4 === 2) await concurrentUpdate('agy', catalogV2);
    },
  });
  assert.match(secondMismatch.warnings.at(-1), /Failed for Codex CLI \(Skill preview changed; inspect a fresh preview before applying\.\)/);

  // 5. Reinstall all: another window updates another client (setup.json changes, targeted roots unchanged) -> retries once and succeeds.
  const uninstall = async (client, catalog, names) => {
    const opts = { client, home, env: envForHome(), skillsSource: catalog };
    const cur = await manageSkills(opts);
    const sel = skillSelectionForAction(cur.selection, names, 'uninstall');
    const prev = await manageSkills({ ...opts, selection: sel });
    await manageSkills({ ...opts, selection: sel, apply: prev.token });
  };
  await uninstall('claude', catalogV2, ['coagent8-review']);
  await uninstall('agy', catalogV2, ['coagent8-review']);
  await install('codex', catalogV2, ['coagent8-review']);
  let call5 = 0;
  const reinstallRetrySuccess = await runExtension({
    home,
    skillProfile: true,
    skillsSource: catalogV2,
    storedState: offeredV2,
    command: 'coagent8.manageSkills',
    steps: [{ label: '$(refresh) Reinstall all' }],
    onBeforeSkillApply: async () => {
      call5++;
      if (call5 === 1) await install('claude', catalogV2, ['coagent8-review']);
    },
  });
  assert.equal(
    reinstallRetrySuccess.warnings.length,
    0,
    `no failure on reinstall retry: ${JSON.stringify(reinstallRetrySuccess.warnings)}`,
  );
  assert.match(reinstallRetrySuccess.notifications.at(-1).message, /^Reinstalled CoAgent8 skills for Codex CLI \(1\)\./);

  // 6. Reinstall all: another window cleanly updates the same client's outdated skills between preview and apply -> counted as skipped, no false failure.
  await install('codex', catalogV1, ['coagent8-review']);
  let call6 = 0;
  const reinstallSameUpdated = await runExtension({
    home,
    skillProfile: true,
    skillsSource: catalogV2,
    storedState: offeredV2,
    command: 'coagent8.manageSkills',
    steps: [{ label: '$(refresh) Reinstall all' }],
    onBeforeSkillApply: async () => {
      call6++;
      if (call6 === 1) await concurrentUpdate('codex', catalogV2);
    },
  });
  assert.equal(
    reinstallSameUpdated.warnings.length,
    0,
    `no false failure when concurrent window updated same client: ${JSON.stringify(reinstallSameUpdated.warnings)}`,
  );
  assert.match(reinstallSameUpdated.notifications.at(-1).message, /^Reinstalled CoAgent8 skills for Claude Code CLI \(1\)\./);

  // 7. Reinstall all: a second preview mismatch on retry is reported as a failure.
  await uninstall('claude', catalogV2, ['coagent8-review']);
  await uninstall('agy', catalogV2, ['coagent8-review']);
  await install('codex', catalogV2, ['coagent8-review']);
  let call7 = 0;
  const reinstallSecondMismatch = await runExtension({
    home,
    skillProfile: true,
    skillsSource: catalogV2,
    storedState: offeredV2,
    command: 'coagent8.manageSkills',
    steps: [{ label: '$(refresh) Reinstall all' }],
    onBeforeSkillApply: async () => {
      call7++;
      if (call7 === 1) await install('claude', catalogV2, ['coagent8-review']);
      else if (call7 === 2) await install('agy', catalogV2, ['coagent8-review']);
    },
  });
  assert.match(
    reinstallSecondMismatch.warnings.at(-1),
    /Failed for Codex CLI \(Skill preview changed; inspect a fresh preview before applying\.\)/,
  );
});

test('extensions.onDidChange installs and selects a changed bundle, fires definition change, and notifies (#295)', async () => {
  const { createHash } = require('node:crypto');
  const pkgVersion = require('../../package.json').version;
  const makeFixtureBundle = marker =>
    [
      `// ${marker}`,
      "const rl = require('node:readline').createInterface({ input: process.stdin });",
      "rl.on('line', line => {",
      '  if (!line.trim()) return;',
      '  const msg = JSON.parse(line);',
      "  if (msg.method === 'initialize') process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { serverInfo: { name: 'coagent8' } } }) + '\\n');",
      "  else if (msg.method === 'tools/list') process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { tools: [{ name: 'doctor' }] } }) + '\\n');",
      '});',
    ].join('\n');
  const bundleV1 = makeFixtureBundle('build-1');
  const bundleV2 = makeFixtureBundle('build-2');
  const digestV1 = createHash('sha256').update(bundleV1).digest('hex');
  const digestV2 = createHash('sha256').update(bundleV2).digest('hex');

  let pointerBefore;
  let pointerAfter;
  let newRuntimeExists = false;
  const result = await runExtension({
    activationOnly: true,
    runtimeBundle: bundleV1,
    onAfterActivate: async ({ extensionRoot, homeDir, fireExtensionsChange }) => {
      const pointerFile = path.join(homeDir, '.coagent8', 'runtime', 'current', 'pointer.json');
      pointerBefore = JSON.parse(fs.readFileSync(pointerFile, 'utf8'));
      fs.writeFileSync(path.join(extensionRoot, 'dist', 'index.cjs'), bundleV2);
      await fireExtensionsChange();
      pointerAfter = JSON.parse(fs.readFileSync(pointerFile, 'utf8'));
      newRuntimeExists = fs.existsSync(path.join(homeDir, '.coagent8', 'runtime', digestV2, 'index.cjs'));
    },
  });

  assert.equal(pointerBefore.digest, digestV1);
  assert.equal(pointerAfter.digest, digestV2);
  assert.equal(newRuntimeExists, true);
  assert.equal(result.definitionChanges, 1);
  const switchedNotice = result.notifications.find(item => item.message.startsWith('CoAgent8 switched to the newly installed build'));
  assert.deepEqual(switchedNotice, {
    message: `CoAgent8 switched to the newly installed build ${pkgVersion} (${digestV2.slice(0, 8)}).`,
    actions: [],
  });
});

test('extensions.onDidChange with an unchanged bundle fires no definition change for the runtime (#295)', async () => {
  const result = await runExtension({
    activationOnly: true,
    onAfterActivate: async ({ fireExtensionsChange }) => {
      await fireExtensionsChange();
    },
  });

  assert.equal(result.definitionChanges, 0);
  assert.equal(
    result.notifications.some(item => item.message.includes('switched to the newly installed build')),
    false,
  );
});

test('extensions.onDidChange defers runtime switch while a CoAgent8 task is running and switches once it finishes (#295)', async () => {
  const { createHash } = require('node:crypto');
  const pkgVersion = require('../../package.json').version;
  const makeFixtureBundle = marker =>
    [
      `// ${marker}`,
      "const rl = require('node:readline').createInterface({ input: process.stdin });",
      "rl.on('line', line => {",
      '  if (!line.trim()) return;',
      '  const msg = JSON.parse(line);',
      "  if (msg.method === 'initialize') process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { serverInfo: { name: 'coagent8' } } }) + '\\n');",
      "  else if (msg.method === 'tools/list') process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { tools: [{ name: 'doctor' }] } }) + '\\n');",
      '});',
    ].join('\n');
  const bundleV1 = makeFixtureBundle('defer-build-1');
  const bundleV2 = makeFixtureBundle('defer-build-2');
  const digestV1 = createHash('sha256').update(bundleV1).digest('hex');
  const digestV2 = createHash('sha256').update(bundleV2).digest('hex');

  let pointerWhileRunning;
  let definitionChangesWhileRunning;
  let notificationsWhileRunning;
  let pointerAfterFinish;
  const result = await runExtension({
    activationOnly: true,
    runtimeBundle: bundleV1,
    runtimeSwitchTimings: { pollMs: 25 },
    onAfterActivate: async ({ extensionRoot, homeDir, fireExtensionsChange, getDefinitionChanges, notifications }) => {
      const pointerFile = path.join(homeDir, '.coagent8', 'runtime', 'current', 'pointer.json');
      const endActivity = writeActivity(path.join(homeDir, '.coagent8'));
      fs.writeFileSync(path.join(extensionRoot, 'dist', 'index.cjs'), bundleV2);

      const pending = fireExtensionsChange();
      await new Promise(resolve => setTimeout(resolve, 90));
      pointerWhileRunning = JSON.parse(fs.readFileSync(pointerFile, 'utf8'));
      definitionChangesWhileRunning = getDefinitionChanges();
      notificationsWhileRunning = notifications.filter(item => item.message.includes('switched to the newly installed build')).length;

      endActivity();
      await pending;
      pointerAfterFinish = JSON.parse(fs.readFileSync(pointerFile, 'utf8'));
    },
  });

  assert.equal(pointerWhileRunning.digest, digestV1, 'pointer stays on old runtime while task runs');
  assert.equal(definitionChangesWhileRunning, 0, 'server restart is deferred while task runs');
  assert.equal(notificationsWhileRunning, 0, 'no switched notice while task runs');
  assert.equal(
    result.notifications.filter(
      item => item.message === 'A new CoAgent8 build is installed; it starts when the running CoAgent8 tasks finish.',
    ).length,
    1,
    'wait notice shown once when waiting starts',
  );
  assert.equal(pointerAfterFinish.digest, digestV2, 'pointer switches after running task finishes');
  assert.equal(result.definitionChanges, 1, 'definition change fires once after task finishes');
  const switchedNotice = result.notifications.find(item => item.message.startsWith('CoAgent8 switched to the newly installed build'));
  assert.deepEqual(switchedNotice, {
    message: `CoAgent8 switched to the newly installed build ${pkgVersion} (${digestV2.slice(0, 8)}).`,
    actions: [],
  });
});

test('multi-window: second window adopts shared pointer without reinstalling (#295)', async () => {
  const { createHash } = require('node:crypto');
  const pkgVersion = require('../../package.json').version;
  const { installAndSelectVerifiedRuntime } = require('../../src/integrations/runtime-manager.ts');
  const makeFixtureBundle = marker =>
    [
      `// ${marker}`,
      "const rl = require('node:readline').createInterface({ input: process.stdin });",
      "rl.on('line', line => {",
      '  if (!line.trim()) return;',
      '  const msg = JSON.parse(line);',
      "  if (msg.method === 'initialize') process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { serverInfo: { name: 'coagent8' } } }) + '\\n');",
      "  else if (msg.method === 'tools/list') process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { tools: [{ name: 'doctor' }] } }) + '\\n');",
      '});',
    ].join('\n');
  const bundleV1 = makeFixtureBundle('mw-1');
  const bundleV2 = makeFixtureBundle('mw-2');
  const digestV2 = createHash('sha256').update(bundleV2).digest('hex');

  const result = await runExtension({
    activationOnly: true,
    runtimeBundle: bundleV1,
    onAfterActivate: async ({ extensionRoot, homeDir, fireExtensionsChange }) => {
      const bundleFile = path.join(extensionRoot, 'dist', 'index.cjs');
      fs.writeFileSync(bundleFile, bundleV2);
      // Simulate window 1 already installing & selecting bundleV2 in the shared pointer.
      await installAndSelectVerifiedRuntime({
        home: homeDir,
        runtimeSource: bundleFile,
        version: pkgVersion,
        replaceEqualVersion: true,
      });
      // Window 2 reacts to extensions.onDidChange and should adopt without reinstalling.
      await fireExtensionsChange();
    },
  });

  assert.equal(result.definitionChanges, 1);
  assert.ok(
    result.reports.some(line => line.includes('"action": "adopted"') && line.includes(digestV2)),
    `expected adopted switch report: ${JSON.stringify(result.reports)}`,
  );
  const switchedNotice = result.notifications.find(item => item.message.startsWith('CoAgent8 switched to the newly installed build'));
  assert.deepEqual(switchedNotice, {
    message: `CoAgent8 switched to the newly installed build ${pkgVersion} (${digestV2.slice(0, 8)}).`,
    actions: [],
  });
});

test('config refresh during deferred runtime switch keeps serving old bundle until tasks finish (#295)', async () => {
  const { createHash } = require('node:crypto');
  const makeFixtureBundle = marker =>
    [
      `// ${marker}`,
      "const rl = require('node:readline').createInterface({ input: process.stdin });",
      "rl.on('line', line => {",
      '  if (!line.trim()) return;',
      '  const msg = JSON.parse(line);',
      "  if (msg.method === 'initialize') process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { serverInfo: { name: 'coagent8' } } }) + '\\n');",
      "  else if (msg.method === 'tools/list') process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { tools: [{ name: 'doctor' }] } }) + '\\n');",
      '});',
    ].join('\n');
  const bundleV1 = makeFixtureBundle('cfg-wait-1');
  const bundleV2 = makeFixtureBundle('cfg-wait-2');
  const digestV1 = createHash('sha256').update(bundleV1).digest('hex');
  const digestV2 = createHash('sha256').update(bundleV2).digest('hex');

  let mcpDuringWait;
  let defDuringWait;
  let mcpAfterSwitch;
  await runExtension({
    activationOnly: true,
    runtimeBundle: bundleV1,
    runtimeSwitchTimings: { pollMs: 25 },
    onAfterActivate: async ({ extensionRoot, homeDir, fireExtensionsChange, fireConfigurationChange, provideMcpServerDefinitions }) => {
      const mcpFile = path.join(extensionRoot, 'User', 'mcp.json');
      const endActivity = writeActivity(path.join(homeDir, '.coagent8'));
      fs.writeFileSync(path.join(extensionRoot, 'dist', 'index.cjs'), bundleV2);

      const pending = fireExtensionsChange();
      await new Promise(resolve => setTimeout(resolve, 60));

      // Config refresh during the wait must keep serving bundleV1 in both mcp.json and provider definitions.
      await fireConfigurationChange('coagent8.configPath');
      mcpDuringWait = JSON.parse(fs.readFileSync(mcpFile, 'utf8'));
      // Temporarily remove mcp.json to read provideMcpServerDefinitions directly, then restore.
      const savedMcpText = fs.readFileSync(mcpFile, 'utf8');
      fs.rmSync(mcpFile);
      defDuringWait = provideMcpServerDefinitions();
      fs.writeFileSync(mcpFile, savedMcpText);

      endActivity();
      await pending;
      mcpAfterSwitch = JSON.parse(fs.readFileSync(mcpFile, 'utf8'));
    },
  });

  assert.ok(mcpDuringWait.servers.CoAgent8.args[0].includes(digestV1), 'mcp.json keeps old runtime during wait');
  assert.equal(defDuringWait.length, 1);
  assert.ok(defDuringWait[0].args[0].includes(digestV1), 'provider definition args[0] points to immutable old runtime copy during wait');
  assert.ok(defDuringWait[0].version.endsWith(`#${digestV1}`), 'provider definition keeps old digest during wait');
  assert.ok(mcpAfterSwitch.servers.CoAgent8.args[0].includes(digestV2), 'mcp.json switches to new runtime after task finishes');
});

test('refused pinned digest is cached and not retried until pin changes (#295)', async () => {
  const { createHash } = require('node:crypto');
  const { rollbackOrPinRuntime, unpinRuntime } = require('../../src/integrations/runtime-manager.ts');
  const makeFixtureBundle = marker =>
    [
      `// ${marker}`,
      "const rl = require('node:readline').createInterface({ input: process.stdin });",
      "rl.on('line', line => {",
      '  if (!line.trim()) return;',
      '  const msg = JSON.parse(line);',
      "  if (msg.method === 'initialize') process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { serverInfo: { name: 'coagent8' } } }) + '\\n');",
      "  else if (msg.method === 'tools/list') process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { tools: [{ name: 'doctor' }] } }) + '\\n');",
      '});',
    ].join('\n');
  const bundleV1 = makeFixtureBundle('pin-1');
  const bundleV2 = makeFixtureBundle('pin-2');
  const digestV1 = createHash('sha256').update(bundleV1).digest('hex');
  const digestV2 = createHash('sha256').update(bundleV2).digest('hex');

  let blockedReportsAfterFirst = 0;
  let blockedReportsAfterSecond = 0;
  let pointerAfterUnpin;
  const result = await runExtension({
    activationOnly: true,
    runtimeBundle: bundleV1,
    runtimeSwitchTimings: { pollMs: 25 },
    onAfterActivate: async ({ extensionRoot, homeDir, fireExtensionsChange, reports }) => {
      await rollbackOrPinRuntime({ home: homeDir, digest: digestV1, reason: 'test pin' });
      fs.writeFileSync(path.join(extensionRoot, 'dist', 'index.cjs'), bundleV2);
      await fireExtensionsChange();
      blockedReportsAfterFirst = reports.filter(line => line.includes('pinned-blocked')).length;

      // Start a running task and fire onDidChange again: refused digest must be skipped immediately without waiting.
      const endActivity = writeActivity(path.join(homeDir, '.coagent8'));
      await fireExtensionsChange();
      blockedReportsAfterSecond = reports.filter(line => line.includes('pinned-blocked')).length;

      // Once task finishes and pin is removed, a subsequent onDidChange switches to digestV2.
      endActivity();
      await unpinRuntime(homeDir, 'current');
      await fireExtensionsChange();
      const pointerFile = path.join(homeDir, '.coagent8', 'runtime', 'current', 'pointer.json');
      pointerAfterUnpin = JSON.parse(fs.readFileSync(pointerFile, 'utf8'));
    },
  });

  assert.equal(blockedReportsAfterFirst, 1);
  assert.equal(blockedReportsAfterSecond, 1, 'second onDidChange did not retry refused pinned digest');
  assert.equal(
    result.notifications.some(item => item.message.includes('starts when the running CoAgent8 tasks finish')),
    false,
    'refused digest did not enter task wait',
  );
  assert.equal(pointerAfterUnpin.digest, digestV2, 'unpinning invalidates refusal cache and switches');
  assert.equal(result.definitionChanges, 1);
});

test('session and task records without an activity file do not defer a runtime switch (#379)', async () => {
  const { createHash } = require('node:crypto');
  const makeFixtureBundle = marker =>
    [
      `// ${marker}`,
      "const rl = require('node:readline').createInterface({ input: process.stdin });",
      "rl.on('line', line => {",
      '  if (!line.trim()) return;',
      '  const msg = JSON.parse(line);',
      "  if (msg.method === 'initialize') process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { serverInfo: { name: 'coagent8' } } }) + '\\n');",
      "  else if (msg.method === 'tools/list') process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { tools: [{ name: 'doctor' }] } }) + '\\n');",
      '});',
    ].join('\n');
  const bundleV1 = makeFixtureBundle('records-1');
  const bundleV2 = makeFixtureBundle('records-2');
  const digestV2 = createHash('sha256').update(bundleV2).digest('hex');

  let pointerAfter;
  const result = await runExtension({
    activationOnly: true,
    runtimeBundle: bundleV1,
    runtimeSwitchTimings: { pollMs: 25 },
    onAfterActivate: async ({ extensionRoot, homeDir, storage, fireExtensionsChange }) => {
      const pointerFile = path.join(homeDir, '.coagent8', 'runtime', 'current', 'pointer.json');
      // Records that say "running" under a live process: sessions are in the database, so these are not read.
      for (const dataDir of [storage, path.join(homeDir, '.coagent8')]) {
        fs.mkdirSync(path.join(dataDir, 'sessions'), { recursive: true });
        fs.writeFileSync(
          path.join(dataDir, 'sessions', 'syn_sess_records_1.json'),
          JSON.stringify({ activePid: process.pid, activeTurnAt: Date.now() }),
        );
        fs.mkdirSync(path.join(dataDir, 'delegations'), { recursive: true });
        fs.writeFileSync(
          path.join(dataDir, 'delegations', 'task_22222222222222222222222222222222.json'),
          JSON.stringify({ state: 'running', serverPid: process.pid, startedAt: new Date().toISOString() }),
        );
      }
      fs.writeFileSync(path.join(extensionRoot, 'dist', 'index.cjs'), bundleV2);
      await fireExtensionsChange();
      pointerAfter = JSON.parse(fs.readFileSync(pointerFile, 'utf8'));
    },
  });

  assert.equal(pointerAfter.digest, digestV2);
  assert.equal(result.definitionChanges, 1);
});

test('recheck before changed.fire() defers restart if a task starts during runtime verification (#295)', async () => {
  const { createHash } = require('node:crypto');
  const bundleV1 = [
    '// recheck-1',
    "const rl = require('node:readline').createInterface({ input: process.stdin });",
    "rl.on('line', line => {",
    '  if (!line.trim()) return;',
    '  const msg = JSON.parse(line);',
    "  if (msg.method === 'initialize') process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { serverInfo: { name: 'coagent8' } } }) + '\\n');",
    "  else if (msg.method === 'tools/list') process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { tools: [{ name: 'doctor' }] } }) + '\\n');",
    '});',
  ].join('\n');

  let defChangesWhileLateTaskRuns;
  let result;
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent8-recheck-home-'));
  const activityFile = path.join(home, '.coagent8', 'activity', `${process.pid}-late.json`);
  const activityPayload = JSON.stringify(activityRecord());
  // This bundle writes an activity file during the MCP verification probe, simulating a task starting mid-switch.
  const bundleV2 = [
    '// recheck-2',
    "const fs = require('node:fs');",
    "const path = require('node:path');",
    `const activityFile = ${JSON.stringify(activityFile)};`,
    `const activityPayload = ${JSON.stringify(activityPayload)};`,
    "const rl = require('node:readline').createInterface({ input: process.stdin });",
    "rl.on('line', line => {",
    '  if (!line.trim()) return;',
    '  const msg = JSON.parse(line);',
    "  if (msg.method === 'initialize') process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { serverInfo: { name: 'coagent8' } } }) + '\\n');",
    "  else if (msg.method === 'tools/list') {",
    '    if (!fs.existsSync(activityFile)) { fs.mkdirSync(path.dirname(activityFile), { recursive: true }); fs.writeFileSync(activityFile, activityPayload); }',
    "    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { tools: [{ name: 'doctor' }] } }) + '\\n');",
    '  }',
    '});',
  ].join('\n');
  const digestV2 = createHash('sha256').update(bundleV2).digest('hex');

  try {
    result = await runExtension({
      home,
      activationOnly: true,
      runtimeBundle: bundleV1,
      runtimeSwitchTimings: { pollMs: 25 },
      onAfterActivate: async ({ extensionRoot, fireExtensionsChange, getDefinitionChanges }) => {
        fs.writeFileSync(path.join(extensionRoot, 'dist', 'index.cjs'), bundleV2);
        const pending = fireExtensionsChange();
        // Wait until the probe has created the late activity file, then confirm changed.fire() is still held back.
        for (let i = 0; i < 100 && !fs.existsSync(activityFile); i++) {
          await new Promise(resolve => setTimeout(resolve, 20));
        }
        assert.ok(fs.existsSync(activityFile), 'probe created the late activity file');
        await new Promise(resolve => setTimeout(resolve, 90));
        defChangesWhileLateTaskRuns = getDefinitionChanges();
        // Kept with nothing active: a later probe writes the file only where there is none.
        fs.writeFileSync(activityFile, JSON.stringify({ ...activityRecord(), active: 0 }));
        await pending;
      },
    });
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }

  assert.equal(defChangesWhileLateTaskRuns, 0, 'recheck held back changed.fire() while late task ran');
  assert.equal(result.definitionChanges, 1, 'changed.fire() fired after late task finished');
  assert.ok(result.notifications.some(item => item.message.includes(digestV2.slice(0, 8))));
});

test('remote window defers changed.fire() on changed bundle while a CoAgent8 task is running (#295)', async () => {
  const bundleV1 = respondingBundle('remote-build-1');
  const bundleV2 = respondingBundle('remote-build-2');

  let defChangesWhileRunning;
  const result = await runExtension({
    activationOnly: true,
    remoteName: 'ssh-remote',
    runtimeBundle: bundleV1,
    runtimeSwitchTimings: { pollMs: 25 },
    onAfterActivate: async ({ extensionRoot, storage, fireExtensionsChange, getDefinitionChanges }) => {
      const endActivity = writeActivity(storage);
      fs.writeFileSync(path.join(extensionRoot, 'dist', 'index.cjs'), bundleV2);

      const pending = fireExtensionsChange();
      await new Promise(resolve => setTimeout(resolve, 90));
      defChangesWhileRunning = getDefinitionChanges();

      endActivity();
      await pending;
    },
  });

  assert.equal(defChangesWhileRunning, 0, 'remote window deferred changed.fire() while task ran');
  assert.equal(result.definitionChanges, 1, 'remote window fired changed.fire() after task finished');
  assert.ok(
    result.notifications.some(
      item => item.message === 'A new CoAgent8 build is installed; it starts when the running CoAgent8 tasks finish.',
    ),
  );
});

test('activation replaces an unpinned equal-version pointer without waiting for running tasks (#295)', async () => {
  const { createHash } = require('node:crypto');
  const pkgVersion = require('../../package.json').version;
  const { installAndSelectVerifiedRuntime } = require('../../src/integrations/runtime-manager.ts');
  const makeFixtureBundle = marker =>
    [
      `// ${marker}`,
      "const rl = require('node:readline').createInterface({ input: process.stdin });",
      "rl.on('line', line => {",
      '  if (!line.trim()) return;',
      '  const msg = JSON.parse(line);',
      "  if (msg.method === 'initialize') process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { serverInfo: { name: 'coagent8' } } }) + '\\n');",
      "  else if (msg.method === 'tools/list') process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { tools: [{ name: 'doctor' }] } }) + '\\n');",
      '});',
    ].join('\n');
  const bundleV1 = makeFixtureBundle('act-eq-1');
  const bundleV2 = makeFixtureBundle('act-eq-2');
  const digestV1 = createHash('sha256').update(bundleV1).digest('hex');
  const digestV2 = createHash('sha256').update(bundleV2).digest('hex');

  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent8-act-eq-'));
  const seedBundle = path.join(home, 'seed-index.cjs');
  fs.writeFileSync(seedBundle, bundleV1);
  try {
    await installAndSelectVerifiedRuntime({ home, runtimeSource: seedBundle, version: pkgVersion });
    const pointerFile = path.join(home, '.coagent8', 'runtime', 'current', 'pointer.json');
    assert.equal(JSON.parse(fs.readFileSync(pointerFile, 'utf8')).digest, digestV1);

    const endActivity = writeActivity(path.join(home, '.coagent8'));

    let pointerAtActivate;
    const result = await runExtension({
      home,
      activationOnly: true,
      runtimeBundle: bundleV2,
      runtimeSwitchTimings: { pollMs: 25 },
      onAfterActivate: async () => {
        pointerAtActivate = JSON.parse(fs.readFileSync(pointerFile, 'utf8'));
      },
    });

    assert.equal(
      pointerAtActivate.digest,
      digestV2,
      'activation replaced equal-version unpinned pointer without blocking on running tasks',
    );
    assert.equal(
      result.notifications.some(
        item => item.message === 'A new CoAgent8 build is installed; it starts when the running CoAgent8 tasks finish.',
      ),
      false,
      'activation pointer update shows no task-wait notice',
    );
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('stale window config refresh never overwrites mcp.json after another window switched (#295)', async () => {
  const { createHash } = require('node:crypto');
  const pkgVersion = require('../../package.json').version;
  const { installAndSelectVerifiedRuntime } = require('../../src/integrations/runtime-manager.ts');
  const { syncVscodeRegistration } = require('../../src/integrations/vscode-profile.ts');
  const makeFixtureBundle = marker =>
    [
      `// ${marker}`,
      "const rl = require('node:readline').createInterface({ input: process.stdin });",
      "rl.on('line', line => {",
      '  if (!line.trim()) return;',
      '  const msg = JSON.parse(line);',
      "  if (msg.method === 'initialize') process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { serverInfo: { name: 'coagent8' } } }) + '\\n');",
      "  else if (msg.method === 'tools/list') process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { tools: [{ name: 'doctor' }] } }) + '\\n');",
      '});',
    ].join('\n');
  const bundleV1 = makeFixtureBundle('stale-win-1');
  const bundleV2 = makeFixtureBundle('stale-win-2');
  const digestV2 = createHash('sha256').update(bundleV2).digest('hex');

  let mcpAfterStaleSync;
  await runExtension({
    activationOnly: true,
    runtimeBundle: bundleV1,
    onAfterActivate: async ({ extensionRoot, homeDir, storage, fireConfigurationChange }) => {
      const bundleFile = path.join(extensionRoot, 'dist', 'index.cjs');
      fs.writeFileSync(bundleFile, bundleV2);
      await installAndSelectVerifiedRuntime({
        home: homeDir,
        runtimeSource: bundleFile,
        version: pkgVersion,
        replaceEqualVersion: true,
      });
      await syncVscodeRegistration({
        storagePath: storage,
        bundle: bundleFile,
        server: { command: process.execPath, env: {} },
        home: homeDir,
        installation: path.dirname(extensionRoot),
        version: pkgVersion,
        selectedDigest: digestV2,
      });
      // Stale window still serves bundleV1 and reacts to a config change: must not overwrite mcp.json back to V1.
      await fireConfigurationChange('coagent8.configPath');
      mcpAfterStaleSync = JSON.parse(fs.readFileSync(path.join(extensionRoot, 'User', 'mcp.json'), 'utf8'));
    },
  });

  assert.ok(mcpAfterStaleSync.servers.CoAgent8.args[0].includes(digestV2), 'mcp.json remains on switched build V2');
});

test('remote window provider serves cached servingBundle digest while task defers switch (#295)', async () => {
  const { createHash } = require('node:crypto');
  const bundleV1 = respondingBundle('remote-provider-1');
  const bundleV2 = respondingBundle('remote-provider-2');
  const digestV1 = createHash('sha256').update(bundleV1).digest('hex');
  const digestV2 = createHash('sha256').update(bundleV2).digest('hex');

  let defDuringWait;
  let defAfterSwitch;
  await runExtension({
    activationOnly: true,
    remoteName: 'ssh-remote',
    runtimeBundle: bundleV1,
    runtimeSwitchTimings: { pollMs: 25 },
    onAfterActivate: async ({ extensionRoot, storage, fireExtensionsChange, provideMcpServerDefinitions }) => {
      const mcpFile = path.join(extensionRoot, 'User', 'mcp.json');
      const endActivity = writeActivity(storage);
      fs.writeFileSync(path.join(extensionRoot, 'dist', 'index.cjs'), bundleV2);

      const pending = fireExtensionsChange();
      await new Promise(resolve => setTimeout(resolve, 90));

      const savedMcpText = fs.readFileSync(mcpFile, 'utf8');
      fs.rmSync(mcpFile);
      defDuringWait = provideMcpServerDefinitions();
      fs.writeFileSync(mcpFile, savedMcpText);

      endActivity();
      await pending;

      fs.rmSync(mcpFile);
      defAfterSwitch = provideMcpServerDefinitions();
    },
  });

  assert.equal(defDuringWait.length, 1);
  assert.ok(defDuringWait[0].version.endsWith(`#${digestV1}`), 'remote provider keeps cached V1 digest during wait');
  assert.equal(defAfterSwitch.length, 1);
  assert.ok(defAfterSwitch[0].version.endsWith(`#${digestV2}`), 'remote provider switches to V2 digest after task finishes');
});

test('activation installs shared runtime from complete extension dist including skills (#295)', async () => {
  const { createHash } = require('node:crypto');
  const makeFixtureBundle = marker =>
    [
      `// ${marker}`,
      "const rl = require('node:readline').createInterface({ input: process.stdin });",
      "rl.on('line', line => {",
      '  if (!line.trim()) return;',
      '  const msg = JSON.parse(line);',
      "  if (msg.method === 'initialize') process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { serverInfo: { name: 'coagent8' } } }) + '\\n');",
      "  else if (msg.method === 'tools/list') process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { tools: [{ name: 'doctor' }] } }) + '\\n');",
      '});',
    ].join('\n');
  const bundleV1 = makeFixtureBundle('act-skills-1');
  const digestV1 = createHash('sha256').update(bundleV1).digest('hex');

  let sharedSkillsExist = false;
  await runExtension({
    activationOnly: true,
    runtimeBundle: bundleV1,
    onAfterActivate: async ({ homeDir }) => {
      sharedSkillsExist = fs.existsSync(path.join(homeDir, '.coagent8', 'runtime', digestV1, 'skills'));
    },
  });

  assert.equal(sharedSkillsExist, true, 'activation installs skills from extension dist, not partial storage copy');
});

test('activation updates mcp.json after runtimeInstall selects a new equal-version pointer (#295)', async () => {
  const { createHash } = require('node:crypto');
  const pkgVersion = require('../../package.json').version;
  const { installAndSelectVerifiedRuntime } = require('../../src/integrations/runtime-manager.ts');
  const { syncVscodeRegistration } = require('../../src/integrations/vscode-profile.ts');
  const makeFixtureBundle = marker =>
    [
      `// ${marker}`,
      "const rl = require('node:readline').createInterface({ input: process.stdin });",
      "rl.on('line', line => {",
      '  if (!line.trim()) return;',
      '  const msg = JSON.parse(line);',
      "  if (msg.method === 'initialize') process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { serverInfo: { name: 'coagent8' } } }) + '\\n');",
      "  else if (msg.method === 'tools/list') process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { tools: [{ name: 'doctor' }] } }) + '\\n');",
      '});',
    ].join('\n');
  const bundleV1 = makeFixtureBundle('act-sync-1');
  const bundleV2 = makeFixtureBundle('act-sync-2');
  const digestV2 = createHash('sha256').update(bundleV2).digest('hex');

  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent8-act-sync-home-'));
  const seedBundle = path.join(home, 'seed-v1.cjs');
  fs.writeFileSync(seedBundle, bundleV1);
  try {
    await installAndSelectVerifiedRuntime({ home, runtimeSource: seedBundle, version: pkgVersion });
    let mcpAfter;
    await runExtension({
      home,
      activationOnly: true,
      runtimeBundle: bundleV2,
      onAfterActivate: async ({ extensionRoot, storage }) => {
        // Seed mcp.json with V1 before activation's runtimeInstall finishes? Wait: onAfterActivate runs after activate().
        // Here mcp.json was written by activated() or updated after runtimeInstall selected V2.
        mcpAfter = JSON.parse(fs.readFileSync(path.join(extensionRoot, 'User', 'mcp.json'), 'utf8'));
        assert.ok(fs.existsSync(path.join(storage, 'runtime', digestV2, 'index.cjs')));
      },
    });
    assert.ok(mcpAfter.servers.CoAgent8.args[0].includes(digestV2), 'mcp.json reflects V2 after activation runtimeInstall');

    // Also verify when mcp.json already existed with V1 before activation:
    const storagePre = path.join(home, 'pre-storage');
    fs.mkdirSync(storagePre, { recursive: true });
    await syncVscodeRegistration({
      storagePath: storagePre,
      bundle: seedBundle,
      server: { command: process.execPath, env: {} },
      home,
      installation: home,
      version: pkgVersion,
    });
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('remote window provider starts from immutable storage copy, not mutable dist/index.cjs (#295)', async () => {
  const { createHash } = require('node:crypto');
  const bundleV1 = respondingBundle('remote-immutable-1');
  const bundleV2 = respondingBundle('remote-immutable-2');
  const digestV1 = createHash('sha256').update(bundleV1).digest('hex');

  let defWhileV1;
  await runExtension({
    activationOnly: true,
    remoteName: 'ssh-remote',
    runtimeBundle: bundleV1,
    onAfterActivate: async ({ extensionRoot, storage, provideMcpServerDefinitions }) => {
      const mcpFile = path.join(extensionRoot, 'User', 'mcp.json');
      fs.rmSync(mcpFile, { force: true });
      // Overwrite dist/index.cjs without firing onDidChange; remote provider must serve immutable V1 copy.
      fs.writeFileSync(path.join(extensionRoot, 'dist', 'index.cjs'), bundleV2);
      defWhileV1 = provideMcpServerDefinitions();
      assert.equal(defWhileV1.length, 1);
      assert.ok(
        defWhileV1[0].args[0].startsWith(path.join(storage, 'runtime', digestV1)),
        'remote provider args[0] points to immutable storage copy',
      );
      assert.equal(fs.readFileSync(defWhileV1[0].args[0], 'utf8'), bundleV1);
    },
  });
});

test('remote window copies and verifies job helper beside immutable storage runtime copy (#295)', async () => {
  const { createHash } = require('node:crypto');
  const bundleV1 = respondingBundle('remote-helper-1');
  const bundleV2 = respondingBundle('remote-helper-2');
  const digestV2 = createHash('sha256').update(bundleV2).digest('hex');
  const helperBytes = Buffer.from('fixture-job-helper-binary');

  let copiedHelperBytes;
  await runExtension({
    activationOnly: true,
    remoteName: 'ssh-remote',
    runtimeBundle: bundleV1,
    onAfterActivate: async ({ extensionRoot, storage, fireExtensionsChange, provideMcpServerDefinitions }) => {
      const mcpFile = path.join(extensionRoot, 'User', 'mcp.json');
      const helperDir = path.join(extensionRoot, 'dist', `win32-${process.arch}`);
      fs.mkdirSync(helperDir, { recursive: true });
      fs.writeFileSync(path.join(helperDir, 'coagent8-job.exe'), helperBytes);
      fs.writeFileSync(path.join(extensionRoot, 'dist', 'index.cjs'), bundleV2);
      await fireExtensionsChange();
      fs.rmSync(mcpFile, { force: true });
      const [def] = provideMcpServerDefinitions();
      assert.ok(def.args[0].startsWith(path.join(storage, 'runtime', digestV2)));
      const copiedHelper = path.join(path.dirname(def.args[0]), `win32-${process.arch}`, 'coagent8-job.exe');
      copiedHelperBytes = fs.readFileSync(copiedHelper);
    },
  });

  assert.deepEqual(copiedHelperBytes, helperBytes);
});

test('activation initial syncProfile defers writing mcp.json while a task runs and retries after it finishes (#295)', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent8-act-defer-'));
  const endActivity = writeActivity(path.join(home, '.coagent8'));

  let mcpExistedWhileRunning;
  let mcpExistsAfterFinish = false;
  try {
    await runExtension({
      home,
      activationOnly: true,
      runtimeSwitchTimings: { pollMs: 25 },
      onAfterActivate: async ({ extensionRoot }) => {
        const mcpFile = path.join(extensionRoot, 'User', 'mcp.json');
        mcpExistedWhileRunning = fs.existsSync(mcpFile);
        endActivity();
        for (let i = 0; i < 40 && !fs.existsSync(mcpFile); i++) {
          await new Promise(resolve => setTimeout(resolve, 25));
        }
        mcpExistsAfterFinish = fs.existsSync(mcpFile);
      },
    });
    assert.equal(mcpExistedWhileRunning, false, 'mcp.json was not written while task ran at activation');
    assert.equal(mcpExistsAfterFinish, true, 'mcp.json was written once running task finished');
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('an activity folder that cannot be read defers the runtime switch with one warning, and the switch goes on by itself (#464)', async t => {
  const bundleV2 = respondingBundle('unreadable-build-2');
  const seen = {};
  const result = await runExtension({
    activationOnly: true,
    runtimeBundle: respondingBundle('unreadable-build-1'),
    runtimeSwitchTimings: { pollMs: 25 },
    onAfterActivate: async ({ extensionRoot, homeDir, fireExtensionsChange, getDefinitionChanges, notifications, warnings }) => {
      const pointerFile = path.join(homeDir, '.coagent8', 'runtime', 'current', 'pointer.json');
      const pointerBefore = fs.readFileSync(pointerFile, 'utf8');
      const blocked = blockActivity(t, path.join(homeDir, '.coagent8'));
      fs.writeFileSync(path.join(extensionRoot, 'dist', 'index.cjs'), bundleV2);

      const pending = fireExtensionsChange();
      await waitUntil(() => blocked.looks() >= SEVERAL_LOOKS || getDefinitionChanges() > 0, 'several polls');
      Object.assign(seen, {
        isPointerKept: fs.readFileSync(pointerFile, 'utf8') === pointerBefore,
        definitionChanges: getDefinitionChanges(),
        warnings: aboutActivity(warnings),
        notices: [...notifications],
      });

      blocked.end();
      await pending;
      seen.isPointerSwitched = fs.readFileSync(pointerFile, 'utf8') !== pointerBefore;
    },
  });

  assert.equal(seen.definitionChanges, 0, 'no restart while the folder cannot be read');
  assert.equal(seen.isPointerKept, true, 'the new build is not selected');
  assert.equal(seen.warnings.length, 1, 'one warning in several polls');
  assert.match(seen.warnings[0], /\.coagent8[\\/]activity/, 'it names the folder');
  assert.match(seen.warnings[0], /ENOTDIR/, 'it names the reason');
  assert.match(seen.warnings[0], /goes on by itself/);
  assert.deepEqual(seen.notices, [], 'nothing speaks of running tasks');
  assert.equal(seen.isPointerSwitched, true);
  assert.equal(result.definitionChanges, 1, 'it went on by itself');
  assert.equal(aboutActivity(result.warnings).length, 1);
  assert.deepEqual(aboutRunningTasks(result.notifications), []);
  assert.deepEqual(result.errors, []);
});

test('real work is told as such beside an activity folder that cannot be read, and each time it becomes unreadable is told once (#464)', async t => {
  const result = await runExtension({
    activationOnly: true,
    remoteName: 'ssh-remote',
    runtimeBundle: respondingBundle('mixed-build-1'),
    runtimeSwitchTimings: { pollMs: 25 },
    onAfterActivate: async ({ extensionRoot, homeDir, storage, fireExtensionsChange, getDefinitionChanges, notifications, warnings }) => {
      const other = path.join(homeDir, '.coagent8');
      let blocked = blockActivity(t, storage);
      const endActivity = writeActivity(other);
      fs.writeFileSync(path.join(extensionRoot, 'dist', 'index.cjs'), respondingBundle('mixed-build-2'));

      const pending = fireExtensionsChange();
      await waitUntil(() => blocked.looks() >= SEVERAL_LOOKS, 'several polls beside real work');
      assert.equal(aboutRunningTasks(notifications).length, 1, 'the ordinary notice');
      assert.deepEqual(aboutActivity(warnings), [], 'real work is the reason of the wait');

      endActivity();
      await waitUntil(() => aboutActivity(warnings).length === 1, 'the warning once only the folder is left');

      const endAgain = writeActivity(other);
      blocked.end();
      // One whole poll sees the folder readable: a second listing of the other one begins after it.
      const list = fs.readdirSync;
      let looks = 0;
      const { mock } = t.mock.method(fs, 'readdirSync', (target, ...rest) => {
        if (path.resolve(String(target)) === path.join(path.resolve(other), 'activity')) looks++;
        return list(target, ...rest);
      });
      await waitUntil(() => looks >= 2, 'a poll that reads both folders');
      mock.restore();
      blocked = blockActivity(t, storage);
      endAgain();
      await waitUntil(() => aboutActivity(warnings).length === 2, 'a new warning after the folder could be read');
      assert.equal(getDefinitionChanges(), 0);

      blocked.end();
      await pending;
    },
  });
  assert.equal(result.definitionChanges, 1);
  assert.equal(aboutRunningTasks(result.notifications).length, 1);
  assert.equal(aboutActivity(result.warnings).length, 2);
});

test('work that is seen once the activity folder can be read gets the ordinary notice (#464)', async t => {
  const result = await runExtension({
    activationOnly: true,
    remoteName: 'ssh-remote',
    runtimeBundle: respondingBundle('then-work-1'),
    runtimeSwitchTimings: { pollMs: 25 },
    onAfterActivate: async ({ extensionRoot, storage, fireExtensionsChange, getDefinitionChanges, notifications, warnings }) => {
      const blocked = blockActivity(t, storage);
      fs.writeFileSync(path.join(extensionRoot, 'dist', 'index.cjs'), respondingBundle('then-work-2'));
      const pending = fireExtensionsChange();
      await waitUntil(() => aboutActivity(warnings).length === 1, 'the warning');
      assert.deepEqual(aboutRunningTasks(notifications), []);

      // Without a pause in between, so that no poll finds an empty folder.
      blocked.end();
      const endActivity = writeActivity(storage);
      await waitUntil(() => aboutRunningTasks(notifications).length === 1, 'the ordinary notice');
      assert.equal(getDefinitionChanges(), 0);
      endActivity();
      await pending;
    },
  });
  assert.equal(result.definitionChanges, 1);
  assert.equal(aboutActivity(result.warnings).length, 1);
});

test('activation with an activity folder that cannot be read warns once, writes no entry, and writes it once it can be read (#464)', async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent8-act-unreadable-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const blocked = blockActivity(t, path.join(home, '.coagent8'));
  const result = await runExtension({
    home,
    activationOnly: true,
    runtimeSwitchTimings: { pollMs: 25 },
    onAfterActivate: async ({ extensionRoot, fireConfigurationChange, getDefinitionChanges, warnings }) => {
      const mcpFile = path.join(extensionRoot, 'User', 'mcp.json');
      const configured = fireConfigurationChange();
      await waitUntil(() => blocked.looks() >= SEVERAL_LOOKS || fs.existsSync(mcpFile), 'several polls');
      assert.equal(fs.existsSync(mcpFile), false, 'no entry while the folder cannot be read');
      assert.equal(getDefinitionChanges(), 0);
      assert.equal(aboutActivity(warnings).length, 1, 'one warning for all that wait');

      blocked.end();
      await configured;
      await waitUntil(() => fs.existsSync(mcpFile), 'the entry');
    },
  });
  assert.equal(aboutActivity(result.warnings).length, 1);
  assert.deepEqual(aboutRunningTasks(result.notifications), []);
  assert.deepEqual(result.errors, []);
});

test('failed syncProfile during runtime switch keeps previous bundle, fires no change, and retries (#295)', async () => {
  const { createHash } = require('node:crypto');
  const pkgVersion = require('../../package.json').version;
  const makeFixtureBundle = marker =>
    [
      `// ${marker}`,
      "const rl = require('node:readline').createInterface({ input: process.stdin });",
      "rl.on('line', line => {",
      '  if (!line.trim()) return;',
      '  const msg = JSON.parse(line);',
      "  if (msg.method === 'initialize') process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { serverInfo: { name: 'coagent8' } } }) + '\\n');",
      "  else if (msg.method === 'tools/list') process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { tools: [{ name: 'doctor' }] } }) + '\\n');",
      '});',
    ].join('\n');
  const bundleV1 = makeFixtureBundle('sync-err-1');
  const bundleV2 = makeFixtureBundle('sync-err-2');
  const digestV2 = createHash('sha256').update(bundleV2).digest('hex');

  let defsAfterFail = 0;
  let switchedNoticesAfterFail = 0;
  let mcpAfterRetry;
  const result = await runExtension({
    activationOnly: true,
    runtimeBundle: bundleV1,
    onAfterActivate: async ({ extensionRoot, fireExtensionsChange, getDefinitionChanges, notifications }) => {
      const mcpFile = path.join(extensionRoot, 'User', 'mcp.json');
      const savedMcp = fs.readFileSync(mcpFile, 'utf8');
      // Corrupt mcp.json so syncProfile fails during switch.
      fs.writeFileSync(mcpFile, '{');
      fs.writeFileSync(path.join(extensionRoot, 'dist', 'index.cjs'), bundleV2);
      await fireExtensionsChange();
      defsAfterFail = getDefinitionChanges();
      switchedNoticesAfterFail = notifications.filter(item => item.message.includes('switched to the newly installed build')).length;

      // Repair mcp.json and fire onDidChange again: must retry and succeed.
      fs.writeFileSync(mcpFile, savedMcp);
      await fireExtensionsChange();
      mcpAfterRetry = JSON.parse(fs.readFileSync(mcpFile, 'utf8'));
    },
  });

  assert.equal(defsAfterFail, 0, 'failed syncProfile must not fire definition change');
  assert.equal(switchedNoticesAfterFail, 0, 'failed syncProfile must not announce switch');
  assert.ok(result.errors.length >= 1, 'syncProfile failure reported once');
  assert.equal(result.definitionChanges, 1, 'retry after fixing mcp.json fires definition change');
  assert.ok(mcpAfterRetry.servers.CoAgent8.args[0].includes(digestV2), 'retry updates mcp.json to V2');
  assert.ok(
    result.notifications.some(
      item => item.message === `CoAgent8 switched to the newly installed build ${pkgVersion} (${digestV2.slice(0, 8)}).`,
    ),
  );
});

test('client extension path change during a running task defers syncProfile and definition fire until task ends (#295)', async () => {
  let defChangesWhileRunning;
  let mcpPathsWhileRunning;
  let mcpPathsAfterFinish;
  const result = await runExtension({
    activationOnly: true,
    runtimeSwitchTimings: { pollMs: 25 },
    onAfterActivate: async ({ extensionRoot, homeDir, fireExtensionsChange, getDefinitionChanges, setVendorExtensions }) => {
      const mcpFile = path.join(extensionRoot, 'User', 'mcp.json');
      const endActivity = writeActivity(path.join(homeDir, '.coagent8'));

      setVendorExtensions(['openai.chatgpt']);
      const pending = fireExtensionsChange();
      await new Promise(resolve => setTimeout(resolve, 90));

      defChangesWhileRunning = getDefinitionChanges();
      mcpPathsWhileRunning = JSON.parse(JSON.parse(fs.readFileSync(mcpFile, 'utf8')).servers.CoAgent8.env.coagent8_EXTENSION_PATHS);

      endActivity();
      await pending;
      mcpPathsAfterFinish = JSON.parse(JSON.parse(fs.readFileSync(mcpFile, 'utf8')).servers.CoAgent8.env.coagent8_EXTENSION_PATHS);
    },
  });

  assert.equal(defChangesWhileRunning, 0, 'definition change deferred while task ran');
  assert.equal(mcpPathsWhileRunning.codex, undefined, 'mcp.json not updated with new client path while task ran');
  assert.equal(result.definitionChanges, 1, 'definition change fired once task finished');
  assert.ok(mcpPathsAfterFinish.codex, 'mcp.json updated with new client path after task finished');
  assert.ok(
    result.notifications.some(
      item => item.message === 'A supported client extension changed; CoAgent8 restarts when the running CoAgent8 tasks finish.',
    ),
  );
});

test('two extensions-change events in a row during a running task write nothing until the task ends (#295)', async () => {
  let defChangesWhileRunning;
  let mcpPathsWhileRunning;
  let mcpPathsAfterFinish;
  const result = await runExtension({
    activationOnly: true,
    runtimeSwitchTimings: { pollMs: 25 },
    onAfterActivate: async ({ extensionRoot, homeDir, fireExtensionsChange, getDefinitionChanges, setVendorExtensions }) => {
      const mcpFile = path.join(extensionRoot, 'User', 'mcp.json');
      const endActivity = writeActivity(path.join(homeDir, '.coagent8'));

      setVendorExtensions(['openai.chatgpt']);
      const pending1 = fireExtensionsChange();
      // Second event with unchanged paths must still be gated and write nothing while task runs.
      const pending2 = fireExtensionsChange();
      await new Promise(resolve => setTimeout(resolve, 90));

      defChangesWhileRunning = getDefinitionChanges();
      mcpPathsWhileRunning = JSON.parse(JSON.parse(fs.readFileSync(mcpFile, 'utf8')).servers.CoAgent8.env.coagent8_EXTENSION_PATHS);

      endActivity();
      await Promise.all([pending1, pending2]);
      mcpPathsAfterFinish = JSON.parse(JSON.parse(fs.readFileSync(mcpFile, 'utf8')).servers.CoAgent8.env.coagent8_EXTENSION_PATHS);
    },
  });

  assert.equal(defChangesWhileRunning, 0, 'no definition change while task runs');
  assert.equal(mcpPathsWhileRunning.codex, undefined, 'second event did not write new client path to mcp.json while task ran');
  assert.ok(result.definitionChanges >= 1, 'definition change fired after task finished');
  assert.ok(mcpPathsAfterFinish.codex, 'mcp.json updated with new client path after task finished');
});

for (const remoteName of [undefined, 'ssh-remote']) {
  test(`an installed VSIX that the Node.js refuses leaves the ${remoteName ? 'remote' : 'local'} entry and says why once`, async t => {
    const bundle = fs.readFileSync(path.resolve(__dirname, '../../dist/index.cjs'), 'utf8');
    const saved = process.env.NODE_OPTIONS;
    const restore = () => {
      if (saved === undefined) delete process.env.NODE_OPTIONS;
      else process.env.NODE_OPTIONS = saved;
    };
    t.after(restore);
    let before;
    let after;
    let changes;
    const result = await runExtension({
      activationOnly: true,
      remoteName,
      runtimeBundle: bundle,
      onAfterActivate: async ({ extensionRoot, fireExtensionsChange, getDefinitionChanges }) => {
        const mcpFile = path.join(extensionRoot, 'User', 'mcp.json');
        before = fs.readFileSync(mcpFile, 'utf8');
        const changed = getDefinitionChanges();
        fs.writeFileSync(path.join(extensionRoot, 'dist', 'index.cjs'), bundle + '\n// update\n');
        process.env.NODE_OPTIONS = oldNodeOptions(saved);
        try {
          await fireExtensionsChange();
        } finally {
          restore();
        }
        after = fs.readFileSync(mcpFile, 'utf8');
        changes = getDefinitionChanges() - changed;
      },
    });
    assert.equal(after, before);
    assert.equal(changes, 0, 'VS Code is not told to restart the server');
    assert.equal(result.errors.length, 1, JSON.stringify(result.errors));
    assert.match(result.errors[0], REFUSAL);
  });
}

test('activation reports an unsupported Node.js once, and a later change of the setting reports it again', async t => {
  const saved = process.env.NODE_OPTIONS;
  t.after(() => {
    if (saved === undefined) delete process.env.NODE_OPTIONS;
    else process.env.NODE_OPTIONS = saved;
  });
  process.env.NODE_OPTIONS = oldNodeOptions(saved);
  const result = await runExtension({
    activationOnly: true,
    nodePath: process.execPath,
    runtimeBundle: fs.readFileSync(path.resolve(__dirname, '../../dist/index.cjs'), 'utf8'),
    onAfterActivate: async ({ fireConfigurationChange, whenIdle }) => {
      await whenIdle();
      await fireConfigurationChange('coagent8.nodePath');
    },
  });
  assert.equal(result.errors.length, 2, JSON.stringify(result.errors));
  for (const error of result.errors) assert.match(error, REFUSAL);
});

test('activation keeps the runtime while a CLI chat registration names a Node.js the update refuses', async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent8-stranded-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const { installAndSelectVerifiedRuntime, readRuntimePointer, coagentRootForHome } = require('../../src/integrations/runtime-manager.ts');
  const root = coagentRootForHome(home);
  const older = path.join(home, 'older.cjs');
  fs.writeFileSync(older, respondingBundle('older'));
  const incumbent = await installAndSelectVerifiedRuntime({ home, runtimeSource: older, version: '0.7.0' });
  registerOnOldNode(home, 'claude', path.join(root, 'runtime', 'current', 'index.cjs'));

  const result = await runExtension({
    home,
    activationOnly: true,
    nodePath: process.execPath,
    extensionVersion: '0.9.0',
    runtimeBundle: fs.readFileSync(path.resolve(__dirname, '../../dist/index.cjs'), 'utf8'),
    onAfterActivate: ({ whenIdle }) => whenIdle(),
  });

  assert.equal(readRuntimePointer(root, 'current').digest, incumbent.digest);
  assert.equal(result.errors.length, 1, JSON.stringify(result.errors));
  assert.match(result.errors[0], /registration of claude would stop starting/);
  assert.match(result.errors[0], REFUSAL);
  assert.match(result.errors[0], /coagent8 setup/);
});

test('the VS Code bundles do not load node:sqlite (#379)', async () => {
  for (const options of bundleOptions(path.resolve(__dirname, '../..'), os.tmpdir())) {
    const built = await buildRetryingLock({ ...options, write: false, metafile: true });
    const loaded = Object.values(built.metafile.outputs).flatMap(output => output.imports.map(entry => entry.path));
    assert.ok(loaded.includes('node:fs'), 'the list holds the built-ins the bundle loads');
    assert.deepEqual(
      loaded.filter(name => /^(node:)?sqlite$/.test(name)),
      [],
    );
    // A load esbuild does not resolve, such as process.getBuiltinModule, still names the module.
    assert.doesNotMatch(built.outputFiles[0].text, /["'`](node:)?sqlite["'`]/);
  }
});
