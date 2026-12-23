// Starts the GitHub CLI for the repository's own scripts.

import { execFileSync } from 'node:child_process';

/** Time limit of one call, short enough for a caller that has a limit of its own. */
export const GH_TIMEOUT_MS = 12000;

/**
 * Runs `gh` without a shell and returns its standard output. Throws when it
 * cannot start, exits with an error or exceeds `timeout` milliseconds.
 *
 * @param {string[]} args
 * @param {number} [timeout]
 * @returns {string}
 */
export function runGh(args, timeout = GH_TIMEOUT_MS) {
  return execFileSync('gh', args, {
    encoding: 'utf8',
    timeout,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
}
