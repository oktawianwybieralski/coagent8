/** The agy version from which CoAgent8 names the execution mode. @packageDocumentation */
import { meetsVersionFloor } from '../version-floor.js';

/**
 * agy starts in Auto mode by default from 1.5.7, so naming the mode keeps that behavior if the
 * default changes. Before 1.6.0 a named mode could take effect in print mode before feature flags
 * and admin controls had loaded (both: official changelog), so an older agy gets no `--mode`
 * (#327, 2026-12-24).
 */
const NAMED_AUTO_MODE_VERSION: readonly [number, number, number] = [1, 6, 0];

/** Returns whether an `agy --version` output meets 1.6.0; an unreadable or missing one does not. */
export function supportsAgyAutoMode(versionOutput: string | undefined): boolean {
  return meetsVersionFloor(versionOutput, NAMED_AUTO_MODE_VERSION);
}
