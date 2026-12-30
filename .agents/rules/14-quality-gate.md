---
trigger: model_decision
description: Read before choosing or running checks, builds or tests, changing CI, creating, using or removing a worktree, editing files in the main checkout, starting or stopping processes, writing or deleting local files, or delegating a task
---

# P1: CoAgent8 quality gate

CoAgent8 project rule. It adds scopes and checks to
[core rule 04](core/04-quality-gate.md) and never removes one. The commands are
listed in [`.agents/project.md`](../project.md#commands).

A change to a file the formatter covers passes `npm run format:check` before
it is pushed; CI runs the same check on every PR.

## Additional scopes

| Scope | Required local evidence |
| --- | --- |
| Installation commands or executable examples | The prose checks plus focused verification of the changed behavior, in an isolated environment when needed. Report commands not executed. |
| TSDoc or documentation tooling | `npm run lint:docs` and `npm run docs`; typecheck and runtime checks when executable code changed too. |
| Runtime logic, schemas, adapters or routing | Typecheck and focused behavioral tests; build when bundle compatibility is affected. Broaden for shared contracts or unresolved integration risk. |
| Process lifecycle, cancellation, sandbox, privacy or sessions | Typecheck and the relevant unit, integration and failure-path tests on the affected platforms. Verify owned cleanup and hidden Windows descendants. |
| Dependencies, build, package contents or entry points | Typecheck, `npm run check:dependencies`, build, package inspection, `npm run test:consumer` and the affected regression tests. Package safety is not limited to changes in `src/`. |
| A runtime change that reaches the package (tool list, skills, exports) | Everything CI runs after the tests: `npm run docs`, `npm run build`, `npm pack --dry-run`, `npm run test:consumer`, `node tooling/scripts/publish-npm.cjs --dry-run`, `npm run package:vscode`. |
| VS Code or setup integration | The relevant setup and provider tests and the build and package checks; real host acceptance for changed installation, update or repair claims, in isolated profiles that keep working registrations. |
| Test harness or CI | Discovery, selection and cleanup regressions and the affected suite; the required status checks stay valid. |

Whatever the scope, run `npm run changelog:check` before every push and preview
the PR title with `npm run changelog:check -- --with-commit "<PR title>"`
before opening a PR or changing its title
([rule 12](12-release-workflow.md#6-changelog)). Both only read the Git history,
so they apply to prose-only changes too.

## CI

CI (`.github/workflows/ci.yml`) runs on GitHub-hosted runners (owner decision
2026-12-23: this stays). Its six test jobs run on every PR, whatever paths changed.
On a push to `develop` or a release line a short first job
(`tooling/scripts/decide-ci-matrix.mjs`) skips them when this is the first
attempt of the run, the content is identical to the head of the merged PR, that
head was up to date with its target, its newest PR run is green and clears every
red run of that head ([rule 16](16-repository-and-pull-requests.md#red-develop)),
no run of it is unfinished, and no other PR is found with that head; in every other case, also when the comparison fails, they
run. Once a day
they run on `develop` unless its head already had a full run: the daily run then
does not repeat the tests, and ends red while a red full run of that head stands.
`gh workflow run ci.yml --ref develop` starts them by hand
(owner decision 2026-12-23, #392). CI is never the first run of a
new or changed test: it passes locally first, on the platform at hand. A change
of the workflow, the formatter, TypeScript or the test harness is checked in a
clean checkout (a new worktree, `npm ci`, the steps in the order of `ci.yml`)
before the push, since a pass on an existing build is not evidence for it.

## Worktrees and local files

- The main checkout belongs to the owner: it stays on `develop`, and an agent
  never switches its branch or leaves changes in it. After a merge an agent may
  update it with `git pull --ff-only` when its tree is clean.
- A change is made in a worktree in `../coagent8-worktrees/`, in a folder named
  after its branch with `/` turned into `-`, made from the main checkout:

  ```bash
  git fetch origin
  git worktree add --no-track -b <type>/<short-name> ../coagent8-worktrees/<type>-<short-name> origin/develop
  ```

  A backport starts from its line instead. A worktree for a check alone gets a
  `test/<what>` branch, never a detached HEAD. One branch has one worktree; a
  task that continues on the branch reuses it.
- The worktree and its local branch are removed in the session that ends their
  use: after the squash merge and its green run on `develop`, or when the work is
  dropped. First stop the processes started there, then
  `git worktree remove <path>` and `git branch -D <branch>`. When Windows leaves
  the folder behind, the same session deletes the rest of that folder, which it
  has just checked, and runs `git worktree prune`.
- An agent deletes nothing that may hold work: a worktree with uncommitted
  changes, with ignored files other than `node_modules/`, build output,
  `.artifacts/` and `.task/`, or whose HEAD is neither on a branch of `origin` nor the head
  of a merged PR; a worktree another session uses; and a folder Git does not
  know that the agent did not just remove itself. These go to the owner with
  what they hold. `node tooling/agents/check-worktrees.mjs` lists the leftovers
  with the command for each, or says to ask the owner; it deletes nothing.
- The command guard (`tooling/agents/agent-command-guard.mjs`), a hook in Claude
  Code, refuses a branch switch of the main checkout and a worktree in the wrong
  place, besides the pushes and publications that rules 12 and 16 forbid. It stops
  mistakes and is no sandbox; a refusal is not worked around.
- The coordinator's working notes (task specs, check reports, review texts, a
  handoff for a restart) live in the worktree's `.task/` folder, which
  `.gitignore` lists. No personal data, secrets or transcripts. The folder goes
  with its worktree. A reviewer works on a snapshot without ignored files, so
  instructions are passed inline in the `review` call, never as a path.
- Other logs, drafts and scripts go to the session scratch directory (core rule
  04), never next to the repository or into its tracked tree.
- An agent stops only processes it started. It never touches the owner's running
  MCP servers, `~/.coagent8/` or client registrations; a check that needs them
  uses an isolated profile.
- Suites that start processes run alone: no second full suite and no CoAgent8
  review beside them ("Test runner" below).

## Test runner

`node tests/run.cjs <file>...` runs only the listed test files; with no file
arguments it discovers the full inventory. Concurrency defaults to two test
files and can be overridden with `--test-concurrency=N`. Each test ends after
300,000 ms, which `--test-timeout=N` overrides. On Windows the runner refuses to
start without the process job helper (#305). CI runs the suite once, under
coverage, with one test file per processor (#531). Never run the full suite concurrently with a CoAgent8 review.

## Source, bundle and artifact provenance

Most unit tests import `src/` through tsx, and the MCP end-to-end fixtures
launch source. Setup and integration checks can execute `dist/index.cjs`; build
first when testing them against current runtime changes. `npm test` does not
rebuild `dist/`, and a source-loaded pass does not establish the provenance of a
pre-existing bundle. A build after a suite run cannot make that run fresh-dist
evidence.

The consumer smoke installs a tarball in an isolated environment with fixture
CLIs. It verifies package contents and compares the supplied bundle with
freshly built source. Keep the manifest and artifact SHA-256 and record whether
the smoke packed a new artifact or checked a supplied one. Fixtures establish
protocol behavior, not native CLI authentication, sandbox isolation or host UI.
Restart MCP clients that keep an old bundle before live integration acceptance.

`.artifacts/` holds only what project scripts write there: build and packaging
output, coverage, API documentation and acceptance evidence. Agents keep their
scripts, logs and drafts out of it ("Worktrees and local files"), so
that removing `.artifacts/` before a clean rebuild loses nothing and packaging
never picks up agent files (owner decision 2026-10-13, `PROPOSALS-001g`).
Evidence worth keeping goes into the PR or the issue.

## Full release gate

For a release candidate, a shared-runtime overhaul or another change whose risk
spans the whole package, run on a clean checkout:

```bash
npm run typecheck
npm run build
npm test
npm pack --dry-run
npm run test:consumer
```

Validate required assets and exclusions, bundled runtime loading and the exact
tarball intended for distribution, with the applicable coverage, documentation
and VSIX checks. Release governance in [rule 12](12-release-workflow.md) also
requires the six supported OS/Node jobs, soak evidence and independent review.
Record platform, Node version, base, candidate and tree hashes, artifact SHA-256
and check results. Candidate content changes invalidate release approval.
