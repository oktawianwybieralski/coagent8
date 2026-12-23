# Project parameters

<!-- Copy to .agents/project.md and fill in. The core rules in
.agents/rules/core/ refer to the sections below by name. A value here may
choose where a core rule leaves a choice or tighten a core rule; it never
relaxes one (README "Precedence"). -->

## Repository

- Integration branch: `develop`
- Release lines and tags: none. <!-- Or the model, for example `X.Y.x`. -->
- Issue tracker: GitHub Issues of this repository.

## Languages

- Conversation with the owner: Polish.
- UI languages: <!-- for example Polish primary, English planned -->

## Primary sources

<!-- Official documentation, source repositories and retrieval channels of
the stack, with the pinned versions (rule 00). -->

## Reviewers

- Required: CoAgent8 `review` with backend `codex` and with backend `agy`, in
  parallel, on every reviewed head.
- Fallback (optional, rule 03 "Separation"): <!-- for example: CoAgent8
  `review` with backend `claude` stands in for `codex` while codex reports a
  usage limit (owner, <date>). Delete the line when there is none. -->
- Comments after review (optional, rule 03 "Evidence in the PR"): <!-- for
  example: allowed, proven by `<script>` (owner, <date>). Delete the line when
  not allowed. -->
- P2 deferral: allowed with the owner's dated decision. <!-- Or: forbidden. -->

Models and efforts are not named here (rule 03); they come from the review
tool's configuration, for CoAgent8 `~/.coagent8/config.json`.

## Standing go-aheads

<!-- Each with its date and scope, for example:
- 2026-10-29: when every required review is READY, the agent pushes the topic
  branch and opens the PR without asking again. Merge stays with the owner. -->

## Backlog

- Direction document: <!-- for example `docs/ROADMAP.md`: goals and the
  milestones in order, linking their issues (rule 02, "Backlog") -->
- Milestones: <!-- one per planned release, for example `1.0.0` -->

## Issue types and labels

- Types: `Feature`, `Bug`, `Task` (rule 02, "Backlog"); <!-- or, in a
  tracker without issue types, the labels `type: feature`, `type: bug`,
  `type: task` -->
- Findings: `tech-debt` (a `Task` about dead code or cleanup),
  `needs-triage` (a concern not yet proven)
- Priority: <!-- either the tracker's priority field and its values (in GitHub
  the issue field `Priority`), or the labels `priority: high`,
  `priority: medium`, `priority: low` -->
- Provenance: <!-- for example `found-in-docs` -->

## Commands

| Check | Command |
| --- | --- |
| Lint | |
| Format | |
| Typecheck | |
| Tests | |
| Build | |
