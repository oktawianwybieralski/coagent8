---
name: coagent8-session
description: List CoAgent8 sessions, read a session's history, close a session or cancel its running turn through the CoAgent8 session and cancel tools. Use when the user wants to continue an earlier consult or review, see what another agent answered, stop a long-running call, or clean up sessions.
---

# CoAgent8 sessions

- List: call `session` with `action: list` (`mine: true` to filter to your own caller session).
- History: call `session` with `action: history` and the `session_handle`, or
  `action: messages` to skip tool events; page
  with `cursor`, `limit` (`1..100`, default `50`) and `from` (`start` or `end`). Event `sequence` is the stored log position; public
  history combines or filters events, so sequence gaps do not mean lost events.
- Task: call `session` with `action: task` and `task_handle` to read a background task's state and progress.
- Send: call `session` with `action: send`, `task_handle` and `message` (optional `request_id`) to send a follow-up message to a `delegate` task without restating its task, scope, checks, loop or model. On a running task in this server, the message joins the running turn (`delivery: "steered"`, Codex only) or runs as the next worker turn in the same session (`delivery: "queued"`), while the same wait continues; on an ended task (`rate_limited`, `completed`, `failed`, `cancelled`, `timed_out`, `interrupted`), CoAgent8 starts a linked continuation (`delivery: "continued"`), seeding a fresh session on the same backend if the earlier one cannot be continued. The result names a message that was not delivered. Tasks running in another live server process and non-delegate tasks are refused.
- Continue: call consult, review or delegate again with the same `session_handle`. That
  keeps the other agent's context; a call without it starts from nothing. A
  review on Claude Code or agy is the exception: each review runs in a new
  copy, where these CLIs start a fresh session.
- Cancel: call `cancel` with `session_handle` to stop the running turn (the
  session is not closed), `task_handle` to stop one async task, or `root_handle` to
  stop every delegated agent of that root and block new starts in it.
- Root: call `session` with `action: root` and the `root_handle` to see the limits,
  what they used and the state of each delegated task.
- Close: call `session` with `action: close` when the conversation is finished.
  `delete_history: true` also deletes its history; ask the user before deleting.

The handle is in the footer of every consult, review or delegate result. Pass
`workspace_path` only when the session belongs to a different repository than
the current workspace. See [README.md](https://github.com/oktawianwybieralski/coagent8/blob/develop/README.md#session) and [cancel](https://github.com/oktawianwybieralski/coagent8/blob/develop/README.md#cancel) for the full parameter reference.
