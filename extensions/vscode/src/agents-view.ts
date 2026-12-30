import * as vscode from 'vscode';
import type { PanelEntry, PanelSnapshot } from '../../../src/contracts/panel.js';
import { runCommand, type RunCommandResult } from '../../../src/execution/process.js';
import { cancelProgress, cancelRefusal, cancelSubject, type PanelSelection } from '../../../src/panel/cancel-words.js';
import { parseSnapshotLine } from '../../../src/panel/snapshot-line.js';
import { shortId } from '../../../src/panel/text.js';
import { costText, elapsedText, folderName, panelRows, usageText } from '../../../src/panel/view.js';
import { redactDiagnostic } from '../../../src/security/redaction.js';

const VIEW = 'coagent8.agents';
/** Workspace state: what the view shows. It outlives the view being moved and the window being reloaded. */
const STATE = 'coagent8.agentsView';
const MAX_COLLAPSED = 500;
/** Longest line of the reading process; a longer one ends it. */
const MAX_LINE_BYTES = 4 * 1024 * 1024;
/** What is kept of the process's output besides the lines it is read by. */
const MAX_KEPT_BYTES = 64 * 1024;
/** The longest a timer can wait: the reading process has no deadline of its own. */
const NO_DEADLINE_MS = 2 ** 31 - 1;
/** How long the reading process has to end after its input closed. */
const END_GRACE_MS = 5000;
const FIRST_PAUSE_MS = 1000;
const MAX_PAUSE_MS = 60_000;
/** A process that ran this long starts the pauses over. */
const STABLE_MS = 30_000;
/** Longer than the 15 seconds a cancel waits for the end of what it stops. */
const CANCEL_TIMEOUT_MS = 60_000;

/** How the bundled runtime is started now. */
export interface AgentsRuntime {
  nodePath: string;
  runtimeSource: string;
  env: NodeJS.ProcessEnv;
  cwd: string;
}

export interface AgentsViewHost {
  subscriptions: { dispose(): unknown }[];
  workspaceState: vscode.Memento;
  /** @throws When Node.js is not configured. */
  runtime(): AgentsRuntime;
  /** The data directories to show, each once. */
  dataDirs(): string[];
  /** Runs an action that deactivation waits for. */
  track<T>(work: () => Promise<T>): Promise<T>;
}

interface ViewState {
  allWorkspaces: boolean;
  allFinished: boolean;
  filter: string;
  collapsed: string[];
}

export interface AgentNode {
  id: string;
  label: string;
  description?: string;
  tooltip?: string;
  icon: string;
  /** `cancellable` and `handle`, which the item actions are offered by. */
  context: string;
  selection?: PanelSelection;
  children: AgentNode[];
}

const STATE_ICONS: Record<PanelEntry['state'], string> = {
  running: 'sync~spin',
  completed: 'pass',
  failed: 'error',
  cancelled: 'circle-slash',
  timed_out: 'watch',
  interrupted: 'debug-disconnect',
  rate_limited: 'warning',
};

function readState(value: unknown): ViewState {
  const record = (value && typeof value === 'object' ? value : {}) as Partial<ViewState>;
  return {
    allWorkspaces: record.allWorkspaces === true,
    allFinished: record.allFinished === true,
    filter: typeof record.filter === 'string' ? record.filter : '',
    collapsed: Array.isArray(record.collapsed) ? record.collapsed.filter(id => typeof id === 'string') : [],
  };
}

const contextOf = (selection: PanelSelection) => (cancelRefusal(selection) ? 'handle' : 'handle cancellable');

function entryNode(entry: PanelEntry, withFolder: boolean): AgentNode {
  const model = entry.model ? `${entry.model}${entry.effort ? ` ${entry.effort}` : ''}` : undefined;
  return {
    id: `entry:${entry.dataDir} ${entry.id}`,
    label: `${entry.role ?? 'turn'} ${entry.backend}`,
    description: [
      `${entry.state} ${elapsedText(entry)}`,
      model,
      entry.cost ? costText(entry) : undefined,
      entry.progress,
      withFolder ? folderName(entry.workspace) : undefined,
    ]
      .filter(Boolean)
      .join(' | '),
    tooltip: [
      `${entry.kind} ${entry.id}`,
      `role ${entry.role ?? 'turn'}, backend ${entry.backend}`,
      `model ${entry.model ?? 'unavailable'}, effort ${entry.effort ?? 'unavailable'}`,
      `${entry.state} ${elapsedText(entry)}`,
      `usage ${usageText(entry)}`,
      `cost ${costText(entry)}${entry.cost ? ` (${entry.cost.source})` : ''}`,
      `progress ${entry.progress ?? 'unavailable'}`,
      `workspace ${entry.workspace}`,
      `data ${entry.dataDir}`,
    ].join('\n'),
    icon: STATE_ICONS[entry.state] ?? 'question',
    context: contextOf({ entry }),
    selection: { entry },
    children: [],
  };
}

/** The list of the terminal view as a tree: its headings are the top nodes, its depths the levels. */
function treeOf(snapshot: PanelSnapshot, filter: string, withFolder: boolean): AgentNode[] {
  // `missing` gets no node: in this view a data directory that is not used yet is no fault (#548).
  const nodes: AgentNode[] = snapshot.sources.flatMap(source =>
    source.warnings.flatMap((warning, index) =>
      warning.kind === 'missing'
        ? []
        : {
            id: `warning:${source.dataDir} ${index} ${warning.kind}`,
            label: `Warning (${warning.kind})`,
            description: warning.message,
            tooltip: `${source.dataDir}\n${warning.message}`,
            icon: 'warning',
            context: '',
            children: [],
          },
    ),
  );
  const parents: AgentNode[] = [];
  for (const row of panelRows(snapshot, filter)) {
    if ('entry' in row) {
      const node = entryNode(row.entry, withFolder);
      parents.length = row.depth + 1;
      parents[row.depth]!.children.push(node);
      parents.push(node);
    } else if ('root' in row) {
      const { root } = row;
      const label = `Root ${shortId(root.rootHandle)}`;
      const node: AgentNode = {
        id: `root:${root.dataDir} ${root.rootHandle}`,
        label,
        description: row.heading.slice(label.length + 1),
        tooltip: `${root.rootHandle}\n${row.heading}\n${root.runningTasks} running task(s)\ndata ${root.dataDir}`,
        icon: root.state === 'cancelled' ? 'circle-slash' : 'type-hierarchy',
        context: contextOf({ root }),
        selection: { root },
        children: [],
      };
      nodes.push(node);
      parents.splice(0, parents.length, node);
    } else {
      const node: AgentNode = { id: `group:${row.heading}`, label: row.heading, icon: 'list-tree', context: '', children: [] };
      nodes.push(node);
      parents.splice(0, parents.length, node);
    }
  }
  return nodes;
}

const handleOf = (selection: PanelSelection) => ('root' in selection ? selection.root.rootHandle : selection.entry.id);

const lastLine = (text: string) => text.trim().split('\n').at(-1) ?? '';

const reasonOf = (result: RunCommandResult) =>
  redactDiagnostic(lastLine(result.stderr) || result.error?.message || `exit code ${result.exitCode}`);

/**
 * The CoAgent8 view of the running agents. One `coagent8 top --json` process feeds it, only while it is
 * visible; closing that process's input ends it, as the end of the extension host does.
 */
export function createAgentsView(host: AgentsViewHost): { dispose(): Promise<void> } {
  const state = readState(host.workspaceState.get(STATE));
  const changed = new vscode.EventEmitter<undefined>();
  let snapshot: PanelSnapshot | undefined;
  let nodes: AgentNode[] = [];
  /** The data directories the snapshot was read from, in the order of its sources. */
  let dirs: string[] = [];
  /** The one reading process, until it has ended, also while it is stopping. */
  let reading: { controller: AbortController; done: Promise<unknown> } | undefined;
  /** Whether another one starts once the stopping one has ended. */
  let again = false;
  let restart: NodeJS.Timeout | undefined;
  let stable: NodeJS.Timeout | undefined;
  let failures = 0;
  /** What is wrong with the data; none while it is read. */
  let problem: string | undefined;
  let disposed = false;

  const view = vscode.window.createTreeView<AgentNode>(VIEW, {
    treeDataProvider: {
      onDidChangeTreeData: changed.event,
      getChildren: node => (node ? node.children : nodes),
      getTreeItem(node) {
        const collapsible = !node.children.length
          ? vscode.TreeItemCollapsibleState.None
          : state.collapsed.includes(node.id)
            ? vscode.TreeItemCollapsibleState.Collapsed
            : vscode.TreeItemCollapsibleState.Expanded;
        const item = new vscode.TreeItem(node.label, collapsible);
        item.id = node.id;
        item.description = node.description;
        item.tooltip = node.tooltip;
        item.iconPath = new vscode.ThemeIcon(node.icon);
        item.contextValue = node.context;
        return item;
      },
    },
  });

  const workspaceFolders = () =>
    (vscode.workspace.workspaceFolders ?? []).filter(folder => folder.uri.scheme === 'file').map(folder => folder.uri.fsPath);
  const showsAllWorkspaces = () => state.allWorkspaces || !workspaceFolders().length;

  function render(): void {
    nodes = snapshot ? treeOf(snapshot, state.filter, showsAllWorkspaces()) : [];
    view.description = [
      showsAllWorkspaces() ? 'all workspaces' : 'this workspace',
      state.allFinished ? 'all finished' : '',
      state.filter ? `filter: ${state.filter}` : '',
    ]
      .filter(Boolean)
      .join(' | ');
    const isEmpty = snapshot && !nodes.some(node => node.selection || node.children.length);
    view.message =
      problem ??
      (!snapshot ? 'Reading the agents...' : isEmpty ? (state.filter ? 'No entry matches the filter.' : 'No agents to show.') : undefined);
    changed.fire(undefined);
  }

  function publishState(): void {
    const context = { allWorkspaces: state.allWorkspaces, allFinished: state.allFinished, filtered: !!state.filter };
    for (const [key, value] of Object.entries(context)) void vscode.commands.executeCommand('setContext', `${VIEW}.${key}`, value);
  }

  function save(): void {
    void host.workspaceState.update(STATE, { ...state });
  }

  function stop(): Promise<unknown> {
    clearTimeout(restart);
    clearTimeout(stable);
    again = false;
    reading?.controller.abort();
    return reading?.done ?? Promise.resolve();
  }

  function ended(reason: string): void {
    reading = undefined;
    clearTimeout(stable);
    const pause = Math.min(FIRST_PAUSE_MS * 2 ** failures++, MAX_PAUSE_MS);
    problem = `Reading the agents stopped: ${reason} Starting again in ${pause / 1000} s.`;
    render();
    restart = setTimeout(start, pause);
  }

  function readLine(line: string, readDirs: string[]): void {
    const read = parseSnapshotLine(line);
    if (!read) {
      problem = 'A line of the agent data could not be read; the last state is shown.';
    } else if ('version' in read) {
      problem = `The agent data has version ${read.version}, which this extension does not know. Update CoAgent8 and reload the window.`;
      snapshot = undefined;
      void stop();
    } else {
      problem = undefined;
      snapshot = read.snapshot;
      dirs = readDirs;
    }
    render();
  }

  function start(): void {
    clearTimeout(restart);
    if (disposed || !view.visible) return;
    if (reading) {
      again = reading.controller.signal.aborted;
      return;
    }
    const controller = new AbortController();
    const run = { controller, done: Promise.resolve() as Promise<unknown> };
    reading = run;
    let result: Promise<RunCommandResult>;
    try {
      const runtime = host.runtime();
      const readDirs = host.dataDirs();
      const args = [
        runtime.runtimeSource,
        'top',
        '--json',
        ...readDirs.flatMap(dir => ['--data-dir', dir]),
        ...(showsAllWorkspaces() ? ['--all-workspaces'] : workspaceFolders().flatMap(folder => ['--workspace', folder])),
        ...(state.allFinished ? ['--all'] : []),
      ];
      result = runCommand(runtime.nodePath, args, {
        cwd: runtime.cwd,
        env: runtime.env,
        abortSignal: controller.signal,
        timeoutMs: NO_DEADLINE_MS,
        maxBufferBytes: MAX_KEPT_BYTES,
        maxLineBytes: MAX_LINE_BYTES,
        // The input stays open; closing it ends the process.
        session: { start() {}, interrupt: channel => channel.close() },
        interruptGraceMs: END_GRACE_MS,
        onStdoutLine: line => {
          if (!controller.signal.aborted) readLine(line, readDirs);
        },
      });
    } catch (error) {
      ended(redactDiagnostic((error as Error).message));
      return;
    }
    stable = setTimeout(() => (failures = 0), STABLE_MS);
    run.done = result.then(outcome => {
      if (!controller.signal.aborted) return ended(reasonOf(outcome));
      reading = undefined;
      if (again) start();
    });
  }

  /** Reads anew, after what the process was started with changed. */
  function reread(): void {
    void stop();
    failures = 0;
    problem = undefined;
    render();
    start();
  }

  function change(update: Partial<ViewState>, again: boolean): void {
    Object.assign(state, update);
    save();
    publishState();
    if (again) reread();
    else render();
  }

  async function cancel(node: AgentNode): Promise<void> {
    const { selection } = node;
    if (!selection) return;
    const refusal = cancelRefusal(selection);
    if (refusal) {
      await vscode.window.showWarningMessage(`CoAgent8: ${refusal}`);
      return;
    }
    const shown = 'root' in selection ? selection.root.dataDir : selection.entry.dataDir;
    const named = snapshot?.sources.flatMap((source, index) => (source.dataDir === shown ? [dirs[index]] : []));
    const dataDir = named?.length === 1 ? named[0] : undefined;
    if (!dataDir) {
      await vscode.window.showErrorMessage(`CoAgent8: the data directory ${shown} cannot be told; nothing was cancelled.`);
      return;
    }
    const button = 'root' in selection ? 'Cancel Root' : 'Cancel Task';
    const answer = await vscode.window.showWarningMessage(`Cancel ${cancelSubject(selection)}.`, { modal: true }, button);
    if (answer !== button || disposed) return;
    const result = await host.track(async () => {
      const runtime = host.runtime();
      return vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: cancelProgress(selection) }, () =>
        runCommand(runtime.nodePath, [runtime.runtimeSource, 'session', 'cancel', handleOf(selection), '--data-dir', dataDir, '--json'], {
          cwd: runtime.cwd,
          env: runtime.env,
          timeoutMs: CANCEL_TIMEOUT_MS,
        }),
      );
    });
    if (result.status !== 'completed') throw new Error(`The cancel failed: ${reasonOf(result)}`);
    const told = JSON.parse(result.stdout) as { cancelled?: unknown; message?: unknown; state?: unknown };
    const message = `CoAgent8: ${redactDiagnostic(String(told.message))}${typeof told.state === 'string' ? ` State: ${told.state}.` : ''}`;
    if (told.cancelled === true) await vscode.window.showInformationMessage(message);
    else await vscode.window.showWarningMessage(message);
  }

  function register(name: string, action: (node: AgentNode) => unknown): void {
    host.subscriptions.push(
      vscode.commands.registerCommand(`${VIEW}.${name}`, async (node: AgentNode) => {
        try {
          await action(node);
        } catch (error) {
          await vscode.window.showErrorMessage(`CoAgent8: ${redactDiagnostic((error as Error).message)}`);
        }
      }),
    );
  }
  register('refresh', reread);
  register('filter', async () => {
    const filter = await vscode.window.showInputBox({
      title: 'Filter Agents',
      value: state.filter,
      prompt: 'Start of a root handle, or text of a task handle, role, backend, model, state, workspace or progress; empty shows all',
    });
    if (filter !== undefined) change({ filter }, false);
  });
  register('clearFilter', () => change({ filter: '' }, false));
  register('showAllWorkspaces', () => change({ allWorkspaces: true }, true));
  register('showThisWorkspace', () => change({ allWorkspaces: false }, true));
  register('showAllFinished', () => change({ allFinished: true }, true));
  register('showRecentFinished', () => change({ allFinished: false }, true));
  register('cancel', cancel);
  register('copyHandle', async node => {
    if (node.selection) await vscode.env.clipboard.writeText(handleOf(node.selection));
  });

  const collapse = (id: string, isCollapsed: boolean) => {
    const others = state.collapsed.filter(other => other !== id);
    state.collapsed = isCollapsed ? [...others, id].slice(-MAX_COLLAPSED) : others;
    save();
  };
  function show(): void {
    problem = undefined;
    publishState();
    render();
    start();
  }
  host.subscriptions.push(
    view,
    changed,
    view.onDidCollapseElement(event => collapse(event.element.id, true)),
    view.onDidExpandElement(event => collapse(event.element.id, false)),
    view.onDidChangeVisibility(event => {
      if (event.visible) show();
      else void stop();
    }),
    vscode.workspace.onDidChangeWorkspaceFolders(() => {
      if (view.visible) reread();
    }),
  );
  if (view.visible) show();

  const dispose = async () => {
    disposed = true;
    await stop();
  };
  host.subscriptions.push({ dispose: () => void dispose() });
  return { dispose };
}
