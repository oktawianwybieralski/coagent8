/**
 * The reviewer of a looped change (#325): the reads of models and prices behind the order of
 * reviewers, and the warnings when the one that judged is not known to be as strong as the worker.
 *
 * @packageDocumentation
 */
import {
  errorCodeOf,
  ToolError,
  type ApprovalRequiredError,
  type BackendReadContext,
  type ProviderId,
  type TaskExecutionResult,
} from '../contracts/index.js';
import { loadConfig } from '../config.js';
import { reviewerPassedOverMessage } from '../models/governance.js';
import { priceEvidence, readPrices, type PriceList } from '../models/prices.js';
import { orderReviewers, reviewerStrength } from '../models/reviewer-order.js';
import { resolveBackend } from './routing.js';
import { selectModel } from './selection.js';

/** Chooses the reviewers of one task's change; it keeps what it read for the task's later rounds. */
export interface ReviewerChoice {
  /**
   * The preferred backend outside `excluded`.
   * @throws When none remains, or the call was cancelled or ran out of time.
   */
  pick: (excluded: ReadonlySet<string>, context?: BackendReadContext) => Promise<ProviderId>;
  /** The refusals of backends whose model needs the user's approval, by backend, the preferred first. */
  needsApproval: Map<string, ApprovalRequiredError>;
  /**
   * The result with the warnings about the reviewer that judged its change, in place of those given
   * for an earlier judgement: none when it is at least as strong as the worker, else its strength and
   * each backend in `needsApproval`.
   * @param judge - A backend this choice picked.
   */
  warn: (result: TaskExecutionResult, judge: string) => TaskExecutionResult;
}

/**
 * Creates the choice for a change.
 * @param worker - The result of the worker's turn, which names its provider and model.
 * @param caller - The client's own CLI, when known.
 */
export function createReviewerChoice(worker: TaskExecutionResult, caller: ProviderId | null): ReviewerChoice {
  const workerModel = worker.result.model || undefined;
  const models = new Map<string, string | undefined>();
  let prices: PriceList | undefined;
  const priceOf = (model: string | undefined) => (model ? priceEvidence(prices, model).outputUsdPerMTok : null);
  const given = new Set<string>();
  const needsApproval = new Map<string, ApprovalRequiredError>();

  /** A read that failed by itself leaves its answer unknown; a stopped call ends the choice. */
  async function orUnknown<T>(read: () => Promise<T>, context: BackendReadContext | undefined): Promise<T | undefined> {
    try {
      return await read();
    } catch (err) {
      if (errorCodeOf(err) === 'ABORTED' || context?.abortSignal?.aborted || context?.budget?.isExecutionExpired()) throw err;
      return undefined;
    }
  }

  function warningsFor(judge: string): string[] {
    const model = models.get(judge);
    const strength = reviewerStrength(priceOf(workerModel), priceOf(model));
    // Nothing is lost, whoever was passed over before it.
    if (strength === 'not-weaker') return [];
    const reviewer = `${model ?? 'an unknown model'} on ${judge}`;
    const author = `${workerModel ?? 'an unknown model'} on ${worker.provider}`;
    return [
      strength === 'weaker'
        ? `The loop reviewer, ${reviewer}, is weaker than the worker, ${author}: it has the lower list price for output tokens.`
        : `It is unknown whether the loop reviewer, ${reviewer}, is as strong as the worker, ${author}: a list price for output tokens could not be told.`,
      ...[...needsApproval].map(([backend, refusal]) => reviewerPassedOverMessage(refusal.model, backend, refusal.onAskList)),
    ];
  }

  return {
    needsApproval,
    async pick(excluded, context) {
      const config = loadConfig();
      const chosen = await resolveBackend('auto', {
        config,
        context,
        eligible: async id =>
          excluded.has(id) ? new ToolError('CLI_NOT_FOUND', `${id} wrote this change or could not review it.`) : undefined,
        order: async (pool, probes) => {
          const unread = pool.filter(id => !models.has(id));
          if (unread.length) {
            // The review turn names no model, so it runs the one selected for its backend.
            await Promise.all(
              unread.map(async id => {
                const selected = await orUnknown(() => selectModel(id, probes.get(id)!, {}, { config, context }), context);
                models.set(id, selected?.model);
              }),
            );
            const named = [workerModel, ...models.values()].filter((model): model is string => Boolean(model));
            prices = await orUnknown(() => readPrices({ models: named, context }), context);
          }
          const candidates = pool.map(id => ({ id, price: priceOf(models.get(id)) }));
          return orderReviewers(priceOf(workerModel), candidates, caller);
        },
      });
      return chosen.id;
    },
    warn(result, judge) {
      // Also a copy marked as an earlier turn's: the task names its reviewer's strength once.
      const warnings = result.warnings.filter(warning => ![...given].some(earlier => warning.endsWith(earlier)));
      for (const warning of warningsFor(judge)) {
        given.add(warning);
        warnings.push(warning);
      }
      return { ...result, warnings };
    },
  };
}
