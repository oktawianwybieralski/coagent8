# Coordinator checklist

The order of work for the agent that coordinates
([`project.md` "Agent roles"](project.md#agent-roles)). The rules decide, and
win over this summary; a line names the rule or file with the details. The
command or script that a line names with `[script]` checks that part of it.

## Start

1. `develop` green (`node tooling/agents/check-develop-ci.mjs` `[script]`) and the update check, both reported to the owner
   ([rule 16 "Red develop"](rules/16-repository-and-pull-requests.md#red-develop),
   [dependency-update](skills/dependency-update/SKILL.md)).
2. Issue first: search open and closed issues, then the sources, then open one
   only if none fits (rule 16 "Issue first"). A defect: its reproduction on
   `origin/develop` and the line history on the issue before any code (rule 16
   "Before a fix").
3. A worktree on a topic branch; the main checkout stays on `develop`
   (`tooling/agents/agent-command-guard.mjs`, `node tooling/agents/check-worktrees.mjs` `[script]`, rule 14
   "Worktrees and local files").

## Build

4. Research, recorded on the issue, before any plan or code (rule 16
   ["Research before a plan"](rules/16-repository-and-pull-requests.md#research-before-a-plan)).
5. A non-trivial change: a `consult` on its plan first, with the findings
   quoted. Then `delegate` with a
   filled template of [`task-specs/`](task-specs/), `workspace_path`, `scope` and
   the backend and model that `project.md` names. Independent tasks run in parallel.
6. The cause before the fix; two findings in one area mean a redesign (rule 13
   "Review and fix decisions").
7. Read the whole diff and the list of changed and untracked files against the
   scope. Run the checks of the scope (core rule 04, rule 14); a new test passes
   locally before the push.

## Review

8. The [comment-check](skills/comment-check/SKILL.md) skill, then the review of
   the exact head by every required reviewer, the last one in a new session. The
   request quotes the acceptance criteria and states the severity split (core
   rule 03, rule 13).
9. Fix confirmed P1 and P2 findings in one commit; list a P3 once on its area's
   issue; answer a refuted finding with evidence.
10. Judge the change yourself after READY: does it solve the issue, is it the
    simplest fit, do the tests prove the acceptance criteria.

## Questions

- A decision only the owner can make goes into the client's question form;
  independent work is started first (core rule 00 "Questions to the owner").

## Merge

11. `npm run changelog:check` (`[script]`), also with the PR title (rule 12 section 6). PR with
    the template, `Fixes #N` or `Refs #N`, the review lines, no AI attribution.
12. The six CI jobs green on the head, one merge at a time, then watch the run of
    the squash commit on `develop` until it is green: the short one when its content
    was tested on the PR, the full one otherwise (rule 16 "Red develop").
13. Tick what the PR delivered on its issue; remove the worktree and its branch
    (`node tooling/agents/check-worktrees.mjs` `[script]`).
14. Tags, releases and publication stay with the owner
    (`tooling/agents/agent-command-guard.mjs` `[script]`), and so do the
    repository settings.
15. After a series of merges or at the end of the session: the note of the
    [session-retro](skills/session-retro/SKILL.md) skill. After five merged topic
    PRs: the code-quality audit (rule 13).
