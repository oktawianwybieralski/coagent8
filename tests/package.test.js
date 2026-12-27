const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');

const { buildBundles } = require('../tooling/scripts/build.cjs');
const { extractPackage, verifyPlugin } = require('../tooling/scripts/package-artifacts.cjs');
const { readTarball } = require('../tooling/scripts/archive.cjs');

test('optional setup is a separate bundle and core startup excludes installation and JSONC modules', async () => {
  const root = path.resolve(__dirname, '..');
  assert.ok(fs.existsSync(path.join(root, 'dist/index.cjs')));
  assert.ok(fs.existsSync(path.join(root, 'dist/setup.cjs')));
  assert.ok(!fs.existsSync(path.join(root, 'dist/index.cjs.map')), 'core bundle must not emit a source map');
  assert.ok(!fs.existsSync(path.join(root, 'dist/setup.cjs.map')), 'setup bundle must not emit a source map');
  const { modules } = await buildBundles({ write: false });
  assert.ok(modules['index.cjs']?.length > 0, 'core bundle module list must be populated');
  assert.ok(
    !modules['index.cjs'].some(source => /integrations[\\/]|jsonc-parser/.test(source)),
    'build module graph proves setup code is outside core',
  );
  assert.ok(modules['setup.cjs']?.includes('src/integrations/setup-cli.ts'), 'setup bundle includes setup entrypoint');
  assert.ok(
    modules['setup.cjs']?.some(source => /jsonc-parser/.test(source)),
    'setup bundle includes jsonc-parser',
  );
});

test('SUPPLY-001d: the build refuses an emitted require of anything but builtins and the setup bundle of the core', async () => {
  const appended = {
    'src/index.ts': [
      "require('coagent8-unexpected');",
      'require(process.env.COMPUTED);',
      'require.resolve(process.env.RESOLVED);',
      'globalThis.aliased = require;',
      'module.require(process.env.MODULE);',
      'import(process.env.IMPORTED);',
      "require.main.require('coagent8-unexpected');",
      'require.main.require(process.env.MAIN);',
      'require.main?.require(process.env.MAIN_OPTIONAL);',
      "require.main['require'](process.env.MAIN_COMPUTED);",
      'require.main[process.env.MAIN_KEY](process.env.MAIN_KEYED);',
      'globalThis.mainAlias = require.main;',
      "module['require'](process.env.MODULE_COMPUTED);",
      'module?.require(process.env.MODULE_OPTIONAL);',
      'module[process.env.MODULE_KEY](process.env.MODULE_KEYED);',
      'module.parent.require(process.env.PARENT);',
      '({ require: globalThis.destructured } = module);',
      'globalThis.moduleAlias = module;',
      "globalThis.text = 'require(inside.a.string)';",
    ],
    'src/integrations/setup-cli.ts': ["require('./setup.cjs');"],
  };
  const append = {
    name: 'coagent8-test:append',
    transform(code, id) {
      const file = Object.keys(appended).find(name => id.replace(/\\/g, '/').endsWith(`/${name}`));
      return file ? `${code}\n${appended[file].join('\n')}\n` : null;
    },
    // Keeps both specifiers in the emitted code, so that the check of that code is what refuses them.
    resolveId: id => (['coagent8-unexpected', './setup.cjs'].includes(id) ? { id, external: true } : null),
  };
  await assert.rejects(buildBundles({ write: false, plugins: [append] }), error => {
    const refused = error.message.split('\n').slice(1);
    for (const expected of [
      /^index\.cjs: .*coagent8-unexpected/,
      /^index\.cjs: require\(process\.env\.COMPUTED/,
      /^index\.cjs: require\.resolve/,
      /^index\.cjs: .*=require/,
      /^index\.cjs: module\.require\(process\.env\.MODULE\)/,
      /^index\.cjs: require\.main\.require\(.coagent8-unexpected/,
      /^index\.cjs: require\.main\.require\(process\.env\.MAIN\)/,
      /^index\.cjs: require\.main\?\.require\(process\.env\.MAIN_OPTIONAL/,
      /^index\.cjs: require\.main.*MAIN_COMPUTED/,
      /^index\.cjs: require\.main\[process\.env\.MAIN_KEY\]/,
      /^index\.cjs: .*mainAlias=require\.main/,
      /^index\.cjs: module.*MODULE_COMPUTED/,
      /^index\.cjs: module\?\.require\(process\.env\.MODULE_OPTIONAL/,
      /^index\.cjs: module\[process\.env\.MODULE_KEY\]/,
      /^index\.cjs: module\.parent/,
      /^index\.cjs: .*destructured\}?=module/,
      /^index\.cjs: .*moduleAlias=module/,
      /^index\.cjs: import\(process\.env\.IMPORTED/,
      /^setup\.cjs: require\(.\.\/setup\.cjs/,
    ]) {
      assert.ok(
        refused.some(line => expected.test(line)),
        `${expected} in ${error.message}`,
      );
    }
    assert.equal(refused.length, 19, error.message);
    return true;
  });
});

test('package.json has zero omniagent entry in bin and clean coagent8 release metadata', () => {
  const pkgPath = path.resolve(__dirname, '..', 'package.json');
  const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));

  assert.equal(pkg.name, 'coagent8');
  assert.equal(typeof pkg.bin, 'object');
  assert.equal(pkg.bin.omniagent, undefined, 'omniagent entry must be completely purged from bin');
  assert.equal(pkg.bin.coagent8, './dist/index.cjs', 'coagent8 binary must point to dist/index.cjs');
  assert.equal(pkg.dependencies, undefined, 'bundled packages belong in devDependencies, not dependencies');
  assert.equal(pkg.peerDependencies, undefined, 'package.json must declare no peerDependencies');
  assert.equal(pkg.optionalDependencies, undefined, 'package.json must declare no optionalDependencies');
});

test('package-lock.json has zero omniagent entry in bin', () => {
  const lockPath = path.resolve(__dirname, '..', 'package-lock.json');
  const lock = JSON.parse(fs.readFileSync(lockPath, 'utf8'));

  const rootPkg = lock.packages && lock.packages[''];
  assert.ok(rootPkg, 'package-lock.json must contain the root package entry');
  if (rootPkg.bin) {
    assert.equal(rootPkg.bin.omniagent, undefined, 'omniagent entry must be purged from package-lock.json bin');
  }
  assert.equal(rootPkg.dependencies, undefined, 'package-lock.json root entry must declare no runtime dependencies');
});

/** A gzipped ustar archive; `pax` entries carry their path in a PAX header, as npm writes long names. */
function tarball(entries) {
  const blocks = [];
  const header = (name, size, type) => {
    const block = Buffer.alloc(512);
    block.write(name.slice(0, 100), 0);
    block.write(size.toString(8).padStart(11, '0'), 124);
    block.write(type, 156);
    block.write('ustar\u000000', 257);
    block.fill(32, 148, 156);
    let sum = 0;
    for (const byte of block) sum += byte;
    block.write(`${sum.toString(8).padStart(6, '0')}\u0000 `, 148);
    return block;
  };
  const body = data => Buffer.concat([data, Buffer.alloc((512 - (data.length % 512)) % 512)]);
  for (const { name, data, pax } of entries) {
    if (pax) {
      const record = ` path=${name}\n`;
      const line = Buffer.from(`${String(record.length + 3).padStart(3, '0')}${record}`);
      blocks.push(header('PaxHeader', line.length, 'x'), body(line));
    }
    blocks.push(header(pax ? 'package/truncated' : name, data.length, '0'), body(data));
  }
  return zlib.gzipSync(Buffer.concat([...blocks, Buffer.alloc(1024)]));
}

test('PACKAGE-001: the tarball reader extracts package/ entries, honors PAX paths and refuses escapes', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent8-tarball-'));
  try {
    const long = `package/${'nested/'.repeat(20)}file.txt`;
    const file = path.join(dir, 'pkg.tgz');
    fs.writeFileSync(
      file,
      tarball([
        { name: 'package/dist/index.cjs', data: Buffer.from('bundle') },
        { name: long, data: Buffer.from('deep'), pax: true },
      ]),
    );
    const entries = readTarball(file);
    assert.deepEqual([...entries.keys()], ['package/dist/index.cjs', long]);
    const target = path.join(dir, 'out');
    extractPackage(entries, target);
    assert.equal(fs.readFileSync(path.join(target, 'dist', 'index.cjs'), 'utf8'), 'bundle');
    assert.equal(fs.readFileSync(path.join(target, long.slice('package/'.length)), 'utf8'), 'deep');
    assert.throws(() => extractPackage(new Map([['package/../escape.txt', Buffer.from('x')]]), target), /escapes the target/);
    assert.throws(() => extractPackage(new Map([['other/file.txt', Buffer.from('x')]]), target), /outside package/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('PACKAGE-001: the plugin check rejects a package whose manifests reference missing files', () => {
  const root = path.resolve(__dirname, '..');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent8-plugin-'));
  try {
    for (const name of ['package.json', 'plugin.json', 'mcp.json']) fs.copyFileSync(path.join(root, name), path.join(dir, name));
    fs.mkdirSync(path.join(dir, 'dist'));
    fs.writeFileSync(path.join(dir, 'dist', 'index.cjs'), '');
    assert.throws(() => verifyPlugin(dir), /assets\/logo32\.png/, 'a missing plugin icon is reported');
    fs.mkdirSync(path.join(dir, 'assets'));
    for (const name of ['logo.png', 'logo32.png', 'logo-light.png']) fs.writeFileSync(path.join(dir, 'assets', name), '');
    assert.throws(() => verifyPlugin(dir), /assets\/logo32-light\.png/, 'a missing dark-theme plugin icon is reported');
    fs.writeFileSync(path.join(dir, 'assets/logo32-light.png'), '');
    verifyPlugin(dir);
    const plugin = JSON.parse(fs.readFileSync(path.join(dir, 'plugin.json'), 'utf8'));
    fs.writeFileSync(path.join(dir, 'plugin.json'), JSON.stringify({ ...plugin, version: '0.0.0' }));
    assert.throws(() => verifyPlugin(dir), /version/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('the VSIX keeps the shared numeric version and is built for the normal Marketplace channel', () => {
  const { extensionVersion } = require('../tooling/scripts/build-vscode.cjs');
  assert.equal(extensionVersion('0.6.0', '0.6.0'), '0.6.0');
  assert.throws(() => extensionVersion('0.6.0', '0.7.0'), /must match/);
  assert.throws(
    () => extensionVersion('1.0.0-beta.2', '1.0.0-beta.2'),
    /numeric major\.minor\.patch version, not 1\.0\.0-beta\.2/,
    'a pre-release suffix is refused, not stripped',
  );
  // RELEASE-001c: no pre-release flag, also below 1.0.0; marketplace-publish.yml refuses a flagged VSIX.
  assert.match(fs.readFileSync(path.resolve(__dirname, '../tooling/vscode/package.cjs'), 'utf8'), /^\s*preRelease: false,$/m);
});

test('npm, plugin and VS Code manifests share one numeric version', () => {
  const root = path.resolve(__dirname, '..');
  const read = name => JSON.parse(fs.readFileSync(path.join(root, name), 'utf8'));
  const { version } = read('package.json');
  assert.match(version, /^\d+\.\d+\.\d+$/);
  const lock = read('package-lock.json');
  const server = read('server.json');
  for (const [name, actual] of [
    ['package-lock.json', lock.version],
    ['package-lock.json packages[""]', lock.packages[''].version],
    ['plugin.json', read('plugin.json').version],
    ['extensions/vscode/package.json', read('extensions/vscode/package.json').version],
    ['server.json', server.version],
    ['server.json packages[0]', server.packages[0].version],
  ]) {
    assert.equal(actual, version, `${name} carries the package version`);
  }
});

test('PROPOSALS-001a: server.json describes the npm package for the MCP Registry', () => {
  const root = path.resolve(__dirname, '..');
  const read = name => JSON.parse(fs.readFileSync(path.join(root, name), 'utf8'));
  const manifest = read('package.json'),
    server = read('server.json');
  // The registry accepts an npm package only when its published package.json names the server.
  assert.equal(manifest.mcpName, server.name);
  assert.match(server.name, /^io\.github\.oktawianwybieralski\/[a-zA-Z0-9._-]+$/, 'the GitHub namespace the owner can authenticate');
  assert.ok(server.description.length <= 100, 'the registry limits the description to 100 characters');
  assert.equal(server.packages.length, 1);
  const [pkg] = server.packages;
  assert.deepEqual(
    { registryType: pkg.registryType, identifier: pkg.identifier, transport: pkg.transport },
    { registryType: 'npm', identifier: manifest.name, transport: { type: 'stdio' } },
  );
  // New registrations start the server with `mcp` (CLI-FIRST-001a2).
  assert.deepEqual(pkg.packageArguments, [{ type: 'positional', value: 'mcp' }]);
  for (const icon of server.icons) {
    const local = icon.src.match(/^https:\/\/raw\.githubusercontent\.com\/oktawianwybieralski\/coagent8\/develop\/(assets\/[\w.-]+\.png)$/);
    assert.ok(local, `${icon.src} is a project asset`);
    assert.ok(manifest.files.includes(local[1]) && fs.existsSync(path.join(root, local[1])), `${local[1]} exists and ships`);
  }
  assert.ok(!manifest.files.includes('server.json'), 'registry metadata is published by the owner, not shipped');
});

test('RELEASE-001a/b1: the npm script publishes the ./release/... tarball directly on latest', () => {
  const { resolvePublishPlan, runPublishNpm, resolveNpmCommand } = require('../tooling/scripts/publish-npm.cjs');

  const customNpm = resolveNpmCommand({ npm_execpath: process.execPath });
  assert.equal(customNpm.command, process.execPath);
  assert.deepEqual(customNpm.argsPrefix, [process.execPath]);

  const defaultNpm = resolveNpmCommand({});
  assert.ok(defaultNpm.command);
  assert.ok(Array.isArray(defaultNpm.argsPrefix));

  const { spawnSync } = require('node:child_process');
  const execution = spawnSync(defaultNpm.command, [...defaultNpm.argsPrefix, '--version'], { encoding: 'utf8', windowsHide: true });
  assert.equal(execution.status, 0, 'Resolved npm command executes cleanly');
  assert.match(execution.stdout.trim(), /^\d+\.\d+\.\d+/, 'npm --version returns valid version');

  if (process.platform === 'win32') {
    const forcedFallback = resolveNpmCommand({ PATH: '', Path: '', npm_execpath: '' }, 'C:\\isolated\\node.exe');
    assert.match(forcedFallback.command, /cmd\.exe/i);
    assert.deepEqual(forcedFallback.argsPrefix, ['/d', '/s', '/c', 'npm']);
    const fallbackExec = spawnSync(forcedFallback.command, [...forcedFallback.argsPrefix, '--version'], {
      encoding: 'utf8',
      windowsHide: true,
    });
    assert.equal(fallbackExec.status, 0, 'Windows fallback interpreter executes npm cleanly');
    assert.match(fallbackExec.stdout.trim(), /^\d+\.\d+\.\d+/);
  }

  // Every release is published to `latest`; `next` follows it (RELEASE-001b1, owner decision 2026-12-04).
  for (const tag of ['v0.7.0', 'v1.0.0']) {
    const plan = resolvePublishPlan({ tag });
    assert.equal(plan.version, tag.slice(1));
    assert.equal(plan.channel, 'latest');
    assert.equal(plan.tarballPath, `./release/coagent8-${tag.slice(1)}.tgz`, 'an explicit ./release/ path, never a git shorthand');
  }
  assert.throws(() => resolvePublishPlan({ tag: 'v1.0.0-beta.1' }), /not numeric major.minor.patch/);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent8-pub-'));
  try {
    assert.throws(() => runPublishNpm({ cwd: dir, tag: 'v0.7.0', dryRun: true }), /Release tarball not found/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('RELEASE-001b1: publish executes the exact tarball with provenance or a dry run, moves next, and propagates failures', () => {
  const { runDistTagAdd, runPublishNpm } = require('../tooling/scripts/publish-npm.cjs');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent8-publish-command-'));
  try {
    const cli = path.join(dir, 'npm-fixture.cjs');
    const recorded = path.join(dir, 'args.json');
    fs.writeFileSync(
      cli,
      `
      const fs = require('node:fs');
      const argv = process.argv.slice(2);
      const calls = fs.existsSync('args.json') ? JSON.parse(fs.readFileSync('args.json', 'utf8')) : [];
      calls.push(argv);
      fs.writeFileSync('args.json', JSON.stringify(calls));
      if (fs.existsSync('fail')) {
        process.stderr.write(fs.readFileSync('fail', 'utf8'));
        process.exit(1);
      }
      if (argv[0] === 'dist-tag' && fs.existsSync('fail-dist-tag')) {
        process.stderr.write(fs.readFileSync('fail-dist-tag', 'utf8'));
        process.exit(1);
      }
    `,
    );
    const consumer = path.join(dir, '.artifacts', 'consumer');
    fs.mkdirSync(consumer, { recursive: true });
    const bytes = Buffer.from('exact consumer tarball');
    fs.writeFileSync(path.join(consumer, 'coagent8-0.7.0.tgz'), bytes);
    const options = { cwd: dir, tag: 'v0.7.0', npmCommand: { command: process.execPath, argsPrefix: [cli] } };
    // A real publish must require the downloaded release file, never copy a local build.
    assert.throws(() => runPublishNpm({ ...options, dryRun: false }), /Release tarball not found/);
    assert.ok(!fs.existsSync(recorded));
    assert.equal(runPublishNpm({ ...options, dryRun: true }).status, 0);
    assert.deepEqual(fs.readFileSync(path.join(dir, 'release', 'coagent8-0.7.0.tgz')), bytes);
    const args = ['publish', './release/coagent8-0.7.0.tgz', '--tag', 'latest', '--access', 'public'];
    assert.deepEqual(JSON.parse(fs.readFileSync(recorded, 'utf8')), [[...args, '--dry-run']]);
    fs.rmSync(recorded);
    assert.equal(runPublishNpm({ ...options, dryRun: false }).status, 0);
    assert.deepEqual(JSON.parse(fs.readFileSync(recorded, 'utf8')), [
      [...args, '--provenance'],
      ['dist-tag', 'add', 'coagent8@0.7.0', 'next'],
    ]);

    const distTagFailure = path.join(dir, 'fail-dist-tag');
    fs.writeFileSync(distTagFailure, 'dist-tag permission denied');
    assert.throws(
      () => runPublishNpm({ ...options, dryRun: false }),
      /coagent8@0\.7\.0 was published on latest[\s\S]*dist-tag permission denied[\s\S]*gh workflow run npm-publish\.yml -f version=0\.7\.0 -f tag=next/,
    );
    assert.equal(runPublishNpm({ ...options, dryRun: true }).status, 0);
    fs.rmSync(distTagFailure);

    const failure = path.join(dir, 'fail');
    fs.writeFileSync(failure, 'OIDC authentication failed');
    for (const dryRun of [false, true]) {
      assert.throws(() => runPublishNpm({ ...options, dryRun }), /npm publish failed.*\n[\s\S]*OIDC authentication failed/);
    }
    fs.writeFileSync(failure, 'You cannot publish over the previously published versions');
    assert.equal(runPublishNpm({ ...options, dryRun: true }).status, 0);
    assert.throws(() => runPublishNpm({ ...options, dryRun: false }), /npm publish failed/);
    fs.rmSync(failure);

    fs.rmSync(recorded);
    assert.equal(runDistTagAdd({ cwd: dir, version: '0.7.0', tag: 'latest', npmCommand: options.npmCommand }).status, 0);
    assert.equal(runDistTagAdd({ cwd: dir, version: '0.7.0', tag: 'next', npmCommand: options.npmCommand }).status, 0);
    assert.deepEqual(JSON.parse(fs.readFileSync(recorded, 'utf8')), [
      ['dist-tag', 'add', 'coagent8@0.7.0', 'latest'],
      ['dist-tag', 'add', 'coagent8@0.7.0', 'next'],
    ]);
    for (const badVersion of ['0.7.0-beta.1', 'v0.7.0', '0.7', '', undefined]) {
      assert.throws(
        () => runDistTagAdd({ cwd: dir, version: badVersion, tag: 'latest', npmCommand: options.npmCommand }),
        /not numeric major\.minor\.patch/,
      );
    }
    for (const badTag of ['beta', 'canary', '', undefined]) {
      assert.throws(
        () => runDistTagAdd({ cwd: dir, version: '0.7.0', tag: badTag, npmCommand: options.npmCommand }),
        /must be "latest" or "next"/,
      );
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
