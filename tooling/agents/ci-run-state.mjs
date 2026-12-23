// Says which CI runs speak for the state of a commit or a branch when runs overlap or
// are repeated (rule 16 "Red develop", #392). Neither the order in which runs were
// created nor the order in which they ended is enough: a short green run can be created
// after a long one that then ends red, and an old green run can end after a newer red one.

/**
 * The fields of a run that decide, named as `gh run list --json` names them. `startedAt`
 * is the start of the latest attempt. GitHub does not describe `updatedAt`; for a finished
 * run it was the end of its last job, also after a re-run (14 runs measured, 2026-12-23).
 *
 * @typedef {{ number: number, attempt: number, status: string, conclusion: string | null, startedAt: string, updatedAt: string }} CiRun
 */

/**
 * Whether the run ended in anything but success. A cancelled or unfinished first attempt
 * says nothing. A later attempt has replaced an earlier result, so it is red until green.
 *
 * @param {CiRun} run
 * @returns {boolean}
 */
export function isRed(run) {
  return run.conclusion !== 'success' && (run.attempt > 1 || (run.status === 'completed' && run.conclusion !== 'cancelled'));
}

/**
 * Whether `run` is green and clears `red`: created later, so that on one branch its
 * commit is not older, and started after `red` ended, so that it can hold the repair.
 *
 * @param {CiRun} run
 * @param {CiRun} red
 * @returns {boolean}
 */
export function clears(run, red) {
  return run.conclusion === 'success' && run.number > red.number && run.startedAt > red.updatedAt;
}

/**
 * The first red run that no run of the list clears.
 *
 * @template {CiRun} T
 * @param {T[]} runs
 * @returns {T | undefined}
 */
export function standingRed(runs) {
  return runs.find(red => isRed(red) && !runs.some(run => clears(run, red)));
}
