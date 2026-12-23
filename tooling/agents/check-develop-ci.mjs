// Reports whether CI on `develop` is green (rule 16 "Red develop", #368).
//
// The newest finished run of `ci.yml` on `develop` decides. Queued, in-progress
// and cancelled runs do not decide.
//
// Usage:
//   `node tooling/agents/check-develop-ci.mjs`
//     exits 0 when green, 1 when red, 2 when unknown (no `gh`, no network, no login)
//   `node tooling/agents/check-develop-ci.mjs --hook session-start`
//     prints Claude Code SessionStart JSON and exits 0

import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { REPOSITORY } from './repository-identity.mjs';

const BRANCH = 'develop';
const WORKFLOW = 'ci.yml';
// Two `gh` calls of at most 12 s each fit inside the 40 s SessionStart hook timeout.
const GH_TIMEOUT_MS = 12000;

const RED_ORDER =
  'Rule 16 "Red develop" (P0): the CI of develop is not green. ' +
  'Its repair is the first task, and only the PR that repairs it may merge there. ' +
  'Read the failed jobs (`gh run view <id> --log-failed`), find the cause, fix it with a test and tell the owner.';

function runGh(args, cwd = process.cwd(), timeout = GH_TIMEOUT_MS) {
  return execFileSync('gh', args, {
    cwd,
    encoding: 'utf8',
    timeout,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
}

/**
 * Decides the CI state of `develop` from its newest-first push runs and current
 * branch head commit.
 *
 * @param {Array<{ status: string, conclusion: string, headSha: string, url: string }>} runs
 * @param {string} headSha
 * @returns {{ state: 'green' | 'red' | 'unknown', detail: string }}
 */
export function decide(runs, headSha) {
  const decided = runs.find(run => run.status === 'completed' && run.conclusion !== 'cancelled');
  const latest = runs.find(run => run.headSha === headSha);
  const merge = `newest merge ${headSha.slice(0, 7)}`;
  const note =
    decided && latest === decided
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

/** Queries the newest push runs of `ci.yml` on `develop` through `gh`. */
export function developRuns({ limit, commit, cwd, timeout }) {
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
        '--event',
        'push',
        ...(commit ? ['--commit', commit] : []),
        '--limit',
        String(limit),
        '--json',
        'status,conclusion,headSha,url',
      ],
      cwd,
      timeout,
    ),
  );
}

function readDevelopState() {
  try {
    const headSha = runGh(['api', `repos/${REPOSITORY}/commits/${BRANCH}`, '--jq', '.sha'], undefined, GH_TIMEOUT_MS).trim();
    return decide(developRuns({ limit: 20, timeout: GH_TIMEOUT_MS }), headSha);
  } catch (error) {
    return {
      state: 'unknown',
      detail: `could not read CI runs of ${BRANCH} with gh: ${String(error.message ?? error).split('\n')[0]}`,
    };
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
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
