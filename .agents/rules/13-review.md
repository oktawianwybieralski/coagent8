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

## State envelope

Independent review runs the CoAgent8 `review` tool in a separate session that runs on the
host and leaves the workspace as it found it (owner decision 2026-11-21, #211). A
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
review without `checks` reads only its snapshot, so the work tree beside it may change
(#281); working changes, and any review with `checks`, still need the work tree to hold
the reviewed state.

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
(owner decision 2026-10-11). Ordinary documentation edits do not need a backend
AI call or runtime tests merely to fill an envelope.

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
