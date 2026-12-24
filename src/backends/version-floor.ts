/** Comparison of the version a CLI prints with the lowest one a behavior needs. @packageDocumentation */

/**
 * Returns whether a `--version` output that starts with `major.minor.patch` meets `minimum`; an
 * unreadable or missing one does not. Text after the three numbers is ignored.
 */
export function meetsVersionFloor(versionOutput: string | undefined, minimum: readonly [number, number, number]): boolean {
  const match = /^(\d+)\.(\d+)\.(\d+)/.exec(versionOutput?.trim() ?? '');
  if (!match) return false;
  const actual = match.slice(1, 4).map(Number);
  for (let i = 0; i < 3; i++) if (actual[i] !== minimum[i]) return actual[i] > minimum[i];
  return true;
}
