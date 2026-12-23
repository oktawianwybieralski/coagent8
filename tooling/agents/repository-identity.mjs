// GitHub repository and worktree identity for coagent8 agent scripts (#368).

export const OWNER = 'oktawianwybieralski';
export const NAME = 'coagent8';
export const REPOSITORY = `${OWNER}/${NAME}`;
export const REPOSITORY_URL = `https://github.com/${REPOSITORY}`;
export const PACKAGE_NAME = 'coagent8';
export const WORKTREE_FOLDER = 'coagent8-worktrees';

/**
 * Whether a remote URL ends in this repository's `owner/name` on any host,
 * including SSH host aliases of github.com.
 *
 * @param {string} url
 * @returns {boolean}
 */
export function namesRepository(url) {
  return new RegExp(`[/:]${REPOSITORY}(?:\\.git)?/?$`, 'i').test(url);
}
