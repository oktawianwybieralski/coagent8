---
name: coagent8-session
description: List CoAgent8 sessions, read a session's history, close a session, cancel its running turn, read a background task, send a message to a running or ended one, or cancel a task or root through the CoAgent8 session tool. Use when the user wants to continue an earlier consult or review, see what another agent answered, stop a long-running call, or clean up sessions.
---

# CoAgent8 sessions

- List: call `session` with `action: list` (`mine: true` to filter to your own caller session).
- History: call `session` with `action: history` and the `session_handle`, or
  `action: messages` to skip tool events; page
  with `cursor`, `limit` (`1..100`, default `50`) and `from` (`start` or `end`). Event `sequence` is the stored log position; public
  history combines or filters events, so sequence gaps do not mean lost events.
- Task: call `session` with `action: task` and `task_handle` to read a background task's state and progress.
- Send: call `session` with `action: send`, `task_handle` and `message` (optional `request_id`) to send a follow-up message to an async task without restating it. On a running task in this server the same wait continues: the message to a `delegate` or `consult` joins the running turn (`delivery: "steered"`, Codex and Claude Code) or runs as the next turn in the same session (`delivery: "queued"`), and one to a `review` waits for the verdict and then starts a new round in the same task; on an ended task (`rate_limited`, `completed`, `failed`, `cancelled`, `timed_out`, `interrupted`), CoAgent8 starts a linked task (`delivery: "continued"`) on the same backend and model. The result names a message that was not delivered. A task running in another live server process is refused.
  - `delegate`: keeps its scope, checks and loop, and edits files again. A fresh session is seeded if the earlier one cannot be continued.
  - `consult`: goes on in its session, or in a fresh one seeded with the question.
  - `review`: a new round. The target is collected and the checks run again, the reviewer gets the `task`, your messages and the results with P1 or P2 findings from the last round that judged the whole change on, and only the new verdict counts. In a running task the result keeps the earlier rounds, and checks approved at its start are not asked about again.
  - A call with `mode: "sync"` has no task; continue it with `session_handle`; the result of a stopped one, with its session `ready`, says what to pass.
- Continue: call consult, review or delegate again with the same `session_handle`, without
  `mode`: `mode: "sync"` is refused in the session of a background task. Pass
  a `task` to consult and delegate, and again what you passed of `scope`, `checks` and
  `loop` for a delegate, or of `target`, `task`, `checks` and `reviewer_checks` for a
  review: the session does not take them over. The handle
  keeps the other agent's context; a call without it starts from nothing. A
  review on Claude Code or agy is the exception: a review normally runs in a new
  copy, where these CLIs start a fresh session.
- Cancel: call `session` with `action: cancel` and exactly one of `session_handle`
  to stop the running turn with its async task (the session is not closed), `task_handle` to stop one
  async task, or `root_handle` to stop every running task of that root and block
  new starts in it. Read the `state` in the answer: `running` means that no end is
  stored yet, also with `cancelled: true`: processes may still be running. A
  `task_handle` of another live server is cancelled too; if the answer says not
  confirmed, read the task again before anything else.
- Permission: a client's permission for `session` also covers cancel, of work of
  any role, and the turns `send` starts, including those that edit files.
- Root: call `session` with `action: root` and the `root_handle` to see the limits,
  what they used and the state of each task.
- Close: call `session` with `action: close` when the conversation is finished.
  `delete_history: true` also deletes its history and the stored requests and
  messages of its background tasks, not their answers, which stay for at least seven days;
  ask the user before deleting.

The handle is in the footer of every consult, review or delegate result. Pass
`workspace_path` only when the session belongs to a different repository than
the current workspace, or when none of the client's several roots contains the server's directory (`cancel` needs none). See [README.md](https://github.com/oktawianwybieralski/coagent8/blob/develop/README.md#session) for the full parameter reference.
