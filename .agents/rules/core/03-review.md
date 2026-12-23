---
trigger: model_decision
description: Read before you prepare, request, answer or record a review, decide on a finding severity, merge, or add a commit, push or rebase after a review
---

# P1: Independent review

## Separation

- The author of a change cannot approve it. Review runs as a separate agent
  session in read-only mode, through the review tool `.agents/project.md`
  names (for example CoAgent8 `review`). The role is independent of model and
  provider: the same model may review in a separate session, and a different
  provider alone does not make a review independent.
- `.agents/project.md` names the required reviewers. Every required reviewer
  reviews the exact head (exception for comments: "Evidence in the PR"); none
  replaces another, and when one is unavailable the author waits for it instead
  of accepting the others alone, unless `.agents/project.md` names a fallback
  for it with the owner's dated decision. When the review tool, asked for the
  required reviewer on this head, reports it unavailable (a usage limit, an
  outage), the fallback reviews the exact head in its place, with the same
  review input and in a separate session as above, never the author's.
  One review counts for one required reviewer: when the fallback's backend
  is itself required for the change, it reviews twice, in two sessions. A
  fallback review stays valid for the head it saw; a later head that needs
  a review goes back to the required reviewer while it is available.
- Rules and project files name reviewer roles and backends, never models or
  reasoning efforts. The model and effort come from the review tool's own
  configuration (for CoAgent8, `backends.<id>.defaultModel` in
  `~/.coagent8/config.json`), so changing a model never changes a rule.
- Follow-up turns in an earlier review session may check single fixes. Once
  the last accepted fix is reviewed READY, the final head is reviewed once
  more in new sessions that start without earlier review context (for a later
  correction of comments alone, see the exception in "Evidence in the PR").
- A finding is a lead, not a proven defect. The author verifies each one
  against the code, the documentation or a reproduction before acting: fix a
  confirmed one, and answer a refuted one with the evidence in the PR instead
  of changing the code to satisfy the reviewer.
- The owner's architecture and code review normally happens before the PR is
  opened; the author prepares the candidate, the relevant diff, the check
  evidence and the open questions for it. Independent review does not replace
  that review or the owner's decisions, and later changes are disclosed with
  their effect on an earlier review.

## Review input

A reviewer checks what it is given. The review instructions carry the
requirements, not an implementation summary or a list of touched files:

- the `Acceptance criteria` text and the dated decisions of every issue the change
  closes or advances, quoted, and the dated ARCHITECTURE decisions it
  implements, quoted or linked by heading;
- the proposed PR title and description, which the reviewer cannot read from
  Git;
- for an export of material the reviewer cannot reach (issues, external
  pages), a copy in an ignored local folder.

The author asks the reviewer to check, beyond correctness:

1. each acceptance criterion and decision against the code, including the
   wording users and calling agents see;
2. every claim in changed documentation and comments against the code and the
   merged history;
3. code that cannot run or has no effect, such as a check whose condition is
   constant;
4. the PR title and description against rule 02.

A review whose instructions name only areas or files is narrowed; the author
owns what it misses. A large change may be reviewed in parts, each part
against the same head, as long as the parts cover the whole diff.

## Severity

- P1 blocker (correctness, security, data or money integrity): fix before
  merge.
- P2 important (robustness, edge cases that ordinary use can reach, missing
  tests for changed behavior): fix before merge, or record the owner's dated
  decision to defer it together with a tracked issue. `.agents/project.md`
  may forbid deferral.
- P3 minor: listed once on the open issue of its area, or a new one if none
  exists; not fixed in the PR, unless another core rule requires the fix
  there (a lint warning in touched code, rule 04).

Only real problems are P1 or P2: a defect that a user, a staff member, or a
program or agent using the public interface (API, CLI, or functions the
project documents for outside callers) can trigger in ordinary use; a loss
or corruption of data or money in a supported environment, however rare its
trigger (a full disk, a failed write); a finding with a concrete security
impact (someone can read, change or deny what they are not entitled to); a
missing test for changed behavior; a false or misleading claim in changed
documentation or comments; code that cannot run. Ordinary use is what supported users and
environments do in normal work, documented exceptional and recovery
procedures included, and what documented third-party behavior produces
(retries, duplicates, concurrency, line endings); it is not every input
someone could type. Any other edge case is P3, whatever the reviewer
called it, and the author records in the PR why ordinary use cannot reach
it: the guarding check or the full list of callers.

A fix is no larger than the problem it removes; code added only for an
unreachable case is a defect of its own, except a safeguard another core rule
requires, such as validating external input (rule 00). Owner, 2026-12-05:
review loops over minor points kept PRs open and grew a payment plugin to
about 30,000 lines. The author states this split in every review request.

A finding about existing code that the change did not touch is recorded as an
issue (rule 02, "Findings") and does not block the PR.

## Evidence in the PR

The author records the checks they ran separately from the reviewers'
findings. In the PR's Verification section, record one line per required
reviewer:

```text
Independent review (<backend>): READY | BLOCKED; head <sha>; base <sha>; scope <base>..<head>; coverage COMPLETE | PARTIAL; unresolved P1/P2: <n>
```

A fallback review is recorded under its own backend, never under the name of
the reviewer it stands in for, with that reviewer and the reason:

```text
Independent review (<fallback> in place of <backend>): READY | BLOCKED; head <sha>; base <sha>; scope <base>..<head>; coverage COMPLETE | PARTIAL; unresolved P1/P2: <n>; reason: <why <backend> is unavailable>
```

A review covers the head it saw. New commits or a rebase make it stale until
the new head is reviewed; editing only the PR description does not. Until a
review runs, write `NOT_RUN` with the reason. Checks a read-only reviewer could
not run stay NOT_RUN in its record even when the author or CI ran them. Never
write or imply the owner's approval on their behalf.

One exception, only where `.agents/project.md` allows it with the owner's dated
decision: the READY final reviews of a head (each of the whole change, in a new
session, as "Separation" says) also cover a later head that differs from that
one only in comments of code files, when

- a script of the project proves it from the two commits: the same files, the
  same code and the same content of every file that is not code; a comment that
  a tool reads, such as a lint, type or bundler directive, is code;
- every changed comment was checked against the code in a session that wrote
  neither the change nor the comments, and none is left false;
- CI is green on the later head.

Rules, skills and documentation always need the full review. The review records
keep the head they saw, and one more line names both heads:

```text
Comments after review: reviewed <sha>; head <sha>; <n> checked, <n> false, all corrected
```
