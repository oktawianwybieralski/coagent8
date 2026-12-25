/**
 * The Node.js and SQLite versions CoAgent8 runs on, decided in one place.
 *
 * @remarks
 * SQLite before 3.51.3, apart from some patch releases, can corrupt a database that several
 * connections write (https://www.sqlite.org/wal.html); Node.js 24.15.0 and 26.0.0 bundle 3.51.3. Reading
 * `process.versions` loads no `node:sqlite` and opens nothing. A Node.js built against a
 * shared SQLite reports the version of the headers it was built with.
 *
 * @packageDocumentation
 */

/** Oldest supported Node.js release. */
export const MIN_NODE_VERSION = '24.15.0';
/**
 * Oldest supported SQLite release. 3.44.6 and 3.50.7 have the fix too, but are not accepted, to
 * keep one minimum.
 */
export const MIN_SQLITE_VERSION = '3.51.3';

/** How a refusal begins, so a process that probed a runtime can pick its line out of stderr. */
const REFUSAL_PREFIX = 'Unsupported Node.js:';

/**
 * Compares major, minor and patch numbers; a version they cannot be read from counts as older.
 * No `localeCompare` with `numeric`: its first call costs about 5 ms at every start (measured 2026-12-25).
 */
export const isOlderVersion = (found: string | undefined, required: string): boolean => {
  const read = /^(\d+)\.(\d+)\.(\d+)/.exec(found ?? '');
  if (!read) return true;
  const [major, minor, patch] = required.split('.').map(Number);
  return (Number(read[1]) - major || Number(read[2]) - minor || Number(read[3]) - patch) < 0;
};

/**
 * Why CoAgent8 cannot run on these versions.
 * @param versions - Defaults to the running process's.
 * @returns One line naming the found and the required versions, or undefined when supported.
 */
export function unsupportedNodeReason(versions: { node?: string; sqlite?: string } = process.versions): string | undefined {
  if (!isOlderVersion(versions.node, MIN_NODE_VERSION) && !isOlderVersion(versions.sqlite, MIN_SQLITE_VERSION)) return undefined;
  return (
    `${REFUSAL_PREFIX} found ${versions.node ?? 'unknown'} with SQLite ${versions.sqlite ?? 'none'}; ` +
    `CoAgent8 requires Node.js ${MIN_NODE_VERSION} or newer with SQLite ${MIN_SQLITE_VERSION} or newer. ` +
    'Update Node.js (in VS Code, coagent8.nodePath names it).'
  );
}

/**
 * The refusal in a process's diagnostic output.
 * @param output - Text of its standard error.
 * @returns The refusal line, or undefined when it did not refuse.
 */
export function findNodeRefusal(output: string): string | undefined {
  const start = output.indexOf(REFUSAL_PREFIX);
  return start < 0 ? undefined : output.slice(start).split(/\r?\n/, 1)[0].slice(0, 400);
}
