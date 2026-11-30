const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent8-progress-changes-'));
process.env.coagent8_DIR = path.join(tempDir, 'data');

const { changesSinceBaseline, observeTaskChanges } = require('../../src/execution/delegation.ts');
const { captureWorkspace, readWorkspaceRepository } = require('../../src/workspace/changes.ts');

test.after(() => fs.rmSync(tempDir, { recursive: true, force: true }));

function repository() {
  const repo = fs.mkdtempSync(path.join(tempDir, 'repo-'));
  const git = (...args) => execFileSync('git', args, { cwd: repo, windowsHide: true });
  git('init', '-q');
  git('config', 'user.name', 'Fixture');
  git('config', 'user.email', 'fixture@example.invalid');
  for (const name of ['edited.txt', 'cleaned.txt', 'untouched.txt', 'committed.txt']) fs.writeFileSync(path.join(repo, name), 'base\n');
  git('add', '.');
  git('commit', '-q', '-m', 'init');
  return { repo, git };
}

test('progress changes since a task start compare Git status both ways, without reading contents (#264)', async () => {
  const { repo, git } = repository();
  // Uncommitted before the task.
  fs.writeFileSync(path.join(repo, 'edited.txt'), 'dirty before\n');
  fs.writeFileSync(path.join(repo, 'cleaned.txt'), 'dirty before\n');
  fs.writeFileSync(path.join(repo, 'untouched.txt'), 'dirty before\n');
  const workspaceRepo = await readWorkspaceRepository(repo);
  const before = await captureWorkspace(repo, workspaceRepo);
  // The task stages a dirty file, cleans one up, leaves one alone, adds one and commits one.
  fs.writeFileSync(path.join(repo, 'edited.txt'), 'edited by the task\n');
  git('add', 'edited.txt');
  git('checkout', '--', 'cleaned.txt');
  fs.writeFileSync(path.join(repo, 'new.txt'), 'new\n');
  fs.writeFileSync(path.join(repo, 'committed.txt'), 'committed\n');
  git('commit', '-q', '-m', 'task', '--', 'committed.txt');

  const changes = await changesSinceBaseline({ cwd: repo, repo: workspaceRepo, before });
  const byPath = Object.fromEntries(changes.changed.map(change => [change.path, change]));
  assert.equal(changes.since, 'task_start');
  assert.deepEqual(byPath['edited.txt'], { path: 'edited.txt', kind: 'modified', dirtyBefore: true });
  assert.deepEqual(byPath['cleaned.txt'], { path: 'cleaned.txt', kind: 'cleaned', dirtyBefore: true });
  assert.deepEqual(byPath['new.txt'], { path: 'new.txt', kind: 'added' });
  assert.deepEqual(byPath['committed.txt'], { path: 'committed.txt', kind: 'modified' });
  // Its status cannot show whether the task changed it again, so it is listed and flagged, never dropped.
  assert.deepEqual(byPath['untouched.txt'], { path: 'untouched.txt', kind: 'modified', dirtyBefore: true });
  assert.equal(changes.headMoved, true);
  // Every read was lock-free: no index lock is left behind or was needed.
  assert.equal(fs.existsSync(path.join(repo, '.git', 'index.lock')), false);
});

test('progress changes distinguish a non-repository from a failed Git read (#264)', async () => {
  const plain = fs.mkdtempSync(path.join(tempDir, 'plain-'));
  assert.equal(await observeTaskChanges('task_00000000000000000000000000000000', plain), null);
  // A workspace that cannot be read is a failure to report, not a missing repository.
  await assert.rejects(observeTaskChanges('task_00000000000000000000000000000000', path.join(tempDir, 'missing')));
  // A deadline that has passed fails the read instead of waiting for Git.
  const { repo } = repository();
  await assert.rejects(observeTaskChanges('task_00000000000000000000000000000000', repo, 0));
});

test('progress changes count every changed path, beyond the comparison list limit (#264)', async () => {
  const { repo } = repository();
  for (let i = 0; i < 250; i++) fs.writeFileSync(path.join(repo, `new-${i}.txt`), 'x');
  const changes = await observeTaskChanges('task_00000000000000000000000000000000', repo);
  assert.equal(changes.since, 'uncommitted');
  assert.equal(changes.changed.length, 250);
});

test('progress changes list every commit of a repository that had none at the task start (#264)', async () => {
  const repo = fs.mkdtempSync(path.join(tempDir, 'unborn-'));
  const git = (...args) => execFileSync('git', args, { cwd: repo, windowsHide: true });
  git('init', '-q');
  git('config', 'user.name', 'Fixture');
  git('config', 'user.email', 'fixture@example.invalid');
  fs.writeFileSync(path.join(repo, 'first.txt'), 'first\n');
  const workspaceRepo = await readWorkspaceRepository(repo);
  const before = await captureWorkspace(repo, workspaceRepo);
  assert.equal(before.head, null);
  git('add', 'first.txt');
  git('commit', '-q', '-m', 'one');
  fs.writeFileSync(path.join(repo, 'second.txt'), 'second\n');
  git('add', 'second.txt');
  git('commit', '-q', '-m', 'two');

  const changes = await changesSinceBaseline({ cwd: repo, repo: workspaceRepo, before });
  const byPath = Object.fromEntries(changes.changed.map(change => [change.path, change]));
  assert.equal(changes.headMoved, true);
  assert.deepEqual(byPath['first.txt'], { path: 'first.txt', kind: 'added', dirtyBefore: true });
  assert.deepEqual(byPath['second.txt'], { path: 'second.txt', kind: 'added' });
});
