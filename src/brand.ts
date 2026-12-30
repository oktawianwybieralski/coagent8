/**
 * Central branding and metadata constants for CoAgent8.
 *
 * @packageDocumentation
 */

import { version } from '../package.json';

export const BRAND = {
  NAME: 'CoAgent8',
  TAGLINE: 'Cross-Agent CLI Bridge',
  PACKAGE_NAME: 'coagent8',
  SERVER_NAME: 'coagent8',
  SERVER_VERSION: version,
  GITHUB_OWNER: 'oktawianwybieralski',
  GITHUB_REPO: 'coagent8',
  /** Name of the VS Code extension's folder in the editor's global storage. */
  EXTENSION_STORAGE_NAME: 'okidev.coagent8-mcp',
} as const;
