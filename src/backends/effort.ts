/**
 * The configured default reasoning effort of a backend (`backends.<id>.defaultEffort`, #294).
 *
 * @remarks
 * A turn without an explicit `reasoning_effort` runs with the effort the user configured for its
 * backend, ahead of the CLI's own default (Codex `model_reasoning_effort`, Claude Code's own).
 * A configured effort the model does not accept is left out, so the turn runs with the CLI's
 * default as before rather than failing. agy is not affected: its models carry the effort in
 * their name, chosen with the default model.
 *
 * @packageDocumentation
 */
import type { ModelCatalog } from '../contracts/models.js';
import { findCatalogEntry } from '../models/catalog.js';

/** What applies to a turn of the configured default effort. */
export interface ConfiguredEffort {
  /** The effort to pass as the adapter's `defaultReasoningEffort`; undefined when none applies. */
  effort?: string;
  /** Why a configured effort is not used, for the turn's warnings. */
  warning?: string;
}

/**
 * Decides whether a backend's configured default effort applies to a turn.
 * @param backend - Backend id, used in the warning.
 * @param configured - `backends.<id>.defaultEffort`, if set.
 * @param explicit - The turn's `reasoning_effort` (from the call or its session), if any; it wins.
 * @param model - The model the turn runs.
 * @param catalog - The CLI's model catalog, or undefined when it could not be read.
 * @param replacesSuffix - The CLI carries the effort in the model's name (agy): nothing applies.
 * @returns The effort to pass, or a warning when the model does not accept the configured one.
 */
export function resolveConfiguredEffort(
  backend: string,
  configured: string | undefined,
  explicit: string | undefined,
  model: string | undefined,
  catalog: ModelCatalog | undefined,
  replacesSuffix = false,
): ConfiguredEffort {
  if (!configured || explicit !== undefined || replacesSuffix) return {};
  const effort = configured.toLowerCase();
  // Without a catalog, or for a name the CLI resolves itself, the adapter decides.
  const found = catalog && model ? findCatalogEntry(catalog, model) : undefined;
  if (!found || found.entry.efforts.includes(effort)) return { effort };
  return {
    warning: found.entry.efforts.length
      ? `backends.${backend}.defaultEffort '${effort}' is not accepted by ${found.entry.id} (${found.entry.efforts.join(', ')}); the CLI's default effort applies.`
      : `backends.${backend}.defaultEffort '${effort}' is not used: ${found.entry.id} takes no reasoning effort.`,
  };
}
