// Tracks working directories and literal shell variables across a command line (#368).
// A folder becomes `unknown` when it depends on unexpanded variables (`$`, `` ` ``),
// `cd -`, or `popd` without a matching `pushd`.

import { homedir } from 'node:os';
import path from 'node:path';

/** Current machine platform and home directory. */
export const thisSystem = () => ({ platform: process.platform, home: homedir() });

/** Platform-specific `node:path` module. */
export const pathsOf = ({ platform }) => (platform === 'win32' ? path.win32 : path.posix);

function localPath(word, { shell, system }) {
  const home = word.replace(/^~(?=$|[\\/])/, () => system.home);
  return shell === 'bash' && system.platform === 'win32'
    ? home.replace(/^\/([A-Za-z])(?:\/|$)/, (_, drive) => `${drive.toUpperCase()}:/`)
    : home;
}

const key = (name, shell) => (shell === 'powershell' ? name.toLowerCase() : name);
const unread = word => /[$`]/.test(word);

function expand(word, { variables, shell }) {
  const pattern = shell === 'powershell' ? /\$\{((?:env:)?\w+)\}|\$((?:env:)?[A-Za-z_]\w*)/gi : /\$\{([A-Za-z_]\w*)\}|\$([A-Za-z_]\w*)/g;
  return word.replace(pattern, (typed, braced, plain) => variables.get(key(braced ?? plain, shell)) ?? typed);
}

/** Initial home-directory variables known at the start of a command line. */
export function homeVariables(shell, { home }) {
  const names = shell === 'powershell' ? ['HOME', 'env:HOME', 'env:USERPROFILE'] : ['HOME'];
  return new Map(names.map(name => [key(name, shell), home]));
}

/** Expands known variables in `word`, returning undefined if any `$` or `` ` `` remains. */
export function literal(line, word) {
  const value = expand(word, line);
  return unread(value) ? undefined : value;
}

/** Expands known variables and leading `~` / Git Bash drive paths in `word`. */
export const folderText = (line, word) => localPath(expand(word, line), line);

/** Records a literal variable assignment or forgets the variable if dynamic. */
export function assign(line, name, value) {
  const found = folderText(line, value);
  if (unread(found)) line.variables.delete(key(name, line.shell));
  else line.variables.set(key(name, line.shell), found);
}

/**
 * Records a PowerShell `$name = value` or `$env:NAME = value` assignment of one
 * word that looks like a path; any other value makes the variable unknown.
 */
export function assignPowerShell(line, words) {
  const found = /^\$((?:env:)?\w+)\s*=\s*(.*)$/i.exec(words.join(' '));
  if (!found) return;
  const [, name, value] = found;
  const one = words.at(-1).endsWith(value) && /[\\/.~]/.test(value);
  assign(line, name, one ? value : '$');
}

/** Computes the next folder state after changing directory to `word` from `place`. */
export function enter(place, word, line) {
  const folder = folderText(line, word);
  if (folder === '-' || unread(folder)) return { cwd: place.cwd, unknown: true };
  const paths = pathsOf(line.system);
  return {
    cwd: paths.resolve(place.cwd, folder),
    unknown: place.unknown && !paths.isAbsolute(folder),
  };
}

/** Whether `place` is a known directory belonging to this repository. */
export const isOwnPlace = (place, context) => !place.unknown && context.isOwn(place.cwd);
