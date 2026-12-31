---
name: coagent8-consult
description: Ask another local coding agent (Codex, Claude Code or Antigravity) for a second opinion through the CoAgent8 consult tool. Use when the user wants a second opinion, a check of a design or plan, help with a stubborn bug, or names CoAgent8 consult. Not for reading files, running commands or questions the workspace already answers.
---

# CoAgent8 consult

Text the user typed with this command is the question; otherwise take it from
the conversation.

1. Write a self-contained `task`: the question, the design, constraints and
   what was already tried. The other agent has not seen this conversation.
   Name files and symbols instead of pasting their content: arguments travel as
   escaped JSON, and the other agent reads the workspace itself. "Is the retry
   loop in `src/a.ts` (`writeWithRetry`) safe with concurrent writers?" is good;
   "thoughts?" is not.
2. Put workspace paths the other agent should read itself in `context_files`;
   only the paths are sent. Paste only what is not in the workspace, such as an
   error message or a short excerpt of a log. Set `task_type` to `architecture`, `debug` or
   `implementation` when you want that kind of analysis; omit it for a plain
   question. Put required criteria in `specific_questions`.
3. Leave `backend`, `model` and `reasoning_effort` unset unless the user named
   one. For a user's price limit or range (e.g. "X-Y" means `output_price_below: Y`),
   pass `output_price_below` (USD per million output tokens, strict) and leave
   `model` unset; the server picks the qualifying default or the most recently
   released qualifying model. `coagent8-doctor` lists models, prices and the day
   the price list added each model.
4. For a follow-up on the same topic pass the `session_handle` from the result
   footer. A call without it starts a fresh agent that rereads everything. An ended
   async consult, also one that stopped at a rate limit, goes on with `session`
   (`action: "send"`, its `task_handle` and a short `message`) while its record holds
   the `task`; otherwise the refusal says what to call. The same `send` reaches a
   running async consult: Codex and Claude Code take the message in the running
   turn when they can, otherwise it runs as the next turn.
5. **Waiting.** `consult` runs in the background: it returns `task_handle`,
   `session_handle`, `budget`, `wakeup` and `wait_argv` once the turn starts
   (default 60 minutes / cap 4 hours `timeout_ms`, configurable under `limits` in
   `config.json`). With `wakeup: background_wait`, start `wait_argv` verbatim as a
   background command (with `wait_env` when present) to wake when it exits. With
   `wakeup: none`, run `wait_argv` now in the foreground (with `wait_env` when
   present) and wait for its end: it prints the result. When your shell ends it
   early, the task goes on: run it again. When it gives no result, read it with
   `session` (`action: "task"`). Do not end your turn without the answer.
   Pass `mode: "sync"` only for a short question when you have no shell for
   `wait_argv` or need the answer in the call itself (default 15 minutes / cap 30
   minutes, and your client may stop the call earlier); it is refused with the
   `session_handle` of a background task. A `request_id` makes a retry of the same
   background call return the existing task instead of starting another turn, and
   `root_handle` of an earlier task puts this one under the same limits.
6. Before calling a model that `coagent8-doctor` tags `ask` (expensive,
   unpriced or on the user's ask list), tell the user its price and that the
   server will show an approval form, and let them choose it or a cheaper model.
   Never call a model tagged `deny`: the user denied it. Their answer in chat is
   not approval: only the form is. Never approve on the user's behalf, never
   change approval settings and never switch models silently to avoid the
   question. If the form closes without an answer, relay the refusal's ways out
   to the user. On a price-limit refusal, report the reason.

A turn runs on the user's computer with commands and the network, without MCP servers
(on macOS and Linux agy keeps its own; Codex and Claude Code have Context7 when the user
turned it on), so the other agent can check files, versions and
pages itself: name them instead of pasting them. `coagent8-doctor` says what each backend reaches.

The answer is another model's opinion. Verify its claims against the code
before acting, and tell the user where you disagree and why. The consulted agent
is instructed to leave the workspace as it found it, though nothing enforces
that; every turn runs on the host without a sandbox.

See [README.md](https://github.com/oktawianwybieralski/coagent8/blob/develop/README.md#consult) for the full `consult` parameter reference (including `root_handle` and `workspace_path`).
