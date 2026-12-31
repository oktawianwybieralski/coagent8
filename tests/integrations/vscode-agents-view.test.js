'use strict';

/** The CoAgent8 view of running agents in VS Code (#243), against a scripted VS Code API and runtime. */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const esbuild = require('esbuild');
const { entry, snapshot } = require('../helpers/panel-snapshot.cjs');

const root = path.resolve(__dirname, '../..');
const DIRS = ['/storage/okidev.coagent8-mcp', '/home/user/.coagent8'];
const ROOT = `root_${'a'.repeat(24)}`;
const TASK = `task_${'b'.repeat(24)}`;
const CHILD = `task_${'c'.repeat(24)}`;

let bundled;
async function bundle() {
  bundled ??= (
    await esbuild.build({
      entryPoints: [path.join(root, 'extensions/vscode/src/agents-view.ts')],
      bundle: true,
      write: false,
      platform: 'node',
      format: 'cjs',
      target: 'node24',
      external: ['vscode'],
      plugins: [
        {
          name: 'runtime',
          setup(build) {
            build.onResolve({ filter: /execution[\\/]process\.js$/ }, args =>
              args.importer.endsWith('agents-view.ts') ? { path: 'runtime', namespace: 'fixture' } : undefined,
            );
            build.onLoad({ filter: /^runtime$/, namespace: 'fixture' }, () => ({
              contents: 'export function runCommand(command, args, options) { return globalThis.agentsRuntime(command, args, options); }',
              loader: 'js',
            }));
          },
        },
      ],
    })
  ).outputFiles[0].text;
  return bundled;
}

const settled = () => new Promise(resolve => setImmediate(resolve));

function memento(values = {}) {
  return {
    values,
    get: key => values[key],
    async update(key, value) {
      values[key] = JSON.parse(JSON.stringify(value));
    },
  };
}

/** Activates the view; the returned object drives it and records what it did. */
async function open({ state = memento(), visible = true, folders = ['/work/project'], answers = {}, cancelResult, lingers = false } = {}) {
  const runs = [];
  const commands = {};
  const listeners = {};
  const context = {};
  const messages = [];
  const clipboard = [];
  const event = name => listener => {
    listeners[name] = listener;
    return { dispose() {} };
  };
  const view = {
    visible,
    message: undefined,
    description: undefined,
    onDidChangeVisibility: event('visibility'),
    onDidCollapseElement: event('collapse'),
    onDidExpandElement: event('expand'),
    dispose() {},
  };
  let provider;
  const vscode = {
    TreeItem: class {
      constructor(label, collapsibleState) {
        Object.assign(this, { label, collapsibleState });
      }
    },
    TreeItemCollapsibleState: { None: 0, Collapsed: 1, Expanded: 2 },
    ThemeIcon: class {
      constructor(id) {
        this.id = id;
      }
    },
    EventEmitter: class {
      listeners = [];
      event = listener => this.listeners.push(listener);
      fire(value) {
        for (const listener of this.listeners) listener(value);
      }
      dispose() {}
    },
    ProgressLocation: { Notification: 15 },
    commands: {
      registerCommand(name, handler) {
        commands[name] = handler;
        return { dispose() {} };
      },
      async executeCommand(name, key, value) {
        if (name === 'setContext') context[key] = value;
      },
    },
    env: { clipboard: { writeText: async text => clipboard.push(text) } },
    workspace: {
      workspaceFolders: folders.map(folder => ({ uri: { scheme: 'file', fsPath: folder } })),
      onDidChangeWorkspaceFolders: event('folders'),
    },
    window: {
      createTreeView(id, options) {
        assert.equal(id, 'coagent8.agents');
        provider = options.treeDataProvider;
        return view;
      },
      showInputBox: async () => answers.input,
      async showWarningMessage(message, options, ...choices) {
        messages.push({ kind: 'warning', message, options });
        return options?.modal && answers.confirm ? choices[0] : undefined;
      },
      async showInformationMessage(message) {
        messages.push({ kind: 'information', message });
      },
      async showErrorMessage(message) {
        messages.push({ kind: 'error', message });
      },
      withProgress: (_options, task) => task(),
    },
  };
  globalThis.agentsRuntime = (command, args, options) => {
    const run = { command, args, options, ended: false, inputClosed: false };
    runs.push(run);
    if (args.includes('cancel')) {
      return Promise.resolve(
        cancelResult ?? {
          status: 'completed',
          exitCode: 0,
          stdout: JSON.stringify({ schemaVersion: 1, cancelled: true, message: 'Cancelled and stored.', state: 'cancelled' }),
          stderr: '',
        },
      );
    }
    return new Promise(resolve => {
      run.end = (result = {}) => {
        run.ended = true;
        resolve({ status: 'completed', exitCode: 0, stdout: '', stderr: '', ...result });
      };
      const channel = {
        send: () => true,
        close() {
          run.inputClosed = true;
          // One that lingers ends when the test says so.
          if (!lingers) run.end();
        },
      };
      options.session.start(channel, '');
      options.abortSignal.addEventListener('abort', () => options.session.interrupt(channel), { once: true });
    });
  };
  const module = { exports: {} };
  new Function('module', 'exports', 'require', '__dirname', await bundle())(
    module,
    module.exports,
    name => (name === 'vscode' ? vscode : require(name)),
    __dirname,
  );
  const subscriptions = [];
  const agents = module.exports.createAgentsView({
    subscriptions,
    workspaceState: state,
    runtime: () => ({ nodePath: 'node', runtimeSource: '/extension/dist/index.cjs', env: {}, cwd: '/home/user' }),
    dataDirs: () => DIRS,
    track: work => work(),
  });
  const children = element => provider.getChildren(element) ?? [];
  const item = element => provider.getTreeItem(element);
  /** The tree as lines: two spaces for each level. */
  const lines = (elements = children(), depth = 0) =>
    elements.flatMap(element => [
      `${'  '.repeat(depth)}${item(element).label} | ${item(element).description ?? ''}`,
      ...lines(children(element), depth + 1),
    ]);
  const find = (label, elements = children()) => {
    for (const element of elements) {
      if (item(element).label.includes(label)) return element;
      const below = find(label, children(element));
      if (below) return below;
    }
  };
  const streams = () => runs.filter(run => run.args.includes('top'));
  return {
    agents,
    runs,
    streams,
    view,
    state,
    context,
    messages,
    clipboard,
    lines,
    find,
    item,
    children,
    listeners,
    command: async (name, ...args) => {
      await commands[`coagent8.agents.${name}`](...args);
      await settled();
    },
    async setVisible(value) {
      view.visible = value;
      listeners.visibility({ visible: value });
      await settled();
    },
    async send(value, run = streams().at(-1)) {
      run.options.onStdoutLine(typeof value === 'string' ? value : JSON.stringify(value));
      await settled();
    },
  };
}

const sources = (warnings = []) => [
  { dataDir: '~/storage', warnings },
  { dataDir: '~/.coagent8', warnings: [] },
];
const rootOf = (tasks, overrides = {}) => ({
  rootHandle: ROOT,
  dataDir: '~/.coagent8',
  state: 'open',
  runningMs: 5000,
  limitMs: 60_000,
  graceMs: 0,
  calls: 2,
  maxCalls: 9,
  running: true,
  runningTasks: 2,
  tasks,
  ...overrides,
});
const full = () =>
  snapshot({
    sources: sources([{ kind: 'older', message: 'An older database.' }]),
    roots: [rootOf([entry(TASK, { children: [entry(CHILD, { role: 'review', state: 'completed', progress: null })] })])],
    tasks: [entry(`task_${'d'.repeat(24)}`, { role: 'consult', model: null, effort: null })],
    turns: [entry('syn_sess_0123456789abcdef', { kind: 'turn', role: null })],
  });

test('nothing runs until the view is visible; hiding closes the input and showing starts again', async () => {
  const view = await open({ visible: false });
  assert.equal(view.runs.length, 0);
  assert.deepEqual(view.context, {});
  await view.setVisible(true);
  assert.equal(view.streams().length, 1);
  const [first] = view.streams();
  assert.equal(first.command, 'node');
  assert.deepEqual(first.args, [
    '/extension/dist/index.cjs',
    'top',
    '--json',
    '--data-dir',
    DIRS[0],
    '--data-dir',
    DIRS[1],
    '--workspace',
    '/work/project',
  ]);
  assert.ok(first.options.maxLineBytes > 0 && first.options.maxBufferBytes > 0);
  await view.setVisible(true);
  assert.equal(view.streams().length, 1);
  await view.setVisible(false);
  assert.equal(first.inputClosed, true);
  await view.setVisible(true);
  assert.equal(view.streams().length, 2);
  await view.agents.dispose();
  assert.equal(view.streams()[1].inputClosed, true);
  assert.equal(view.streams()[1].ended, true);
  await view.setVisible(true);
  assert.equal(view.streams().length, 2);
});

test('the tree shows warnings, roots with their task trees, tasks without a root and synchronous turns', async () => {
  const view = await open();
  await view.send(full());
  const lines = view.lines();
  assert.match(lines[0], /^Warning \(older\) \| An older database\./);
  assert.match(lines[1], /^Root aaaaaaaa \| open: ran 5s of 1m 0s, calls 2\/9$/);
  assert.match(lines[2], /^ {2}delegate codex \| running 1m 5s \| gpt-6\.1-sol high \| tool started: shell$/);
  assert.match(lines[3], /^ {4}review codex \| completed 1m 5s/);
  assert.match(lines[4], /^Tasks without a root/);
  assert.match(lines[5], /^ {2}consult codex \| running/);
  assert.match(lines[6], /^Synchronous turns/);
  assert.match(lines[7], /^ {2}turn codex/);
  const task = view.item(view.find('delegate'));
  assert.equal(task.iconPath.id, 'sync~spin');
  assert.match(task.tooltip, /model gpt-6\.1-sol/);
  assert.match(task.tooltip, /cost unavailable/);
  assert.match(task.tooltip, /workspace \/work\/project/);
  assert.match(task.contextValue, /cancellable/);
  assert.doesNotMatch(view.item(view.find('turn codex')).contextValue, /cancellable/);
  assert.doesNotMatch(view.item(view.find('review')).contextValue, /cancellable/);
  const ids = [view.find('Root'), view.find('delegate'), view.find('review')].map(element => view.item(element).id);
  await view.send(full());
  assert.deepEqual(
    [view.find('Root'), view.find('delegate'), view.find('review')].map(element => view.item(element).id),
    ids,
  );
  assert.equal(view.view.message, undefined);
  await view.agents.dispose();
});

test('an empty snapshot says so', async () => {
  const view = await open();
  await view.send(snapshot({ sources: sources() }));
  assert.deepEqual(view.lines(), []);
  assert.match(view.view.message, /No agents to show/);
  await view.agents.dispose();
});

const MISSING = { kind: 'missing', message: 'This data directory has no database yet.' };

test('a data directory without a database gives no warning; another warning of the same source stays, with its id', async () => {
  const view = await open();
  await view.send(snapshot({ sources: sources([MISSING, { kind: 'older', message: 'An older database.' }]) }));
  assert.deepEqual(view.lines(), ['Warning (older) | An older database.']);
  assert.equal(view.item(view.find('older')).id, 'warning:~/storage 1 older');
  await view.agents.dispose();
});

test('data directories that both have no database yet look like an empty list', async () => {
  const view = await open({ answers: { input: 'review' } });
  const none = snapshot({
    sources: [
      { dataDir: '~/storage', warnings: [MISSING] },
      { dataDir: '~/.coagent8', warnings: [MISSING] },
    ],
  });
  await view.send(none);
  assert.deepEqual(view.lines(), []);
  assert.equal(view.view.message, 'No agents to show.');
  await view.command('filter');
  assert.deepEqual(view.lines(), []);
  assert.equal(view.view.message, 'No entry matches the filter.');
  await view.agents.dispose();
});

test('a broken line keeps the last state and says so; an unknown version shows nothing of it', async () => {
  const view = await open();
  await view.send(full());
  const before = view.lines();
  for (const line of ['{', '"text"', JSON.stringify({ ...full(), roots: [{ rootHandle: 1 }] })]) {
    await view.send(line);
    assert.deepEqual(view.lines(), before);
    assert.match(view.view.message, /could not be read/);
  }
  await view.send(full());
  assert.equal(view.view.message, undefined);
  await view.send({ ...full(), version: 2 });
  assert.deepEqual(view.lines(), []);
  assert.match(view.view.message, /version 2/);
  assert.equal(view.streams()[0].inputClosed, true);
  assert.equal(view.streams().length, 1);
  await view.agents.dispose();
});

test('a process that ends unexpectedly is started again after a growing pause, and the view says so', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const view = await open();
  view.streams()[0].end({ status: 'failed', exitCode: 1, stderr: 'coagent8 top: it broke\n' });
  await settled();
  assert.match(view.view.message, /it broke.*again in 1 s/s);
  t.mock.timers.tick(999);
  assert.equal(view.streams().length, 1);
  t.mock.timers.tick(1);
  assert.equal(view.streams().length, 2);
  view.streams()[1].end();
  await settled();
  assert.match(view.view.message, /again in 2 s/);
  t.mock.timers.tick(2000);
  assert.equal(view.streams().length, 3);
  // One that ran for a while starts the pauses over.
  t.mock.timers.tick(60_000);
  view.streams()[2].end();
  await settled();
  assert.match(view.view.message, /again in 1 s/);
  // Hidden, nothing is started.
  await view.setVisible(false);
  t.mock.timers.tick(600_000);
  assert.equal(view.streams().length, 3);
  await view.agents.dispose();
});

test('scope, filter, finished tasks and collapsed nodes are kept across a new view', async () => {
  const state = memento();
  const view = await open({ state, answers: { input: 'review' } });
  await view.send(full());
  await view.command('filter');
  assert.deepEqual(
    view.lines().map(line => line.trim().split(' ')[0]),
    ['Warning', 'Root', 'delegate', 'review'],
  );
  assert.equal(view.context['coagent8.agents.filtered'], true);
  view.listeners.collapse({ element: view.find('Root') });
  await view.command('showAllWorkspaces');
  await view.command('showAllFinished');
  const args = view.streams().at(-1).args;
  assert.ok(args.includes('--all-workspaces') && args.includes('--all') && !args.includes('--workspace'));
  await view.agents.dispose();

  const again = await open({ state });
  assert.deepEqual(again.streams()[0].args.slice(-2), ['--all-workspaces', '--all']);
  await again.send(full());
  assert.equal(again.lines().length, 4);
  assert.equal(again.item(again.find('Root')).collapsibleState, 1);
  assert.equal(again.item(again.find('delegate')).collapsibleState, 2);
  assert.match(again.view.description, /all workspaces.*filter: review/);
  assert.equal(again.context['coagent8.agents.allWorkspaces'], true);
  assert.equal(again.context['coagent8.agents.allFinished'], true);
  again.listeners.expand({ element: again.find('Root') });
  await again.command('clearFilter');
  await again.command('showThisWorkspace');
  await again.command('showRecentFinished');
  await again.send(full());
  assert.equal(again.item(again.find('Root')).collapsibleState, 2);
  assert.equal(again.lines().length, 8);
  await again.agents.dispose();
});

test('refresh starts the reading again at once', async () => {
  const view = await open();
  await view.command('refresh');
  assert.equal(view.streams().length, 2);
  assert.equal(view.streams()[0].inputClosed, true);
  await view.agents.dispose();
});

test('refreshes while the old process ends lead to one new process, with the latest scope', async () => {
  const view = await open({ lingers: true });
  await view.send(full());
  const before = view.lines();
  const [first] = view.streams();
  await view.command('refresh');
  await view.command('refresh');
  await view.command('showAllWorkspaces');
  assert.equal(first.inputClosed, true);
  assert.equal(view.streams().length, 1);
  await view.send(snapshot({ sources: sources() }), first);
  assert.equal(view.lines().length, before.length);
  first.end();
  await settled();
  assert.equal(view.streams().length, 2);
  assert.ok(view.streams()[1].args.includes('--all-workspaces'));

  await view.command('refresh');
  let disposed = false;
  const disposing = view.agents.dispose().then(() => (disposed = true));
  await settled();
  assert.equal(view.streams()[1].inputClosed, true);
  assert.equal(disposed, false);
  view.streams()[1].end();
  await disposing;
  assert.equal(view.streams().length, 2);
});

test('a view hidden while its process ends starts none, and disposing still waits for that process', async () => {
  const view = await open({ lingers: true });
  await view.command('refresh');
  await view.setVisible(false);
  let disposed = false;
  const disposing = view.agents.dispose().then(() => (disposed = true));
  await settled();
  assert.equal(disposed, false);
  view.streams()[0].end();
  await disposing;
  assert.equal(view.streams().length, 1);
});

test('a line with a value of a wrong type in a nested field keeps the last tree and says so', async () => {
  const view = await open();
  await view.send(full());
  const before = view.lines();
  const tokens = { source: 'provider', inputTokens: 1, outputTokens: 2 };
  for (const overrides of [
    { usage: { ...tokens, inputTokens: { toString: null } } },
    { usage: { ...tokens, outputTokens: '2' } },
    { usage: { ...tokens, incomplete: 'no' } },
    { usage: { ...tokens, incomplete: false } },
    { usage: { ...tokens, source: 'estimate' } },
    { usage: { inputTokens: 1, outputTokens: 2 } },
    ...['cachedInputTokens', 'cacheWriteInputTokens', 'cacheWriteLongInputTokens', 'reasoningTokens', 'totalTokens'].map(field => ({
      usage: { ...tokens, [field]: '3' },
    })),
    { usage: [] },
    { kind: 'other' },
    { state: 'unknown' },
    { state: 'toString' },
    { role: 'planner' },
  ]) {
    await view.send(snapshot({ sources: sources(), tasks: [entry(TASK, overrides)] }));
    assert.deepEqual(view.lines(), before, JSON.stringify(overrides));
    assert.match(view.view.message, /could not be read/);
  }
  // What the runtime writes for a turn whose counts are a lower bound.
  await view.send(snapshot({ sources: sources(), tasks: [entry(TASK, { usage: { ...tokens, totalTokens: 3, incomplete: true } })] }));
  assert.equal(view.view.message, undefined);
  // A field that a newer runtime adds is no reason to refuse a line.
  await view.send(snapshot({ sources: sources(), tasks: [entry(TASK, { usage: { ...tokens, added: 'text' } })] }));
  assert.equal(view.view.message, undefined);
  assert.match(view.item(view.find('delegate')).tooltip, /usage 1 in, 2 out\n/);
  await view.agents.dispose();
});

test('a cancel asks first, names what it stops and reports what was observed', async () => {
  for (const [name, handle, told] of [
    ['delegate', TASK, /delegate task bbbbbbbb on codex/],
    ['Root', ROOT, /root aaaaaaaa with 2 running task/],
  ]) {
    const view = await open({ answers: { confirm: true } });
    await view.send(full());
    await view.command('cancel', view.find(name));
    const [asked, result] = view.messages;
    assert.equal(asked.options.modal, true);
    assert.match(asked.message, told);
    const cancel = view.runs.find(run => run.args.includes('cancel'));
    assert.deepEqual(cancel.args, ['/extension/dist/index.cjs', 'session', 'cancel', handle, '--data-dir', DIRS[1], '--json']);
    assert.equal(result.kind, 'information');
    assert.match(result.message, /Cancelled and stored\..*cancelled/s);
    await view.agents.dispose();
  }
});

test('a cancel that is not confirmed, or of a synchronous turn, runs nothing', async () => {
  const view = await open({ answers: { confirm: false } });
  await view.send(full());
  await view.command('cancel', view.find('delegate'));
  assert.equal(view.runs.length, 1);
  await view.command('cancel', view.find('turn codex'));
  assert.equal(view.runs.length, 1);
  assert.match(view.messages.at(-1).message, /synchronous turn cannot be cancelled/);
  await view.agents.dispose();
});

test('a refused or failed cancel is told as that', async () => {
  const refused = await open({
    answers: { confirm: true },
    cancelResult: {
      status: 'completed',
      exitCode: 0,
      stdout: JSON.stringify({ schemaVersion: 1, cancelled: false, message: 'Task already ended.' }),
      stderr: '',
    },
  });
  await refused.send(full());
  await refused.command('cancel', refused.find('delegate'));
  assert.deepEqual([refused.messages.at(-1).kind, refused.messages.at(-1).message], ['warning', 'CoAgent8: Task already ended.']);
  await refused.agents.dispose();

  const failed = await open({
    answers: { confirm: true },
    cancelResult: { status: 'failed', exitCode: 1, stdout: '', stderr: 'Error: no root record holds it.\n' },
  });
  await failed.send(full());
  await failed.command('cancel', failed.find('delegate'));
  assert.equal(failed.messages.at(-1).kind, 'error');
  assert.match(failed.messages.at(-1).message, /no root record holds it/);
  await failed.agents.dispose();
});

test('copy handle writes the handle of the item', async () => {
  const view = await open();
  await view.send(full());
  for (const name of ['Root', 'delegate', 'turn codex']) await view.command('copyHandle', view.find(name));
  assert.deepEqual(view.clipboard, [ROOT, TASK, 'syn_sess_0123456789abcdef']);
  await view.agents.dispose();
});

test('the manifest contributes the view to the activity bar, which every supported VS Code accepts', () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(root, 'extensions/vscode/package.json'), 'utf8'));
  const { viewsContainers, views, menus, commands } = manifest.contributes;
  assert.equal(manifest.engines.vscode, '^1.101.0');
  // VS Code 1.104 and 1.105 throw on `secondarySidebar` of a normal extension, which also drops the
  // containers of the extensions read after it.
  assert.deepEqual(Object.keys(viewsContainers), ['activitybar']);
  assert.equal(viewsContainers.activitybar.length, 1);
  const [container] = viewsContainers.activitybar;
  assert.deepEqual(views[container.id], [{ id: 'coagent8.agents', name: 'Agents', icon: container.icon }]);
  const contributed = new Set(commands.map(command => command.command));
  for (const item of [...menus['view/title'], ...menus['view/item/context']]) {
    assert.ok(contributed.has(item.command), item.command);
    assert.match(item.when, /^view == coagent8\.agents\b/);
  }
  const hidden = menus.commandPalette.filter(item => item.when === 'false').map(item => item.command);
  for (const name of ['cancel', 'copyHandle']) {
    assert.ok(hidden.includes(`coagent8.agents.${name}`));
    assert.match(menus['view/item/context'].find(item => item.command === `coagent8.agents.${name}`).when, /viewItem =~/);
  }
});
