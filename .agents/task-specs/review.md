# Independent review of <<FILL: issue number and title>>

You review a change you did not write. Leave the workspace as you found it: edit,
commit and push nothing.

- Head: <<FILL: head commit>>; base: <<FILL: merge base with origin/develop, or the last reviewed head in an increment round>>
- Scope: <<FILL: the whole diff base..head, or the part>>

Proposed PR title and body:

<<FILL: title and body>>

## Requirements

Acceptance criteria and dated decisions of each issue the change closes or
advances, and the ARCHITECTURE decisions it implements, quoted:

<<FILL: acceptance criteria and decisions>>

Results of the checks the author ran: <<FILL: commands with PASS, FAIL or NOT_RUN>>

## Read

`AGENTS.md`, `.agents/project.md`, the core rules, `.agents/rules/13-review.md`,
and: <<FILL: project rules that apply>>

## What to check

- The diff for correctness, and each acceptance criterion and decision against the
  code and the text users and calling agents see.
- Each numbered item of `.agents/rules/13-review.md`, "What the reviewer checks".
- Each claim in changed documentation and comments against the code and the merged
  history.
- Code that cannot run or has no effect.
- The PR title and body against `.agents/rules/core/02-git-workflow.md` and
  `.agents/rules/16-repository-and-pull-requests.md`.

## Severity

Only real problems are P1 or P2: a defect that ordinary use of the tools, the CLI
or the extension can trigger; loss or corruption of data, however rare; a concrete
security impact; a missing test for changed behavior; a false or misleading claim
in changed docs or comments; code that cannot run. Another edge case is P3 and is
not fixed in this PR; say why ordinary use cannot reach it. A defect in code the
change did not touch does not block; list it apart.

Each finding needs a concrete failure: the input or state, then the wrong result.
