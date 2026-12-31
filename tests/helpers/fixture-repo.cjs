const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

/** Creates a Git work tree under `dir` with one committed file, `a.ts`, and returns its path. */
function fixtureRepo(dir) {
  const repo = fs.mkdtempSync(path.join(dir, 'repo-'));
  const git = (...args) => execFileSync('git', args, { cwd: repo, windowsHide: true });
  git('init', '-q');
  git('config', 'user.name', 'Fixture');
  git('config', 'user.email', 'fixture@example.invalid');
  fs.writeFileSync(path.join(repo, 'a.ts'), 'export const a = 1;\n');
  git('add', '-A');
  git('commit', '-qm', 'base');
  return repo;
}

module.exports = { fixtureRepo };
