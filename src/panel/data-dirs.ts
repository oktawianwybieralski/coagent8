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
 * The named directories: those of `--data-dir`, else the one of `coagent8_DIR`, which a turn of an agent has so
 * that nothing in it reads the user's data. Without either, `~/.coagent8` and each default directory of the
 * VS Code extension that has a database by now (owner plan 2026-12-28, #243).
 * @param named - The directories of `--data-dir`.
 */
export function panelDataDirs(named?: string | string[], home = os.homedir(), env: NodeJS.ProcessEnv = process.env): string[] {
  const given = [named || []].flat();
  const only = given.length || !env.coagent8_DIR ? given : [getDataDir(env, home)];
  // The first name of a directory stays, so that a later look does not take it for another one.
  const found = new Map<string, string>();
  const add = (dir: string) => {
    const key = canonicalPath(dir);
    if (!found.has(key)) found.set(key, dir);
  };
  for (const dir of only) add(path.resolve(dir));
  if (only.length) return [...found.values()];
  add(getDataDir(env, home));
  for (const dir of extensionDataDirs(home, env)) {
    if (fs.existsSync(path.join(dir, DATABASE_FILE))) add(dir);
  }
  return [...found.values()];
}
