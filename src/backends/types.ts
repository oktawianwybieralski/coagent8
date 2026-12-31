/**
 * Adapter-local types and contracts for backend CLI adapters.
 * Shared execution, model catalog, and quota contracts are defined in `src/contracts/`.
 *
 * @packageDocumentation
 */

import type {
  AdapterEvent,
  ExecutionResult,
  TerminalExecutionResult,
  ExecutionOptions as SharedExecutionOptions,
  BackendReadContext,
  ModelCatalog,
  ProbeError,
} from '../contracts/index.js';

// Re-export shared contracts for consumers
export type {
  ExecutionResult,
  TerminalExecutionResult,
  BackendReadContext,
  CatalogModel,
  ModelCatalog,
  ProbeError,
  QuotaStatus,
  BackendQuota,
  QuotaReport,
  QuotaCacheRecord,
} from '../contracts/index.js';

export type ReadContext = BackendReadContext;

/** Options of one adapter turn: the shared execution options plus controller-resolved defaults. */
export interface ExecutionOptions extends SharedExecutionOptions {
  /**
   * `backends.<id>.defaultEffort` of the CoAgent8 configuration (#294), passed only when the
   * call and its session name no `reasoningEffort` and the model accepts it. An adapter uses it
   * ahead of the CLI's own default; an explicit `reasoningEffort` wins.
   */
  defaultReasoningEffort?: string;
  /**
   * Resolved byte limit for a single line of the backend turn's event stream, from
   * `limits.maxEventLineMiB` of the controller's configuration snapshot (#341). `null` turns
   * the configured bound off (Node.js string length limits still apply); `undefined` falls
   * back to `MAX_EVENT_LINE_BYTES`.
   */
  maxEventLineBytes?: number | null;
  /**
   * The version the backend's probe read from the CLI, so an adapter can choose arguments
   * without another launch. Absent when no probe read it.
   */
  cliVersion?: string;
  /**
   * `backends.<id>.context7` of the CoAgent8 configuration (#227): the turn gets Context7 as its only
   * MCP server. Comes from the user's configuration alone, never from a request.
   */
  context7?: boolean;
}

export { DEFAULT_PROBE_TIMEOUT_MS, DEFAULT_PROBE_RETRY_TIMEOUT_MS, DEFAULT_MODEL_LIST_TIMEOUT_MS } from '../contracts/index.js';

export interface AdapterProbeResult {
  /** Unique adapter identifier (e.g. 'codex', 'claude', 'agy'). */
  id?: string;
  /** Human-readable adapter display name. */
  name?: string;
  /** Whether the CLI binary was detected on the host system. */
  installed: boolean;
  /**
   * Transient failure on a resolved CLI executable whose `--version` probe timed out or exited
   * abnormally (`#254`, `#263`). Absent when installed or genuinely not found.
   */
  probeError?: ProbeError;
  /** Timeout in milliseconds of the final `--version` probe attempt when `probeError` is set. */
  probeTimeoutMs?: number;
  /** Resolved binary path or command name. */
  command?: string;
  /** Detected CLI version string. */
  version?: string;
  /** Filesystem path to CLI executable. */
  path?: string;
  /**
   * Adapter-specific configuration metadata; `defaultModel` only when the CLI's own
   * configuration names one (Codex `config.toml`).
   */
  config?: { defaultModel?: string; defaultReasoningEffort?: string };
  /** Path to local CLI configuration directory or file. */
  configPath?: string;
  /** Probe-known identifiers or aliases; not necessarily a complete native catalog. */
  availableModels?: string[];
  /** Probe-known efforts, such as low, medium, high and xhigh; model catalogs may narrow them. */
  supportedReasoningEfforts?: string[];
  /** Adapter-reported auth evidence; authenticated can be inferred and does not prove a model turn. */
  authStatus?: string;
  /** Authentication method in use (e.g. 'chatgpt', 'api_key', 'oauth'). */
  authMethod?: string;
  /** Logged-in username or profile identifier. */
  activeAccount?: string;
  /** Alternative account identifier alias. */
  account?: string;
  /** Guidance command for signing in if unauthenticated. */
  loginHint?: string;
  executionSupported?: boolean;
  /** What the adapter's integration with the CLI supports; fixed by the adapter, not measured by the probe. */
  capabilities?: { resume: boolean; streaming: boolean; reasoningEffort: boolean };
  modelSource?: string;
  authEvidence?: string[];
  quota?: {
    measured: boolean;
    headroomPercent?: number | null;
    usedPercent?: number | null;
    resetsAt?: string | null;
    window?: string;
    buckets?: Array<{ id: string; name: string; window: string; remainingFraction: number; resetTime: string }>;
  };
}

/**
 * Unified contract implemented by all CLI backend adapters.
 */
export interface CliAdapter {
  /** Unique backend identifier. */
  id: string;
  /** Human-readable backend name. */
  name: string;
  /**
   * The CLI drops an effort suffix of the model and runs the variant of a separately passed
   * effort (agy), so the user's model rules see that variant (`EffortRun` in contracts/models.ts).
   */
  effortReplacesModelSuffix?: boolean;
  /**
   * The CLI binds native session IDs to the working directory (for example Claude Code `--resume`),
   * so continuing a review session in a different snapshot directory requires starting a fresh
   * native session rather than passing the earlier `threadId`.
   */
  nativeSessionBoundToCwd?: boolean;
  /**
   * How the backend receives non-empty project profile instructions on a fresh native thread (#335):
   * `'native'` (Claude Code `--append-system-prompt-file`) or `'prompt'` (default, Codex and
   * agy: prepended to the task text; `codex-cli 0.180.0-alpha.5` let `thread/start` developer
   * instructions outrank a later replacement, probe of 2026-12-23). Resumed threads get missing,
   * changed or cleared instructions before the task text (`planProjectInstructions`), and Claude
   * Code gets the non-empty current ones through the file as well (#363).
   */
  projectInstructionsDelivery?: 'native' | 'prompt';
  /** Probes the environment to verify CLI presence, version, and auth status. */
  probe(context?: BackendReadContext): Promise<AdapterProbeResult>;
  /**
   * Asks the CLI, without a model turn, which concrete model it runs for a requested name, or
   * without one, for CLIs that resolve names themselves (Claude Code aliases, its account
   * default). The controller passes the answer to `execute`, so consent and the turn name
   * the same model. Undefined when the CLI cannot say.
   */
  observeModel?(requested?: string, probe?: AdapterProbeResult, context?: BackendReadContext): Promise<string | undefined>;
  /**
   * Executes a prompt in a CLI process on the host without a sandbox (#211). `options.model` is
   * the model the controller selected; an adapter refuses a turn without one rather than let the CLI choose.
   */
  execute(prompt: string, options?: ExecutionOptions): Promise<TerminalExecutionResult>;
  /**
   * Reads measured native quota without a model call, for adapters whose probe does not include it.
   * Called by native quota diagnostics; ordinary routing reuses cached measurements.
   * Never called by `execute`.
   */
  inspectQuota?(probe?: AdapterProbeResult, context?: BackendReadContext): Promise<AdapterProbeResult['quota']>;
  /**
   * Reads the models the installed CLI offers, without a model call. Called when a turn
   * selects or checks a model, and by doctor; undefined when the CLI cannot say.
   * @param probe - The current probe, for the version and executable it found.
   */
  listModels?(probe?: AdapterProbeResult, context?: BackendReadContext): Promise<ModelCatalog | undefined>;
  /**
   * Reads, without a model call, the MCP servers and plugins of the user's CLI configuration
   * that its turns offer the model and the adapter cannot disable (`CUR-002`). Called only
   * by doctor; undefined when the CLI cannot say.
   */
  inheritedTools?(context?: BackendReadContext): Promise<InheritedTools | undefined>;
  /**
   * Reads, without a model call, whether the CLI's effective configuration for this process's
   * directory turns web search off (Codex, #227). Called only by doctor; undefined when the CLI
   * cannot say.
   */
  webSearchSetting?(context?: BackendReadContext): Promise<WebSearchSetting | undefined>;
}

/** Whether the effective configuration leaves a turn's web search on. */
export type WebSearchSetting = 'enabled' | 'disabled';

/** Tools a backend's turns inherit from the user's CLI configuration. */
export interface InheritedTools {
  /** Enabled MCP servers. */
  mcpServers: string[];
  /** Enabled plugins, which can bring further MCP servers and hooks. */
  plugins: string[];
}
