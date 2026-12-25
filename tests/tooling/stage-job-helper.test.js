'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { buildTarGz } = require('../../tooling/acceptance/artifacts.cjs');
const { stageJobHelper } = require('../../tooling/scripts/stage-job-helper.cjs');

const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const HELPERS = { x64: 'x64 helper bytes', arm64: 'arm64 helper bytes' };
const TARBALL = buildTarGz({
  'package/dist/win32-x64/coagent8-job.exe': HELPERS.x64,
  'package/dist/win32-arm64/coagent8-job.exe': HELPERS.arm64,
});

/** A Git checkout with a helper source and the record of it, in a path with a space. */
function checkout(t, overrides = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent8 stage '));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  const write = (name, content) => {
    fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
    fs.writeFileSync(path.join(root, name), content);
  };
  const git = (...args) =>
    execFileSync(
      'git',
      [
        '-C',
        root,
        '-c',
        'user.name=Test',
        '-c',
        'user.email=test@example.invalid',
        '-c',
        'commit.gpgsign=false',
        '-c',
        'core.autocrlf=false',
        ...args,
      ],
      { encoding: 'utf8', windowsHide: true },
    ).trim();
  const commit = () => {
    git('add', '-A');
    git('commit', '-q', '-m', 'test');
  };
  git('init', '-q');
  write('.gitignore', '.artifacts/\nnative/*/target/\n');
  write('native/coagent8-job/src/main.rs', 'fn main() {}\n');
  commit();
  const record = {
    version: '0.8.2',
    sourceTree: git('rev-parse', 'HEAD:native/coagent8-job'),
    tarball: 'https://registry.example.invalid/coagent8-0.8.2.tgz',
    tarballSha256: sha256(TARBALL),
    sha256: { x64: sha256(HELPERS.x64), arm64: sha256(HELPERS.arm64) },
    ...overrides,
  };
  write('native/coagent8-job.recorded.json', JSON.stringify(record));
  commit();
  return { root, write, commit };
}

/** Runs the script with a fake network and build, and reports what each was asked for. */
async function stage(root, { respond = () => new Response(TARBALL), ...options } = {}) {
  const calls = { fetched: [], built: [], log: [] };
  const run = stageJobHelper({
    root,
    fetchFn: async (url, init) => {
      calls.fetched.push(url);
      return respond(init);
    },
    build: arch => calls.built.push(arch),
    log: line => calls.log.push(line),
    ...options,
  });
  return { calls, run };
}

const staged = (root, arch) => path.join(root, '.artifacts', 'job-helper', `win32-${arch}`, 'coagent8-job.exe');
const nothingStaged = root => assert.equal(fs.existsSync(path.join(root, '.artifacts', 'job-helper')), false);

test('an unchanged source takes both recorded files and builds nothing', async t => {
  const { root, write } = checkout(t);
  // Cargo's ignored output does not change the source.
  write('native/coagent8-job/target/release/coagent8-job.exe', 'local build');
  const { calls, run } = await stage(root);
  assert.equal(await run, 'recorded');
  assert.deepEqual(calls.built, []);
  assert.equal(calls.fetched.length, 1);
  for (const arch of ['x64', 'arm64']) assert.equal(fs.readFileSync(staged(root, arch), 'utf8'), HELPERS[arch]);
  const output = calls.log.join('\n');
  assert.match(output, /unchanged.*0\.8\.2/);
  assert.ok(output.includes(sha256(HELPERS.x64)) && output.includes(sha256(HELPERS.arm64)));
});

for (const [name, change] of [
  ['an uncommitted change', ({ write }) => write('native/coagent8-job/src/main.rs', 'fn main() { run() }\n')],
  ['an untracked file', ({ write }) => write('native/coagent8-job/build.rs', 'fn main() {}\n')],
  [
    'a committed change',
    ({ write, commit }) => {
      write('native/coagent8-job/src/main.rs', 'fn main() { run() }\n');
      commit();
    },
  ],
]) {
  test(`${name} in the source builds both architectures and downloads nothing`, async t => {
    const repository = checkout(t);
    change(repository);
    const { calls, run } = await stage(repository.root);
    assert.equal(await run, 'built');
    assert.deepEqual(calls.built, ['x64', 'arm64']);
    assert.deepEqual(calls.fetched, []);
    assert.match(calls.log.join('\n'), /source changed.*twice each and comparing/);
  });
}

for (const [name, overrides, options, expected] of [
  ['a wrong package digest', { tarballSha256: '0'.repeat(64) }, {}, /coagent8-0\.8\.2\.tgz has SHA-256/],
  [
    'a wrong digest of the second file',
    { sha256: { x64: sha256(HELPERS.x64), arm64: '0'.repeat(64) } },
    {},
    /win32-arm64\/coagent8-job\.exe has SHA-256/,
  ],
  ['a refused download', {}, { respond: () => new Response('', { status: 503 }) }, /Download of .* failed: the server answered 503/],
  [
    'a broken connection',
    {},
    {
      respond: () => {
        throw new TypeError('fetch failed', { cause: new Error('getaddrinfo ENOTFOUND') });
      },
    },
    /failed: getaddrinfo ENOTFOUND/,
  ],
  ['a download above the size limit', {}, { maxBytes: 16 }, /exceeds 16 bytes/],
  [
    'a download past the time limit',
    {},
    {
      timeoutMs: 20,
      respond: ({ signal }) =>
        new Promise((_resolve, reject) => {
          // A pending request keeps the process alive, which the signal's own timer does not.
          const request = setInterval(() => {}, 1000);
          signal.addEventListener('abort', () => {
            clearInterval(request);
            reject(signal.reason);
          });
        }),
    },
    /timeout/i,
  ],
]) {
  test(`${name} fails, stages nothing and never builds`, async t => {
    const { root, write } = checkout(t, overrides);
    write('.artifacts/job-helper/win32-x64/coagent8-job.exe', 'staged by an earlier run');
    const { calls, run } = await stage(root, options);
    await assert.rejects(run, expected);
    assert.deepEqual(calls.built, []);
    nothingStaged(root);
  });
}

test('a checkout in which Git cannot answer fails instead of choosing a way', async t => {
  const { root, write } = checkout(t);
  write('.artifacts/job-helper/win32-x64/coagent8-job.exe', 'staged by an earlier run');
  fs.rmSync(path.join(root, '.git'), { recursive: true, force: true, maxRetries: 5 });
  const { calls, run } = await stage(root);
  await assert.rejects(run, /git/i);
  assert.deepEqual([calls.built, calls.fetched], [[], []]);
  nothingStaged(root);
});
