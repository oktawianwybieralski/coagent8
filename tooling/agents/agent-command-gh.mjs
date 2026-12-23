// Rules for `gh` commands in coagent8 (rules 12 and 14, #368):
// - refuses `gh release create`, `gh release delete`, and `gh release edit --draft=false`;
//   allows `gh release view|download|list` and editing notes of a draft;
// - refuses `gh workflow run` for `npm-publish.yml`; allows other publish workflows
//   for already published releases (rule 12);
// - flags `gh pr checkout` so the guard protects the main checkout's `develop` branch;
// - allows `gh pr merge` (GitHub rulesets enforce CI).

import { isOwnPlace, literal } from './agent-command-folders.mjs';
import { deny } from './agent-command-verdicts.mjs';
import { REPOSITORY } from './repository-identity.mjs';

function repoFlag(words, i) {
  if (words[i] === '-R' || words[i] === '--repo') return { value: words[i + 1], length: 2 };
  const inline = /^(?:--repo=|-R=?)(.+)$/.exec(words[i]);
  return inline ? { value: inline[1], length: 1 } : undefined;
}

function slug(value) {
  const parts = (value ?? '').toLowerCase().split('/').filter(Boolean);
  return parts.length >= 2 ? parts.slice(-2).join('/') : value?.toLowerCase();
}

function ghTarget(words, ghRepo) {
  for (let i = 0; i < words.length; i++) {
    const flag = repoFlag(words, i);
    if (flag) return slug(flag.value);
  }
  for (const word of words) {
    const url = word.match(/^https?:\/\/[^/]+\/([^/]+\/[^/]+)\/(?:pull|issues|releases)\b/i);
    if (url) return url[1].toLowerCase();
    const api = word.match(/^\/?repos\/([^/]+)\/([^/?]+)/i);
    if (api && api[1] !== '{owner}' && words.includes('api')) return `${api[1]}/${api[2]}`.toLowerCase();
  }
  return ghRepo ? slug(ghRepo) : undefined;
}

/** The `GH_REPO` environment variable visible for `call` in `context`. */
export const ghRepoOf = (call, context) => (Object.hasOwn(call.env, 'GH_REPO') ? literal(context, call.env.GH_REPO) : context.ghRepo);

function publishesDraft(args) {
  for (let i = 2; i < args.length; i++) {
    const arg = args[i];
    if (/^--draft=(?:false|0|no)$/i.test(arg)) return true;
    if (arg === '--draft' && /^(?:false|0|no)$/i.test(args[i + 1] ?? '')) return true;
  }
  return false;
}

function isNpmPublishWorkflow(workflow) {
  const normalized = (workflow ?? '').trim().toLowerCase().replaceAll('\\', '/');
  return (
    normalized === 'npm-publish.yml' ||
    normalized === 'npm-publish' ||
    normalized === 'npm publish' ||
    normalized.endsWith('/npm-publish.yml')
  );
}

function workflowRunTarget(args) {
  const valued = new Set(['-r', '--ref', '-f', '--raw-field', '-F', '--field']);
  for (let i = 2; i < args.length; i++) {
    const arg = args[i];
    if (valued.has(arg)) {
      i++;
      continue;
    }
    if (arg.startsWith('-')) continue;
    return arg;
  }
  return undefined;
}

/**
 * Inspects one `gh` invocation (`words` are arguments after `gh`). Returns a
 * denial verdict, `{ kind: 'checkout' }` for `gh pr checkout`, or undefined.
 */
export function inspectGh(words, call, context) {
  const target = ghTarget(words, ghRepoOf(call, context));
  if (target ? target !== REPOSITORY : !isOwnPlace({ cwd: context.cwd, unknown: context.unknown }, context)) return undefined;

  const clean = [];
  for (let i = 0; i < words.length; i++) {
    const flag = repoFlag(words, i);
    if (flag) i += flag.length - 1;
    else clean.push(words[i]);
  }
  const args = clean.map(word => word.toLowerCase());
  if (args.includes('--help') || args.includes('-h')) return undefined;

  if (args[0] === 'release') {
    if (args[1] === 'create' || args[1] === 'delete') {
      return deny(`Rule 12: gh release ${args[1]} stays with the owner.`);
    }
    if (args[1] === 'edit' && publishesDraft(clean)) {
      return deny('Rule 12: publishing a GitHub Release (--draft=false) stays with the owner; editing draft notes is allowed.');
    }
    return undefined;
  }

  if (args[0] === 'workflow' && args[1] === 'run') {
    const workflow = workflowRunTarget(clean);
    if (isNpmPublishWorkflow(workflow)) {
      return deny('Rule 12: dispatching npm-publish.yml stays with the owner.');
    }
    return undefined;
  }

  if (args[0] === 'pr' && args[1] === 'checkout') {
    return { kind: 'checkout' };
  }
  return undefined;
}
