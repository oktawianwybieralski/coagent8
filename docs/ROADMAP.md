---
title: Roadmap
---

# CoAgent8 roadmap

Updated 2027-01-02. CoAgent8 is becoming a client-independent MCP system for
orchestrating complete agent tasks. Roles, models and providers are
independent. Every role runs on the host through one runner, without a sandbox,
after the user's one-time consent (#208); nothing restricts an agent to reading
or to the workspace. A `consult` or `review` is instructed to leave the
workspace as it found it, and a review runs in a snapshot work tree of the
reviewed state when one can be made (otherwise an uncommitted or staged review runs
in the workspace and other scopes are refused). `delegate` runs workers in the background under one root
budget, in disjoint scopes of a work tree or in separate linked worktrees,
optionally in a server-owned loop of checks, review and fix rounds; `scope` is
an instruction and an observed-change check, not an enforced write boundary.
The calling agent coordinates the workers (the delegated coordinator was
removed, #212). Isolation in containers or microVMs is planned (#215).

This file holds the direction and the order of the milestones. The work itself
is in [GitHub Issues](https://github.com/oktawianwybieralski/coagent8/issues):
each planned result is one issue with its context, dated decisions,
`Acceptance criteria` and open steps, and a
[milestone](https://github.com/oktawianwybieralski/coagent8/milestones) names
the release it is planned for (owner decision 2026-11-05; core rule 02
"Backlog" in
[agent-standards#7](https://github.com/oktawianwybieralski/agent-standards/pull/7)).
[ARCHITECTURE.md](ARCHITECTURE.md) owns contracts and target design. Current
work and evidence are in issues and PRs (owner decision 2026-11-05). README
owns getting started; [AGENTS.md](../AGENTS.md) owns contributor rules.

The cards this file held until 2026-11-05 are in [ROADMAP at `a7c6f72`](https://github.com/oktawianwybieralski/coagent8/blob/a7c6f72/docs/ROADMAP.md);
the [former card identifiers](#former-card-identifiers) below map each open
card to its issue.

## Current status

`0.8.0` is released ([plan](#080-plan),
[record](https://github.com/oktawianwybieralski/coagent8/blob/7eec83a/docs/delivered/0.8.0/README.md))
on GitHub, npm, the VS Code Marketplace, Open VSX and the official MCP Registry.
`0.8.1`, a fix release (#262, #264, #254, #263, #268, part of #265), is
released; from it every channel publishes automatically when the owner publishes
the GitHub Release (#267). `0.8.2` (milestone `0.8.2`: review as in a chat in its own repository copy, `NOT_RUN`, `reviewer_checks`, a
default effort per backend, build switching without a reload, the delegate
`RESULT` section and the full reference) is released. `0.8.3` (milestone `0.8.3`:
messages to a delegated task (#330), project instructions (#335), the limit of an
event line (#331, #341) and fixes of reviews and agy turns) is released
(2026-12-23). It adds features under a patch number, since `0.9.0` was then
reserved for the release candidate (replaced on 2026-12-23). `0.8.4` (milestone
`0.8.4`: fixes only, before the features of `0.9.0`; owner decision 2026-12-24) is released (2026-12-25). Agents
merge a PR
when its gate and CI pass and every required reviewer is READY on its head
([standing go-ahead](../.agents/project.md#standing-go-aheads) of 2026-11-02);
tags, publication and repository settings stay the owner's.

| Area | Present on `develop` | Delivered |
| --- | --- | --- |
| Execution | Six tools, three CLI adapters on the host behind a one-time consent (#208, #211), explicit model/effort, asynchronous `delegate`, `review` and `consult` (#246) with task records and `wait`, a server-owned loop, parallel workers under one root budget, coordinated by the calling agent; sessions, tasks and history in one SQLite database (#265), messages and cancel for every role through `session`, steering of a running Claude Code turn | async review and consult, longer async turns (#246); turns isolated from the user's CoAgent8 files (#248) |
| Safety | Owned cleanup, hidden Windows launches, per-call Windows containment, redaction, explicit model and check consent, agy turns without the user's MCP servers on Windows, turns isolated from the user's CoAgent8 files (#248) | Dependabot alerts (#120 closed: its last alert is dev-only and dismissed) |
| Review | Completeness, snapshot gate, post-turn recheck, checks the server runs before the turn, the reviewer reads the whole change itself as in a chat (#282), committed scopes independent of the work tree (#281) | 0.8.2: review as in a chat (#282, #281) |
| Integrations | Shared config, setup with stable runtime launcher (#250), VSIX, owned registration/uninstall, client skills including `coagent8-coordinate` (#234), Claude Code wake-up, the live panel `coagent8 top` and its VS Code view (#243), optional Context7 for Codex and Claude Code turns (#227) | one restart per update (#250), the coordinator skill (#234) |

## 0.8.0 plan

Owner decision 2026-11-28 (scope review): `0.8.0` is a regular preview whose
headline is full delegation: a coordinating agent hands complete tasks to
cooperating agents that write, check and review, with `delegate`, `review` and
`consult` as tasks. It ships what is on `develop` plus the
[`0.8.0` milestone](https://github.com/oktawianwybieralski/coagent8/milestone/1):
#246, #248, #250, #247, #234 and the Dependabot alerts (#120). Its gate is the one `0.7.0` had:
six OS/Node CI jobs, the full package gate, an independent review and a native
upgrade from the published version.

The same review closed issues the changed plans made obsolete (2026-11-28): the
read-only and workspace-write profiles and the work built on them (#160, #165,
#168, #169), the delegated coordinator's worker rule (#202), and the open steps
of the parallel-workers group, which is delivered (#159, #161, #162); early
handles for consult and review come with #246 (#188).

A second cut (owner, 2026-11-28) moved to `0.9.0` what full delegation does not
need: the `task` tool, the `coagent8 task` command and recorded real turns of
the single runner (#208, #211), documentation access for Codex delegates
(#227) and the agy schema stall (#138).

## 0.9.0 plan

Owner decision 2026-12-23: `0.9.0` is a large feature preview, not a release
candidate. This replaces the decision of 2026-11-28 that `0.9.0` is rc.1. It
planned the move of the stored state to SQLite with a migration, several
accounts per backend, finer agent roles, a live panel, client plugins and the
bug fixes. `consult`, `review` and `delegate` stay as three tools with one
contract (#388). This replaces the single `task` tool of 2026-11-21.

Owner decision 2026-12-28: `0.9.0` gets smaller. It keeps SQLite (#265), the
common contract (#388), the live panel (#243), wake-up of Codex and agy (#113,
#114), steering of a running Claude turn (#330) and the bugs. Form-less consent
(#154) moved to after `1.0.0`, and so did several accounts with their limits
(#352, #353), switching between accounts (#354), API keys as accounts (#376),
roles as data (#321), the explore (#323) and planner (#266) roles and native
client plugins (#151).

Owner decision 2026-12-30: the isolation of agy turns on macOS and Linux (#239)
and the new name in the MCP Registry (#276) moved to `0.10.0`. The loop prefers a
reviewer at least as strong as the worker (#325), and Context7 in Codex and Claude
Code turns is off until the user turns it on (#227).

Owner decision 2027-01-02: several accounts per backend (#251), the rest of the
documentation access (#227: a list of further MCP servers, and agy on Windows)
and the rest of the package scores (#184) moved to `0.10.0`. The issues under
#251 (#352, #353, #354, #376) keep the place they had. The native runs still missing
for #186, #208 and #211 stay in `0.9.0`.

The work is in the epic [#384](https://github.com/oktawianwybieralski/coagent8/issues/384)
and the [`0.9.0` milestone](https://github.com/oktawianwybieralski/coagent8/milestone/3).
Its stages are, in order:

1. Bugs and foundations.
2. State in SQLite (#265).
3. The tool contract (#388).
4. Backends.
5. What the user sees: the live panel and wake-up (#243, #113, #114).
6. The release.

## 0.10.0 plan

Owner decision 2026-12-23: `0.10.0` is rc.1, the first release candidate on
`1.0.x`. It holds the feature freeze, the release-candidate acceptance and the
owner release steps. Its
[`0.10.0` milestone](https://github.com/oktawianwybieralski/coagent8/milestone/6)
has these issues:

- Acceptance: #148, #149, #150, #156, #158, #166, #172, #189.
- Moved from `0.9.0` on 2026-12-30: #239, #276.
- Moved from `0.9.0` on 2027-01-02: #184, #227, #251.
- Release steps: #111, #112, #179.

## Full coagent direction

Delegation delivered a first slice of the lifecycle (task records, parallel
workers, the server-owned loop); the execution profiles were replaced by one
host runner after consent (#208), and the remaining milestones
remain, in the order of the [0.9.0](#090-plan) and [0.10.0](#0100-plan) plans.
Contract designs are recorded in [ARCHITECTURE.md](ARCHITECTURE.md) (labelled unimplemented) before
implementation issues are opened. Roles do not grant capabilities or imply
model size; any supported provider/model may plan, implement, verify or review,
and independent review must use a separate session from the implementation
author.

| Milestone | Issue | Deliverable and acceptance |
| --- | --- | --- |
| Task contract | #159 | Start/inspect/continue/cancel; stable task/root/parent IDs, role, objective, scope, acceptance, profile, context and optional model/effort. Validated status, actual identity, changes/evidence and usage availability. Test transitions, repeats, truncation and legacy calls. Worker success is not root acceptance. |
| Profiles | #160 | Closed as obsolete (2026-11-28): read-only and workspace-write profiles were replaced by one host runner after consent (#208); isolation in containers or microVMs is planned (#215). |
| Routing/limits | #161 | Role/task defaults independent of provider/model/effort; explicit choices and opt-in cost/latency/quality/quota preferences. Open question: whether external benchmark scores may inform an opt-in quality preference; they lag new releases, measure models through APIs rather than CLI harnesses, and could enter only as validated numbers, never as text in tool descriptions. Atomic root reservations for calls/concurrency/time/depth shared by children/retries. No silent explicit-model fallback, fabricated monetary cap or self-approved escalation. Reconcile request identity before replaying writers; test contention/lost replies. |
| Lifecycle/evidence | #162 | Minimal durable state/leases independent of transcript archival or a daemon. Early handles, progress, inspect/cancel, recovery; disconnect cancels by default. Detached execution requires verified supervision. Preserve original requirements, bounded context/omissions. Capture checks in the actual candidate with commands/exits/logs; separate observed from reported evidence. Test interruption, stale evidence and root-incomplete results. |
| Skills | #163 | Builds on `SKILLS-001/002` ownership records. Composable coordination/planning/work/verification/review/recovery `SKILL.md` packages; catalog/install/update/uninstall through shared integration logic. Owned manifests/digests, atomic rollback, conflict/path-traversal checks; preserve custom instructions and execute no bundled scripts. Verify discovery/use per advertised client. |
| Delegation | #164 | Delivered, then removed (#212): the calling agent coordinates its workers through roots; no delegated gateway is planned. |
| Migration | #165 | Update schemas/profiles/security rules/README/skills together before writes. Preserve compatible config, sessions, registrations and legacy read-only calls. Commit/push/merge/deploy/publication need task/user authority; skills cannot grant it. Reuse owners, not a parallel orchestration stack. |
| Acceptance | #166 | Compare direct/host-led/delegated runs on identical starting trees: feature, bug, refactor, docs, investigation, failed-test repair, ambiguous plan, interruption. Cover strong/small, small/strong, peers and one worker. Measure correctness, regressions, time, calls, overhead, repairs and available usage, including failures. Native evidence, exact-package six-job CI and independent boundary review before RC. |

Versioned compact handoffs join the lifecycle and skills milestones: they carry
task/role/profile, branch/target, base/candidate/diff identity, objective,
scope, acceptance, context and `PASS`/`FAIL`/`NOT_RUN` evidence so fresh agents
can operate without prior chat transcripts.

## Release acceptance

Stage names stay; each stage ships as the next minor below 1.0.0, while fix-only
preview updates raise the patch
([REPO-003](https://github.com/oktawianwybieralski/coagent8/blob/a7c6f72/docs/ROADMAP.md#repo-003-one-numeric-version-for-npm-vsix-and-tags)): beta.2 is
`0.6.0` (released), `0.6.1` and `0.7.0` are released, and the following
previews are `0.8.0` (a preview with full delegation, owner decision 2026-11-28),
`0.9.0` (a feature preview) and `0.10.0` (rc.1), both by owner decision 2026-12-23.

| Stage | Required scope |
| --- | --- |
| BETA-001: beta.2 (0.6.0, released) | Released as `v0.6.0` ([evidence](https://github.com/oktawianwybieralski/coagent8/blob/7eec83a/docs/delivered/0.6.1/README.md#060-release-evidence)): bridge audit blockers (`AUDIT-001-A01` to `A07`), `AX-007a-c`, `WINDOWS-001a`, `SKILLS-001a-d`, and `EXEC-001-T12` package/matrix/independent review and native VS Code checks. No write claim. |
| PATCH-061: 0.6.1 (fix-only preview, released) | `FEEDBACK-060` 0.6.1 fixes, `PUBLIC-001`, `DOCS-002a/b/d`, `LIC-001` MIT relicensing, `SUPPLY-001a-b` packaging fixes, and `PATCH-061-R1..R7`/`N1..N7` release acceptance. |
| BETA-001: beta.3 (0.7.0, released 2026-10-20) | The `0.7.0` rows of the [release split](https://github.com/oktawianwybieralski/coagent8/blob/a7c6f72/docs/ROADMAP.md#070-beta3-plan): public CLI (CLI-FIRST-001a-e, h), FEEDBACK-061, the acceptance runner (ACCEPT-001a/b; WSL 2.18 deferred to `0.8.0` on 2026-10-19), native acceptance of shipped skills and CLI management, the accepted PROPOSALS-001 rule and description items, RELEASE-001 and a native upgrade from the published `0.6.1` (row 5.10). No write claim. |
| PREVIEW-080: 0.8.0 | The [0.8.0 plan](#080-plan): full delegation, the scope of its milestone, the `0.7.0` gate. |
| PREVIEW-090: 0.9.0 | The [0.9.0 plan](#090-plan): the features and bugs of its milestone. |
| RC-001: rc.1 (0.10.0, first on `1.0.x`) | The [0.10.0 plan](#0100-plan): feature freeze and release-candidate acceptance, all work complete or explicitly deferred before the freeze, unsupported claims removed. |
| rc.2 if needed | Corrections with renewed evidence; never replace a published artifact. |
| 1.0.0 | Accepted audited snapshot, tagged on `1.0.x` through its release PR (rule 12 section 5). |

Every release needs a clean candidate, applicable full package gate, six OS/Node
CI jobs, exact artifact provenance, soak evidence (concurrency/cancel/EOF/crashes,
recovery/leases/histories/memory), and independent approval bound to Base SHA,
Candidate SHA, Tree SHA and Artifact SHA-256. No unresolved P1/P2; content changes
invalidate approval. Procedures belong to the [quality gate](../.agents/rules/14-quality-gate.md)
and [release workflow](../.agents/rules/12-release-workflow.md).

### Native VS Code acceptance

Record host/CLI versions, candidate/VSIX digest and PASS/FAIL/NOT_RUN per scenario.
Each named operation below is a native acceptance scenario executed in an
isolated VS Code profile, recording pre-state, action, observed post-state and
preservation checks. A failed case produces a separate reproduction/fix card
before rerunning that case.

- Install/update: native restart, one provider, six current tools, no persistent
  restart banner.
- Configuration: custom path with spaces, shared default, editor precedence,
  reset cancellation/one backup, valid settings/schema and live server refresh.
- Onboarding: first-install notice once; Manage Coding CLIs lists state, source
  and registration; dismissing it does nothing; install/sign-in/add/remove/restart
  preserve manual registrations and unrelated servers (#150).
- Execution: quiet consult/review while typing elsewhere; report TIMEOUT/BLOCKED
  honestly. Verify consent in a client that actually displays the form.
- Skills: after Manage Coding CLIs adds CoAgent8 to a CLI's chat it lists the
  skills and an explicit use reaches CoAgent8 (#158); removing CoAgent8
  from a chat and uninstalling remove only unchanged packages the extension installed. Manage Skills and
  `coagent8 skills` install/update/uninstall/enable/disable one or all packages
  while MCP remains; new chats observe changes, repair preserves choices,
  shared-directory effects and native overrides remain visible (#149).
- Uninstall: cancellation and both confirmations, only owned dependencies offered,
  standalone removal commands await user action. Full quit/restart and separate
  Extensions-view removal. Remove owned registrations/runtime/tagged backups/
  extension storage; preserve shared config/settings/credentials/histories.
- Reinstall: verify first-install behavior and config migration with preserved
  user configuration.

Every client run, including the upgrade from the published `0.6.1` (row 5.10),
follows these rules (FEEDBACK-061h):

- Start each client test in a new chat.
- Confirm the running runtime version first; `doctor` and the `issue` report
  show it.
- Run clients one after another when they edit or inspect the same file.
- After a client closes, check the working tree with `git status` and
  `git diff`; Antigravity once re-applied a temporary edit after its report
  claimed a verified restore.

## Verification shorthand and test groups

Select local checks by change scope using the [quality gate](../.agents/rules/14-quality-gate.md) (the single source of truth). In issues:

- **P** means prose/contract review against source, local link checks and `git diff --check`.
- **R** adds `npm run typecheck`, `npm run check:dependencies` and the listed test groups passed to `node tests/run.cjs <files>`. Source-comment changes also require `npm run lint:docs` and `npm run docs`.

| Group | Existing files under `tests/` |
| --- | --- |
| CONFIG | `config.test.js`, `config-editor-settings.test.js` |
| SELECT | `execution/routing.test.js`, `execution/model-routing.test.js`, `models/selection.test.js` |
| POLICY | `models/governance.test.js`, `execution/price-limit.test.js` |
| CACHE | `backends/probe-cache.test.js`, `models/prices.test.js`, `backends/availability.test.js` |
| LIFE | `execution/controller-history.test.js`, `execution/controller-cooldown.test.js`, `execution/pipeline.test.js` |
| SESSION | `sessions/session.test.js`, `sessions/history.test.js`, `sessions/history-capacity.test.js`, `sessions/history-views.test.js`, `sessions/history-database.test.js` |
| LOCK | `storage/lock.test.js` |
| PROCESS | `execution/process.test.js`, `execution/progress.test.js` |
| REVIEW | `workspace/git.test.js`, `workspace/git-fixture.test.js`, `review/gate.test.js`, `mcp/tools/review.test.js` |
| MCP | `mcp/server.test.js`, `mcp/result.test.js`, `mcp/surface.test.js` |
| DOCTOR | `diagnostics/doctor.test.js` |
| E2E | `e2e/mcp.test.js`, `e2e/stdio.test.js` |
| CODEX | `backends/codex/adapter.test.js`, `backends/codex/collector.test.js` |
| CLAUDE | `backends/claude/adapter.test.js`, `backends/claude/collector.test.js`, `backends/claude/usage.test.js` |
| AGY | `backends/agy/adapter.test.js` |
| REDACT | `security/redaction.test.js` |
| SETUP | `integrations/setup.test.js`, `integrations/cleanup.test.js`, `integrations/skills.test.js`, `integrations/vscode-extension.test.js`, `package.test.js` |

## Former card identifiers

Commits, PRs and ARCHITECTURE cite cards by identifier. Open cards moved to these issues on 2026-11-05; completed cards
keep their text in [ROADMAP at `a7c6f72`](https://github.com/oktawianwybieralski/coagent8/blob/a7c6f72/docs/ROADMAP.md).

| Former card | Issue |
| --- | --- |
| `ACCEPT-001` | #172 |
| `AUDIT-001` (rerun on the candidate) | #189 |
| `AX-001` | #152 |
| `AX-002` | #153 |
| `AX-003` | #154 |
| `AX-004` | #155 |
| `AX-006` | #156 |
| `AX-007` | #157 |
| `CLI-FIRST-001` | #170 |
| `CLIMGMT-001` | #150 |
| `COAGENT-001` to `COAGENT-008` | #159 to #166 |
| `CUR-011` (POSIX parent-death cleanup; built, what remains is in [ARCHITECTURE](ARCHITECTURE.md#posix-server-death-186)) | #186 |
| `CUR-013` (other-tree review) | #187 |
| `DELEGATE-001` (`001a` is #113, `001d` is #114, `001e5` is #192) | #168 |
| `DOCS-003`, `PROPOSALS-001i` | #183 |
| `ENVELOPE-001` | #173 |
| `EXEC-001-T12` | #148 |
| `FAILOVER-001` | #167 |
| `FEEDBACK-070` (observations) | #190 |
| `LIC-001` | #175 |
| `PATCH-061` | #185 |
| `PLUGIN-001` | #151 |
| `PROPOSALS-001a`, `b`, `c`, `e`, `f`, `j`, `m` | #176, #177, #178, #179, #180, #181, #182 |
| `RELEASE-001`, `REPO-002` owner step 9 | #174 |
| `REPO-002f` | #171 |
| `SESSION-001`, `HISTORY-002` | #188 |
| `SKILLS-001` | #158 |
| `SKILLS-002` | #149 |
| `SUPPLY-001` | #184 |
| `WINDOWS-001` (`001d1` is #112, `001e` is #111) | #169 |

## Documentation ownership

ROADMAP and ARCHITECTURE are the active project documents in docs/; GitHub
Issues hold the backlog, and issues and PRs hold current work and evidence.
README and extension README serve users; .agents/rules/ serve contributors.
Update the owning section or issue instead of appending session reports or
parallel plans. Useful investigations may live in ignored docs/.local/;
tracked documents must not depend on them. History stays in Git; the HANDOFF
and the delivery records removed on 2026-11-05 are at [`7eec83a`](https://github.com/oktawianwybieralski/coagent8/blob/7eec83a/docs), and
there is no other archive. Do not add a document that an issue or a PR can
hold.

Deferred unless justified: persistent daemon,
arbitrary third-party skill registry, private provider hub, binary prompt
encoding and broad UI/TUI expansion. The terminal panel of agents
(`coagent8 top`) is the one part of a TUI (owner decision 2026-11-27, #243). Host execution
needs the user's explicit consent; no role runs on the host without it.
