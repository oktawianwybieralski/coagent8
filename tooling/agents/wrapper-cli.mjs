// Shared CLI for the Claude Code wrapper generators (`--check`, `--write`, `--root`).

import path from 'node:path';

/**
 * Parses wrapper CLI arguments. Defaults to check mode (`write: false`);
 * throws on unknown flags, missing `--root` path, or `--write` with `--check`.
 *
 * @param {string[]} argv
 * @param {string} defaultRoot
 * @returns {{ write: boolean, root: string }}
 */
export function parseWrapperArgs(argv, defaultRoot) {
  let write = false;
  let check = false;
  let root = defaultRoot;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--write') {
      write = true;
    } else if (arg === '--check') {
      check = true;
    } else if (arg === '--root') {
      const value = argv[i + 1];
      if (!value || value.startsWith('--')) {
        throw new Error('--root requires a directory path');
      }
      root = path.resolve(value);
      i += 1;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  if (write && check) {
    throw new Error('--write and --check cannot be combined');
  }
  return { write, root };
}

/**
 * Formats wrapper problems for a failing check, appending the sync command when
 * at least one problem is fixable by `--write` (not `foreign`).
 *
 * @param {Array<{ kind: string, message: string }>} problems
 * @param {{ noun: string, sourceDir: string, targetDir: string, fixCommand: string }} generator
 * @returns {string}
 */
export function describeWrapperProblems(problems, generator) {
  const syncable = problems.some(problem => problem.kind !== 'foreign');
  return (
    `${problems.map(problem => problem.message).join('\n')}\n` +
    (syncable
      ? `Claude Code ${generator.noun} wrappers are out of date with ${generator.sourceDir}; run \`${generator.fixCommand}\` and commit ${generator.targetDir}.\n`
      : '')
  );
}

/**
 * Executes a wrapper generator from CLI arguments and exits 1 on failure.
 *
 * @param {string[]} argv
 * @param {{ label: string, noun: string, sourceDir: string, targetDir: string, fixCommand: string, defaultRoot: string, findProblems: Function, writeWrappers: Function }} generator
 */
export function runWrapperCli(argv, generator) {
  try {
    const { write, root } = parseWrapperArgs(argv, generator.defaultRoot);
    if (write) {
      const result = generator.writeWrappers(root);
      process.stdout.write(`${generator.label}: ${result.count} wrappers written in ${generator.targetDir}, ${result.changed} changed.\n`);
      return;
    }
    const { count, problems } = generator.findProblems(root);
    if (problems.length > 0) {
      process.stderr.write(describeWrapperProblems(problems, generator));
      process.exit(1);
    }
    process.stdout.write(`${generator.label}: ${count} wrappers in ${generator.targetDir}, up to date.\n`);
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    process.exit(1);
  }
}
