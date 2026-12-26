---
trigger: model_decision
description: Read before starting a task (issue first, research, update check, red develop), creating, planning or closing issues, recording a finding, fixing a bug, a review finding or a failing test, and before work on branches, commits, pushes, pull requests or a merge, also after the merge
---

# P0: Repository, issues, commits and pull requests

CoAgent8 project rule. It adds requirements to
[core rule 02](core/02-git-workflow.md) and never relaxes one. Versions,
releases and the changelog are in [rule 12](12-release-workflow.md), reviews in
[rule 13](13-review.md), checks and worktrees in
[rule 14](14-quality-gate.md). "Issue first", "Before a fix" and "Red develop"
come from the owner's practice in another repository (owner decision 2026-12-23,
#367).

The process follows widely used conventions:
[Semantic Versioning 2.0.0](https://semver.org/spec/v2.0.0.html),
[Conventional Commits 1.0.0](https://www.conventionalcommits.org/en/v1.0.0/) and a
`develop` plus release-line branch model (owner decision 2026-10-10):
a permanent integration branch, one branch per maintained `X.Y` line, releases as
tags on those branches, and squash-merged pull requests.

## Who does what

[Core rule 02](core/02-git-workflow.md#who-does-what) is the table; the
standing go-aheads for pushing, opening and merging PRs are in
[`.agents/project.md`](../project.md#standing-go-aheads), and
[rule 12](12-release-workflow.md#who-does-what) adds the release steps. The
author does not leave routine PR preparation, check selection or evidence
collection for the owner (owner clarification 2026-10-12). An agent closes an
issue only through the merged PR that fixes it, on the owner's instruction, or
as not reproduced ("Before a fix").

## Red develop

- `develop` is red while one of its CI runs that ended in anything but success still
  stands. Only a green run that was created later and started after the red one ended
  clears it, or a green re-run of the red run itself; a green run that overlapped it
  does not. A cancelled run does not count, but a re-run is red until it ends green.
  The daily run and one started by hand count like the run of a push, and a daily run that skips the tests of a red commit
  ends red ([rule 14](14-quality-gate.md#ci)). An agent checks it before it starts a task
  and at the start of a session (`node tooling/agents/check-develop-ci.mjs`)
  and reports it to the owner with the update check.
- One merge at a time: the next merge waits until the `develop` run of the
  previous squash commit and `develop` are green. That run is the short run when the
  content was already tested on its PR, and the full run otherwise (owner decision
  2026-12-23, #392). After its own merge an agent watches that
  run to the end; starting the next task meanwhile is fine, leaving the run
  unread is not.
- While `develop` or a release line is red, its repair is the first task, and
  only the PR that repairs it may merge there. The agent reads the failed jobs,
  finds the cause, fixes it with a test that reproduces it and tells the owner
  the cause. A job is run again only when its cause is known and its fix is in a
  PR, or when the cause is outside the repository (a GitHub outage), which its
  issue or PR then records; a green re-run alone is not evidence.

## Issue first

Every piece of work, and every finding, request of the owner or review remark
that leads to work, goes in this order:

1. Search the tracker, open and closed, by keywords, symbols, paths and area
   (`gh issue list --state all --search "..."`). An open issue is used, not
   repeated. A closed one is reopened with a comment when the same problem came
   back; a new case of it gets a new issue that links it.
2. Search for data: the primary sources of
   [`.agents/project.md`](../project.md#primary-sources), and for behavior a
   user or a calling agent sees also how the clients and other tools solve it.
3. Open an issue only when step 1 found none, with its type, priority and
   `area:` labels ([`.agents/project.md`](../project.md#issue-types-and-labels)).
   A part of a larger planned issue becomes its sub-issue.
4. Carry the issue out only when that was asked: the owner's request or
   decision, recorded on the issue with its date, or work the rules already
   order (a red `develop`, a due update, a standing go-ahead). A task list an
   agent wrote itself is not a request.

The issue records the search in one dated line, `Duplicate check: ...`, with the
words searched and the related issues found, in its body or a comment, before
the first commit of the work.

## Research before a plan

Owner decision 2026-12-23 (#399): research, with a check of the documentation,
comes before the plan is consulted and before coding. Every change of code goes:
research, record, plan, `consult` on the plan when the change is not trivial,
code.

- **What it covers.** The [primary sources](../project.md#primary-sources) at the
  pinned or installed version
  ([core rule 00](core/00-core-invariants.md#authoritative-sources-and-no-guessing));
  the existing code, searched by purpose, and the
  [ARCHITECTURE](../../docs/ARCHITECTURE.md) contracts that apply; for behavior a
  user or a calling agent sees, how clients and other tools solve it. The search
  made for the issue counts while it is still current. A defect adds its
  reproduction and line history ("Before a fix").
- **Record.** A dated comment on the issue starts `Research:` and gives each
  finding with its source and version, what the sources do not settle, and what
  that means for the plan. A small change needs one line, which may say that no
  outside contract is touched. No personal data, local paths or private code.
- **Gate.** Without the record there is no `consult` on the plan and no code, by
  the coordinator or by a delegate. The `consult` request and the task spec quote
  the findings. A finding that later contradicts the plan sends the work back to
  this step.

## Before a fix

A defect, above all an older one, is not fixed blindly, so that fixes do not
pile up on each other. This tightens steps 1 and 2 of the
[fix procedure](core/00-core-invariants.md#fix-procedure).

- **Reproduction.** Before any code, the agent reproduces the defect at its
  boundary (an MCP or CLI call, the extension in an isolated VS Code) on the
  fetched `origin/develop`; for a finding a topic branch introduced, on that
  branch. A dated comment on the issue starts `Reproduction on <sha>` and gives
  the boundary, the conditions and steps, `Result: STILL PRESENT`, `CHANGED`,
  `NOT REPRODUCED` or `BLOCKED`, and what it could not cover. No personal data,
  local paths or private code.
- **Not reproduced** stops the work. The comment names the change that probably
  fixed it and what stays uncertain, and the agent closes the issue as "not
  planned" with the label `cannot-reproduce` (owner decision 2026-12-23). It is
  reopened when the defect comes back. `BLOCKED` closes nothing.
- **Line history.** Before choosing the fix, the agent reads the history of the
  lines it will change (`git blame`, `git log -L`, `git log -S`, the PRs behind
  them). A `Line history:` line in the same comment names the earlier fixes, why
  they did not hold and the decisions the fix must not silently revert.
- The PR links that comment: `Reproduction (#N): <comment url>`.

A defect found and fixed inside the review of one topic branch needs no issue
comment; its reproduction is the regression test in that PR.

## Findings and tester feedback

[Core rule 02](core/02-git-workflow.md#findings) "Findings" applies; in addition:

- One issue per problem that can be verified, fixed and closed on its own. Group
  cases only when they share a cause and a fix.
- The body states the symptom and its impact, the paths or symbols, the
  conditions, `Evidence:` with its limits, the expected behavior and
  `Acceptance criteria` that can be checked.
- Bugs are reported as GitHub issues. Testers should include the output of the
  `issue` tool (a sanitized report to paste into the form) and of `doctor`, the
  OS, Node version, CoAgent8 version and backend CLI versions.
- Priority for bugs: `priority: high` (safety, data loss, tool unusable, or an
  incorrect result or contract violation), `priority: medium` (robustness or
  degraded behavior), `priority: low` (cosmetic). It is not the review severity
  of core rule 03. `priority: high` issues block the next stage tag. A fixed bug is
  closed by its PR (`Fixes #...`).
- Never paste credentials, configuration files or private code into issues;
  maintainers redact any that appear.

## Branches

Every commit on `develop` and on a line is a squash commit that GitHub created
from one pull request: `<PR title> (#N)`, signed by GitHub and therefore shown as
**Verified**. Nothing reaches these branches any other way: direct pushes and
force pushes to `develop` or to a release line (`X.Y.x`) are forbidden. Each
coherent result - feature, fix, release or backport - travels as one topic branch
and PR; implementation subtasks are not automatically separate pull requests.

| Branch | Purpose | Created from | Merges into | Lifetime |
| --- | --- | --- | --- | --- |
| `develop` | Default branch. Integration of the next version; betas are tagged here | - | - | Permanent |
| `X.Y.x` (for example `1.0.x`) | Release line of version X.Y: its release candidates (for 1.0 the previews after feature freeze, from `0.10.0`), the final `X.Y.0` and patches `X.Y.Z` | `develop` at feature freeze (the release commit of the first release candidate) | - (receives backports) | Until the line's end of support |
| Topic branch | One change | `develop` (a backport branch: the line) | Its source branch | Until merged |

* There is **no `main` branch** (owner decision 2026-10-10). The repository's
  front page is `develop`; released states are tags and GitHub Releases.
* Release stages are **tags**, never branches, named `vX.Y.Z` after the version
  ([rule 12](12-release-workflow.md#4-versioning)): betas `v0.6.0` -> `v0.7.0`
  -> `v0.8.0` -> `v0.9.0` (on `develop`) -> release candidates `v0.10.0` ->
  `v1.0.0` -> `v1.0.1` (on `1.0.x`). How many betas and release candidates
  there are follows the roadmap's release acceptance; each preview takes the next minor. A tag
  freezes the exact state of a stage forever.
* The first release is `v0.6.0` (prepared as 1.0.0-beta.2), the first squash
  commit of that work on `develop`. The npm name placeholder `1.0.0-beta.1` holds
  the place of `0.5.0`: the owner withdraws it from npm, and it has no tag, GitHub
  Release or changelog entry (owner decision 2026-10-11, REPO-003).
* **Feature freeze** creates the line: the owner branches `X.Y.x` from `develop`
  at the release commit of its first release candidate (for 1.0: the first
  preview tagged on `1.0.x`). From then on `develop` carries the next version's
  features and `X.Y.x` takes only release-blocking fixes and, after `X.Y.0`,
  patch fixes.
* **Fixes for a line** land on `develop` first. A fix that a maintained line
  also needs is then **backported**: a branch `backport/<N>-<desc>` from the line
  with `git cherry-pick -x <develop-sha>`, and a PR into the line titled like the
  original with the suffix `(backport #N)`, squash-merged. Only a fix that does
  not apply to `develop` (code already gone there) targets the line directly.
* **No merge commits.** `develop` and the lines have linear history of squash
  commits only. A line is never merged into `develop`; the changelog of each
  branch is generated on that branch ([rule 12](12-release-workflow.md#6-changelog)).
* Branch names never equal tag names: lines are `X.Y.x`, tags are `vX.Y.Z...`.

### Topic branch names

Names and prefixes follow [core rule 02](core/02-git-workflow.md#branches),
including the explicit force-push lease (owner decision 2026-10-18,
`PROPOSALS-001k`). This project adds two prefixes:

| Prefix | Use |
| --- | --- |
| `release/` | A release PR ([rule 12](12-release-workflow.md#5-release-process)): `release/v0.7.0` |
| `backport/` | A cherry-pick of a merged `develop` fix into a line (above) |

## Commit messages

Every commit that lands on `develop` or a line - in practice, every
squash-merge commit - must follow Conventional Commits 1.0.0:

```text
<type>(<scope>)!: <subject>

<body>

<footers>
```

* **type** (lowercase): `feat`, `fix`, `perf`, `refactor`, `docs`, `test`,
  `build`, `ci`, `chore`, `revert`. `feat` and `fix` appear in release notes;
  `feat` implies a minor version bump after 1.0.0, `fix` a patch bump.
* **scope** (optional, lowercase): the owning module or area, for example
  `process`, `history`, `sessions`, `redaction`, `routing`, `adapters`, `server`,
  `setup`, `vscode`, `rules`, `release`, `deps`.
* **`!`** before the colon, together with a `BREAKING CHANGE:` footer, marks an
  incompatible change to the MCP tool contract, configuration, stored data or CLI.
* **subject**: imperative mood ("add", not "added"), no trailing period, at most
  72 characters including type and scope, English (see
  [core rule 05](core/05-language-and-style.md)).
* **body** (required unless trivial): wrapped at 72 characters; explain *why* the
  change is needed and what behavior changes, not a file list.
* **footers** (one per line):
  * `Fixes #123` / `Refs #123` - linked GitHub issue;
  * `BREAKING CHANGE: <description and migration>`;
* No AI attribution ([core rule 02](core/02-git-workflow.md#commits-and-pull-requests))
  also covers changelogs and release notes; the owner is the sole author and
  copyright holder, and the reviewer rejects a commit or PR that carries it.

Examples:

```text
fix(process)!: identify Windows descendants by PID and creation time

The CIM sweep matched processes by ParentProcessId alone, so a reused PID
could select unrelated user processes. Tree selection now runs in a pure
function that rejects children created before their parent.

BREAKING CHANGE: terminateProcessTree no longer accepts extraPids.
Fixes #42
```

```text
docs(rules): define release lines, tags and PR process
```

Commits on topic branches disappear in the squash, but their headers must still
be valid Conventional Commits: the changelog check that runs before every push
([rule 12](12-release-workflow.md#6-changelog)) rejects any other subject. The pull request title and description
become the final commit, so they must meet this section.

## Pull requests

### Opening

* Target `develop`; a backport targets its line ("Branches"). A release PR
  targets the branch that will carry the tag ([rule 12](12-release-workflow.md#5-release-process)). Push the branch only
  within the go-ahead ("Who does what"); GitHub needs it to open the PR.
* **Title**: a valid Conventional Commit header ("Commit messages"). It becomes the
  squash-merge subject and the changelog entry. Preview that entry with the
  changelog check ([rule 12](12-release-workflow.md#6-changelog)) before opening the PR and whenever the title
  changes. Never put the PR number in the title: GitHub appends ` (#N)` on
  squash, so a title ending in `(#N)` lands as `(#N) (#N)`.
* Open as **draft** while work or verification is incomplete.
* One coherent result per PR. Keep its implementation, regression tests and
  related documentation together; use commits and a checklist for subtasks.
  Several issues may share a PR when they implement the same result.
* Split when a part has independent value, risk or rollback, needs a separate
  owner decision, or the combined scope cannot be reviewed effectively. Do not
  split by line count, file, client, task ID or test count, and do not batch
  unrelated fixes just to reduce the number of PRs. Never separate a fix from
  its tests or leave an incomplete migration. Release PRs and backports stay
  separate.
* Changes to rules, AGENTS.md or the workflow are their own result and travel
  in their own PR, so the history and the changelog show them.
* The evidence of a delivery stays in its PR and the issue it closes or
  advances; no separate record is written (owner decision 2026-11-05).
* For a grouped PR, name every issue it covers and its acceptance checks. Internal
  dependencies are completed in order on the same branch; external dependencies
  must be satisfied before starting. Review and required CI cover the combined
  current head, using the union of affected verification scopes (rule 14).
* **Description** (English) follows the
  [PR template](../../.github/pull_request_template.md) and has these sections.
  Scale detail to the change's risk; a small prose PR can use a sentence per
  section. The template is a writing aid, not another source of requirements.
  1. **Summary** - the concrete problem and resulting behavior, suitable for
     the squash commit body. Keep verification and process notes below.
  2. **Links** - `Fixes #...` / `Refs #...`.
     Link referenced documents and headings; write `None` if none apply.
  3. **Changes** - notable behavior, contract or migration effects, and the
     `pending` changelog entry from the title preview, or explain
     why the generator omits it. Highlight architectural decisions the owner
     should assess. Do not narrate commit organization or repeat the file list.
     Screenshots and before/after examples are useful only when they help
     evaluate the affected behavior.
  4. **Verification** - the commands run, platform and Node version, and each
     result as PASS, FAIL or NOT_RUN with a reason, selected per
     [rule 14](14-quality-gate.md). Never report an unexecuted check as PASS.
     Identify the checked snapshot (commit SHA, or explicitly a local dirty
     diff). Separately record independent review per
     [core rule 03](core/03-review.md#evidence-in-the-pr), including
     pending review honestly. GitHub Checks is the record of remote CI on the
     current head; do not duplicate its status in a checkbox or paste its logs.
     Link a relevant run or failure when it helps assess the change.
  5. **Risk and rollback** - what could break and how to revert.
     Documentation can establish policy, so assess its accuracy and impact
     rather than assuming prose has no risk.
  6. **Checklist** - docs, runtime contract and issue status updated where
     behavior changed; `CHANGELOG.md` unchanged outside a release PR; the title preview passed;
     no secrets, local paths or personal data in the diff.
     Include only Author-controlled preparation items. Mark inapplicable items
     `N/A` with a reason; do not check them as completed. CI and review readiness
     remain the merge gates below, not duplicated checklist items.
* The Author maintains the body and checklist as work, findings and evidence
  change, within the owner's authorization ("Who does what"). Before requesting
  owner review, provide a current description and clearly name unresolved
  findings, missing checks and decisions needing the owner's judgment. Never
  imply owner approval or mark independent review complete from a `consult`.

### Review and merge

* **Required before merge:**
  * all required CI checks green on the PR's latest commit;
  * an independent review by the Reviewer per
    [rule 13](13-review.md), on the latest commit, with no
    unresolved P1/P2 finding;
  * all review conversations resolved;
  * the branch up to date with its target.
* The Author never approves their own PR. When GitHub approvals require a second
  account that does not exist, record the Reviewer's verdict in the PR instead.
* A PR is a complete package: findings of a review round are fixed in one commit,
  so CI runs once for them ([rule 13](13-review.md#review-and-fix-decisions)).
* Address findings with new commits; do not rewrite history during review unless
  the Reviewer agrees. Rebasing a branch whose review is complete (READY, no
  open finding or conversation) onto its target is an update, not a rewrite
  during review; it supersedes the review evidence, and the rebased head needs
  a new independent review ([core rule 03](core/03-review.md#evidence-in-the-pr)).
* **Merge method:** Squash and Merge; the repository deletes the merged topic
  branch itself:
  ```bash
  gh pr merge <number> --squash
  ```
  Before confirming, edit the squash message so that it complies with
  "Commit messages"
  (keep footers such as `Fixes #...` and `BREAKING CHANGE:`; remove any AI
  attribution). There is no other merge method: the rulesets allow only squash.
  An agent merging PRs that the owner listed follows the
  [pr-merge skill](../skills/pr-merge/SKILL.md) step by step.
