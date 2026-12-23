// Prints `.agents/coordinator-checklist.md` for Claude Code's SessionStart hook (#368).
// A missing or unreadable file prints one short line and exits 0 so sessions still start.

import { readFileSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';

/** Default path of the coordinator checklist relative to this script. */
export const DEFAULT_CHECKLIST = fileURLToPath(new URL('../../.agents/coordinator-checklist.md', import.meta.url));

/**
 * Reads the checklist text, or returns a one-line fallback when unreadable.
 *
 * @param {string} [checklistPath]
 * @returns {string}
 */
export function readChecklist(checklistPath = DEFAULT_CHECKLIST) {
  try {
    return readFileSync(checklistPath, 'utf8');
  } catch (error) {
    return `Coordinator checklist could not be read (${error.message}); read .agents/coordinator-checklist.md by hand.\n`;
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  process.stdout.write(readChecklist());
}
