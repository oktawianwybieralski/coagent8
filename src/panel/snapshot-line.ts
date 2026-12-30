/**
 * Reads one line of `coagent8 top --json` in a program that shows the panel (#243).
 *
 * @packageDocumentation
 */
import type { TokenUsage } from '../contracts/conversation.js';
import type { TaskRole } from '../contracts/execution.js';
import {
  PANEL_SNAPSHOT_VERSION,
  type PanelEntry,
  type PanelEntryState,
  type PanelRoot,
  type PanelSnapshot,
  type PanelWarningKind,
} from '../contracts/panel.js';

/** Most entries a line may hold; its length the reading program bounds before. */
const MAX_ENTRIES = 5000;
/** Deepest task tree a line may hold. */
const MAX_DEPTH = 64;

/** The snapshot of a line, the version of one this program does not know, or nothing for a broken line. */
export type SnapshotLine = { snapshot: PanelSnapshot } | { version: number } | undefined;

type Fields = Record<string, unknown>;
type Check = (value: unknown) => boolean;

const text: Check = value => typeof value === 'string';
const amount: Check = value => typeof value === 'number' && Number.isFinite(value);
const flag: Check = value => typeof value === 'boolean';
/** Typed by a union of the contract, so that a value added there and not named here is a type error. */
const oneOf =
  <T extends string>(values: Record<T, true>): Check =>
  value =>
    typeof value === 'string' && Object.hasOwn(values, value);
const orNull =
  (check: Check): Check =>
  value =>
    value === null || check(value);
const optional =
  (check: Check): Check =>
  value =>
    value === undefined || check(value);

const isObject = (value: unknown): value is Fields => !!value && typeof value === 'object' && !Array.isArray(value);
const listOf =
  (check: Check): Check =>
  value =>
    Array.isArray(value) && value.every(check);
const shape =
  (fields: Record<string, Check>): Check =>
  value =>
    isObject(value) && Object.entries(fields).every(([key, check]) => check(value[key]));

const warning = shape({
  kind: oneOf<PanelWarningKind>({ missing: true, older: true, newer: true, damaged: true, unavailable: true }),
  message: text,
});
const source = shape({ dataDir: text, warnings: listOf(warning) });
/** Typed by the contract, so that a field added there and not checked here is a type error. */
const USAGE_FIELDS: Record<keyof TokenUsage, Check> = {
  source: value => value === ('provider' satisfies TokenUsage['source']),
  inputTokens: optional(amount),
  cachedInputTokens: optional(amount),
  cacheWriteInputTokens: optional(amount),
  cacheWriteLongInputTokens: optional(amount),
  outputTokens: optional(amount),
  reasoningTokens: optional(amount),
  totalTokens: optional(amount),
  incomplete: optional(value => value === true),
};
const usage = orNull(shape(USAGE_FIELDS));
const cost = orNull(shape({ usd: amount, source: text }));

const kind = oneOf<PanelEntry['kind']>({ task: true, turn: true });
const role = oneOf<TaskRole>({ consult: true, review: true, delegate: true });
const entryState = oneOf<PanelEntryState>({
  running: true,
  completed: true,
  failed: true,
  cancelled: true,
  timed_out: true,
  interrupted: true,
  rate_limited: true,
});

/** A check of entries that counts them across a whole line. */
function entryCheck(): Check {
  let count = 0;
  const entry = (depth: number): Check => {
    const own = shape({
      kind,
      id: text,
      dataDir: text,
      sessionHandle: text,
      role: orNull(role),
      backend: text,
      model: orNull(text),
      effort: orNull(text),
      state: entryState,
      workspace: text,
      startedAt: orNull(text),
      finishedAt: orNull(text),
      elapsedMs: orNull(amount),
      progress: orNull(text),
      usage,
      cost,
    });
    return value => ++count <= MAX_ENTRIES && depth < MAX_DEPTH && own(value) && listOf(entry(depth + 1))((value as Fields).children);
  };
  return entry(0);
}

export function parseSnapshotLine(line: string): SnapshotLine {
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    return undefined;
  }
  if (!isObject(value) || typeof value.version !== 'number') return undefined;
  if (value.version !== PANEL_SNAPSHOT_VERSION) return { version: value.version };
  const entries = listOf(entryCheck());
  const root = shape({
    rootHandle: text,
    dataDir: text,
    state: oneOf<PanelRoot['state']>({ open: true, cancelled: true }),
    runningMs: amount,
    limitMs: amount,
    graceMs: amount,
    calls: amount,
    maxCalls: amount,
    running: flag,
    runningTasks: amount,
    tasks: entries,
  });
  const snapshot = shape({
    generatedAt: text,
    workspace: orNull(text),
    sources: listOf(source),
    roots: listOf(root),
    tasks: entries,
    turns: entries,
  });
  return snapshot(value) ? { snapshot: value as unknown as PanelSnapshot } : undefined;
}
