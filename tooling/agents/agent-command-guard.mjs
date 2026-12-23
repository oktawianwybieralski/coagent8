// PreToolUse command guard for coagent8 (core rule 02, rules 12, 14 and 16, #368).
//
// Stops mistakes only when a command acts on `oktawianwybieralski/coagent8`:
// - pushes to `develop` or a release line `X.Y.x`, pushes of `v*` tags,
//   `--tags`, `--mirror` or `--all`, and unsafe force pushes without an
//   explicit `--force-with-lease=<branch>:<sha>`;
// - owner-only release actions: creating a `v*` tag, `gh release create`,
//   `gh release delete`, `gh release edit --draft=false`, `gh workflow run` of
//   `npm-publish.yml`, `npm publish` (without `--dry-run`), `npm dist-tag add|rm`
//   and `npm deprecate`;
// - `git worktree add` outside `../coagent8-worktrees/`, detached, or without a
//   branch, and switches/checkouts that move the main checkout off `develop`.
//
// A command in which it reads no forbidden call is allowed: this guard stops
// mistakes and is no sandbox.

import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import {
  assign,
  assignPowerShell,
  enter,
  folderText,
  homeVariables,
  isOwnPlace,
  literal,
  pathsOf,
  thisSystem,
} from './agent-command-folders.mjs';
import { ghRepoOf, inspectGh } from './agent-command-gh.mjs';
import { inspectPush, inspectTag, noteSwitch } from './agent-command-push.mjs';
import { deny } from './agent-command-verdicts.mjs';
import { invocation, programName, readCommands, shellCommands } from './agent-command-words.mjs';
import { HOOK_TOOLS, runHook } from './agent-hook-input.mjs';
import { isMainModule } from './is-main.mjs';
import { namesRepository, WORKTREE_FOLDER } from './repository-identity.mjs';

export { HOOK_TOOLS };

const GIT_TIMEOUT_MS = 5000;
const DEPTH_LIMIT = 3;
const CHANGE_FOLDER = ['cd', 'chdir', 'set-location', 'sl', 'pushd', 'push-location'];
const NPM_VALUED_FLAGS = new Set([
  '--prefix',
  '-C',
  '--workspace',
  '-w',
  '--registry',
  '--tag',
  '--access',
  '--otp',
  '--loglevel',
  '--cache',
  '--userconfig',
]);

/** Runs a read-only `git` query in `dir`, returning trimmed stdout or null on error. */
export function gitValue(dir, ...args) {
  try {
    return execFileSync('git', ['-C', dir, ...args], {
      encoding: 'utf8',
      timeout: GIT_TIMEOUT_MS,
      stdio: ['ignore', 'pipe', 'ignore'],
      windowsHide: true,
    }).trim();
  } catch {
    return null;
  }
}

/** Whether `dir` belongs to this repository (`origin` is `oktawianwybieralski/coagent8`). */
export function ownRepository(dir) {
  const url = gitValue(dir, 'remote', 'get-url', 'origin');
  return url !== null && namesRepository(url);
}

/** Real Git reader for branch, tag and checkout checks; tests inject fakes. */
export const gitRepository = {
  pushBranches(dir) {
    const branch = gitValue(dir, 'symbolic-ref', '--quiet', '--short', 'HEAD');
    if (!branch) return [];
    const upstream = gitValue(dir, 'config', `branch.${branch}.merge`);
    return upstream ? [branch, upstream] : [branch];
  },
  mainCheckout(dir) {
    const common = gitValue(dir, 'rev-parse', '--path-format=absolute', '--git-common-dir');
    return common?.endsWith('/.git') ? common.slice(0, -5) : null;
  },
  isMainCheckout(dir) {
    const folders = gitValue(dir, 'rev-parse', '--path-format=absolute', '--git-dir', '--git-common-dir');
    const [own, common] = folders?.split('\n') ?? [];
    return own !== undefined && own === common;
  },
  detaches(dir, name) {
    return (
      !['HEAD', '@'].includes(name) &&
      !existsSync(path.resolve(dir, name)) &&
      gitValue(dir, 'show-ref', '--verify', '--quiet', `refs/heads/${name}`) === null &&
      gitValue(dir, 'rev-parse', '--verify', '--quiet', `${name}^{commit}`) !== null
    );
  },
  hasBranch(dir, name) {
    return ['refs/heads/', 'refs/remotes/origin/'].some(
      prefix =>
        gitValue(dir, 'show-ref', '--verify', '--quiet', prefix + name) !== null &&
        gitValue(dir, 'symbolic-ref', '--quiet', prefix + name) === null,
    );
  },
  hasTag(dir, name) {
    return gitValue(dir, 'show-ref', '--verify', '--quiet', `refs/tags/${name}`) !== null;
  },
  remoteUrl(dir, name) {
    return gitValue(dir, 'remote', 'get-url', '--push', name);
  },
  pushRemote(dir) {
    const branch = gitValue(dir, 'symbolic-ref', '--quiet', '--short', 'HEAD');
    return (
      (branch && gitValue(dir, 'config', `branch.${branch}.pushRemote`)) ||
      gitValue(dir, 'config', 'remote.pushDefault') ||
      (branch && gitValue(dir, 'config', `branch.${branch}.remote`)) ||
      'origin'
    );
  },
};

/** Whether `target` sits directly inside `../coagent8-worktrees/` next to `main`. */
export function inWorktreeFolder(target, main, paths) {
  const parent = paths.dirname(target);
  if (!main) return paths.basename(parent) === WORKTREE_FOLDER;
  const allowed = paths.join(paths.dirname(main), WORKTREE_FOLDER);
  return paths.relative(allowed, parent) === '';
}

function inspectWorktreeAdd(args, place, context) {
  if (args.some(w => w === '--help' || w === '-h')) return undefined;
  const dir = place.cwd;
  const branches = [];
  const positionals = [];
  let detach = false;
  for (let i = 0; i < args.length; i++) {
    const branch = /^-[fdq]*[bB](.*)$/.exec(args[i]);
    if (branch) branches.push(branch[1] || (args[++i] ?? ''));
    else if (args[i] === '--reason') i++;
    else if (args[i] === '--detach' || /^-[fq]*d[fq]*$/.test(args[i])) detach = true;
    else if (!args[i].startsWith('-')) positionals.push(args[i]);
  }
  if (!isOwnPlace(place, context)) return undefined;
  const [typed, branch] = positionals;
  if (typed === undefined) return undefined;
  const folder = folderText(context, typed);
  const paths = pathsOf(context.system);
  const outside = !folder.includes('$') && !inWorktreeFolder(paths.resolve(dir, folder), context.repo.mainCheckout(dir), paths);
  const noBranch = !branches.some(Boolean) && !branch?.includes('$') && !(branch && context.repo.hasBranch(dir, branch));
  if (detach || outside || noBranch) {
    return deny(
      `Rule 14: create worktrees in ../${WORKTREE_FOLDER}/ on a topic branch (for example: git worktree add --no-track -b <type>/<name> ../${WORKTREE_FOLDER}/<type>-<name> origin/develop).`,
    );
  }
  return undefined;
}

function readSwitch(command, args, place, context) {
  if (args.some(w => /^(?:--|-p|--patch|--pathspec-from-file.*)$/.test(w))) return undefined;
  const noted = new Map();
  noteSwitch(command, args, place, { ...context, switched: noted });
  if (!noted.has(place.cwd)) {
    const [target, ...more] = args.filter(w => !w.startsWith('-'));
    return command === 'checkout' && target !== undefined && !more.length && context.repo.detaches(place.cwd, target)
      ? { branch: null, detach: true, unread: false }
      : undefined;
  }
  const branch = noted.get(place.cwd);
  context.switched.set(place.cwd, branch);
  return {
    branch,
    detach: args.some(w => w === '-d' || w === '--detach'),
    unread: branch === null && args.some(w => w === '-' || w.includes('$')),
  };
}

function inspectSwitch(left, place, context) {
  if (!left || left.branch === 'develop') return undefined;
  if (left.branch === null && !left.detach && !left.unread) return undefined;
  if (!isOwnPlace(place, context)) return undefined;
  if (!context.repo.isMainCheckout(place.cwd)) return undefined;
  const rule = `Rule 14: the main checkout stays on develop; make changes in a worktree under ../${WORKTREE_FOLDER}/.`;
  if (left.unread && !left.detach) {
    context.warnings.push(`${rule} The guard cannot tell where this switch leads; check it.`);
    return undefined;
  }
  return deny(rule);
}

function inspectGit(words, context) {
  let place = { cwd: context.cwd, unknown: context.unknown };
  let gitDir;
  let i = 0;
  for (; words[i]?.startsWith('-'); i++) {
    if (words[i] === '-C') place = enter(place, words[++i] ?? '', context);
    else if (words[i] === '--git-dir') gitDir = words[++i] ?? '';
    else if (words[i].startsWith('--git-dir=')) gitDir = words[i].slice(10);
    else if (['-c', '--work-tree', '--namespace'].includes(words[i])) i++;
  }
  const sub = words[i];
  if (sub === 'push') {
    const from = gitDir?.replace(/(^|\/)\.git\/?$/, '');
    const repository = gitDir === undefined ? place : enter(place, from || '.', context);
    return inspectPush(words.slice(i + 1), repository, context);
  }
  if (sub === 'tag') return inspectTag(words.slice(i + 1), place, context);
  if (sub === 'switch' || sub === 'checkout') {
    return inspectSwitch(readSwitch(sub, words.slice(i + 1), place, context), place, context);
  }
  if (sub === 'worktree' && words[i + 1] === 'add') {
    return inspectWorktreeAdd(words.slice(i + 2), place, context);
  }
  return undefined;
}

function inspectNpm(words, context) {
  if (words.some(w => w === '--help' || w === '-h')) return undefined;
  let place = { cwd: context.cwd, unknown: context.unknown };
  const positionals = [];
  for (let i = 0; i < words.length; i++) {
    const word = words[i];
    if (word === '--prefix' || word === '-C') {
      place = enter(place, words[++i] ?? '', context);
    } else if (word.startsWith('--prefix=')) {
      place = enter(place, word.slice(9), context);
    } else if (NPM_VALUED_FLAGS.has(word)) {
      i++;
    } else if (!word.startsWith('-')) {
      positionals.push(word.toLowerCase());
    }
  }
  if (!isOwnPlace(place, context)) return undefined;

  const [sub, action] = positionals;
  if (sub === 'publish') {
    const dryRun = words.some(w => w === '--dry-run' || /^--dry-run=(?:true|1)$/i.test(w));
    if (!dryRun) {
      return deny('Rule 12: npm publish stays with the owner; agents may only run npm publish --dry-run.');
    }
    return undefined;
  }
  if ((sub === 'dist-tag' || sub === 'dist-tags') && ['add', 'rm', 'remove'].includes(action)) {
    return deny(`Rule 12: npm dist-tag ${action} stays with the owner.`);
  }
  if (sub === 'deprecate') {
    return deny('Rule 12: npm deprecate stays with the owner.');
  }
  return undefined;
}

const child = context => ({
  ...context,
  variables: new Map(context.variables),
  stack: [...context.stack],
});

function follow(name, args, env, context) {
  const { stack } = context;
  if (name === '' || name === 'export') {
    const exported = args.map(arg => /^([A-Za-z_]\w*)=(.*)$/.exec(arg));
    for (const [variable, value] of [...Object.entries(env), ...exported.filter(Boolean).map(found => found.slice(1))]) {
      assign(context, variable, value);
      if (name === 'export' && variable === 'GH_REPO') context.ghRepo = literal(context, value);
    }
  } else if (name === 'for' || name === 'read') {
    const names = name === 'for' ? args.slice(0, 1) : args.filter(a => !a.startsWith('-'));
    for (const variable of names) assign(context, variable, '$');
  } else if (CHANGE_FOLDER.includes(name)) {
    const folder = args.find(arg => arg === '-' || !arg.startsWith('-'));
    const place = { cwd: context.cwd, unknown: context.unknown };
    if (name === 'pushd' || name === 'push-location') stack.push(place);
    if (folder) Object.assign(context, enter(place, folder, context));
  } else if (name === 'popd' || name === 'pop-location') {
    Object.assign(context, stack.pop() ?? { unknown: true });
  }
}

function walk(commands, context, depth) {
  if (depth > DEPTH_LIMIT) return undefined;
  for (const command of commands) {
    const within = walk(command.inner, context.shell === 'powershell' ? context : child(context), depth + 1);
    if (within) return within;
    assignPowerShell(context, command.words);
    const assignment = /^\$env:GH_REPO\s*=\s*(.*)$/i.exec(command.words.join(' '));
    if (assignment) {
      context.ghRepo = literal(context, assignment[1]);
      continue;
    }
    const call = { ...invocation(command.words), open: command.open };
    const [program, ...args] = call.words;
    const name = programName(program);
    follow(name, args, call.env, context);
    const script = walk(
      shellCommands({ words: call.words, open: call.open, fed: command.fed }),
      { ...child(context), ghRepo: ghRepoOf(call, context) },
      depth + 1,
    );
    if (script) return script;

    let found;
    if (name === 'git') found = inspectGit(args, context);
    else if (name === 'gh') found = inspectGh(args, call, context);
    else if (name === 'npm') found = inspectNpm(args, context);

    if (found?.kind === 'checkout') {
      found = inspectSwitch({ branch: null, detach: true, unread: false }, { cwd: context.cwd, unknown: context.unknown }, context);
    }
    if (found?.kind === 'deny') return found;
  }
  return undefined;
}

/**
 * Classifies one shell command without network access. Commands acting on other
 * repositories, and commands in which it reads no forbidden call, are allowed.
 *
 * @param {string} command
 * @param {string} [cwd]
 * @param {(dir: string) => boolean} [isOwn]
 * @param {typeof gitRepository} [repo]
 * @param {'bash' | 'powershell'} [shell]
 * @param {{ platform: string, home: string }} [system]
 */
export function inspectCommand(
  command,
  cwd = process.cwd(),
  isOwn = ownRepository,
  repo = gitRepository,
  shell = 'bash',
  system = thisSystem(),
) {
  const context = {
    cwd,
    unknown: false,
    variables: homeVariables(shell, system),
    switched: new Map(),
    stack: [],
    shell,
    system,
    isOwn,
    repo,
    warnings: [],
  };
  const decision = walk(readCommands(command, shell), context, 0) ?? { kind: 'allow' };
  return context.warnings.length ? { ...decision, warnings: context.warnings } : decision;
}

function commandShell(tool, input) {
  if (input.tool_name === 'PowerShell') return 'powershell';
  if (tool === 'claude' && input.tool_name === 'Bash') return 'bash';
  return process.platform === 'win32' ? 'powershell' : 'bash';
}

/** Evaluates one hook stdin payload and returns denial reasons (empty to allow). */
export function hookFailures(tool, raw, { isOwn = ownRepository, repo = gitRepository, warn = () => {} } = {}) {
  try {
    const input = JSON.parse(raw);
    const command = HOOK_TOOLS[tool].command(input);
    if (typeof command !== 'string') {
      throw new Error(`the ${tool} hook input names no shell command`);
    }
    const folder = HOOK_TOOLS[tool].folder(input);
    const decision = inspectCommand(command, folder, isOwn, repo, commandShell(tool, input));
    if (decision.kind === 'deny') return [decision.reason];
    for (const warning of decision.warnings ?? []) warn(warning);
    return [];
  } catch (error) {
    return [`Command guard UNKNOWN; check the command and tell the owner: ${error.message}`];
  }
}

/** Computes stdout, stderr and exitCode for one hook invocation. */
export function hookAnswer(args, raw, deps) {
  const at = args.indexOf('--tool');
  const tool = at >= 0 ? args[at + 1] : 'claude';
  if (!Object.hasOwn(HOOK_TOOLS, tool ?? '')) {
    return {
      stdout: '',
      stderr: `Command guard UNKNOWN; tell the owner: unknown --tool ${tool}, expected one of ${Object.keys(HOOK_TOOLS).join(', ')}.`,
      exitCode: 2,
    };
  }
  const warnings = [];
  const failures = hookFailures(tool, raw, { ...deps, warn: warning => warnings.push(warning) });
  return {
    stdout: HOOK_TOOLS[tool].answer(failures, warnings),
    stderr: '',
    exitCode: 0,
  };
}

if (isMainModule(import.meta.url)) {
  runHook(hookAnswer);
}
