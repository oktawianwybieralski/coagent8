/**
 * The snapshot of agents that the views of the live panel show.
 *
 * @remarks Every text in it that came from a stored record is redacted and free of terminal sequences.
 *
 * @packageDocumentation
 */
import type { TaskRole, EstimatedCost } from './execution.js';
import type { TokenUsage } from './conversation.js';

/** Raised when a field changes its meaning or goes away; a new field keeps it. */
export const PANEL_SNAPSHOT_VERSION = 1;

export type PanelEntryState = 'running' | 'completed' | 'failed' | 'cancelled' | 'timed_out' | 'interrupted' | 'rate_limited';

/** A task, or the turn of a synchronous call. `null` means the records do not say. */
export interface PanelEntry {
  kind: 'task' | 'turn';
  /** The task handle of a task, the session handle of a synchronous turn. */
  id: string;
  dataDir: string;
  sessionHandle: string;
  role: TaskRole | null;
  backend: string;
  model: string | null;
  effort: string | null;
  state: PanelEntryState;
  workspace: string;
  startedAt: string | null;
  finishedAt: string | null;
  elapsedMs: number | null;
  /** The latest event of a running entry's session. */
  progress: string | null;
  usage: TokenUsage | null;
  cost: EstimatedCost | null;
  /** Tasks started under this one. */
  children: PanelEntry[];
}

export interface PanelRoot {
  rootHandle: string;
  dataDir: string;
  state: 'open' | 'cancelled';
  /** Running time counted against the limit. */
  runningMs: number;
  limitMs: number;
  /** What a continued session may run beyond the limit. */
  graceMs: number;
  calls: number;
  maxCalls: number;
  /** Whether a task of it runs, so that its running time goes on. */
  running: boolean;
  /** How many of its tasks run, also those that the snapshot leaves out. */
  runningTasks: number;
  tasks: PanelEntry[];
}

export type PanelWarningKind = 'missing' | 'older' | 'newer' | 'damaged' | 'unavailable';

export interface PanelWarning {
  kind: PanelWarningKind;
  message: string;
}

/** A data directory the snapshot was read from. */
export interface PanelSource {
  dataDir: string;
  warnings: PanelWarning[];
}

export interface PanelSnapshot {
  version: typeof PANEL_SNAPSHOT_VERSION;
  generatedAt: string;
  /** The workspace the entries are limited to, or null for all. */
  workspace: string | null;
  sources: PanelSource[];
  roots: PanelRoot[];
  /** Tasks without a readable root. */
  tasks: PanelEntry[];
  /** Synchronous turns that run now. */
  turns: PanelEntry[];
}
