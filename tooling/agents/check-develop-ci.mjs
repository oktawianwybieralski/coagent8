// Reports whether CI on `develop` is green (rule 16 "Red develop", #368).
//
// The newest finished run of `ci.yml` on `develop` decides, whether a push, the
// daily schedule or a person started it. Queued, in-progress and cancelled runs do
// not decide. A push run that skipped the tests counts: its content was tested green
// on its pull request (#392).
//
// Usage:
//   `node tooling/agents/check-develop-ci.mjs`
//     exits 0 when green, 1 when red, 2 when unknown (no `gh`, no network, no login)
//   `node tooling/agents/check-develop-ci.mjs --hook session-start`
//     prints Claude Code SessionStart JSON and exits 0

import { isMainModule } from './is-main.mjs';
import { REPOSITORY } from './repository-identity.mjs';
import { GH_TIMEOUT_MS, runGh } from './run-gh.mjs';

const BRANCH = 'develop';
const WORKFLOW = 'ci.yml';
// One page of the API. The daily runs of an unchanged commit must not push its last
// full run off the list; GitHub stops a schedule after 60 days without activity.
const RUN_LIMIT = 100;

const RED_ORDER =
  'Rule 16 "Red develop" (P0): the CI of develop is not green. ' +
  'Its repair is the first task, and only the PR that repairs it may merge there. ' +
  'Read the failed jobs (`gh run view <id> --log-failed`), find the cause, fix it with a test and tell the owner.';

/**
 * Decides the CI state of `develop` from its newest-first runs and current branch
 * head commit. Pull request runs are ignored: a fork's branch can be named `develop`.
 *
 * @param {Array<{ event: string, status: string, conclusion: string, headSha: string, url: string }>} branchRuns
 * @param {string} headSha
 * @returns {{ state: 'green' | 'red' | 'unknown', detail: string }}
 */
export function decide(branchRuns, headSha) {
  const runs = branchRuns.filter(run => run.event !== 'pull_request');
  const finished = runs.filter(run => run.status === 'completed' && run.conclusion !== 'cancelled');
  // A daily run is also green when it skipped a commit whose full run was red, so a
  // green one leaves the decision to an older finished run of the same commit.
  const repeats = (run, index) =>
    run.event === 'schedule' && run.conclusion === 'success' && finished.slice(index + 1).some(older => older.headSha === run.headSha);
  const decided = finished.find((run, index) => !repeats(run, index));
  const latest = runs.find(run => run.headSha === headSha);
  const merge = `newest merge ${headSha.slice(0, 7)}`;
  const note =
    decided?.headSha === headSha
      ? ''
      : latest
        ? `; ${merge} is ${latest.status === 'completed' ? latest.conclusion : latest.status}, ${latest.url}`
        : `; ${merge} has no CI run yet`;
  if (!decided) {
    return {
      state: 'unknown',
      detail: `no finished CI run of ${BRANCH} among the last ${runs.length}${note}`,
    };
  }
  const which = `commit ${decided.headSha.slice(0, 7)}, ${decided.url}`;
  return decided.conclusion === 'success'
    ? { state: 'green', detail: `CI of ${BRANCH} is green: ${which}${note}` }
    : { state: 'red', detail: `CI of ${BRANCH} is ${decided.conclusion}: ${which}${note}` };
}

/**
 * Formats Claude Code SessionStart JSON for a CI state. Unknown states emit one
 * short line so contributors without `gh`, login or network are never held up.
 *
 * @param {'session-start'} hook
 * @param {{ state: string, detail: string }} result
 * @returns {string}
 */
export function hookOutput(hook, result) {
  if (hook !== 'session-start') {
    throw new Error(`unknown hook: ${hook}`);
  }
  const { state, detail } = result;
  const context =
    state === 'red'
      ? `${detail}\n${RED_ORDER}`
      : state === 'unknown'
        ? `Develop CI not checked (${detail}); check with \`gh run list --workflow ${WORKFLOW} --branch ${BRANCH} --limit 5\`.`
        : detail;
  return JSON.stringify({
    hookSpecificOutput: {
      hookEventName: 'SessionStart',
      additionalContext: context,
    },
  });
}

/** Queries the newest runs of `ci.yml` on `develop` through `gh`. */
export function developRuns({ limit, timeout }) {
  return JSON.parse(
    runGh(
      [
        'run',
        'list',
        '--repo',
        REPOSITORY,
        '--branch',
        BRANCH,
        '--workflow',
        WORKFLOW,
        '--limit',
        String(limit),
        '--json',
        'event,status,conclusion,headSha,url',
      ],
      timeout,
    ),
  );
}

function readDevelopState() {
  try {
    const headSha = runGh(['api', `repos/${REPOSITORY}/commits/${BRANCH}`, '--jq', '.sha']).trim();
    // Two calls at this limit fit inside the 40 s timeout of the SessionStart hook.
    return decide(developRuns({ limit: RUN_LIMIT, timeout: GH_TIMEOUT_MS }), headSha);
  } catch (error) {
    return {
      state: 'unknown',
      detail: `could not read CI runs of ${BRANCH} with gh: ${String(error.message ?? error).split('\n')[0]}`,
    };
  }
}

if (isMainModule(import.meta.url)) {
  const hookIndex = process.argv.indexOf('--hook');
  const hook = hookIndex >= 0 ? process.argv[hookIndex + 1] : undefined;
  if (hook === 'session-start') {
    process.stdout.write(`${hookOutput(hook, readDevelopState())}\n`);
  } else if (hookIndex >= 0) {
    process.stderr.write(`unknown hook: ${hook ?? ''}\n`);
    process.exit(2);
  } else {
    const { state, detail } = readDevelopState();
    process.stdout.write(`${detail}\n`);
    process.exit(state === 'red' ? 1 : state === 'unknown' ? 2 : 0);
  }
}
