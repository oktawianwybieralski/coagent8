/**
 * The order in which backends are preferred as reviewers of a change (#325): cross-provider review
 * helps only when the reviewer is at least as strong as the author (arXiv 2607.21656).
 *
 * @remarks
 * Owner decision 2026-12-30: the stronger of two models is the one with the higher list price for
 * output tokens. An approximate or stale price counts too, since the comparison only orders
 * reviewers and approves nothing.
 *
 * @packageDocumentation
 */
import type { ProviderId } from '../contracts/provider.js';

/** A reviewer's model against the worker's, by list price for output tokens; an equal price is not weaker. */
export type ReviewerStrength = 'not-weaker' | 'unknown' | 'weaker';

/** A backend that may review, with the list price of its model in USD per million output tokens. */
export interface ReviewerCandidate {
  id: ProviderId;
  price: number | null;
  /** Its CLI reported that it is signed out, so it most likely cannot review. */
  signedOut?: boolean;
}

/** Compares two list prices; `unknown` when either is null. */
export function reviewerStrength(workerPrice: number | null, reviewerPrice: number | null): ReviewerStrength {
  if (workerPrice === null || reviewerPrice === null) return 'unknown';
  return reviewerPrice >= workerPrice ? 'not-weaker' : 'weaker';
}

const PREFERENCE: readonly ReviewerStrength[] = ['not-weaker', 'unknown', 'weaker'];

/**
 * Groups reviewer candidates, the preferred group first: not weaker than the worker, then of unknown
 * strength, then weaker; within each, the client's own CLI comes after the others (#142). Those
 * signed out follow in the same order, behind everyone else (#565).
 * @param workerPrice - List price of the worker's model; null when unknown.
 * @param candidates - Their order is kept within a group.
 * @param caller - The client's own CLI, when known.
 * @returns The groups that have a member.
 */
export function orderReviewers(
  workerPrice: number | null,
  candidates: readonly ReviewerCandidate[],
  caller: ProviderId | null,
): ProviderId[][] {
  const rank = ({ id, price, signedOut }: ReviewerCandidate) =>
    (signedOut ? PREFERENCE.length * 2 : 0) + PREFERENCE.indexOf(reviewerStrength(workerPrice, price)) * 2 + (id === caller ? 1 : 0);
  return [...new Set(candidates.map(rank))]
    .sort((a, b) => a - b)
    .map(group => candidates.filter(candidate => rank(candidate) === group).map(candidate => candidate.id));
}
