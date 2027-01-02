---
name: coagent8-delegate
description: Hand a well-defined code change to another local coding agent (Codex, Claude Code or Antigravity) through the CoAgent8 delegate tool, then check what it changed. Use when the user asks to delegate, hand off or parallelize coding work, or names CoAgent8 delegate. Not for questions or reviews, where consult and review are instructed to leave the workspace unchanged.
---

# CoAgent8 delegate

The other agent changes files in the workspace. You stay responsible for the
result: you check what it changed, run the checks and get it reviewed. This
skill grants no permission. Commit, push, merge, deploy and publish only with
the user's authority; the delegated agent never does.

1. **Fit.** Delegate a change you can describe and verify: a function with its
   tests, a bug fix with a reproduction, a mechanical refactor. Do not delegate
   a decision the user has not made.
2. **Clean start.** Run `git status` first. Commit or set aside work you want
   kept apart: the result marks files that already had uncommitted changes, but
   the agent may still edit them.
3. **Task.** Write a self-contained `task`: what to change, where and the
   acceptance criteria. The agent has not seen this conversation. Name files and
   symbols instead of pasting them; it reads the workspace itself.
4. **Scope and checks.** Put the paths it may change in `scope` (whole path
   segments: `src` does not cover `src-old`) and the commands that prove the
   change in `checks`, such as `npm test`. Omit `scope` only when the whole
   workspace is fair game.
5. **Model.** Leave `backend`, `model` and `reasoning_effort` unset unless the
   user named one or a price limit. Pass the limit as `output_price_below`; with
   `loop: true` it covers the reviewer too. The approval rules of `coagent8-consult`
   apply unchanged: the server asks the user for expensive or unpriced models.
6. **Waiting.** `delegate` runs in the background: the call
   returns `task_handle`, `session_handle`, `budget` and `wait_argv` as soon as the
   agent runs, and it goes on after the call. By default an async turn has a
   60-minute budget up to 4 hours (`14,400,000` ms), bounded by the root's remaining
   running time (and continuation grace); `mode: "sync"` waits for the result and
   keeps the 15-minute default / 30-minute cap (both configurable under `limits` in
   `config.json`). With `wakeup: background_wait`, start `wait_argv` verbatim as a
   background command (with `wait_env` when present): you are woken when it exits,
   and its output is the result. With `wakeup: none`, run `wait_argv` now in the
   foreground (with `wait_env` when present) and wait for its end: it prints the result.
   When your shell ends it early, the agent goes on: run it again. When it gives no
   result, read it with the `session` tool, action `task`. Do not edit this work tree
   meanwhile. `session` with `action: cancel` and the `session_handle` stops the agent; stopping the wait
   does not. Pass `mode: "sync"` only for a small change when you have no shell for
   `wait_argv` or need the result in the call itself; it is refused with the
   `session_handle` of a background task.
7. **Read the result.** The agent's report comes first, then the block
   "Observed by CoAgent8", which the server read from Git before and after the
   turn. Trust the block over the report for tracked and untracked files;
   Git-ignored files and changes inside submodules are not observed, so check them yourself when relevant.
   Treat every warning as a finding:
   changes outside the scope, files that had uncommitted changes before, and a
   moved HEAD (a commit or branch switch the agent was told not to make).
8. **Verify.** Read the diff. Without `loop`, run the checks yourself and record
   their exit codes. The agent's PASS is its claim, not evidence, and NOT_RUN still
   needs your own verification.
9. **Fix rounds, follow-ups and resuming.** For corrections, follow-up
   instructions while the task runs, or to resume an ended task (including
   `rate_limited`), call `session` with `action: "send"`, the `task_handle` and
   a short `message`: on a running task in this server the message joins the
   running turn (Codex, Claude Code) or runs as the next turn in the same
   session, while the same wait continues; on an ended
   task it keeps the original scope, checks, loop, model, effort and root
   without restating the task, and seeds a fresh session if the earlier one
   cannot be continued. (You can also pass `session_handle` to `delegate` directly; a
   delegate session continues only with delegate.)
10. **Review.** Use `coagent8-review` in a separate session, ideally another
   backend, with the acceptance criteria and your check results in
   `task`. The author of a change never approves it.

**Server loop.** With `loop: true` the server itself runs `checks`, then an independent
review on another backend, preferably one at least as strong as the agent's (by list price
for output tokens), returns failures to the agent for up to two fix rounds,
and reports all of it once, in the block "Loop by CoAgent8". A warning says when the
reviewer that judged was weaker or of unknown strength; only then does the result also name
each model passed over because it needs the user's approval. Another warning names a CLI that was
not available as the reviewer because it is not signed in; only the user can sign in. Tell the user. Use it when you would
otherwise supervise those rounds. Each check is one command with arguments that no
shell parses, and runs with the user's rights, outside any sandbox, on code the agent may
have changed: tell the user, because the server asks them on a form unless the exact
command is in `allowedChecks` of their configuration. You cannot approve it. Some
clients answer the form without showing it, so when the refusal says the client
declined or closed it, do not say who refused: ask the user whether they saw the
form, and tell them that listing the command in `allowedChecks` avoids it. Steps 8
to 10 then shrink to reading the diff: only `passed` means the checks and the review
went through, and the review is still another model's opinion. `needs_input` means
a turn needed the user's approval, had no model below the price limit or met a limit of the
root (approval and price end the review only when no other backend could do it): the detail
says which, and the change stays for you.

**Parallel agents.** Several agents can work at once when their `scope`s do not
overlap; an overlapping start is refused with `SESSION_BUSY`, also from another
client. No `scope` or `loop: true` takes the whole work tree. Pass the first
result's `root_handle` to each further delegate, consult or review, so they share the user's limits
(`ROOT_LIMIT` when one is reached: wait, or ask the user; you cannot raise it) and
`session` with `action: cancel` and `root_handle` stops them all. `session` with `action: root` shows them.
Start one wait per task, with `wakeup: none` only after the last start. Split only work that does not touch the same files: a scope
is checked at the start and observed at the end, not enforced, so read each result's
warnings. A note that another worker held a path means either may have changed it.
Each agent's own checks see the others' half-finished work, so run the checks and
the review once on the whole result, after all have finished. A finished agent
does not make the work accepted. Work that cannot be split by path needs its own
Git worktree on its own branch (`git worktree add ../repo-a -b task-a`) and
`workspace_path`; integrate the branches yourself. Create worktrees only where
the user agrees to them.

**Coordinating.** You coordinate: start several workers with `root_handle`, each with
its own `scope`, follow them with `session`, action `task`, stop one with action `cancel`, and
review the whole change yourself. There is no delegated coordinator any more.

Every agent runs on the user's computer without a sandbox (#211) and can reach any
file the user can. Check
`git status` after a cancel or timeout: partial changes stay. If the server ended
meanwhile, the task reads `interrupted`. A delegation through Codex marks the work
tree as trusted in the user's `~/.codex/config.toml`; Codex does this itself, and
the entry stays.

See [README.md](https://github.com/oktawianwybieralski/coagent8/blob/develop/README.md#delegate) for the full `delegate` parameter reference (including `parent_task` and `request_id`).
