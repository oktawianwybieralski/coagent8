# Contributing to CoAgent8

Bug reports, documentation improvements and focused code changes are welcome.
Before starting substantial work, check the [open issues](https://github.com/oktawianwybieralski/coagent8/issues) and the
[roadmap](../docs/ROADMAP.md), and comment on an issue or open one to discuss
scope with the maintainer. Issues hold the planned work and milestones its
release; the roadmap gives the direction and order and the
[architecture](../docs/ARCHITECTURE.md) defines contracts.

## Contribution license

Contributions to the project source, documentation and artwork use the
[MIT License](../LICENSE). Submit only material you have the right to contribute
under those terms, and identify third-party material with its original license
and required notices. This does not assign copyright to the maintainer or
change the terms of previously distributed copies.

## Reports and questions

Use the [bug-report form](https://github.com/oktawianwybieralski/coagent8/issues/new?template=bug_report.yml)
for ordinary bugs. Include reproduction steps, expected and actual behavior,
CoAgent8 and backend versions, operating system and Node.js version. The `issue`
tool can prepare a sanitized draft; check it for private information before
submitting. Use GitHub Issues for proposals and usage questions too.

For suspected vulnerabilities, follow [SECURITY.md](SECURITY.md) and report
privately. Do not put credentials, private code or session archives in public
reports.

## Local development

Use Node.js 24.15+ or 26+. In your checkout, install dependencies and build:

```bash
npm ci
npm run build
```

The built server is `node dist/index.cjs`. Restart a running MCP server after
rebuilding. An untagged source checkout is a development build, not a release.
Use isolated test profiles and preserve existing client registrations and data.

## Branches and pull requests

1. Create a topic branch from the current `develop`, such as
   `fix/short-description` or `docs/short-description`. There is no `main` branch.
2. Keep the change focused and follow [AGENTS.md](../AGENTS.md) and its linked rules.
   Source, comments and documentation must be in English.
3. Use Conventional Commits for commit subjects and the PR title. Do not add
   attribution to AI tools in commits or PR descriptions.
4. Run the checks appropriate to the change, inspect the diff and verify links.
5. Before pushing, run `npm run changelog:check`. Do not regenerate or edit
   `CHANGELOG.md`: it is regenerated only in release pull requests.
6. Before opening a PR, run
   `npm run changelog:check -- --with-commit "<PR title>"`. A failure blocks
   submission. Documentation-only titles are omitted from the generated entries.
7. Open a PR targeting `develop`, as a draft if work or verification is incomplete.
   Describe the problem, change, related issues, verification and risks using the
   [required PR sections](../.agents/rules/16-repository-and-pull-requests.md#pull-requests).

Required CI checks and independent review must pass before merge. The author
cannot provide their own independent approval. The maintainer integrates changes
through squash merges; release tagging and publication are owner actions.
See the [Git workflow](../.agents/rules/16-repository-and-pull-requests.md) for release
lines and backports, and the [release process](../.agents/rules/12-release-workflow.md).

## Verification by scope

The [quality gate](../.agents/rules/14-quality-gate.md) defines required checks.
Markdown prose needs content and link review plus `git diff --check`, without
runtime tests or builds solely for documentation edits. Independent review applies
to prose too.

Runtime changes need type checking and focused behavioral tests. For example,
`npm run typecheck` checks types and `node tests/run.cjs <file>...` runs the listed
test files. Build before checks that execute the bundle. Process, sandbox,
packaging and integration changes have additional requirements in the quality
gate; releases retain the full package and supported CI matrix gates.

Report checks as PASS, FAIL or NOT_RUN, with reasons for omissions. Do not weaken
tests to obtain a pass or treat a planned capability as implemented. Update the
owning documentation when behavior or contracts change.

## Windows job helper

On Windows, every role and the test runner need the job helper. Install Rust, then run
`cargo build --release --examples --bins` in `native/coagent8-job`. A package built on your
machine carries a helper only after `node tooling/scripts/build-job-helper.cjs` (your own
build) or `node tooling/scripts/stage-job-helper.cjs`, which CI and the release run: while
the helper's source is unchanged it downloads the published files recorded in
`native/coagent8-job.recorded.json`, otherwise it builds both architectures twice.
