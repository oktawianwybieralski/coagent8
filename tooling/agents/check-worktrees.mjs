// Worktree audit (rule 14 "Worktrees and local files", #368): lists leftovers in
// `../coagent8-worktrees/` and next to the main checkout, and deletes nothing.
// Pure classification rules live in `check-worktrees-decisions.mjs`.
//
// Usage:
//   `node tooling/agents/check-worktrees.mjs [--offline]`
//     exits 0 when clean, 1 on findings, 2 on audit error
//   `node tooling/agents/check-worktrees.mjs --hook session-start [--offline]`
//     prints SessionStart JSON (one short line on error) and exits 0

import { execFileSync } from 'node:child_process';
import { lstatSync, readdirSync, realpathSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  audit,
  countIgnored,
  hookOutput,
  PACKAGE_NAME,
  report,
  samePath,
  TASK_NOTES,
  WORKTREE_FOLDER,
} from './check-worktrees-decisions.mjs';
import { isMainModule } from './is-main.mjs';
import { REPOSITORY } from './repository-identity.mjs';

const NETWORK_TIMEOUT_MS = 10000;
const LOCAL_TIMEOUT_MS = 5000;
const SIBLING_TIMEOUT_MS = 1000;
const SIBLINGS_BUDGET_MS = 3000;
const DEADLINE_MS = 30000;
const HOOK_LIMIT_MS = 35000;
const MERGED_PR_LIMIT = 5000;
const MARKER_LIMIT_BYTES = 64 * 1024;
const NOTES_ENTRY_LIMIT = 2000;

let deadline = Infinity;

function budget(limit) {
  const left = deadline - Date.now();
  if (left <= 0) throw new Error('the audit ran out of time');
  return Math.min(limit, left);
}

function git(args, limit = LOCAL_TIMEOUT_MS) {
  const out = execFileSync('git', args, {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: budget(limit),
    windowsHide: true,
  });
  return args.includes('-z') ? out : out.trim();
}

function listWorktrees() {
  return git(['worktree', 'list', '--porcelain', '-z'])
    .split('\0\0')
    .filter(Boolean)
    .map(block => {
      const lines = block.split('\0');
      const value = key => lines.find(l => l.startsWith(`${key} `))?.slice(key.length + 1);
      const ref = value('branch');
      return {
        path: value('worktree'),
        head: value('HEAD'),
        branch: ref ? ref.replace(/^refs\/heads\//, '') : null,
        prunable: lines.some(l => l.startsWith('prunable')),
      };
    });
}

function readMergedHeads() {
  try {
    const out = execFileSync(
      'gh',
      [
        'pr',
        'list',
        '--repo',
        REPOSITORY,
        '--state',
        'merged',
        '--limit',
        String(MERGED_PR_LIMIT),
        '--json',
        'headRefName,headRefOid,baseRefName',
      ],
      {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: budget(NETWORK_TIMEOUT_MS),
        windowsHide: true,
      },
    );
    const prs = JSON.parse(out);
    if (prs.length >= MERGED_PR_LIMIT) {
      throw new Error(`${prs.length} merged PRs reach the query limit`);
    }
    const heads = new Map();
    for (const pr of prs.filter(p => p.baseRefName === 'develop')) {
      if (!heads.has(pr.headRefName)) heads.set(pr.headRefName, new Set());
      heads.get(pr.headRefName).add(pr.headRefOid);
    }
    return heads;
  } catch (error) {
    throw new Error(`gh pr list failed: ${String(error.message ?? error).split('\n')[0]}`);
  }
}

// Reads a small marker file without following links (a link could reach `.env`).
function readMarker(root, ...parts) {
  try {
    budget(LOCAL_TIMEOUT_MS);
    let file = root;
    let stat;
    for (const part of parts) {
      file = path.join(file, part);
      stat = lstatSync(file);
      if (stat.isSymbolicLink()) return null;
    }
    if (stat.isDirectory()) return undefined;
    if (stat.size > MARKER_LIMIT_BYTES) return null;
    return readFileSync(file, 'utf8');
  } catch (error) {
    return error.code === 'ENOENT' || error.code === 'ENOTDIR' ? undefined : null;
  }
}

function packageName(dir) {
  const text = readMarker(dir, 'package.json');
  if (typeof text !== 'string') return text;
  try {
    return JSON.parse(text).name ?? undefined;
  } catch {
    return null;
  }
}

function linksToRepository(dir, mainRoot) {
  const text = readMarker(dir, '.git');
  if (text === null) return null;
  if (!text?.startsWith('gitdir:')) return false;
  const target = path.resolve(dir, text.slice('gitdir:'.length).trim());
  return samePath(target).startsWith(samePath(path.join(mainRoot, '.git', 'worktrees')) + path.sep);
}

/**
 * Checks whether a sibling directory with a `.git` folder contains any of this
 * repository's root commits via `git cat-file -e <root>^{commit}` within
 * `timeoutMs`.
 *
 * @param {string} dir
 * @param {Iterable<string>} roots
 * @param {number} [timeoutMs]
 * @returns {boolean}
 */
export function clonesRepository(dir, roots, timeoutMs = SIBLING_TIMEOUT_MS) {
  try {
    if (!lstatSync(path.join(dir, '.git')).isDirectory()) return false;
  } catch {
    return false;
  }
  const perCall = Math.min(timeoutMs, Math.max(1, deadline - Date.now()));
  for (const root of roots) {
    try {
      execFileSync('git', ['-C', dir, 'cat-file', '-e', `${root}^{commit}`], {
        stdio: 'ignore',
        timeout: perCall,
        windowsHide: true,
      });
      return true;
    } catch {
      // Missing object, unreadable repository, or per-sibling timeout.
    }
  }
  return false;
}

/**
 * Checks that a `.task/` folder holds only regular files and subfolders, with
 * no links/junctions, no `.git` entry (any case) and at most `NOTES_ENTRY_LIMIT`
 * entries. Never reads file contents.
 *
 * @param {string} dir
 * @returns {boolean}
 */
export function holdsOnlyNotes(dir) {
  try {
    budget(LOCAL_TIMEOUT_MS);
    if (!lstatSync(dir).isDirectory()) return false;
    const pending = [dir];
    let seen = 0;
    while (pending.length) {
      budget(LOCAL_TIMEOUT_MS);
      const current = pending.pop();
      for (const entry of readdirSync(current, { withFileTypes: true })) {
        seen += 1;
        if (seen > NOTES_ENTRY_LIMIT) return false;
        if (entry.name.toLowerCase() === '.git') return false;
        if (entry.isDirectory()) pending.push(path.join(current, entry.name));
        else if (!entry.isFile()) return false;
      }
    }
    return true;
  } catch {
    return false;
  }
}

function fail(what, error) {
  throw new Error(`${what} failed: ${String(error.message ?? error).split('\n')[0]}`);
}

function readState({ offline }) {
  deadline = Date.now() + DEADLINE_MS;
  let live = null;
  if (!offline) {
    try {
      live = new Map(
        git(['ls-remote', '--heads', 'origin'], NETWORK_TIMEOUT_MS)
          .split('\n')
          .filter(Boolean)
          .map(line => {
            const [sha, ref] = line.split('\t');
            return [ref.replace(/^refs\/heads\//, ''), sha];
          }),
      );
    } catch (error) {
      fail('git ls-remote origin', error);
    }
    try {
      if (live.size > 0) {
        git(['fetch', '--quiet', '--no-prune', '--no-write-fetch-head', 'origin', ...live.values()], NETWORK_TIMEOUT_MS);
      }
    } catch (error) {
      fail('git fetch origin', error);
    }
  }
  const mergedHeads = offline ? null : readMergedHeads();
  const [main, ...rest] = listWorktrees();
  const mainRoot = path.resolve(main.path);
  const parent = path.dirname(mainRoot);
  const folder = path.join(parent, WORKTREE_FOLDER);

  const upstreamTrack = Object.fromEntries(
    git(['for-each-ref', 'refs/heads', '--format=%(refname:short)\t%(upstream)\t%(upstream:track)'])
      .split('\n')
      .filter(Boolean)
      .map(line => {
        const [name, upstream, track] = line.split('\t');
        if (!live) return [name, track ?? ''];
        const tracked = (upstream ?? '').match(/^refs\/remotes\/origin\/(.+)$/)?.[1];
        return [name, tracked && !live.has(tracked) ? '[gone]' : ''];
      }),
  );

  const lines = args => {
    try {
      return git(args).split('\n').filter(Boolean);
    } catch {
      return null;
    }
  };

  function unpushed(head) {
    if (!live) return null;
    if (live.size === 0) return 1;
    return lines(['rev-list', '--max-count=1', head, '--not', ...live.values()])?.length ?? null;
  }

  const worktrees = rest.map(w => {
    if (w.prunable) {
      return { ...w, dirty: 0, ignoredWork: 0, envFiles: 0, unpushed: unpushed(w.head) };
    }
    const status = lines(['-C', w.path, 'status', '--porcelain', '--untracked-files=normal', '--ignore-submodules=none']);
    const hidden = lines(['-C', w.path, 'ls-files', '-v'])?.filter(line => /^([a-z]|S) /.test(line)).length;
    let ignored;
    try {
      ignored = git(['-C', w.path, 'ls-files', '-z', '--others', '--ignored', '--exclude-standard', '--directory'])
        .split('\0')
        .filter(Boolean);
    } catch {
      ignored = null;
    }
    return {
      ...w,
      dirty: status && hidden !== undefined ? status.length + hidden : null,
      ...countIgnored(ignored, Boolean(ignored?.includes(TASK_NOTES)) && holdsOnlyNotes(path.join(w.path, TASK_NOTES))),
      unpushed: unpushed(w.head),
    };
  });

  const roots = new Set(git(['rev-list', '--max-parents=0', 'HEAD']).split('\n').filter(Boolean));
  const siblingsDeadline = Math.min(deadline, Date.now() + SIBLINGS_BUDGET_MS);
  const siblingEntries = readdirSync(parent, { withFileTypes: true }).filter(d => d.name !== WORKTREE_FOLDER);
  const siblings = [];
  let uncheckedSiblings = 0;
  for (let i = 0; i < siblingEntries.length; i += 1) {
    const remaining = siblingsDeadline - Date.now();
    if (remaining <= 0) {
      uncheckedSiblings = siblingEntries.length - i;
      break;
    }
    const d = siblingEntries[i];
    const dir = path.join(parent, d.name);
    let isDirectory = d.isDirectory();
    let real = dir;
    if (d.isSymbolicLink()) {
      try {
        real = realpathSync(dir);
        isDirectory = statSync(real).isDirectory();
      } catch {
        continue;
      }
    }
    if (!isDirectory) continue;
    const link = linksToRepository(real, mainRoot) === true;
    const pkg = packageName(real);
    const clone = !link && pkg !== PACKAGE_NAME ? clonesRepository(real, roots, Math.min(SIBLING_TIMEOUT_MS, remaining)) : false;
    if (pkg === PACKAGE_NAME || link || clone) {
      siblings.push({
        name: d.name,
        packageName: pkg,
        worktreeLink: link || clone,
      });
    }
  }

  let folderStat;
  try {
    folderStat = lstatSync(folder);
  } catch (error) {
    if (error.code !== 'ENOENT') fail(`reading ${folder}`, error);
  }
  if (folderStat && !folderStat.isDirectory()) {
    throw new Error(`${folder} is not a folder`);
  }
  const worktreeFolderEntries = folderStat
    ? readdirSync(folder, { withFileTypes: true })
        .filter(d => d.isDirectory() || d.isSymbolicLink())
        .map(d => d.name)
    : [];

  return { mainRoot, worktrees, upstreamTrack, mergedHeads, siblings, worktreeFolderEntries, uncheckedSiblings };
}

function run(offline) {
  try {
    const state = readState({ offline });
    const note =
      state.uncheckedSiblings > 0
        ? `${state.uncheckedSiblings} sibling folder(s) beside the repository were not checked (time limit reached).`
        : '';
    return note ? { findings: audit(state), note } : { findings: audit(state) };
  } catch (error) {
    return { error: String(error.message ?? error).split('\n')[0] };
  }
}

function runBounded(offline) {
  try {
    const out = execFileSync(process.execPath, [fileURLToPath(import.meta.url), '--json', ...(offline ? ['--offline'] : [])], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: HOOK_LIMIT_MS,
      windowsHide: true,
    });
    return JSON.parse(out);
  } catch (error) {
    return {
      error: `the audit did not finish within ${HOOK_LIMIT_MS / 1000} s: ${String(error.message ?? error).split('\n')[0]}`,
    };
  }
}

if (isMainModule(import.meta.url)) {
  const hookIndex = process.argv.indexOf('--hook');
  const hook = hookIndex >= 0 ? process.argv[hookIndex + 1] : undefined;
  const offline = process.argv.includes('--offline');
  if (process.argv.includes('--json')) {
    process.stdout.write(JSON.stringify(run(offline)));
  } else if (hook === 'session-start') {
    const output = hookOutput(hook, runBounded(offline));
    if (output) process.stdout.write(`${output}\n`);
  } else if (hookIndex >= 0) {
    process.stderr.write(`unknown hook: ${hook ?? ''}\n`);
    process.exit(2);
  } else {
    const result = run(offline);
    if ('error' in result) {
      process.stderr.write(`could not audit: ${result.error}\n`);
      process.exit(2);
    }
    const body = result.findings.length ? report(result.findings) : 'No leftovers next to the repository.';
    process.stdout.write(`${body}${result.note ? `\n${result.note}` : ''}\n`);
    process.exit(result.findings.length ? 1 : 0);
  }
}
