---
name: coagent8-brainstorm
description: Ask every available CoAgent8 backend (Codex, Claude Code, Antigravity) the same plan or question independently, compare the answers and return one plan or decision with agreement, disputes and rejected points. Use when the user wants a brainstorm, several independent opinions or a plan or decision checked by every backend, or names CoAgent8 brainstorm. Not for a single second opinion, which is coagent8-consult, or trivial choices.
---

# CoAgent8 brainstorm

Text the user typed with this command is the plan or question; otherwise take it
from the conversation.

1. **Question.** Write one self-contained `task` as `coagent8-consult`
   describes: the goal, constraints, what was tried, the options if there are
   any and what a good answer must satisfy. Keep it neutral: no preference of
   yours and no hint of the expected answer. Ask the user only about something
   that changes the question.
2. **Backends.** Use `coagent8-doctor` (`scope: health`). Take every installed
   backend it does not report as failing (signed out, not allowed, not
   responding, cannot run turns) or out of quota (rate limited, quota
   exhausted). That includes the CLI you run in, which answers in a fresh
   session. "sign-in unverified" is not a failure. The user may name a subset.
   Here you set `backend` explicitly; `model` stays unset unless the user named
   one. Price limits and models tagged `ask` or `deny`: follow
   `coagent8-consult`. Tell the user which backends you ask, which you leave out
   and why, and the cost: one turn per backend, plus one for each backend asked
   again in step 6.
3. **First round.** Call `consult` once per backend with its `backend`,
   no `mode`, no `session_handle` and identical `task`,
   `context_files` and `specific_questions`. Start all of them before you wait
   for one or read any answer, also when a start tells you to wait now. Ask for the recommendation, its reasons, the risks, the strongest
   argument against it and what would change it. No request holds another
   agent's answer. While they run, write no opinion into the workspace: the
   agents can read it, and nothing isolates them.
4. **Your view.** While they run, form your own and note it for the comparison.
   Do not send it in the first round.
5. **Collect** every answer by its `task_handle`, waiting as `coagent8-consult`
   describes. Report a backend that failed or was refused; do not ask another in
   its place. With fewer than two answers from backends (your own view does not
   count), say that there is no comparison and let the user decide how to go on.
6. **Compare** point by point: agreed, disputed, raised by one only. Check each
   fact that decides a point in the code or the documentation. Agreement is not
   proof and votes are not counted: one verified argument outweighs two
   unverified ones. Then run at most one second round, only for disputes that
   change the result and that your check did not settle. Use `coagent8-session`:
   `session` with `action: "send"`, the backend's `task_handle` and a `message`
   with the point, its own position, the opposing argument and the evidence, not
   saying which agent it came from. It may run in a fresh session that lacks the
   first answer, so the message must stand with the question alone. Collect the
   reply by the `task_handle` that `send` returns. Do not call a dispute settled
   when the follow-up failed. What stays open goes to the user, marked as
   unverified when it is a fact.
7. **Result.** Give one plan (objective, scope, steps, acceptance criteria and
   the commands that prove them) or one decision with its reason. Then list:
   - what all agreed on;
   - the disputes and how each was settled;
   - rejected points, each with the reason;
   - open questions;
   - the backends asked and those left out.

   Write one coherent result, not a summary per backend and not a mix of every
   suggestion.
8. **Stop.** Change nothing until the user approves. When the approved result
   calls for implementation, go on with `coagent8-loop` from its implementation
   step; its independent review still applies.

See [README.md](https://github.com/oktawianwybieralski/coagent8/blob/develop/README.md#skills) for the installed skills and their clients.
