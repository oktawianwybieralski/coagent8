---
name: comment-check
description: Check the comments and documentation near a change of a coagent8 branch, claim by claim against the code, before its final review. Use after the implementer's work is judged and before the final review, when only comments or docs changed, and when a review reports a false comment.
---

# Comment check

A comment is read in place of the code, so a false one costs a bug (core rule 05
"Comments"). Run this after judging the implementer's work and before the final
review. A change without comments, TSDoc or prose near it needs no check.

1. **Collect** from the worktree:
   - the comments and paragraphs the diff changes
     (`git diff origin/develop...HEAD`);
   - the comment of each changed declaration and the leading comment of each
     changed file, also when the diff does not touch them;
   - text elsewhere that names what changed: `git grep -n` each renamed, removed
     or redefined symbol, option, default, file and number, in `src/`, `docs/`,
     `README.md`, `skills/`, `extensions/vscode/` and `.agents/`.
2. **Check.** A few claims the coordinator checks itself. For more, give a
   CoAgent8 `consult` the filled [`task-specs/comments.md`](../../task-specs/comments.md)
   with `workspace_path` set to the worktree. The session that wrote the comments
   does not check them.
3. **Confirm** each `false` claim against the code: it is a lead (core rule 03).
   Read an `unsure` one the same way when a mistake in it would mislead.
4. **Correct** the confirmed ones in one round, and check the corrections once.
5. **Record** it in the PR body, "Verification":

   ```text
   Comment check: <checked> checked, <false> false, all corrected; head <sha>
   ```

A comment corrected after a READY review makes a new head, which is reviewed
again (`project.md` "Reviewers").
