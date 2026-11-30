/**
 * Shared CLI `--version` probe with transient-failure classification and single retry (`#254`, `#263`).
 *
 * @packageDocumentation
 */
import { performance } from 'node:perf_hooks';
import { runCommand } from '../execution/process.js';
import { ToolError, type ProviderId } from '../contracts/index.js';
import { probeCommand } from './executable.js';
import {
  DEFAULT_PROBE_RETRY_TIMEOUT_MS,
  DEFAULT_PROBE_TIMEOUT_MS,
  type AdapterProbeResult,
  type BackendReadContext,
  type ProbeError,
} from './types.js';

/** Options for {@link probeVersion}. */
export interface ProbeVersionOptions {
  /** Environment variables for the `--version` run (for example agy's user environment). */
  env?: NodeJS.ProcessEnv;
  /** Version string used when `--version` exits 0 with empty stdout (default `'installed'`). */
  emptyVersion?: string;
  /** Optional initial attempt timeout override in milliseconds (defaults to {@link DEFAULT_PROBE_TIMEOUT_MS}). */
  initialTimeoutMs?: number;
  /** Optional retry attempt timeout override in milliseconds (defaults to {@link DEFAULT_PROBE_RETRY_TIMEOUT_MS}). */
  retryTimeoutMs?: number;
}

/** Outcome of resolving and probing a backend CLI's `--version`. */
export type ProbeVersionOutcome =
  | { resolved: false; unresolved: AdapterProbeResult }
  | {
      resolved: true;
      command: string;
      installed: boolean;
      version: string;
      probeError?: ProbeError;
      probeTimeoutMs?: number;
    };

type AttemptOutcome =
  { ok: true; version: string } | { ok: false; notFound: true } | { ok: false; notFound: false; probeError: ProbeError; timeoutMs: number };

function effectiveAbortSignal(context?: BackendReadContext): AbortSignal | undefined {
  return context?.abortSignal ?? context?.budget?.executionSignal;
}

function isBudgetCallerAborted(context?: BackendReadContext): boolean {
  const budget = context?.budget as { isCallerAborted?: () => boolean } | undefined;
  return typeof budget?.isCallerAborted === 'function' && budget.isCallerAborted();
}

function isBudgetExpired(context?: BackendReadContext): boolean {
  const budget = context?.budget as { isExecutionExpired?: () => boolean; isTimedOut?: () => boolean } | undefined;
  return Boolean(
    (typeof budget?.isExecutionExpired === 'function' && budget.isExecutionExpired()) ||
    (typeof budget?.isTimedOut === 'function' && budget.isTimedOut()),
  );
}

function checkProbePreflight(context: BackendReadContext | undefined, operation: string): void {
  if (isBudgetCallerAborted(context)) {
    throw new ToolError('ABORTED', `${operation} cancelled before launch.`);
  }
  if (isBudgetExpired(context)) {
    throw new ToolError('TIMEOUT', `Execution budget expired before ${operation.toLowerCase()}.`);
  }
  const signal = effectiveAbortSignal(context);
  if (signal?.aborted) {
    if (signal.reason instanceof ToolError && signal.reason.code === 'TIMEOUT') {
      throw signal.reason;
    }
    throw new ToolError('ABORTED', `${operation} cancelled before launch.`);
  }
}

function checkProbePostRun(
  res: { status: string; error?: { code?: string } },
  context: BackendReadContext | undefined,
  operation: string,
): void {
  if (isBudgetCallerAborted(context)) {
    throw new ToolError('ABORTED', `${operation} cancelled.`);
  }
  const signal = effectiveAbortSignal(context);
  if (signal?.aborted || res.error?.code === 'ABORTED' || res.status === 'cancelled') {
    if (isBudgetExpired(context)) {
      throw new ToolError('TIMEOUT', `Execution budget expired during ${operation.toLowerCase()}.`);
    }
    if (signal?.aborted && signal.reason instanceof ToolError && signal.reason.code === 'TIMEOUT') {
      throw signal.reason;
    }
    throw new ToolError('ABORTED', `${operation} cancelled.`);
  }
  if (res.status !== 'completed' && isBudgetExpired(context)) {
    throw new ToolError('TIMEOUT', `Execution budget expired during ${operation.toLowerCase()}.`);
  }
}

async function runVersionAttempt(
  command: string,
  timeoutMs: number,
  context: BackendReadContext | undefined,
  operation: string,
  options: ProbeVersionOptions | undefined,
): Promise<AttemptOutcome> {
  checkProbePreflight(context, operation);
  const res = await runCommand(command, ['--version'], {
    timeoutMs,
    abortSignal: effectiveAbortSignal(context),
    ...(options?.env ? { env: options.env } : {}),
  });
  checkProbePostRun(res, context, operation);
  if (res.status === 'completed' && res.exitCode === 0 && !res.signal) {
    return { ok: true, version: res.stdout.trim() || options?.emptyVersion || 'installed' };
  }
  if (res.error?.code === 'CLI_NOT_FOUND') {
    return { ok: false, notFound: true };
  }
  if (res.status === 'timed_out' || res.error?.code === 'TIMEOUT') {
    return { ok: false, notFound: false, probeError: 'timeout', timeoutMs };
  }
  return { ok: false, notFound: false, probeError: 'failed', timeoutMs };
}

function remainingOperationMs(context: BackendReadContext | undefined, startedAtMs: number): number | undefined {
  let remaining: number | undefined;
  if (context?.timeoutMs !== undefined && Number.isFinite(context.timeoutMs) && context.timeoutMs > 0) {
    remaining = Math.max(0, Math.floor(context.timeoutMs - (performance.now() - startedAtMs)));
  }
  const budgetRemaining =
    context?.budget && typeof (context.budget as { remainingExecutionMs?: unknown }).remainingExecutionMs === 'function'
      ? context.budget.remainingExecutionMs()
      : undefined;
  if (budgetRemaining !== undefined && Number.isFinite(budgetRemaining)) {
    const clampedBudget = Math.max(0, Math.floor(budgetRemaining));
    remaining = remaining === undefined ? clampedBudget : Math.min(remaining, clampedBudget);
  }
  return remaining;
}

/**
 * Resolves a backend CLI and runs its `--version` probe, retrying once with a longer timeout on
 * a transient failure (timeout or abnormal exit) while reporting `CLI_NOT_FOUND` immediately.
 * When `context.timeoutMs` or `context.budget` bounds the operation, both attempts stay within
 * the remaining deadline and no retry runs once time is exhausted.
 * @param id - Backend identifier.
 * @param name - Human-readable backend name for unresolved probe results.
 * @param operation - Operation label used in cancellation and budget error messages.
 * @param context - Optional cancellation and deadline context.
 * @param options - Optional environment, empty-stdout fallback version, and timeout overrides.
 */
export async function probeVersion(
  id: ProviderId,
  name: string,
  operation: string,
  context?: BackendReadContext,
  options?: ProbeVersionOptions,
): Promise<ProbeVersionOutcome> {
  checkProbePreflight(context, operation);
  const resolvedCommand = probeCommand(id, name);
  if ('unresolved' in resolvedCommand) {
    return { resolved: false, unresolved: resolvedCommand.unresolved };
  }
  const command = resolvedCommand.command;
  const baseInitialMs = options?.initialTimeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;
  const budgetRemaining =
    context?.budget && typeof (context.budget as { remainingExecutionMs?: unknown }).remainingExecutionMs === 'function'
      ? context.budget.remainingExecutionMs()
      : undefined;
  let initialCeiling = baseInitialMs;
  if (context?.timeoutMs !== undefined && Number.isFinite(context.timeoutMs) && context.timeoutMs > 0) {
    initialCeiling = Math.min(initialCeiling, context.timeoutMs);
  }
  if (budgetRemaining !== undefined && Number.isFinite(budgetRemaining)) {
    const clampedBudget = Math.max(0, Math.floor(budgetRemaining));
    if (clampedBudget <= 0) {
      throw new ToolError('TIMEOUT', `Execution budget expired before ${operation.toLowerCase()}.`);
    }
    initialCeiling = Math.min(initialCeiling, clampedBudget);
  }
  const startedAtMs = performance.now();
  const first = await runVersionAttempt(command, initialCeiling, context, operation, options);
  if (first.ok) {
    return { resolved: true, command, installed: true, version: first.version };
  }
  if (first.notFound) {
    return { resolved: true, command, installed: false, version: 'unknown' };
  }

  checkProbePreflight(context, operation);
  const retryRemaining = remainingOperationMs(context, startedAtMs);
  if (retryRemaining !== undefined && (retryRemaining <= 0 || (first.probeError === 'timeout' && retryRemaining < 50))) {
    return {
      resolved: true,
      command,
      installed: false,
      version: 'unknown',
      probeError: first.probeError,
      probeTimeoutMs: first.timeoutMs,
    };
  }

  const baseRetryMs = options?.retryTimeoutMs ?? DEFAULT_PROBE_RETRY_TIMEOUT_MS;
  const retryTimeoutMs = retryRemaining !== undefined ? Math.min(retryRemaining, baseRetryMs) : baseRetryMs;
  const second = await runVersionAttempt(command, retryTimeoutMs, context, operation, options);
  if (second.ok) {
    return { resolved: true, command, installed: true, version: second.version };
  }
  if (second.notFound) {
    return { resolved: true, command, installed: false, version: 'unknown' };
  }
  return {
    resolved: true,
    command,
    installed: false,
    version: 'unknown',
    probeError: second.probeError,
    probeTimeoutMs: second.timeoutMs,
  };
}
