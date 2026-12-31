/**
 * Provider routing composition (`EXEC-001`).
 *
 * @remarks
 * Composes configured routing strategies, adapter probes, smart quota ranking,
 * and model catalog matching to select a backend for a turn.
 *
 * @packageDocumentation
 */
import { adapterRegistry } from '../backends/registry.js';
import { probeBackend, readModelCatalog } from '../backends/probe-cache.js';
import { loadConfig, type CoAgent8Config, type ConfigSnapshot } from '../config.js';
import { selectSmartQuotaBackend } from '../backends/availability.js';
import { findCatalogEntry } from '../models/catalog.js';
import type { AdapterProbeResult, CliAdapter, ModelCatalog, BackendReadContext } from '../backends/types.js';
import {
  DEFAULT_PROBE_RETRY_TIMEOUT_MS,
  errorCodeOf,
  PROVIDERS,
  terminalStatusOf,
  ToolError,
  type ProviderId,
} from '../contracts/index.js';

function probeSecondsText(probe: AdapterProbeResult): string {
  const ms = probe.probeTimeoutMs ?? DEFAULT_PROBE_RETRY_TIMEOUT_MS;
  const seconds = ms >= 1000 && ms % 1000 === 0 ? String(ms / 1000) : String(Number((ms / 1000).toFixed(1)));
  return `${seconds} s`;
}

function transientProbeToolError(id: ProviderId, probe: AdapterProbeResult): ToolError {
  const reason =
    probe.probeError === 'timeout' ? `did not answer its version probe in ${probeSecondsText(probe)}` : 'failed its version probe';
  return new ToolError('TIMEOUT', `Provider '${id}' CLI exists but ${reason}; retry.`);
}

export interface ResolveBackendOptions {
  eligible?: (id: ProviderId, probe: AdapterProbeResult) => Promise<ToolError | undefined>;
  /**
   * Ranks the eligible backends of an `auto` route in groups, the preferred first. The configured
   * default or headroom chooses within a group; a group that yields none, such as one whose quota
   * is used up, gives way to the next.
   */
  order?: (pool: readonly ProviderId[], probes: ReadonlyMap<ProviderId, AdapterProbeResult>) => Promise<readonly (readonly ProviderId[])[]>;
  config?: CoAgent8Config | ConfigSnapshot;
  /** Optional cancellation and deadline context for backend reads (`EXEC-001-T08`). */
  context?: BackendReadContext;
}

export interface ResolvedBackend {
  id: ProviderId;
  adapter: CliAdapter;
  probe: AdapterProbeResult;
  isSmartQuota?: boolean;
  warnings?: string[];
  /** Catalog observation obtained during provider routing/eligibility (`EXEC-001-T05a`). */
  catalog?: ModelCatalog;
}

/** CLI of the connected MCP client; a stdio server process serves exactly one client. */
let callerProvider: ProviderId | null = null;

/**
 * Maps an MCP `clientInfo.name` to the provider whose CLI the client is.
 * @remarks A routing preference only, never a security decision: the name is self-reported.
 */
export function providerForClient(clientName: string | undefined): ProviderId | null {
  const name = (clientName || '').toLowerCase();
  if (name.includes('claude')) return 'claude';
  if (name.includes('codex')) return 'codex';
  if (/antigravity|jetski|gemini|\bagy\b/.test(name)) return 'agy';
  return null;
}

/** The connected client's own CLI, when its name tells it. */
export function getCallerProvider(): ProviderId | null {
  return callerProvider;
}

/** Records the connected client's own CLI so `auto` prefers a different one. */
export function setCallerProvider(provider: ProviderId | null): void {
  callerProvider = provider;
}

/**
 * Resolves the backend of a turn: an explicit backend, else the configured default, else one
 * chosen like smart_quota among the permitted installed CLIs.
 * @param requested - The call's or session's backend; `auto` or absent for the configured route.
 * @param options - `eligible` narrows an `auto` route and `order` ranks what remains; `config` supplies an existing
 * snapshot or configuration.
 * The configured default is kept when eligible; otherwise the
 * route chooses among the eligible backends. An explicit backend is never replaced.
 * @throws The reasons of every backend `eligible` rejected, with the first one's code, when none remains.
 */
export async function resolveBackend(requested?: string | null, options: ResolveBackendOptions = {}): Promise<ResolvedBackend> {
  const config = options.config ? ('config' in options.config ? options.config.config : options.config) : loadConfig();
  const allowed = config.routing.allowedBackends;
  const raw = requested || 'auto';
  let target = raw === 'auto' ? (config.routing.strategy === 'smart_quota' ? 'smart_quota' : config.defaultBackend) : raw;
  const candidates = PROVIDERS.filter(id => allowed.includes(id));
  const probes = new Map<ProviderId, AdapterProbeResult>();
  async function selected(id: ProviderId, smart = false): Promise<ResolvedBackend> {
    if (!candidates.includes(id)) throw new ToolError('POLICY_DENIED', `Provider '${id}' is disabled by routing.allowedBackends.`);
    const probe = probes.get(id) || (await probeBackend(id, { context: options.context }));
    if (!probe.installed) {
      if (probe.probeError) throw transientProbeToolError(id, probe);
      throw new ToolError('CLI_NOT_FOUND', `Provider '${id}' is not installed; run doctor.`);
    }
    if (probe.executionSupported === false)
      throw new ToolError('CLI_UNSUPPORTED', `Provider '${id}' version/profile is unsupported; run doctor.`);
    return { id, adapter: adapterRegistry[id], probe, isSmartQuota: smart };
  }
  const preferred = target && PROVIDERS.includes(target as ProviderId) ? (target as ProviderId) : undefined;
  if (preferred && !(raw === 'auto' && (options.eligible || options.order))) return selected(preferred);
  if (target && !preferred && target !== 'smart_quota') throw new ToolError('INPUT_LIMIT', `Invalid routing target '${target}'.`);
  const results = await Promise.all(candidates.map(async id => [id, await probeBackend(id, { context: options.context })] as const));
  for (const [id, probe] of results) probes.set(id, probe);
  const installed = candidates.filter(id => probes.get(id)?.installed && probes.get(id)?.executionSupported !== false);
  if (!installed.length) {
    const transient = candidates.filter(id => probes.get(id)?.probeError);
    if (transient.length) {
      throw new ToolError('TIMEOUT', transient.map(id => transientProbeToolError(id, probes.get(id)!).message).join(' '));
    }
    throw candidates.some(id => probes.get(id)?.installed)
      ? new ToolError('CLI_UNSUPPORTED', 'No installed permitted CLI supports execution; run doctor.')
      : new ToolError('CLI_NOT_FOUND', 'No permitted CLI installed; run doctor.');
  }
  let pool = installed;
  if (options.eligible) {
    const rejected = await Promise.all(installed.map(id => options.eligible!(id, probes.get(id)!)));
    pool = installed.filter((_, index) => !rejected[index]);
    if (!pool.length) throw new ToolError(rejected[0]!.code, installed.map((id, index) => `${id}: ${rejected[index]!.message}`).join(' '));
  }
  async function chooseFrom(group: readonly ProviderId[]): Promise<ResolvedBackend> {
    // Also for a group of one: headroom is what tells a backend whose quota is used up.
    if (target === 'smart_quota' || pool.length > 1) {
      // Without a configured default, auto chooses like smart_quota: another CLI than the caller's, most headroom first.
      const warnings: string[] = [];
      const probesOverride = Object.fromEntries(probes);
      const id = await selectSmartQuotaBackend([...group], { probesOverride, config, callerProvider, warnings });
      return { ...(await selected(id as ProviderId, true)), ...(warnings.length ? { warnings } : {}) };
    }
    return selected(group[0]);
  }
  if (!options.order) return preferred && pool.includes(preferred) ? selected(preferred) : chooseFrom(pool);
  // The default leads its group as one of its own, so that a used up quota passes it over too.
  const groups = (await options.order(pool, probes)).flatMap(group =>
    preferred && group.includes(preferred) ? [[preferred], group.filter(id => id !== preferred)] : [group],
  );
  let failure: unknown;
  for (const group of groups.filter(({ length }) => length)) {
    try {
      return await chooseFrom(group);
    } catch (err) {
      if (terminalStatusOf(errorCodeOf(err)) !== 'failed') throw err;
      failure = err;
    }
  }
  throw failure;
}

/**
 * Resolves the backend for a named model. `auto` routes to a backend whose CLI lists the
 * model, by id or alias; when none lists it, to one whose CLI decides itself: it runs
 * unlisted models (Claude Code) or lists none. An explicit backend is kept and its catalog
 * check reports a model it does not offer.
 * @throws `MODEL_UNAVAILABLE` naming each permitted backend that does not offer the model.
 */
export async function resolveBackendForModel(
  requested: string | undefined,
  model: string,
  options: { config?: CoAgent8Config | ConfigSnapshot; context?: BackendReadContext } = {},
): Promise<ResolvedBackend> {
  const observedCatalogs = new Map<ProviderId, ModelCatalog>();
  const offers = (acceptUnlisted: boolean) => async (id: ProviderId, probe: AdapterProbeResult) => {
    const catalog = await readModelCatalog(id, { probe, context: options.context });
    if (catalog) observedCatalogs.set(id, catalog);
    if (catalog && findCatalogEntry(catalog, model)) return undefined;
    if (acceptUnlisted && (!catalog || catalog.acceptsUnlisted)) return undefined;
    return new ToolError('MODEL_UNAVAILABLE', `does not list '${model}'; doctor lists its models.`);
  };
  let resolved: ResolvedBackend;
  try {
    resolved = await resolveBackend(requested, { eligible: offers(false), config: options.config, context: options.context });
  } catch (err) {
    if (!(err instanceof ToolError) || err.code !== 'MODEL_UNAVAILABLE') throw err;
    resolved = await resolveBackend(requested, { eligible: offers(true), config: options.config, context: options.context });
  }
  const catalog = observedCatalogs.get(resolved.id);
  return catalog ? { ...resolved, catalog } : resolved;
}
