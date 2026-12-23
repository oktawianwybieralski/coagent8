// Decides whether a CI run needs the test matrix (#392, owner decision
// 2026-12-23): content that a green run has already tested is not tested again.
// A doubt or an error means that the matrix runs. A daily run does not repeat the
// tests of a commit with a red full run that no later one cleared, but fails in its place.
//
// Usage: `node tooling/scripts/decide-ci-matrix.mjs`, with the variables GitHub
// Actions sets: GITHUB_EVENT_NAME, GITHUB_SHA, GITHUB_REF_NAME and
// GITHUB_RUN_ATTEMPT. It needs `gh` with read access and changes nothing on
// GitHub. The decision goes to the log, to GITHUB_OUTPUT as `skip=true|false`
// and to GITHUB_STEP_SUMMARY, where these are set. The exit code is 1 for a red
// decision, after these are written, and 0 for any other.

import { appendFileSync } from 'node:fs';
import { clears, isRed, standingRed } from '../agents/ci-run-state.mjs';
import { isMainModule } from '../agents/is-main.mjs';
import { REPOSITORY, REPOSITORY_URL } from '../agents/repository-identity.mjs';
import { runGh } from '../agents/run-gh.mjs';

const WORKFLOW = 'ci.yml';
/** Start of the name of each test job. A job renamed away from it counts as not run. */
export const TEST_JOB_PREFIX = 'Test on ';
const BRANCH_EVENTS = ['push', 'schedule', 'workflow_dispatch'];
const TESTED = ['success', 'failure', 'timed_out'];

const isSha = value => /^[0-9a-f]{40}$/.test(value ?? '');
const runLink = run => `${REPOSITORY_URL}/actions/runs/${run.id}`;
const matrix = reason => ({ skip: false, red: false, reason });
const skip = reason => ({ skip: true, red: false, reason });
const stayRed = reason => ({ skip: true, red: true, reason });

// The projections leave out titles and other text that a contributor writes.
const get = (endpoint, projection) => JSON.parse(runGh(['api', `repos/${REPOSITORY}/${endpoint}`, '--jq', projection]));

/** Read-only GitHub answers the decision rests on. */
export const githubApi = {
  pullRequests: sha =>
    get(`commits/${sha}/pulls?per_page=100`, '[.[] | {number, merged_at, merge_commit_sha, base: .base.ref, head: .head.sha}]'),
  commit: sha => get(`git/commits/${sha}`, '{tree: .tree.sha, parents: [.parents[].sha]}'),
  behindBy: (base, head) => get(`compare/${base}...${head}?per_page=1`, '.behind_by'),
  runs: sha =>
    get(
      `actions/workflows/${WORKFLOW}/runs?head_sha=${sha}&per_page=100`,
      '[.workflow_runs[] | {id, number: .run_number, attempt: .run_attempt, event, head_sha, head_branch, status, conclusion, startedAt: .run_started_at, updatedAt: .updated_at}]',
    ),
  jobs: runId => get(`actions/runs/${runId}/jobs?per_page=100`, '[.jobs[] | {name, conclusion}]'),
};

function decidePush({ sha, branch }, api) {
  const merged = api.pullRequests(sha).filter(pr => pr.merged_at && pr.merge_commit_sha === sha && pr.base === branch);
  if (merged.length !== 1) return matrix(`${merged.length} merged pull requests into this branch belong to the commit, not 1`);
  const [{ number, head }] = merged;
  if (!isSha(head)) return matrix(`pull request #${number} has no readable head`);

  const pushed = api.commit(sha);
  const tested = api.commit(head);
  if (!isSha(pushed.tree) || pushed.tree !== tested.tree) return matrix(`the content differs from the head of pull request #${number}`);
  // A pull_request run tests the merge of the head into its target. That merge has
  // the head's own tree only when the head contains the target.
  if (pushed.parents.length !== 1 || api.behindBy(pushed.parents[0], head) !== 0) {
    return matrix(`the head of pull request #${number} was not up to date with its target`);
  }

  // A run's pull_requests field does not reliably name the pull request after the
  // merge. A pull request into another branch can test the same head with another base.
  // GitHub lists only merged and open pull requests for a commit, so a closed unmerged
  // one with the same head is not found.
  const sharing = api.pullRequests(head).filter(pr => pr.head === head);
  if (sharing.length !== 1 || sharing[0].number !== number) {
    return matrix(`pull request #${number} is not the only one found with the head ${head}`);
  }

  const runs = api
    .runs(head)
    .filter(run => run.head_sha === head)
    .sort((a, b) => b.number - a.number);
  const newest = runs.find(run => run.event === 'pull_request');
  if (!newest) return matrix(`the head of pull request #${number} has no CI run`);
  // Another run, for example a manual one, can contradict it.
  const contradicts = run => run.status !== 'completed' || (isRed(run) && !clears(newest, run));
  const blocking = newest.conclusion === 'cancelled' ? newest : runs.find(contradicts);
  if (blocking) {
    const state = blocking.status === 'completed' ? 'not green' : 'unfinished';
    return matrix(`a CI run on the head of pull request #${number} is ${state}: ${runLink(blocking)}`);
  }
  return skip(`the content (tree ${pushed.tree}) is the head ${head} of pull request #${number}, tested green by ${runLink(newest)}`);
}

// One finished test job is enough: a run with a failed and a cancelled one is red, and
// an older green run must not decide in its place.
function ranMatrix(jobs) {
  return jobs.some(job => job.name.startsWith(TEST_JOB_PREFIX) && TESTED.includes(job.conclusion));
}

function decideDaily({ sha, branch }, api) {
  // A re-run always runs the tests, also when it was cancelled before one ended.
  const full = api
    .runs(sha)
    .filter(run => BRANCH_EVENTS.includes(run.event) && run.head_sha === sha && run.head_branch === branch)
    .filter(run => run.status === 'completed' && (run.conclusion === 'success' || isRed(run)))
    .sort((a, b) => b.number - a.number)
    .filter(run => run.attempt > 1 || ranMatrix(api.jobs(run.id)));
  if (full.length === 0) return matrix('this commit has had no finished full run yet');
  const red = standingRed(full);
  // An unexplained green retry is not a fix (core rule 04).
  if (red) return stayRed(`no later run cleared the full run of this commit that ended in ${red.conclusion}: ${runLink(red)}`);
  return skip(`this commit already had a green full run: ${runLink(full[0])}`);
}

/**
 * Decides whether the test matrix can be skipped. An error of `api` is part of
 * the reason and never skips it. `red` is true when the tests are skipped although
 * a red full run of the commit still stands: the run that asked must then fail.
 *
 * @param {{ event?: string, sha?: string, branch?: string, attempt?: string }} context
 * @param {typeof githubApi} api
 * @returns {{ skip: boolean, red: boolean, reason: string }}
 */
export function decideMatrix({ event, sha, branch, attempt }, api) {
  if (event !== 'push' && event !== 'schedule') return matrix(`a run of event ${event} always runs the tests`);
  if (!isSha(sha) || !branch) return matrix('the commit or the branch of the run is unknown');
  // A second attempt that skipped the tests would turn a red full run green untested.
  if (attempt !== '1') return matrix('only the first attempt of a run may skip the tests');
  try {
    return event === 'push' ? decidePush({ sha, branch }, api) : decideDaily({ sha, branch }, api);
  } catch (error) {
    return matrix(`the comparison failed: ${String(error.stderr || error.message || error).trim()}`);
  }
}

if (isMainModule(import.meta.url)) {
  const { GITHUB_EVENT_NAME, GITHUB_SHA, GITHUB_REF_NAME, GITHUB_RUN_ATTEMPT, GITHUB_OUTPUT, GITHUB_STEP_SUMMARY } = process.env;
  const decision = decideMatrix(
    { event: GITHUB_EVENT_NAME, sha: GITHUB_SHA, branch: GITHUB_REF_NAME, attempt: GITHUB_RUN_ATTEMPT },
    githubApi,
  );
  const outcome = decision.red ? 'Red, tests not repeated' : decision.skip ? 'Tests skipped' : 'Full test matrix';
  const text = `${outcome}: ${decision.reason}\n`;
  process.stdout.write(text);
  if (GITHUB_STEP_SUMMARY) appendFileSync(GITHUB_STEP_SUMMARY, text);
  if (GITHUB_OUTPUT) appendFileSync(GITHUB_OUTPUT, `skip=${decision.skip}\n`);
  if (decision.red) process.exitCode = 1;
}
