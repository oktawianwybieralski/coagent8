const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

/**
 * Commits `zz.txt` and 6,200 index entries sorted before it, so that `git ls-files -v` and
 * `git ls-files --stage` name `zz.txt` past the 4 MiB bound of buffered Git output. The entries
 * are not written to the work tree.
 *
 * Nested 180-byte directory names keep each component under NAME_MAX (255) and the full paths
 * under macOS PATH_MAX (1024).
 *
 * @param dir - Repository with an identity configured.
 * @returns The blob id of `zz.txt`.
 */
function commitLargeIndex(dir) {
  const git = (args, input) => execFileSync('git', args, { cwd: dir, encoding: 'utf8', input, windowsHide: true }).trim();
  fs.writeFileSync(path.join(dir, 'zz.txt'), 'one\n');
  git(['add', 'zz.txt']);
  const blob = git(['hash-object', '-w', 'zz.txt']);
  const prefix = `${'a'.repeat(180)}/`.repeat(3);
  const entries = Array.from({ length: 6200 }, (_, i) => `100644 ${blob}\t${prefix}f${String(i).padStart(5, '0')}${'x'.repeat(140)}\n`);
  git(['update-index', '--index-info'], entries.join(''));
  git(['commit', '-qm', 'large index']);
  return blob;
}

module.exports = { commitLargeIndex };
