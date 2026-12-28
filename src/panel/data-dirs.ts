/**
 * The data directories the panel reads.
 *
 * @packageDocumentation
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { BRAND } from '../brand.js';
import { getDataDir } from '../paths.js';
import { DATABASE_FILE } from '../storage/database.js';
import { canonicalPath } from '../workspace/identity.js';

/**
 * Where VS Code and its remote server keep the extension's data by default. A portable installation and a
 * `--user-data-dir` are not found; `--data-dir` names those.
 */
function extensionDataDirs(home: string, env: NodeJS.ProcessEnv): string[] {
  const userData =
    process.platform === 'win32'
      ? env.APPDATA || path.join(home, 'AppData', 'Roaming')
      : process.platform === 'darwin'
        ? path.join(home, 'Library', 'Application Support')
        : env.XDG_CONFIG_HOME || path.join(home, '.config');
  const editors = [
    ...['Code', 'Code - Insiders'].map(name => path.join(userData, name)),
    ...['.vscode-server', '.vscode-server-insiders'].map(name => path.join(home, name, 'data')),
  ];
  return editors.map(editor => path.join(editor, 'User', 'globalStorage', BRAND.EXTENSION_STORAGE_NAME));
}

/**
 * The named directory, or the current one followed by each other one that has a database: that of external
 * clients and that of the VS Code extension (owner plan 2026-12-28, #243).
 * @param named - The directory of `--data-dir`.
 */
export function panelDataDirs(named?: string, home = os.homedir(), env: NodeJS.ProcessEnv = process.env): string[] {
  if (named) return [path.resolve(named)];
  const current = getDataDir();
  const found = new Map([[canonicalPath(current), current]]);
  for (const dir of [path.join(home, '.coagent8'), ...extensionDataDirs(home, env)]) {
    if (fs.existsSync(path.join(dir, DATABASE_FILE))) found.set(canonicalPath(dir), dir);
  }
  return [...found.values()];
}
