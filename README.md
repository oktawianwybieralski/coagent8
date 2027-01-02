<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/logo-light.svg" />
    <source media="(prefers-color-scheme: light)" srcset="assets/logo.svg" />
    <img src="assets/logo.svg" width="128" height="128" alt="CoAgent8" />
  </picture>
</p>

# CoAgent8 - Cooperating coding agents

[![CI](https://img.shields.io/github/actions/workflow/status/oktawianwybieralski/coagent8/ci.yml?branch=develop&label=CI&logo=github)](https://github.com/oktawianwybieralski/coagent8/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/coagent8?label=npm&color=007ec6)](https://www.npmjs.com/package/coagent8?activeTab=versions)
[![Status](https://img.shields.io/badge/status-preview-orange)](#status)
[![License](https://img.shields.io/badge/license-MIT-blue)](LICENSE)

[![Node.js](https://img.shields.io/badge/node-%3E%3D%2024.15-5FA04E)](package.json)
[![Platforms](https://img.shields.io/badge/platform-Windows%20%7C%20macOS%20%7C%20Linux-lightgrey)](.github/workflows/ci.yml)
[![MCP](https://img.shields.io/badge/MCP-stdio-black)](https://modelcontextprotocol.io)
[![Backends](https://img.shields.io/badge/backends-Codex%20%7C%20Claude%20Code%20%7C%20Antigravity-6f42c1)](#backends-and-execution)

[![TypeScript](https://img.shields.io/badge/TypeScript-strict-3178C6)](tsconfig.json)
[![Coverage gate](https://img.shields.io/badge/coverage%20gate-%E2%89%A570%25-brightgreen)](package.json)
[![Conventional Commits](https://img.shields.io/badge/Conventional%20Commits-1.0.0-FE5196)](https://www.conventionalcommits.org)

[Documentation](https://oktawianwybieralski.github.io/coagent8/)

CoAgent8 lets the coding agent you work with ask another one. It is an MCP
server that puts Codex, Claude Code and Antigravity (`agy`, which runs Gemini and
other models) behind the same six tools: your agent requests a second opinion or
an independent review of your Git changes, or delegates a code change, and gets
the other agent's answer back in the chat. From 0.8.0 every agent runs on your
computer with your account's rights, without a sandbox, once you agree; a
consultation or review is instructed to leave the workspace as it found it
(nothing enforces that), and a delegated change edits it. Every agent runs on
your own installed and signed-in CLI.

**Contents:**
[Status](#status) |
[Quick start](#quick-start) |
[Features](#features) |
[Tools](#tools) |
[Skills](#skills) |
[VS Code extension](#vs-code-extension) |
[Configuration](#configuration) |
[Known limitations](#known-limitations) |
[Reporting problems](#reporting-problems) |
[Contributing](#building-and-contributing)

## Status

`0.8.4` is the current release (a preview for testers, following `0.6.0`,
`0.7.0` and `0.8.0` to `0.8.3`). `0.9.0` will be a large feature preview, and
`0.10.0` the first release candidate (`rc.1` on `1.0.x`). Every
version below 1.0.0 is a **preview**, with the same version number on GitHub, npm
and VS Code. Each release is published on npm as `latest` (`next` follows it
for old registrations).

`0.8.0` brings full delegation: a coordinating agent hands complete tasks to
cooperating agents that write, check and review (in 0.8, `delegate` by default,
and `review` and `consult` only with `mode: "async"`, run as async tasks for up
to 4 hours, 60 minutes by default, and wake Claude Code when they finish). Several
delegated workers can run at once under one root budget in disjoint scopes of a
work tree or in separate Git worktrees, with an optional server-owned loop that
runs your checks and an independent review and returns failures to the worker,
alongside the `coagent8-coordinate` skill. Every role runs on your computer
through one runner after a one-time consent (no per-backend sandbox profiles).
Turns receive disposable paths for CoAgent8's configuration, sessions and caches,
which guards against accidents only: a turn has your account's rights and can
still change `~/.coagent8` and other files. Reviews run your checks before the
turn, and from 0.8.2 the reviewer reads the whole change with its own tools in
one turn, as you would ask it in a chat; a stable runtime launcher means future
updates need one restart and no CLI chat configuration update (installing
`0.8.0` over `0.7.x` migrates registrations once and may still ask
Restart > Update > Restart one last time). These sit on top of consultations,
model selection by price with approval for expensive models, continuable
sessions with history, diagnostics, skills and the VS Code extension; see the
[roadmap](docs/ROADMAP.md#090-plan) for `0.9.0`.

`0.8.1` fixes what testers met in long delegations: `session` shows what a
running task is doing (latest events, the tool running now, files changed so
far) and reads a history's latest events in one call (`from: "end"`); a turn
stopped at a provider's limit ends as `rate_limited` with the reset time and how
to continue; a CLI that is slow to answer its version check is reported as not
responding and retried, not as missing; and a review with new `instructions`
runs again instead of returning the earlier verdict. From `0.8.1` every release
is published automatically on npm, the VS Code Marketplace, Open VSX and the
official MCP Registry.

`0.8.2` makes reviews work as you would ask an agent in a chat: the reviewer
reads the whole change and any other file with its own tools, and a partial
review continues in its session (untracked files above 256 KiB each or 3 MiB in
all still make the input partial, so such a review cannot end `READY`). Every
review runs in its own temporary copy of the repository, so it never adds a Git
worktree, and a commit or range review without server `checks` runs while a
delegate edits the work tree. A review that could not
judge the change reports `NOT_RUN` instead of `BLOCKED`. By default the reviewer
is told not to run project checks (`reviewer_checks: "none"`) and relies on those
the server runs;
`"run"` lets it run the project's checks itself. Each backend can have a default
reasoning effort, set in VS Code with its default model; the extension switches
to a newly installed build without a reload once running tasks finish; delegate
can end with a fixed `RESULT` section (`delegate.resultSection`); and the
[reference](#reference) describes every tool parameter and configuration key.

`0.8.3` lets you talk to a delegated task: `session` with `action: "send"` sends
it a message by its `task_handle`. On Codex, and from 0.9.0 on Claude
Code, the message joins the running turn; on Antigravity it runs as the next one.
A task that has ended, also at a provider's limit, continues without restating
its task, scope or checks. `projects` in `config.json` gives every turn in a repository its
instructions, and Claude Code also its hooks. One long line of tool output no
longer ends a turn (`limits.maxEventLineMiB`). A review repeated with another
reasoning effort runs again, warns when its instructions name a file the
reviewer cannot see, and can no longer end `READY` when an ignored
`.gitattributes` hides part of the change.

`0.8.4` is a fix release. On Linux and macOS the agents of a server that was
killed or crashed end with it. The result of a delegated task keeps the warnings
of its earlier turns, shows checks and a review only for the change they belong
to, and names a message that never reached the agent. An asynchronous `consult`
or `review` accepts `request_id`, so a repeated call does not start a second
turn. A turn that was stopped shows the tokens reported so far, marked as
incomplete, and one damaged file no longer stops the removal of old records.

`0.9.0` keeps sessions, tasks and history in one SQLite database, gives
`consult`, `review` and `delegate` the same shared parameters and runs all three
in the background by default. It adds messages and cancel for every role through
`session`, steering of a running Claude Code turn, `coagent8 top` with a VS Code
view, and optional Context7. It needs Node.js 24.15.0. See
[Updating from 0.8](#updating-from-08).

## Quick start

You need **Node.js 24.15.0 or later** and at least one of these CLIs, installed
and signed in:

| CLI | Notes |
| --- | --- |
| [Codex CLI](https://github.com/openai/codex) | Also found inside the OpenAI VS Code extension |
| [Claude Code](https://docs.anthropic.com/en/docs/claude-code) | 2.1.289 or later; subscription login or API key |
| Antigravity CLI (`agy`) | Also installed by the Google Antigravity VS Code extension (`~/.gemini/bin`). Google can ask you to confirm the sign-in on your phone; until then `agy` is not signed in |

Node.js older than 24.15.0, or one whose SQLite is older than 3.51.3, is refused:
the server ends at start with an error that names both versions, and the server
you already have stays. Each registration from setup names its own Node.js, so
with several installed (for example through nvm):

- `coagent8 setup` or `repair`, run with a supported Node.js, replaces a refused
  registration of the clients it is run for, and of any other that the new
  runtime would stop, and says so. One of a newer CoAgent8 stays. Adding or
  updating CoAgent8 in a CLI chat from VS Code does the same.
- A VS Code extension update, rollback, pin of another version or PATH integration
  keeps the current runtime while such a registration still works with it. The
  error names the client and both versions: update that Node.js or run
  `coagent8 setup`.

A registration you wrote yourself is never changed, though `setup` and `repair`
start it to check it. One that runs the newest npm package, or the shared
launcher with an older Node.js, can stop starting after an update.

### VS Code

Install **CoAgent8** (`okidev.coagent8-mcp`) from the
[VS Code Marketplace](https://marketplace.visualstudio.com/items?itemName=okidev.coagent8-mcp),
or download `coagent8-mcp-0.8.4.vsix` from the
[GitHub release](https://github.com/oktawianwybieralski/coagent8/releases/tag/v0.8.4)
and run **Extensions: Install from VSIX...**. Then:

1. The first start shows one notice with the CLIs it found, or an offer to set
   them up. **CoAgent8: Manage Coding CLIs** installs or signs in a CLI at any
   time.
2. CoAgent8 is registered in your user MCP servers (`mcp.json`) and appears in
   **MCP: List Servers**; start it there, accept VS Code's trust prompt, and
   enable its tools in your chat.
3. Ask your agent, for example: *"Use CoAgent8 doctor with scope health"*, *"Ask CoAgent8 for a
   second opinion on this plan"* or *"Have CoAgent8 review my uncommitted
   changes"*.

To use CoAgent8 also inside the CLIs' own chats, choose **Add CoAgent8 to All
CLI Chats** (or **Add CoAgent8 to Its Chat** in one CLI's menu) in
**CoAgent8: Manage Coding CLIs**.

### Codex, Claude Code and Antigravity CLIs

One command registers CoAgent8 in the chats of the CLIs you choose and installs
its [skills](#skills):

```bash
npx -y coagent8 setup --clients=codex,claude,agy
```

Setup installs the server to `~/.coagent8/runtime/` behind a stable launcher
(`~/.coagent8/runtime/current/index.cjs`), so registrations do not depend on the
npx cache or change on future updates, and keeps a private backup of every file
it changes. `status` checks the CLIs. `repair` checks the registrations and
updates the ones setup wrote and you did not change; an entry you edited is kept.
On Windows, `setup` and `repair` also warn when the runtime they select has no
usable job helper and say how to get it back; `repair` then exits with code 1.
`runtime status|pin|rollback|unpin|prune` inspects, pins, or prunes runtime copies.
`cleanup` shows what it would remove; run it again with the
`--apply=<token>` it prints to remove the registrations and skills setup added.
npm runs no script on uninstall, so run `cleanup` before `npm uninstall -g
coagent8`.

### Any other MCP host

Add a stdio server to the host's MCP configuration:

```json
{
  "mcpServers": {
    "coagent8": {
      "command": "npx",
      "args": ["-y", "coagent8", "mcp"]
    }
  }
}
```

On Windows, a host that starts commands without a shell may need
`"command": "cmd"` and `"args": ["/c", "npx", "-y", "coagent8", "mcp"]`.
`coagent8 mcp` starts the server; run in a terminal without arguments,
`coagent8` shows help. Older entries without `mcp` keep working, because
`coagent8` and `coagent8-mcp` still start the server when a host pipes their
standard input. `coagent8@0.8.4` pins a version.

A host with its own tool deadline can stop a long review early. For Codex, set
`tool_timeout_sec = 1800` in `[mcp_servers.coagent8]` (setup does this). Continue
supports stdio MCP in Agent mode through the same definition, following
[Continue's MCP guide](https://docs.continue.dev/customize/deep-dives/mcp).

## Features

- **One MCP server, three coding CLIs.** Codex, Claude Code and Antigravity
  behind the same six tools, for any stdio MCP host.
- **Your consent, your computer.** From 0.8.0 agents run on the host with
  commands, file edits and the network, only after you agree once; containers
  or microVMs are planned (#215). CoAgent8 still checks what a CLI loads (its
  tools, or for agy its MCP servers and plugins) and refuses a turn it cannot
  confirm, except for agy on macOS and Linux (see
  [known limitations](#known-limitations)).
- **Second opinion and independent review.** `consult` answers a question;
  `review` checks Git changes and derives a `READY`, `BLOCKED` or `NOT_RUN` verdict
  itself instead of trusting the model's word.
- **You decide on expensive models.** A model priced high or unknown runs only
  after you approve it; the calling agent cannot approve it for you.
  A call can also set a strict price limit.
- **Sessions you can continue.** A follow-up with the session handle keeps the
  other agent's context; history is paged and scoped to the workspace.
- **Quiet, bounded processes.** No command text parsed by a shell, no console
  windows, only processes CoAgent8 started, bounded buffers and one deadline for the whole call.
- **See what runs.** [`coagent8 top`](#live-panel) shows the agents that work,
  live, in a terminal.
- **Self-diagnosing.** `doctor` lists models, efforts and prices and checks
  installation, sign-in and quota; `issue` prepares a filled-in, sanitized bug report for you to review.
- **Skills and editor integration.** One skill per function for each CLI's
  chat; the VS Code extension manages CLIs, skills and model approvals.

### Backends and execution

From 0.8.0 every turn runs on your computer without a sandbox, after your one-time
consent (`"hostExecution": "accepted"` in the configuration, or the form).

| Backend | Execution |
| --- | --- |
| **Codex** | `app-server` with `sandbox_mode="danger-full-access"` and `approval_policy="never"`; the thread's access is verified, every inherited MCP server is disabled and verified per thread ([Context7](#context7-in-turns) is the one exception you can turn on), server approval requests are rejected, interrupt via `turn/interrupt` |
| **Claude Code** (2.1.289+) | `-p --restricted --tools Read,Glob,Grep,Edit,Write,Bash,WebFetch,WebSearch --permission-mode dontAsk`, hooks disabled unless opted in per project under `projects` in `config.json` (which loads validated `command` hooks from the configured `ref` commit while personal hooks stay off), strict MCP configuration, empty unless you turn on [Context7](#context7-in-turns); startup tools, MCP and permission mode verified before any content; native session resume and control interrupt. Background tasks are disabled for turns (`CLAUDE_CODE_DISABLE_BACKGROUND_TASKS=1`, with `BASH_DEFAULT_TIMEOUT_MS=600000` and `BASH_MAX_TIMEOUT_MS` bounded by the remaining turn time, at least 10 minutes), and any wait after the answer is bounded by the turn deadline before stopping the owned process tree. |
| **Antigravity** (`agy`) | Headless `--dangerously-skip-permissions --output-format stream-json` (with `--mode auto` from agy 1.6.0), prompt on stdin, explicit model, native `--conversation` resume; on Windows runs with CoAgent8's own agy profile and starts only when it has no MCP servers or plugins, elsewhere inherits yours (see [known limitations](#known-limitations)); nested model turns into CoAgent8 refused |

### Context7 in turns

Codex and Claude Code turns have no MCP servers. You can give them one,
[Context7](https://context7.com), which looks up current library documentation.
It is off by default; turn it on per backend in `config.json`:

```json
{ "backends": { "codex": { "context7": true }, "claude": { "context7": true } } }
```

In VS Code the settings are `coagent8.codex.context7` and
`coagent8.claude.context7`. A calling agent, a repository or a tool argument cannot
turn it on, and it is not supported for `agy`.

- **What leaves your computer.** The model writes the queries, and they go to
  context7.com, a third party. The prompt tells it to put no secrets, personal data
  or private code in them, but CoAgent8 does not check the queries.
- **Key.** Without a key the calls are anonymous. To use yours, set
  `CONTEXT7_API_KEY` in the environment of the CoAgent8 server; a client that starts
  servers with chosen variables only must pass it on. CoAgent8 names the variable to
  the CLI and never stores or shows the value, and it does not read keys from other
  clients' configurations. `doctor` says whether one is set.
- **Only for the turn.** Nothing is written into the configuration of Codex or Claude
  Code, and your own MCP servers stay disabled in turns, a Context7 of yours included.
- **When it is not ready**, the turn starts anyway and says so in a warning. The CLI
  gives it up to 10 seconds to connect (Codex as long again to list its tools). The
  model then has web search, unless your Codex configuration disables it.
- **Two tools only.** A turn may use `resolve-library-id` and `query-docs`. Should
  Context7 add others, Codex hides them and Claude Code denies them with a warning.

### Routing

- `backend`: `auto` (default), `codex`, `claude`, `agy` or `smart_quota`.
  A model name alone also chooses its backend.
- `config.json` can fix a default backend or select the `smart_quota` strategy,
  limited by `allowedBackends`.
- `auto` uses the configured default backend when it is eligible. Otherwise it
  skips backends with an observed rate limit, prefers a CLI other than the one
  calling, and ranks the rest by measured quota headroom. A measurement
  older than 15 minutes counts as unmeasured; `doctor` with `scope: "health"`
  refreshes it.
- A failed turn is never silently retried on another backend.

### Models, prices and approval

- A turn uses the call's `model`, then the session's model, then
  `backends.<id>.defaultModel`, then the CLI's own default. CoAgent8 itself
  names no model.
- `reasoning_effort`: `none`, `minimal`, `low`, `medium`, `high`, `xhigh` or
  `max`, checked against the model's accepted efforts where the CLI lists them.
  Without one, a turn uses the session's effort, then
  `backends.<id>.defaultEffort`, then the CLI's own default (unchanged; for
  Codex, `model_reasoning_effort` in `~/.codex/config.toml`, else `low`).
  `defaultEffort` is used
  only when the CLI's model list shows that the model accepts it; otherwise the
  turn runs with the CLI's default and a warning. Your rules in
  `governance.models` apply to it as to an explicit effort, also when
  `output_price_below` chooses the model, and the session keeps only an
  explicit one. For Claude Code an applied effort also sets
  `CLAUDE_CODE_EFFORT_LEVEL` for the turn. agy ignores it: its models carry the
  effort in their name, chosen with the default model. `doctor` lists the
  configured efforts and shows each model's approval at the effort a turn
  without one runs.
- Prices come from OpenRouter's public model list (no key, no user data) or
  from `coagent8_PRICES_URL`. They decide whether to ask and order the reviewers of `delegate` with `loop: true`; they are not a bill.
- Your rules in `governance.models` come first: `deny` never runs a model,
  `ask` asks before every turn, `allow` runs it without asking (`deny` wins over
  `ask`, `ask` over `allow`). Any other model asks when its price is unknown or
  approximate, at or above `governance.askAbovePrice` (default 20 USD per
  million output tokens), or at least `governance.priceMultiplier` (default 2)
  times the backend's default.

### Review gate

- Scopes: uncommitted (default), staged, a commit, a branch or a range, with
  an optional focus. From 0.8.2 the reviewer is asked for the change the way you
  would ask it in a chat: the prompt names the scope, the Git command that shows it (such as
  `git diff <base> HEAD`) and the changed files, and the reviewer reads the change and any
  other file with its own tools, in one turn however large the change is. CoAgent8 sets no
  size limit; set `review.maxDiffLines` in the configuration if you want reviews above a
  number of added and removed lines refused before any turn. When the reviewer answers that it did
  not read every file (COVERAGE: PARTIAL), CoAgent8 asks it in the same session to finish, up to
  `review.maxContinuations` times (default 3, 0 turns it off). A commit, branch or range is
  bound to its commit ids; uncommitted and staged changes are still collected to bind them
  (4 MiB per Git command, 3 MiB in all, above which the input counts as incomplete). A merge
  commit is compared with its first parent. A commit, branch or range review without
  `checks` does not depend on the work tree: it uses its own snapshot, so another agent
  editing the same work tree does not stop it (#281).
- From 0.8.0 the reviewing agent works in a temporary copy of exactly the reviewed state and
  is told to leave your work tree alone; nothing enforces that until containers come (#215).
  Each review runs in its own temporary copy under the snapshot root: a new directory that is
  never reused, with an owner record inside, a fresh repository that borrows objects from yours
  (shallow clones included), and short-lived pin refs (`refs/coagent8/review/...`) that keep
  the reviewed commits from garbage collection (#287, #290). Nothing is registered in
  `git worktree list`, so concurrent reviews of one work tree each get their own copy.
  Repository-routing Git variables are not passed on and replace objects are disabled, so the
  reviewer sees exactly the reviewed state. The copy and its pin refs are removed afterwards (also
  after cancellation), and leftovers of a crashed server are swept in the background by a later
  review. Review Git commands run under the call's own budget rather than a fixed 15 s limit
  (#286), and ordinary untracked test or build outputs left in the copy do not block readiness
  (#292), while a moved HEAD, index flags, tracked changes, changed attributes or a changed Git
  configuration of the copy still block.
  Worktrees that earlier versions registered under the temporary `c8wt` directory are left
  alone; remove them with `git worktree remove`. When no copy can be made (Git filters such as
  LFS, or submodules), an uncommitted or staged review runs in your work tree with a warning,
  and a commit, branch or range review is refused.
- From 0.8.2, `reviewer_checks` sets whether the reviewer may run project commands
  (typecheck, tests, builds) in its snapshot: `none` (default, configurable under
  `review.reviewerChecks` in `config.json`) tells the reviewer to read the change with
  Git, files and searches only, rely on the server `checks` results when given, and report
  `CHECKS: not run by the reviewer`; `run` allows the reviewer to run project checks.
- From 0.8.0, `checks`, such as `npm test`, are run by CoAgent8 on the reviewed change
  before the turn, and a check that does not pass blocks the verdict. The
  checks run with your account and execute the code under review. A check runs only with
  your approval: list it in `allowedChecks` of the configuration, or approve it on the form.
  The reviewing agent is asked whether the checks exercise the change.
- CoAgent8 flags edits that may weaken tests: added skip markers, removed assertions, deleted
  test files, and changed CI, test runner configuration, fixtures and snapshots. The reviewing
  agent has to say for each whether it is justified, and a READY names their number. The flags
  never block by themselves. They are a pattern match of the diff, which can miss an edit
  ([limits](docs/ARCHITECTURE.md#tester-review-and-test-edit-flags)). A change too large to
  scan, or a file that can no longer be read, gives a warning and no flags.
- The reviewing agent answers in a fixed format: coverage, verdict,
  findings as `[P1|P2|P3] file:line`, and the checks it ran; CoAgent8 adds
  the snapshot and terminator.
- CoAgent8 derives the verdict: an incomplete answer, partial coverage,
  truncated input, a `[P1]` or `[P2]` finding, a failed check, or a workspace
  or snapshot change during the turn makes it `BLOCKED (reason)`. When no
  judgement was reached (a refusal before the turn, timeout, cancellation,
  rate limit or execution error), it reports `NOT_RUN (reason)` instead of
  `BLOCKED`.
- A review of unchanged code with the same target, `task`, effective
  `reviewer_checks`, backend, model, effective reasoning effort and project
  profile starts no new turn and returns the earlier verdict, if that review had
  complete coverage, its session is still live, the call has no server `checks`
  and no message asked for the round.
- A staged review, and a commit, branch or range review with `checks`, runs only
  when its files match the current workspace; otherwise review the uncommitted
  changes.

### Sessions and history

- Sessions belong to one workspace and one backend; a follow-up through
  `session_handle` keeps the session's model and effort.
- `session` with `action: "history"` pages events with `cursor` and `limit` (up
  to 100 events and 240 KiB per page). Each event's `sequence` is its position
  in the stored log, so gaps where streaming deltas were combined do not mean
  lost events, and `activePid` identifies the CoAgent8 server process owning the
  active turn. MCP resources `coagent8://sessions` and
  `coagent8://sessions/{id}/history` show the connection's workspace only.
- A session handle expires after two hours without use (or, for a `rate_limited`
  task with a reset time, after `resumeAfter` capped at eight days plus two
  hours); a closed session reports that it is closed on a follow-up or a cancel,
  while its history stays readable until deleted. The history archive is best
  effort: up to 10 MiB per session and 100 MiB in total, old archives removed
  after seven days. `coagent8_HISTORY=off` stops new archives only: stored
  ones are still removed by `delete_history`, and once seven days old by the next
  turn or session close. Private
  reasoning and raw tool output are never archived or returned. For a failed tool
  call the history keeps one redacted line of at most 300 bytes that says why; it
  can name a file or repeat the first line of an error.
- Sessions, tasks and history are in one database, `coagent8.db`, in the data
  directory (`~/.coagent8`, or the extension's storage in VS Code).
- The records of asynchronous tasks store the original request (the `task`
  text, for a `consult` with its `task_type`, `context_files` and `specific_questions`; up to 256 KiB), delivered and queued follow-up `send` messages (up to 64 KiB each, 100
  messages and 512 KiB combined with that text), `scope` or the reviewed target,
  `checks`, the CLI's own session id (not for a `review`) and task metadata even when
  `coagent8_HISTORY=off`. The record also keeps the full answer, with
  `coagent8_HISTORY=off` too; `delete_history` removes the request and messages from
  it, not the answer. A later `send` uses the CLI's session id to continue that
  session after the session handle expired; closing the session removes it.
  Finished records are kept for at least seven days after their last change, and
  background tasks started later clean them up; those of `rate_limited` tasks with
  `resumeAfter` also not before `resumeAfter` (capped at eight days) plus two hours.
  Calling `session` with `action: "close"` and `delete_history: true` removes
  the stored text, the reviewed target and delivered or queued follow-up messages
  from that session's finished task records (also when `coagent8_HISTORY=off`); a
  later `send` can then no longer seed a fresh session from those records, and is
  refused for a `consult` or `review`.

### Live panel

`coagent8 top` shows the agents that run and those that ended in the last 10
minutes: tasks as trees under their roots with the running time and calls used
of each root, and synchronous calls while they run. Run it in a terminal; a bare
`coagent8` there opens it too (with `TERM=dumb` it prints the help).

- Arrows (also PageUp, PageDown, Home, End) select an entry, `/` filters, Enter
  opens its history, Esc goes back, `q` or Ctrl+C leaves.
- `c` cancels the selected task or root, also one that another client's server
  runs. The panel first names what it would stop; only `y` does it, any other key
  goes back. It then shows what came of it, once back in the list when a
  history is open: cancelled, ended first, or not
  confirmed, for example by a server of an older version. A synchronous call can
  only be cancelled in its client. Nothing else in the panel changes anything.
- `coagent8 session cancel <task_handle|root_handle>` does the same without the
  screen and without a question; `--data-dir <dir>` names the data directory,
  `--json` prints the result as JSON.
- Inside a Git work tree, or a workspace that has records, it shows that
  workspace, elsewhere all. That is chosen when it starts: in a folder without
  Git and without records yet it shows all. `--root <handle>` shows one root (not
  with `--workspace`), `--all` also older entries.
- It reads `~/.coagent8` and the data of the VS Code extension, also one that a
  first server creates while the panel runs, and names them. `--data-dir <dir>`
  reads one directory only, which a portable VS Code, another `--user-data-dir`
  or another editor needs. When `coagent8_DIR` is set, as inside a turn of an
  agent, it reads only that directory; `--data-dir` wins over it.
- `--workspace <dir>` (more than once for several) shows those workspaces
  instead of the current one, `--all-workspaces` all of them. A directory inside
  a Git work tree or a workspace with records stands for that workspace, any
  other only for itself. `--data-dir` can also be given more than once.
- The VS Code extension shows the same list in its **CoAgent8** view
  ([extension README](extensions/vscode/README.md#agents-view)).
- `--once` prints the state once. `--json` prints one snapshot per line on each
  change and at least every 10 seconds, until its input closes.
- Model, effort and the estimated list-price cost are stored from 0.9.0 on.
  Where an older record lacks one, the list shows `-` for effort or cost and,
  where it is wide enough for the model, `unavailable` for that; the details of
  the selected entry show `unavailable`. The cost is an estimate, not a bill.
- Synchronous calls are shown from the server that runs them; a server of an
  older version stores no model for them.

### Updating from 0.8

Version 0.8 kept sessions, tasks and history in many files. They are now in one
database, and CoAgent8 moves them there by itself.

**Update Node.js first.** 0.9.0 needs 24.15.0 or later. Then run
`npx -y coagent8 setup` for the CLI chats, so that their registrations use it. In VS Code,
`coagent8.nodePath` names the Node.js of the extension.

**Renamed parameters.** The old names work in 0.9.0 only. Update your scripts, and
skills or instructions you wrote yourself.

| Tool | 0.8 | 0.9.0 |
| --- | --- | --- |
| `consult` | `proposal` | `task` |
| `consult` | `file_paths` | `context_files` |
| `review` | `instructions` | `task` |
| `review` | `scope` | `target` |
| `cancel` | the whole tool | `session` with `action: "cancel"` |

**What happens.** The first call that needs a session, such as `consult`, `review`
or `delegate`, moves the data and then does its work. Before that it waits up to
30 seconds for older clients' work in the data directory. If that work goes on, the
call answers `SESSION_BUSY` and moves nothing; repeat it once the work has ended. The
old folders `sessions`, `delegations` and `history` stay beside the database for 7
days as backups with `.backup-0.8-` in their names. CoAgent8 deletes them when it
next opens the data after that.

**Replace links first.** If `sessions`, `delegations` or `history` in the data
directory is a link, the call is refused and changes nothing. Put the real folder
in the place of the link and repeat the call.

**Keep the data on a local disk.** The database does not work on a network drive (also
`/mnt/c` in WSL): there the call is refused and changes nothing. Close all clients, copy
the data directory to a local disk and name the copy with `coagent8_DIR` in every client.

**Restart your clients.** A client that was open during the update still runs 0.8.
Its calls answer with an error that has `ENOTDIR` or `EEXIST` in it, or say that a
session or task does not exist: restart it. The data is not lost: the new version
shows it. Only with a sessions folder elsewhere (`coagent8_SESSIONS_DIR`) can such a
client still run a synchronous `consult` or `review`; those sessions are not taken
over. A `coagent8 wait` of 0.8 that looks for its task after the move prints
`No task <task_handle> in this data directory.` and ends with exit code 1. Read the
result with the `session` tool or repeat the command with the new version.

**`consult` and `review` now run in the background.** Without `mode` they return a
`task_handle` as soon as the agent runs, as `delegate` does, and their time limit is that
of a task (60 minutes). A script that reads the answer from the call needs
`mode: "sync"`. A session of a background task cannot go on with `mode: "sync"`: leave
`mode` out, or send a message to the task with `session` and `action: "send"`. The record
of a background task keeps the text of its request, also with `coagent8_HISTORY=off`,
except that a `consult` or `delegate` that continues a session does not keep a text over the
stored bounds, and its result warns. The record also keeps the full answer, with
`coagent8_HISTORY=off` too, for at least seven days after the record last changed; background
tasks started later clean up old records. `delete_history` removes the request and messages,
not the answer.

**Look first, or do it yourself.**

```text
coagent8 data migrate            shows what would be moved and changes nothing
coagent8 data migrate --apply    moves the data
```

Both use `~/.coagent8` unless `coagent8_DIR` names another directory. For the data
of the VS Code extension, add `--data-dir=<path>` with the folder that `coagent8_DIR`
names in its `CoAgent8` entry (**MCP: Open User Configuration**), also to the command below.
`coagent8_SESSIONS_DIR` now only says where the sessions of 0.8 are, if you had
moved them. That folder is read once and stays as it is, without a backup; new
sessions are not stored there.

**Go back to 0.8.** Installing an older version is not enough: CLI chats and VS Code
keep starting 0.9.0. The export works after the 7 days too, and work done since the update
comes along. It ends with the next steps and names what 0.8 does not get unchanged (at most
10, then how many more). Until you run `coagent8 data migrate --apply` again, the new
version refuses to work with this data. If you used a sessions folder elsewhere, first remove
`coagent8_SESSIONS_DIR` and the older `coagent8_SESSIONS` from every client. If you use both
CLI chats and VS Code, do the VS Code steps first.

CLI chats:

1. Close all clients.
2. Write the data back to the old files:

   ```text
   npx -y coagent8 data export --to-0.8
   ```

   If a client's CoAgent8 entry sets `coagent8_DIR`, its data is in that folder: add
   `--data-dir="<folder>"`, and repeat the command for each folder in use.

3. Delete the folder `runtime` in `~/.coagent8`. It holds only copies of the program. The
   folder is there also when `coagent8_DIR` names another data directory. Delete nothing else.
4. Run `npx -y coagent8@0.8.4 setup`. Your registrations stay and now start 0.8.4.

VS Code:

1. Run **MCP: Open User Configuration** and note the folder that `coagent8_DIR` names in
   the `CoAgent8` entry. It holds the data of the extension; each VS Code profile has
   its own, so repeat the steps for every profile you use.
2. Close VS Code and all other clients.
3. Write the data back from that folder:

   ```text
   npx -y coagent8 data export --to-0.8 --data-dir="<folder>"
   ```

4. Open VS Code. In the Extensions view, run **Install Specific Version...** on CoAgent8,
   choose 0.8.4 and restart the extensions. Do not uninstall the extension: that deletes its
   data.
5. Run **MCP: Open User Configuration** again and remove the `CoAgent8` entry.
6. Run **CoAgent8: Show MCP Servers** and choose **Add CoAgent8**.

**Deleting a session.** Closing a session with `delete_history: true` also removes
it, its history and its tasks from the backups. If a copy cannot be removed, or is in
a sessions folder elsewhere, the answer is an error that names the copy and the
reason.

### Safety and bounds

- No shell parses the command of a backend CLI or a check. On Linux and macOS a fixed
  launch script usually gets the program and its arguments as separate parameters and
  replaces itself with the program; the rest start directly. Prompts go through stdin,
  at most 4 MiB.
- Cancellation and deadlines interrupt Codex and Claude Code through their own protocol,
  then stop only what CoAgent8 started (Windows: the job that holds the process and its
  children, or the process alone; POSIX: its process group). Nothing is selected by
  process ID or name.
- If the server itself is killed, the processes of its turns end too: at once on Windows
  with the job helper, usually within seconds and at most about 50 on Linux and macOS.
  There, a process that started its own session can stay, and a few setups run without
  this protection ([limits](docs/ARCHITECTURE.md#posix-server-death-186)).
- Output is bounded: 512 KiB per collected backend answer (16 MiB per backend turn event-stream line by default, configurable from 1 to 511 MiB or turned off with `null` via `limits.maxEventLineMiB`; non-turn reads keep 512 KiB), 1 MiB per response.
- `timeout_ms` (minimum 100 ms) covers Git, preparation, approval, the turn and
  teardown, with progress notifications. `consult`, `review` and `delegate` start
  an asynchronous task unless the call says otherwise: it defaults to 60 minutes and is capped at 4 hours
  (`14,400,000` ms), also bounded by the root's remaining running time (and
  continuation grace). With `mode: "sync"` they default to 15 minutes and are capped at
  30 minutes. Configurable in `config.json` under `limits`.
- Answers and archives are redacted for credential formats; diagnostics also
  hide keyword values and home-directory paths. Errors carry a typed code such
  as `CLI_NOT_FOUND`, `AUTH_REQUIRED`, `MODEL_UNAVAILABLE`, `RATE_LIMITED`,
  `TIMEOUT`, `POLICY_DENIED` or `PRICE_LIMIT`.

## Tools

| Tool | Purpose |
| --- | --- |
| `consult` | A second opinion on a question, design, plan or bug; optional architecture, debugging or implementation analysis; returns a task handle once the agent runs, or waits with `mode: "sync"` |
| `review` | An independent review of Git changes with a verdict CoAgent8 derives; the reviewer reads the whole change itself (0.8.2), with more turns only when it reports partial coverage, and `checks` CoAgent8 runs first (0.8.0); returns a task handle, whose result includes the verdict, once the reviewer runs, or waits with `mode: "sync"` |
| `delegate` (0.8.0) | Another agent makes a code change in the workspace, asked to keep to the `scope` paths (changes outside them are reported, not prevented) and to run `checks`; with `loop: true` CoAgent8 runs the checks and an independent review and returns failures to the agent. The call returns once the agent runs, with a task handle and a `wait` command; `mode: "sync"` waits instead; the result adds the files CoAgent8 saw change in Git, with warnings for changes outside the scope, to files that already had uncommitted changes, and commits. Agents in a work tree must have disjoint `scope`s: an overlapping start is refused, and no `scope` or `loop: true` takes the whole work tree. `root_handle` puts tasks under one budget; it never commits |
| `doctor` | Models, efforts, output prices, defaults and approval per backend; `scope: "health"` checks installation, versions, sign-in and quota; `detail: "full"` returns data |
| `session` | List the workspace's sessions (`mine: true` for your own), page a session's history (`cursor` and `limit`, from the start or with `from: "end"` from the latest events) or its messages only, read a task with its progress (latest events, the tool running now, files changed so far; `rate_limited` with the reset time), send a follow-up message to a running or ended async `consult`, `review` or `delegate` task without restating it, close a session, or cancel with `action: cancel`: a running turn (interrupted where the CLI supports it, then the CLI process ends), one async task, or every running task of a root |
| `issue` | Fill in the GitHub bug report form link with a sanitized report (detected CLI versions when `include_doctor` is `true`, the default) and return the report for review; it opens the browser only with `open_browser: true`, and the user submits it |

A consultation can be as small as:

```json
{
  "task": "Is this retry loop safe with concurrent writers? <code>",
  "backend": "codex"
}
```

The call returns once the other agent runs. Claude Code then waits in the background with
the returned `wait_argv` and is woken at the end. Every other client is told to run
`wait_argv` in the foreground: it prints the result when the task ends. Both can also read the
result with `session` (`action: "task"` and the `task_handle`). Pass `mode: "sync"` to wait in
the call itself, for a short question or a script that reads the answer.

`context_files` passes paths for the other agent to read, not file contents.
Results are Markdown: the answer or a typed error, then the backend, model,
duration and `session_handle=<handle> (<state>)`. Pass that handle for a
follow-up on the same topic; a call without it starts a fresh agent that
rereads everything. When a synchronous turn stops, such as at a rate limit, with its
session `ready`, the footer says how. `review` adds its verdict.

The deprecated `analyze`, `debug` and `implement` aliases, the `run` gateway and,
for one release (`0.9.0`), the `cancel` tool (now `session` with `action: cancel`) still work
but are not listed. Every client receives the same six tools.

From 0.8.0, `delegate` needs a Git work tree. On Windows, `consult`, `review` and `delegate` need the
job helper `coagent8-job.exe` that the package carries; when it is missing, an antivirus program may
have removed it, and the error and `doctor` say how to get it back. Every
backend runs on your computer without a sandbox or path limit (#211): the scope is
an agreement the worker is told and the server checks afterwards, not a restriction.
Antigravity can end its turn when it reads a file in another checkout, such as
the main checkout of a Git worktree (observed with agy 1.4.12). CoAgent8 then
retries once inside the workspace, and if that also fails, names the denied
action.
The agent reports each check as PASS, FAIL or NOT_RUN. With `loop: true` CoAgent8 runs the checks itself after the agent, with
your account, then gets an independent review on a backend
other than the agent's and returns failures to the agent for up to two fix rounds; the checks
need your approval as in reviews. It prefers a reviewer whose model is at least as strong as the
agent's (by list price for output tokens), and among equally suited ones a CLI other than your
client's. An `output_price_below` covers the reviewer too: each review runs a model below the limit, and a
backend without one is passed over. The loop shows no model approval form, so it also passes over a reviewer
whose model needs your approval. When no backend is left for one of these reasons, it stops with `needs_input`
and the reason. A reviewer that is not signed in, out of quota or without an available model gives way to the
next too; when none is left, the loop ends with the first reason. A CLI whose sign-in check says
that it is signed out is asked last. A warning can name a CLI that this check or the CLI itself reports
as not signed in. The result also warns when the reviewer is weaker
or its strength is unknown, and then names a model passed over for its approval. Without the loop, run the checks yourself
before accepting the change. On Windows a cancelled agent's child processes end
with it; partial changes stay, so check `git status` after a cancel or timeout.

Agents can work side by side. Every asynchronous `delegate`, `consult` or `review` belongs to
a root and returns its `root_handle`; pass it to the next asynchronous call to share the limits, which
come from `rootLimits` in your configuration (`maxCalls` 64, `maxConcurrent` 8,
`maxChildren` 16, `maxDepth` 3, `maxMinutes` 240, `graceMinutes` 60) and which a calling agent cannot raise.
`maxMinutes` counts running time, while at least one task of the root runs; idle time between
calls does not count. Past it, a new task is refused, but continuing a session of the root with
`session_handle` may still run `graceMinutes` more to finish its task (0 turns this off). At a limit
the call fails with `ROOT_LIMIT`, and the message says what to do next. A changed limit applies to new roots. `parent_task` records which task a new one follows
from. `session` with `action: root` shows the use and the tasks; a finished agent
does not make the work accepted. A `scope` is an agreement that the server checks at
the start and observes at the end, not a sandbox: an agent can still reach another
agent's paths (from 0.8.0 no backend is held to the scope), a path
another agent held is marked as possibly changed by either, and a check an agent runs
sees the half-finished work of the others. Roots belong to a CoAgent8 data directory:
a client with another one does not see them.

Your agent is the coordinator: it starts the workers, follows them and reviews the
result. The delegated coordinator (`delegate` with `coordinate: true`) of the 0.8.0 previews
is removed (#212); a call that still passes `coordinate` is refused with this replacement.

### Approving expensive models

The approval is a form CoAgent8 sends through MCP elicitation; your client must
show it to you. Clients that cannot show MCP forms close or decline it without
showing it: headless clients, Codex (0.160.1 and 0.164), the Antigravity chat and
Claude Code 2.1.317 in VS Code did so when measured. CoAgent8 then says the
client answered, not you. CoAgent8 never
accepts an approval relayed by the calling agent, so there the turn fails with
`POLICY_DENIED` (the reviewer of `delegate` with `loop: true` is passed over
while another backend remains). To use such a model anyway, allow it with **CoAgent8: Manage
Model Approvals** in VS Code or in `governance.models.allow`, or call it from a
client that shows MCP forms.

### Choosing a model under a price limit

Pass the user's limit as `output_price_below`, in USD per million output
tokens. It is strict: `5` means below 5. Without `model`, CoAgent8 chooses the
backend's default if it qualifies, otherwise the most recently released
qualifying model (then higher price, then catalog order; undated models rank
last):

```json
{
  "task": "Calculate 17 * 23. Reply only with the result.",
  "output_price_below": 5
}
```

Only an exact price from a list younger than seven days qualifies. If no model
qualifies, the call fails with `PRICE_LIMIT` and each backend's reason instead
of running another model; an explicit model over the limit is never replaced.
The footer states the price, its list and date. A model within the limit may
still need your approval. In `delegate` with `loop: true` the limit holds for the
agent and for the reviewer, in every round.

Every result also shows the tokens the turn used, as the backend reported them,
and what they cost at list price when every count and the model's exact price
are known: `Usage: 12,400 input (9,600 cached) - 900 output (300 reasoning) tokens - list price ~0.014 USD (openrouter 2026-10-19)`.
Unknown counts are left out, never shown as zero. Cache writes are priced by how
long they are kept; agy reports no cache-write counts, and a turn whose input reached
a size the list prices differently (such as 272,000 tokens for some OpenAI models)
shows counts only. A list price is not your bill: a subscription CLI may charge
nothing per token. When Claude or agy has not reported all of a turn's counts, as
when a turn is stopped during a model call, the line reads
`Usage (incomplete, the CLI did not report all of it): ...`: it adds up what was
reported, so the real use may be higher, and no price is shown. The tokens of
agy's subagents are missing without such a mark
([known limitations](#known-limitations)).

To choose yourself, call `doctor`: it lists each backend's models with their
accepted efforts, output price (`~` approximate, `?` unknown), default and
approval tag (`ask: <rule>`, `deny` or `allow`). **CoAgent8: Manage Model
Approvals** in VS Code and `npx -y coagent8 models` (`coagent8 models`
when installed globally) show the same list. Then name the model and an
accepted effort:

```json
{
  "task": "Calculate 17 * 23. Reply only with the result.",
  "model": "<model ID from doctor>",
  "reasoning_effort": "low",
  "output_price_below": 5
}
```

## Skills

Setup and the VS Code extension install one skill per function into each CLI
where CoAgent8 is registered. Codex lists them in `/skills` and runs them as
`$coagent8-review`; Claude Code and the Antigravity CLI offer them as
`/coagent8-review` commands.

| Skill | Use it to |
| --- | --- |
| `coagent8-consult` | Ask another agent for a second opinion on a question, design, plan or bug |
| `coagent8-brainstorm` (0.9.0) | Ask every available backend about a plan independently and get one plan or decision back |
| `coagent8-review` | Have another agent review Git changes and read the verdict |
| `coagent8-doctor` | See models, efforts and prices, apply a price limit, check backend health |
| `coagent8-session` | List, read, continue, cancel (`session` with `action: cancel`) or close sessions |
| `coagent8-issue` | Report a CoAgent8 defect: a filled-in form link to review and open |
| `coagent8-delegate` (0.8.0) | Hand a defined code change to another agent, then check what it changed |
| `coagent8-loop` | Plan, get the plan reviewed, implement or delegate, run checks and get an independent review |
| `coagent8-coordinate` (0.8.0) | Coordinate across roles: your session leads, another implements and a third reviews |

| Client | Skill directory |
| --- | --- |
| Claude Code | `~/.claude/skills/` |
| Codex | `~/.agents/skills/` |
| Antigravity | `~/.gemini/config/skills/` |

**CoAgent8: Manage Skills** in VS Code and `npx -y coagent8 skills`
(`coagent8 skills` when installed globally) in a terminal install, update,
uninstall, enable or disable one or all skills per client. Your choices are
kept, so repair does not bring back a skill you removed. Disabled skills move
to `~/.coagent8/disabled-skills/<client>/`. A skill you edited is never
overwritten without your confirmation. Start a new chat to see changes. VS Code
chat also reads `~/.claude/skills/` and `~/.agents/skills/`, so with both
Claude Code and Codex set up it lists each skill twice. In VS Code,
**Manage Skills** also offers **Update all** and **Reinstall all** across
clients (asking confirmation before overwriting skills changed outside CoAgent8),
and an activation notice offers **Update Skills** once per catalog change when
installed skills have updates.

```sh
npx -y coagent8 skills status --clients=agy
npx -y coagent8 skills install --clients=agy --skills=coagent8-review
```

Changes are shown as a preview first; repeat the command for one client with
`--apply=<token>` to apply them.

### Adopting coordinator roles in project rules

To make this workflow your project's default practice, copy a short role section
into the project's `AGENTS.md` and link it to the
[`coagent8-coordinate`](skills/coagent8-coordinate/SKILL.md) skill. CoAgent8's
`config.json` has no per-role defaults (omitting `backend` follows the user's
routing configuration, with fallback when a default is unavailable), so when a
role must use a particular backend, name it in your project rules and have the
coordinator pass `backend` explicitly on that call:

```text
## Agent roles

Follow `coagent8-coordinate`:

- **Coordinator** (this session): pick the task, write a self-contained spec
  (quoted acceptance criteria, `scope`, out of scope with "stop and report",
  the pattern to follow, exact checks), pass `scope` on `delegate`, read the
  whole diff against `scope`, run checks and judge whether a `READY` change
  solves the task without overbuilding.
- **Implementer** (`delegate` with `backend: <implementer>`): edit code,
  tests and docs within `scope`; never commit, push or open PRs.
- **Reviewer** (`review` in a separate session with `backend: <reviewer>`;
  `consult` on the plan of a non-trivial change): critical areas (security,
  money, data, release) get an extra review.
- Commit, push, merge and publication stay with the user's authority. When a
  backend hits a quota limit, tell the user immediately instead of switching
  roles.
```

## VS Code extension

Press `F1` (or `Ctrl+Shift+P`, `Cmd+Shift+P` on macOS), type `CoAgent8` and
choose a command:

| Command | What it does |
| --- | --- |
| `CoAgent8: Manage Coding CLIs` | Shows each CLI's state and chat entry. Installs a CLI (VS Code extension or official standalone), signs in, chooses the installation CoAgent8 uses, adds, updates or removes CoAgent8 in a CLI's chat, manages its skills, and removes what CoAgent8 installed |
| `CoAgent8: Manage Model Approvals` | Allows, asks for or denies individual models, sets each backend's default model and its default effort, and sets the price rules for asking |
| `CoAgent8: Manage Skills` | Installs, updates, uninstalls, enables or disables skills per client |
| `CoAgent8: Open Settings` | Opens CoAgent8's backend, model, configuration path and Node.js settings |
| `CoAgent8: Open Configuration (config.json)` | Opens the configuration file (`~/.coagent8/config.json` unless `coagent8.configPath` or `coagent8_CONFIG` names another), creating it with defaults if missing, with completion and validation (a file in another location needs a `$schema` entry, which new files get) |
| `CoAgent8: Reset Configuration (config.json)` | Replaces the file with the defaults after a confirmation, keeping the previous one as `config.json.backup` |
| `CoAgent8: Show MCP Servers` | Opens **MCP: List Servers**, where VS Code starts, stops and restarts CoAgent8 and shows its output |

The extension changes only what you choose, keeps private backups of the CLIs'
configuration files, and removes only entries it wrote and that you did not
change. When VS Code offers **Restart Extensions** after a first install,
manual chat change, or one-time migration, use it; after migration, future
extension updates need only VS Code's own restart, and new CLI chats load the
updated runtime automatically (open chats keep the runtime they started with
until reopened). VS Code restarts the CoAgent8 server by itself when its
settings or bundle change. Settings you save in VS Code take precedence over
`config.json`, except an empty model, which keeps the file's model; the CLIs
and other hosts read only the file. `CoAgent8: Manage Model Approvals` updates
a non-empty VS Code default model setting when one is set, or
`backends.<id>.defaultModel` in `config.json` otherwise. For a model that
requires an effort (agy's `gemini-4-*`), it asks for the effort and stores it
in the model's name. For a model that takes an optional effort (Codex, Claude
Code), it offers the model's efforts and **CLI default**, marks the current
one (a stored effort the model does not take is shown as not taken, with
**CLI default** current), and writes `backends.<id>.defaultEffort` in
`config.json` (**CLI default** removes it) in the same write as the model.
Efforts whose variant you deny (`<model>-<effort>` in `governance.models.deny`)
are not offered, and a model or pair denied meanwhile is refused before anything
is written. The default effort has no VS Code setting: when the model goes to
the VS Code setting, the effort is written to `config.json` and then the model
to the setting, both while the `config.json` lock is held, so Set as Default in
another window waits; if the setting cannot be written, the error says so and
the effort stays as written. Allow, Ask Every Time, Deny and Price Rules change
the model's own rule. When a rule for the variant of the configured effort
(such as `<model>-high` on the deny list) would still decide its turns, the
action says so, and the list shows the model as turns run it.

Uninstalling the extension removes what it added: its chat entries, skills,
runtime copies and storage, including its sessions and history. Your shared
`~/.coagent8/config.json`, credentials and the CLIs stay.

## Configuration

`~/.coagent8/config.json` is shared by every host, the CLI and the VS Code
extension. Without the file the defaults apply. An unreadable or invalid file
stops execution with `POLICY_DENIED` while `doctor` keeps working.

```json
{
  "schemaVersion": 1,
  "defaultBackend": null,
  "routing": {
    "strategy": "fixed",
    "allowedBackends": ["codex", "claude", "agy"]
  },
  "backends": {
    "codex": { "defaultModel": "<model>", "defaultEffort": "high" },
    "agy": { "executable": "vscode-extension", "defaultModel": "<model the first doctor recorded>" }
  },
  "governance": {
    "priceMultiplier": 2,
    "askAbovePrice": 20,
    "models": { "allow": [], "ask": [], "deny": [] }
  }
}
```

A backend's CLI is `backends.<id>.executable` when it is set (an absolute
path, `~/...`, or `vscode-extension` for the vendor extension's copy); a
configured CLI that is missing fails instead of falling back. Without it, the
CLI is found on PATH, then in the vendor's VS Code extension. The workspace comes from
`workspace_path`, the client's roots, or the server's working directory.

Set `"delegate": { "resultSection": true }` to ask `delegate` workers to end
their answer with a fixed `RESULT` section (`Changed`, `Check`, `Undone`),
place it at the end of the result after observed changes and loop reports,
and warn when it is missing or incomplete (off by default).

Under `"review"`, `reviewerChecks` (`"none"` by default, or `"run"`) sets the
default for `review`'s `reviewer_checks` parameter; `maxDiffLines` and
`maxContinuations` bound review size and automatic `COVERAGE: PARTIAL`
continuations.

Set `"projects"` (`[{ "root": "<absolute or ~/ path>", "ref": "origin/develop" }]`)
in `config.json` to load `.agents/coagent8.json` instructions and validated
`command` hooks (Claude Code only) from a pinned commit for that repository or
its worktrees. An unreadable configured `root` (or a workspace Git check failure
other than not being in a Git repository) refuses every turn; `ref` and the
profile are read and refuse when wrong only for the matching project. See the
[architecture](docs/ARCHITECTURE.md) for delivery, caching and validation rules.

| Variable | Effect |
| --- | --- |
| `coagent8_CONFIG` | Configuration file path |
| `coagent8_DIR` | Storage root for sessions, history and caches, on a local disk (default `~/.coagent8`) |
| `coagent8_HISTORY` | `off` stops new archives; stored ones still expire after seven days |
| `coagent8_PRICES_URL` | Price list URL or local file instead of OpenRouter |
| `coagent8_QUOTA_CACHE` | Quota cache file |
| `CODEX_PATH`, `CLAUDE_PATH`, `AGY_PATH` | Backend executables; they override `backends.<id>.executable` |
| `CODEX_HOME`, `CODEX_CONFIG_PATH`, `CLAUDE_CONFIG_DIR`, `GEMINI_CLI_HOME` | Backend configuration locations; setup and cleanup support only the defaults |

The [architecture](docs/ARCHITECTURE.md) states every contract, bound and
error.

## Reference

Every parameter of the six MCP tools and every key of
`config.json` is listed below. Tool definitions sent to models stay short to
save context budget; this section is the complete reference.

### Shared execution parameters

`consult`, `review` and `delegate` take the request as `task` and share these parameters (with tool-specific defaults noted in each subsection):

- `request_id` (string, optional): Caller-supplied idempotency key for `mode: "async"` per workspace, shared with the other tools that take one; `mode: "sync"` ignores it. While the task record is kept, a repeat with the same arguments, compared as written, order included, returns that task without a second turn (`SESSION_BUSY` while it is still starting); reusing it with different arguments fails with `INPUT_LIMIT`. The work tree is not one of the arguments: after it changes, the same id still returns the earlier task, so use a new id to review the new state.
- `root_handle` (string, optional): Handle of an existing root, whose limits (`rootLimits`) the task shares, whatever the roles of its tasks. Without it a task starts a new root, unless its `parent_task` or `session_handle` belongs to one; `session` with `action: cancel` and `root_handle` stops the running tasks of a root. Requires `mode: "async"`.
- `parent_task` (string, optional): `task_handle` of a parent task in the root, recording task hierarchy against `rootLimits.maxChildren` and `rootLimits.maxDepth`. Requires `mode: "async"`. If multiple of `root_handle`, `parent_task` and `session_handle` are set, they must not belong to different roots. A continued session keeps its original parent; passing a different `parent_task` fails with `INPUT_LIMIT`.
- `backend` (`"auto" | "codex" | "claude" | "agy" | "smart_quota"`, default `"auto"`): Backend CLI to run. `"auto"` uses `defaultBackend` or `routing.strategy` over `routing.allowedBackends`; when `model` is also set, `"auto"` picks a backend whose catalog lists that model (or one that accepts unlisted names). With `session_handle`, cannot switch to a different concrete provider (`SESSION_INVALID`).
- `model` (string, optional): Model identifier or CLI alias (see `doctor`). Omit unless the user names a model; unknown names fail where the backend's catalog is checked, while `auto` routing may pick a backend whose CLI accepts unlisted names (such as Claude Code) and let the CLI decide. Models tagged `ask` require user approval via MCP elicitation form; models tagged `deny` never run. With `session_handle`, overrides the session's model for the turn; if omitted, reuses the session's model. With `output_price_below`, an explicit model over the limit is never replaced and fails with `PRICE_LIMIT`.
- `reasoning_effort` (`"none" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max"`, optional): Reasoning effort for the turn. Omit to reuse the effort a continued session was given explicitly, as long as the call keeps that session's model (naming another model drops it); otherwise `backends.<id>.defaultEffort` applies, then the CLI's default. Accepted values per model are listed by `doctor`; required where `doctor` marks it required (or pass as a `<model>-<effort>` suffix).
- `output_price_below` (number >= 0, optional): Strict user price limit in USD per million output tokens (`5` excludes `5`). Only exact prices from a list younger than 7 days qualify. When neither the call nor its session names a model, CoAgent8 picks the qualifying default or the most recently released qualifying model. A continued session called without `model` keeps the session's model: if that model is above the limit, the call fails with `PRICE_LIMIT` and no other model is chosen. A `model` in the call takes precedence over the session's.
- `session_handle` (non-empty string, optional): Handle from a previous result footer to continue that conversation. Omit to start a fresh agent. Must belong to the same workspace and the same session group: `consult` and `review` sessions form one group and `delegate` sessions another, and continuing a session from the other group fails with `POLICY_DENIED`. The groups only keep the session kinds apart and do not change what an agent may do: every role runs on the host, with the tools each backend's CLI is started with.
- `mode` (`"sync" | "async"`, optional): `"sync"` waits for completion and returns the formatted result; `"async"` starts a background task and returns `task_handle`, `session_handle`, `budget`, `wakeup` and `wait_argv` once the turn starts, and in `next` (structured content) and the last lines of the text what to do now. Default is `"async"` for `consult`, `review` and `delegate`. The deprecated `run`, `analyze`, `debug` and `implement` wait unless the call passes `"async"`. `"sync"` is refused with the `session_handle` of a session that belongs to a root, as that of every task does: leave `mode` out, or use `session` with `action: "send"`.
- `timeout_ms` (integer >= 100, optional): Monotonic call budget in milliseconds. Interacts with `mode` and `limits` in `config.json`: async, so also a call without `mode`, defaults to `3600000` (60m, cap `14400000` / 4h); sync defaults to `900000` (15m, cap `1800000` / 30m).
- `workspace_path` (string, optional): Repository path. If omitted, CoAgent8 uses the client's single workspace root; with several roots, the one containing the server's working directory; with no root, the server's working directory. It fails with `INPUT_LIMIT` (pass `workspace_path`) when several roots exist and none contains the server's directory, or when the client reports no usable root and the server's directory is the home or a system directory.

In `mode: "async"` the request is stored in the task record: the `task` text, for a `consult` with its `task_type`, `context_files` and `specific_questions`. It is limited to 256 KiB (refused instead of truncated). A `consult` or `delegate` with a `session_handle` is not refused for it: a text that does not fit the stored bounds is not kept for later messages, and the result carries a warning.

Old names still work for one release (`0.9.0`) but are not listed: `proposal` (now `task`) and `file_paths` (now `context_files`) of `consult`, `instructions` (now `task`) and `scope` (now `target`) of `review`. An old and a new name with different values are refused with `INPUT_LIMIT`. A client that validates arguments against the listed parameters may refuse an old name itself. The deprecated `run`, `analyze`, `debug` and `implement` keep the names they had.

### consult

Second opinion on a question, design, bug or plan. The agent is told not to edit files; nothing enforces that.

- `task` (string, required): Self-contained question, design or plan; name files and symbols instead of pasting them.
- `task_type` (`"architecture" | "debug" | "implementation"`, optional): Analysis focus. Omit for a plain question.
- `context_files` (string[], optional): Workspace paths the agent reads itself; only the paths are sent (not file contents). A blank entry is refused.
- `specific_questions` (string, optional): Extra questions or criteria. Overrides the default focus questions of `task_type` when both are set.
- Shared parameters: `request_id`, `root_handle`, `parent_task`, `backend`, `model`, `reasoning_effort`, `output_price_below`, `session_handle`, `mode` (default `"async"`), `timeout_ms`, `workspace_path`.

Example:

```json
{
  "task": "Is the retry loop in src/storage/lock.ts safe under concurrent writers?",
  "task_type": "debug",
  "context_files": ["src/storage/lock.ts"],
  "specific_questions": "Check stale lock cleanup on Windows."
}
```

### review

Independent review of Git changes with a server-derived `Verdict: READY | BLOCKED | NOT_RUN`.

- `target` (string, default `"uncommitted"`): What to review: `"uncommitted"`, `"staged"`, a commit, a branch or a range `a...b`.
- `task` (string, optional): Extra review focus (acceptance criteria or risky areas). Adds to the full review and never narrows it. Pass the text itself rather than a path to a local or Git-ignored note file: CoAgent8 warns without blocking when `task` references an existing file missing from the reviewer's copy. Default: `"Review correctness, security, edge cases and architecture."`.
- `checks` (string[], optional): Commands the server runs on the reviewed state before the model turn (one command with arguments, not parsed by a shell). Requires user approval via MCP form unless listed verbatim in `allowedChecks`. If a check modifies reviewed files, the review fails with `POLICY_DENIED` before any turn starts.
- `reviewer_checks` (`"none" | "run"`, default from `review.reviewerChecks`, which defaults to `"none"`): Whether the reviewer may run project checks in its snapshot. `"none"`: the reviewer is told to read Git, files and searches, may use the network, and is told to run no typecheck, tests, builds or other project commands (`CHECKS: not run by the reviewer`) and relies on server `checks`. `"run"`: reviewer may run project checks itself, though only server `checks` are gate evidence.
- Shared parameters: `request_id`, `root_handle`, `parent_task`, `backend` (`"auto"` follows the effective routing: when it does not fix one backend, which a concrete `defaultBackend` does unless `routing.strategy` is `"smart_quota"`, it prefers a CLI other than the caller's among the eligible backends; a model or price constraint can also move it away from an ineligible default), `model`, `reasoning_effort`, `output_price_below`, `session_handle` (re-reviews in the same session; a repeat of a completed review with complete coverage and input, the same snapshot, `target`, `task`, effective `reviewer_checks`, backend, model, effective reasoning effort and project profile, while its session is live, with no server `checks` and no message asking for the round, returns the earlier verdict without a model turn), `mode` (default `"async"`), `timeout_ms`, `workspace_path`.

Example:

```json
{
  "target": "staged",
  "task": "Verify error handling and input validation.",
  "checks": ["npm run typecheck", "npm test"],
  "reviewer_checks": "none"
}
```

### delegate

Another agent edits files in the workspace without committing.

- `task` (string, required, non-empty): Self-contained task description and acceptance criteria; name files and symbols instead of pasting contents.
- `scope` (string[], optional, max 50 entries): Workspace-relative paths the worker may edit (whole path segments; empty means whole workspace). Overlapping active scopes in the same work tree fail with `SESSION_BUSY`.
- `checks` (string[], optional, max 50 entries): Commands for the worker to run, and for the server to run when `loop: true`.
- `loop` (boolean, default `false`): When `true`, after the worker finishes, the server runs `checks` (requiring form approval or `allowedChecks`); checks must pass before the independent `review` runs on another backend (preferably one [at least as strong](docs/ARCHITECTURE.md#loop-reviewer) as the worker's, and with `output_price_below` only with a model below it), and either a failing check or a `BLOCKED` review with findings goes back to the worker for up to two fix rounds. Takes an exclusive lock on the work tree.
- Shared parameters: `request_id`, `root_handle`, `parent_task`, `backend`, `model`, `reasoning_effort`, `output_price_below`, `session_handle` (continues a `delegate` session), `mode` (default `"async"`), `timeout_ms`, `workspace_path`.

Example:

```json
{
  "task": "Add unit tests for parseCheckCommand in tests/execution/checks.test.js.",
  "scope": ["tests/execution/checks.test.js"],
  "checks": ["node tests/run.cjs tests/execution/checks.test.js"],
  "loop": true
}
```

### doctor

Inspect available models, efforts, prices and approval rules, or check backend health.

- `backend` (`"codex" | "claude" | "agy"`, optional): Filter the report to one backend; omit for all backends.
- `scope` (`"models" | "health"`, default `"models"`): `"models"` reads cached catalogs and lists models, accepted efforts, output prices, date added, price freshness and approval tags (`ask`, `deny`, `allow`). `"health"` checks CLI installation, versions, sign-in and quota, and says whether a turn of each backend has web search, network, Context7 and other MCP servers.
- `detail` (`"summary" | "full"`, default `"summary"`): `"summary"` returns bounded human-readable text; `"full"` returns the redacted report as compact JSON and `structuredContent`.

Example:

```json
{
  "backend": "codex",
  "scope": "models",
  "detail": "summary"
}
```

### session

List sessions, page session history, close sessions, inspect an async task or root, send a follow-up message to an async task, or cancel.

A client's permission for `session` also covers `cancel`, which stops work of any role, and `send`, which starts turns: one sent to a `delegate` task edits files.

A refused or failed call of `session` answers with `Error [CODE]`, such as `INPUT_LIMIT`, `SESSION_INVALID` or `SESSION_BUSY`, as errors of the execution tools do. Reading a task is no failed call, whatever its `state`; the answer is marked as an error only for an ended task that was interrupted, stopped at a rate limit or has an error as its result.

- `action` (`"list" | "history" | "messages" | "close" | "task" | "root" | "send" | "cancel"`, required): `"list"` lists the workspace's sessions; `"history"` pages a session's events and `"messages"` only its messages, without tool events; `"close"` closes a session; `"task"` shows an async task's state and progress; `"root"` shows a root's limits, usage and tasks; `"send"` hands a follow-up message to a running task of any role owned by this server while the same wait continues (for a `delegate` or `consult`, `delivery: "steered"`: it joins the running turn, on Codex and Claude Code; `delivery: "queued"`: all waiting messages run together as the next turn in the same session, on Antigravity and whenever the turn cannot take it; for a `review` always `"queued"`: after the verdict of the running round the waiting messages start a new round in the same task; refuses tasks running in another live server process) or continues an ended async task of any role (`delivery: "continued"`, for `rate_limited`, `completed`, `failed`, `cancelled`, `timed_out`, `interrupted`) in a linked task with its original backend, model, effort, price limit, workspace and root, or a new root when the earlier one was removed. A `delegate` also keeps its scope, checks and loop supervision, and a `consult` goes on in its session; both seed a fresh session with the original text when the earlier one cannot be continued. A `review` gets a new round: the target is collected again, the `checks` run again, the reviewer gets the `task`, all messages and the results with P1 or P2 findings from the last round that judged the whole change on (up to 128 KiB in all; a warning names a result that was cut), and the verdict is that of the new round. A round in a running task works the same way: checks approved when the task started run again without a second question, the verdict of the task is that of its last round, and the result keeps the earlier rounds with their verdicts, which no message changes. A message whose turn or round could not start is named in the result. A `consult` or `review` record that does not hold its request, such as one of an earlier version, is refused with the call to make instead. `"cancel"` stops work: pass exactly one of `task_handle` (one async task, also of another live server process: that server is asked through the task's root, and one of an older version does not answer; a task that no root record holds is refused with `SESSION_BUSY`; one that is still starting, for example at a consent form or a check before its first turn, is stopped too), `session_handle` (the session's running turn, with the async task it belongs to; the session stays open; while another live server process runs a turn in the session it is refused with `SESSION_BUSY` and stops nothing) or `root_handle` (every running task of a root, and no new task starts in it). It needs no `workspace_path`, also when the client has several roots. The answer gives the `state` each cancelled record then has (a root cancel for 30 tasks at most): `cancelled`, the state it ended with first, or `running` when the end was not observed within the wait or the final state could not be stored. A cancel that was carried out always answers with the states it observed, also then: `cancelled: true` with `running` means that the cancellation was requested and processes may still be running. An error means that the cancel was refused or could not be tried, or that a state could not be read or written. A `task_handle` or `session_handle` that is not found answers `cancelled: false`, or for a `task_handle` with an error while a damaged root record could hold its start; a `root_handle` that is not found is an error. A state can also be `unreadable`, and with `task_handle` or `root_handle` `not_started`, for a start that ended before its first turn and left no task record, or `starting`, when that end was not observed within the wait. With `task_handle` or `session_handle`, `cancelled` is `false` when its task ended in another state first, with `session_handle` only once the session's turn is over; with `root_handle` it is always `true`, as the root takes no new task. A session cancel also gives the session record's `state` and lists the tasks that were running in it when the cancel came; a root cancel reports only the tasks without an end in the root when it came: `tasks` holds 30 at most, with the rest counted in `omittedTasks`, while `ended`, `running` and `interrupted` name all of theirs. A start that the cancel stopped before its turn is `not_started` in `tasks` and in none of these three.
- `task_handle` (string, optional): Required for `action: "task"` and `action: "send"`; a target of `action: "cancel"`.
- `root_handle` (string, optional): Required for `action: "root"`; a target of `action: "cancel"`.
- `mine` (boolean, default `false`): Used with `action: "list"`; filters to sessions started by the current caller session (`CLAUDE_CODE_SESSION_ID`; fails with `INPUT_LIMIT` if unavailable).
- `session_handle` (string, optional): Required for `action: "history"`, `"messages"` and `"close"`; a target of `action: "cancel"`.
- `cursor` (string, optional): Opaque pagination cursor (`nextCursor`) for `"history"` or `"messages"`.
- `limit` (integer `1..100`, default `50`): Page size for `"history"` or `"messages"`.
- `from` (`"start" | "end"`, default `"start"`): Paging direction for `"history"` or `"messages"`; `"end"` starts at the latest page and moves to older pages, while events within each page stay ordered oldest to newest.
- `delete_history` (boolean, default `false`): Used with `action: "close"`; when `true`, permanently deletes the session's history and strips the stored original text, the reviewed target and delivered or queued follow-up messages from that session's finished task records (also when `coagent8_HISTORY=off`, so later `send` calls cannot seed from them and are refused for a `consult` or `review`). A background task's full answer stays in its record, also with `coagent8_HISTORY=off`, for at least seven days after the record last changed, this close included; background tasks started later clean up old records. A damaged history is deleted too. A copy in a backup of 0.8 stays when nothing readable in it or in the session's record says which workspace it belongs to; the answer is then an error that names the copy, and the task text is stripped all the same.
- `message` (string, optional): Required non-empty follow-up message for `action: "send"` (bounded in size across delivered and queued messages; refused instead of truncated when the message or task chain exceeds the limit).
- `request_id` (string, optional): Caller-supplied idempotency key for `action: "send"` per workspace; repeating the same `request_id`, `task_handle` and `message` returns the existing task without delivering the message twice or starting a second continuation, even after the task ends or across a switch to seeding.
- `workspace_path` (string, optional): Repository path for `"list"`, `"history"`, `"messages"`, `"close"` and `"send"` (`"send"` refuses a deleted workspace). `"task"` and `"root"` resolve a workspace too, so they need it like the others when none of several client roots contains the server's directory; only `"cancel"` does not. With `"cancel"` on a `task_handle` or `session_handle`, it verifies that the task or session belongs to it (a task that is still starting in another server process has no recorded workspace, so its cancel is then refused; leave it out); with `root_handle` it is ignored.

Example:

```json
{
  "action": "history",
  "session_handle": "<handle>",
  "from": "end",
  "limit": 20
}
```

### issue

Build a privacy-sanitized GitHub bug report and prefilled form link for the user to review and submit.

- `title` (string, optional): Short problem summary for the issue title.
- `error_message` (string, optional): Exact error message observed.
- `context` (string, optional): What led to the problem (tool, parameters, expected vs actual behavior, impact). Recognized credential formats, the home directory path, Git diffs and fenced code blocks are removed; other private text, such as an unrecognized secret or an indented code block, stays, so read the report before opening or submitting it.
- `include_doctor` (boolean, default `true`): Attach detected CLI versions only (no readiness or quota).
- `open_browser` (boolean, default `false`): Open the prefilled GitHub issue URL in the user's browser; `false` returns the report and link without opening a browser.

Example:

```json
{
  "title": "review fails with POLICY_DENIED on clean tree",
  "error_message": "POLICY_DENIED: ...",
  "context": "Called review with scope staged after committing.",
  "open_browser": false
}
```

### Configuration reference

All keys of `~/.coagent8/config.json` (schema in `extensions/vscode/schemas/config.schema.json`):

| Key | Type | Default | Meaning |
| --- | --- | --- | --- |
| `$schema` | string (max 2048) | unset | Optional JSON Schema location for editor tooling. |
| `schemaVersion` | `1` | `1` | Configuration format version; must be `1`. |
| `defaultBackend` | `null \| "codex" \| "claude" \| "agy" \| "smart_quota"` | `null` | Backend used when a request omits `backend`. `null` chooses among `routing.allowedBackends` by `routing.strategy`. `"smart_quota"` is a compatibility alias for `routing.strategy: "smart_quota"`. |
| `answerLanguage` | string \| `null` | `"English"` | Language backends answer the calling agent in (pattern `^\p{L}[\p{L} -]{0,39}$`); `null` adds no language instruction. |
| `hostExecution` | `"accepted"` | unset | The user's consent to agents running on the host without a sandbox. The environment variable `COAGENT8_HOST_EXECUTION=accepted` grants it too. Without either, a call asks through an MCP form and saves an approval here; a client that cannot show a form gets `POLICY_DENIED`. |
| `allowedChecks` | string[] | unset | Commands the server may run in `review` or `delegate` (`loop: true`) without asking, matched verbatim. |
| `review` | object | unset | Review settings object. |
| `review.maxDiffLines` | integer >= 1 | unset | Added plus removed lines above which `review` refuses before any model turn; unset means no limit. |
| `review.maxContinuations` | integer >= 0 | `3` | Automatic continuation turns in the same session when a review answers `COVERAGE: PARTIAL`; `0` disables continuations. |
| `review.reviewerChecks` | `"none" \| "run"` | `"none"` | Default for `review`'s `reviewer_checks` parameter when omitted. |
| `projects` | `{ root, ref }[]` (max 64) | unset | User `config.json` only. Repositories whose `.agents/coagent8.json` instructions and Claude Code hooks/attribution load from a pinned Git commit into turns of that repository or its worktrees. Guards stop mistakes and are no sandbox; Codex and agy get instructions, not hooks. |
| `projects[].root` | string (`1..1024`, absolute or `~/...`) | required | Repository or worktree path matched by `git rev-parse --git-common-dir` (worktrees match, separate clones do not). |
| `projects[].ref` | string (`1..256`, Git ref) | required | Git ref (for example `origin/develop`) whose commit supplies `.agents/coagent8.json`, `instructions`, optional `claude.settings` (`hooks` and `attribution` only) and optional `files`. |
| `rootLimits` | object | defaults below | Shared budget for all asynchronous tasks under one `root_handle`; a calling agent cannot raise these. |
| `rootLimits.maxCalls` | integer `1..1000` | `64` | Total backend turns in one root: every turn of its tasks counts; subagents of agy are not counted. |
| `rootLimits.maxConcurrent` | integer `1..64` | `8` | Tasks running simultaneously in one root. |
| `rootLimits.maxChildren` | integer `1..256` | `16` | Tasks that may name one task as `parent_task`. |
| `rootLimits.maxDepth` | integer `1..16` | `3` | Maximum parent-child chain depth in a root. |
| `rootLimits.maxMinutes` | integer `1..1440` | `240` | Active running minutes while at least one task of the root runs; idle time does not count. |
| `rootLimits.graceMinutes` | integer `0..240` | `60` | Extra minutes a continued session may run past `maxMinutes` to finish; `0` allows none. |
| `limits` | object | defaults below | Turn timeout defaults and caps in milliseconds, and the backend turn event-stream line limit. |
| `limits.syncDefaultMs` | integer `100..3600000` | `900000` | Default `timeout_ms` for synchronous calls (15 minutes). |
| `limits.syncMaxMs` | integer `100..3600000` | `1800000` | Maximum `timeout_ms` for synchronous calls (30 minutes, >= `syncDefaultMs`). |
| `limits.asyncDefaultMs` | integer `100..86400000` | `3600000` | Default `timeout_ms` for asynchronous tasks (60 minutes). |
| `limits.asyncMaxMs` | integer `100..86400000` | `14400000` | Maximum `timeout_ms` for asynchronous tasks (4 hours, >= `asyncDefaultMs`). |
| `limits.maxEventLineMiB` | integer `1..511` \| `null` | `16` | Maximum UTF-8 size in MiB for a single line of a backend turn's event stream (`codex`, `claude`, `agy`); `null` turns the bound off (Node.js string length limits still apply). A line is held in the server's memory several times while it is read, so a limit of hundreds of MiB can exhaust it and end the whole server, not only the turn. Does not apply to non-turn reads (catalogs, `/usage`). |
| `delegate` | object | unset | Settings for `delegate`. |
| `delegate.resultSection` | boolean | `false` | Ask workers to end with a fixed `RESULT` section (`Changed`, `Check`, `Undone`), place it last before the footer and warn if missing or incomplete. |
| `routing` | object | defaults below | Automatic backend selection settings. |
| `routing.strategy` | `"fixed" \| "smart_quota"` | `"fixed"` | `"fixed"` uses `defaultBackend`; `"smart_quota"` prefers a backend whose quota is not exhausted. |
| `routing.allowedBackends` | `("codex" \| "claude" \| "agy")[]` | `["codex", "claude", "agy"]` | List of backends CoAgent8 may run. The editor schema requires unique entries; runtime validation accepts duplicates. |
| `backends` | object | `{}` | Per-backend settings keyed by `codex`, `claude`, `agy` (`backends.codex`, `backends.claude`, `backends.agy`). |
| `backends.<id>.defaultModel` | model identifier | unset | Default model identifier or CLI alias when a request names none (recorded by `doctor` when missing). |
| `backends.<id>.defaultEffort` | `"none" \| "minimal" \| "low" \| "medium" \| "high" \| "xhigh" \| "max"` | unset | Default reasoning effort ahead of the CLI default; ignored for unsupported models and for `agy`. |
| `backends.<id>.executable` | string (`1..1024`) | unset | CLI path: `"vscode-extension"`, `~/...`, or an absolute path. Overridden by `CODEX_PATH`, `CLAUDE_PATH`, `AGY_PATH`. |
| `backends.<id>.context7` | boolean | `false` | `codex` and `claude` only (refused for `agy`): give turns the Context7 documentation server as their only MCP server. The model's queries go to context7.com, a third party; see [Context7 in turns](#context7-in-turns). |
| `backends.<id>.skills` | object (requires `installed`, `disabled`) | unset | Explicit skill selection for that backend. Omitted installs all catalog skills. |
| `backends.<id>.skills.installed` | string[] (max 64, unique, `coagent8-*`) | unset | Installed skill package names; `[]` installs none. |
| `backends.<id>.skills.disabled` | string[] (max 64, unique, `coagent8-*`) | unset | Subset of `installed` kept outside client discovery. |
| `governance` | object | defaults below | Model cost approval rules; a calling agent cannot grant approval. |
| `governance.priceMultiplier` | number > 1 | `2` | Ask before running a model that costs at least this multiple of the backend's default model. |
| `governance.askAbovePrice` | number >= 0 \| `null` | `20` | Ask before running a model whose output price is at least this USD per million tokens; `null` disables. |
| `governance.models` | object | `{ allow: [], ask: [], deny: [] }` | Explicit per-model overrides (`deny` > `ask` > `allow`); entries also cover `<id>-<effort>` variants. |
| `governance.models.deny` | model identifier[] (max 256) | `[]` | Models that never run regardless of price. The editor schema requires unique entries; runtime validation removes duplicates. |
| `governance.models.ask` | model identifier[] (max 256) | `[]` | Models that always require user approval via MCP form. Duplicates are removed as for `deny`. |
| `governance.models.allow` | model identifier[] (max 256) | `[]` | Pre-approved models that run without asking regardless of price. Duplicates are removed as for `deny`. |

Key interactions:

- `defaultBackend` vs `routing.strategy`: when `routing.strategy` is `"smart_quota"`, it overrides `defaultBackend` and routes `"auto"` requests by quota headroom; `"smart_quota"` as `defaultBackend` is a compatibility alias for the same behavior.
- `governance.models`: `deny` wins over `ask`, and `ask` wins over `allow` (including `<id>-<effort>` variants); a model not listed in `governance.models` asks when there is no price list or its price is unknown or only approximate; otherwise `askAbovePrice` and then `priceMultiplier` decide.
- Model identifiers (`backends.<id>.defaultModel` and every `governance.models` entry) are 1 to 128 characters: an ASCII letter or digit first, then ASCII letters, digits and `.`, `_`, `:`, `/`, `[`, `]` or `-`.
- `limits`: `syncDefaultMs` must be <= `syncMaxMs`, and `asyncDefaultMs` must be <= `asyncMaxMs`.

Complete example `config.json`:

```json
{
  "$schema": "https://raw.githubusercontent.com/oktawianwybieralski/coagent8/develop/extensions/vscode/schemas/config.schema.json",
  "schemaVersion": 1,
  "defaultBackend": null,
  "answerLanguage": "English",
  "hostExecution": "accepted",
  "allowedChecks": ["npm run typecheck", "npm test"],
  "review": {
    "maxDiffLines": 2000,
    "maxContinuations": 3,
    "reviewerChecks": "none"
  },
  "rootLimits": {
    "maxCalls": 64,
    "maxConcurrent": 8,
    "maxChildren": 16,
    "maxDepth": 3,
    "maxMinutes": 240,
    "graceMinutes": 60
  },
  "limits": {
    "syncDefaultMs": 900000,
    "syncMaxMs": 1800000,
    "asyncDefaultMs": 3600000,
    "asyncMaxMs": 14400000,
    "maxEventLineMiB": 16
  },
  "delegate": {
    "resultSection": false
  },
  "routing": {
    "strategy": "fixed",
    "allowedBackends": ["codex", "claude", "agy"]
  },
  "backends": {
    "codex": {
      "defaultModel": "gpt-6.1-terra",
      "defaultEffort": "high",
      "executable": "vscode-extension",
      "context7": true,
      "skills": {
        "installed": ["coagent8-consult", "coagent8-review", "coagent8-delegate"],
        "disabled": []
      }
    },
    "claude": {
      "defaultModel": "sonnet",
      "defaultEffort": "medium",
      "executable": "~/.local/bin/claude",
      "skills": {
        "installed": ["coagent8-consult", "coagent8-review"],
        "disabled": ["coagent8-review"]
      }
    },
    "agy": {
      "defaultModel": "gemini-4-neon-medium",
      "executable": "vscode-extension"
    }
  },
  "governance": {
    "priceMultiplier": 2,
    "askAbovePrice": 20,
    "models": {
      "deny": ["gpt-6-astra"],
      "ask": ["gpt-6.2-astra"],
      "allow": ["sonnet"]
    }
  }
}
```

## Known limitations

- **Antigravity's own tools.** On Windows agy runs with CoAgent8's own profile
  (`~/.coagent8/agy-profile` as `USERPROFILE`), so it offers none of your agy MCP
  servers and plugins, your agy `settings.json` does not apply, and commands in
  an agy turn see that folder as their user profile (git and bash keep `HOME`).
  An agy session from before this change cannot be continued; start a new one.
  On macOS and Linux agy still gives the other agent your agy MCP servers and
  plugins, which CoAgent8 cannot turn off; `doctor` lists them. A turn
  that starts another model turn in CoAgent8 (`consult`, `review`, `delegate` or
  `session` with `send`) has that nested call refused; its other tools can still be called.
- **Antigravity's subagents.** An agy turn can start subagents and scheduled
  work of its own, and CoAgent8 has no setting that turns them off. A subagent
  can write files, also in a `consult` or `review`, where only the prompt asks
  agy not to. Subagents do not count against `rootLimits.maxCalls`, and CoAgent8
  does not show them; at most it warns that one could not start. The reported
  token usage leaves them out and does not say so. Checked with agy 1.6.3 on
  Windows.
- **Antigravity readiness.** `agy` may report not ready in a cached check and
  still run a turn; `doctor` with `scope: "health"` rechecks readiness.
- **Leftover agy processes on Windows.** Cancelling or timing out an agy turn
  stops agy itself, but a process agy started outside it, such as one of its MCP
  servers, can keep running until it exits or the CoAgent8 server stops.
- **Killed server on macOS and Linux.** A process that started its own session can
  outlive a killed CoAgent8 server, and in a few setups so can the whole turn
  ([limits](docs/ARCHITECTURE.md#posix-server-death-186)).
- **Default model price.** A plain `consult` with no model and no price limit
  runs the backend's default model (still subject to your approval thresholds);
  pass `output_price_below` or a model to bound the price.
- **Approval forms.** Clients that cannot show MCP forms cannot approve the
  one-time host execution consent, an expensive model (see
  [approving expensive models](#approving-expensive-models)), or the checks of
  `review` and `delegate` with `loop: true`. Claude Code 2.1.317 in VS Code and
  Codex 0.164 did not show the check form when measured, so set
  `"hostExecution": "accepted"` and list the exact commands in `allowedChecks`
  of `config.json` instead.
- **Host deadlines.** A host can stop a synchronous tool call before CoAgent8's
  own deadline; a headless agy client stopped calls after 180 seconds. Without
  `mode: "sync"`, `consult`, `review` and `delegate` return a task handle once the
  agent runs, so such a deadline does not end the work.
- **Project guards and instructions.** Hooks come from the configured `ref`
  commit (never the working tree or a review snapshot) and apply only to
  Claude Code; Codex and agy get instructions, not hooks. Guards stop mistakes
  and are no sandbox.
- **Sessions on disk.** Every call keeps a session record, even with archives
  turned off, and the session handle arrives with the result.
- **Codex PowerShell on Windows.** CoAgent8 leaves the Microsoft Store's
  PowerShell alias off Codex's `PATH`, so Codex uses Windows PowerShell 5.1 unless
  PowerShell 7 is installed another way (for example `scoop install pwsh` or the MSI).
- **Reviews of another tree.** A staged review, or a commit or range review with
  server `checks`, whose files do not match the current workspace is refused
  rather than reviewed; a commit or range review without `checks` does not depend on the
  work tree and uses its own copy.
- **Follow-up reviews on Claude Code and agy.** Each review runs in a new
  temporary copy, and these CLIs bind a session to its directory, so a review
  continued with `session_handle` in a later call starts a fresh native session
  there: the reviewer reads the change again without its earlier findings.
  Codex resumes its session in the new copy.
- **Messages to a running task.** Only the CoAgent8 server that runs a task can
  take a message for it. A message to a `delegate` or `consult` joins a running Codex turn from Codex 0.136;
  one that arrives while Codex writes its answer cuts that answer off. This was
  tested with Codex 0.162 and 0.180 against a simulated model service, not yet
  with a real model. On Claude Code the model gets the message after the running
  tool call; one that arrives while it writes its answer is answered right after
  that, as part of the same result and the same root call. A message sent before
  the first response of a turn waits for the next turn. Tested with Claude Code
  2.1.289 and 2.1.358.
- **Updating from 0.7.x.** Installing `0.8.0` over `0.7.x` migrates existing
  CLI chat registrations once to the stable runtime launcher
  (`~/.coagent8/runtime/current/index.cjs`), so VS Code may still ask to
  restart after the update (Restart > Update > Restart) one last time. From
  `0.8.2`, updates switch the runtime automatically without a window reload
  (waiting for running CoAgent8 tasks to finish first); the update from an
  earlier build to `0.8.2` still needs one window reload, because the older
  extension host cannot run the switch, and need no CLI chat configuration
  update; `doctor` with `scope: "health"` shows the running build version and
  short digest.

## Reporting problems

For suspected security vulnerabilities, follow the
[security policy](https://github.com/oktawianwybieralski/coagent8/security/policy)
and report privately. Do not include vulnerability details in public issues.

Ask your agent to run the `issue` tool: it prepares a sanitized report with
your OS, Node and detected CLI versions (when `include_doctor` is `true`, the
default; no readiness or quota) and a link that opens a new GitHub issue with
it. Add the steps and what you expected, and check the text for private data
before you submit it. You can also use the
[bug-report form](https://github.com/oktawianwybieralski/coagent8/issues/new?template=bug_report.yml)
directly: only "What happened" is required.

## Building and contributing

Building from source needs Node.js 24.15+ or 26+:

```bash
npm ci
npm run build
```

The server is then `node <checkout>/dist/index.cjs`; `npm pack` produces the
installable package. A checkout of `develop` is a development build, not a
release. Restart a running MCP server after rebuilding.

| Need | Document |
| --- | --- |
| How to contribute | [Contributing](https://github.com/oktawianwybieralski/coagent8/blob/develop/.github/CONTRIBUTING.md) |
| Security support and private reports | [Security policy](https://github.com/oktawianwybieralski/coagent8/security/policy) |
| Planned work and priorities | [Issues](https://github.com/oktawianwybieralski/coagent8/issues), [Roadmap](docs/ROADMAP.md) |
| Contracts, limitations and design | [Architecture](docs/ARCHITECTURE.md) |
| Contributor rules | [AGENTS.md](AGENTS.md) |
| Branches and pull requests | [Git workflow](.agents/rules/16-repository-and-pull-requests.md) |
| Releases | [Release workflow](.agents/rules/12-release-workflow.md) |
| Checks by scope | [Quality gate](.agents/rules/14-quality-gate.md) |
| Release history | [Changelog](CHANGELOG.md) |
| Documentation site: this README, the project documents and the source API | [oktawianwybieralski.github.io/coagent8](https://oktawianwybieralski.github.io/coagent8/) |

The npm package does not include `docs/` or the contributor rules; these links
work in the repository.

## License

Copyright (c) 2026 Oktawian Wybieralski (oki.dev).

The project source, documentation and artwork in this checkout are licensed
under the [MIT License](LICENSE). See LICENSE for the terms and warranty
disclaimer. Bundled dependencies retain their own licenses and notices in
`dist/THIRD_PARTY_NOTICES.txt`.

0.6.1 is the first release under the MIT License. Copies of published 0.6.0 and the withdrawn
npm version 1.0.0-beta.1 retain their GPL-3.0-only permissions. This change
does not revoke any license previously granted for a distributed copy.

**Trademarks.** CoAgent8 and the CoAgent8 logo are trademarks of Oktawian
Wybieralski (oki.dev). The copyright licenses under which CoAgent8 is or was
distributed cover the software, documentation and artwork, including the logo
files, and this notice does not limit them. They do not grant rights to use the
name or logo as a trademark, for example to brand a modified version or another
distribution, or to suggest endorsement. Accurate references to CoAgent8, such
as naming it as the origin of a fork or describing compatibility, need no
permission.

Created by [Oktawian Wybieralski](https://oki.dev) -
[GitHub repository](https://github.com/oktawianwybieralski/coagent8)
