# Implement <<FILL: issue number and title>>

You implement one change in a Git worktree. You have not seen the conversation
that led to it; what you need is here or in the files named here.

- Worktree, branch, base commit: <<FILL: path, branch, commit>>
- Out of scope: <<FILL: what is out of scope>>

Acceptance criteria and dated decisions, quoted:

<<FILL: acceptance criteria and decisions>>

Research findings (rule 16 "Research before a plan"):

<<FILL: research findings with source and version>>

Design and pattern to follow: <<FILL: design, files and symbols to follow, or "the rules only">>

Change only these paths, and stop and report when the task needs another path or
a decision not given here:

<<FILL: allowed paths>>

## Read before writing code

`AGENTS.md`, `.agents/project.md`, the core rules in `.agents/rules/core/`, and:

<<FILL: project rules and skills that apply, one path per line>>

## While writing

- Before a new function, search by purpose for one that exists; extend or import
  it. Report the search.
- A comment gives the reason, its source and the declaration's own contract, never
  other files, callers or lists of cases.
- A change of behavior has a test that fails without it.
- Update the documentation, schemas and examples in the same change. Then
  `git grep` what you changed (names, defaults, statements) and correct what it
  makes false.
- Keyboard characters only: no typographic dashes, quotes, arrows or ellipsis.

## Checks

Run these and fix what your change causes; report one you could not run:

<<FILL: exact commands>>

## Limits

- Do not commit, push, or open a pull request or issue: the coordinator does that.
- Never read `.env` files, `~/.ssh` or registry credentials. Do not touch
  `~/.coagent8/`, client registrations or running MCP servers.
- Stop only processes you started. Do not run the full suite unless it is listed.
- A denied command is not worked around: report its check as NOT_RUN.

## Report

Changed paths, assumptions, the search behind each new function, texts corrected,
each check as PASS, FAIL or NOT_RUN with the reason, open points, and a PR body
draft after `.github/pull_request_template.md`.
