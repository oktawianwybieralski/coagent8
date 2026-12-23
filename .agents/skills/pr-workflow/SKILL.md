---
name: pr-workflow
description: Take a task in the coagent8 repository from an issue to a reviewed, merged pull request - update check and the state of develop, a topic branch in its own worktree, research before the plan, the task spec for the implementing agent, checks by scope, independent CoAgent8 reviews, commit, PR title and body, CI and the merge under the standing go-ahead. Use when starting work on an issue, delegating or reviewing a change, writing a commit message or PR description, and pushing, opening, updating or merging a pull request. Not for a list of PRs the owner names for merging, which is pr-merge.
---

# From task to pull request

The rules decide; this skill gives the order. The short form is the
[coordinator checklist](../../coordinator-checklist.md).

1. **Scope.** Find the issue, its dated decisions and the
   [ARCHITECTURE](../../../docs/ARCHITECTURE.md) contracts that apply;
   [ROADMAP](../../../docs/ROADMAP.md) gives the order. Without an issue follow
   [rule 16 "Issue first"](../../rules/16-repository-and-pull-requests.md#issue-first).
2. **State.** Run the [dependency-update](../dependency-update/SKILL.md) check and
   read the last CI runs of `develop`; report both to the owner. A red `develop`
   is repaired first. For a defect record the reproduction and the line history
   ([rule 16 "Before a fix"](../../rules/16-repository-and-pull-requests.md#before-a-fix)).
3. **Worktree.** Make it, or reuse the branch's own, as
   [rule 14](../../rules/14-quality-gate.md#worktrees-and-local-files) says, and
   run `npm ci` there. Tests on Windows also need the job helper: build it as
   CONTRIBUTING "Windows job helper" says.
4. **Research.** Do it and record it on the issue before the plan and the code, as
   [rule 16 "Research before a plan"](../../rules/16-repository-and-pull-requests.md#research-before-a-plan)
   says.
5. **Implement.** The roles and backends are in
   [`project.md` "Agent roles"](../../project.md#agent-roles).
   - A non-trivial plan gets a CoAgent8 `consult` first, which quotes the
     findings.
   - Fill [`task-specs/implement.md`](../../task-specs/implement.md): replace every
     `<<FILL: ...>>` and pass the whole text inline in `task`. Set
     `backend` to `claude` (without it the server may choose `agy`), `model` by the
     table in `project.md`, `workspace_path` to the worktree, `scope` to the allowed
     paths, `checks` to the exact commands and `mode: async`.
     Keep a copy in `.task/`.
   - While it runs, prepare the next task. A correction to a running or ended
     task goes to its `task_handle` with `session` (`action: "send"`).
   - Read the whole diff and the changed and untracked files against the scope;
     the implementer's summary is an index, not proof. After two failed attempts
     narrow the task or do it yourself.
6. **Checks.** Choose them from core rule 04 and
   [rule 14](../../rules/14-quality-gate.md#additional-scopes); run the long suites
   in a turn of their own and read their output. Keep the commands and results for
   the PR body.
7. **Commit** as [rule 16 "Commit messages"](../../rules/16-repository-and-pull-requests.md#commit-messages)
   says; the commits are the coordinator's.
8. **Review.** Run [comment-check](../comment-check/SKILL.md), then CoAgent8
   `review` on `origin/develop...HEAD` with every required backend, each in its own
   session. Pass [`task-specs/review.md`](../../task-specs/review.md), filled,
   inline in `instructions`: a reviewer sees a snapshot without ignored files.
   Handle findings as
   [rule 13](../../rules/13-review.md#review-and-fix-decisions) says: a confirmed
   one goes back to the implementer's task, quoted with its severity and location.
   Review the increment, then the final head once in a new session.
9. **Judge** the READY change yourself against the criteria in `project.md`.
10. **Pull request.** Run `npm run changelog:check`, then
    `npm run changelog:check -- --with-commit "<PR title>"`. Push
    (`git push -u origin <branch>`), and open the PR
    with the [template](../../../.github/pull_request_template.md) and one review
    line per required reviewer (core rule 03 "Evidence in the PR").
11. **Merge** under the [standing go-aheads](../../project.md#standing-go-aheads)
    when the six CI jobs are green on the reviewed head and `develop` is green (or
    the PR repairs it):
    squash, with a message as rule 16 says. Watch the run of the squash commit:
    the short one when its content was tested on the PR, the full one otherwise. The
    next merge waits for it (rule 16 "Red develop"). Then remove the worktree and the branch.

Tags, GitHub Releases and npm ([rule 12](../../rules/12-release-workflow.md)) and
repository settings ([rule 17](../../rules/17-repository-settings.md)) are the
owner's.
