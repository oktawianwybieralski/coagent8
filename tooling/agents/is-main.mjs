// Entry-point check for ESM scripts that compares real paths so symlinks and
// junctions in argv[1] match Node's resolved import.meta.url.

import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

/**
 * Whether `metaUrl` is the module started as `entryArg`, comparing real paths.
 * Returns false when `entryArg` is missing or cannot be resolved on disk.
 *
 * @param {string} metaUrl
 * @param {string} [entryArg]
 * @returns {boolean}
 */
export function isMainModule(metaUrl, entryArg = process.argv[1]) {
  if (!entryArg) return false;
  try {
    return realpathSync.native(fileURLToPath(metaUrl)) === realpathSync.native(entryArg);
  } catch {
    return false;
  }
}
