/**
 * The configured default reasoning effort of a backend (`backends.<id>.defaultEffort`, #294).
 *
 * @remarks
 * A turn without an explicit `reasoning_effort` runs with the effort the user configured for its
 * backend, ahead of the CLI's own default (Codex `model_reasoning_effort`, Claude Code's own).
 * A configured effort is used only when the CLI's model catalog lists the model with that
 * effort; otherwise it is left out with a warning, so the turn runs with the CLI's default as
 * before rather than failing. The effort is resolved before the user's model rules and consent
 * see the turn, so they govern it like an explicit one. agy is not affected: its models carry the effort in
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
 * @returns The effort to pass, or a warning when the catalog does not establish that the model accepts it.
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
  // Only a catalog entry establishes that the model takes the effort; without one the CLI's
  // default applies, so an effort the model may not support never reaches the CLI.
  const found = catalog && model ? findCatalogEntry(catalog, model) : undefined;
  if (!found) {
    return {
      warning: catalog
        ? `backends.${backend}.defaultEffort '${effort}' is not used: ${backend} does not list ${model}, so its efforts are unknown; the CLI's default effort applies.`
        : `backends.${backend}.defaultEffort '${effort}' is not used: ${backend}'s model list could not be read, so it is unknown whether ${model} accepts it; the CLI's default effort applies.`,
    };
  }
  if (found.entry.efforts.includes(effort)) return { effort };
  return {
    warning: found.entry.efforts.length
      ? `backends.${backend}.defaultEffort '${effort}' is not accepted by ${found.entry.id} (${found.entry.efforts.join(', ')}); the CLI's default effort applies.`
      : `backends.${backend}.defaultEffort '${effort}' is not used: ${found.entry.id} takes no reasoning effort.`,
  };
}
