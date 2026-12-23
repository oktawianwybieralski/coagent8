---
name: session-retro
description: Keep notes on what went wrong in each working session on the coagent8 repository and, on the owner's request, turn them into tools, tests, issues or rule proposals. Use for the session note at the end of a working session or after a series of merges. Use for the retrospective only when the owner asks for a retrospective, a summary or lessons.
---

# Session notes and retrospective

Record the evidence after each session; fix causes from time to time, when the
owner asks: one session gives too little evidence, and a cause that comes back is
the signal. Look for causes, not culprits.

## Session note

No question to the owner and no PR.

1. **Collect** review findings and their rounds, failed CI jobs, deviations of a
   delegate, and corrections and decisions of the owner. Where the session no
   longer holds it, read the PRs, issues and runs
   (`gh pr view <n> --comments`, `gh run list --status failure`).
2. **File what cannot wait.** A defect becomes its own issue at once
   ([rule 16](../../rules/16-repository-and-pull-requests.md#issue-first)).
   Context about the owner goes to the agent's memory, not into the note.
3. **Add one dated comment** to the open issue titled "Session notes for
   retrospectives" (`gh issue list --search "Session notes for retrospectives in:title"`):
   the issues and PRs of the session, and for each item its fact, cause class and
   evidence. A session without such an item needs no note.

The repository is public. A note states facts about this project only: no
transcript, log, local path, personal data, account limit, or name or detail of
another project of the owner.

## Retrospective

1. Read the notes that no earlier retrospective covered.
2. Group them by cause class and count how often each came back.
3. Check what exists for each cause: the rules, the skills, the issues. When a
   cause was already covered, say why the text or check did not stop it.
4. Give each cause one home: a tool or test wherever one can check it, otherwise
   a line in the skill or rule read at that moment, or an issue for an open
   defect. A core rule changes in agent-standards.
5. Ask the owner through the question form, each cause with its count, evidence and
   proposed home. Act only on what the owner picks, starting with an issue.
6. Comment on the notes issue which notes this retrospective covered. It stays
   open.
