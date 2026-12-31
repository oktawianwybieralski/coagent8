import fs from 'fs';
import path from 'path';
import { PROVIDERS, ToolError, type ProviderId } from './contracts/index.js';
import { getDataDir } from './paths.js';
import crypto from 'node:crypto';
import { readBoundedFileSync } from './storage/read.js';
import { atomicWrite, withFileLock, isAbortSignal, type FileLockOptions } from './storage/lock.js';
import type { BackendReadContext } from './contracts/execution.js';
import { redactDiagnostic } from './security/redaction.js';
import {
  REASONING_EFFORTS,
  isReasoningEffort,
  isValidModelIdentifier,
  namesModelOrVariant,
  namesModelRun,
  type ReasoningEffort,
} from './contracts/models.js';
import { MODEL_RULES, type GovernanceSettings, type ModelRules } from './contracts/governance.js';
import { applyEditorSetting, readEditorSettings, type EditorSettingKey } from './config-overrides.js';
import { COAGENT_SKILL_NAME, type SkillSelection } from './contracts/skills.js';
import {
  DEFAULT_EXECUTION_LIMITS,
  EXECUTION_LIMIT_BOUNDS,
  MAX_PROJECT_ROOT_LENGTH,
  MAX_PROJECTS,
  ROOT_LIMIT_BOUNDS,
  isValidProjectRef,
  type ExecutionLimits,
  type ProjectConfig,
  type RootLimits,
} from './contracts/index.js';

/** Compatibility alias: config defaults may select a strategy, sessions may not. */
export type BackendId = ProviderId | 'smart_quota';
export type RoutingStrategy = 'fixed' | 'smart_quota';

export interface RoutingConfig {
  strategy: RoutingStrategy;
  allowedBackends: ProviderId[];
}

/** User settings of one backend. */
export interface BackendSettings {
  /** Model a turn runs when neither the call nor its session names one. */
  defaultModel?: string;
  /**
   * Reasoning effort a turn runs with when the call and its session name none, ahead of the
   * CLI's own default (#294). Ignored for a model that does not accept it, and for agy, whose
   * models carry the effort in their name.
   */
  defaultEffort?: ReasoningEffort;
  /**
   * The CLI to run: an absolute path, a path starting with `~/`, or `vscode-extension` for
   * the newest copy the vendor's VS Code extension provides. Omitted, the CLI is found on
   * PATH, then in the vendor's VS Code extension.
   */
  executable?: string;
  /**
   * Whether a turn gets Context7 as its only MCP server (#227, owner decision 2026-12-30). Unset
   * means off; refused for agy, whose turns take no server for one turn from CoAgent8.
   */
  context7?: boolean;
  /** Explicit skill selection; omitted installs the catalog, an empty installed list installs none. */
  skills?: SkillSelection;
}

export interface CoAgent8Config {
  /** Editor schema association, preserved across runtime configuration updates. */
  $schema?: string;
  schemaVersion: number;
  defaultBackend: BackendId | null;
  /**
   * Language the backends answer the calling agent in; `null` adds no instruction. Unset means
   * {@link DEFAULT_ANSWER_LANGUAGE}.
   */
  answerLanguage?: string | null;
  /**
   * `accepted`: the user agreed that agents run on this computer with the user's rights, without
   * a sandbox (#211). Until then every model turn asks, or is refused where no form can ask.
   */
  hostExecution?: 'accepted';
  /** Commands the server may run after a delegated change without asking, each exactly as written. */
  allowedChecks?: string[];
  /** What the asynchronous tasks of one root, of any role, may use together; a calling agent cannot raise it. */
  rootLimits?: Partial<RootLimits>;
  /** Turn timeout defaults and caps in milliseconds, and the backend turn event-stream line limit. */
  limits?: Partial<ExecutionLimits>;
  /** Optional `delegate` behavior settings; `resultSection` is off unless set to `true` (#288). */
  delegate?: {
    /** Ask workers for a trailing `RESULT` section, place it last in the answer, and warn when missing. */
    resultSection?: boolean;
  };
  /** Review settings the user chose; unset means the reviewer gets the whole change (#282). */
  review?: ReviewSettings;
  /** Repositories whose instructions and Claude Code hooks CoAgent8 loads from a pinned commit (#335). */
  projects?: ProjectConfig[];
  routing: RoutingConfig;
  /** Per-backend settings; doctor records a default model here when it finds none. */
  backends: Partial<Record<ProviderId, BackendSettings>>;
  /** Which models run, run after the user's approval, or never run; an approval with "remember" adds to `models.allow`. */
  governance: GovernanceSettings;
}

/** Whether the reviewer may run project checks (typecheck, tests, builds) in its snapshot (#296). */
export type ReviewerChecks = 'none' | 'run';

/** Default `review.reviewerChecks` when neither the call nor configuration sets one (#296). */
export const DEFAULT_REVIEWER_CHECKS: ReviewerChecks = 'none';

/** Review settings; every one is optional and unset means no limit. */
export interface ReviewSettings {
  /** Added plus removed lines above which a review is refused before any turn; unset: none. */
  maxDiffLines?: number;
  /**
   * Turns that continue a review in its session after it answered COVERAGE: PARTIAL, so the
   * reviewer finishes the files it did not read; 0 turns it off. Unset: {@link DEFAULT_REVIEW_CONTINUATIONS}.
   */
  maxContinuations?: number;
  /**
   * Whether the reviewer may run project checks in its snapshot when a `review` call omits
   * `reviewer_checks`. Unset: {@link DEFAULT_REVIEWER_CHECKS} (`'none'`).
   */
  reviewerChecks?: ReviewerChecks;
}

/** Continuations of a review that ended with partial coverage, unless the configuration says otherwise. */
export const DEFAULT_REVIEW_CONTINUATIONS = 3;

/** Longest `governance.models` list. */
const MAX_GOVERNED_MODELS = 256;

/** Resolves the user's configuration path, honoring the runtime environment override. */
export function getConfigFile(): string {
  return process.env.coagent8_CONFIG || path.join(getDataDir(), 'config.json');
}

/**
 * Returns whether the configuration file path originates from a custom environment override
 * (`coagent8_CONFIG`) or the default directory.
 */
export function getConfigFileOrigin(): 'custom-env' | 'default-path' {
  return process.env.coagent8_CONFIG ? 'custom-env' : 'default-path';
}

/**
 * Origin of a configuration value: default, file on disk, or VS Code editor setting.
 */
export type SettingSource = 'default' | 'file' | 'editor';

/**
 * Provenance tracking the file resolution, disk presence, and per-setting origin.
 */
export interface ConfigProvenance {
  /** Resolved path to the configuration file. */
  configFile: string;
  /** Whether the path originates from `coagent8_CONFIG` or the default data directory. */
  configFileOrigin: 'custom-env' | 'default-path';
  /** Whether the configuration file existed on disk when loaded. */
  fileExisted: boolean;
  /** File stats (mtime and size) when the file existed. */
  fileStat?: { mtimeMs: number; size: number };
  /** Explicit VS Code editor settings keys applied from `coagent8_EDITOR_SETTINGS`. */
  editorOverridesApplied: EditorSettingKey[];
  /** Editor settings present in environment but unapplied (e.g. diagnostic fallback on invalid file). */
  editorOverridesAttempted?: EditorSettingKey[];
  /** Provenance of individual configuration settings. */
  sources: Record<string, SettingSource>;
}

/**
 * Request-local configuration snapshot capturing validated effective settings, provenance,
 * and a non-secret deterministic change identity.
 */
export interface ConfigSnapshot {
  /** Validated effective configuration. */
  config: CoAgent8Config;
  /** Origin and provenance details for this configuration view. */
  provenance: ConfigProvenance;
  /** Deterministic SHA-256 hex digest representing this configuration state (contains no raw secrets). */
  changeIdentity: string;
  /** Error message if the configuration file was unreadable, malformed, or invalid (diagnostics only). */
  error?: string;
}

/** Longest accepted `backends.<id>.executable`. */
const MAX_EXECUTABLE_LENGTH = 1024;
function isValidExecutable(value: unknown): boolean {
  if (typeof value !== 'string' || !value || value.length > MAX_EXECUTABLE_LENGTH || value.includes('\0')) return false;
  return value === 'vscode-extension' || /^~[\\/]./.test(value) || path.isAbsolute(value);
}

function isValidProjectRootPath(value: unknown): value is string {
  if (typeof value !== 'string' || !value.trim() || value.length > MAX_PROJECT_ROOT_LENGTH || value.includes('\0')) return false;
  return /^~[\\/]./.test(value) || path.isAbsolute(value);
}

/** The calling agent relays a backend's answer in its user's language, so the backend need not use it. */
export const DEFAULT_ANSWER_LANGUAGE = 'English';
const ANSWER_LANGUAGE = /^\p{L}[\p{L} -]{0,39}$/u;

const VALID_BACKENDS: BackendId[] = ['codex', 'claude', 'agy', 'smart_quota'];
const VALID_STRATEGIES: RoutingStrategy[] = ['fixed', 'smart_quota'];

const DEFAULT_CONFIG: CoAgent8Config = {
  schemaVersion: 1,
  defaultBackend: null, // null lets auto choose among several backends
  routing: {
    strategy: 'fixed',
    allowedBackends: ['codex', 'claude', 'agy'],
  },
  backends: {},
  // Owner decision of 2026-10-07: twice the default's price, and 20 USD per million output
  // tokens for any model, the default included, unless the user relaxes either.
  governance: { priceMultiplier: 2, askAbovePrice: 20, models: { allow: [], ask: [], deny: [] } },
};

function ensureConfigDir(file = getConfigFile()): void {
  // A directory that cannot be created is reported here rather than as a later write failure.
  fs.mkdirSync(path.dirname(file), { recursive: true });
}

/**
 * Validates configuration from disk or an update before routing uses it.
 * @param value - Untrusted JSON value; schema version 1 is required when supplied.
 * @returns A normalized configuration with independent routing arrays and defaults.
 * @throws On invalid version, backend, strategy, allowed providers or backend settings.
 * @remarks The legacy toolProfile and other unrecognized properties are ignored;
 * the returned object contains only the supported configuration fields.
 */
export function validateConfig(value: unknown): CoAgent8Config {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Configuration Error: configuration must be a valid JSON object.');
  }
  const config = value as Record<string, unknown>;
  const schema = config.$schema;
  if (schema !== undefined && (typeof schema !== 'string' || schema.length > 2048)) {
    throw new Error('Configuration Error: $schema must be a string of at most 2048 characters.');
  }

  const schemaVersion = config.schemaVersion ?? DEFAULT_CONFIG.schemaVersion;
  if (schemaVersion !== 1) {
    throw new Error(`Configuration Error: Invalid schemaVersion: expected positive number, got ${schemaVersion}`);
  }

  let defaultBackend = config.defaultBackend;
  if (defaultBackend !== null && defaultBackend !== undefined) {
    if (typeof defaultBackend !== 'string' || !VALID_BACKENDS.includes(defaultBackend.toLowerCase() as BackendId)) {
      throw new Error(`Configuration Error: Invalid defaultBackend: '${defaultBackend}'. Supported: ${VALID_BACKENDS.join(', ')} or null.`);
    }
    defaultBackend = defaultBackend.toLowerCase() as BackendId;
  } else {
    defaultBackend = null;
  }

  const answerLanguage = config.answerLanguage;
  if (
    answerLanguage !== undefined &&
    answerLanguage !== null &&
    (typeof answerLanguage !== 'string' || !ANSWER_LANGUAGE.test(answerLanguage))
  ) {
    throw new Error('Configuration Error: Invalid answerLanguage: expected a language name of at most 40 letters, or null.');
  }

  const hostExecution = config.hostExecution;
  if (hostExecution !== undefined && hostExecution !== 'accepted') {
    throw new Error('Configuration Error: Invalid hostExecution: expected "accepted".');
  }

  const allowedChecks = config.allowedChecks;
  if (allowedChecks !== undefined && !(Array.isArray(allowedChecks) && allowedChecks.every(check => typeof check === 'string'))) {
    throw new Error('Configuration Error: Invalid allowedChecks: expected a list of commands.');
  }

  const rootLimits = config.rootLimits;
  if (rootLimits !== undefined) {
    if (!rootLimits || typeof rootLimits !== 'object' || Array.isArray(rootLimits)) {
      throw new Error('Configuration Error: Invalid rootLimits: expected an object.');
    }
    for (const [key, value] of Object.entries(rootLimits)) {
      const most = Object.hasOwn(ROOT_LIMIT_BOUNDS, key) ? ROOT_LIMIT_BOUNDS[key as keyof RootLimits] : undefined;
      // Only the grace may be 0: no time beyond the limit.
      const least = key === 'graceMinutes' ? 0 : 1;
      if (most === undefined || !Number.isSafeInteger(value) || (value as number) < least || (value as number) > most) {
        throw new Error(
          `Configuration Error: Invalid rootLimits.${key.slice(0, 40)}: expected a whole number from ${least}${most ? ` to ${most}` : ''}.`,
        );
      }
    }
  }

  const review = config.review;
  if (review !== undefined) {
    if (!review || typeof review !== 'object' || Array.isArray(review)) {
      throw new Error('Configuration Error: Invalid review: expected an object.');
    }
    for (const [key, value] of Object.entries(review)) {
      const valid =
        key === 'maxDiffLines'
          ? Number.isSafeInteger(value) && (value as number) >= 1
          : key === 'maxContinuations'
            ? Number.isSafeInteger(value) && (value as number) >= 0
            : key === 'reviewerChecks'
              ? value === 'none' || value === 'run'
              : false;
      if (!valid) {
        throw new Error(
          `Configuration Error: Invalid review.${key.slice(0, 40)}: expected maxDiffLines (a whole number from 1), maxContinuations (a whole number from 0) or reviewerChecks ("none" or "run").`,
        );
      }
    }
  }

  let validatedProjects: ProjectConfig[] | undefined;
  if (config.projects !== undefined) {
    if (!Array.isArray(config.projects) || config.projects.length > MAX_PROJECTS) {
      throw new Error(`Configuration Error: Invalid projects: expected a list of at most ${MAX_PROJECTS} project entries.`);
    }
    validatedProjects = config.projects.map((entry, index) => {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
        throw new Error(`Configuration Error: Invalid projects[${index}]: expected an object with root and ref.`);
      }
      const record = entry as Record<string, unknown>;
      const unknown = Object.keys(record).filter(key => key !== 'root' && key !== 'ref');
      if (unknown.length > 0) {
        throw new Error(
          `Configuration Error: Invalid projects[${index}]: unknown field '${unknown[0].slice(0, 40)}'; only root and ref are allowed.`,
        );
      }
      if (!isValidProjectRootPath(record.root)) {
        throw new Error(
          `Configuration Error: Invalid projects[${index}].root: expected an absolute path or a path starting with ~/ (at most ${MAX_PROJECT_ROOT_LENGTH} characters).`,
        );
      }
      if (!isValidProjectRef(record.ref)) {
        throw new Error(
          `Configuration Error: Invalid projects[${index}].ref: expected a valid Git ref without whitespace, ranges ('..') or shell characters.`,
        );
      }
      return { root: record.root, ref: record.ref.trim() };
    });
  }

  const limits = config.limits;
  let validatedLimits: Partial<ExecutionLimits> | undefined;
  if (limits !== undefined) {
    if (!limits || typeof limits !== 'object' || Array.isArray(limits)) {
      throw new Error('Configuration Error: Invalid limits: expected an object.');
    }
    const entries = Object.entries(limits);
    for (const [key, value] of entries) {
      const bounds = Object.hasOwn(EXECUTION_LIMIT_BOUNDS, key) ? EXECUTION_LIMIT_BOUNDS[key as keyof ExecutionLimits] : undefined;
      if (key === 'maxEventLineMiB') {
        if (value !== null && (!Number.isSafeInteger(value) || (value as number) < bounds!.min || (value as number) > bounds!.max)) {
          throw new Error(
            `Configuration Error: Invalid limits.maxEventLineMiB: expected a whole number from ${bounds!.min} to ${bounds!.max}, or null.`,
          );
        }
        continue;
      }
      if (bounds === undefined || !Number.isSafeInteger(value) || (value as number) < bounds.min || (value as number) > bounds.max) {
        throw new Error(
          `Configuration Error: Invalid limits.${key.slice(0, 40)}: expected a whole number${bounds ? ` from ${bounds.min} to ${bounds.max}` : ''}.`,
        );
      }
    }
    validatedLimits = Object.fromEntries(entries) as Partial<ExecutionLimits>;
    const effective = { ...DEFAULT_EXECUTION_LIMITS, ...validatedLimits };
    if (effective.syncDefaultMs > effective.syncMaxMs) {
      throw new Error(
        `Configuration Error: Invalid limits: syncDefaultMs (${effective.syncDefaultMs}) cannot exceed syncMaxMs (${effective.syncMaxMs}).`,
      );
    }
    if (effective.asyncDefaultMs > effective.asyncMaxMs) {
      throw new Error(
        `Configuration Error: Invalid limits: asyncDefaultMs (${effective.asyncDefaultMs}) cannot exceed asyncMaxMs (${effective.asyncMaxMs}).`,
      );
    }
  }

  const delegate = config.delegate;
  let validatedDelegate: CoAgent8Config['delegate'];
  if (delegate !== undefined) {
    if (!delegate || typeof delegate !== 'object' || Array.isArray(delegate)) {
      throw new Error('Configuration Error: Invalid delegate: expected an object.');
    }
    const entries = Object.entries(delegate);
    for (const [key, entry] of entries) {
      if (key !== 'resultSection') {
        throw new Error(`Configuration Error: Invalid delegate.${key.slice(0, 40)}: expected only resultSection.`);
      }
      if (typeof entry !== 'boolean') {
        throw new Error('Configuration Error: Invalid delegate.resultSection: expected a boolean.');
      }
    }
    validatedDelegate = entries.length > 0 ? { resultSection: (delegate as { resultSection: boolean }).resultSection } : {};
  }

  const routing = config.routing;
  let strategy = DEFAULT_CONFIG.routing.strategy;
  let allowedBackends = [...DEFAULT_CONFIG.routing.allowedBackends];

  if (routing !== undefined && routing !== null) {
    if (typeof routing !== 'object' || Array.isArray(routing)) {
      throw new Error('Configuration Error: routing must be a valid object.');
    }
    const fields = routing as Record<string, unknown>;

    if (fields.strategy !== undefined) {
      if (typeof fields.strategy !== 'string' || !VALID_STRATEGIES.includes(fields.strategy as RoutingStrategy)) {
        throw new Error(`Configuration Error: Invalid routing strategy. Supported: ${VALID_STRATEGIES.join(', ')}`);
      }
      strategy = fields.strategy as RoutingStrategy;
    }

    if (fields.allowedBackends !== undefined) {
      if (!Array.isArray(fields.allowedBackends)) {
        throw new Error('Configuration Error: Invalid allowedBackends: expected an array of strings.');
      }
      for (const b of fields.allowedBackends) {
        if (typeof b !== 'string' || !['codex', 'claude', 'agy'].includes(b.toLowerCase())) {
          throw new Error(`Configuration Error: Invalid entry in allowedBackends: '${b}'. Supported: 'codex', 'claude', 'agy'.`);
        }
      }
      allowedBackends = fields.allowedBackends.map((b: string) => b.toLowerCase() as Exclude<BackendId, 'smart_quota'>);
    }
  }

  const backends: CoAgent8Config['backends'] = {};
  if (config.backends !== undefined && config.backends !== null) {
    if (typeof config.backends !== 'object' || Array.isArray(config.backends)) {
      throw new Error('Configuration Error: backends must be an object keyed by backend.');
    }
    for (const [id, value] of Object.entries(config.backends as Record<string, unknown>)) {
      if (!(PROVIDERS as readonly string[]).includes(id)) {
        throw new Error(`Configuration Error: Invalid backends entry '${id}'. Supported: ${PROVIDERS.join(', ')}.`);
      }
      if (!value || typeof value !== 'object' || Array.isArray(value)) {
        throw new Error(`Configuration Error: backends.${id} must be an object.`);
      }
      const { defaultModel, defaultEffort, executable, context7, skills } = value as Record<string, unknown>;
      if (defaultModel !== undefined && !isValidModelIdentifier(defaultModel)) {
        throw new Error(`Configuration Error: backends.${id}.defaultModel is not a valid model identifier.`);
      }
      if (defaultEffort !== undefined && !isReasoningEffort(defaultEffort)) {
        throw new Error(`Configuration Error: backends.${id}.defaultEffort must be one of ${REASONING_EFFORTS.join(', ')}.`);
      }
      if (executable !== undefined && !isValidExecutable(executable)) {
        throw new Error(
          `Configuration Error: backends.${id}.executable must be an absolute path, a path starting with ~/, or "vscode-extension".`,
        );
      }
      if (context7 !== undefined && id === 'agy') {
        throw new Error(
          'Configuration Error: backends.agy.context7 is not supported: CoAgent8 offers Context7 only in codex and claude turns.',
        );
      }
      if (context7 !== undefined && typeof context7 !== 'boolean') {
        throw new Error(`Configuration Error: backends.${id}.context7 must be true or false.`);
      }
      let selection: SkillSelection | undefined;
      if (skills !== undefined) {
        if (!skills || typeof skills !== 'object' || Array.isArray(skills))
          throw new Error(`Configuration Error: backends.${id}.skills must be an object.`);
        const fields = skills as Record<string, unknown>;
        if (Object.keys(fields).some(key => !['installed', 'disabled'].includes(key)))
          throw new Error(`Configuration Error: backends.${id}.skills has unknown fields.`);
        const valid = (list: unknown): list is string[] =>
          Array.isArray(list) &&
          list.length <= 64 &&
          list.every(name => typeof name === 'string' && COAGENT_SKILL_NAME.test(name)) &&
          new Set(list).size === list.length;
        const installed = fields.installed,
          disabled = fields.disabled;
        if (!valid(installed) || !valid(disabled) || disabled.some(name => !installed.includes(name)))
          throw new Error(`Configuration Error: backends.${id}.skills requires unique installed names and a disabled subset.`);
        selection = { installed: [...installed].sort(), disabled: [...disabled].sort() };
      }
      backends[id as ProviderId] = {
        ...(defaultModel === undefined ? {} : { defaultModel: defaultModel as string }),
        ...(defaultEffort === undefined ? {} : { defaultEffort: defaultEffort as ReasoningEffort }),
        ...(executable === undefined ? {} : { executable: executable as string }),
        ...(context7 === undefined ? {} : { context7 }),
        ...(selection === undefined ? {} : { skills: selection }),
      };
    }
  }

  const governance: GovernanceSettings = { ...DEFAULT_CONFIG.governance, models: { allow: [], ask: [], deny: [] } };
  if (config.governance !== undefined && config.governance !== null) {
    if (typeof config.governance !== 'object' || Array.isArray(config.governance)) {
      throw new Error('Configuration Error: governance must be an object.');
    }
    const fields = config.governance as Record<string, unknown>;
    if (fields.priceMultiplier !== undefined) {
      if (typeof fields.priceMultiplier !== 'number' || !Number.isFinite(fields.priceMultiplier) || fields.priceMultiplier <= 1) {
        throw new Error('Configuration Error: governance.priceMultiplier must be a number greater than 1.');
      }
      governance.priceMultiplier = fields.priceMultiplier;
    }
    if (fields.askAbovePrice !== undefined) {
      if (
        fields.askAbovePrice !== null &&
        (typeof fields.askAbovePrice !== 'number' || !Number.isFinite(fields.askAbovePrice) || fields.askAbovePrice < 0)
      ) {
        throw new Error('Configuration Error: governance.askAbovePrice must be a price in USD per million output tokens, or null.');
      }
      governance.askAbovePrice = fields.askAbovePrice;
    }
    if (fields.models !== undefined && fields.models !== null) {
      if (typeof fields.models !== 'object' || Array.isArray(fields.models)) {
        throw new Error('Configuration Error: governance.models must be an object with allow, ask and deny lists.');
      }
      const rules = fields.models as Record<string, unknown>;
      // A misspelt list would silently leave a model unrestricted, so it is rejected.
      const unknown = Object.keys(rules).filter(key => !(MODEL_RULES as readonly string[]).includes(key));
      if (unknown.length)
        throw new Error(`Configuration Error: governance.models has unknown lists (${unknown.join(', ')}); supported: allow, ask, deny.`);
      for (const rule of MODEL_RULES) {
        const value = rules[rule];
        if (value === undefined) continue;
        if (!Array.isArray(value) || value.length > MAX_GOVERNED_MODELS || !value.every(isValidModelIdentifier)) {
          throw new Error(
            `Configuration Error: governance.models.${rule} must be a list of at most ${MAX_GOVERNED_MODELS} model identifiers.`,
          );
        }
        governance.models[rule] = [...new Set(value)];
      }
    }
  }

  const validated: CoAgent8Config = {
    ...(schema === undefined ? {} : { $schema: schema }),
    schemaVersion,
    defaultBackend: defaultBackend as BackendId | null,
    ...(answerLanguage === undefined ? {} : { answerLanguage }),
    ...(hostExecution === undefined ? {} : { hostExecution }),
    ...(allowedChecks === undefined ? {} : { allowedChecks: allowedChecks as string[] }),
    ...(rootLimits === undefined ? {} : { rootLimits: rootLimits as Partial<RootLimits> }),
    ...(validatedLimits === undefined ? {} : { limits: validatedLimits }),
    ...(validatedDelegate === undefined ? {} : { delegate: validatedDelegate }),
    ...(review === undefined ? {} : { review: review as ReviewSettings }),
    ...(validatedProjects === undefined ? {} : { projects: validatedProjects }),
    routing: {
      strategy,
      allowedBackends,
    },
    backends,
    governance,
  };

  // A legacy `toolProfile` key is ignored: one tool list now serves every client.
  return validated;
}

function defaultConfig(): CoAgent8Config {
  return {
    ...DEFAULT_CONFIG,
    routing: { ...DEFAULT_CONFIG.routing, allowedBackends: [...DEFAULT_CONFIG.routing.allowedBackends] },
    backends: {},
    governance: { ...DEFAULT_CONFIG.governance, models: { allow: [], ask: [], deny: [] } },
  };
}

/**
 * Loads and validates the configuration file, or the defaults when there is none. Writes
 * start from this value, so VS Code settings are never copied into the file.
 * @throws `ToolError` (`POLICY_DENIED`) when the file exists but cannot be read, parsed or
 * validated: its routing policy (for example `allowedBackends`) cannot be applied, and
 * executing with the defaults instead could run a backend the user disabled.
 */
function loadFileConfig(configFile = getConfigFile()): CoAgent8Config {
  if (!fs.existsSync(configFile)) return defaultConfig();
  const unusable = (reason: string, cause: unknown) =>
    new ToolError(
      'POLICY_DENIED',
      `Configuration Error: ${reason} (${configFile}); fix or delete the file. Its routing policy cannot be applied until then.`,
      { cause },
    );
  let raw: string;
  try {
    raw = readBoundedFileSync(configFile);
  } catch (err) {
    throw unusable(`the file cannot be read: ${(err as Error).message}`, err);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw unusable('Malformed JSON in the configuration file', err);
  }
  try {
    return validateConfig(parsed);
  } catch (err) {
    throw unusable((err as Error).message.replace(/^Configuration Error:\s*/, ''), err);
  }
}

function collectSources(
  rawFile: Record<string, unknown> | null,
  editorSettings: Partial<Record<EditorSettingKey, unknown>>,
): Record<string, SettingSource> {
  const sources: Record<string, SettingSource> = {
    defaultBackend: 'default',
    answerLanguage: 'default',
    'routing.strategy': 'default',
    'routing.allowedBackends': 'default',
    'governance.priceMultiplier': 'default',
    'governance.askAbovePrice': 'default',
    'governance.models.allow': 'default',
    'governance.models.ask': 'default',
    'governance.models.deny': 'default',
  };

  if (rawFile) {
    if (rawFile.defaultBackend !== undefined) sources.defaultBackend = 'file';
    if (rawFile.answerLanguage !== undefined) sources.answerLanguage = 'file';
    if (rawFile.projects !== undefined) sources.projects = 'file';
    if (rawFile.routing && typeof rawFile.routing === 'object' && !Array.isArray(rawFile.routing)) {
      const r = rawFile.routing as Record<string, unknown>;
      if (r.strategy !== undefined) sources['routing.strategy'] = 'file';
      if (r.allowedBackends !== undefined) sources['routing.allowedBackends'] = 'file';
    }
    if (rawFile.backends && typeof rawFile.backends === 'object' && !Array.isArray(rawFile.backends)) {
      for (const [id, val] of Object.entries(rawFile.backends as Record<string, unknown>)) {
        if (val && typeof val === 'object' && !Array.isArray(val)) {
          const b = val as Record<string, unknown>;
          if (b.defaultModel !== undefined) sources[`backends.${id}.defaultModel`] = 'file';
          if (b.defaultEffort !== undefined) sources[`backends.${id}.defaultEffort`] = 'file';
          if (b.executable !== undefined) sources[`backends.${id}.executable`] = 'file';
          if (b.context7 !== undefined) sources[`backends.${id}.context7`] = 'file';
        }
      }
    }
    if (rawFile.governance && typeof rawFile.governance === 'object' && !Array.isArray(rawFile.governance)) {
      const g = rawFile.governance as Record<string, unknown>;
      if (g.priceMultiplier !== undefined) sources['governance.priceMultiplier'] = 'file';
      if (g.askAbovePrice !== undefined) sources['governance.askAbovePrice'] = 'file';
      const rules = g.models && typeof g.models === 'object' && !Array.isArray(g.models) ? (g.models as Record<string, unknown>) : {};
      for (const rule of MODEL_RULES) if (rules[rule] !== undefined) sources[`governance.models.${rule}`] = 'file';
    }
  }

  for (const key of Object.keys(editorSettings) as EditorSettingKey[]) {
    if (key.endsWith('.defaultModel') && editorSettings[key] === '') continue;
    if (key === 'defaultBackend') sources.defaultBackend = 'editor';
    else if (key === 'routing.strategy') sources['routing.strategy'] = 'editor';
    else if (key === 'routing.allowedBackends') sources['routing.allowedBackends'] = 'editor';
    else if (key === 'codex.defaultModel') sources['backends.codex.defaultModel'] = 'editor';
    else if (key === 'claude.defaultModel') sources['backends.claude.defaultModel'] = 'editor';
    else if (key === 'agy.defaultModel') sources['backends.agy.defaultModel'] = 'editor';
    else if (key === 'codex.context7') sources['backends.codex.context7'] = 'editor';
    else if (key === 'claude.context7') sources['backends.claude.context7'] = 'editor';
  }

  return sources;
}

function computeChangeIdentity(config: CoAgent8Config, provenance: ConfigProvenance): string {
  const payload = JSON.stringify({
    schemaVersion: config.schemaVersion,
    defaultBackend: config.defaultBackend,
    answerLanguage: config.answerLanguage,
    hostExecution: config.hostExecution,
    allowedChecks: config.allowedChecks,
    rootLimits: config.rootLimits,
    limits: config.limits,
    delegate: config.delegate,
    review: config.review,
    projects: config.projects,
    routing: config.routing,
    backends: config.backends,
    governance: config.governance,
    origin: provenance.configFileOrigin,
    overrides: provenance.editorOverridesApplied,
    existed: provenance.fileExisted,
  });
  return crypto.createHash('sha256').update(payload).digest('hex').slice(0, 16);
}

/**
 * Loads a point-in-time configuration snapshot combining the validated effective settings,
 * disk provenance, and deterministic non-secret change identity.
 *
 * @param configFile - Path to configuration file (defaults to `getConfigFile()`).
 * @returns Immutable request-local `ConfigSnapshot`.
 * @throws `ToolError` (`POLICY_DENIED`) when the file exists but cannot be read or validated.
 */
export function loadConfigSnapshot(configFile = getConfigFile()): ConfigSnapshot {
  const configFileOrigin = getConfigFileOrigin();
  const fileExisted = fs.existsSync(configFile);
  let fileStat: { mtimeMs: number; size: number } | undefined;
  let parsedRaw: Record<string, unknown> | null = null;
  let base: CoAgent8Config;

  if (fileExisted) {
    try {
      const stat = fs.statSync(configFile);
      fileStat = { mtimeMs: stat.mtimeMs, size: stat.size };
    } catch {
      // Best-effort stat
    }
    const unusable = (reason: string, cause: unknown) =>
      new ToolError(
        'POLICY_DENIED',
        `Configuration Error: ${reason} (${configFile}); fix or delete the file. Its routing policy cannot be applied until then.`,
        { cause },
      );
    let raw: string;
    try {
      raw = readBoundedFileSync(configFile);
    } catch (err) {
      throw unusable(`the file cannot be read: ${(err as Error).message}`, err);
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (err) {
      throw unusable('Malformed JSON in the configuration file', err);
    }
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      parsedRaw = parsed as Record<string, unknown>;
    }
    try {
      base = validateConfig(parsed);
    } catch (err) {
      throw unusable((err as Error).message.replace(/^Configuration Error:\s*/, ''), err);
    }
  } else {
    base = defaultConfig();
  }

  const unusableEditor = (reason: string, cause: unknown) =>
    new ToolError(
      'POLICY_DENIED',
      `Configuration Error: ${reason}; fix it in the VS Code user settings. Its routing policy cannot be applied until then.`,
      { cause },
    );
  let settings: Partial<Record<EditorSettingKey, unknown>>;
  try {
    settings = readEditorSettings();
  } catch (err) {
    throw unusableEditor((err as Error).message, err);
  }

  const editorOverridesApplied = Object.keys(settings) as EditorSettingKey[];
  const combined = structuredClone(base) as unknown as Record<string, unknown>;
  for (const [key, value] of Object.entries(settings) as [EditorSettingKey, unknown][]) {
    // Each setting is validated alone first, so the error names the one to fix.
    const single = structuredClone(base) as unknown as Record<string, unknown>;
    applyEditorSetting(single, key, value);
    try {
      validateConfig(single);
    } catch (err) {
      throw unusableEditor(`VS Code setting coagent8.${key}: ${(err as Error).message.replace(/^Configuration Error:\s*/, '')}`, err);
    }
    applyEditorSetting(combined, key, value);
  }
  let effective: CoAgent8Config;
  try {
    effective = validateConfig(combined);
  } catch (err) {
    throw unusableEditor(`VS Code settings coagent8.*: ${(err as Error).message.replace(/^Configuration Error:\s*/, '')}`, err);
  }

  const sources = collectSources(parsedRaw, settings);
  const provenance: ConfigProvenance = {
    configFile,
    configFileOrigin,
    fileExisted,
    ...(fileStat ? { fileStat } : {}),
    editorOverridesApplied,
    sources,
  };
  const changeIdentity = computeChangeIdentity(effective, provenance);

  const snapshot: ConfigSnapshot = {
    config: effective,
    provenance,
    changeIdentity,
  };
  configLoadObserver?.(snapshot);
  return snapshot;
}

let configLoadObserver: ((snapshot: ConfigSnapshot) => void) | null = null;

/** Sets an observer callback invoked whenever a configuration snapshot is loaded. */
export function setConfigLoadObserver(observer: ((snapshot: ConfigSnapshot) => void) | null): void {
  configLoadObserver = observer;
}

/**
 * Loads the effective configuration: the file, then the explicit VS Code user settings the
 * extension passed in `coagent8_EDITOR_SETTINGS`.
 * @throws `ToolError` (`POLICY_DENIED`) when the file or a setting is unusable; the message
 * names the file or the setting.
 */
export function loadConfig(): CoAgent8Config {
  return loadConfigSnapshot().config;
}

/**
 * Loads configuration snapshot for diagnostics: an unusable file yields defaults with error details.
 */
export function loadConfigSnapshotForDiagnostics(configFile = getConfigFile()): ConfigSnapshot {
  try {
    return loadConfigSnapshot(configFile);
  } catch (err) {
    if (err instanceof ToolError && err.message.startsWith('Configuration Error:')) {
      const configFileOrigin = getConfigFileOrigin();
      const fileExisted = fs.existsSync(configFile);
      const effective = defaultConfig();
      let editorSettings: Partial<Record<EditorSettingKey, unknown>> = {};
      try {
        editorSettings = readEditorSettings();
      } catch {
        /* ignore for fallback */
      }
      const editorOverridesAttempted = Object.keys(editorSettings) as EditorSettingKey[];
      const sources = collectSources(null, {});
      const provenance: ConfigProvenance = {
        configFile,
        configFileOrigin,
        fileExisted,
        editorOverridesApplied: [],
        ...(editorOverridesAttempted.length ? { editorOverridesAttempted } : {}),
        sources,
      };
      const changeIdentity = computeChangeIdentity(effective, provenance);
      const snapshot: ConfigSnapshot = {
        config: effective,
        provenance,
        changeIdentity,
        error: err.message,
      };
      configLoadObserver?.(snapshot);
      return snapshot;
    }
    throw err;
  }
}

/**
 * Loads the configuration for diagnostics: an unusable file yields the defaults and the
 * error, so doctor can still report the backends.
 */
export function loadConfigForDiagnostics(): { config: CoAgent8Config; error?: string } {
  const snapshot = loadConfigSnapshotForDiagnostics();
  return { config: snapshot.config, ...(snapshot.error ? { error: snapshot.error } : {}) };
}

/**
 * Replaces the configuration file through the shared atomic writer (`AUDIT-001-A07`), which
 * retries a transient Windows sharing failure and keeps the previous bytes on failure.
 * Callers hold the configuration lease.
 */
async function writeConfig(config: CoAgent8Config, configFile = getConfigFile()): Promise<void> {
  await atomicWrite(configFile, JSON.stringify(config, null, 2));
}

/**
 * Merges updates into the configuration file under its lease (`AUDIT-001-A05`), so a
 * concurrent writer's fields are read before this write and survive it.
 * @param updates - Top-level values; `routing`, `backends` and `governance` merge one level deep.
 * @returns The validated configuration that was written.
 * @throws When the configuration cannot be locked, read, validated or written.
 */
export async function saveConfig(updates: Partial<CoAgent8Config>): Promise<CoAgent8Config> {
  const file = getConfigFile();
  ensureConfigDir(file);
  return withFileLock(file, async () => {
    const current = loadFileConfig(file);
    const merged = validateConfig({
      ...current,
      ...updates,
      routing: {
        ...current.routing,
        ...(updates.routing || {}),
      },
      backends: { ...current.backends, ...(updates.backends || {}) },
      governance: { ...current.governance, ...(updates.governance || {}) },
    });
    await writeConfig(merged, file);
    return merged;
  });
}

const REMEMBER_ABORTED_MESSAGE = 'Request cancelled before recording remembered approval.';

/**
 * Adds a model the user approved with "remember" to `governance.models.allow` of the file.
 * @remarks A model the user also denies or always asks for stays so: `deny` and `ask` win.
 * @param model - Model identifier to remember.
 * @param options - Optional file lock options, read context, or cancellation signal.
 * @returns Whether the list changed.
 * @throws `ToolError` on invalid model identifier, cancellation, or expired budget.
 * @throws When the configuration cannot be locked, read, validated or written.
 */
export async function rememberApprovedModel(model: string, options?: FileLockOptions | BackendReadContext | AbortSignal): Promise<boolean> {
  if (!isValidModelIdentifier(model)) {
    throw new ToolError('INPUT_LIMIT', `Invalid model identifier: '${redactDiagnostic(model, 64)}'`);
  }
  ensureConfigDir();
  return withFileLock(
    getConfigFile(),
    async () => {
      if (isAbortSignal(options)) {
        if (options.aborted) {
          throw new ToolError('ABORTED', REMEMBER_ABORTED_MESSAGE);
        }
      } else if (options) {
        const nestedContext = 'context' in options ? options.context : undefined;
        const callerSignal = options.abortSignal ?? nestedContext?.abortSignal;
        const budget = options.budget ?? nestedContext?.budget;

        if (callerSignal?.aborted || budget?.isCallerAborted()) {
          throw new ToolError('ABORTED', REMEMBER_ABORTED_MESSAGE);
        }
        if (budget && (budget.isExecutionExpired() || budget.isTimedOut())) {
          throw new ToolError('TIMEOUT', 'Execution budget expired before recording remembered approval.');
        }
      }
      const file = getConfigFile();
      const current = loadFileConfig(file);
      const { models } = current.governance;
      if (models.allow.includes(model)) return false;
      await writeConfig(
        validateConfig({ ...current, governance: { ...current.governance, models: { ...models, allow: [...models.allow, model] } } }),
        file,
      );
      return true;
    },
    options,
  );
}

/**
 * Records a backend's default model in the file unless the file or a VS Code setting
 * already names one.
 * @param id - Backend.
 * @param model - The model to record.
 * @returns Whether the model was written.
 * @throws When the configuration cannot be locked, read, validated or written.
 */
export async function recordDefaultModel(id: ProviderId, model: string): Promise<boolean> {
  ensureConfigDir();
  return withFileLock(getConfigFile(), async () => {
    if (loadConfig().backends[id]?.defaultModel) return false;
    const current = loadFileConfig();
    await writeConfig(
      validateConfig({ ...current, backends: { ...current.backends, [id]: { ...current.backends[id], defaultModel: model } } }),
    );
    return true;
  });
}

/**
 * Sets a backend's default model, and optionally its default effort, in one write under the
 * configuration file's lease, replacing any earlier choice unless the user denies the model or
 * the model-effort pair.
 * @param id - Backend.
 * @param model - The model identifier (with its effort suffix when required).
 * @param file - The configuration file; the VS Code extension passes the one it gives the runtime.
 * @param options - `effort`, when present, sets (or with null removes) `backends.<id>.defaultEffort`
 * in the same write, applied to the file as it is under the lease (#294).
 * @throws `ToolError` (`INPUT_LIMIT`) on an unknown backend, invalid model identifier or effort.
 * @throws `ToolError` (`POLICY_DENIED`) when `model`, or `model` with `effort`, is on `governance.models.deny`,
 * checked under the lease.
 * @throws When the configuration cannot be locked, read, validated or written; nothing is written then.
 */
export async function setDefaultModel(
  id: ProviderId,
  model: string,
  file = getConfigFile(),
  options: { effort?: ReasoningEffort | null } = {},
): Promise<void> {
  if (!(PROVIDERS as readonly string[]).includes(id)) {
    throw new ToolError('INPUT_LIMIT', `Invalid backend '${redactDiagnostic(String(id), 32)}'. Supported: ${PROVIDERS.join(', ')}.`);
  }
  if (!isValidModelIdentifier(model)) {
    throw new ToolError('INPUT_LIMIT', `Invalid model identifier: '${redactDiagnostic(model, 64)}'`);
  }
  if ('effort' in options) assertEffortChoice(options.effort);
  ensureConfigDir(file);
  await withFileLock(file, async () => {
    const current = loadFileConfig(file);
    assertModelAllowed(current, model);
    if (options.effort) assertPairAllowed(current, model, options.effort);
    const settings = { ...current.backends[id], defaultModel: model };
    await writeConfig(
      validateConfig({
        ...current,
        backends: { ...current.backends, [id]: 'effort' in options ? withDefaultEffort(settings, options.effort ?? null) : settings },
      }),
      file,
    );
  });
}

/** Throws `POLICY_DENIED` when `governance.models.deny` names `model` itself (any effort). */
function assertModelAllowed(config: CoAgent8Config, model: string): void {
  if (config.governance.models.deny.some(listed => namesModelOrVariant(listed, model))) {
    throw new ToolError('POLICY_DENIED', `Model '${redactDiagnostic(model, 64)}' is denied by the user and cannot be set as the default.`);
  }
}

/**
 * Throws `POLICY_DENIED` when `governance.models.deny` names the variant `model` runs as with
 * `effort` passed beside it (`<model>-<effort>`), which a turn would refuse (#294).
 */
function assertPairAllowed(config: CoAgent8Config, model: string, effort: ReasoningEffort): void {
  if (config.governance.models.deny.some(listed => namesModelRun(listed, model, { effort }))) {
    throw new ToolError(
      'POLICY_DENIED',
      `Model '${redactDiagnostic(model, 64)}' with reasoning effort '${effort}' is denied by the user and cannot be set as the default.`,
    );
  }
}

/** Throws `INPUT_LIMIT` unless `effort` is null or an accepted effort name. */
function assertEffortChoice(effort: unknown): void {
  if (effort !== null && !isReasoningEffort(effort)) {
    throw new ToolError(
      'INPUT_LIMIT',
      `Invalid reasoning effort '${redactDiagnostic(String(effort), 32)}'. Supported: ${REASONING_EFFORTS.join(', ')}.`,
    );
  }
}

/** Returns `settings` with `defaultEffort` set to `effort`, or without it for null. */
function withDefaultEffort(settings: BackendSettings, effort: ReasoningEffort | null): BackendSettings {
  const { defaultEffort: _previous, ...rest } = settings;
  return effort === null ? rest : { ...rest, defaultEffort: effort };
}

/**
 * Sets or clears a backend's default reasoning effort in the configuration file under its lease.
 * @param id - Backend.
 * @param effort - One of {@link REASONING_EFFORTS}, or null to remove `backends.<id>.defaultEffort`
 * so that the CLI's own default applies again.
 * @param file - The configuration file; the VS Code extension passes the one it gives the runtime.
 * @param options - `model`: refuse the write when `governance.models.deny` names that model, or
 * that model with `effort`, checked under the lease. `skipIfUnchanged`: skip writing the file when
 * the effort stored under the lease already equals `effort` (still running deny checks and
 * `afterWrite`). `afterWrite`: run after the file step while the lease is still held (the VS Code
 * extension writes its default model setting there, so another window's Set as Default waits for
 * both writes); when it fails, any written effort stays and its error is thrown.
 * @returns The effort stored before (null for none) and whether the file was written.
 * @throws `ToolError` (`INPUT_LIMIT`) on an unknown backend or effort; `POLICY_DENIED` for a denied model or pair.
 * @throws When the configuration cannot be locked, read, validated or written.
 */
export async function setDefaultEffort(
  id: ProviderId,
  effort: ReasoningEffort | null,
  file = getConfigFile(),
  options: { model?: string; skipIfUnchanged?: boolean; afterWrite?: (result: { wrote: boolean }) => Promise<void> } = {},
): Promise<{ previous: ReasoningEffort | null; wrote: boolean }> {
  if (!(PROVIDERS as readonly string[]).includes(id)) {
    throw new ToolError('INPUT_LIMIT', `Invalid backend '${redactDiagnostic(String(id), 32)}'. Supported: ${PROVIDERS.join(', ')}.`);
  }
  assertEffortChoice(effort);
  ensureConfigDir(file);
  return withFileLock(file, async () => {
    const current = loadFileConfig(file);
    const previous = current.backends[id]?.defaultEffort ?? null;
    if (options.model) assertModelAllowed(current, options.model);
    if (options.model && effort) assertPairAllowed(current, options.model, effort);
    const wrote = !(options.skipIfUnchanged && previous === effort);
    if (wrote) {
      const settings = withDefaultEffort(current.backends[id] ?? {}, effort);
      await writeConfig(validateConfig({ ...current, backends: { ...current.backends, [id]: settings } }), file);
    }
    await options.afterWrite?.({ wrote });
    return { previous, wrote };
  });
}

/**
 * Runs `write` under the configuration lease after rechecking that `governance.models.deny`
 * does not name `model`, without changing the file. The VS Code extension writes its default
 * model setting this way, so Set as Default in another window waits for it.
 * @param model - The model about to be set as a default.
 * @param file - The configuration file whose lease and deny list apply.
 * @param write - The write to run while the lease is held.
 * @param unlocked - Runs instead of `write` when the lock file cannot be created, with that
 * error; it does its own deny check. Without it, `write` runs.
 * @remarks When the lock file cannot be created (`EACCES`, `EPERM`, `EROFS`: a read-only
 * configuration directory), the write runs without the lease, as before it.
 * @throws `ToolError` (`POLICY_DENIED`) for a denied model; otherwise what `write` throws, or
 * when the configuration cannot be locked (other than an uncreatable lock file) or read.
 */
export async function withDefaultModelLease(
  model: string,
  file: string,
  write: () => Promise<void>,
  unlocked?: (cause: unknown) => Promise<void>,
): Promise<void> {
  let entered = false;
  try {
    ensureConfigDir(file);
    await withFileLock(file, async () => {
      entered = true;
      assertModelAllowed(loadFileConfig(file), model);
      await write();
    });
  } catch (error) {
    // A lock file that cannot be created (read-only config directory) must not block a setting
    // that lives in VS Code: write it as before the lease, after the caller's deny check.
    // Other failures, such as another window holding the lease past the timeout, still fail.
    if (entered || !isUnwritableConfigError(error)) throw error;
    await (unlocked ? unlocked(error) : write());
  }
}

/** File system errors of a lock file or configuration file that cannot be created. */
const UNWRITABLE_CONFIG_CODES = ['EACCES', 'EPERM', 'EROFS'];

/**
 * Returns whether `error` says the configuration directory cannot be written (`EACCES`,
 * `EPERM`, `EROFS`), for example when its lock file cannot be created.
 */
export function isUnwritableConfigError(error: unknown): boolean {
  return UNWRITABLE_CONFIG_CODES.includes((error as NodeJS.ErrnoException | undefined)?.code ?? '');
}

/**
 * Reads `backends.<id>.defaultEffort` from one configuration file.
 * @returns The configured effort, or undefined when the CLI's own default applies.
 * @throws `ToolError` (`POLICY_DENIED`) when the file is unusable.
 */
export function readDefaultEffort(id: ProviderId, file = getConfigFile()): ReasoningEffort | undefined {
  return loadFileConfig(file).backends[id]?.defaultEffort;
}

/**
 * Reads `backends.<id>.executable` from one configuration file, without VS Code settings.
 * @throws `ToolError` (`POLICY_DENIED`) when the file is unusable.
 */
export function readBackendExecutable(id: ProviderId, file = getConfigFile()): string | undefined {
  return loadFileConfig(file).backends[id]?.executable;
}

/** Reads the explicit package selection without editor overrides. */
export function readBackendSkills(id: ProviderId, file = getConfigFile()): SkillSelection | undefined {
  return loadFileConfig(file).backends[id]?.skills;
}

/** Persists a desired package selection under the configuration lease, retaining other settings. */
export async function setBackendSkills(
  id: ProviderId,
  skills: SkillSelection,
  file = getConfigFile(),
  expectedSnapshot?: string | null,
): Promise<void> {
  ensureConfigDir(file);
  await withFileLock(file, async () => {
    if (expectedSnapshot !== undefined) {
      let snapshot: string | null;
      try {
        snapshot = readBoundedFileSync(file);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        snapshot = null;
      }
      if (snapshot !== expectedSnapshot) throw new Error('Skill configuration changed concurrently; inspect a fresh preview.');
    }
    const current = loadFileConfig(file);
    await writeConfig(validateConfig({ ...current, backends: { ...current.backends, [id]: { ...current.backends[id], skills } } }), file);
  });
}

/**
 * Records the CLI a backend runs, unless the file already names one; the user may change it
 * at any time afterwards.
 * @param file - The configuration file; the VS Code extension passes the one it gives the runtime.
 * @returns Whether the value was written.
 * @throws When the configuration cannot be locked, read, validated or written.
 */
export async function recordBackendExecutable(id: ProviderId, executable: string, file = getConfigFile()): Promise<boolean> {
  ensureConfigDir(file);
  return withFileLock(file, async () => {
    const current = loadFileConfig(file);
    if (current.backends[id]?.executable) return false;
    await writeConfig(
      validateConfig({ ...current, backends: { ...current.backends, [id]: { ...current.backends[id], executable } } }),
      file,
    );
    return true;
  });
}

/**
 * Sets the CLI a backend runs, replacing any earlier choice; undefined restores automatic discovery.
 * @param file - The configuration file; the VS Code extension passes the one it gives the runtime.
 * @throws When the configuration cannot be locked, read, validated or written.
 */
export async function setBackendExecutable(id: ProviderId, executable: string | undefined, file = getConfigFile()): Promise<void> {
  ensureConfigDir(file);
  await withFileLock(file, async () => {
    const current = loadFileConfig(file);
    const { executable: _previous, ...rest } = current.backends[id] ?? {};
    await writeConfig(
      validateConfig({ ...current, backends: { ...current.backends, [id]: executable === undefined ? rest : { ...rest, executable } } }),
      file,
    );
  });
}

/** Reads the governance settings of one configuration file, without VS Code settings. */
export function readGovernance(file = getConfigFile()): GovernanceSettings {
  return loadFileConfig(file).governance;
}

/**
 * Sets the user's rule for one model under the configuration lease: it is removed from the
 * other lists, so exactly one rule, or none, applies to it.
 * @param rule - `allow`, `ask` or `deny`; null leaves the model to the price rules.
 * @param file - The configuration file; the VS Code extension passes the one it gives the runtime.
 * @throws `ToolError` (`INPUT_LIMIT`) on an invalid model identifier; otherwise when the
 * configuration cannot be locked, read, validated or written.
 */
export async function setModelRule(model: string, rule: keyof ModelRules | null, file = getConfigFile()): Promise<void> {
  if (!isValidModelIdentifier(model)) throw new ToolError('INPUT_LIMIT', `Invalid model identifier: '${redactDiagnostic(model, 64)}'`);
  ensureConfigDir(file);
  await withFileLock(file, async () => {
    const current = loadFileConfig(file);
    const models = Object.fromEntries(
      MODEL_RULES.map(name => {
        const others = current.governance.models[name].filter(listed => listed !== model);
        return [name, name === rule ? [...others, model] : others];
      }),
    ) as unknown as ModelRules;
    await writeConfig(validateConfig({ ...current, governance: { ...current.governance, models } }), file);
  });
}

/**
 * Sets the price rules under the configuration lease; an omitted field keeps its value.
 * @param rules - `askAbovePrice` in USD per million output tokens, null disabling it;
 * `priceMultiplier` above 1.
 * @throws When a value is invalid or the configuration cannot be locked, read or written.
 */
export async function setPriceRules(
  rules: { askAbovePrice?: number | null; priceMultiplier?: number },
  file = getConfigFile(),
): Promise<void> {
  ensureConfigDir(file);
  await withFileLock(file, async () => {
    const current = loadFileConfig(file);
    await writeConfig(validateConfig({ ...current, governance: { ...current.governance, ...rules } }), file);
  });
}

/**
 * Sets `defaultBackend` in the configuration file under its lease.
 * @throws `ToolError` (`INPUT_LIMIT`) for an unknown backend; otherwise as {@link saveConfig}.
 */
export async function setDefaultBackend(backend: unknown): Promise<CoAgent8Config> {
  if (typeof backend !== 'string' || !VALID_BACKENDS.includes(backend.toLowerCase() as BackendId)) {
    throw new ToolError('INPUT_LIMIT', `Validation Error: backend must be one of: ${VALID_BACKENDS.join(', ')}. Received: '${backend}'`);
  }
  return saveConfig({ defaultBackend: backend.toLowerCase() as BackendId });
}

/**
 * Returns the effective turn timeout and event-stream line limits, merging `config.limits` onto the built-in defaults.
 * @param config - Loaded configuration (defaults to {@link loadConfig}).
 */
export function resolveExecutionLimits(config: Pick<CoAgent8Config, 'limits'> = loadConfig()): ExecutionLimits {
  return { ...DEFAULT_EXECUTION_LIMITS, ...config.limits };
}

/**
 * Returns the effective event-stream line limit in UTF-8 bytes from `config.limits.maxEventLineMiB`,
 * or `null` when the configured bound is turned off (`#341`).
 * @param config - Loaded configuration (defaults to {@link loadConfig}).
 */
export function resolveEventLineLimitBytes(config: Pick<CoAgent8Config, 'limits'> = loadConfig()): number | null {
  const { maxEventLineMiB } = resolveExecutionLimits(config);
  return maxEventLineMiB === null ? null : maxEventLineMiB * 1024 * 1024;
}

/**
 * Resolves and bounds `timeout_ms` for the given execution mode.
 * @param mode - `'sync'` or `'async'`.
 * @param timeoutMs - Caller-supplied `timeout_ms` value, or `undefined` for the mode default.
 * @param limits - Configured limit overrides; defaults to {@link DEFAULT_EXECUTION_LIMITS}.
 * @returns Effective turn timeout in milliseconds.
 * @throws `ToolError` (`INPUT_LIMIT`) when `timeoutMs` exceeds the configured cap for `mode`.
 */
export function resolveTurnTimeout(mode: 'sync' | 'async', timeoutMs: unknown, limits?: Partial<ExecutionLimits>): number {
  const effective = { ...DEFAULT_EXECUTION_LIMITS, ...limits };
  const defaultMs = mode === 'async' ? effective.asyncDefaultMs : effective.syncDefaultMs;
  const maxMs = mode === 'async' ? effective.asyncMaxMs : effective.syncMaxMs;
  if (timeoutMs === undefined) return defaultMs;
  if (typeof timeoutMs === 'number' && Number.isFinite(timeoutMs)) {
    if (timeoutMs > maxMs) {
      throw new ToolError('INPUT_LIMIT', `timeout_ms (${timeoutMs} ms) exceeds the ${mode} limit of ${maxMs} ms.`);
    }
    return timeoutMs;
  }
  return defaultMs;
}
