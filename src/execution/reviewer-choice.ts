/**
 * The reviewer of a looped change (#325): the reads of models and prices behind the order of
 * reviewers, and the warnings when the one that judged is not known to be as strong as the worker or
 * another was not available because it is not signed in.
 *
 * @packageDocumentation
 */
import {
  errorCodeOf,
  PROVIDERS,
  terminalStatusOf,
  ToolError,
  type ApprovalRequiredError,
  type BackendReadContext,
  type ProviderId,
  type TaskExecutionResult,
} from '../contracts/index.js';
import type { AdapterProbeResult } from '../backends/types.js';
import { loadConfig } from '../config.js';
import { reviewerPassedOverMessage } from '../models/governance.js';
import { priceEvidence, readPrices, type PriceList } from '../models/prices.js';
import { orderReviewers, reviewerStrength, type ReviewerCandidate } from '../models/reviewer-order.js';
import { resolveBackend } from './routing.js';
import { selectModel, type SelectModelOptions } from './selection.js';

/** Chooses the reviewers of one task's change; it keeps what it read for the task's later rounds. */
export interface ReviewerChoice {
  /**
   * The preferred backend outside `excluded`; under a price limit, of those with a model below it.
   * @throws When none remains, or the call was cancelled or ran out of time. `PRICE_LIMIT` with the
   * reasons when none remains and the limit ruled one out.
   */
  pick: (excluded: ReadonlySet<string>, context?: BackendReadContext) => Promise<ProviderId>;
  /** The refusals of backends whose model needs the user's approval, by backend, the preferred first. */
  needsApproval: Map<string, ApprovalRequiredError>;
  /**
   * Backends that were not available because their CLI is not signed in or their account was refused.
   * `pick` adds one whose probe says so, unless the order without sign-in puts it in a later group than
   * the picked one. Being here does not say that the sign-in decided the choice: within a group the
   * configured default or the quota may have.
   */
  notSignedIn: Set<string>;
  /**
   * The result with the warnings about its review, in place of those given for an earlier one: the
   * strength of the reviewer that judged and each backend in `needsApproval`, unless it is at least as
   * strong as the worker, and always that each other backend in `notSignedIn` was not available.
   * @param judge - A backend this choice picked; undefined when none judged.
   * @param ran - The model that judged, when known: under a price limit a later round can run another
   * than the one compared when the backend was picked.
   */
  warn: (result: TaskExecutionResult, judge: string | undefined, ran?: string) => TaskExecutionResult;
}

/**
 * Creates the choice for a change.
 * @param worker - The result of the worker's turn, which names its provider and model.
 * @param caller - The client's own CLI, when known.
 * @param below - The user's limit for the output price (`output_price_below`), if any. Only an exact,
 * current price meets it, while the order also compares approximate and old ones: it approves nothing.
 */
export function createReviewerChoice(worker: TaskExecutionResult, caller: ProviderId | null, below?: number): ReviewerChoice {
  const workerModel = worker.result.model || undefined;
  const models = new Map<string, string | undefined>();
  let prices: PriceList | undefined;
  const priceOf = (model: string | undefined) => (model ? priceEvidence(prices, model).outputUsdPerMTok : null);
  const given = new Set<string>();
  const needsApproval = new Map<string, ApprovalRequiredError>();
  const notSignedIn = new Set<string>();

  const isSignedOut = (probe: AdapterProbeResult | undefined) => probe?.authStatus === 'unauthenticated';

  const hasStopped = (err: unknown, context: BackendReadContext | undefined) =>
    errorCodeOf(err) === 'ABORTED' || context?.abortSignal?.aborted || context?.budget?.isExecutionExpired();

  /** A read that failed by itself leaves its answer unknown; a stopped call ends the choice. */
  async function orUnknown<T>(read: () => Promise<T>, context: BackendReadContext | undefined): Promise<T | undefined> {
    try {
      return await read();
    } catch (err) {
      if (hasStopped(err, context)) throw err;
      return undefined;
    }
  }

  /**
   * Keeps the model the backend runs under the limit, or returns why it has none.
   * @throws When the call was cancelled or ran out of time.
   */
  async function refusalUnderLimit(
    id: ProviderId,
    probe: AdapterProbeResult,
    limit: number,
    options: Pick<SelectModelOptions, 'config' | 'context'>,
  ): Promise<ToolError | undefined> {
    try {
      const selected = await selectModel(id, probe, {}, { ...options, constraint: { below: limit } });
      models.set(id, selected.model);
      return undefined;
    } catch (err) {
      const code = errorCodeOf(err);
      if (hasStopped(err, options.context)) {
        if (terminalStatusOf(code) !== 'failed') throw err;
        // A refusal that arrives once the call has stopped must not read as the reason for its end.
        const expired = options.context?.budget?.isExecutionExpired();
        throw new ToolError(expired ? 'TIMEOUT' : 'ABORTED', 'The call ended while its reviewer was chosen.', { cause: err });
      }
      if (err instanceof ToolError && code === 'PRICE_LIMIT') return err;
      // No model is verified; the code of a read that timed out would read as the end of the call.
      return new ToolError('MODEL_UNAVAILABLE', `The models of ${id} could not be read: ${(err as Error).message}`, { cause: err });
    }
  }

  function strengthWarnings(judge: string, ran: string | undefined): string[] {
    const model = (below === undefined ? undefined : ran) ?? models.get(judge);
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

  function warningsFor(judge: string | undefined, ran: string | undefined): string[] {
    return [
      ...(judge ? strengthWarnings(judge, ran) : []),
      ...[...notSignedIn]
        .filter(backend => backend !== judge)
        .map(
          backend =>
            `${backend} was not available as the loop reviewer: its CLI is not signed in, or its account was refused. Only the user can sign in; doctor shows the state of each CLI.`,
        ),
    ];
  }

  return {
    needsApproval,
    notSignedIn,
    async pick(excluded, context) {
      const config = loadConfig();
      const overLimit = new Map<ProviderId, ToolError>();
      let candidates: ReviewerCandidate[] = [];
      const chosen = await resolveBackend('auto', {
        config,
        context,
        eligible: async (id, probe) => {
          if (excluded.has(id)) return new ToolError('CLI_NOT_FOUND', `${id} wrote this change or could not review it.`);
          if (below === undefined) return undefined;
          const refusal = await refusalUnderLimit(id, probe, below, { config, context });
          if (refusal?.code === 'PRICE_LIMIT') overLimit.set(id, refusal);
          else if (refusal && isSignedOut(probe)) notSignedIn.add(id);
          return refusal;
        },
        order: async (pool, probes) => {
          const unread = pool.filter(id => !models.has(id));
          // Under a limit the models were chosen just now, perhaps others than in an earlier round.
          if (unread.length || below !== undefined) {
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
          candidates = pool.map(id => ({ id, price: priceOf(models.get(id)), signedOut: isSignedOut(probes.get(id)) }));
          return orderReviewers(priceOf(workerModel), candidates, caller);
        },
      }).catch((err: unknown) => {
        // The error for several backends has the code of one, which can be the excluded writer's.
        if (!overLimit.size || terminalStatusOf(errorCodeOf(err)) !== 'failed') throw err;
        const reasons = PROVIDERS.flatMap(id => overLimit.get(id)?.message ?? []);
        throw new ToolError('PRICE_LIMIT', reasons.join(' '), { cause: err });
      });
      // One of a later group is left out, as its sign-in made no difference; in the same group it may have.
      const signedIn = candidates.map(({ id, price }) => ({ id, price }));
      const order = orderReviewers(priceOf(workerModel), signedIn, caller);
      const place = (id: ProviderId) => order.findIndex(group => group.includes(id));
      for (const { id, signedOut } of candidates) {
        if (signedOut && id !== chosen.id && place(id) <= place(chosen.id)) notSignedIn.add(id);
      }
      return chosen.id;
    },
    warn(result, judge, ran) {
      // Also a copy marked as an earlier turn's: the task names its reviewer's strength once.
      const warnings = result.warnings.filter(warning => ![...given].some(earlier => warning.endsWith(earlier)));
      for (const warning of warningsFor(judge, ran)) {
        given.add(warning);
        warnings.push(warning);
      }
      return { ...result, warnings };
    },
  };
}
