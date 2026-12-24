# CoAgent8 - agent and contributor guidelines

Before starting any task, read:

1. [`.agents/project.md`](./.agents/project.md): the project parameters
   (branches, languages, primary sources, roles, reviewers, standing go-aheads,
   labels, commands).
2. Every file in [`.agents/rules/core/`](./.agents/rules/core/): the shared
   core rules from
   [agent-standards](https://github.com/oktawianwybieralski/agent-standards),
   pinned in [`.agents/standards.lock.json`](./.agents/standards.lock.json).
   They are copied verbatim and never edited here; `node
   .agents/standards/agent-standards.mjs check` verifies the copy. Core rule 03
   may wait until the work its `description` names.
3. The project rules below that apply to the task. Each file's `globs` or
   `description` says when.

The agent the owner talks to also reads the
[coordinator checklist](./.agents/coordinator-checklist.md), the order of work
from an issue to a merged PR.

Precedence: the owner's instructions and the environment's limits, then the
core rules (P0 before P1 before P2), then the project rules and
`.agents/project.md`, then skills. A project rule may tighten a core rule; it
never relaxes one. When two requirements contradict each other, state the
conflict and stop the dependent work.

## Project and documents

[GitHub Issues](https://github.com/oktawianwybieralski/coagent8/issues) hold the backlog: every planned result is an issue,
and a milestone names its release (owner decision 2026-11-05,
[`project.md`](./.agents/project.md#backlog)). Use
[docs/ROADMAP.md](./docs/ROADMAP.md) for the direction and the order of the
milestones, and [docs/ARCHITECTURE.md](./docs/ARCHITECTURE.md) for contracts and
design. These are the two active project documents; optional ignored local notes
are not instructions. Current work and evidence are in issues and PRs: do not add
a document that an issue or a PR can hold (owner decision 2026-11-05).

The product is a client-independent system for delegating complete tasks to
cooperating agents (owner decision, 2026-10-08). Roles and
model/provider choices are independent. Every role runs through one runner on the
host, without a per-backend sandbox, after the user's consent
([rule 11](./.agents/rules/11-security-and-sandboxes.md), owner decision
2026-11-21, #208); isolation by containers or microVMs is planned (#215). Follow the roadmap's
full coagent direction while preserving audit gates and quiet desktop
operation. Historical plans and RFCs do not override this direction.

## Project rules (`.agents/rules/`)

| Rule | Level | Scope |
| --- | --- | --- |
| [10 Architecture and runtime](./.agents/rules/10-architecture-and-runtime.md) | P0 | Runtime reliability, schema validation, synchronized metadata, dependency and responsibility boundaries |
| [11 Security and sandboxes](./.agents/rules/11-security-and-sandboxes.md) | P0 | Host execution and its consent, the `delegate` sessions and claims, model cost governance and consent, secret redaction |
| [12 Release workflow](./.agents/rules/12-release-workflow.md) | P0 | Versioning, npm channels, the release process, the changelog and its checks |
| [13 Review](./.agents/rules/13-review.md) | P1 | What the reviewer checks, review and fix decisions, the CoAgent8 review envelope, release candidate binding |
| [14 Quality gate](./.agents/rules/14-quality-gate.md) | P1 | Additional check scopes, CI, worktrees and local files, the test runner, provenance of bundles and artifacts, the full release gate |
| [15 Cross-platform](./.agents/rules/15-cross-platform.md) | P2 | CI matrix, hidden Windows launches, process teardown, buffer bounds, Node 24 build |
| [16 Repository and pull requests](./.agents/rules/16-repository-and-pull-requests.md) | P0 | Issue first, research before a plan, before a fix, red `develop`, findings, `develop` and `X.Y.x` lines, commits, pull requests and merge |
| [17 Repository settings](./.agents/rules/17-repository-settings.md) | P0 | Rulesets, required checks, trusted publishing, history recovery |

A rule file stays under 24,000 bytes: Antigravity cuts a longer one. Its
frontmatter (`trigger`, `description`, `globs`) tells Antigravity when to load it,
and [`.agents/rules.json`](./.agents/rules.json) registers the core rules there;
Codex reads the rules through this file, and Claude Code reads the rules and
skills through generated wrappers in `.claude/rules/` and `.claude/skills/`
(`npm run rules:sync`).
`npm run lint:agents` checks budgets, frontmatter, registration and wrappers
(`tooling/agents/check-agent-instructions.mjs`, `claude-rules.mjs`,
`claude-skills.mjs`). SessionStart hooks run `check-develop-ci.mjs` (rule 16
"Red develop"), `check-worktrees.mjs` (rule 14 "Worktrees and local files") and
`print-coordinator-checklist.mjs`; PreToolUse runs `agent-command-guard.mjs`
(core rule 02, rules 12, 14 and 16).

## Skills for contributors (`.agents/skills/`)

When a task matches a skill, read its `SKILL.md` first and follow it. Rules win
over a skill. The skills in [`skills/`](./skills/) are the product's own, shipped
to users.

- [pr-workflow](./.agents/skills/pr-workflow/SKILL.md): from an issue to a merged PR.
- [dependency-update](./.agents/skills/dependency-update/SKILL.md): the update check before work, update PRs.
- [comment-check](./.agents/skills/comment-check/SKILL.md): comments and docs against the code, before the final review.
- [writing-tests](./.agents/skills/writing-tests/SKILL.md): tests and fixtures.
- [repository-checks](./.agents/skills/repository-checks/SKILL.md): scripts, CI and hooks.
- [session-retro](./.agents/skills/session-retro/SKILL.md): session notes and retrospectives.
- [pr-merge](./.agents/skills/pr-merge/SKILL.md): merging PRs the owner lists.

### Earlier rule numbers

Documents and history written before 2026-10-31 cite the earlier rule files. Rule
12 was split on 2026-12-23: its sections 0 to 3 and 7 are now rule 16 (the
release steps of section 0 stayed), 8 and 9 rule 17, and 4 to 6 kept their numbers.

| Earlier | Now |
| --- | --- |
| 00 core invariants | core rule 00 and project rule 10 |
| 01 security and sandboxes | project rule 11 |
| 02 Git workflow | core rule 02 and project rules 12, 16 and 17 (sections as above) |
| 03 author and reviewer | core rule 03 and project rule 13 |
| 04 quality gate | core rule 04 and project rule 14 |
| 05 cross-platform | project rule 15 |
| 06 language and style | core rules 00 (keyboard characters) and 05 |
