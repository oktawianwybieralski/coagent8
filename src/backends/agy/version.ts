/** The agy version from which CoAgent8 names the execution mode. @packageDocumentation */
import { meetsVersionFloor } from '../version-floor.js';

/**
 * agy starts in Auto mode by default from 1.5.7 (official changelog), so naming it there keeps
 * that behavior if the default changes. An older agy, where `auto` would be a change of mode or
 * an unknown value, gets no `--mode` (#327, 2026-12-24).
 */
const AUTO_MODE_DEFAULT_VERSION: readonly [number, number, number] = [1, 5, 7];

/** Returns whether an `agy --version` output meets 1.5.7; an unreadable or missing one does not. */
export function supportsAgyAutoMode(versionOutput: string | undefined): boolean {
  return meetsVersionFloor(versionOutput, AUTO_MODE_DEFAULT_VERSION);
}
