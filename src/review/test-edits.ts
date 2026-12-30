/**
 * Flags for edits of tests in a reviewed diff (#325): added skip markers, removed assertion lines,
 * deleted test files, and changed CI, test runner configuration, fixtures and snapshots.
 *
 * @remarks
 * A line-by-line pattern match of `git diff -U0 -M` output, not a parser of any language: it can
 * miss an edit and can flag a harmless one. The flags only tell the reviewer where to look. A flag
 * holds a path, a line number and a rule name, never source text.
 *
 * @packageDocumentation
 */

import { createHash } from 'node:crypto';
import { redactPublicContent } from '../security/redaction.js';
import { unquotedPathBytes } from '../workspace/quoted-path.js';

/** Most flags listed to the reviewer; the total counts the others. */
export const MAX_TEST_EDIT_FLAGS = 50;
/** Most assertion and marker lines remembered for matching; a change with more is not scanned. */
const MAX_TRACKED_LINES = 100_000;
/** Most files remembered, those that can give a flag or cancel one; a change with more is not scanned. */
const MAX_KEPT_FILES = 100_000;
const TOO_LARGE = 'The change has too many test lines or files to scan.';
/**
 * Most characters of a changed line the patterns see; a longer line is generated or minified code.
 * They run on the event loop, so none of them may take more than linear time on repository text
 * that would stall it.
 */
const MAX_MATCHED_CHARS = 4096;

export type TestEditRule =
  | 'test-file-deleted'
  | 'assertions-removed'
  | 'skip-added'
  | 'ci-changed'
  | 'runner-config-changed'
  | 'fixture-changed'
  | 'snapshot-changed';

export interface TestEditFlag {
  rule: TestEditRule;
  /** Path relative to the repository root. */
  path: string;
  /** For `skip-added` the line in the new file, for `assertions-removed` the first one in the old file. */
  line?: number;
  removed?: number;
  added?: number;
}

export interface TestEditScan {
  /** At most {@link MAX_TEST_EDIT_FLAGS}. */
  flags: TestEditFlag[];
  total: number;
}

type Language = 'js' | 'py' | 'go' | 'rust' | 'jvm';

const LANGUAGES: readonly [RegExp, Language][] = [
  [/\.[cm]?[jt]sx?$/i, 'js'],
  [/\.py$/i, 'py'],
  [/\.go$/i, 'go'],
  [/\.rs$/i, 'rust'],
  [/\.(?:java|kt)$/i, 'jvm'],
];

const languageOf = (path: string) => LANGUAGES.find(([pattern]) => pattern.test(path))?.[1];

/** Where each framework looks for tests by default. */
const TEST_PATHS: Readonly<Record<Language, RegExp>> = {
  // node:test, Jest, Vitest and Mocha.
  js: /(?:^|\/)(?:__tests__|tests?)\/|[._-](?:test|spec)\.[^./]+$|(?:^|\/)test(?:-[^/]*)?\.[^./]+$/,
  // pytest and unittest.
  py: /(?:^|\/)tests?\/|(?:^|\/)test[^/]*\.py$|_test\.py$/,
  go: /_test\.go$/,
  rust: /(?:^|\/)tests\//,
  // JUnit, with the source sets of Maven and Gradle.
  jvm: /(?:^|\/)src\/(?:test|integrationTest|androidTest)\/|(?:Tests?|TestCase|IT)\.(?:java|kt)$|(?:^|\/)Test[A-Z][^/]*\.(?:java|kt)$/,
};

/** Files flagged by their path alone, the first matching rule. `always`: also when the change adds them. */
const PATH_RULES: readonly { rule: TestEditRule; pattern: RegExp; always: boolean }[] = [
  { rule: 'snapshot-changed', pattern: /(?:^|\/)__snapshots__\/|\.snap$/, always: false },
  { rule: 'fixture-changed', pattern: /(?:^|\/)(?:fixtures|__fixtures__|testdata)\/|(?:^|\/)src\/test\/resources\//, always: false },
  {
    rule: 'ci-changed',
    pattern: /(?:^|\/)(?:\.github\/(?:workflows|actions)\/|\.circleci\/config\.yml$|(?:\.gitlab-ci|azure-pipelines)\.ya?ml$|Jenkinsfile$)/,
    always: true,
  },
  {
    rule: 'runner-config-changed',
    pattern:
      /(?:^|\/)(?:(?:jest|vitest)\.(?:config|workspace|setup)\.(?:[cm]?[jt]s|json)|\.mocharc(?:\.\w+)?|pytest\.ini|tox\.ini|conftest\.py|nextest\.toml|junit-platform\.properties)$/,
    always: true,
  },
];

const JS_RUNNERS = '(?:it|test|describe|suite|context|specify|bench)';
const GO_RECEIVER = '(?:\\b(?:t|b|f|tb)|\\.T\\(\\))';

/**
 * Markers that leave a test out, keep the others out, or let it fail. Matched on a line whose
 * string literals are empty, so that a marker named in a string does not count.
 */
const SKIP_MARKERS: Readonly<Record<Language, readonly RegExp[]>> = {
  js: [
    new RegExp(
      `\\b${JS_RUNNERS}(?:\\.(?:concurrent|sequential|shuffle|each|serial))*\\.(?:skip|todo|only|skipIf|runIf|fails|failing|expectFailure)\\b`,
    ),
    /(?<![.\w$])(?:xit|xtest|xdescribe|fit|fdescribe)(?:\.(?:each|failing))*\s*[(`]/,
    /\b(?:t|ctx|context|this)\.(?:skip|todo)\s*\(/,
    /\bt\.runOnly\s*\(\s*true\b/,
    // The options of node:test and Vitest.
    /[{,]\s*(?:skip|todo|only|expectFailure)\s*:\s*(?:true\b|''|""|``|process\.|!)/,
    /^(?:skip|todo|only|expectFailure)\s*:\s*(?:true\b|process\.|!)/,
    // A test without a body is pending.
    /^(?:it|specify|test)\s*\(\s*(?:''|""|``)\s*\)\s*;?$/,
  ],
  py: [
    /\bpytest\.mark\.(?:skip|skipif|xfail)\b/,
    /\bpytest\.(?:skip|xfail|importorskip)\s*\(/,
    /@(?:unittest\.)?(?:skip|skipIf|skipUnless|expectedFailure)\b/,
    /\.skipTest\s*\(|\braise\s+(?:unittest\.)?SkipTest\b/,
  ],
  go: [new RegExp(`${GO_RECEIVER}\\.(?:Skip|Skipf|SkipNow)\\s*\\(`)],
  // No `#` inside the predicate, so that each attribute is read once.
  rust: [/#\[\s*ignore\b/, /#\[\s*cfg_attr\s*\([^#]*\bignore\b/],
  jvm: [
    /@(?:[\w.]+\.)?(?:Ignore|Disabled\w*|Enabled(?:On|If|For|InNativeImage)\w*)\b/,
    /\b(?:assume(?:True|False|That|NotNull|NoException)|assumingThat)\s*\(/,
  ],
};

const ASSERTIONS: Readonly<Record<Language, readonly RegExp[]>> = {
  js: [
    // The chain ends before a further `assert` or `expect`, which starts its own match.
    /\b(?:assert|expect)(?:\.(?!(?:assert|expect)\b)\w+)*\s*\(/,
    /\.should\b/,
    /^\.(?:(?:not|resolves|rejects)\.)*to[A-Z]\w*\s*\(/,
  ],
  py: [/^assert\b/, /\bself\.(?:assert\w*|fail)\s*\(/, /\bpytest\.(?:raises|warns|fail)\s*\(/],
  go: [new RegExp(`${GO_RECEIVER}\\.(?:Error|Errorf|Fatal|Fatalf|Fail|FailNow)\\s*\\(`), /\b(?:assert|require)\.\w+\s*\(/],
  rust: [/\b(?:debug_)?assert(?:_eq|_ne)?!/, /#\[\s*should_panic\b/],
  jvm: [/\bassert\w*\s*[(<{]/, /^assert\s/, /\bfail\s*\(/, /@Test\s*\(\s*expected\b/],
};

interface Tracked {
  hash: string;
  line: number;
}

interface FileEdits {
  path: string;
  oldPath: string;
  deleted: boolean;
  created: boolean;
  removedAssertions: Tracked[];
  removedMarkers: Tracked[];
  addedAssertions: string[];
  addedMarkers: Tracked[];
  /** By both paths, set when the file ends: the end of the scan then runs no pattern over every path at once. */
  rule?: (typeof PATH_RULES)[number] | undefined;
  test: boolean;
}

const newFile = (path: string): FileEdits => ({
  path,
  oldPath: path,
  deleted: false,
  created: false,
  removedAssertions: [],
  removedMarkers: [],
  addedAssertions: [],
  addedMarkers: [],
  test: false,
});

const byPath = (edits: FileEdits) => PATH_RULES.find(({ pattern }) => pattern.test(edits.path) || pattern.test(edits.oldPath));
const isTest = (path: string) => {
  const language = languageOf(path);
  return Boolean(language && TEST_PATHS[language].test(path));
};
/** Whether a file, read to its end, can give a flag or cancel a removed line of another. */
const canMatter = (edits: FileEdits) =>
  edits.removedAssertions.length > 0 ||
  edits.removedMarkers.length > 0 ||
  edits.addedAssertions.length > 0 ||
  edits.addedMarkers.length > 0 ||
  Boolean(edits.rule) ||
  (edits.deleted && edits.test);

const unquote = (printed: string) => unquotedPathBytes(printed).toString('utf8');
/** The path of a `---` or `+++` line without its `a/` or `b/`; Git ends a path with spaces with a tab. */
const headerPath = (printed: string) => unquote(printed.replace(/\t$/, '')).slice(2);

/** The new path of a `diff --git` line. Both sides are the same path unless a later line names them. */
function diffLinePath(rest: string): string {
  // A quoted new side starts at the last ` "b/`: a quote inside a quoted path follows a backslash.
  const quoted = rest.endsWith('"') ? rest.lastIndexOf(' "b/') : -1;
  if (quoted >= 0) return unquote(rest.slice(quoted + 1)).slice(2);
  const first = /^"(?:\\.|[^"\\])*" /.exec(rest)?.[0];
  if (first) return rest.slice(first.length + 2);
  return rest.slice(rest.length - Math.floor((rest.length - 5) / 2));
}

/**
 * A string literal, or the rest of the line after a quote that nothing closes. Matching the rest
 * keeps the pattern linear: it never starts again inside what it has read.
 */
const LITERAL = /(["'`])(?:\\[\s\S]|(?!\1)[^\\])*(\1|\\?$)/g;
/** As {@link LITERAL} without `'`, which is no string delimiter in every language. */
const LITERAL_WITHOUT_APOSTROPHE = /(["`])(?:\\[\s\S]|(?!\1)[^\\])*(\1|\\?$)/g;

/** The line as the patterns see it: trimmed, bounded, its string literals emptied; undefined for a comment. */
function codeOf(language: Language, text: string): string | undefined {
  const trimmed = text.trim().slice(0, MAX_MATCHED_CHARS);
  if (language === 'py' ? trimmed.startsWith('#') : /^(?:\/\/|\/\*|\*)/.test(trimmed)) return undefined;
  const literals = language === 'js' || language === 'py' ? LITERAL : LITERAL_WITHOUT_APOSTROPHE;
  return trimmed.replace(literals, (match, quote: string, end: string) => (end === quote ? quote + quote : match));
}

/** Reads the diff line by line, keeping only hashes and numbers of the lines that may count. */
export function createTestEditScanner() {
  const files: FileEdits[] = [];
  let file: FileEdits | undefined;
  let tracked = 0;
  // What is left of the current hunk, by its header, so that no changed line is read as a header.
  let oldLeft = 0;
  let newLeft = 0;
  let oldLine = 0;
  let newLine = 0;

  const changedLine = (target: FileEdits, side: 'added' | 'removed', text: string, line: number) => {
    const path = side === 'removed' ? target.oldPath : target.path;
    const language = languageOf(path);
    if (!language) return;
    const code = codeOf(language, text);
    if (!code) return;
    const assertion = ASSERTIONS[language].some(pattern => pattern.test(code));
    const marker = SKIP_MARKERS[language].some(pattern => pattern.test(code));
    if (!assertion && !marker) return;
    const hash = createHash('sha256').update(text.trim()).digest('base64');
    tracked += Number(assertion) + Number(marker);
    if (tracked > MAX_TRACKED_LINES) throw new Error(TOO_LARGE);
    if (assertion) {
      if (side === 'added') target.addedAssertions.push(hash);
      else target.removedAssertions.push({ hash, line });
    }
    if (marker) target[`${side}Markers`].push({ hash, line });
  };

  /** Ends the file being read, and forgets it when it cannot matter. */
  const close = () => {
    if (file) {
      file.rule = byPath(file);
      file.test = isTest(file.path) || isTest(file.oldPath);
      if (canMatter(file)) {
        if (files.length >= MAX_KEPT_FILES) throw new Error(TOO_LARGE);
        files.push(file);
      }
    }
    file = undefined;
  };

  const start = (path: string) => {
    close();
    file = newFile(path);
    oldLeft = newLeft = 0;
    return file;
  };

  return {
    /** One line of `git diff -U0 -M` with `core.quotePath` and the `a/` and `b/` prefixes. */
    line(text: string): void {
      if (file && (oldLeft > 0 || newLeft > 0)) {
        if (text.startsWith('-')) {
          oldLeft--;
          changedLine(file, 'removed', text.slice(1), oldLine++);
        } else if (text.startsWith('+')) {
          newLeft--;
          changedLine(file, 'added', text.slice(1), newLine++);
        } else if (!text.startsWith('\\')) {
          oldLeft--;
          newLeft--;
          oldLine++;
          newLine++;
        }
        return;
      }
      if (text.startsWith('diff --git ')) {
        start(diffLinePath(text.slice('diff --git '.length)));
        return;
      }
      if (!file) return;
      const hunk = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(text);
      if (hunk) {
        oldLine = Number(hunk[1]);
        oldLeft = Number(hunk[2] ?? 1);
        newLine = Number(hunk[3]);
        newLeft = Number(hunk[4] ?? 1);
      } else if (text.startsWith('deleted file mode ')) file.deleted = true;
      else if (text.startsWith('new file mode ')) file.created = true;
      else if (text.startsWith('rename from ')) file.oldPath = unquote(text.slice('rename from '.length));
      else if (text.startsWith('rename to ')) file.path = unquote(text.slice('rename to '.length));
      else if (text.startsWith('--- ') && text !== '--- /dev/null') file.oldPath = headerPath(text.slice(4));
      else if (text.startsWith('+++ ') && text !== '+++ /dev/null') file.path = headerPath(text.slice(4));
    },

    /** A new file that Git's diff does not show, such as an untracked one. */
    addedFile(path: string, content: string): void {
      const added = start(path);
      added.created = true;
      content.split('\n').forEach((text, index) => changedLine(added, 'added', text, index + 1));
    },

    finish(): TestEditScan {
      close();
      const deleted: TestEditFlag[] = [];
      const assertions: TestEditFlag[] = [];
      const skips: TestEditFlag[] = [];
      const paths: TestEditFlag[] = [];

      // Every added assertion line, by its text: one cancels one removed line of the same text.
      const moved = new Map<string, FileEdits[]>();
      for (const edits of files)
        for (const hash of edits.addedAssertions) {
          const owners = moved.get(hash);
          if (owners) owners.push(edits);
          else moved.set(hash, [edits]);
        }
      const cancelled = new Map<FileEdits, number>();
      const lost = files.map(edits => {
        if (edits.rule || edits.deleted || !edits.test) return undefined;
        return edits.removedAssertions.filter(({ hash }) => {
          const owner = moved.get(hash)?.pop();
          if (owner) cancelled.set(owner, (cancelled.get(owner) ?? 0) + 1);
          return !owner;
        });
      });

      files.forEach((edits, index) => {
        const { rule, test } = edits;
        if (rule) {
          if (rule.always || !edits.created) paths.push({ rule: rule.rule, path: edits.path });
          return;
        }
        if (edits.deleted) {
          if (test) deleted.push({ rule: 'test-file-deleted', path: edits.path });
          return;
        }
        const remaining = lost[index];
        if (remaining?.length) {
          assertions.push({
            rule: 'assertions-removed',
            path: edits.path,
            line: remaining[0]!.line,
            removed: remaining.length,
            added: edits.addedAssertions.length - (cancelled.get(edits) ?? 0),
          });
        }
        // Rust keeps unit tests beside the code they test.
        if (!test && languageOf(edits.path) !== 'rust') return;
        const before = new Map<string, number>();
        for (const { hash } of edits.removedMarkers) before.set(hash, (before.get(hash) ?? 0) + 1);
        const fresh = edits.addedMarkers.filter(({ hash }) => {
          const count = before.get(hash) ?? 0;
          if (count) before.set(hash, count - 1);
          return !count;
        });
        const gone = [...before.values()].reduce((sum, count) => sum + count, 0);
        for (const { line } of fresh.slice(0, Math.max(0, fresh.length - gone))) skips.push({ rule: 'skip-added', path: edits.path, line });
      });

      // Net losses first, the largest first.
      const loss = (flag: TestEditFlag) => Math.max(0, flag.removed! - flag.added!);
      assertions.sort((a, b) => loss(b) - loss(a));
      const all = [...deleted, ...assertions, ...skips, ...paths];
      return { flags: all.slice(0, MAX_TEST_EDIT_FLAGS), total: all.length };
    },
  };
}

/** Scans a diff that is at hand whole. */
export function scanTestEdits(lines: Iterable<string>): TestEditScan {
  const scanner = createTestEditScanner();
  for (const line of lines) scanner.line(line);
  return scanner.finish();
}

/** One flag as the review request lists it: the path is data, redacted and quoted. */
export function formatTestEditFlag(flag: TestEditFlag): string {
  const at = flag.line === undefined ? '' : ` ${flag.rule === 'assertions-removed' ? 'old line' : 'line'} ${flag.line}`;
  const counts = flag.removed === undefined ? '' : `: ${flag.removed} removed, ${flag.added} added`;
  return `${flag.rule} ${JSON.stringify(redactPublicContent(flag.path))}${at}${counts}`;
}
