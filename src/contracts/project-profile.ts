/**
 * Shared project profile configuration, validation, and runtime contracts (#335).
 *
 * @packageDocumentation
 */

/** Maximum number of configured projects in `config.json`. */
export const MAX_PROJECTS = 64;

/** Maximum length of a configured `projects[].root` path. */
export const MAX_PROJECT_ROOT_LENGTH = 1024;

/** Maximum length of a configured `projects[].ref` Git ref. */
export const MAX_PROJECT_REF_LENGTH = 256;

/** One user-configured repository entry in `config.json` (`projects[]`). */
export interface ProjectConfig {
  /** Absolute path or `~/` path of the repository (or one of its worktrees). */
  readonly root: string;
  /** Git ref (for example `origin/develop`) whose commit supplies `.agents/coagent8.json`. */
  readonly ref: string;
}

/** Validated Claude Code settings subset allowed from a project profile (`hooks` and `attribution` only). */
export interface ProjectClaudeSettings {
  readonly hooks?: Record<string, unknown>;
  readonly attribution?: Record<string, string>;
}

/** Immutable resolved and materialized project profile passed to execution and backends. */
export interface ResolvedProjectProfile {
  readonly root: string;
  readonly ref: string;
  readonly commonDir: string;
  readonly commit: string;
  readonly shortCommit: string;
  readonly contentHash: string;
  readonly instructionsText: string;
  readonly instructionsFile: string;
  readonly filesDir: string;
  readonly claudeSettings?: ProjectClaudeSettings;
  readonly claudeSettingsFile?: string;
}

/** Short project profile identity attached to an execution result for footer rendering. */
export interface ProjectProfileSummary {
  readonly root: string;
  readonly ref: string;
  readonly commit: string;
  readonly shortCommit: string;
}

/** Diagnostic status of one configured project reported by `doctor`. */
export interface DoctorProjectStatus {
  readonly root: string;
  readonly ref: string;
  readonly status: 'ready' | 'error';
  readonly commit?: string;
  readonly shortCommit?: string;
  readonly error?: string;
}

/** Returns whether `value` is a safe Git ref string without range syntax or shell characters. */
export function isValidProjectRef(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const clean = value.trim();
  if (!clean || clean.length > MAX_PROJECT_REF_LENGTH || clean.startsWith('-') || clean.includes('..')) return false;
  return !/[\s;`$|<>&"'\0]/.test(clean);
}
