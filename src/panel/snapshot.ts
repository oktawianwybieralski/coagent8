/**
 * Builds the snapshot of the panel from the records of the data directories, as of one instant. It reads
 * no store and starts no process.
 *
 * @packageDocumentation
 */
import { TASK_ROLES } from '../contracts/execution.js';
import { PANEL_SNAPSHOT_VERSION, type PanelEntry, type PanelRoot, type PanelSnapshot, type PanelWarning } from '../contracts/panel.js';
import { redactDiagnostic } from '../security/redaction.js';
import { rootGraceMinutes, rootNow, rootRunningMs } from '../sessions/roots.js';
import type { RootRecord, RootTask } from '../sessions/root-record.js';
import type { SessionRecord } from '../sessions/types.js';
import { canonicalPath, isSameOrInside } from '../workspace/identity.js';
import type { SourceRecords, StoredTask } from './source.js';

/** How long a finished entry is shown without `--all` (owner plan 2026-12-28, #243). */
export const FINISHED_SHOWN_MS = 10 * 60 * 1000;

/** What a snapshot is limited to. */
export interface PanelScope {
  /** Canonical path of a workspace. */
  workspace?: string;
  root?: string;
  /** Keeps finished entries of any age. */
  all?: boolean;
}

export interface SnapshotSource {
  dataDir: string;
  records: SourceRecords;
  warnings: PanelWarning[];
  /** Whether the server of this process id and identity works. */
  isAlive(pid: number, identity: string | undefined): boolean;
}

/** A stored text as a view may show it: redacted, without terminal sequences, on one line. */
export function panelText(value: unknown, maxBytes = 256): string {
  return redactDiagnostic(typeof value === 'string' ? value : '', maxBytes)
    .replace(/[\s\x7f-\x9f]+/g, ' ')
    .trim();
}

const optionalText = (value: unknown) => panelText(value) || null;

const timeOf = (iso: string | undefined): number | null => {
  const time = iso ? Date.parse(iso) : NaN;
  return Number.isFinite(time) ? time : null;
};

const isoOf = (time: number | null) => (time === null || !Number.isFinite(time) ? null : new Date(time).toISOString());

const count = (value: unknown) => (typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined);

/** Named, so that no other key of a stored record reaches a view. */
const USAGE_COUNTS = [
  'inputTokens',
  'cachedInputTokens',
  'cacheWriteInputTokens',
  'cacheWriteLongInputTokens',
  'outputTokens',
  'reasoningTokens',
  'totalTokens',
] as const;

/** What the turn that runs stored of itself: the session's own model is that of an earlier one. */
const turnRunOf = (session: SessionRecord) => (session.turnRun?.turnToken === session.turnToken ? session.turnRun : undefined);

/**
 * The session whose turn a running task is in. A later turn can use another session, which only the root
 * records, and the task record keeps what its first turn ran.
 */
function presentTurn(task: StoredTask['task'], inRoot: RootTask | undefined, sessions: Map<string, SessionRecord>) {
  return [task.sessionHandle, ...(inRoot?.sessionHandles ?? [])]
    .flatMap(handle => {
      const session = sessions.get(handle);
      const isOfTask =
        session?.state === 'running' &&
        session.activePid === task.serverPid &&
        (!session.activePidIdentity || !task.serverIdentity || session.activePidIdentity === task.serverIdentity);
      const run = isOfTask ? turnRunOf(session) : undefined;
      return run ? [{ session: session!, run }] : [];
    })
    .sort((a, b) => (b.session.activeTurnAt ?? 0) - (a.session.activeTurnAt ?? 0))
    .at(0);
}

/** The stored counts that are numbers, or null without any. */
function usageOf(usage: DelegationUsage): PanelEntry['usage'] {
  if (!usage) return null;
  const counts = USAGE_COUNTS.flatMap(key => (count(usage[key]) === undefined ? [] : [[key, usage[key]] as const]));
  if (!counts.length) return null;
  return { ...Object.fromEntries(counts), source: 'provider', ...(usage.incomplete ? { incomplete: true as const } : {}) };
}
type DelegationUsage = StoredTask['task']['usage'];

function inWorkspace(workspace: string, scope: string | undefined): boolean {
  if (!scope) return true;
  try {
    return isSameOrInside(canonicalPath(workspace), scope);
  } catch {
    // A workspace that cannot be resolved is compared by its text.
    return isSameOrInside(workspace, scope);
  }
}

interface Built {
  entry: PanelEntry;
  rootHandle?: string;
  parentTask?: string;
  shown: boolean;
  started: number;
}

function taskEntry(
  stored: StoredTask,
  source: SnapshotSource,
  inRoot: RootTask | undefined,
  sessions: Map<string, SessionRecord>,
  scope: PanelScope,
  now: number,
): Built {
  const { task, handle, writtenAt } = stored;
  const state = task.state === 'running' && !source.isAlive(task.serverPid, task.serverIdentity) ? 'interrupted' : task.state;
  const started = timeOf(task.startedAt);
  // A server that died stored no end: the last time it was seen is the nearest to it.
  const ended = state === 'running' ? null : (timeOf(task.finishedAt) ?? timeOf(inRoot?.endedAt ?? inRoot?.seenAt) ?? writtenAt ?? started);
  const present = state === 'running' ? presentTurn(task, inRoot, sessions) : undefined;
  const effort = present ? present.run.effort : (task.turnEffort ?? task.reasoningEffort);
  const cost = typeof task.cost?.usd === 'number' ? { usd: task.cost.usd, source: panelText(task.cost.source) } : null;
  return {
    entry: {
      kind: 'task',
      id: handle,
      dataDir: panelText(source.dataDir, 1024),
      sessionHandle: panelText(task.sessionHandle),
      // A record from before roles were stored is a delegation.
      role: task.role === undefined ? 'delegate' : (TASK_ROLES.find(role => role === task.role) ?? null),
      backend: panelText(present?.session.backend ?? task.backend),
      model: optionalText(present ? present.run.model : task.model),
      effort: optionalText(effort),
      state,
      workspace: panelText(task.workspace, 1024),
      startedAt: isoOf(started),
      finishedAt: isoOf(ended),
      elapsedMs: started === null ? null : Math.max(0, (ended ?? now) - started),
      progress:
        state === 'running' ? optionalText(source.records.progress.get(present?.session.sessionHandle ?? task.sessionHandle)) : null,
      usage: usageOf(task.usage),
      cost,
      children: [],
    },
    rootHandle: task.rootHandle,
    parentTask: task.parentTask,
    shown:
      (scope.all || state === 'running' || (ended !== null && now - ended <= FINISHED_SHOWN_MS)) &&
      inWorkspace(task.workspace, scope.workspace),
    started: started ?? 0,
  };
}

/** The top entries of a set, each with its children; a parent of a shown entry is shown with it. */
function tree(built: Built[]): PanelEntry[] {
  const byId = new Map(built.map(item => [item.entry.id, item]));
  const ordered = [...built].sort((a, b) => a.started - b.started || a.entry.id.localeCompare(b.entry.id));
  const parentOf = (item: Built) => {
    const parent = item.parentTask ? byId.get(item.parentTask) : undefined;
    // Damaged records could name each other: such an entry stands on its own.
    const seen = new Set([item]);
    for (let up = parent; up; up = up.parentTask ? byId.get(up.parentTask) : undefined) {
      if (seen.has(up)) return undefined;
      seen.add(up);
    }
    return parent;
  };
  const shown = new Set<Built>();
  for (const item of built) {
    if (item.shown) for (let up: Built | undefined = item; up && !shown.has(up); up = parentOf(up)) shown.add(up);
  }
  const top: PanelEntry[] = [];
  for (const item of ordered) {
    if (!shown.has(item)) continue;
    const parent = parentOf(item);
    (parent ? parent.entry.children : top).push(item.entry);
  }
  return top;
}

function panelRoot(root: RootRecord, source: SnapshotSource, tasks: PanelEntry[]): PanelRoot {
  // A task of a dead server counts to the last time it was seen, told here so that nothing asks the system.
  const tasksAsSeen = root.tasks.map(task =>
    task.endedAt || source.isAlive(task.pid, task.pidIdentity) ? task : { ...task, endedAt: task.seenAt ?? task.startedAt },
  );
  const runningMs = rootRunningMs({ ...root, tasks: tasksAsSeen }, rootNow(root), () => true);
  return {
    rootHandle: root.rootHandle,
    dataDir: panelText(source.dataDir, 1024),
    state: root.state === 'cancelled' ? 'cancelled' : 'open',
    runningMs,
    limitMs: (count(root.limits.maxMinutes) ?? 0) * 60_000,
    graceMs: (count(rootGraceMinutes(root)) ?? 0) * 60_000,
    calls: count(root.calls) ?? 0,
    maxCalls: count(root.limits.maxCalls) ?? 0,
    running: tasksAsSeen.some(task => !task.endedAt),
    tasks,
  };
}

/** The synchronous turns that run: a running session that no running task uses, whose server works. */
function turnEntries(source: SnapshotSource, scope: PanelScope, now: number): PanelEntry[] {
  const used = new Set<string>();
  for (const { task } of source.records.tasks) {
    if (task.state === 'running' && source.isAlive(task.serverPid, task.serverIdentity)) used.add(task.sessionHandle);
  }
  for (const root of source.records.roots) {
    for (const task of root.tasks) {
      if (task.endedAt || !source.isAlive(task.pid, task.pidIdentity)) continue;
      for (const handle of [task.sessionHandle, ...(task.sessionHandles ?? [])]) if (handle) used.add(handle);
    }
  }
  return source.records.sessions
    .filter(
      session =>
        session.state === 'running' &&
        session.activePid &&
        !used.has(session.sessionHandle) &&
        inWorkspace(session.workspace, scope.workspace) &&
        source.isAlive(session.activePid, session.activePidIdentity ?? undefined),
    )
    .map(session => {
      const run = turnRunOf(session);
      const started = typeof session.activeTurnAt === 'number' ? session.activeTurnAt : null;
      return {
        kind: 'turn' as const,
        id: panelText(session.sessionHandle),
        dataDir: panelText(source.dataDir, 1024),
        sessionHandle: panelText(session.sessionHandle),
        role: session.role ?? null,
        backend: panelText(session.backend),
        model: optionalText(run?.model),
        effort: optionalText(run?.effort),
        state: 'running' as const,
        workspace: panelText(session.workspace, 1024),
        startedAt: isoOf(started),
        finishedAt: null,
        elapsedMs: started === null ? null : Math.max(0, now - started),
        progress: optionalText(source.records.progress.get(session.sessionHandle)),
        usage: null,
        cost: null,
        children: [],
      };
    });
}

/** @param now - The instant, in epoch milliseconds. */
export function buildSnapshot(sources: SnapshotSource[], scope: PanelScope, now = Date.now()): PanelSnapshot {
  const snapshot: PanelSnapshot = {
    version: PANEL_SNAPSHOT_VERSION,
    generatedAt: new Date(now).toISOString(),
    workspace: scope.workspace ? panelText(scope.workspace, 1024) : null,
    sources: [],
    roots: [],
    tasks: [],
    turns: [],
  };
  const roots: { created: string; root: PanelRoot }[] = [];
  for (const given of sources) {
    const warnings = [...given.warnings];
    const answers = new Map<string, boolean>();
    const source: SnapshotSource = {
      ...given,
      isAlive(pid, identity) {
        const key = `${pid} ${identity ?? ''}`;
        let answer = answers.get(key);
        if (answer === undefined) {
          try {
            answer = given.isAlive(pid, identity);
          } catch (err) {
            // Unknown is not dead.
            answer = true;
            warnings.push({ kind: 'unavailable', message: panelText((err as Error).message, 512) });
          }
          answers.set(key, answer);
        }
        return answer;
      },
    };
    const inRoots = new Map(source.records.roots.flatMap(root => root.tasks.map(task => [task.taskHandle, task] as const)));
    const sessions = new Map(source.records.sessions.map(session => [session.sessionHandle, session]));
    const built = source.records.tasks.map(stored => taskEntry(stored, source, inRoots.get(stored.handle), sessions, scope, now));
    const known = new Set(source.records.roots.map(root => root.rootHandle));
    for (const root of source.records.roots) {
      if (scope.root && root.rootHandle !== scope.root) continue;
      const tasks = tree(built.filter(item => item.rootHandle === root.rootHandle));
      if (tasks.length || scope.root) roots.push({ created: root.createdAt, root: panelRoot(root, source, tasks) });
    }
    if (!scope.root) {
      snapshot.tasks.push(...tree(built.filter(item => !item.rootHandle || !known.has(item.rootHandle))));
      snapshot.turns.push(...turnEntries(source, scope, now));
    }
    snapshot.sources.push({ dataDir: panelText(source.dataDir, 1024), warnings });
  }
  snapshot.roots = roots.sort((a, b) => a.created.localeCompare(b.created)).map(item => item.root);
  return snapshot;
}
