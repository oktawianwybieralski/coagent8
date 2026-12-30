const { test } = require('node:test');
const assert = require('node:assert/strict');

const { MAX_TEST_EDIT_FLAGS, createTestEditScanner, formatTestEditFlag, scanTestEdits } = require('../../src/review/test-edits.ts');

// #325: which edits of a diff the review request flags. The markers are spelled in parts, so that
// no line of this file reads as a disabled test.
const SKIP = 'sk' + 'ip';
const ONLY = 'on' + 'ly';

/** The `git diff -U0` lines of one file: `removed` and `added` lines of one hunk. */
function fileDiff(path, { removed = [], added = [], mode, from, oldStart = 1, newStart = 1 } = {}) {
  const lines = [`diff --git a/${from ?? path} b/${path}`];
  if (mode === 'deleted') lines.push('deleted file mode 100644');
  if (mode === 'added') lines.push('new file mode 100644');
  if (from) lines.push('similarity index 90%', `rename from ${from}`, `rename to ${path}`);
  if (removed.length || added.length) {
    lines.push('index 1111111..2222222 100644');
    lines.push(mode === 'added' ? '--- /dev/null' : `--- a/${from ?? path}`);
    lines.push(mode === 'deleted' ? '+++ /dev/null' : `+++ b/${path}`);
    lines.push(
      `@@ -${removed.length ? oldStart : 0},${removed.length} +${added.length ? newStart : 0},${added.length} @@`,
      ...removed.map(line => `-${line}`),
      ...added.map(line => `+${line}`),
    );
  }
  return lines;
}

const rules = lines => scanTestEdits(lines).flags.map(({ rule, path, line }) => [rule, path, line]);

const FRAMEWORKS = [
  { name: 'node:test', path: 'tests/sum.test.js', marker: `test.${SKIP}('adds', () => {});`, assertion: 'assert.equal(sum(1, 2), 3);' },
  { name: 'Jest', path: 'src/sum.spec.ts', marker: `x${'it'}('adds', () => {});`, assertion: 'expect(sum(1, 2)).toBe(3);' },
  {
    name: 'Vitest',
    path: 'src/__tests__/sum.ts',
    marker: `test.${SKIP}If(isCI)('adds', () => {});`,
    assertion: 'expect.soft(total).toEqual(3);',
  },
  { name: 'Mocha', path: 'test/sum.js', marker: `this.${SKIP}();`, assertion: 'total.should.equal(3);' },
  { name: 'pytest', path: 'pkg/test_sum.py', marker: `@pytest.mark.${SKIP}if(True, reason='later')`, assertion: 'assert sum(1, 2) == 3' },
  { name: 'unittest', path: 'pkg/sum_test.py', marker: `@unittest.${SKIP}('later')`, assertion: 'self.assertEqual(total, 3)' },
  { name: 'Go', path: 'pkg/sum_test.go', marker: `t.${'Sk' + 'ip'}f("later: %s", reason)`, assertion: 't.Errorf("got %d", total)' },
  { name: 'Rust', path: 'tests/sum.rs', marker: `#[${'ign' + 'ore'}]`, assertion: 'assert_eq!(sum(1, 2), 3);' },
  { name: 'JUnit 4', path: 'src/test/java/SumTest.java', marker: `@${'Ign' + 'ore'}("later")`, assertion: 'assertEquals(3, total);' },
  {
    name: 'JUnit 5 and 6',
    path: 'app/SumTests.java',
    marker: `@${'Dis' + 'abled'}OnOs(OS.WINDOWS)`,
    assertion: 'assertThrows(Failure.class, run);',
  },
];

for (const { name, path, marker, assertion } of FRAMEWORKS) {
  test(`${name}: an added skip marker and a removed assertion are flagged`, () => {
    assert.deepEqual(rules(fileDiff(path, { added: [`    ${marker}`], newStart: 7 })), [['skip-added', path, 7]]);
    const { flags } = scanTestEdits(fileDiff(path, { removed: [`    ${assertion}`], oldStart: 4 }));
    assert.deepEqual(flags, [{ rule: 'assertions-removed', path, line: 4, removed: 1, added: 0 }]);
    assert.deepEqual(rules(fileDiff(path, { removed: [marker] })), [], 'removing a marker is no weakening');
    assert.deepEqual(rules(fileDiff(path, { removed: [marker], added: [marker], oldStart: 2, newStart: 9 })), [], 'a moved marker');
  });
}

test('other markers of the frameworks, and lines that only look like one', () => {
  const marked = [
    `it.${ONLY}('one', () => {});`,
    `describe.concurrent.${SKIP}('all', () => {});`,
    `test('later', { ${SKIP}: true }, () => {});`,
    `  ${SKIP}: process.platform !== 'win32' && 'POSIX',`,
    `t.to${'do'}('soon');`,
    `it('has no body yet');`,
    `f${'it'}('focused', () => {});`,
  ];
  for (const line of marked) assert.deepEqual(rules(fileDiff('a.test.js', { added: [line] })), [['skip-added', 'a.test.js', 1]], line);
  const plain = [
    `const help = 'call test.${SKIP}() to leave a test out';`,
    `// test.${SKIP}('commented out', fn);`,
    `items.${SKIP}(2);`,
    `const options = { ${SKIP}: 3 };`,
    `model.fit(data);`,
  ];
  for (const line of plain) assert.deepEqual(rules(fileDiff('a.test.js', { added: [line] })), [], line);
});

test('markers and assertions count in test files; a Rust marker counts in every .rs file', () => {
  const skip = `test.${SKIP}('x', fn);`;
  assert.deepEqual(rules(fileDiff('src/sum.js', { added: [skip], removed: ['assert.ok(total);'] })), []);
  assert.deepEqual(rules(fileDiff('src/sum.rs', { added: [`#[${'ign' + 'ore'} = "slow"]`] })), [['skip-added', 'src/sum.rs', 1]]);
});

test('an assertion that moves cancels; a changed one is flagged with both counts, net losses first', () => {
  const moved = [
    ...fileDiff('a.test.js', { removed: ['  assert.equal(a, 1);'] }),
    ...fileDiff('b.test.js', { added: ['    assert.equal(a, 1);'] }),
  ];
  assert.deepEqual(scanTestEdits(moved), { flags: [], total: 0 });
  const changed = [
    ...fileDiff('a.test.js', { removed: ['assert.equal(a, 1);'], added: ['assert.ok(a);'] }),
    ...fileDiff('b.test.js', { removed: ['assert.equal(b, 1);', 'assert.equal(c, 1);'] }),
    // A commented-out assertion is a removed one.
    ...fileDiff('c.test.js', { removed: ['assert.equal(d, 1);'], added: ['// assert.equal(d, 1);'] }),
  ];
  assert.deepEqual(
    scanTestEdits(changed).flags.map(({ path, removed, added }) => [path, removed, added]),
    [
      ['b.test.js', 2, 0],
      ['c.test.js', 1, 0],
      ['a.test.js', 1, 1],
    ],
  );
});

test('a deleted test file is flagged, a rename is not, and a rename with a lost assertion is', () => {
  assert.deepEqual(rules(fileDiff('tests/a.test.js', { mode: 'deleted', removed: ['assert.ok(a);'] })), [
    ['test-file-deleted', 'tests/a.test.js', undefined],
  ]);
  assert.deepEqual(rules(fileDiff('tests/b.test.js', { from: 'tests/a.test.js' })), []);
  assert.deepEqual(rules(fileDiff('tests/b.test.js', { from: 'tests/a.test.js', removed: ['assert.ok(a);'] })), [
    ['assertions-removed', 'tests/b.test.js', 1],
  ]);
  // A deleted binary or empty file has no `---` line: its path comes from the `diff --git` line.
  assert.deepEqual(
    rules(['diff --git a/t/x y_test.go b/t/x y_test.go', 'deleted file mode 100644', 'Binary files a/t/x y_test.go and /dev/null differ']),
    [['test-file-deleted', 't/x y_test.go', undefined]],
  );
});

test('a removed line that starts with "-- " and an added one with "++ " are lines, not file headers', () => {
  const lines = [
    'diff --git a/a_test.go b/a_test.go',
    '--- a/a_test.go',
    '+++ b/a_test.go',
    '@@ -3,2 +3,1 @@',
    '--- a/not-a-header',
    '-t.Fatal(err)',
    '+++ b/not-a-header either',
    '@@ -9 +8,0 @@',
    '-t.Fatal(other)',
  ];
  assert.deepEqual(scanTestEdits(lines).flags, [{ rule: 'assertions-removed', path: 'a_test.go', line: 4, removed: 2, added: 0 }]);
});

test('quoted and non-ASCII paths are read as Git prints them, and leave the request quoted', () => {
  const lines = [
    'diff --git "a/t\\303\\251sts/a \\"b\\".test.js" "b/t\\303\\251sts/a \\"b\\".test.js"',
    '--- "a/t\\303\\251sts/a \\"b\\".test.js"',
    '+++ "b/t\\303\\251sts/a \\"b\\".test.js"',
    '@@ -1 +0,0 @@',
    '-assert.ok(a);',
    'diff --git a/tests/with space.test.js b/tests/with space.test.js',
    '--- a/tests/with space.test.js\t',
    '+++ b/tests/with space.test.js\t',
    '@@ -1 +0,0 @@',
    '-assert.ok(b);',
  ];
  const { flags } = scanTestEdits(lines);
  assert.deepEqual(
    flags.map(flag => flag.path),
    ['t\u00e9sts/a "b".test.js', 'tests/with space.test.js'],
  );
  assert.equal(formatTestEditFlag(flags[0]), `assertions-removed ${JSON.stringify(flags[0].path)} old line 1: 1 removed, 0 added`);
});

test('CI, runner configuration, fixtures and snapshots are flagged by path only; new fixtures and snapshots are not', () => {
  const changed = [
    ...fileDiff('.github/workflows/ci.yml', { added: ['on: push'] }),
    ...fileDiff('web/vitest.config.ts', { removed: ['x'] }),
    ...fileDiff('tests/conftest.py', { mode: 'added', added: ['collect_ignore = []'] }),
    ...fileDiff('tests/fixtures/cli.test.js', { added: [`test.${SKIP}('x', fn);`] }),
    ...fileDiff('src/__snapshots__/view.test.js.snap', { mode: 'deleted', removed: ['x'] }),
    ...fileDiff('pkg/testdata/new.json', { mode: 'added', added: ['{}'] }),
    ...fileDiff('src/__snapshots__/new.snap', { mode: 'added', added: ['x'] }),
  ];
  assert.deepEqual(rules(changed), [
    ['ci-changed', '.github/workflows/ci.yml', undefined],
    ['runner-config-changed', 'web/vitest.config.ts', undefined],
    ['runner-config-changed', 'tests/conftest.py', undefined],
    ['fixture-changed', 'tests/fixtures/cli.test.js', undefined],
    ['snapshot-changed', 'src/__snapshots__/view.test.js.snap', undefined],
  ]);
});

test(`at most ${50} entries are listed, then their total`, () => {
  assert.equal(MAX_TEST_EDIT_FLAGS, 50);
  const lines = Array.from({ length: 60 }, (_, index) => fileDiff(`t/${index}.test.js`, { mode: 'deleted' })).flat();
  const { flags, total } = scanTestEdits(lines);
  assert.equal(flags.length, 50);
  assert.equal(total, 60);
});

// The limit of tracked lines and of kept files.
const LIMIT = 100_000;
const TOO_LARGE = /^Error: The change has too many test lines or files to scan\.$/;

test('files that cannot matter are not kept: any number of them leaves the scan whole', () => {
  // Only the limit of kept files shows from outside whether an entry stays.
  const scanner = createTestEditScanner();
  for (let index = 0; index <= LIMIT; index++) {
    for (const line of fileDiff(`src/${index}.js`, { added: ['run();'] })) scanner.line(line);
    scanner.addedFile(`notes/${index}.txt`, 'text\n');
  }
  for (const line of fileDiff('tests/a.test.js', { mode: 'deleted' })) scanner.line(line);
  assert.equal(scanner.finish().total, 1);
});

test('a change past the limit of tracked lines or of kept files is not scanned', () => {
  const lines = count => {
    const scanner = createTestEditScanner();
    scanner.addedFile('tests/a.test.js', `test.${SKIP}('x', fn);\n`.repeat(count));
    return scanner.finish();
  };
  assert.equal(lines(LIMIT).total, LIMIT);
  assert.throws(() => lines(LIMIT + 1), TOO_LARGE);
  const files = count => {
    const scanner = createTestEditScanner();
    for (let index = 0; index < count; index++) scanner.line(`diff --git a/.github/workflows/${index} b/.github/workflows/${index}`);
    return scanner.finish();
  };
  assert.equal(files(LIMIT).total, LIMIT);
  assert.throws(() => files(LIMIT + 1), TOO_LARGE);
});

const MIB = 1024 * 1024;
const fill = (start, unit, end = '') => start + unit.repeat(Math.floor((4 * MIB - start.length - end.length) / unit.length)) + end;

// Lines on which a pattern that rescans from every position needs hours, not seconds.
const ADVERSARIAL = [
  ['escaped quotes without a closing one', fill('"', '\\"')],
  ['a lone trailing backslash', fill('', '"a', '\\')],
  ['conditional attributes', fill('', '#[cfg_attr(')],
  ['a chain of assertions', fill('', 'assert.')],
  ['a chain of runners', fill('it', '.each')],
  ['options and spaces', fill('{', ' ')],
  ['a dotted annotation', fill('@', 'a.')],
];

test('a line of 4 MiB is scanned in linear time, in a hunk and in a header', () => {
  const lines = [
    ...ADVERSARIAL.flatMap(([, line]) =>
      ['js', 'py', 'go', 'rs', 'java'].map(extension => fileDiff(`tests/a_test.${extension}`, { removed: [line], added: [line] })),
    ),
    [`diff --git a/x ${fill('"', '\\"')}`],
    [`diff --git ${fill('', ' "b/')}"`],
    ['diff --git a/x b/x', `--- ${fill('"', '\\"')}`, `+++ ${fill('', '\t', 'x')}`],
  ];
  const started = performance.now();
  for (const file of lines) scanTestEdits(file);
  // A linear scan of these takes a few seconds at most; a quadratic one of one line takes hours.
  assert.ok(performance.now() - started < 60_000);
});
