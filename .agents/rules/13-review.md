---
trigger: model_decision
description: Read before preparing, requesting, answering or recording a review, fixing a review finding, changing the review envelope, or binding a release candidate
---

# P1: CoAgent8 review envelope and release binding

CoAgent8 project rule. It adds requirements to
[core rule 03](core/03-review.md) (separation, review input, severity and the
PR evidence line) and never relaxes one. The required reviewers are named in
[`.agents/project.md`](../project.md#reviewers).

## Roles

Roles are independent of model size and provider (owner decision 2026-10-08).
A planner may review a worker's implementation, but evaluates the original
requirements as well as their plan. The
[full coagent plan](../../docs/ROADMAP.md#full-coagent-direction) defines
configurable product roles without relaxing independent review gates.

## Review input in this project

Beyond core rule 03, the requirements in `instructions` include the `Acceptance criteria`
text of every issue the change closes or advances and the dated
[ARCHITECTURE](../../docs/ARCHITECTURE.md) decisions it implements. Changed
documentation to check includes ROADMAP, README, skills and TSDoc.

## What the reviewer checks

Besides the core review input, the instructions ask the reviewer to check:

1. each acceptance criterion and dated decision against the code and the text
   users and calling agents see (tool descriptions, CLI output, the extension);
2. [rule 10](10-architecture-and-runtime.md) and
   [rule 11](11-security-and-sandboxes.md) for every touched boundary: cleanup,
   validation, consent, redaction, dependency direction;
3. behavior on Windows, macOS and Linux
   ([rule 15](15-cross-platform.md)) where the change starts a process or
   touches paths, streams or the test harness;
4. dead code, unused dependencies and leftovers of removed features;
5. every new or changed comment against the code, as core rule 05 "Comments"
   says; comments, docs and rules in untouched files that the change makes false
   (`git grep` its names and values) are corrected in the PR, and those that were
   false before are an issue;
6. no logic that already exists (core rule 00 "Scope"): a second implementation
   is a finding that names the existing function;
7. the issue has its `Duplicate check:` line, a change of code its `Research:`
   record ([rule 16](16-repository-and-pull-requests.md#research-before-a-plan)),
   and a defect its reproduction
   ([rule 16](16-repository-and-pull-requests.md#before-a-fix)).

The request states the severity split of core rule 03: only a real problem is P1
or P2; an edge case ordinary use cannot reach is P3, listed once on an open issue
of its area that the PR does not close, and not fixed in the PR.

## Review and fix decisions

Owner decision 2026-12-23 (#367), from the owner's practice in another
repository:

- Reviews run on the local commits before the push. The findings of a round are
  fixed in one commit, so the six CI jobs run once for them.
- Before a fix for a finding or a failing test, the author names the cause class
  and the change that introduced it, and designs one fix for the class, not for
  the spot. Two findings in one area in a row stop the patching: the area is
  redesigned, and the redesign gets one more round.
- Between rounds only the increment is reviewed, with the `session_handle` of the
  earlier review; its request repeats the requirements, since not every backend
  keeps the earlier context. The final
  head is reviewed in full, in a new session (core rule 03 "Separation").
- A finding is first checked against the code, the documentation or a
  reproduction. A refuted one is answered with its evidence in the PR.
- A finding with a concrete security impact is always fixed before merge, also
  where a P2 may be deferred.
- An imprecise comment that a review names is corrected in the PR, also as a P3
  (stricter than core rule 03).
- A change of prose alone (documentation, rules, skills) gets one round over
  wording. A false or misleading claim is always fixed, and the final head is
  reviewed.
- A newly found behavior of existing code in a documentation PR is a lead: the
  author verifies it and records it as an issue, and it does not block that PR
  unless a P0 rule requires the fix.

An independent code-quality audit of the code merged since the last one runs
after every five merged topic PRs, in its own session. It looks above all for
duplicated logic and for comments and docs that no longer match the code; its
findings become issues.

## State envelope

Independent review runs the CoAgent8 `review` tool in a separate session that runs on the
host and is told to leave the workspace as it found it (owner decision 2026-11-21, #211). A
plain `consult` is advisory: it requests no envelope and never substitutes for
review or for bound release approval. The reviewer answers with:

```text
REVIEW: <turn>
COVERAGE: COMPLETE | PARTIAL
VERDICT: READY | BLOCKED

[P1/P2/P3] <file>:<line>
Problem: <concise statement>
Evidence: <reproducible detail>
Fix: <actionable remedy>

CHECKS: typecheck=<PASS|FAIL|NOT_RUN>; tests=<PASS|FAIL|NOT_RUN>
```

The reviewer is asked for the change the way a person asks an agent in a chat (owner
decision 2026-12-01, #282): the prompt names the scope, the Git command that shows it
and the changed files, and the reviewer reads the change itself, in one turn however
large; only the user's `review.maxDiffLines` bounds its size, and a reviewer that stops with
PARTIAL coverage is asked to finish in the same session (`review.maxContinuations`). A commit, branch or range
review without `checks` does not depend on the work tree: it uses its own snapshot, so the
tree beside it may change (#281); working changes, and any review with `checks`, still need the
work tree to hold the reviewed state.

The reviewer ends with `CHECKS`; CoAgent8 writes `SNAPSHOT: <sha>` (replacing any
model-written `SNAPSHOT` line or inserting it after `REVIEW`, #285) and appends
`END_REVIEW` after verifying that the turn completed (`ENVELOPE-001`). The runtime gate
ignores any `SNAPSHOT` value the model wrote and blocks incomplete input, a changed
snapshot or workspace (`verifyReviewSnapshot`), and failed `CHECKS` (`CUR-001`). Errors,
refusals before the turn, timeouts, cancellations and rate limits where no turn was judged
report `Verdict: NOT_RUN (<reason>)`, not `BLOCKED` (#284). It validates reported outcomes
but does not prove a model's PASS
claim or bind a release artifact. A reviewer may run commands itself, but what it
reports is not evidence; the server runs the approved `checks` of a `review` call
before the turn, and one that does not pass blocks (`REVIEW-003`, [rule 11](11-security-and-sandboxes.md)).
Without them the reviewer's NOT_RUN does not block, the server verdict names them (`READY (typecheck and
tests not run)`), and the author runs them locally and CI runs them on the PR
(owner decision 2026-10-11). Documentation edits do not need runtime tests
merely to fill an envelope.

## Release candidate binding

For releases and release candidates the review covers the complete committed
release diff against its accepted base (`<base_sha>..<candidate_sha>`), and the
approval records and binds to:

- the base commit SHA,
- the candidate commit SHA,
- the exact tree SHA,
- the package tarball SHA-256.

A review of uncommitted changes is advisory until bound to that committed
snapshot. Any change to the candidate invalidates the approval and requires a
fresh review turn.
