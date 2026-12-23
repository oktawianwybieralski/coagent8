---
name: repository-checks
description: Add or change a repository check of coagent8 - a script under tooling/, a CI workflow under .github/, an agent hook or guard, or a check command in package.json. Use before writing or changing any of these and when a check fails for a reason in the check itself.
---

# Changing repository checks

This skill points to the sources that bind; where it seems to differ from a rule,
the rule wins.

- [Rule 14](../../rules/14-quality-gate.md): the scopes, what CI runs, and the
  clean-checkout evidence a CI, formatter or TypeScript change needs.
- [Rule 15](../../rules/15-cross-platform.md): a check runs on Windows, macOS and
  Linux, without shell globs, and its launches stay hidden on Windows.
- [Rule 17](../../rules/17-repository-settings.md): the six job names are required
  checks; renaming one blocks every merge until the owner changes the ruleset.
- `.agents/standards/` and `.agents/rules/core/` are a verbatim copy: change them
  in agent-standards, then `sync`.

A check has tests in `tests/` for what it accepts and what it refuses, and
`npm test` finds them. It prints what is wrong, where, and what to do. A check
that cannot decide says so instead of passing. The publication workflows hold
registry access: the coordinator checks their diff with extra care
(`project.md` "Agent roles"), and an agent never starts one to test it.
