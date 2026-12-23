---
name: writing-tests
description: Write, change or debug tests in the coagent8 repository - unit tests, MCP end-to-end tests, backend CLI fixtures and process lifecycle tests. Use before writing a test, when a test fails or is flaky, locally or in CI, and when choosing its fixtures, waits and time limits.
---

# Writing tests

This skill points to the sources that bind; where it seems to differ from a rule,
the rule wins.

- [Rule 14 "Test runner"](../../rules/14-quality-gate.md#test-runner): how to run
  the listed files or all of them, and the time limit.
- [Rule 15](../../rules/15-cross-platform.md): a `*.test.js` file runs only through
  `tests/run.cjs`, whose hermetic environment protects the user's files; no real
  Claude, Codex or agy; a CLI is a fixture under `tests/fixtures/`; teardown touches only owned processes.
- ROADMAP "Verification shorthand and test groups": which files cover which area.

How to write one:

- A regression test is first run on the code without the fix and fails there for
  the expected reason. Keep that output for the PR.
- Assert the property that matters (the result, the state on disk, the process
  that ended), not that a string occurs in a source file.
- Wait for an event or a state, not for a fixed time. A time limit has room above
  the time measured on a loaded CI machine.
- Put files in a temporary directory of the test and remove them in its cleanup,
  also when the test fails. Paths with spaces and CRLF are ordinary on Windows.
- A flaky test is a defect: find what the test and the code race on. A retry, a
  longer sleep or a skip is not a fix.
- Look for an existing helper in `tests/helpers/` before writing one.
