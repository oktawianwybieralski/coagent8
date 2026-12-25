// Stages the Windows job helper of a release in .artifacts/job-helper/win32-<arch>/ (#411).
//
//   node tooling/scripts/stage-job-helper.cjs
//
// While the helper's source tree is the one native/coagent8-job.recorded.json names, the files are
// those of the recorded published package: later builds of the same source had other bytes, and
// Microsoft Defender removed the x64 file of one (owner decision 2026-12-25).
// A changed source is built twice per architecture and the two builds are compared.

const { execFileSync, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { readTarball } = require('./archive.cjs');
const { digests } = require('./verify-published.cjs');

const SOURCE = 'native/coagent8-job';
const RECORD = 'native/coagent8-job.recorded.json';
const ARCHITECTURES = ['x64', 'arm64'];
const DOWNLOAD_TIMEOUT_MS = 120_000;
/** Largest package download accepted, in bytes. */
const MAX_DOWNLOAD_BYTES = 8 * 1024 * 1024;

/**
 * Says why the helper's source differs from the recorded tree, or null while it does not.
 * Committed objects are compared, so line endings and a shallow checkout do not matter.
 * @throws When Git cannot answer.
 */
function sourceChange(root, recordedTree) {
  const git = (...args) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', windowsHide: true }).trim();
  const tree = git('rev-parse', `HEAD:${SOURCE}`);
  if (tree !== recordedTree) return `the committed tree is ${tree}, the recorded one ${recordedTree}`;
  if (git('status', '--porcelain', '--untracked-files=all', '--', SOURCE)) return `${SOURCE} has uncommitted or untracked files`;
  return null;
}

/** Downloads at most `maxBytes` within `timeoutMs`, both of which include the response body. */
async function download(url, { fetchFn, timeoutMs, maxBytes }) {
  try {
    const response = await fetchFn(url, { signal: AbortSignal.timeout(timeoutMs) });
    if (!response.ok) throw new Error(`the server answered ${response.status}`);
    const chunks = [];
    let total = 0;
    for await (const chunk of response.body) {
      total += chunk.byteLength;
      if (total > maxBytes) throw new Error(`the file exceeds ${maxBytes} bytes`);
      chunks.push(chunk);
    }
    return Buffer.concat(chunks);
  } catch (error) {
    throw new Error(`Download of ${url} failed: ${error.cause?.message ?? error.message}.`, { cause: error });
  }
}

function checkDigest(bytes, expected, what) {
  const actual = digests(bytes).sha256;
  if (actual !== expected) throw new Error(`${what} has SHA-256 ${actual}, but ${RECORD} records ${expected}.`);
}

/** The recorded helper of each architecture; every digest is checked before one is returned. */
async function recordedHelpers(record, options) {
  const archive = await download(record.tarball, options);
  checkDigest(archive, record.tarballSha256, record.tarball);
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent8-job-helper-'));
  try {
    const file = path.join(directory, 'package.tgz');
    fs.writeFileSync(file, archive);
    const entries = readTarball(file);
    return ARCHITECTURES.map(arch => {
      const name = `package/dist/win32-${arch}/coagent8-job.exe`;
      const bytes = entries.get(name);
      if (!bytes) throw new Error(`${record.tarball} has no ${name}.`);
      checkDigest(bytes, record.sha256[arch], name);
      return { arch, bytes };
    });
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
}

function buildTwice(arch) {
  const script = path.join(__dirname, 'build-job-helper.cjs');
  const result = spawnSync(process.execPath, [script, '--arch', arch, '--verify'], { stdio: 'inherit', windowsHide: true });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`Building the ${arch} job helper failed (exit code ${result.status}).`);
}

/**
 * Stages the helper of both architectures: the recorded files while the source is unchanged,
 * otherwise a verified build. A failed download or a wrong digest throws and builds nothing.
 * @param options - The checkout and the replaceable network, build and output, for tests.
 * @returns `recorded` or `built`.
 */
async function stageJobHelper({
  root = path.resolve(__dirname, '../..'),
  fetchFn = fetch,
  build = buildTwice,
  log = console.log,
  timeoutMs = DOWNLOAD_TIMEOUT_MS,
  maxBytes = MAX_DOWNLOAD_BYTES,
} = {}) {
  const record = JSON.parse(fs.readFileSync(path.join(root, RECORD), 'utf8'));
  const change = sourceChange(root, record.sourceTree);
  const staging = path.join(root, '.artifacts', 'job-helper');
  // A later package build takes whatever is staged, so a failure must not leave files of an earlier run.
  fs.rmSync(staging, { recursive: true, force: true });
  if (change) {
    log(`Job helper source changed: ${change}. Building ${ARCHITECTURES.join(' and ')} twice each and comparing the two builds.`);
    for (const arch of ARCHITECTURES) await build(arch);
    log('Job helper: the two builds of each architecture are byte-identical.');
    return 'built';
  }
  log(`Job helper source unchanged (tree ${record.sourceTree}): taking the recorded files of coagent8 ${record.version}.`);
  for (const { arch, bytes } of await recordedHelpers(record, { fetchFn, timeoutMs, maxBytes })) {
    const output = path.join(staging, `win32-${arch}`, 'coagent8-job.exe');
    fs.mkdirSync(path.dirname(output), { recursive: true });
    fs.writeFileSync(output, bytes);
    log(`Job helper ${arch}: ${path.relative(root, output)} (sha256 ${record.sha256[arch]})`);
  }
  return 'recorded';
}

if (require.main === module) {
  stageJobHelper().catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  });
}

module.exports = { stageJobHelper };
