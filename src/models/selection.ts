/**
 * Pure model selection decisions, candidate listing, and price constraint evaluation (`EXEC-001`, `AX-001`, `AX-002`).
 *
 * @remarks
 * Contains pure decision algorithms independent of CLI execution, backend registries, or probe caching.
 * Observation orchestration (probing CLIs and loading configs) belongs to application operations (`src/execution/selection.ts`).
 *
 * @packageDocumentation
 */
import { ToolError } from '../contracts/error.js';
import type { ProviderId } from '../contracts/provider.js';
import { namesModelRun, type CatalogModel, type ModelCatalog } from '../contracts/models.js';
import { findCatalogEntry } from './catalog.js';
import { checkPriceLimit, priceEvidence, type PriceEvidence, type PriceList } from './prices.js';
import { decideConsent, findModelRuleEntry, type ConsentBasis, type GovernanceSettings, type ModelRules } from './governance.js';

/**
 * Where a selected model came from: the call, its session, `config.json`, a VS Code editor
 * setting, the CLI's own configuration, the CLI catalog's declared default, the first model
 * the catalog lists, the model the CLI reports it runs without one, or the catalog model
 * chosen for a price limit the default does not meet.
 */
export type ModelSource =
  'request' | 'session' | 'config' | 'editor' | 'cli-config' | 'catalog' | 'first-listed' | 'observed' | 'price-limit';

/** A selected model and its origin. */
export interface ModelSelection {
  /** The concrete model consent covers and the adapter runs. */
  model: string;
  source: ModelSource;
}

/**
 * Returns the model a catalog names as the CLI's default, else the first model it lists in
 * the form the CLI accepts (agy's `<id>-<effort>` when an effort is required).
 */
export function catalogDefault(catalog: ModelCatalog | undefined): { model: string; source: 'catalog' | 'first-listed' } | undefined {
  const declared = catalog?.models.find(model => model.isDefault);
  if (declared) return { model: declared.id, source: 'catalog' };
  const first = catalog?.models[0];
  if (!first) return undefined;
  return { model: first.effortRequired && first.efforts.length ? `${first.id}-${first.efforts[0]}` : first.id, source: 'first-listed' };
}

/** A user's price limit for a turn without a named model (`AX-002`). */
export interface PriceConstraint {
  /** Strict limit in USD per million output tokens: a model priced at exactly this does not meet it. */
  below: number;
  /** The call's `reasoning_effort`; a catalog model that does not accept it is not chosen. */
  effort?: string;
  /**
   * The backend's `backends.<id>.defaultEffort` when the call names no effort (#294): a model
   * that accepts it runs with it, so the user's rules for that effort variant decide whether it
   * may be chosen. A model that does not accept it still qualifies and runs the CLI's default.
   */
  configuredEffort?: string;
}

/**
 * The effort a turn of a catalog model runs with besides its name: the call's effort, else the
 * configured default effort when the catalog lists the model with it (#294), else none.
 * @param entry - The model's catalog entry, if the catalog lists it.
 * @param explicit - The call's or session's `reasoning_effort`.
 * @param configured - `backends.<id>.defaultEffort`; ignored when the CLI replaces effort suffixes (agy).
 * @param replacesSuffix - The CLI replaces a model's effort suffix (agy).
 */
export function effectiveEffort(
  entry: CatalogModel | undefined,
  explicit: string | undefined,
  configured: string | undefined,
  replacesSuffix = false,
): string | undefined {
  if (explicit) return explicit.toLowerCase();
  const effort = configured?.toLowerCase();
  return effort && !replacesSuffix && entry?.efforts.includes(effort) ? effort : undefined;
}

/** Names a catalog's models as a turn may run them: each id and agy's `<id>-<effort>` forms. */
export function catalogNames(catalog: ModelCatalog | undefined): string[] {
  return (catalog?.models ?? []).flatMap(model => [
    model.id,
    ...(model.effortRequired ? model.efforts.map(effort => `${model.id}-${effort}`) : []),
  ]);
}

interface CandidateQuality {
  model: string;
  price: number;
  released: string | null;
}

function isBetter(candidate: CandidateQuality, currentBest: CandidateQuality): boolean {
  if (candidate.released !== null && currentBest.released === null) return true;
  if (candidate.released === null && currentBest.released !== null) return false;
  if (candidate.released !== null && currentBest.released !== null) {
    if (candidate.released !== currentBest.released) {
      return candidate.released > currentBest.released;
    }
  }
  return candidate.price > currentBest.price;
}

/**
 * Chooses the model of a turn under a price limit (`AX-002d`, `AX-002f`): the default when
 * its verified price is below the limit, otherwise the most recently released qualifying
 * catalog model, then the higher price, then catalog order; a model without a release date
 * ranks after every dated one. Approval is not considered here: the controller asks for it as
 * for any model. A model the user denies, the default included, is never chosen.
 * @param id - Backend, for messages.
 * @param catalog - Its catalog, or undefined; without one only the default can be chosen.
 * @param fallback - The model the backend runs when none is named, if known.
 * @param constraint - The limit and the call's effort.
 * @param prices - The price list the limit is checked against; undefined when none could be read.
 * @param denied - The user's `governance.models.deny` list.
 * @param replacesSuffix - The CLI replaces a model's effort suffix with the call's effort (`EffortRun`).
 * @throws `PRICE_LIMIT` stating why neither the default nor a catalog model meets the limit.
 */
export function choosePricedModel(
  id: ProviderId,
  catalog: ModelCatalog | undefined,
  fallback: ModelSelection | undefined,
  constraint: PriceConstraint,
  prices: PriceList | undefined,
  denied: readonly string[] = [],
  replacesSuffix = false,
): ModelSelection {
  const { below } = constraint;
  const effort = constraint.effort?.toLowerCase();
  const accepts = (entry: CatalogModel | undefined) => !effort || !entry || entry.efforts.includes(effort);
  // The turn passes the call's effort, or the configured default effort the model accepts,
  // separately, so a denied variant of that effort is denied too.
  const runEffort = (entry: CatalogModel | undefined) => effectiveEffort(entry, effort, constraint.configuredEffort, replacesSuffix);
  const isDenied = (model: string, entry?: CatalogModel) =>
    denied.some(listed => namesModelRun(listed, model, { effort: runEffort(entry), replacesSuffix }));
  const defaultReason = fallback ? checkPriceLimit(fallback.model, priceEvidence(prices, fallback.model), below) : undefined;
  const defaultEntry = fallback && catalog ? findCatalogEntry(catalog, fallback.model)?.entry : undefined;
  if (fallback && !defaultReason && accepts(defaultEntry) && !isDenied(fallback.model, defaultEntry)) return fallback;
  let best: CandidateQuality | undefined;
  for (const entry of catalog?.models ?? []) {
    // The name the turn would run: agy's first permitted `<id>-<effort>` when an effort is required
    // and none is passed.
    const names =
      entry.effortRequired && !effort && entry.efforts.length ? entry.efforts.map(variant => `${entry.id}-${variant}`) : [entry.id];
    const model = names.find(name => !isDenied(name, entry));
    if (!accepts(entry) || isDenied(entry.id, entry) || model === undefined) continue;
    const evidence = priceEvidence(prices, entry.id);
    if (checkPriceLimit(entry.id, evidence, below) === undefined) {
      const candidate: CandidateQuality = {
        model,
        price: evidence.outputUsdPerMTok!,
        released: evidence.released,
      };
      if (!best || isBetter(candidate, best)) {
        best = candidate;
      }
    }
  }
  if (best) return { model: best.model, source: 'price-limit' };
  const reasons = [
    fallback
      ? `Default: ${defaultReason ?? (isDenied(fallback.model, defaultEntry) ? `'${fallback.model}' is denied by the user.` : `'${fallback.model}' does not accept reasoning_effort '${effort}'.`)}`
      : 'No default model is known.',
    catalog?.models.length
      ? `None of its ${catalog.models.length} listed models${effort ? ` accepting reasoning_effort '${effort}'` : ''}${denied.length ? ' and not denied by the user' : ''} has a verified price below the limit; doctor lists their prices.`
      : `${id} lists no models, so only its default or a named model can be checked.`,
  ];
  throw new ToolError(
    'PRICE_LIMIT',
    `No ${id} model has a verified price below ${Number(below.toFixed(4))} USD per million output tokens. ${reasons.join(' ')}`,
  );
}

/** One model a backend offers, as doctor and the planned CLI models command list it (`AX-001`). */
export interface ModelCandidate {
  backend: ProviderId;
  /** The name to pass as `model`; a model listed with `effortRequired` also needs an effort. */
  model: string;
  /** Accepted `reasoning_effort` values; empty when the model takes none or the CLI lists no catalog. */
  efforts: string[];
  effortRequired?: boolean;
  /** Where the backend's default came from; set on the default model's row only. */
  defaultSource?: ModelSource;
  price: PriceEvidence;
  /**
   * Whether governance asks the user before a turn of this model or never runs it, and why.
   * `ruleEntry` and `modelRule` are the user's `governance.models` entry for the model itself
   * and its list, as before #294: the entry Manage Model Approvals changes, which may name the
   * effort variant a default model runs as rather than `model`. `effortRule` is a rule that names
   * only the variant of the configured effort (`<model>-<effort>`): it still decides a turn
   * when it comes before the model's own rule in deny, ask, allow order.
   */
  approval: {
    required: boolean;
    denied: boolean;
    basis: ConsentBasis;
    reason: string;
    rememberable: boolean;
    ruleEntry?: string;
    modelRule?: keyof ModelRules;
    effortRule?: { rule: keyof ModelRules; entry: string };
    /** The configured default effort the approval was evaluated with (#294); absent without one. */
    effort?: string;
  };
}

/**
 * Lists the models of one backend with their prices and approval requirement: each catalog
 * entry, and the default first when the catalog does not contain it (Claude Code lists none).
 * @param id - Backend.
 * @param catalog - Its catalog, or undefined.
 * @param fallback - Its default model, if known.
 * @param prices - The price list, or undefined.
 * @param settings - The user's governance settings.
 * @param configuredEffort - `backends.<id>.defaultEffort` (#294): a turn that names no effort runs a
 * model that accepts it with it, so its approval is evaluated for that effort, as execution does.
 * @param replacesSuffix - The CLI replaces effort suffixes (agy), which ignores the configured effort.
 * @remarks Approval is evaluated for the listed name (for the default, the name it runs as) and
 * the effort a turn without one runs; an entry naming the id covers its effort variants, and one
 * naming a single variant (`<id>-<effort>`) applies when that variant runs. `approval.effort`
 * names the effort evaluated; other efforts the user permits stay selectable.
 */
export function listModelCandidates(
  id: ProviderId,
  catalog: ModelCatalog | undefined,
  fallback: ModelSelection | undefined,
  prices: PriceList | undefined,
  settings: GovernanceSettings,
  configuredEffort?: string,
  replacesSuffix = false,
): ModelCandidate[] {
  const now = Date.now();
  const defaultEntry = fallback && catalog ? findCatalogEntry(catalog, fallback.model)?.entry : undefined;
  const row = (model: string, entry: CatalogModel | undefined, isDefault: boolean): ModelCandidate => {
    const efforts = entry?.efforts ?? [];
    const effortRequired = entry?.effortRequired === true;
    const governed = isDefault && fallback ? fallback.model : model;
    const effort = effectiveEffort(entry, undefined, configuredEffort, replacesSuffix);
    const run = effort ? { effort, replacesSuffix } : undefined;
    const consent = decideConsent(governed, fallback?.model, prices, settings, run);
    const own = findModelRuleEntry(governed, settings.models);
    const variantOnly = Object.fromEntries(
      Object.entries(settings.models).map(([rule, listed]) => [
        rule,
        (listed as string[]).filter(entry => !namesModelRun(entry, governed)),
      ]),
    ) as unknown as ModelRules;
    const effortRule = run ? findModelRuleEntry(governed, variantOnly, run) : undefined;
    return {
      backend: id,
      model,
      efforts,
      ...(effortRequired ? { effortRequired } : {}),
      ...(isDefault && fallback ? { defaultSource: fallback.source } : {}),
      price: priceEvidence(prices, model, now),
      approval: {
        required: consent.ask,
        denied: consent.deny,
        basis: consent.basis,
        reason: consent.reason,
        rememberable: consent.offerRemember,
        ...(own ? { ruleEntry: own.entry, modelRule: own.rule } : {}),
        ...(effortRule ? { effortRule } : {}),
        ...(effort ? { effort } : {}),
      },
    };
  };
  const rows = (catalog?.models ?? []).map(entry => row(entry.id, entry, entry === defaultEntry));
  if (fallback && !defaultEntry) rows.unshift(row(fallback.model, undefined, true));
  return rows;
}
