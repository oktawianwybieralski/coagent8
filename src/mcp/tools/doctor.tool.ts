import { DOCTOR_SUMMARY_MAX_BYTES, formatDoctorSummary, formatModelSummary, runDoctor, runModelReport } from '../../diagnostics/doctor.js';
import { CANONICAL_TOOL_NAMES } from '../constants.js';
import { redactDiagnostic } from '../../security/redaction.js';
import { PROVIDERS, type ProviderId } from '../../contracts/index.js';
import { loadConfig } from '../../config.js';

export const doctorToolDefinition = {
  name: CANONICAL_TOOL_NAMES.DOCTOR,
  description: 'Models per backend: efforts, output prices, approval need; or backend health.',
  inputSchema: {
    type: 'object',
    properties: {
      backend: { type: 'string', enum: ['codex', 'claude', 'agy'] },
      scope: { type: 'string', enum: ['models', 'health'], description: 'models (default, cached); health: install, sign-in, quota.' },
      // The enum says it: a summary by default, or the same report as JSON.
      detail: { type: 'string', enum: ['summary', 'full'] },
    },
  },
};

/** Redacts every string of a JSON value; the structure stays valid because no text is cut across fields. */
function redactStrings(value: unknown): unknown {
  if (typeof value === 'string') return redactDiagnostic(value, 2048);
  if (Array.isArray(value)) return value.map(redactStrings);
  if (value !== null && typeof value === 'object')
    return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, redactStrings(entry)]));
  return value;
}

/** One configured `backends.<id>.defaultEffort` (#294) as doctor reports it. */
export interface ConfiguredEffortEntry {
  effort: string;
  /** False for agy, whose models carry the effort in their name. */
  used: boolean;
}

/** The configured default efforts by backend, read once per doctor call. */
export type ConfiguredEfforts = Partial<Record<ProviderId, ConfiguredEffortEntry>>;

/**
 * Reads each configured `backends.<id>.defaultEffort` (#294).
 * @param backend - Only this backend, when given.
 * @returns The efforts by backend; empty when none is set or the configuration cannot be read
 * (doctor reports an unusable configuration itself).
 */
export function readConfiguredEfforts(backend?: ProviderId): ConfiguredEfforts {
  let backends: ReturnType<typeof loadConfig>['backends'];
  try {
    backends = loadConfig().backends;
  } catch {
    return {};
  }
  const result: ConfiguredEfforts = {};
  for (const id of PROVIDERS) {
    const effort = backends[id]?.defaultEffort;
    if (effort && (!backend || id === backend)) result[id] = { effort, used: id !== 'agy' };
  }
  return result;
}

/**
 * One summary line naming the configured default efforts, or an empty string when there are none.
 * @param efforts - What {@link readConfiguredEfforts} returned for this report.
 */
export function formatConfiguredEfforts(efforts: ConfiguredEfforts): string {
  const shown = (Object.entries(efforts) as [ProviderId, ConfiguredEffortEntry][]).map(([id, entry]) =>
    entry.used ? `${id} ${entry.effort}` : `${id} ${entry.effort} (not used: agy models carry the effort in their name)`,
  );
  return shown.length
    ? `Configured default effort (used when a call names no reasoning_effort and the model accepts it): ${shown.join(', ')}`
    : '';
}

/**
 * The model view by default (`scope: "models"`, cached); `scope: "health"` runs the full
 * diagnosis. Summary text by default; `detail: "full"` returns the report as compact JSON and
 * structured content. Both carry the configured default efforts from one read (`configuredEfforts`).
 */
export async function handleDoctor(args: { backend?: string; detail?: string; scope?: string } = {}, signal?: AbortSignal) {
  const backend = args.backend as ProviderId | undefined;
  const report = args.scope === 'health' ? await runDoctor({ backend, signal }) : await runModelReport({ backend, signal });
  const configuredEfforts = readConfiguredEfforts(backend);
  if (args.detail !== 'full') {
    const efforts = formatConfiguredEfforts(configuredEfforts);
    const base = 'scope' in report ? formatModelSummary(report) : formatDoctorSummary(report);
    const summary = efforts ? [base, efforts].join('\n') : base;
    return { content: [{ type: 'text', text: redactDiagnostic(summary, DOCTOR_SUMMARY_MAX_BYTES) }] };
  }
  const structuredContent = redactStrings({ ...report, configuredEfforts }) as Record<string, unknown>;
  return { content: [{ type: 'text', text: JSON.stringify(structuredContent) }], structuredContent };
}
