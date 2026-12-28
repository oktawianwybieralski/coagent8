---
name: coagent8-review
description: Independent review of Git changes by another local coding agent through the CoAgent8 review tool. Use when the user asks to review uncommitted or staged changes, a commit, a branch or a range, wants a check before committing or opening a pull request, or names CoAgent8 review.
---

# CoAgent8 review

Text the user typed with this command names the scope or the review focus.

1. Choose `scope`: `uncommitted` (default), `staged`, a commit, a branch or a
   range `a...b`. Check with Git that the scope contains the changes you mean.
2. Put the review focus in `instructions`: the goal of the change, acceptance
   criteria and risky areas, naming files instead of pasting code; the reviewer
   reads the diff from Git. Pass the whole review instructions text inline in
   `instructions` rather than pointing at a local or Git-ignored note file,
   because the reviewer normally runs in a snapshot of the reviewed state where that
   file may not exist. Do not paste earlier review transcripts and do not
   ask the reviewer to answer READY.
3. Leave `backend` and `model` unset unless the user named one; `auto` follows the
   user's routing: a configured default backend is used as is (unless quota
   routing is on), and otherwise a CLI other than yours is preferred. For a user's price limit or range (e.g. "X-Y" means
   `output_price_below: Y`), pass `output_price_below` and leave `model` unset;
   the server picks the qualifying default or the most recently released
   qualifying model. The author of a change cannot supply its own
   independent approval. A model `coagent8-doctor` tags `ask` runs only after
   the user approves the server's form: tell the user before the call. Never
   call a model tagged `deny`.
4. **Sync vs async and waiting.** By default `review` runs synchronously
   (`mode: "sync"`, default 15 minutes / cap 30 minutes `timeout_ms`). For large or
   slow reviews, pass `mode: "async"` (default 60 minutes / cap 4 hours `timeout_ms`,
   configurable under `limits` in `config.json`): it returns `task_handle`,
   `session_handle`, `budget`, `wakeup` and `wait_argv` once the turn starts.
   With `wakeup: background_wait`, start `wait_argv` verbatim as a background command
   (with `wait_env` when present) to wake when it exits; otherwise read the result
   later with `session` (`action: "task"`) or run `wait_argv`. Do not edit the work
   tree while the review runs. The finished task result includes the review and the
   server verdict. With `mode: "async"`, a `request_id` makes a retry of the same call
   return the existing task instead of starting another turn, also after the work tree
   changed: use a new id to review the new state.
5. Read the result. The reviewer's `VERDICT:` in the body is its judgement; the
   server's `Verdict: READY`, `Verdict: BLOCKED (reason)` or `Verdict: NOT_RUN (reason)`
   in the footer is the gate decision. `NOT_RUN` means no judgement was reached
   (a refusal before the turn, timeout, cancellation, rate limit or error) and the
   review can be retried after resolving the cause.
6. **Checks and `reviewer_checks`.** By default (`reviewer_checks: "none"`, or
   the user's `review.reviewerChecks` setting in `config.json`), the reviewer
   is told to read the change with Git, files and searches only and not to run
   typecheck, tests, builds or other project commands; it reports
   `CHECKS: not run by the reviewer` and relies on any server `checks` results.
   Pass `reviewer_checks: "run"` only when you want the reviewer to run project
   commands itself. Even then, only the server's `checks` are evidence. Pass
   typecheck and tests in `checks` (such as `npm test`): the server runs them on
   exactly the reviewed change before the turn, gives the reviewer their
   results, and a failure blocks. They run with the user's rights, outside any
   sandbox, so the user approves each on a form or lists it in `allowedChecks`;
   you cannot approve them. Without `checks`, run them yourself and report their
   results separately. A repeated review with `checks` runs again; step 7 says when one
   without them does not.
7. Fix the findings you accept, then review again. Pass the `session_handle`
   from the footer: a Codex reviewer then compares with its previous round. A
   Claude Code or agy reviewer starts a fresh session when the review runs in a new
   copy, as it normally does, and then does not remember earlier findings, so list the earlier findings and
   your dispositions in a few lines of `instructions` (not the transcript). After an
   async review, `session` with `action: "send"`, its `task_handle` and a short
   `message` starts that round without restating anything: the server passes on the
   instructions and the results with P1 or P2 findings from the last round that judged the
   whole change on, and runs the `checks` again. It
   also resumes a review that stopped, for example at a rate limit. Sent while the review runs, the
   message starts that round in the same task after the running one's verdict; the last round's verdict
   counts, the earlier ones stay in the result, and no message waives a finding. Any code
   change invalidates the previous verdict; do not repeat a review of unchanged
   code that completed with full coverage: without `checks` the server then starts no
   turn and returns the earlier verdict, naming the task to `send` a question to if it was async (an incomplete or failed review can be retried).
   After two further rounds without progress, stop and ask the user.

The reviewer reads the whole change itself in one turn, however large, and always
reviews all of it: `instructions` add a focus (the issue's acceptance criteria, a
finding to recheck) and never narrow the review. Only when
the user set `review.maxDiffLines` does a larger change fail with `INPUT_LIMIT`
before any turn; then narrow the scope, for example put a mechanical commit first,
review the range after it and verify the mechanical part by rerunning its command,
and say which part no reviewer saw. A reviewer that answers COVERAGE: PARTIAL is normally asked by
the server to finish in the same session; if the result is still PARTIAL, it stays BLOCKED,
and you may continue it with its `session_handle`.

Report the server verdict, each finding with its location and your disposition
(fixed, rejected with the reason, or deferred), and the checks you ran.

See [README.md](https://github.com/oktawianwybieralski/coagent8/blob/develop/README.md#review) for the full `review` parameter reference (including `target`, `reasoning_effort` and `workspace_path`).
