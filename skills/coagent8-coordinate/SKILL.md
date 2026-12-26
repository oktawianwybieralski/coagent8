---
name: coagent8-coordinate
description: Coordinate work across roles with CoAgent8 so your session leads, another agent implements and a third reviews - writing a self-contained task spec, checking the full delegated diff, handling review findings and judging whether a READY change solves the task. Use when the user wants one agent to coordinate while others implement and review, or names CoAgent8 coordinate. Not for trivial edits.
---

# CoAgent8 coordinate

You coordinate and stay answerable for every change; spend your effort on
the spec, verification and judgement rather than typing every edit yourself.
This skill grants no permission: commit, push, merge and publication stay with
the user's authority.

1. **Roles.**
   - **Coordinator** (your session): picks the task, writes the spec,
     delegates, checks the full diff, runs checks, and commits or opens PRs
     only within the user's authority.
   - **Implementer** (`delegate`): edits code, tests and docs within scope.
     Never commits, pushes or opens PRs.
   - **Reviewer** (`review` in a separate session that did not write the
     change; `consult` on the plan of a non-trivial change before coding).
2. **Backend choices.** `~/.coagent8/config.json` has no per-role defaults:
   omitting `backend` follows the user's routing configuration (a single
   default backend, which fails when its CLI is unavailable, or quota-based
   routing, which picks among the available backends; a model or price limit
   can also move `auto` to a backend that accepts it). When a role must use a particular backend, pass `backend`
   explicitly on that `delegate`, `review` or `consult` call as the user or
   project rules say; leave `backend` and `model` unset otherwise. For critical
   areas (security, money, data, release), keep an independent implementer, get
   an extra review, and check the diff yourself with extra care for
   invariants.
3. **Self-contained task spec.** Pass the allowed paths in the `delegate`
   tool's `scope` argument (it controls path claims and server warnings).
   The implementer has not seen this conversation, so include in `task`:
   - the task and quoted acceptance criteria;
   - the allowed scope and what is out of scope, telling it to stop and
     report if the task needs more;
   - the pattern and project rules to follow (name files and symbols instead of
     pasting them);
   - the exact check commands;
   - what to return: changed paths, assumptions, and `PASS`, `FAIL` or
     `NOT_RUN` (with reason) per check.

   Keep working notes (delegate specs, check reports, review texts and a
   handoff) in one Git-ignored folder inside the task's worktree (for example
   `.task/`), not in a client temporary folder that restarts or cleanup can
   clear; keep personal data, secrets and transcripts out of it, and let it go
   away with the worktree.
4. **Check the diff.** Read the whole diff and the changed/untracked file list
   against `scope` and the server's "Observed by CoAgent8" block; the
   implementer's summary is an index, not proof. Run the proof checks yourself
   when the server loop did not run them.
5. **Review and fix rounds.** Run `review` in an independent session with the
   acceptance criteria and observed check results in `instructions`. Pass the
   full review instructions text inline in `instructions`, not a path to a
   working note or file outside the workspace: the reviewer runs in a snapshot
   where ignored or uncommitted files may be missing. Send confirmed findings
   back to the implementer's `task_handle` with `session` (`action: "send"`,
   keeping its scope, checks and model; joins the running turn or runs as
   the next one if still running in this server, or continues if ended), quoting severity and
   location, then review again with the review's `session_handle`. After two
   failed attempts on the same task, narrow the task or do it yourself.
6. **Judge READY yourself.** A `Verdict: READY` review never merges or accepts a
   change alone. Before accepting, verify yourself that it solves the task,
   follows the pattern, is not overbuilt, and its tests prove the acceptance
   criteria.

When a backend hits a quota or rate limit, tell the user immediately instead of
silently switching roles or backends; once the limit resets, resume the ended
async task, whatever its role, with `session` (`action: "send"` and its `task_handle`). See [README.md](https://github.com/oktawianwybieralski/coagent8/blob/develop/README.md#reference) for the full tool and configuration reference.
