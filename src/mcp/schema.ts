/**
 * Input parameters shared by the execution tools, defined once.
 *
 * @remarks
 * Clients that load tool definitions upfront send them with every request, so each
 * description says only what a calling model needs to choose a value on the first
 * attempt: what the value means, an example and where the accepted values are listed
 * (`CONTEXT-001`; the owner's use cases showed models guessing `luna` and an agy model
 * without its effort). Consent for a top-tier model is not a parameter: the server asks
 * the user (AUD-P1-7). The `model` description tells the caller to check with the user
 * before a model doctor tags `ask`, so the form is expected and a cheaper model can be
 * chosen first, and not to call one tagged `deny` (calling agents learned of the approval
 * only from the refusal, 2026-10-11). A user's price limit is a parameter (`AX-002`): the user's
 * constraint, not consent, and a reason to select a model that descriptions otherwise
 * leave unset (`AX-006`). Model-visible definitions stay within 7,700 bytes (owner
 * decision of 2026-10-21 for `delegate`; 5,900 bytes on 2026-10-11 for the approval notice;
 * 5,800 bytes on 2026-10-10 for actionable issue telemetry instructions).
 *
 * @packageDocumentation
 */

import type { TaskRole } from '../contracts/execution.js';
import { REASONING_EFFORTS } from '../contracts/models.js';

export { REASONING_EFFORTS };

export const WORKSPACE_PARAMETER = {
  workspace_path: { type: 'string', description: 'Repo path; else client root.' },
};

export const EXECUTION_PARAMETERS = {
  backend: {
    type: 'string',
    enum: ['auto', 'codex', 'claude', 'agy', 'smart_quota'],
    description: 'codex, claude, agy or auto (default: configured, else other CLI, most quota).',
  },
  model: {
    type: 'string',
    description:
      'Omit unless the user names a model or price limit. doctor lists models, efforts and prices; unknown names fail. Tag ask: ask the user first, a form follows; deny: never runs.',
  },
  reasoning_effort: {
    type: 'string',
    enum: [...REASONING_EFFORTS],
    description: 'Omit for the default; doctor lists per-model values. Required where doctor marks it, or as a model name suffix.',
  },
  output_price_below: {
    type: 'number',
    minimum: 0,
    description:
      'User limit, USD per million output tokens, strict (5 excludes 5). Only verified prices qualify; server picks default or newest.',
  },
  session_handle: { type: 'string', minLength: 1, description: 'Follow-up footer handle; else fresh agent.' },
  mode: {
    type: 'string',
    enum: ['async', 'sync'],
    description:
      'async: return a task_handle once the turn starts; then do what `next` or the last lines of the answer say. sync: wait for the result.',
  },
  timeout_ms: {
    type: 'integer',
    minimum: 100,
    description: 'Monotonic budget, ms, default/most unless configured: sync 15m/30m, async 60m/4h.',
  },
  ...WORKSPACE_PARAMETER,
};

/** Parameters with one meaning in `consult`, `review` and `delegate`, besides the request itself (#505). */
export const SHARED_PARAMETERS = {
  request_id: { type: 'string', description: 'Async: a retry with the same id returns the same task.' },
  root_handle: { type: 'string', description: 'Async: join this root and its limits.' },
  parent_task: { type: 'string', description: 'Async: task_handle this one follows from.' },
  ...EXECUTION_PARAMETERS,
};

/** Stands for a text that `consult` has in full: the budget of the tool definitions counts every copy. */
export const SEE_CONSULT = 'As in consult.';

/**
 * Bytes a pointer has to save. A client that loads tools on demand can have a tool without `consult`, where
 * the pointer says nothing, so a shorter text is repeated (owner decision 2026-12-28, #505).
 */
export const POINTER_MIN_SAVING = 30;

const isPointerWorth = (text: string) => Buffer.byteLength(text) - Buffer.byteLength(SEE_CONSULT) >= POINTER_MIN_SAVING;

/**
 * The shared parameters as the tool of a role declares them.
 * @param request - What to put into `task`, the request, for this role.
 */
export function sharedParameters(role: TaskRole, request: string): Record<string, object> {
  const shared = Object.entries(SHARED_PARAMETERS).map(([name, parameter]) => [
    name,
    role !== 'consult' && isPointerWorth(parameter.description) ? { ...parameter, description: SEE_CONSULT } : parameter,
  ]);
  return { task: { type: 'string', description: request }, ...Object.fromEntries(shared) };
}
