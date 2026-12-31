import { probeBackend, readModelCatalog, readTurnSuccess } from '../backends/probe-cache.js';
import { decideReadiness, READINESS_LABEL, type BackendReadiness } from './readiness.js';
import {
  loadConfigSnapshotForDiagnostics,
  recordDefaultModel,
  resolveExecutionLimits,
  type ConfigProvenance,
  type CoAgent8Config,
  type ConfigSnapshot,
} from '../config.js';
import { PROVIDERS, ToolError, type ProbeError, type ProviderId, type ModelCatalog } from '../contracts/index.js';
import { inspectQuotas } from '../backends/availability.js';
import {
  catalogNames,
  effectiveEffort,
  listModelCandidates,
  type ModelCandidate,
  type ModelSelection,
  type ModelSource,
} from '../models/selection.js';
import { findCatalogEntry } from '../models/catalog.js';
import { selectModel } from '../execution/selection.js';
import { jobHelperPath, jobHelperProblem } from '../execution/job-helper.js';
import { redactDiagnostic } from '../security/redaction.js';
import { isPriceListStale, readPrices, type PriceList } from '../models/prices.js';
import { decideConsent, type ConsentBasis, type GovernanceSettings } from '../models/governance.js';
import type { AdapterProbeResult, BackendQuota, CatalogModel, InheritedTools, QuotaReport, WebSearchSetting } from '../backends/types.js';
import { adapterRegistry } from '../backends/registry.js';
import { createPhaseTracker, type PhaseTracker } from '../execution/runtime/timing.js';
import { createExecutionBudget } from '../execution/runtime/budget.js';
import { truncateToByteLength } from '../execution/runtime/stream.js';
import { combineSignals } from '../storage/lock.js';
import { BRAND } from '../brand.js';
import { getAgyProfileDir, getDataDir, getRuntimeBuildDigest, getRuntimePath } from '../paths.js';
import { inspectConfiguredProjects } from '../workspace/project-profile.js';
import { agyProfileExists, describeAgyProfileContents, usesAgyProfile } from '../backends/agy/adapter.js';
import { CONTEXT7, hasContext7Key } from '../backends/context7.js';
import {
  DEFAULT_DIAGNOSTIC_TIMEOUT_MS,
  type TimingObserver,
  type MonotonicClock,
  type ExecutionLimits,
  type ExecutionTrace,
  type ExecutionBudget,
  type BackendReadContext,
} from '../contracts/execution.js';
import type { DoctorProjectStatus } from '../contracts/project-profile.js';

/** Native per-window quota details reused by the exported doctor report. */
export type ProbeQuotaBuckets = NonNullable<AdapterProbeResult['quota']>['buckets'];

/** Quota of one provider; `buckets` carries the per-window detail some probes report. */
export type DoctorQuota = BackendQuota & { buckets?: ProbeQuotaBuckets };

/** The model a turn runs when the call names none, where it came from, and whether doctor recorded it now. */
export interface DoctorDefaultModel {
  model: string;
  source: ModelSource;
  recorded?: boolean;
  /** The governance policy asks the user before each turn of the default itself. */
  asks?: boolean;
  /** The user denies the default: a call that names no model is refused until another is chosen. */
  denied?: boolean;
}

/** The price list governance uses: where and when it was read, and how many offered models it prices. */
export interface DoctorPrices {
  source: string;
  fetchedAt: string;
  models: number;
  /** Older than seven days and not read again: it still decides approval but meets no price limit. */
  stale: boolean;
}

/** Redacted configuration provenance and identity reported by diagnostics. */
export interface DoctorConfigProvenance {
  /** Path to configuration file, with user home directory redacted. */
  path: string;
  /** Whether the path came from `coagent8_CONFIG` environment override or default directory. */
  origin: 'custom-env' | 'default-path';
  /** Whether the configuration file existed on disk. */
  existed: boolean;
  /** Active VS Code editor settings keys applied as overrides. */
  overrides: string[];
  /** Editor settings present in environment but inactive due to configuration error. */
  attemptedOverrides?: string[];
  /** Deterministic non-secret SHA-256 change identity. */
  changeIdentity: string;
  /** Error message if the configuration file was malformed or invalid. */
  error?: string;
}

/**
 * Byte bound of the summary: agy shows a result of up to about 3,950 bytes inline and saves
 * a larger one to a file its model must read (owner decision of 2026-10-08).
 */
export const DOCTOR_SUMMARY_MAX_BYTES = 3900;

/** One configured `backends.<id>.defaultEffort` (#294) as doctor reports it. */
export interface ConfiguredEffortEntry {
  effort: string;
  /** False for agy, whose models carry the effort in their name. */
  used: boolean;
}

/** The configured default efforts by backend, from the report's configuration snapshot. */
export type ConfiguredEfforts = Partial<Record<ProviderId, ConfiguredEffortEntry>>;

/**
 * The configured default efforts of the diagnosed backends, from one configuration.
 * @param config - The configuration snapshot that also supplies the report's models.
 * @param ids - The diagnosed backends.
 */
export function configuredEffortsOf(config: CoAgent8Config, ids: readonly ProviderId[]): ConfiguredEfforts {
  const result: ConfiguredEfforts = {};
  for (const id of ids) {
    const effort = config.backends[id]?.defaultEffort;
    if (effort) result[id] = { effort, used: !effortReplacesSuffix(id) };
  }
  return result;
}

/**
 * One summary line naming the configured default efforts, or an empty string when there are none.
 * @param efforts - The report's `configuredEfforts`.
 */
export function formatConfiguredEfforts(efforts: ConfiguredEfforts | undefined): string {
  const shown = (Object.entries(efforts ?? {}) as [ProviderId, ConfiguredEffortEntry][]).map(([id, entry]) =>
    entry.used ? `${id} ${entry.effort}` : `${id} ${entry.effort} (not used: ${id} models carry the effort in their name)`,
  );
  return shown.length
    ? `Configured default effort (used when a call names no reasoning_effort and the model accepts it): ${shown.join(', ')}`
    : '';
}

/**
 * Reads the status of configured project profiles for diagnostics without mutating `<dataDir>/projects/`.
 */
async function readDoctorProjects(
  config: CoAgent8Config,
  context?: BackendReadContext,
): Promise<{ projects?: DoctorProjectStatus[]; errors: string[] }> {
  if (!config.projects?.length) return { errors: [] };
  const raw = await inspectConfiguredProjects(config.projects, getDataDir(), { context });
  const projects = raw.map(entry => ({
    ...entry,
    root: redactDiagnostic(entry.root, 256),
    ...(entry.error ? { error: redactDiagnostic(entry.error, 512) } : {}),
  }));
  const errors = projects
    .filter(project => project.status === 'error')
    .map(project => `project ${project.root} (${project.ref}): ${project.error ?? 'cannot be read'}`);
  return { projects, errors };
}

/**
 * The Codex web search setting, or undefined (reported as unknown) when it cannot be read: it only
 * words one line, so its failure must not lose the report. A cancel by the caller is passed on.
 */
async function readDoctorWebSearch(context: BackendReadContext, cancelled: () => boolean): Promise<WebSearchSetting | undefined> {
  try {
    return await adapterRegistry.codex.webSearchSetting?.(context);
  } catch (err) {
    if (cancelled()) throw err;
    return undefined;
  }
}

/** Formats configured turn timeout and event-stream line limits for doctor recommendations (`#246`, `#341`). */
function formatLimitsNote(limits: ExecutionLimits): string {
  const eventLine = limits.maxEventLineMiB === null ? 'off' : `${limits.maxEventLineMiB} MiB`;
  return `limits: sync ${limits.syncDefaultMs} ms (max ${limits.syncMaxMs} ms), async ${limits.asyncDefaultMs} ms (max ${limits.asyncMaxMs} ms), event line ${eventLine}`;
}

/** Formats configured project profile summary lines for doctor summaries (#335). */
function formatDoctorProjects(projects: readonly DoctorProjectStatus[] | undefined): string[] {
  if (!projects?.length) return [];
  return projects.map(project =>
    project.status === 'ready'
      ? `project ${project.root} (${project.ref}): ${project.shortCommit}`
      : `project ${project.root} (${project.ref}): error - ${project.error ?? 'cannot be read'}`,
  );
}

/** The CLI drops an effort suffix and runs the passed effort's variant (agy). */
function effortReplacesSuffix(id: ProviderId): boolean {
  return adapterRegistry[id]?.effortReplacesModelSuffix === true;
}

export interface DoctorReport {
  status: string;
  active_backends: ProviderId[];
  default_backend: string;
  configuredDefault: string | null;
  effectiveDefault: string | null;
  /**
   * Probe results without `quota`, which `quotas` reports once, and with `models`: the
   * models and efforts the CLI itself offers, when it lists them.
   */
  backends: Partial<Record<ProviderId, Omit<AdapterProbeResult, 'quota'> & { models?: CatalogModel[]; acceptsUnlisted?: boolean }>>;
  quotas: Partial<Record<ProviderId, DoctorQuota>>;
  /** Default model per installed backend; absent when none is known. */
  defaultModels: Partial<Record<ProviderId, DoctorDefaultModel>>;
  /** Null when no price list could be read; every model not on `models.allow` is then asked for. */
  prices: DoctorPrices | null;
  /**
   * Every model of the diagnosed installed backends with its output price, the price's match
   * and freshness, and whether governance asks before it runs (`AX-001`). The summary renders
   * the same rows.
   */
  selection: ModelCandidate[];
  recommendations: string[];
  /** Windows only: whether the job helper was found and passed its digest check (WINDOWS-001). */
  windowsJobHelper?: 'ready' | 'unavailable';
  installed_backends: ProviderId[];
  /**
   * Backends in state `ready` in `readiness`.
   * Does not probe or imply workspace filesystem access permissions, which are scoped per workspace.
   */
  ready_backends: ProviderId[];
  /** Lines about the data that was moved from 0.8 into the database; absent when there was no migration. */
  data?: string[];
  /**
   * Each diagnosed backend's readiness state and the evidence it rests on (`AX-005`);
   * `ready_backends` lists those in state `ready`.
   */
  readiness: Partial<Record<ProviderId, BackendReadiness>>;
  /** Running server version (`FEEDBACK-061a1`). */
  server_version: string;
  /** Running runtime build identifier: version plus short SHA-256 digest of the running bundle (#295), e.g. `0.8.1 (742070fa)`. */
  runtime_build?: string;
  /** Active runtime path executing CoAgent8 (`FEEDBACK-061a1`). */
  runtime_path: string;
  /** Why the configuration file is unusable; the report then shows the defaults and execution is refused. */
  configError?: string;
  /** Provenance and change identity of the configuration snapshot used for diagnostics. */
  configProvenance?: DoctorConfigProvenance;
  /** Effective turn timeout and event-stream line limits. */
  limits: ExecutionLimits;
  /** Configured default efforts (#294), from the same configuration snapshot as the models. */
  configuredEfforts?: ConfiguredEfforts;
  /** Configured project profiles and their resolved commit or failure reason (#335). */
  projects?: DoctorProjectStatus[];
  /**
   * MCP servers and plugins a backend's turns would offer the model (agy, `CUR-002`); only
   * backends that report any. On Windows agy's are those of CoAgent8's agy profile, see `agyProfile`.
   */
  inheritedTools: Partial<Record<ProviderId, InheritedTools>>;
  /**
   * Windows only, agy installed: the state of CoAgent8's own agy profile as checked from
   * `checkedFrom`, this process's directory (#224). `verified`: no MCP servers or plugins there;
   * `refused`: it contains some, and agy turns do not start; `unverified`: agy could not list
   * them; `not_created`: the profile does not exist yet, doctor neither creates it nor starts agy
   * against it, and the first agy turn creates and verifies it. Workspace-scoped agy
   * configuration can differ, so every agy turn checks again in its own directory before it starts.
   */
  agyProfile?: { path: string; checkedFrom: string; state: 'verified' | 'refused' | 'unverified' | 'not_created' };
  /**
   * What a turn of each installed backend can reach: web search, network, Context7 and MCP servers (#227).
   * For Codex it follows the configuration that applies in this process's directory. Whether a
   * Context7 key is set is that of this process's environment, stated without the value.
   */
  turnReach?: Partial<Record<ProviderId, string>>;
  /** Optional call-level execution trace measuring diagnostic phases. */
  trace?: ExecutionTrace;
}

export interface DoctorOptions {
  /** Diagnose one provider only; the others are neither probed nor reported. */
  backend?: ProviderId;
  /** `false` skips native quota reads that are not part of a probe. */
  quota?: boolean;
  /** Optional cancellation signal from caller or host. */
  signal?: AbortSignal;
  /** Optional execution budget bounding diagnostic reads. */
  budget?: ExecutionBudget;
  /** Optional existing phase tracker to compose spans into a single trace. */
  tracker?: PhaseTracker;
  /** Optional observer callback receiving the timing trace. */
  onTiming?: TimingObserver;
  /** Optional custom monotonic clock for timing. */
  clock?: MonotonicClock;
  /** Gives {@link DoctorReport.data}; the health report asks for it once, and it does not throw. */
  readData?: () => Promise<string[] | undefined>;
}

export async function runDoctor(options: DoctorOptions = {}): Promise<DoctorReport> {
  const jobHelperState = process.platform !== 'win32' ? undefined : jobHelperPath() ? 'ready' : 'unavailable';
  const isOwnedTracker = !options.tracker;
  const tracker = options.tracker ?? createPhaseTracker({ clock: options.clock });
  const isOwnedBudget = !options.budget;
  const budget =
    options.budget ??
    createExecutionBudget({
      totalBudgetMs: DEFAULT_DIAGNOSTIC_TIMEOUT_MS,
      parentSignal: options.signal,
      clock: options.clock,
    });

  const readContext: BackendReadContext = {
    abortSignal: combineSignals(options.signal, budget.executionSignal) ?? undefined,
    budget,
    timeoutMs: budget.remainingExecutionMs(),
  };

  const emitTimingOnEarlyExit = () => {
    if (options.onTiming) {
      try {
        const trace = tracker.getTrace();
        const ret: unknown = options.onTiming(trace);
        if (ret && typeof (ret as Promise<unknown>).catch === 'function') {
          (ret as Promise<unknown>).catch(() => {});
        }
      } catch {
        // Isolate observer failure
      }
    }
  };

  if (budget.isTimedOut() || budget.isExecutionExpired() || budget.remainingExecutionMs() <= 0) {
    if (isOwnedBudget) budget.dispose();
    emitTimingOnEarlyExit();
    throw new ToolError('TIMEOUT', `Diagnostic deadline exceeded (${budget.totalBudgetMs} ms).`);
  }
  if (budget.isCallerAborted() || options.signal?.aborted) {
    if (isOwnedBudget) budget.dispose();
    emitTimingOnEarlyExit();
    throw new ToolError('ABORTED', 'Request cancelled before diagnostic execution.');
  }

  try {
    const snapshot = loadConfigSnapshotForDiagnostics();
    const { config, error: configError } = snapshot;
    const limits = resolveExecutionLimits(config);
    const configProvenance: DoctorConfigProvenance = {
      path: redactDiagnostic(snapshot.provenance.configFile),
      origin: snapshot.provenance.configFileOrigin,
      existed: snapshot.provenance.fileExisted,
      overrides: snapshot.provenance.editorOverridesApplied,
      ...(snapshot.provenance.editorOverridesAttempted?.length ? { attemptedOverrides: snapshot.provenance.editorOverridesAttempted } : {}),
      changeIdentity: snapshot.changeIdentity,
      ...(configError ? { error: configError } : {}),
    };
    const configNotes: string[] = [];
    if (configProvenance.origin === 'custom-env') {
      configNotes.push(`configuration: custom path active from coagent8_CONFIG (${configProvenance.path})`);
    }
    if (configProvenance.overrides.length) {
      configNotes.push(
        `configuration: ${configProvenance.overrides.length} editor setting override(s) active (${configProvenance.overrides.join(', ')})`,
      );
    }
    if (configProvenance.attemptedOverrides?.length) {
      configNotes.push(
        `configuration: ${configProvenance.attemptedOverrides.length} editor setting(s) present but inactive due to configuration error (${configProvenance.attemptedOverrides.join(', ')})`,
      );
    }
    if (config.limits) {
      configNotes.push(formatLimitsNote(limits));
    }
    const selected: readonly ProviderId[] = options.backend ? [options.backend] : PROVIDERS;
    const probePromises = selected.map(async id => {
      const span = tracker.startPhase('health_probes');
      try {
        return [id, await probeBackend(id, { fresh: true, context: readContext })] as const;
      } finally {
        span.end();
      }
    });
    const probes = Object.fromEntries(await Promise.all(probePromises)) as Partial<Record<ProviderId, AdapterProbeResult>>;
    const measuredNow = new Set<ProviderId>();
    // An unwritable quota cache must not hide the rest of the diagnosis (CUR-004).
    const cacheNotes: string[] = [];
    const modelSpan = tracker.startPhase('model_report');
    let cached: QuotaReport;
    let catalogs: (ModelCatalog | undefined)[];
    let inherited: (InheritedTools | undefined)[];
    let prices: Awaited<ReturnType<typeof readPrices>>;
    let projectResult: Awaited<ReturnType<typeof readDoctorProjects>>;
    let webSearch: WebSearchSetting | undefined;
    // Read before the adapter: a read-only doctor never creates CoAgent8's agy profile (#224).
    const agyProfileExisted = usesAgyProfile() && agyProfileExists();
    try {
      const [c, cats, inh, proj, web] = await Promise.all([
        inspectQuotas(true, probes, {
          nativeQuota: options.quota !== false,
          only: selected,
          measuredNow,
          context: readContext,
          onCacheError: error => cacheNotes.push(`Quota cache not updated: ${redactDiagnostic(error.message, 512)}`),
        }),
        Promise.all(
          selected.map(id =>
            probes[id]!.installed ? readModelCatalog(id, { fresh: true, probe: probes[id], context: readContext }) : undefined,
          ),
        ),
        Promise.all(selected.map(id => (probes[id]!.installed ? adapterRegistry[id].inheritedTools?.(readContext) : undefined))),
        readDoctorProjects(config, readContext),
        selected.includes('codex') && probes.codex!.installed
          ? readDoctorWebSearch(readContext, () => budget.isCallerAborted() || Boolean(options.signal?.aborted))
          : undefined,
      ]);
      webSearch = web;
      cached = c;
      catalogs = cats;
      inherited = inh;
      projectResult = proj;
      // Prices of every listed and configured default model, read again when the list is a day old.
      const configuredDefaults = selected
        .filter(id => probes[id]!.installed)
        .flatMap(id => [config.backends[id]?.defaultModel, probes[id]!.config?.defaultModel])
        .filter((model): model is string => typeof model === 'string');
      prices = await readPrices({
        refresh: true,
        models: [...catalogs.flatMap(catalog => catalogNames(catalog)), ...configuredDefaults],
        context: readContext,
      });
    } finally {
      modelSpan.end();
    }
    const inheritedTools: DoctorReport['inheritedTools'] = {};
    selected.forEach((id, index) => {
      const tools = inherited[index];
      if (tools && (tools.mcpServers.length || tools.plugins.length)) inheritedTools[id] = tools;
    });
    // On Windows agy runs with CoAgent8's own profile; the same check runs before every agy turn (#224).
    const agyIndex = selected.indexOf('agy');
    const agyProfilePath = redactDiagnostic(getAgyProfileDir());
    const agyProfile: DoctorReport['agyProfile'] =
      agyIndex >= 0 && probes.agy!.installed && usesAgyProfile()
        ? {
            path: agyProfilePath,
            // The adapter reads the profile in this process's directory; a turn checks its own.
            checkedFrom: redactDiagnostic(process.cwd()),
            state: !inherited[agyIndex] ? 'unverified' : inheritedTools.agy ? 'refused' : agyProfileExisted ? 'verified' : 'not_created',
          }
        : undefined;

    const active = selected.filter(id => probes[id]!.installed && config.routing.allowedBackends.includes(id));
    // One decision table (AX-005a); a quota the CLI measured in this run (agy and Claude
    // `/usage`) or a recent completed turn also proves a signed-in CLI.
    const readiness: DoctorReport['readiness'] = {};
    for (const id of selected) {
      const b = probes[id]!;
      const q = cached[id];
      readiness[id] = decideReadiness({
        installed: b.installed,
        ...(b.probeError ? { probeError: b.probeError } : {}),
        allowed: config.routing.allowedBackends.includes(id),
        executionSupported: Boolean(b.executionSupported),
        authStatus: b.authStatus,
        quotaMeasuredNow: measuredNow.has(id),
        ...(q
          ? { quota: { status: q.status, headroomPercent: q.headroomPercent, cooldownUntil: q.cooldownUntil, resetsAt: q.resetsAt } }
          : {}),
        lastSuccess: readTurnSuccess(id, b),
      });
    }
    const ready = active.filter(id => readiness[id]!.state === 'ready');

    const effective =
      config.routing.strategy === 'smart_quota' ? 'smart_quota' : config.defaultBackend || (active.length === 1 ? active[0] : null);

    const recommendations = selected.flatMap(id => {
      const probe = probes[id]!;
      if (!probe.installed) {
        if (probe.probeError) {
          return [`${id}: CLI exists, but its version probe ${probe.probeError === 'timeout' ? 'timed out' : 'failed'}; retry.`];
        }
        return [`${id} CLI missing; install it explicitly and authenticate with the provider.`];
      }
      const q = cached[id];
      if (q?.status === 'rate_limited' || (q?.headroomPercent !== null && q?.headroomPercent === 0)) {
        const resetTime = q.cooldownUntil || q.resetsAt;
        return [
          `${id}: usage limit reached or rate limited${resetTime ? ` (resets at ${resetTime})` : ''}; auto routes to other providers, and an explicit backend is still tried.`,
        ];
      }
      if (!ready.includes(id)) {
        if (probe.authStatus === 'unauthenticated') {
          return [`${id}: unauthenticated; run '${probe.loginHint || id}' to sign in.`];
        }
        return [`${id}: installation detected; authentication or execution readiness has not been fully verified.`];
      }
      return [];
    });
    // agy turns do not start until the profile is empty again: a problem to fix.
    if (agyProfile?.state === 'refused') {
      recommendations.push(
        `agy: CoAgent8's agy profile ${agyProfile.path}, as checked from ${agyProfile.checkedFrom}, contains ${describeAgyProfileContents(inheritedTools.agy!)}, so agy turns do not start. ` +
          "Remove them with 'agy mcp remove <name>' and 'agy plugin uninstall <name>' run with USERPROFILE set to that directory.",
      );
    }
    recommendations.push(...projectResult.errors);
    // A known limitation, not a configuration problem: it leaves the status unchanged.
    const inheritedNotes = (Object.entries(inheritedTools) as [ProviderId, InheritedTools][])
      .filter(([id]) => !(id === 'agy' && agyProfile))
      .map(
        ([id, tools]) =>
          `${id}: turns on this platform can use ${describeAgyProfileContents(tools)} from your ${id} configuration; CoAgent8 cannot disable them here (CUR-002). Keep only servers you trust there.`,
      );
    if (agyProfile?.state === 'unverified') {
      inheritedNotes.push(
        `agy: CoAgent8 could not list the MCP servers and plugins of its agy profile ${agyProfile.path} from ${agyProfile.checkedFrom}; every agy turn checks again in its own directory and does not start unless the profile has none.`,
      );
    }

    // The default model of each installed backend. One the CLI does not state itself (the first
    // model agy lists, the model Claude Code reports) is recorded in config.json once, so a later
    // catalog order or account change cannot switch it silently (owner decision of 2026-10-07).
    const defaultModels: DoctorReport['defaultModels'] = {};
    const defaults: Partial<Record<ProviderId, ModelSelection>> = {};
    if (!configError) {
      await Promise.all(
        selected
          .filter(id => probes[id]!.installed)
          .map(async id => {
            let selection: ModelSelection;
            try {
              selection = withEffectiveSource(
                id,
                await selectModel(
                  id,
                  probes[id]!,
                  {},
                  { observeAfresh: true, catalog: catalogs[selected.indexOf(id)], config: snapshot, context: readContext },
                ),
                snapshot.provenance,
              );
            } catch (err) {
              const code = (err as { code?: unknown })?.code;
              if (code === 'ABORTED' || code === 'TIMEOUT') throw err;
              recommendations.push(`${id}: ${redactDiagnostic((err as Error).message, 512)}`);
              return;
            }
            let recorded = false;
            if (selection.source === 'first-listed' || selection.source === 'observed') {
              try {
                recorded = await recordDefaultModel(id, selection.model);
              } catch (err) {
                const code = (err as { code?: unknown })?.code;
                if (code === 'ABORTED' || code === 'TIMEOUT') throw err;
                recommendations.push(
                  `${id}: default model ${selection.model} not recorded in config.json: ${redactDiagnostic((err as Error).message, 256)}`,
                );
              }
            }
            defaults[id] = selection;
            defaultModels[id] = {
              ...selection,
              ...(recorded ? { recorded } : {}),
              ...defaultApproval(selection.model, prices, config.governance, {
                catalog: catalogs[selected.indexOf(id)],
                configured: config.backends[id]?.defaultEffort,
                replacesSuffix: effortReplacesSuffix(id),
              }),
            };
          }),
      );
    }

    const selection = selected
      .filter(id => probes[id]!.installed)
      .flatMap(id =>
        listModelCandidates(
          id,
          catalogs[selected.indexOf(id)],
          defaults[id],
          prices,
          config.governance,
          config.backends[id]?.defaultEffort,
          effortReplacesSuffix(id),
        ),
      );
    const backends: DoctorReport['backends'] = {};
    const quotas: DoctorReport['quotas'] = {};
    for (const id of selected) {
      const { quota, ...probe } = probes[id]!;
      const catalog = catalogs[selected.indexOf(id)];
      backends[id] = catalog
        ? { ...probe, models: catalog.models, modelSource: catalog.source, ...(catalog.acceptsUnlisted ? { acceptsUnlisted: true } : {}) }
        : probe;
      if (cached[id]) quotas[id] = quota?.buckets ? { ...cached[id], buckets: quota.buckets } : cached[id];
    }

    const trace = isOwnedTracker ? tracker.complete() : tracker.getTrace();
    const observerNotes: string[] = [];
    if (budget.isTimedOut() || budget.isExecutionExpired() || budget.remainingExecutionMs() <= 0) {
      if (isOwnedBudget) budget.dispose();
      emitTimingOnEarlyExit();
      throw new ToolError('TIMEOUT', `Diagnostic deadline exceeded (${budget.totalBudgetMs} ms).`);
    }
    if (budget.isCallerAborted() || options.signal?.aborted) {
      if (isOwnedBudget) budget.dispose();
      emitTimingOnEarlyExit();
      throw new ToolError('ABORTED', 'Request cancelled during diagnostic execution.');
    }

    if (options.onTiming) {
      const recordObserverError = (err: unknown) => {
        let msg = 'Unknown observer error.';
        try {
          if (err instanceof Error) msg = err.message;
          else if (typeof err === 'string') msg = err;
          else msg = String(err);
        } catch {
          msg = 'Unstringifiable error thrown.';
        }
        const note = `Timing observer failure: ${redactDiagnostic(msg, 256)}`;
        if (!observerNotes.includes(note)) observerNotes.push(note);
      };

      try {
        const ret: unknown = options.onTiming(trace);
        if (ret && typeof (ret as Promise<unknown>).then === 'function') {
          let timer: NodeJS.Timeout | undefined;
          let timedOut = false;
          await Promise.race([
            (ret as Promise<unknown>).catch(recordObserverError),
            new Promise<void>(resolve => {
              timer = setTimeout(() => {
                timedOut = true;
                resolve();
              }, 500);
            }),
          ]);
          if (timer) clearTimeout(timer);
          if (timedOut) {
            observerNotes.push('Timing observer timed out after 500ms.');
          }
        }
      } catch (err: unknown) {
        recordObserverError(err);
      }
    }

    const data = await options.readData?.();
    const runtimePath = getRuntimePath();
    const runtimeDigest = getRuntimeBuildDigest(runtimePath);
    const runtimeBuild = runtimeDigest ? `${BRAND.SERVER_VERSION} (${runtimeDigest})` : BRAND.SERVER_VERSION;

    return {
      status: configError
        ? 'configuration_error'
        : !active.length
          ? 'degraded_no_active_backends'
          : recommendations.length
            ? 'partially_configured'
            : 'operational',
      active_backends: active,
      installed_backends: selected.filter(id => probes[id]!.installed),
      ready_backends: ready,
      readiness,
      ...(data ? { data } : {}),
      server_version: BRAND.SERVER_VERSION,
      runtime_build: runtimeBuild,
      runtime_path: redactDiagnostic(runtimePath),
      configuredDefault: config.defaultBackend,
      effectiveDefault: effective,
      default_backend: effective || 'auto',
      backends,
      quotas,
      defaultModels,
      prices: prices
        ? {
            source: prices.source,
            fetchedAt: new Date(prices.fetchedAt).toISOString(),
            models: Object.values(prices.models).filter(Boolean).length,
            stale: isPriceListStale(prices),
          }
        : null,
      selection,
      recommendations: [
        ...(configError ? [configError] : []),
        ...recommendations,
        ...cacheNotes,
        ...inheritedNotes,
        ...configNotes,
        ...observerNotes,
        ...(jobHelperState === 'unavailable'
          ? [`${jobHelperProblem()} Until it is back, consult, review and delegate refuse to run.`]
          : []),
      ],
      ...(jobHelperState ? { windowsJobHelper: jobHelperState } : {}),
      ...(configError ? { configError } : {}),
      configProvenance,
      limits,
      configuredEfforts: configuredEffortsOf(config, selected),
      ...(projectResult.projects ? { projects: projectResult.projects } : {}),
      inheritedTools,
      ...(agyProfile ? { agyProfile } : {}),
      turnReach: Object.fromEntries(
        selected.filter(id => probes[id]!.installed).map(id => [id, turnReach(id, webSearch, agyProfile, config.backends[id]?.context7)]),
      ),
      trace,
    };
  } finally {
    if (isOwnedBudget) {
      budget.dispose();
    }
  }
}

/**
 * Propagates editor-setting provenance into a configured default's source so diagnostics
 * distinguish VS Code settings from `config.json`.
 */
function withEffectiveSource(id: ProviderId, selection: ModelSelection, provenance: ConfigProvenance): ModelSelection {
  return selection.source === 'config' && provenance.sources[`backends.${id}.defaultModel`] === 'editor'
    ? { ...selection, source: 'editor' }
    : selection;
}

/** How the summary names where a default model came from. */
const MODEL_SOURCE_LABELS: Record<ModelSource, string> = {
  request: 'requested',
  session: 'session',
  config: 'config.json',
  editor: 'VS Code setting',
  'cli-config': 'CLI config',
  catalog: 'CLI default',
  'first-listed': 'first listed',
  observed: 'CLI reports',
  'price-limit': 'price limit',
};

/** Why a model asks, as the summary names the rule; the full report carries the sentence. */
const APPROVAL_LABELS: Partial<Record<ConsentBasis, string>> = {
  ask: 'user list',
  'no-price-list': 'no price list',
  unpriced: 'no price',
  approximate: 'approximate price',
  'above-limit': 'askAbovePrice',
  relative: 'priceMultiplier',
};

/**
 * The governance tag of one model: `deny` (never runs), `ask: <rule>` (runs after the user
 * approves the server's form) or `allow` (the user's standing approval); none when its price
 * needs no approval.
 */
function approvalTag(approval: ModelCandidate['approval']): string {
  if (approval.denied) return 'deny';
  if (approval.required) return `ask: ${APPROVAL_LABELS[approval.basis] ?? approval.basis}`;
  return approval.basis === 'allow' ? 'allow' : '';
}

/** Whether the default model asks each turn or is denied, as doctor records it. */
function defaultApproval(
  model: string,
  prices: PriceList | undefined,
  governance: GovernanceSettings,
  effort?: { catalog: ModelCatalog | undefined; configured: string | undefined; replacesSuffix: boolean },
): Pick<DoctorDefaultModel, 'asks' | 'denied'> {
  // A turn without an effort runs the configured default effort the model accepts (#294).
  const entry = effort?.catalog ? findCatalogEntry(effort.catalog, model)?.entry : undefined;
  const runEffort = effort ? effectiveEffort(entry, undefined, effort.configured, effort.replacesSuffix) : undefined;
  const decision = decideConsent(model, model, prices, governance, runEffort ? { effort: runEffort, replacesSuffix: false } : undefined);
  return decision.deny ? { denied: true } : decision.ask ? { asks: true } : {};
}

/**
 * One model as the summary lists it: name, efforts unless stated once for the backend,
 * price (`~` approximate, `?` unknown), the day the price list added it (`?` when unknown),
 * and whether it is the default and its governance tag.
 */
function formatCandidate(row: ModelCandidate, sharedEfforts: boolean): string {
  const efforts = !sharedEfforts && row.efforts.length ? ` (${row.efforts.join('|')}${row.effortRequired ? ' required' : ''})` : '';
  const { outputUsdPerMTok: output, match } = row.price;
  const price = output === null ? '?' : `${match === 'approximate' ? '~' : ''}${Number(output.toFixed(4))}`;
  const date = row.price.released ?? '?';
  const tags = [row.defaultSource ? 'default' : '', approvalTag(row.approval)].filter(Boolean);
  return `${row.model}${efforts} ${price} ${date}${tags.length ? ` [${tags.join(', ')}]` : ''}`;
}

/**
 * Renders the model line of one backend with at most `limit` rows; the rest are counted.
 * @remarks Efforts shared by every model and required by none (Codex) are stated once.
 */
function formatCandidates(rows: ModelCandidate[], limit: number): string {
  const efforts = rows[0]?.efforts.join('|') ?? '';
  const shared = rows.length > 1 && efforts !== '' && rows.every(row => row.efforts.join('|') === efforts && !row.effortRequired);
  const shown = rows.slice(0, limit).map(row => formatCandidate(row, shared));
  const more = rows.length > limit ? `, +${rows.length - limit} more (detail: full)` : '';
  return `  models, USD per million output tokens, date added to the price list: ${shown.join(', ')}${more}${shared ? `; reasoning_effort ${efforts}` : ''}`;
}

/**
 * What a turn can reach beyond the workspace (#130); every turn runs on the host (#211). Claude
 * Code turns get `WebSearch` and `WebFetch` and no MCP server of the user; CoAgent8 turns off none
 * of agy's own tools.
 */
const TURN_REACH: Record<Exclude<ProviderId, 'codex'>, string> = {
  claude: 'commands, web search, web fetch and network on the host',
  agy: 'commands, web search, network and your agy MCP servers and plugins on the host in a turn, no Context7 from CoAgent8',
};

/** The MCP servers of a Codex or Claude Code turn: none, or Context7 when the user turned it on (#227). */
function serversReach(context7: boolean | undefined): string {
  return context7
    ? `Context7 as the only MCP server in a turn (queries go to context7.com; ${CONTEXT7.keyVariable} set: ${hasContext7Key() ? 'yes' : 'no'})`
    : 'no MCP servers in a turn (Context7 off)';
}

/** Codex turns get its web search unless the user's configuration disables it (#227). */
function codexReach(setting: WebSearchSetting | undefined, servers: string): string {
  const directory = redactDiagnostic(process.cwd());
  if (setting === 'disabled')
    return `commands and network on the host, no web search (web_search is disabled in the Codex configuration read from ${directory}), ${servers}`;
  const source =
    setting === 'enabled'
      ? `not disabled in the Codex configuration read from ${directory}`
      : 'unless web_search is disabled in the Codex configuration';
  return `commands, web search (${source}) and network on the host, ${servers}`;
}

/** {@link TURN_REACH}, for Codex as its configuration and for agy as its verified profile allow (#224). */
function turnReach(
  id: ProviderId,
  webSearch: WebSearchSetting | undefined,
  agyProfile: DoctorReport['agyProfile'],
  context7: boolean | undefined,
): string {
  if (id === 'codex') return codexReach(webSearch, serversReach(context7));
  if (id === 'claude') return `${TURN_REACH.claude}, ${serversReach(context7)}`;
  if (!agyProfile) return TURN_REACH.agy;
  const { state, checkedFrom } = agyProfile;
  const recheck = 'every turn checks again in its own directory';
  const reach = 'commands, web search and network on the host, no Context7, no MCP servers or plugins of yours';
  return state === 'verified'
    ? `${reach} (CoAgent8 agy profile, none as checked from ${checkedFrom}; ${recheck})`
    : state === 'refused'
      ? `turns refused: CoAgent8 agy profile has MCP servers or plugins as checked from ${checkedFrom}`
      : state === 'not_created'
        ? `CoAgent8 agy profile not created yet; the first agy turn creates and verifies it (${reach})`
        : `CoAgent8 agy profile not verified from ${checkedFrom}; ${recheck} (${reach})`;
}

function formatQuota(quota: DoctorQuota | undefined): string {
  if (!quota) return 'quota unknown';
  if (quota.status === 'rate_limited')
    return `rate limited${quota.cooldownUntil || quota.resetsAt ? ` until ${quota.cooldownUntil || quota.resetsAt}` : ''}${quota.lastCooldownAt ? ` (recorded ${quota.lastCooldownAt}; an explicit backend is still tried, and a completed turn clears this)` : ''}`;
  if (!quota.measured || quota.headroomPercent === null) return 'quota not measured';
  return `${quota.window} ${quota.headroomPercent}% left${quota.resetsAt ? `, resets ${quota.resetsAt}` : ''}`;
}

function formatPrices(list: DoctorPrices | null): string {
  return list
    ? `prices ${list.source} ${list.fetchedAt.slice(0, 10)} (${list.models} models priced${list.stale ? ', stale: meets no price limit' : ''})`
    : 'no price list: every model asks, none meets a price limit';
}

/** Names the default model and where it came from. */
function formatDefault(selected: DoctorDefaultModel | undefined): string {
  return selected
    ? ` - model ${selected.model} (${MODEL_SOURCE_LABELS[selected.source]}${selected.recorded ? ', recorded in config.json' : ''}${selected.asks ? ', asks each turn' : ''}${selected.denied ? ', denied by the user' : ''})`
    : '';
}

/** What a backend accepts beyond the listed models: unlisted names, the probe's aliases, or any name. */
function formatUnlisted(catalog: { listed: boolean; acceptsUnlisted?: boolean; availableModels?: string[] }): string | undefined {
  if (catalog.listed) return catalog.acceptsUnlisted ? '  also accepted: unlisted names the CLI resolves itself' : undefined;
  return catalog.availableModels?.length
    ? `  also accepted: ${catalog.availableModels.join(', ')}, or a full model id`
    : '  also accepted: any model name the CLI accepts';
}

/**
 * Renders a summary whose model lines fit {@link DOCTOR_SUMMARY_MAX_BYTES}: model rows are
 * dropped whole, from the longest list first, because a cut row would misstate a price.
 * @param render - Renders the summary with at most the given number of rows per backend.
 */
function fitSummary(
  selection: ModelCandidate[],
  render: (rows: (id: ProviderId) => ModelCandidate[], limits: Partial<Record<ProviderId, number>>) => string,
): string {
  const ids = [...new Set(selection.map(row => row.backend))];
  const rows = (id: ProviderId) => selection.filter(row => row.backend === id);
  const limits: Partial<Record<ProviderId, number>> = Object.fromEntries(ids.map(id => [id, rows(id).length]));
  let text = render(rows, limits);
  while (Buffer.byteLength(text) > DOCTOR_SUMMARY_MAX_BYTES) {
    const longest = ids.reduce<ProviderId | undefined>(
      (top, id) => (top === undefined || limits[id]! > limits[top]! ? id : top),
      undefined,
    );
    if (!longest || limits[longest]! <= 1) break;
    limits[longest]!--;
    text = render(rows, limits);
  }
  return text;
}

/** Maximum byte budget allocated to the displayed runtime path in the summary header. */
export const DOCTOR_RUNTIME_PATH_MAX_BYTES = 256;

/**
 * Renders a health report as a few lines: overall status and price list, one line per
 * backend with its readiness and quota, its models with their prices, and the recommendations.
 * @remarks The tool still applies the byte bound for recommendations that alone exceed it.
 */
export function formatDoctorSummary(report: DoctorReport): string {
  const ids = Object.keys(report.backends) as ProviderId[];
  const buildLabel = report.runtime_build || report.server_version;
  const versionPart = buildLabel ? ` - v${buildLabel}` : '';
  const boundedRuntime = report.runtime_path
    ? truncateToByteLength(report.runtime_path, DOCTOR_RUNTIME_PATH_MAX_BYTES, '...[truncated]')
    : '';
  const runtimePart = boundedRuntime ? ` - runtime: ${boundedRuntime}` : '';
  return fitSummary(report.selection, (rows, limits) => {
    const lines = [
      `CoAgent8 doctor: ${report.status}${versionPart}${runtimePart} - default backend: ${report.default_backend} - ${formatPrices(report.prices)}`,
    ];
    for (const id of ids) {
      const probe = report.backends[id]!;
      const readiness = report.readiness?.[id];
      if (!probe.installed) {
        const label =
          probe.probeError || readiness?.state === 'not_responding' ? READINESS_LABEL.not_responding : READINESS_LABEL.not_installed;
        lines.push(`${id}: ${label}`);
        continue;
      }
      const state = readiness ? READINESS_LABEL[readiness.state] : report.ready_backends.includes(id) ? 'ready' : 'not ready';
      const lastTurn = readiness?.lastSuccess
        ? ` - last turn ${readiness.lastSuccess.at.slice(0, 16).replace('T', ' ')} UTC on ${readiness.lastSuccess.model}`
        : '';
      lines.push(
        `${id}: ${state} - ${probe.version || 'unknown version'}${formatDefault(report.defaultModels?.[id])} - ${formatQuota(report.quotas[id])}${lastTurn} - ${report.turnReach?.[id]}`,
      );
      if (rows(id).length) lines.push(formatCandidates(rows(id), limits[id]!));
      const unlisted = formatUnlisted({
        listed: Boolean(probe.models?.length),
        acceptsUnlisted: probe.acceptsUnlisted,
        availableModels: probe.availableModels,
      });
      if (unlisted) lines.push(unlisted);
    }
    const efforts = formatConfiguredEfforts(report.configuredEfforts);
    if (efforts) lines.push(efforts);
    lines.push(...formatDoctorProjects(report.projects));
    // Before the recommendations: the end is cut when the text is too long.
    lines.push(...(report.data ?? []));
    if (report.recommendations.length) lines.push(...report.recommendations.map(text => `- ${text}`));
    return lines.join('\n');
  });
}

/** One backend in the model report: whether it can run, its version, default and catalog source. */
export interface ModelReportBackend {
  installed: boolean;
  /** Transient probe error when the CLI exists but did not answer its version probe. */
  probeError?: ProbeError;
  /** Permitted by `routing.allowedBackends`. */
  allowed: boolean;
  version?: string;
  defaultModel?: DoctorDefaultModel;
  /** Where the model list comes from; absent when the CLI lists none. */
  catalogSource?: string;
  /** The CLI also runs names it does not list (Claude Code). */
  acceptsUnlisted?: boolean;
  /** Names the probe knows when the CLI lists no catalog. */
  availableModels?: string[];
}

/**
 * The model view of doctor (`AX-001`): which models each backend offers, their efforts,
 * output prices and approval need, from cached probes, catalogs and prices. It reads no
 * quota and records nothing; `scope: "health"` diagnoses installation, sign-in and quota.
 */
export interface ModelReport {
  scope: 'models';
  prices: DoctorPrices | null;
  backends: Partial<Record<ProviderId, ModelReportBackend>>;
  selection: ModelCandidate[];
  recommendations: string[];
  /** Provenance and change identity of the configuration snapshot used for diagnostics. */
  configProvenance?: DoctorConfigProvenance;
  /** Effective turn timeout and event-stream line limits. */
  limits: ExecutionLimits;
  /** Configured default efforts (#294), from the same configuration snapshot as the models. */
  configuredEfforts?: ConfiguredEfforts;
  /** Configured project profiles and their resolved commit or failure reason (#335). */
  projects?: DoctorProjectStatus[];
  trace?: ExecutionTrace;
}

/**
 * Builds the model view from cached data: probes and catalogs younger than their TTLs are
 * reused, prices are read only when none are stored or a listed model is unchecked.
 * @param options - `backend` narrows the view to one backend.
 */
export async function runModelReport(options: DoctorOptions = {}): Promise<ModelReport> {
  const isOwnedTracker = !options.tracker;
  const tracker = options.tracker ?? createPhaseTracker({ clock: options.clock });
  const isOwnedBudget = !options.budget;
  const budget =
    options.budget ??
    createExecutionBudget({
      totalBudgetMs: DEFAULT_DIAGNOSTIC_TIMEOUT_MS,
      parentSignal: options.signal,
      clock: options.clock,
    });

  const readContext: BackendReadContext = {
    abortSignal: combineSignals(options.signal, budget.executionSignal) ?? undefined,
    budget,
    timeoutMs: budget.remainingExecutionMs(),
  };

  const emitTimingOnEarlyExit = () => {
    if (options.onTiming) {
      try {
        const trace = tracker.getTrace();
        const ret: unknown = options.onTiming(trace);
        if (ret && typeof (ret as Promise<unknown>).catch === 'function') {
          (ret as Promise<unknown>).catch(() => {});
        }
      } catch {
        // Isolate observer failure
      }
    }
  };

  if (budget.isTimedOut() || budget.isExecutionExpired() || budget.remainingExecutionMs() <= 0) {
    if (isOwnedBudget) budget.dispose();
    emitTimingOnEarlyExit();
    throw new ToolError('TIMEOUT', `Diagnostic deadline exceeded (${budget.totalBudgetMs} ms).`);
  }
  if (budget.isCallerAborted() || options.signal?.aborted) {
    if (isOwnedBudget) budget.dispose();
    emitTimingOnEarlyExit();
    throw new ToolError('ABORTED', 'Request cancelled before diagnostic execution.');
  }

  try {
    const snapshot = loadConfigSnapshotForDiagnostics();
    const { config, error: configError } = snapshot;
    const limits = resolveExecutionLimits(config);
    const configProvenance: DoctorConfigProvenance = {
      path: redactDiagnostic(snapshot.provenance.configFile),
      origin: snapshot.provenance.configFileOrigin,
      existed: snapshot.provenance.fileExisted,
      overrides: snapshot.provenance.editorOverridesApplied,
      ...(snapshot.provenance.editorOverridesAttempted?.length ? { attemptedOverrides: snapshot.provenance.editorOverridesAttempted } : {}),
      changeIdentity: snapshot.changeIdentity,
      ...(configError ? { error: configError } : {}),
    };
    const configNotes: string[] = [];
    if (configProvenance.origin === 'custom-env') {
      configNotes.push(`configuration: custom path active from coagent8_CONFIG (${configProvenance.path})`);
    }
    if (configProvenance.overrides.length) {
      configNotes.push(
        `configuration: ${configProvenance.overrides.length} editor setting override(s) active (${configProvenance.overrides.join(', ')})`,
      );
    }
    if (configProvenance.attemptedOverrides?.length) {
      configNotes.push(
        `configuration: ${configProvenance.attemptedOverrides.length} editor setting(s) present but inactive due to configuration error (${configProvenance.attemptedOverrides.join(', ')})`,
      );
    }
    if (config.limits) {
      configNotes.push(formatLimitsNote(limits));
    }
    const selected: readonly ProviderId[] = options.backend ? [options.backend] : PROVIDERS;
    const probes = await Promise.all(
      selected.map(async id => {
        const span = tracker.startPhase('health_probes');
        try {
          return await probeBackend(id, { context: readContext });
        } finally {
          span.end();
        }
      }),
    );
    const modelSpan = tracker.startPhase('model_report');
    let catalogs: (ModelCatalog | undefined)[];
    let defaults: (ModelSelection | undefined)[];
    let prices: Awaited<ReturnType<typeof readPrices>>;
    let projectResult: Awaited<ReturnType<typeof readDoctorProjects>>;
    const recommendations: string[] = configError ? [configError] : [];
    try {
      [catalogs, projectResult] = await Promise.all([
        Promise.all(
          selected.map((id, index) =>
            probes[index].installed ? readModelCatalog(id, { probe: probes[index], context: readContext }) : undefined,
          ),
        ),
        readDoctorProjects(config, readContext),
      ]);
      recommendations.push(...projectResult.errors);
      defaults = await Promise.all(
        selected.map(async (id, index): Promise<ModelSelection | undefined> => {
          if (!probes[index].installed || configError) return undefined;
          try {
            return withEffectiveSource(
              id,
              await selectModel(id, probes[index], {}, { config: snapshot, context: readContext }),
              snapshot.provenance,
            );
          } catch (err) {
            const code = (err as { code?: unknown })?.code;
            if (code === 'ABORTED' || code === 'TIMEOUT') throw err;
            recommendations.push(`${id}: ${redactDiagnostic((err as Error).message, 512)}`);
            return undefined;
          }
        }),
      );
      prices = await readPrices({
        models: [
          ...catalogs.flatMap(catalog => catalogNames(catalog)),
          ...defaults.flatMap(selection => (selection ? [selection.model] : [])),
        ],
        context: readContext,
      });
      if (!prices) recommendations.push('No price list could be read: every model asks for approval and none meets a price limit.');
    } finally {
      modelSpan.end();
    }
    const backends: ModelReport['backends'] = {};
    selected.forEach((id, index) => {
      const probe = probes[index],
        catalog = catalogs[index],
        fallback = defaults[index];
      backends[id] = {
        installed: probe.installed,
        ...(probe.probeError ? { probeError: probe.probeError } : {}),
        allowed: config.routing.allowedBackends.includes(id),
        ...(probe.version ? { version: probe.version } : {}),
        ...(fallback
          ? {
              defaultModel: {
                ...fallback,
                ...defaultApproval(fallback.model, prices, config.governance, {
                  catalog,
                  configured: config.backends[id]?.defaultEffort,
                  replacesSuffix: effortReplacesSuffix(id),
                }),
              },
            }
          : {}),
        ...(catalog ? { catalogSource: catalog.source, ...(catalog.acceptsUnlisted ? { acceptsUnlisted: true } : {}) } : {}),
        ...(!catalog && probe.availableModels?.length ? { availableModels: probe.availableModels } : {}),
      };
    });

    const trace = isOwnedTracker ? tracker.complete() : tracker.getTrace();
    const observerNotes: string[] = [];
    if (budget.isTimedOut() || budget.isExecutionExpired() || budget.remainingExecutionMs() <= 0) {
      if (isOwnedBudget) budget.dispose();
      emitTimingOnEarlyExit();
      throw new ToolError('TIMEOUT', `Diagnostic deadline exceeded (${budget.totalBudgetMs} ms).`);
    }
    if (budget.isCallerAborted() || options.signal?.aborted) {
      if (isOwnedBudget) budget.dispose();
      emitTimingOnEarlyExit();
      throw new ToolError('ABORTED', 'Request cancelled during diagnostic execution.');
    }

    if (options.onTiming) {
      const recordObserverError = (err: unknown) => {
        let msg = 'Unknown observer error.';
        try {
          if (err instanceof Error) msg = err.message;
          else if (typeof err === 'string') msg = err;
          else msg = String(err);
        } catch {
          msg = 'Unstringifiable error thrown.';
        }
        const note = `Timing observer failure: ${redactDiagnostic(msg, 256)}`;
        if (!observerNotes.includes(note)) observerNotes.push(note);
      };

      try {
        const ret: unknown = options.onTiming(trace);
        if (ret && typeof (ret as Promise<unknown>).then === 'function') {
          let timer: NodeJS.Timeout | undefined;
          let timedOut = false;
          await Promise.race([
            (ret as Promise<unknown>).catch(recordObserverError),
            new Promise<void>(resolve => {
              timer = setTimeout(() => {
                timedOut = true;
                resolve();
              }, 500);
            }),
          ]);
          if (timer) clearTimeout(timer);
          if (timedOut) {
            observerNotes.push('Timing observer timed out after 500ms.');
          }
        }
      } catch (err: unknown) {
        recordObserverError(err);
      }
    }

    return {
      scope: 'models',
      prices: prices
        ? {
            source: prices.source,
            fetchedAt: new Date(prices.fetchedAt).toISOString(),
            models: Object.values(prices.models).filter(Boolean).length,
            stale: isPriceListStale(prices),
          }
        : null,
      backends,
      selection: selected.flatMap((id, index) =>
        probes[index].installed
          ? listModelCandidates(
              id,
              catalogs[index],
              defaults[index],
              prices,
              config.governance,
              config.backends[id]?.defaultEffort,
              effortReplacesSuffix(id),
            )
          : [],
      ),
      recommendations: [...recommendations, ...configNotes, ...observerNotes],
      configProvenance,
      limits,
      configuredEfforts: configuredEffortsOf(config, selected),
      ...(projectResult.projects ? { projects: projectResult.projects } : {}),
      trace,
    };
  } finally {
    if (isOwnedBudget) {
      budget.dispose();
    }
  }
}

/**
 * Renders the model view: the price list, then per backend its default and its models with
 * efforts, output prices, default and approval tags, within {@link DOCTOR_SUMMARY_MAX_BYTES}.
 */
export function formatModelSummary(report: ModelReport): string {
  const ids = Object.keys(report.backends) as ProviderId[];
  return fitSummary(report.selection, (rows, limits) => {
    const lines = [`CoAgent8 models - ${formatPrices(report.prices)} - scope "health" diagnoses sign-in and quota`];
    for (const id of ids) {
      const backend = report.backends[id]!;
      if (!backend.installed) {
        lines.push(`${id}: ${backend.probeError ? READINESS_LABEL.not_responding : READINESS_LABEL.not_installed}`);
        continue;
      }
      lines.push(
        `${id}${backend.allowed ? '' : ' (not allowed by routing.allowedBackends)'} - ${backend.version || 'unknown version'}${formatDefault(backend.defaultModel)}`,
      );
      if (rows(id).length) lines.push(formatCandidates(rows(id), limits[id]!));
      const unlisted = formatUnlisted({
        listed: Boolean(backend.catalogSource),
        acceptsUnlisted: backend.acceptsUnlisted,
        availableModels: backend.availableModels,
      });
      if (unlisted) lines.push(unlisted);
    }
    const efforts = formatConfiguredEfforts(report.configuredEfforts);
    if (efforts) lines.push(efforts);
    lines.push(...formatDoctorProjects(report.projects));
    if (report.recommendations.length) lines.push(...report.recommendations.map(text => `- ${text}`));
    return lines.join('\n');
  });
}
