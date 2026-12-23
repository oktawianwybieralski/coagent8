// Push, tag and branch-tracking checks for `git` commands in coagent8 (#368):
// - core rule 02 / rule 16: no push to `develop` or release line `X.Y.x`; no
//   bare `--force`, `-f`, `+ref`, or `--force-with-lease` without `=<ref>:<sha>`;
// - rule 12: no push of `v*` tags, `--tags`, `--mirror` or `--all`; no creating
//   a `v*` tag with `git tag`.

import { isOwnPlace } from './agent-command-folders.mjs';
import { deny } from './agent-command-verdicts.mjs';
import { namesRepository } from './repository-identity.mjs';

const HEX_SHA = /^[0-9a-f]{4,64}$/i;
const RELEASE_LINE = /^\d+\.\d+\.x$/;

function wildcardRegex(ref) {
  const literal = ref.replace(/[.+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`^${literal.replaceAll('*', '.*')}$`);
}

/**
 * Whether a destination ref is `develop`, a release line `X.Y.x`, or a wildcard
 * pattern that covers `develop` or `1.0.x`.
 *
 * @param {string} ref
 * @returns {boolean}
 */
export function isProtectedBranch(ref) {
  if (!ref) return false;
  const bare = ref.replace(/^(?:refs\/)?heads\//, '');
  if (RELEASE_LINE.test(bare)) return true;
  const pattern = wildcardRegex(ref);
  return ['develop', 'heads/develop', 'refs/heads/develop', '1.0.x', 'heads/1.0.x', 'refs/heads/1.0.x'].some(name => pattern.test(name));
}

/**
 * Whether a push refspec targets a `v*` tag (explicit `refs/tags/v*`, wildcard
 * tag refspec, `v<digit>...` / `v*` name, or an existing local `v*` tag).
 */
function targetsReleaseTag(refspec, place, context) {
  const cleaned = refspec.replace(/^\+/, '');
  const [source, destination] = cleaned.split(':');
  const targets = destination !== undefined ? [destination, source] : [source];
  for (const target of targets) {
    if (!target) continue;
    if (/^(?:refs\/)?tags\//.test(target)) {
      const tagName = target.replace(/^(?:refs\/)?tags\//, '');
      if (tagName.startsWith('v') || tagName.startsWith('*')) return true;
      continue;
    }
    if (/^v(?:\d|\*)/.test(target) && !target.includes('/')) return true;
    if (target.startsWith('v') && !place.unknown && context.repo.hasTag?.(place.cwd, target)) return true;
  }
  return false;
}

function parsePushParts(args) {
  const flags = [];
  const positionals = [];
  const valued = ['-o', '--push-option', '--exec', '--receive-pack'];
  let repo;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--repo') repo = args[++i];
    else if (args[i].startsWith('--repo=')) repo = args[i].slice(7);
    else if (valued.includes(args[i])) i++;
    else (args[i].startsWith('-') ? flags : positionals).push(args[i]);
  }
  const [remote = repo, ...rawRefspecs] = positionals;
  // Normalize `git push origin tag v1.0.0` shorthand into `refs/tags/v1.0.0`.
  const refspecs = [];
  for (let i = 0; i < rawRefspecs.length; i++) {
    if (rawRefspecs[i] === 'tag' && rawRefspecs[i + 1]) {
      refspecs.push(`refs/tags/${rawRefspecs[++i]}`);
    } else {
      refspecs.push(rawRefspecs[i]);
    }
  }
  return { flags, remote, refspecs };
}

/**
 * Whether a `git push` from `place` targets this repository. Resolves a named
 * remote (or the branch's configured push remote, defaulting to `origin`) via
 * `context.repo.remoteUrl`, falling back to `isOwnPlace` if unreadable.
 */
export function pushesThisRepository(args, place, context) {
  const { remote } = parsePushParts(args);
  if (/[:/\\]/.test(remote ?? '')) return namesRepository(remote);
  if (place.unknown) return false;
  const remoteName = remote ?? context.repo.pushRemote?.(place.cwd) ?? 'origin';
  const url = context.repo.remoteUrl?.(place.cwd, remoteName);
  if (url) return namesRepository(url);
  return isOwnPlace(place, context);
}

const CREATE = /^(?:-[fqmt]*[cCbB]|--(?:create|force-create|orphan)(?:=|$))(.*)$/;

/** Records the branch a `git switch` or `git checkout` moves `place.cwd` to. */
export function noteSwitch(command, args, place, context) {
  if (args.includes('--')) return;
  const create = args.findIndex(w => CREATE.test(w));
  const names = args.filter(w => !w.startsWith('-'));
  const leaves = args.some(w => /^(?:-|-d|--detach)$/.test(w));
  if (create < 0 && !names.length && !leaves) return;
  let branch = null;
  if (create >= 0) branch = CREATE.exec(args[create])[1] || (args[create + 1] ?? null);
  else if (names.length === 1 && !leaves) {
    branch = names[0];
    if (args.some(w => w === '-t' || w === '--track')) branch = branch.replace(/^[^/]+\//, '');
    else if (command === 'checkout' && !branch.includes('$') && !context.repo.hasBranch(place.cwd, branch)) return;
  }
  context.switched.set(place.cwd, branch?.includes('$') ? null : branch);
}

function currentBranches(place, context) {
  if (place.unknown) return [];
  const switched = context.switched.get(place.cwd);
  if (switched === undefined) return context.repo.pushBranches(place.cwd).map(String);
  return switched === null ? [] : [switched];
}

function isValidExplicitLease(flag) {
  if (!flag.startsWith('--force-with-lease=')) return false;
  const value = flag.slice('--force-with-lease='.length);
  const colon = value.indexOf(':');
  if (colon <= 0) return false;
  const ref = value.slice(0, colon);
  const expect = value.slice(colon + 1);
  if (!expect) return false;
  if (!ref.includes('$') && /\s/.test(ref)) return false;
  return HEX_SHA.test(expect) || expect.includes('$');
}

function hasUnsafeForce(flags, refspecs) {
  if (refspecs.some(spec => spec.startsWith('+'))) return true;
  for (const flag of flags) {
    if (flag === '--force') return true;
    if (/^-[^-]*f/.test(flag)) return true;
    if (flag === '--force-with-lease') return true;
    if (flag.startsWith('--force-with-lease=') && !isValidExplicitLease(flag)) return true;
  }
  return false;
}

/**
 * Inspects a `git push` targeting this repository. Returns a denial verdict or
 * undefined when allowed.
 */
export function inspectPush(args, place, context) {
  if (args.some(w => w === '--help' || w === '-h')) return undefined;
  if (!pushesThisRepository(args, place, context)) return undefined;
  const { flags, refspecs } = parsePushParts(args);

  if (flags.some(f => ['--tags', '--mirror', '--all'].includes(f))) {
    return deny('Rule 12 / core rule 02: do not push with --tags, --mirror or --all; push only your topic branch.');
  }
  if (flags.includes('--branches')) {
    return deny('Core rule 02 / rule 16: do not push with --branches; it reaches protected branches. Push only your topic branch.');
  }

  if (flags.includes('--prune') && refspecs.some(spec => /(?:^|:)\+?(?:refs\/)?tags\//.test(spec))) {
    return deny('Rule 12 / rule 17: do not push with --prune on tag refspecs; tags are never deleted.');
  }

  let branches;
  const current = () => (branches ??= currentBranches(place, context));

  if (refspecs.length === 0) {
    if (current().some(isProtectedBranch)) {
      return deny(
        'Core rule 02 / rule 16: no direct push to develop or a release line X.Y.x; push a topic branch and open a pull request.',
      );
    }
  } else {
    for (const refspec of refspecs) {
      if (targetsReleaseTag(refspec, place, context)) {
        return deny('Rule 12: pushing release tags (v*) stays with the owner.');
      }
      const [source, destination] = refspec.replace(/^\+/, '').split(':');
      const reachesProtected =
        refspec === ':' ||
        (destination !== undefined
          ? isProtectedBranch(destination)
          : ['HEAD', '@'].includes(source)
            ? isProtectedBranch(current()[0] ?? '')
            : isProtectedBranch(source));
      if (reachesProtected) {
        return deny(
          'Core rule 02 / rule 16: no direct push to develop or a release line X.Y.x; push a topic branch and open a pull request.',
        );
      }
    }
  }

  if (hasUnsafeForce(flags, refspecs)) {
    return deny(
      'Core rule 02: no bare --force, -f, +ref or bare --force-with-lease; use --force-with-lease=<branch>:<sha> --force-if-includes.',
    );
  }
  return undefined;
}

const TAG_NON_CREATE = new Set([
  '-l',
  '--list',
  '-n',
  '-v',
  '--verify',
  '-d',
  '--delete',
  '--contains',
  '--no-contains',
  '--merged',
  '--no-merged',
  '--points-at',
  '--sort',
  '-h',
  '--help',
]);
const TAG_VALUED = new Set([
  '-m',
  '--message',
  '-F',
  '--file',
  '-u',
  '--local-user',
  '--cleanup',
  '--format',
  '--color',
  '--column',
  '--trailer',
]);

/**
 * Inspects `git tag` in this repository. Refuses creating a `v*` tag (rule 12),
 * while allowing listing, verifying and non-`v*` tags.
 */
export function inspectTag(args, place, context) {
  if (!isOwnPlace(place, context)) return undefined;
  let positional;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--') {
      if (positional === undefined) positional = args[i + 1];
      break;
    }
    if (TAG_NON_CREATE.has(arg) || /^--(?:list|contains|no-contains|merged|no-merged|points-at|sort)=/.test(arg)) return undefined;
    if (/^-n\d*$/.test(arg) || /^-[a-zA-Z]*[lvdh]/.test(arg)) return undefined;
    if (TAG_VALUED.has(arg) || /^-[a-zA-Z]*[mFu]$/.test(arg)) {
      i++;
      continue;
    }
    if (arg.startsWith('-')) continue;
    if (positional === undefined) positional = arg;
  }
  if (positional && /^v/.test(positional)) {
    return deny('Rule 12: creating release tags (v*) stays with the owner.');
  }
  return undefined;
}
