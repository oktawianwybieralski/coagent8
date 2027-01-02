---
title: Architecture
---

# CoAgent8 architecture

Updated 2026-10-09; SIMPLIFY-001 ownership and enforcement reflect the local
follow-up to `f97ffeb`. This document owns current runtime
contracts and the target orchestration design. [ROADMAP.md](ROADMAP.md) and GitHub Issues own work
order and acceptance; issues and PRs hold current evidence. Source
inspection is not native or release acceptance.

## Product boundary

CoAgent8's target is full agent orchestration through MCP, independent of the
client. Coordinator, planner, worker, verifier and reviewer are roles; backend,
model and reasoning effort are independent choices. Skills teach workflows;
the server enforces capabilities, limits and task state.

Today the server is a stdio MCP bridge to Codex, Claude Code and Antigravity
(`agy`). Every role runs through one runner (`src/execution/task.ts`, #209) on the host,
without a sandbox, after the user's consent (#211, owner decision 2026-11-21); `delegate`
runs workers in the background under one root budget, in disjoint scopes of a work
tree or in separate linked worktrees, and with
`loop: true` the server runs the approved checks and an independent review and
returns failures to the worker. The calling agent coordinates such workers (#212). Isolation by containers or microVMs is planned (#215).

## Request path and ownership

~~~mermaid
flowchart LR
    Host["MCP client"] --> Server["server: schemas, roots, consent"]
    Server --> Tools["tools: prompt, Git scope, result"]
    Tools --> Controller["execution: lifecycle"]
    Controller --> Backend["backends: discovery and adapter"]
    Backend --> Process["owned CLI process"]
    Controller --> Session["sessions: leases and optional archive"]
    Process --> Result["public result and evidence"]
    Result --> Host
~~~

| Owner | Responsibility |
| --- | --- |
| src/index.ts, src/mcp/stdio-server.ts | Entry dispatch, stdio transport, Node.js requirement and shutdown |
| src/mcp/server.ts | Six tools, strict arguments, client roots, human elicitation, workspace resources |
| src/mcp/tools/, src/mcp/result.ts | Task prompts, management and transport result formatting |
| src/execution/ | Turn lifecycle, routing, model selection and consent orchestration |
| src/execution/runtime/, runtime primitives | Owned processes, cancellation, decoding and buffer bounds |
| src/backends/ | Registry, executable/catalog discovery, quota observations, adapters and collectors |
| src/models/ | Catalog/identifier rules, model/price policy and observed model storage |
| src/review/, src/workspace/ | Git scope, completeness, workspace identity and review verdict policy |
| src/sessions/ | Workspace/provider identity, continuation, turn leases, tasks and roots, history retention/pagination, migration of the 0.8 files |
| src/config.ts, src/config-overrides.ts, src/paths.ts | File/editor configuration, effective overrides and canonical paths |
| src/security/, src/contracts/ | Answer/diagnostic redaction and shared event/error/result contracts |
| src/storage/ | File leases, locks of the operating system, atomic writes, bounded file reads and the SQLite database |
| src/diagnostics/ | Doctor and sanitized issue reports |
| src/panel/ | The [live panel](#live-panel) of agents: reads stored records and shows them; its only change is a cancel confirmed on its screen |
| src/integrations/, extensions/vscode/ | Optional registration, backups/rollback, owned runtime and editor UI |

### Names define responsibility

Tools compose requests, adapters translate provider protocols, execution owns
turns/processes, sessions own continuation and integrations own registrations.
Calling another module does not transfer its responsibility. Extend these owners
for tasks; introduce a scheduler only for actual dependency/concurrency work.

### Dependency boundaries

The table below describes the realized ownership and dependency direction
completed in [SIMPLIFY-001](https://github.com/oktawianwybieralski/coagent8/blob/a7c6f72/docs/ROADMAP.md#simplify-001-module-boundary-migration).
It implements the
[P0 boundary rules](../.agents/rules/10-architecture-and-runtime.md#dependency-and-responsibility-boundaries)
and is enforced by automated verification (`tooling/scripts/check-dependencies.cjs`, `npm run check:dependencies`).

| Target owner | Responsibility and dependency direction |
| --- | --- |
| index.ts and explicit composition modules | Wire concrete implementations and dispatch startup; no domain policy. Keep optional setup loading lazy. |
| mcp/ | Server, stdio lifecycle, schemas, MCP handlers, resources, elicitation and Markdown envelopes. Calls application operations; no application/domain module imports it. |
| execution/ | Application turn lifecycle and selection orchestration; composes models, backends, sessions and review operations. Returns neutral results/evidence; consent and progress use narrow callbacks. |
| execution/runtime/ | Owned process handles/groups, CLI command resolution, decoding and bounded streams. Shared by adapters and integrations; never imports the controller or application policy. |
| models/ | Catalog/identifier rules, price evidence, model comparison, consent decisions and observed model storage. Uses contracts, storage and narrowly scoped configuration/security helpers; no concrete adapter registry or native CLI discovery. |
| backends/ | Provider adapters, registry, native discovery, probe caching and quota observations. Depends on contracts, runtime primitives and model rules/storage; does not import application selection or transport handlers. |
| sessions/ | Continuation, leases and history. Uses contracts, storage, security and workspace identity; no controller/transport dependency. |
| review/ | Review input completeness, snapshot identity and verdict evaluation. Uses workspace/contracts; neither depends on MCP nor formats its envelope. |
| config/ | Validated file/editor overrides and data/config locations. Uses contracts (including shared syntax validators), storage and security; no models/backends implementation, session service or policy execution. |
| workspace/ | Workspace choice, canonical paths and bounded Git evidence collection. Uses contracts and runtime primitives; no sessions or MCP imports. MCP roots arrive as neutral data. |
| storage/ | File leases, locks of the operating system, atomic writes, bounded file reads, and opening, schema and transactions of the SQLite database. No configuration, models, sessions, transports or application policy. |
| security/ | Credential/diagnostic redaction, including safe stream boundaries. No history store, provider selection or transport dependencies. |
| contracts/ | Shared provider identity, errors, events and execution/catalog/policy contracts. No implementation or SDK imports; domain-local types stay with their owner. |
| diagnostics/ | Readiness and sanitized issue evidence composed from domain services/adapters. No MCP envelopes or dependency back from execution to diagnostic presentation. |
| panel/ | The live panel. Uses contracts, storage, security, workspace identity, sessions and, of configuration, paths.ts only; only index.ts imports it. |
| integrations/, extensions/vscode/ | Optional installation, registrations and editor UI using shared configuration and runtime mechanisms. Core execution never imports client setup/UI. |

Keep generated assets in generated/ and branding metadata in brand.ts;
tool names belong to MCP. Do not create empty directories for future milestones.
The same direction applies to transitive runtime imports and type dependencies;
an allowed import must not transitively load the caller or optional installer.

Historical migration debt (controller -> tools/result, config/model-cache ->
sessions/lock, session/history cycles, and setup type cycles) has been fully
eliminated across S1 through S5. S6 enforces the module graph with 0 allowed
legacy exemptions, 0 dependency cycles, and automated boundary verification in CI.

The checker retains external dependency identities and rejects MCP/editor SDK
imports outside their owners, including type imports, type queries, dynamic
imports, require calls and re-exports. The generated server icon is an explicitly
owned MCP asset. Transport and optional setup isolation also covers complete
dependency paths, with the path reported for each indirect violation. Unassigned
source files receive no entrypoint privileges; only src/index.ts composes startup.
The retired src/constants.ts forwarding module has no compatibility exemption.

## Current MCP contract

| Tool | Contract |
| --- | --- |
| consult | Plain second opinion; `task` required, optional `task_type` (`architecture`, `debug`, `implementation`), `context_files` and `specific_questions` |
| review | Git review the reviewer reads itself (REVIEW-002, #282), partial coverage continued in further turns of the same session, `target`, optional `task` as focus, State Envelope and server-derived READY/BLOCKED/NOT_RUN (#284); approved `checks` run by the server first (REVIEW-003); `reviewer_checks` (`none` \| `run`, #296) |
| delegate | Host turn (after consent) that edits the work tree, with `task`, `scope` and `checks`; disjoint writers per work tree under a root budget; observed Git changes reported apart from the answer ([DELEGATE-001w](#write-delegation-delegate-001w)); returns a task handle at once, `wait` and caller wake-up, optional server-owned `loop` ([DELEGATE-001c](#asynchronous-delegation-and-caller-wake-up-delegate-001c)) |
| doctor | Default model view (cached): per backend its models, efforts, output prices, default and approval need; scope health: installation/auth/profile evidence, server version and runtime build (`version (short digest)`), runtime path, defaults, quotas |
| session | Workspace-scoped list (`mine`), history or messages only (`from: start|end`, `cursor`, `limit`), an async task's record with a progress view (elapsed time against the budget; from a backward history scan of at most 4 pages of 50 events, redacted like diagnostics: the running tool matched by tool id, the latest 10 events and the last assistant text, redacted whole before its end is taken and omitted when only a fragment was read; for a running delegate the files changed so far, by Git status entries compared both ways with the status at its start plus committed paths when this server runs the task, else the uncommitted paths, no file content read, every Git read lock-free under one 5 s deadline; a part that cannot be read or established is `unavailable`), a root's limits and tasks, close (with optional `delete_history`), and `action: cancel` (#495, owner decision 2026-12-23), by exactly one handle: a known active or abandoned session turn with the async task it belongs to (`session_handle`), a single async task, running or starting (`task_handle`), nothing running returns false, or every task of a root (`root_handle`, [parallel workers](#parallel-workers-159-to-162)); it reports the state each cancelled record then has (a root cancel for 30 tasks at most), `running` when no end is stored. A cancel that was carried out answers also when its wait ran out, and then releases no session turn; an error is for one that was refused or could not be tried, or a state that cannot be read or written. `action: send` hands a follow-up message to a running or ended task by its `task_handle`; a synchronous call leaves no task and is continued with its `session_handle`. A client's permission for `session` therefore covers cancelling work of any role, and `send` can start turns that edit files. A refused or failed call carries a typed code (`Error [CODE]`); reading a task is no failed call whatever its `state`; the answer is marked as an error only for an ended task that was interrupted, stopped at a rate limit or has an error as its result |
| issue | Fills in the GitHub bug report form link with a sanitized report (`include_doctor` default `true`, CLI versions only) and returns it for review; opens the browser only with `open_browser: true` (the CLI asks first on a terminal, or takes `--open`); does not submit it |

consult, review and delegate take the request as `task` and share `request_id` (async idempotency per
workspace), `root_handle`, `parent_task` and the execution parameters, each with one name, type and meaning
(owner decision 2026-12-27, #505). `SHARED_PARAMETERS` in `src/mcp/schema.ts` declares them once: consult carries
the full texts, and the other two point to it where that saves at least 30 bytes, since a client can load them without
consult. The default mode is data of the role (`DEFAULT_MODES`), `async` for all three, and stated
in each tool's description. The old names `proposal` and `file_paths` (consult), `instructions` and
`scope` (review) are renamed once, before validation (`src/mcp/old-names.ts`), for one release (`0.9.0`) and
unadvertised; an old and a present name with different values are refused. No tool sets `readOnlyHint`: every turn runs
on the host and nothing enforces reading only.
Deprecated analyze/debug/implement and legacy run wait for the result unless the call passes `mode: "async"` (`DEPRECATED_TOOLS_MODE`). They remain callable, unadvertised, as does, for one release (`0.9.0`), the tool `cancel`, which answers as `session` with `action: cancel`.
Implement still means advice without edits, an instruction to the agent that is not enforced. Unknown arguments are rejected; there is
no per-call history or session_mode argument today; task records are read through `session`. Execution tools
accept output_price_below ([price limit](#price-limit)).
Client-independent discovery requires no installer or recognized client name.

Synchronous execution results are one Markdown block plus isError, without outputSchema or
structuredContent: answer or typed error/secured partial answer; backend, resolved
model, duration, operation count and session state; review verdict when applicable;
price evidence when the call set a price limit; warnings and fallback workspace. One that stopped with its
session `ready` says to call the tool again with its `session_handle` and the arguments that call needs. An asynchronous start returns structured data with the handles and, in `next`, the sentence of the text that says what the caller does now, since some clients show the model only one of the two. Full doctor, session list/history and cancel, and
issue return structured data; session close is text-only.

The footer duration (`durationMs` / `totalMs` in `ExecutionMeta`) reflects total elapsed
wall-clock time from root call entry through completion, including preparation, Git
collection, consent, execution, and teardown/cleanup overruns. In the event of early
failure during tool preparation, Git collection, or cancelled consent prompts, error
footers report actual elapsed monotonic time rather than `0.0s`. `timeout_ms` bounds the
complete call via `ExecutionBudget`, reserving teardown allowance for cleanup: asynchronous
tasks (`consult`, `review` and `delegate` by default) default to 60 minutes and cap at 4 hours
(`14,400,000` ms); synchronous calls (`mode: "sync"`, and the deprecated tools by default)
default to 15 minutes and cap at 30 minutes. Both are
configurable under `limits` in `config.json`.
Progress cannot extend a host deadline. A measured agy 1.3.1 headless host cancelled
after 180 seconds; this is not a universal claim about IDE clients.

Workspace precedence: explicit workspace_path; one client root or the deepest
root containing the server directory; eligible server directory. Ambiguous roots
require an explicit path. Home/filesystem roots/system directories are not implicit
workspaces. Roots refresh on roots/list_changed. Only a server-directory fallback
adds the workspace line.

Session list/history/close and coagent8://sessions resources enforce workspace
ownership. An absolute workspace_path that no longer exists still names the sessions
that ran there, so they can be listed, read and closed after the directory was
deleted; other tools still require an existing directory. Resource history is not
the paginated session API. `session` with `action: cancel` without
workspace_path remains unscoped; a synchronous call returns its first session handle
only at its end, so take it from `action: list` or use host request cancellation.

The source surface budget is 512 initialization characters and 7,700 model-visible
tool-definition bytes (server icon excluded; owner decision 2026-10-21 for delegate,
after 5,900 B on 2026-10-11 and 5,800 B on 2026-10-10; 7,422 used since most shared texts are
pointers, #505); Codex loads definitions with every
request, so each byte is paid per turn there. Hosts control ToolSearch, instruction
visibility, UI rendering and cached schemas. A skill is not required for a plain call.

## Configuration and routing

Config resolution is coagent8_CONFIG, otherwise config.json under the data root
(coagent8_DIR or ~/.coagent8). With no overrides it is ~/.coagent8/config.json.
The latest VSIX explicitly supplies the shared config path and its own data root,
keeps its data in VS Code global storage and preserves config on uninstall.
Old/manual registrations can still set a different coagent8_CONFIG; source
defaults do not establish what an already running process reads.

Explicit VS Code user settings arrive through coagent8_EDITOR_SETTINGS and
override the file. Approval rules (governance) have no VS Code setting: every
client's server reads them from the file, and the VS Code command Manage Model
Approvals edits them there; when setting a backend's default model, it updates a
non-empty `coagent8.<id>.defaultModel` user setting in place and otherwise writes
`backends.<id>.defaultModel` (with its effort suffix when required, refusing denied
models) to the file. For a model with an optional effort (Codex, Claude Code) it
also offers that model's efforts plus "CLI default" and writes or removes
`backends.<id>.defaultEffort` in the file (no VS Code setting exists for it, #294).
`setDefaultModel` writes the model and the effort in one write under the file lease,
applied to the file as it is then and refused when `governance.models.deny` names the
model (also for CLI default) or the pair; the picker does not offer denied pairs. On
the VS Code setting path `setDefaultEffort` writes only the effort, with the same deny
checks under the lease, and the extension writes the setting in its `afterWrite`
callback before the lease is released, so another window's Set as Default waits for
both writes; if the setting fails, the error says so and the effort stays as written
(no rollback). The approval actions change the model's own entry (`approval.ruleEntry`
and `modelRule`, as before #294); a rule naming only the configured effort's variant
(`approval.effortRule`) is shown beside each action whose outcome it would override,
and the list shows the decision execution makes (`approval.effort`). Preparation (`prepareTask`)
resolves the configured effort before the deny rule, consent and its revalidation,
so the user's rules govern it like an explicit effort: it applies only when the
turn has no explicit or session `reasoning_effort` (a session's effort is kept when
the call names the session's model by another spelling, compared after
resolution), the backend is not agy and the CLI's catalog lists the model with that
effort; otherwise a warning, and the CLI's own default applies. The controller
passes it to the adapter as `defaultReasoningEffort`; the session keeps only an
explicit effort. Without an explicit or configured effort a turn runs exactly as
before #294: Codex sends `model_reasoning_effort` from config.toml, else `low`,
with unchanged governance;
Claude Code passes `--effort` and sets
`CLAUDE_CODE_EFFORT_LEVEL` (which outranks `--effort`) only for an explicit or
configured effort, and otherwise leaves an inherited value alone. A price-limited
call (`output_price_below` without a model) evaluates each candidate, the default
included, with the effort it would run (explicit, else the configured one it
accepts) against the deny list (`effectiveEffort` in src/models/selection.ts). The
model report and Manage Model Approvals evaluate approval the same way
(`approval.effort`), while other permitted efforts stay selectable. doctor fills
`configuredEfforts` from the configuration snapshot that supplies its models and
renders the summary line inside the byte budget, before model rows are fitted. Workspace/default editor settings are not passed. Recorded defaults and remembered approvals write
only to the file. Other hosts/CLI read the file, not VS Code settings. Unknown
file properties are ignored and dropped on write; malformed/unreadable/invalid
existing config blocks execution with POLICY_DENIED. Discovery remains available.

Core fields are schemaVersion: 1, defaultBackend, routing.strategy
(fixed or smart_quota), routing.allowedBackends (codex/claude/agy), per-backend
defaultModel/defaultEffort/executable, context7 for codex and claude (#227), governance and answerLanguage. The pre-release gemini backend alias and
GEMINI_PATH were removed by owner decision; agy/AGY_PATH are current.

`answerLanguage` (owner decision 2026-11-01, default English, `null` for no instruction) goes
before every backend prompt: a backend's reader is the calling agent, which relays the answer
in its user's language. One measurement of about 120 words took 146 tokens of text in English
and 269 in Polish; it is a single sample on one model.

`projects` (owner decision 2026-12-23, #335; user `config.json` only, no VS Code setting, no tool
argument or repository override) lists up to 64 `{ root, ref }` entries. A workspace belongs to
a project when `git rev-parse --git-common-dir` of both resolves to the same real directory
(case-insensitive on Windows), so worktrees count and separate clones do not; multiple matches,
an unreadable configured `root`, or any workspace Git check failure other than "this folder is in
no Git repository" fail closed with `POLICY_DENIED`. Resolution runs once per call from the
ORIGINAL workspace and the call's configuration snapshot before `findCompletedReview`, consent and
any model turn: `ref` resolves to a commit, `.agents/coagent8.json` (`schemaVersion: 1`,
`instructions`, optional `claude.settings`, optional `files`; unknown keys, symlinks, submodules,
`..`, drives/colons, backslashes, leading `/`, reserved device names and control characters in both
manifest and expanded tree paths refused) is read strictly from that commit within bounds
(at most 32 instruction files and 256 KiB total; at most 2,000 files and 16 MiB in `files`, where
entries may name folders). `claude.settings` may hold only `hooks` and `attribution`, with
`${COAGENT8_PROJECT_FILES}` inside hook `command` and `args` strings replaced by the
materialized `files` folder using `/` separators; hooks are checked for structure against documented
Claude Code event names and only `command` hooks are accepted. Files, settings and instructions are written atomically once
per commit into `<data directory>/projects/<common-dir-hash>/<commit>/` via sibling temp directory
and rename under file lock, reused only when every materialized file matches the commit's Git
blob object ID and the completion record (`manifest.json`) matches the expected metadata and
instruction/settings hashes, and older commit folders of the project are pruned after 7 days. An
unreadable configured `root` refuses every turn, and for the project the workspace belongs to,
any `ref` or profile problem refuses the turn before any model call with `POLICY_DENIED` naming
`root`, `ref` and cause. Results name `Project: <ref> <short commit>` in the footer, and `doctor`
lists each configured project with its commit or failure reason without materializing caches.
Guards stop mistakes and are no sandbox; Codex and agy get instructions, not hooks.

Executable precedence: CODEX_PATH/CLAUDE_PATH/AGY_PATH; configured executable
(absolute, ~/ path or vscode-extension); PATH; vendor extension copy. A configured
missing executable fails rather than silently selecting another. Setup records
the first discovered choice without replacing an existing one.

An explicit backend wins subject to allowedBackends, installation and execution
support. Auto uses the configured route; absent a fixed default, one eligible
backend runs directly, otherwise smart_quota behavior applies. A named model with
auto runs on a backend whose catalog lists it (id or alias, compared without case,
provider prefix or dot/dash difference), else on one whose CLI decides itself
(runs unlisted names or lists none); a price limit narrows auto the same way. The
configured default is kept when eligible and otherwise does not block the route.
The provider prefix of a price entry never picks a backend: agy also serves
Anthropic and OpenAI models. It excludes
observed cooldowns, prefers another CLI than the caller's and ranks cached native
headroom. Unknown headroom ranks as 50, not a measured value; equal ranks retain
codex/agy/claude order. Caller identity affects preference only.

Routing never retries a failed turn on another backend. Native quota reads occur
in diagnostics. Measurements older than 15 minutes or without measuredAt rank as
unknown; cooldowns survive until expiry. Optional cache lock/write failures yield
a bounded warning and use readable data. Explicit fixed-provider resolution
does not read the quota cache.

## Models, prices and consent

Model precedence: request, continued session, configured backend default, CLI
configured default, catalog default, first listed model, CLI-observed model.
An unresolved choice fails before a turn. A listed id or alias becomes the exact
listed model before consent. Codex uses model/list; agy groups models by effort
suffix; Claude answers a stream-json initialize request with each accepted name,
the concrete model it resolves to, its efforts and the account default, without a
user message or turn (0.9 s, 2.1.294). Claude also runs names it does not list;
such a name is resolved through system/init of the local /usage run.
A usable catalog rejects unknown models (except Claude's) and unsupported/missing
required effort. Without a usable catalog the CLI decides.

Probes cache for five minutes; a cached probe is dropped when the configuration
names another executable. Catalogs/resolved models cache in memory for five
minutes and models.json for a day, keyed by hashed executable/config stamps and
provider environment. Concurrent ordinary misses coalesce, for probes only those
for the same executable, and only the latest started probe updates the probe
cache; fresh doctor reads are separate. Not every provider/project setting is
represented in the key. Failures are not cached as successes; optional store
failures are reported.

Doctor records an observed/first-listed default in config when one is absent,
so later account/catalog ordering does not silently change it. This diagnostic
can therefore write defaults and caches; it is not purely observational.

### Model consent

The current price list is OpenRouter's public API or coagent8_PRICES_URL
(HTTP(S) or local file). Fetches are bounded to 10 s/4 MiB. Only the models the
backends offer, and names a call needs, are stored in models.json (schema 2):
output, uncached input and cached input USD per million tokens with the matched
entry, or null when checked without a match. The whole list is not kept;
variant IDs such as :batch/:free are excluded. A unit price is not a request estimate.

Governance uses exact name matching, including normalized effort/date suffixes,
then approximate extension matches; the highest matched price wins. An exact
name match does not establish billing accuracy or handling of all context tiers.
List prices change rarely: a stored list is used at once and read again in the
background after a day. A call waits only when none is stored, when it needs an
unchecked model, or with a price limit when the list is a week old; doctor health
waits for a day-old list. Reads are shared, a failure is retried after five
minutes and graceful shutdown waits for a background read (fetch-bounded).

Consent is evaluated for the concrete model on every turn:

1. The user's governance.models lists decide first, in the allow/ask/deny
   convention: deny never runs the model, ask requires approval every turn
   whatever it costs, allow runs it without asking (the user's standing approval);
   deny wins over ask and ask over allow. An entry naming an id also covers its
   effort variants (<id>-<effort>); an entry naming a variant also applies when
   the call or its session passes that effort as reasoning_effort, in the deny
   check, the approval, its revalidation and price-limit choice. agy drops a
   model's own effort suffix and runs the passed effort's variant, so its rules
   see only that variant; Codex and Claude run the model as named. A denied model is refused with POLICY_DENIED
   and the list as the reason, before any catalog read or approval request; a
   price limit never chooses one. Every reason states the known price.
2. Missing list, missing price or approximate match requires approval, with an
   option for the user to remember it in models.allow.
3. Output price at least askAbovePrice (default USD 20; null disables) or at
   least priceMultiplier (default 2) times the backend default requires approval
   every turn, without remember.

A misspelt models list fails configuration validation.

Only accepted MCP elicitation with explicit boolean approve: true grants consent.
Missing capability/content, unchecked box, decline, cancel or timeout fails closed.
The calling agent cannot approve. A decline or cancel the client returns without
showing the form (Claude Code 2.1.317 declines, Codex 0.164 cancels; #135, #140)
is reported as the client's answer, not a user's refusal. Consent is request/model-bound and precedes session acquisition/model
execution; metadata probes may precede it. The form wait is bounded by the remaining
time of the call and of its task, whichever ends first, and follows
cancellation. Real UI display still needs client-specific acceptance.
A refusal tells the caller to inform the user and to switch models only if the
user asks; it never advises another model by itself (AX-003). When no form
reached the user, it names the user's own ways out (a client that shows MCP
forms, or models.allow) and forbids the caller to change that setting. Before a
call, the model parameter description and the client skills tell the caller to
ask the user about a model doctor tags ask, so the form is expected, and not to
call one tagged deny. When the client fails the request for the form, the refusal
carries only the client's error.

The absence of an approval prompt does not prove that a model meets a user's price
limit. models.allow, thresholds, default-model ratios and price staleness make those
separate questions; the price limit below answers the user's question.

### Price limit

output_price_below on consult, review, delegate and the unadvertised execution aliases is
the user's limit in USD per million output tokens. The loop of delegate applies it to its
[reviewer](#loop-reviewer) too. It is strict: 5 excludes a
model priced at 5. It is a list unit price, not a request estimate, measured
usage, quota or bill; request estimates remain open in AX-001.

The `Usage:` footer prices a finished turn at list price only from the model's exact
match: regular input, cache reads, cache writes kept for minutes (`input_cache_write`)
and for an hour (`input_cache_write_1h`) and output, each once. Writes need their
split when the list prices both kinds; Claude Code reports it, a list with one kind
prices unsplit writes at it. A turn whose input reached the smallest
`min_prompt_tokens` of the entry's `overrides` shows counts only, because the total
does not say how large each request was; a stored list without that field is treated
the same until it is read again. agy reports no cache-write counts, so its turns show
counts only.

`TokenUsage.incomplete` (#397) marks counts the backend did not report in full; a sum
with such a part is incomplete too, keeps every reported count and is shown as
`Usage (incomplete, the CLI did not report all of it):` without a price. A part that
ended early without counts marks the others incomplete; one that succeeded without
counts leaves the sum unknown; a result never carries a usage without counts.
A failed `result` (both backends) is replaced by what its calls or steps reported when
it reports less; else, with no count above zero, it says nothing: the earlier counts are
marked incomplete, and there is no usage when there are none. A successful `result` with
zeros stays as it is.
Claude Code: the `usage` of a successful `result` is the only source. When a turn ends
without a `result`, or an error `result` reports less, the main loop's calls since the
last counted `result` are added: `message_start`, completed by `message_delta`; a call
without the latter counts no output. Subagent calls are left out, as they are from a
result's `usage`, and `modelUsage` is not used (a running total of the session).
agy: the `usage` of the `result` replaces the sum of the steps, which is incomplete on
its own (agy 1.6.4, 2026-12-24). A `result` leaves out the tokens of agy's subagents, and
nothing marks that (agy 1.6.3, #200). A recovery turn after an empty denial adds its usage to the first
turn's; when it ends without a successful `result` and reported none, the first turn's
counts stay, marked incomplete. A successful `result` without `usage` leaves the steps'
incomplete sum. agy's input and total leave out `cache_read_tokens`, so both get them
added, as input counts cached tokens for every backend.

Usage during a turn (#203), from native turns of several steps:

| Backend | Reported during the turn | Complete |
| --- | --- | --- |
| Claude Code 2.1.357, 2026-12-23 | For each model call: input at `message_start`, output at `message_delta` | Main conversation only; a small internal call and an interrupted call are missing |
| agy 1.6.3, 2026-12-23 | For each model call, in `step_update` | No: subagents are missing (#200) |
| Codex 0.180.0, 2026-12-30 | `thread/tokenUsage/updated` after each response and its tool calls; the four `last` counts added up to the final `total`, and `turn/completed` carried no usage | The watched thread only |

These counts are only added up: CoAgent8 does not limit what a turn spends (#400).

- Only an exact match from a list younger than seven days meets a limit. Unknown,
  approximate (including context variants such as [1m]) and stale prices never do;
  several exact entries count at their highest price. A constrained call reads a
  stale list again (shared, retried after five minutes); if that fails the call
  fails. A null or empty list price is no price, not zero.
- The check is separate from consent. models.allow, an approval or the absence of a
  prompt cannot satisfy it, and a model within the limit still asks where
  governance says so (models.ask, askAbovePrice, priceMultiplier, unknown).
- A named model (request or session continuation) is checked as resolved, aliases
  included. If it does not meet the limit the call fails with PRICE_LIMIT and the
  reason; it is never replaced. A continuation keeps its model.
- Without a named model the backend default runs when it meets the limit;
  otherwise the most recently released qualifying catalog model, then the higher
  price, then catalog order, accepting the call's reasoning_effort (an agy model
  needing an effort gets its first); a model without a release date ranks after
  every dated one. The date is OpenRouter's `created` timestamp, the day the model
  was listed there, labelled as such. Its `expiration_date` is ignored: the
  backend's catalog alone states which models it serves. Model descriptions from
  the list are not stored or shown (third-party text that would reach caller
  context). An explicit backend stays fixed; auto keeps the configured default
  when it has a qualifying model and otherwise chooses among backends that have
  one, then as usual. Claude's catalog lists its aliases, so they qualify like
  other listed models.
  No qualifying model is PRICE_LIMIT with each backend's reason.
- The controller checks the concrete model before consent and again right before
  session acquisition, so a price list or configuration changed while the user
  decided is honored. The footer then carries a Price line with the unit price,
  list source/date and the limit. Without the argument calls behave as before.

The selection view in model-selection.ts (listModelCandidates, choosePricedModel)
is the single owner for doctor, execution and the CLI `models` command.

### Doctor and readiness

doctor defaults to scope models: the model view from cached probes, catalogs and
prices (runModelReport). It reads no quota, records nothing and refreshes only an
expired cache. scope health runs runDoctor: it states per backend whether a turn has web search,
network, Context7 (with it, whether `CONTEXT7_API_KEY` is set in this process, yes or no) and MCP servers (for Codex it reads `web_search` from app-server `config/read` in its own
directory and keeps nothing else of the answer; the read has its own limit of at most 10 s, and one
that fails or runs out of it is reported as unknown), forces backend/catalog refresh,
reads quota, records an absent default and reads a day-old price list again. Where `migration.json`
exists, it also has a short section `data`: the data directory, its state, the counts, the findings by reason (without claims, locks, temporary files and the size cache) with the first ten names, the other
sessions folders that were read, a warning when the variable names one that exists and was not, and the backups with their paths, and with a last day when they go by themselves (`src/sessions/migration/data-summary.ts`). It opens no
database and takes no lock; a damaged file is a line of it. index.ts and the tool pass the reader in, since diagnostics/ does not import sessions/.
Backend narrows either; the former quota argument is removed. detail full returns
the same report as structured data with redacted strings bounded to 2,048 bytes. prices adds stale; selection lists every model of the
installed diagnosed backends: backend, model, efforts/effortRequired, defaultSource
on the default row, price (output USD per million tokens, matched entry,
exact/approximate/unknown, list source, fetchedAt, stale) and approval
(required, rule basis, reason, rememberable). Without a catalog only the default
is listed. The summary renders the same rows (~ approximate, ? unknown, default
and asks: rule tags) and is bounded to 3,900 bytes, under agy's inline result
threshold; it drops whole rows from the longest list and counts them.

Ready combines execution and auth evidence and available quota. A native quota
read can supply auth evidence, explaining agy's cold not-ready/success discrepancy.
Codex auth is inferred from file/environment presence and its 5-hour/weekly
windows come from app-server account/rateLimits/read (ChatGPT sign-in, no thread);
Claude uses native login status. Unknown readiness is not proof that a turn will fail; successful execution
does not prove universal profile isolation. `src/diagnostics/readiness.ts` decides one state per
backend from these facts (`AX-005`): not installed, not responding (the CLI exists but its
`--version` probe timed out or failed within the caller's deadline, one longer retry included;
never cached, routing reports a retryable `TIMEOUT`, #254), not allowed, cannot run turns (an unsupported CLI version),
signed out, rate limited, quota exhausted, ready, or sign-in unverified (nothing contradicts
readiness, nothing proves sign-in). A turn completed within a day on the same CLI installation
is sign-in evidence for the model it ran; doctor reports it as the last turn.

## Review contract

Review resolves the scope and supplies a snapshot identifier incorporating SHA-256 of the
resolved commit ids (commit, branch and range scopes) or of the collected diff and workspace
input (uncommitted and staged), with the omissions. When `projects` applies, the project profile
is resolved once from the ORIGINAL workspace before `findCompletedReview` and never from the
snapshot copy, and its commit SHA and content hash are part of `ReviewIdentity` so a verdict
reached under another profile is not reused (#335). The requested envelope ends with `CHECKS`;
the server owns the terminator (owner decision 2026-10-18, `ENVELOPE-001`).

**Snapshot copy (#213).** A reviewer runs in a separate repository copy of exactly the reviewed
state (`src/review/snapshot.ts`): uncommitted changes become a commit of a temporary copy of the
index plus untracked files within the review bounds, staged changes a commit of the index, and a
commit, branch or range scope its target revision. Each review allocates a new unique directory
(`<key>-<id>`) under the temporary snapshot root (`c8wt`) via exclusive non-recursive
`fs.mkdirSync` (failing if it exists; never reused), so concurrent reviews of the same workspace
run independently in their own snapshots (#290). An owner record (`.coagent8-owner.json` with
`pid`, `pidIdentity` (the process identity, when the system tells it), `serverId`, `startedAt`,
`workspaceKey`, and pin ref names and expected SHAs) is written
inside that freshly created directory, proving CoAgent8 created it; there are no sibling `.owner`
markers, claim files, or rename-based reclamation (#287). Empty Git template (`tpl/`), empty hooks
(`hooks/`), and a snapshot-owned `core.attributesFile` (`attrs`, copying the source's effective
`GIT_ATTR_GLOBAL` / `core.attributesFile` content when present) are created inside the allocation
directory, and the copy is initialized into `<allocation>/repo` with
`git init --object-format=<fmt> --template=<tpl> <repo>` (stripping repository-local Git routing
environment variables such as `GIT_DIR` and `GIT_INDEX_FILE` from every command targeting the copy),
verified with `git rev-parse --absolute-git-dir --show-toplevel` to resolve inside the allocation,
linked to the source repository's object store (and any source `objects/info/alternates` resolved
absolute) via `objects/info/alternates` plus a copy of `shallow` when present so shallow
repositories work, configured locally with the workspace's effective checkout settings
(`core.autocrlf`, `core.eol`, `core.symlinks`, `core.ignorecase`, `core.longpaths=true`, and
`core.attributesFile` pointed at the snapshot-owned file inside the allocation, never at the
source's external attributes file), given a copy of the source's `info/attributes` (if present),
checked for checkout filters, and checked out detached with
`git -c core.hooksPath=<hooks> checkout --detach <commit>`. When the reviewer backend
runs inside a snapshot copy, its process environment also strips repository-local Git routing
variables (`REPOSITORY_LOCAL_GIT_ENV_VARS`) and sets `GIT_NO_REPLACE_OBJECTS=1`; replace objects
are disabled across collection, materialization, verification, the reviewer backend process, and
reviewer prompt commands (`--no-replace-objects`) so source and copy always see identical commits
and patches. When a session continuation runs in a different snapshot directory (or falls back to
the workspace after a recorded snapshot turn), backends whose native sessions are bound to `cwd`
(`nativeSessionBoundToCwd`, such as Claude Code and agy) start a fresh native session (without
passing the earlier native thread id) and persist the new native id together with the new
`snapshotName` (or clear `snapshotName` when falling back to the workspace) in the controller's
post-turn session update under its turn lease, while a failed fresh turn leaves the session
unchanged; backends that accept `cwd` per turn (Codex) resume their thread in the new directory
and still persist the new `snapshotName`. The name is stored whenever the thread id is, also for a stopped turn. Short-lived pin refs in
the user's repository (`refs/coagent8/review/<rootHash8>/<name>/head` and, when a base exists,
`refs/coagent8/review/<rootHash8>/<name>/base`) are created create-only in one transaction (`update-ref --no-deref --stdin`)
and deleted with their expected SHA (`update-ref --no-deref -d <ref> <sha>`) to protect the
borrowed commits from garbage collection for the review's duration; nothing is registered in
`git worktree list`, and no repository worktree lock, per-repository lock, or `git worktree prune`
is used. Registered worktrees from earlier versions (`0.8.x`) are never touched by the new code
and are left for `git worktree prune` / the user. At the start of a review, best-effort stale
cleanup starts in the background (not awaited on the review path, tracked in `activeStaleCleanups`,
errors logged; never fails the review) and scans directories of this workspace under `c8wt`: any
directory whose owner record shows a dead process (or an empty directory with no valid owner record
that is older than 24 h; non-empty directories with missing or invalid owner records are left alone)
has its pin refs deleted with expected SHAs, is renamed out of the way, and has its recursive
removal started in the background (tracked in `liveAllocations` and never awaited in the review
path, ignoring `ENOENT`); stale cleanup also sweeps `git for-each-ref refs/coagent8/review/<rootHash8>/`
in the source repository and deletes (with expected SHA) any pin of this snapshot root whose
directory is absent or whose owner is dead. An owner is dead when its PID is free or names a process
with another identity; a record without one (of an earlier version) is judged by its PID. `review/`
does not import `sessions/`, so the caller of `withReviewSnapshot` supplies both functions
(`ProcessLiveness`). Unmarked directories and snapshots of live owners are
never touched. A repository whose
attributes name any filter (Git LFS and the like, in any attribute file the snapshot has,
`info/attributes`, `core.attributesFile`, or the system or global file Git reports), submodules,
untracked files over the bounds, a revision without the workspace's subdirectory or a failed step
keep an uncommitted or staged review in the workspace with a warning; no filter runs. A commit,
branch or range review is refused in those cases (`POLICY_DENIED`, no model turn), because the
workspace may not hold the reviewed state and comparing it could run a filter. Line endings follow
the repository's attributes, as in any checkout. After the turn (also after a cancellation),
cleanup deletes the pin refs, then the allocation directory (racing `fs.promises.rm` against one
monotonic deadline from `performance.now()` bounded by the call budget's remaining teardown
allowance and letting slow removals finish in the background); failures are logged, not thrown,
and server checks still run in the workspace. Review Git commands (collection, snapshot
materialization and line counting) are bounded by the call's execution budget or teardown budget
during teardown (`reviewGitTimeout`), keeping 15 s only when no budget exists (#286). The check
after each turn has its own deadline, shared by all its commands: the execution time the call has
left, at most 60 s, and never less than the teardown allowance, so that a turn that used up the
execution time can still be checked; a cancellation ends it (#460). The snapshot is a working directory, not a boundary: the reviewer is told to leave
the workspace alone, and nothing stops a change until #215, but after every turn the server checks
(`snapshotChanged`) that the snapshot still shows the reviewed commit with unchanged local Git
configuration (`.git/config`), no index flags (streamed line by line from
`git -c core.quotePath=true ls-files -v --stage` so large indexes are not cut at the 4 MiB buffer bound,
#345), no tracked file changed, and no new or modified `.gitattributes`, `info/attributes`, or
snapshot-owned `core.attributesFile` (configuration and attribute files read with a 1 MiB cap,
failing closed on symlinks, non-files, oversized files, or any error other than `ENOENT`, with
`.git/config` required to exist). Any non-ignored untracked `.gitattributes` (matched case-insensitively on `win32`
and `darwin`) blocks. An ignored one blocks when it appears in a directory of the reviewed patch
that held none when the snapshot was made: the root and every directory of the reviewed commit and
of its base, which holds the deleted and renamed-away ones.
The file system is asked directly (`lstat`; an error other than a missing file blocks), so ignore
rules, letter case, Unicode forms and nested repositories cannot hide one (#306). In any other
directory it cannot affect the reviewed patch, so ordinary new untracked files (such as test or
build outputs), ignored non-attribute files and an ignored `.gitattributes` in, for example, an
installed package in `node_modules` do not count (#292, #306); a turn that changed tracked state,
local Git configuration, attributes, set index flags or moved HEAD cannot end READY.

**The change as in a chat (`REVIEW-002`, owner decision 2026-12-01, #282).** The reviewer is asked
for the change the way a person would ask an agent in a chat. The prompt holds no diff text and
no diff file: it names the scope, the Git command that shows the change where the reviewer runs
(`reviewCommands`), the changed files (all of them up to 300, otherwise the command that lists
them) and the focus, the server checks and the envelope. In a snapshot, HEAD is the reviewed
state, so every scope is `git --no-replace-objects diff <base> HEAD`, where the base is the first parent of a reviewed
commit, the start or merge base of a range or branch, or HEAD of the workspace for uncommitted and
staged changes; a root commit is `git --no-replace-objects show --format= HEAD`. Without a snapshot, which only
working changes allow, the prompt names the workspace's commands (`git --no-replace-objects diff HEAD` and the
untracked files, or `git --no-replace-objects diff --cached`). The commands show every changed file;
generated ones (lockfiles, source maps, `dist/`) are named as generated, for the reviewer to check
that they agree with the rest of the change, and their contents bind working changes. The prompt always asks for a full, neutral review of every changed file; the caller's
`task` adds a focus to it and never narrows it, so a coordinator asking whether a fix closes a
finding still gets the whole change reviewed. Once the snapshot exists and before the turn, CoAgent8
inspects up to 50 path-like words in the first 64 KiB of `task` (words are split at
whitespace, so a path with a space is not recognized; up to 512 characters each, skipping URLs,
`.env` files and paths in the reviewed diff) via async metadata probes under a 1 s overall deadline
(`src/review/instruction-paths.ts`, rejecting Windows UNC/device paths after resolution,
symlinks/junctions via `lstat`, and drives outside the workspace, repository and home directory)
and adds a non-blocking warning naming at most three redacted paths as written when they refer to
existing regular files absent from the reviewer's copy (mapped against the repository root in a
snapshot, or against the workspace without a snapshot) so callers can pass the text inline when
needed (#333). The reviewer
reads the change and any other file with its own tools, in one session however large
the change is; nothing splits it, and COVERAGE: PARTIAL still blocks. A reviewer may still stop
before it has read everything (Codex did after 146 s on 83 files, 2026-12-02), so a turn that ends
with the reviewer's own PARTIAL coverage, completed and without denied access, is continued in the
same session, as a person would ask it to finish: the next turn asks it to read the files it has not
read and answer for the whole change. It stops at COMPLETE, when the call's budget ends, or after
`review.maxContinuations` turns (any whole number, default 3, 0 turns it off); each turn is charged like any other. A
continuation that fails keeps the earlier turn's findings, and one cancelled or out of time ends the
call that way with them as its partial answer. A continued answer keeps the earlier turns' warnings as
a [later turn](#earlier-turn-warnings) does. For uncommitted changes with staged parts the prompt also
names `git --no-replace-objects diff --cached` to run in the workspace, whose path it gives as a JSON string, since the snapshot holds each file's final state and a
commit records the staged one. The only bound on the
size of a change is `review.maxDiffLines` in the configuration, unset by default: when the user
sets it, a change with more added and removed lines (Git numstat of what the commands show, every
line of each untracked file) is refused before any turn (`INPUT_LIMIT`).
A commit, branch or range scope resolves its commits once, at collection, and binds by their ids,
so no byte budget makes its input incomplete, a branch name that moves during the call does not
change what is reviewed, and the work tree beside it is no part of its identity: without `checks`
its review reads only the snapshot and does not require the work tree to hold the reviewed commit
(#281); with `checks`, which run in the work tree, it still does. A merge commit is compared with
its first parent, not Git's combined diff. Binary files of a commit, branch or range are named by the reviewed commit's
attributes (`--attr-source`); Git before 2.40 has no such option and uses the work tree's. Uncommitted and staged changes are still collected as
text to bind them (4 MiB per Git command, 3 MiB in all), and above that their input is incomplete.
This replaces the diff file and its end mark (#214, #247) and the review in parts with a synthesis
turn (2026-11-03): a part of up to 200,000 characters was more than Codex shows a model of one
command's output (about 10,000 tokens), so reviewers saw only some of each part and answered
PARTIAL, and the end mark proved only that the last line was read.

**Checks in review (`REVIEW-003`, owner decision 2026-11-03).** A reviewer's own CHECKS line is not
evidence (since #211 it may run commands, but the server does not observe them). `review` takes
`reviewer_checks` (`"none"` | `"run"`, #296), defaulting from `review.reviewerChecks` in `config.json`
and itself defaulting to `"none"`. With `"none"`, the prompt instructs the reviewer to read the change
with Git, files and searches only, not to run typecheck, tests, builds or other project commands, to
rely on the server `checks` results when given, and to report `CHECKS: not run by the reviewer`; the
envelope gate accepts that line as unrun checks without turning the verdict into `NOT_RUN` or `BLOCKED`
for that alone, and when server `checks` are present the caveat reports plainly that the reviewer
ran no checks alongside how many server checks passed without claiming which check kinds they
covered. With `"run"`, the reviewer may run project commands in its snapshot as before. `review`
takes `checks`, approved like those of the
`delegate` loop (an exact entry of `allowedChecks` or the user's form). The server runs them in
the work tree, which `assertReviewWorkspace` has made the reviewed state, before the turn; a check
that changes the collected input is refused before any turn. Their results go into the prompt,
fenced as data, and in the gate a check that did not pass blocks whatever the reviewer reports.
The reviewer maps them to typecheck and tests; a kind none of them covers stays NOT_RUN. A review
with checks is never answered from an earlier verdict, and the work tree is checked again after
them, also for staged and revision scopes.

### Tester review and test edit flags

A tester review is a `review` with `checks` (#325). Its contract is detection, not protection, since
turns run on the host (#208):

- Asked: the reviewer says whether the checks exercise the change, with or without a flag below.

- Told: the reviewer is told to leave the workspace as it found it.
- Observed: the server compares the reviewed state after each check and after the turn; a change of it
  refuses the turn or blocks READY.
- Not observed: ignored files, edits undone before the comparison, files outside the repository.

Before the turn the server reads one more diff of the reviewed state (`git diff -U0 -M`, streamed, in
the snapshot when there is one) and flags, with path, line and rule name and never source text:

| Rule | Flagged |
| --- | --- |
| `test-file-deleted` | a test file is deleted; a rename is no deletion |
| `assertions-removed` | a test file lost assertion lines, with its removed and added counts, net losses first; an identical line added anywhere in the diff cancels one |
| `skip-added` | a test file gained more markers than it lost: skip, todo, only, expected failure, assumption; a Rust marker counts in every `.rs` file |
| `ci-changed`, `runner-config-changed` | a CI file or a test runner's own configuration file changed |
| `fixture-changed`, `snapshot-changed` | a fixture or snapshot file that existed before changed |

The patterns cover node:test, Jest, Vitest, Mocha, pytest, unittest, Go, Rust, and JUnit 4, 5 and 6,
with the usual test paths of each. At most 50 entries are listed, then the total. The request asks the
reviewer to say for each entry whether it is justified, an unjustified weakening being a P1 or P2.
The gate does not read these answers: flags never block,
and a READY names their number. A review in a session, a later round and the review of a delegate loop
scan the same way. A scan that fails is a warning, the request says that nothing was scanned, and that
verdict is not reused; a cancel or a timeout ends the call. A scan also fails for a change with more than
100,000 assertion and marker lines, or more than 100,000 files that can give or cancel a flag, and when
an untracked file that was collected can no longer be read as a bounded regular file.

Limits: it is a line match, not a parser, of the first 4 KiB of each changed line. It can flag a harmless edit, and it does not see a test
weakened without removing an assertion line or adding a marker, a test renamed to a path no runner
reads, Rust assertions outside `tests/`, settings in shared files such as `package.json` or
`pyproject.toml`, a test directory or marker a project names itself, or a file that Git's attributes
call binary.

The envelope the reviewer writes (the server writes `SNAPSHOT: <snapshot>` after `REVIEW` and appends `END_REVIEW`):

~~~text
REVIEW: <turn>
COVERAGE: COMPLETE | PARTIAL
VERDICT: READY | BLOCKED
[P1|P2|P3] <file>:<line>
Problem: <description>
Evidence: <file:line evidence>
Fix: <action>
CHECKS: typecheck=<PASS|FAIL|NOT_RUN>; tests=<PASS|FAIL|NOT_RUN>
~~~

The gate requires complete input/output, recognized fields and an
end, COMPLETE/READY and no literal [P1]/[P2]. Such a tag blocks anywhere in the answer, so every
review request asks for tags only at the head of a finding that is open now (#477). The prompt does not ask the model to
copy the snapshot hash (#285): an envelope without `SNAPSHOT` is complete, any
model-written `SNAPSHOT` line is ignored by the gate, and the formatter writes
`SNAPSHOT: <snapshot>` (replacing any model-written line or inserting it after `REVIEW`).
A finding header that lost its brackets
blocks as well: a line that, after Markdown list, quote, heading or emphasis marks,
opens with P1 or P2 and cites a `<file>:<line>` (`P2 sum.js:4`, `**P1:** a.ts:10`).
Prose that does not open with the severity or cites no location does not block; the
check errs towards blocking. The end is a model-written `END_REVIEW`
(once, last) or, without one, `CHECKS` as the last line of a turn that ended with a
normal terminal event, untruncated and without a reported length stop; the returned
envelope then ends with a server-appended `END_REVIEW`, so clients see the same shape.
A reported length stop (Claude Code `stop_reason: max_tokens`) blocks with either end and
leaves the review unjudged, so it can be retried. Codex and agy report no stop reason; for
them `CHECKS` last and the terminal event are the evidence, and a model that writes
`CHECKS` before its findings and then stops cannot be detected. Any FAIL blocks; after
server `checks`, their results count instead of the reviewer's. Runtime
scopes require both checks; a reviewer's NOT_RUN does not block and the server verdict names the checks it did not run:
`Verdict: READY (typecheck and tests not run)`. A reported PASS is not evidence
either; the author runs the checks locally and CI on the pull request (owner
decision 2026-10-11, replacing the AX-007a BLOCKED verdict).
Errors, refusals before any turn (`POLICY_DENIED`, `INPUT_LIMIT`, etc.), timeouts,
cancellations and rate limits where no turn was judged report `Verdict: NOT_RUN (<short reason>)`
instead of `BLOCKED`, in sync and async results, the task record and `wait` (#284).
When a continuation turn fails, times out or is cancelled after an earlier turn was already
judged, the earlier judged verdict (`BLOCKED` for `PARTIAL`) stands alongside the error or
warning. `NOT_RUN` is never recorded as a completed review for repeat reuse, and the
server-owned delegate loop treats it as a failed review round.
A judged review (complete, untruncated envelope for the collected snapshot)
without server `checks` stores its snapshot, target, hash of the `task` (`instructionsHash`), effective `reviewerChecks`,
model, effective reasoning effort (`null` when none applies or when the adapter
folds effort into the model name via `effortReplacesModelSuffix`, as agy does;
otherwise explicit or session-kept effort, else applicable
`backends.<id>.defaultEffort`, else for Codex `probe.config.defaultReasoningEffort`
when present, else for Claude its inherited `CLAUDE_CODE_EFFORT_LEVEL` from the
turn environment when present, which also applies instead of an effort Claude
Code does not know, compared in lower case, #307), active project
profile identity (when present, #335) and server verdict in its session record. A later request in the same workspace with the
same snapshot, target, `task`, effective `reviewerChecks`, resolved
backend, model, effective reasoning effort and project profile, without server `checks`, after a review
with complete coverage, while that
session is live (2 h retention) and unless a message asked for the round (#494), starts no model turn, asks no consent and
answers with a bounded reference to that session and its verdict; records
written before `instructionsHash`, `reviewerChecks` or `reasoningEffort`
existed never match, so an upgraded server runs one fresh review. The record
exists with history off; when the sessions cannot be read then, a warning is added and
the review runs (AX-007c).
After a turn on working changes the workspace is collected again; changes or failure
block readiness.
The gate itself does not prove the model's PASS claim, comprehensive scope or
release artifact hashes; only `checks` the server ran before the turn (REVIEW-003,
above) are server-observed evidence. Independent evidence is still required.

**Git starts (#492).** A start of Git costs 32 to 46 ms on a quiet Windows computer and up to
230 ms on a busy one, more than most reads of a small review. So one collection asks each question
once (`createGitAnswers`), independent reads start together (`settleReads`, which waits for all of
them, so none outlives a failure), and the settings of a snapshot copy are written to its new
`.git/config` in one write. A review of one small file started Git 75 times for uncommitted changes, 90 for
staged ones and 41 for a commit; it is 51, 52 and 31 now, and a test holds these bounds. These
repeats stay on purpose: the collection after a turn and after each server check, the reads of the
copy after the turn, the filter search in the workspace and again in the copy before its checkout,
and the check that the new copy lies inside its allocation.

Git stdout: 4 MiB per command, except the index listings (entry modes, stages and flags),
which are read line by line at any size (#345, #375); composed snapshot: 3 MiB; each untracked
file: 256 KiB. Omissions/truncation block READY. Dist/maps/lockfiles are named as
generated (`REVIEW-002`, above); release artifacts require separate coverage. Gitlink contents, unmerged entries
and submodule limitations prevent complete approval; hidden index flags refuse
review. Binary files are named instead (owner decision 2026-10-20, `FEEDBACK-070d`):
a model cannot review their bytes as text, so they do not make the input PARTIAL.
They come from Git's `--numstat`/`--raw` output, never from diff text a file could
imitate, with workspace-relative paths; an uncommitted review compares the index and
the working tree separately. The prompt lists each with its status, the snapshot
digest binds the Git blob id of every reviewed state (working files hashed by
`git hash-object --no-filters`, a bounded Git call, only when lstat shows a regular
file), a binary without an identity, such as one replaced by a symlink, makes the
input PARTIAL, and READY
states `N binary files not reviewed`, as it names checks that did not run. Changed-path classification uses NUL-delimited paths/rename sources.

A committed scope without server checks does not need the workspace to match it
(#281). With them, revision/range/branch tracked files must match it. Staged
changes must match the index. For these scopes untracked files are a mismatch, and
a mismatch fails before a backend probe.

## Sessions and history

Every current execution needs a workspace/provider-bound stored session and lease;
`activePid` records the CoAgent8 server process owning the active turn, not the
backend CLI child PID. Explicit invalid/busy handles fail closed. Continuations retain
model and effort; changing model does not inherit effort. Idle records expire after
two hours, rate-limited ones two hours after their reset time, counted up to 8 days ahead; archive retention is
seven days. No implicit auto-resume or ephemeral mode exists. Close retains history
unless delete_history is requested. Expired archives are removed by the first history
flush of a turn and by the close of an open session, with coagent8_HISTORY=off too
(#422). delete_history needs no loadable history (#421): the owner is what the stored
history and the session record name, and one of them naming another workspace refuses. The sweep of a close with delete_history leaves the
history of that session to this removal, so the answer says that it was removed. A
failed history removal does not keep the stored task texts, and the answer reports
both.
`projectInstructionsHash` on the session record keeps the SHA-256 of the project
instructions the session's native thread holds (absent = none, a value that no text
has = not known; #335). With `wanted` (hash of current non-empty instructions, else
none) and `held` (none on a fresh native thread, else the stored hash), nothing is
added when `wanted` equals `held`; when they differ, a fresh `native` turn (Claude
Code `--append-system-prompt-file`) delivers them natively, while a fresh `prompt`
turn (Codex, agy) or any resumed turn places the instructions before the task text (or
one line saying earlier instructions no longer apply when `wanted` is none). A resumed
Claude Code turn also passes non-empty current instructions in
`--append-system-prompt-file`, changed or not: the CLI keeps the system prompt it
recorded until a compaction and then takes the current launch's (#363). `wanted` (or
clearing the field) is stored only when the turn succeeds, and a failed fresh turn
whose thread id is saved clears it. A failed resumed turn that put the block or the
line before the task text stores the value for not known, since the thread may or may
not have heard it, so the next turn sends the current instructions or the line again
(#396); otherwise it keeps the stored value. A turn stopped before its adapter is
called, or whose result says `notLaunched` (#409), keeps it too; in any other failed
turn a refusal before the prompt is sent cannot be told apart and counts as sent. A
normal shutdown records the stopped turn like any other; a server that crashes or is
killed writes nothing, so the stored value stays. Claude Code hooks come from the
commit resolved for each turn.

Session, task and root records, the claims of request ids and the writer records of a work tree change
through one operation, `updateRecord` (`src/sessions/record-update.ts`, #380), and so does the removal of
old ones. It asks whether the processes a record names still run before it takes the record's lock (a transaction of the database, or a lock file for a writer record), because
the answer can start a program on Windows and macOS (#417). Under the lock a synchronous function decides on
the record as it is then, with those answers alone. When the record names a process (PID and identity) that
was not asked about, nothing is written and the update starts over; after 64 attempts in all it fails with
`SESSION_BUSY` and the advice to try again. A refusal can store
what it counted before it is thrown, as a refused root call does. A new record, a running task's own
record and its end are written without a condition, by the one call or server that owns them, and a new
session whose turn could not be acquired is removed by the call that created it. The exception is a new
session record that continues a CLI's own session: `continueNativeSession` looks for a live record of that
session and creates one in the same update, so servers that do it at once get one record.
On Linux and macOS the holder of a writer record also rewrites it without the lock just before and
after it starts a worker process (`writeState` in `src/sessions/writer.ts`): synchronously, after
checking that the record still has its token, and by a rename, so a reader sees the old or the new
record. No other call replaces or removes the record while the process it names lives and its writer has
not ended, and the holder stops these rewrites before its own release changes the record. When the
rewrite before a start fails, the worker is not started; when the one after it fails, the record keeps
its mark of a starting worker until a later write or the release, and that mark refuses a takeover.

### Where the state is kept

Sessions, tasks, roots, the claims on a request id (#381) and the history (#382) are in one [SQLite database](#sqlite-database),
`<data directory>/coagent8.db`, for every user (#383). No option keeps them in files. `src/sessions/record-store.ts` says what the
modules that own the records need from it, `database-store.ts` does it with one row for each record, and `state.ts` opens it.

The module that owns a record validates what it reads; a store refuses at most what it cannot keep or
interpret, and one damaged record does not affect the others (#412). A list leaves out a record that it cannot
read, unless an end note answers for it. A sweep of expired sessions, old tasks or old roots awaits one
removal after another (`src/sessions/record-sweep.ts`, #449); it names a task or root that is damaged, or
any record whose removal failed, in a warning, leaves it in place and goes on. Only an error that concerns
the whole database, such as a used up wait for other writers, ends it, since each further removal would
meet it too; the turn or task that started the sweep goes on with a warning. Closing with `delete_history`
names the tasks for which the removal of texts failed, and is then an error. The lookup of the root of a
session or task returns a healthy match; without one it fails while any root cannot be read, because that
root could be the one and its limits would be passed. Records are read synchronously. The
[history](#history) differs in both: its store validates each event it returns, and its reads are
asynchronous. `updateRecord` works on a `RecordPlace`, which runs the decision inside `transact`, or under the lock of
the file for the writer record in the Git directory; a refusal commits what it counted before it is thrown.

`openState()` opens the database for every read and change of the state. The server awaits it in each call of
a tool other than `doctor` and `issue` (also as `run` with `action: "issue"`), after the arguments are checked and before a
consent form or a turn, and when a resource is read. Neither the server start nor these two tools load `node:sqlite`.

**The first opening moves the data** of 0.8 into the database (see [Moving](#migration-of-the-08-files)), or
creates an empty database when there is none. Calls that arrive meanwhile join the same opening. A cancelled call ends only its own
wait; the migration goes on for the others and for the next call. A migration or database that fails, fails the call with
its error, and the next call tries again, so no restart is needed.
The activity file of the waiting call names the format `sqlite`, so that servers which wait for the same
migration do not wait for each other.

A client asks for lists by itself, so a list moves nothing: `tools/list` and `resources/templates/list` need no state, and
`resources/list` opens the database only when the migration has finished. Otherwise it shows `coagent8://sessions` alone.

An open database stays open until the process ends, or until it is retired by an export, or moved, deleted or replaced,
which only POSIX allows. The transaction that notices this fails, and the next call opens the state again: it uses the database
that is there then, or reports what is wrong. Nothing polls for it.

`coagent8 session` opens the state as the server does. `coagent8 wait` only reads and moves nothing. Until a
database is published, and after an export, it reads the task from the folder of 0.8 (`migration/legacy-task.ts`); after a finished
migration a missing database is an error. Each look at the task chooses again, so a wait goes on while the data is
moved. While the folders are on their way a task that is not found is waited for, until the deadline of the wait. A
database that cannot be used is tried again for 10 s and then reported, unless an end note answers for the task.

The shutdown of the server and the end of `coagent8 session` first cancel a migration that runs and wait until it has put the folders
back. A call that arrives after that begins no other one and fails with `ABORTED`. Once the database is published the migration can end before its last step, which the next call completes. Then they close the state, as the end of `coagent8 wait` does; an open one
keeps no process alive.

In the database:

- the `result` of a task is a column of its own, and a list of tasks never reads it;
- the tasks of one session are found through an index; workspaces are compared with
  `canonicalPath` in code;
- the retention counts from `updated_at` and `created_at`;
- a record or result over 8 MiB is refused when it is written, so a task whose result is
  longer ends with the short note of `writeFinalTask`;
- `coagent8_SESSIONS_DIR` (or the older `coagent8_SESSIONS`) only names one more folder of 0.8 whose sessions are read into the database.

Closing a session with `delete_history` ends with a checkpoint, so that the removed history and task
texts are neither in the database nor in its log. When another process still reads after 5 s, the
answer says that they can still be on the disk and that the same call removes them. The session is also removed from
what the migration left, see [Backups](#migration-of-the-08-files).

These stay files: `config.json`, models, prices, quota, setup records, project
profiles, the runtime, the writer record in the Git directory, the activity of servers and end
notes. `activity.ts`, which the VS Code extension uses,
imports no database.

### Migration of the 0.8 files

The first call that needs [the state](#where-the-state-is-kept) runs it. `coagent8 data`
(`src/sessions/data-cli.ts`, #475) shows it, runs it on its own and exports the data back; see
[the command](#management-and-integration-commands).

**Reading.** `readLegacyState` (`src/sessions/migration/legacy.ts`) reads the folders `sessions`,
`delegations` and `history` that 0.8 writes, each given as a path, since they can have other names by then, and any other sessions folders. It
gives the records, then the histories, one after another with the time of the last write, and changes
nothing on the disk: it takes no lock, cuts no torn line and keeps no cache, so an import needs that nobody writes to the three folders of the data directory meanwhile.

- A record is given as it is stored, checked by the validator of its owner; an expired one is given too.
- A history has every event that its log or its snapshot gives, whatever the times of the two files say: one of them
  can be a restored copy, and a log that was begun next to a snapshot lacks the earlier events. An event that both have
  comes once; of a message that both have, the later state counts. Where the snapshot has everything, the
  history is the snapshot. A damaged log gives the events before its damaged line.
- An event whose number is not greater than the one before it, which two processes writing to one session leave, gets
  the next number.
- Of the files of one session in several folders the valid one modified last counts, on a tie the one in `sessions`; the others are findings. A damaged one counts
  only when there is no valid one. Servers can
  work in the other folders, so a record that vanishes there is passed over, and only records are looked at.
- What is wrong with a file, or why it is left out, comes as a finding with its name and the reason
  (`LegacyReason`). A damaged record has its handle there.
- A file that the system refuses to read is no finding: it is tried again for 2 s, and then the reading ends with
  an error that names it.

`tests/fixtures/migration/` holds what the published 0.8.3 and 0.8.4 stored with the fixture CLIs, and the
script that records it. The time of each file is part of the data, because the retention counts from it and 0.8
reads the newer file of a history.

**Import.** `importLegacyState` (`src/sessions/migration/import.ts`) creates the database of a data directory
with everything the reader gives, as the initial content of a new database (see
[SQLite database](#sqlite-database)): there is either no database or a complete one, so a failed import is repeated.
The caller makes sure that no server writes to the three folders of the data directory.

- Records and events are stored in the layout of the database. Tasks, roots and histories keep the time of the last
  write of their files, so their retention goes on. A history keeps the sequence numbers that the reader gives, and its revision; its events are not combined again.
- A damaged record of a session, task or root, or a folder or a link without a target with its name, becomes a row that its reader refuses as damaged. So
  a `request_id` stays taken, and the lookup of a root fails instead of lifting a limit.
- Claims, locks, temporary files and the size cache are left out. End notes are not read: they answer for a
  running or damaged task as before.
- Each item is read back and compared, and at the end the sessions, tasks, roots, histories and events are counted. A
  difference, or a listed file that is gone when it is to be read, ends the import with an error that names it.
- The last transaction stores the entry `migration` in `meta`: the id of the migration, the time, the version, the
  other sessions folders, the counts and the findings. `readMigrationEntry` reads and validates it.
- An import that finds a database reports it when its entry has the same id, also when another process published
  it in the same moment. With another id or no entry it is an error, and the database keeps its data.
- Cancellation is noticed between two steps. Histories are stored in transactions of about 10 ms with turns of the
  event loop between them; the parsing of one history, one record and a disk sync are not divided.

**Moving.** `migrateLegacyState` (`src/sessions/migration/migrate.ts`) does the whole migration of a data directory.
It returns once the database holds the old data and no server of 0.8 can write to the old folders; a later call only
checks that. It moves, fences and deletes only the folders `sessions`, `delegations` and `history` that are directly in the data directory, and puts these names on the disk, each beside its folder:

| Name | What it is |
| --- | --- |
| `<data>/migration.json` | The id and the state: `intent` before the first folder is moved, `done` once the database is published, `exported` after an export. `intent` also names the folders that were there at the beginning. `others` has the real paths of the sessions folders elsewhere, and `previous` the state `exported` that a migration takes back. With `done` and `exported` also the report, and with `intent` once a folder is merged after the publication |
| `<folder>.backup-0.8-<id>` | The old folder as it was |
| `<folder>` | The fence: a file with the id and the name of the backup, at which 0.8 fails |
| `<folder>.fence-<id>` | A fence before `link` publishes it |
| `<folder>.older-0.8-<id>-<n>-<name>` | A file that lost to a newer one of the same name |
| `<folder>.expired-0.8-<id>` | A backup whose content is being deleted |
| `<data>/migration.lock` | The empty file of the lock; it stays |

The report has the counts by kind, the number of findings by reason, the first 50 by name except for claims, locks, temporary files and the size cache. It can be shown without opening the database, whose
entry has the findings of the import without this limit. A `migration.json` without a report is valid.

Before the lock file is made, and again under the lock, `preflight` refuses a new or interrupted migration that could not succeed: when one of the three folders is a link, when the data directory is on
a [network file system](#sqlite-database), when the data directory cannot be written, when another sessions folder that is to be read cannot be or has running work, or when the
disk has less free space than twice the size of the old files. An interrupted migration and one whose database is
published go on without the check of the space. On Windows the check of the write permission does not see
access control lists or a write-protected disk; there the first change fails and is undone.

The sequence runs under a [lock of the operating system](#locks-of-the-operating-system) in the data directory. Another
process waits up to 2 minutes for it, then gives up with `SESSION_BUSY` and has moved nothing. The steps are:

1. Wait up to 30 s for running work, which is read from activity files, sessions, tasks and claims, and until the last
   write is 5 s old.
2. Write the intent, then move and fence `sessions`, look for running work again, and do the same with
   `delegations` and `history`. Work that began meanwhile puts the folders back, and the wait goes on.
3. Import from the backups, publish the database, and write `done`.

A failure or a cancellation before the publication puts everything back, `sessions` last and then the intent. Moving
the folders back needs no space on the disk. After the publication nothing is undone. When a process
ends in between, however it ends, its lock is free, and the next call goes on from what it finds:

| Intent | Database | Next step |
| --- | --- | --- |
| none | none | Begin; a backup without its folder and without a fence becomes the folder again |
| `intent` | none | Go on: a moved folder gets its fence, one that was created again is merged into its backup, the newer file wins |
| none or `intent` | with an entry | Put missing fences back and write `done`; an error when the intent has another id and its folders are moved |
| `done` | with the same id | Nothing, or put a missing fence back |
| `done` | none, or of another id | Error; never a second import |
| any | without an entry | Error |
| none or `done` | retired | Error: the export has to be repeated |
| `intent` | retired | Error; the export is refused as well, since the migration has not finished. The database keeps everything |
| `exported` | any | Error, unless the caller asks for the data back; see the export below |
| `intent` after an export, no folder moved | none | As `exported` |
| not valid | any | Error |

**A renamed or copied data directory** has its folders, fences, backups, retired databases and an interrupted migration or export with it, and each
goes on there: no path of the three folders is stored, and a backup is found by the id in the fence. Two copies are refused, with nothing changed: one that was
made while a migration ran and lacks a folder that was there at the beginning together with its backup, and one that has fences and neither the
database nor the backups.

**Another sessions folder**, which `coagent8_SESSIONS_DIR` (or the older `coagent8_SESSIONS`) names, is only read (`src/sessions/migration/others.ts`): other
data directories can use it. Its records are copied into the database, its files stay, nothing is written beside it, and no lock is taken there. `<data>/sessions` is moved and
imported as well.

- It is noted in `others` by its real path before the first folder is moved, so a run without the variable reads it too. When an interrupted
  migration still has to read a noted folder that cannot be reached, it is refused. A folder that the variable names and that does not exist is no error.
- While its own data directory moves it, nothing is at its place for a moment. A noted folder is therefore looked for again for up to 2 s before it counts as one
  that cannot be reached. One that was away right before the publication refuses it, also when it is back: the import can have read it as empty.
- A live holder of a session in a folder that is to be read refuses the migration, before it begins and right before the publication. There is no wait for a quiet moment.
- When a fence stands there, it is the folder of another data directory, and its backup is read. Without that backup a migration that has to read it is refused: the sessions are only in the database of that directory, which has to be exported first.
- It is read once. A later migration, after an export, reads the three folders of the data directory and other folders that are not noted yet, so a session that
  was closed or removed in the new version does not come back. One that was interrupted before the publication still has to read what `others` has and `previous.others` has not.
  File times cannot tell what is new there, since an export gives a file the time of its last use. The preview and the result name each folder that is not read
  again: what was written there since then is not taken over. Nothing is looked at there, so the folder can be deleted.
- When its sessions come from the backup of another data directory, the preview and the result name that backup. While a fence stands there, neither
  of them advises deleting the files.
- A folder of another name inside the data directory is noted by its whole path like any other, so it is not found again after the data directory was renamed.
- A variable that names the data directory, a folder that contains it or one inside the three folders is refused.

Two things are accepted:

- A client of 0.8 that is still open and uses another sessions folder can go on with a synchronous consult or review there, without
  history (probed with 0.8.3 and 0.8.4); everything else is refused by the fences. Those sessions are not in the database, their files stay.
- Other data directories that share the folder keep working with 0.8.

Once the database is published, a folder that an old server created in the place of a deleted fence is merged into the
backup and not imported. Without a backup the folder becomes one. That waits for running work as step 1 does; work that is found right before the merge gives `SESSION_BUSY`. Right before each merge, `migration.json` gets
a finding `merged-folder` with the name of the folder, and `finishedAt` begins again, because the backup has new files.

`previewMigration` (`src/sessions/migration/preview.ts`) says what a migration would do now. It takes no lock, changes
nothing, and returns data, with the other sessions folders, of which those without a path would not be read again:

| `next` | Meaning |
| --- | --- |
| `nothing` | The data is in the database; with its entry |
| `create` | There is no old data; an empty database would be created |
| `migrate` | There is old data; with its size, the counts and findings that the import would count, and the work that runs |
| `continue` | An interrupted migration would go on, or missing fences would come back; with the work that runs and, once the database is published, the folders that would be merged |
| `exported` | The data was exported and stays so until a migration is asked for, which would pass the checks of `preflight` |
| `refused` | The migration would fail with this error, and the data would be as before, also after an export. A link or a file that is no fence in the place of a folder is one of these |

**Backups.** They are kept for 7 days (`BACKUP_DAYS`), counted from `finishedAt`.
After that `removeEndedBackups` (`src/sessions/migration/backups.ts`) deletes them, with their `.older-0.8-` files, and also the backups and the retired databases of
earlier migrations of the same data directory. It begins once in a process for a data directory, after an opening of the state that does not only read, and
the opening does not wait for it.
What cannot be removed is named in a warning, and the next process tries again. The shutdown stops it between two removals.

- It runs under the lock, and only when `migration.json` says `done`, the database has the entry of the same id, and the fences at `delegations`
  and `history` are of that migration. They are not after somebody put the files of an earlier migration back.
- A name is removed only when its id is the one of `migration.json` or of a retired database that is there. Any other backup can be the only copy
  of its data, for example after somebody deleted the database and went back to 0.8 by hand, so it stays until the user deletes it.
  Only names in the data directory are looked at, and links are not followed.
- Folders `.export-0.8-<id>` of these ids go too: an export that was taken back and then stopped leaves them.
- An ended backup gets the name `.expired-0.8-` before its content is deleted, so that no migration takes what a stopped process left of
  it for old data. The retired database of a migration goes last, after its `-wal` and `-shm`, since it tells whose the backups are.
- `doctor` and `coagent8 data migrate --apply` name every backup and retired database that ends with its last day, those of earlier migrations too, and
  the backups that stay until the user deletes them.
- The fences stay. A missing backup is no fault from then on: a call, an export and a further migration need none.

Closing a session with `delete_history` removes its record, log and snapshot from the backups and folders of an export of any migration in the data directory, and the session and its history from the retired
databases with the deletion of their stores (`deleteFromBackups`). It waits up to 5 s for the lock. The files of one migration
stay when one of them or the session's record names another workspace, or when none of these names one; a retired database is judged by itself. Each copy that stays is named with its path and the reason, and the
answer is an error; the history in use is deleted nevertheless. A folder that cannot be searched is named as well. A file
`<name>.tmp.<uuid>` that a killed write of 0.8 left counts as the file it was to become.

In the folders in `others` nothing is deleted, since other data directories can use them: a record of the session there, or in any backup beside such a folder, stays and is named. A folder that is
gone counts as deleted by the user while its parent directory exists; without that a drive can be disconnected, and the folder is named.

The tasks of the session go as well, since they hold its prompts and answers: the whole task file from the backups of `delegations` and their
`.older-0.8-` files, and the whole task from a retired database. Each call reads every task file there once, under the lock. A task goes only when its
record names the session and the workspace of the caller. One of another workspace, and a file that cannot be read, stays and is
named. A damaged file is named only when the handle of the session is in it, since otherwise each deletion would name it. While another
process holds the lock, the backups of `delegations` are named without a look inside. A later export or migration does not
miss these tasks: the export writes the database in use, and the migration reads the folders in use.

**Exporting.** `exportLegacyState` (`src/sessions/migration/export.ts`) writes the database of a finished migration back
to the old folders, where 0.8.3 and 0.8.4 go on with it. It adds these names:

| Name | What it is |
| --- | --- |
| `<folder>.export-0.8-<id>` | The exported folder before it takes the place of the fence |
| `coagent8.db.retired-<id>` | The database after the export, with its `-wal` and `-shm` if there are any |

The id is the one of the migration. The sequence runs under the lock of the migration:

1. Wait as the migration does for running work, now from the activity of every other server and the sessions, tasks and
   claims in the database.
2. Retire the database in one transaction that looks for work in the records again: `user_version` becomes -1, and the
   entry `export` in `meta` keeps the version before. Every connection that was opened without
   `acceptRetired` fails from its next transaction on.
3. Write the three folders beside their places, read them back with `readLegacyState` and compare them with the
   database. Then the entry says that they are complete.
4. For `delegations`, `history` and `sessions`, in this order, remove the fence and rename the folder into its place.
   No turn of an old server starts without `sessions`.
5. Write `exported`, and move the database aside. Windows refuses that while a program has it open; the database
   then stays where it is, retired.

While 0.8 is in use, nothing removes the retired database and the backups of earlier migrations, because the new version does not run
there. They go 7 days after a later migration, whose preview and report say so for the retired database. `coagent8 data export` ends with the path of the database, and says that the user can delete it
once 0.8 works. The commands it and the errors print name the data directory with `--data-dir`.

A failure or a cancellation before the first fence is removed puts the database in use again and removes the written
folders; a look at that fence that fails leaves the database retired. Once the first fence is removed there is only forward: a repeated call goes on, and writes no folder again that is in its place.
Until then neither version can use the data. When `migration.json` is lost meanwhile, the export goes on
from the entries in the retired database.

Tasks, roots and histories keep the time of their last write; a session gets the one of its last use. A file system
that stores whole seconds cannot keep them, so the comparison fails there, and the error names that cause. What 0.8 cannot
take is left out or changed, and the retired database keeps the whole. The report has a finding for it
(`ExportFinding`), except for the mark `incomplete`. For example:

- the mark `incomplete` of a usage, which 0.8.3 refuses;
- a damaged record, which becomes a damaged file, so that its handle stays taken;
- the result of a task that is longer than the 8 MiB 0.8 reads, which a note replaces;
- the first events of a history that is longer than 10 MiB, and an earlier event of a message that is stored twice.

A history is a log from its first event, because 0.8 goes on with the log. The snapshot beside it is
written for the newest histories only as far as the files of all of them stay below the 100 MiB at which 0.8 removes some.

All sessions go to `<data>/sessions`, also those that were read from another folder. When another folder was read, or a variable of the command names
one, read or not, the command says that both variables have to be removed from every client before 0.8 is started, because 0.8 would go on in that folder
without the exported sessions.

The export is refused before the database is retired when an old server has created one of the moved folders again after its fence was deleted, since the files there
would be mixed with the exported ones. The next migration merges that folder into its backup, and the export can then be repeated. When the folder
appears after the database is retired, the export goes on and keeps its files; of two files with one name the newer one is in the folder.

After an export `migrateLegacyState` fails until its caller sets `isAfterExport`, so that a client of the new version
that is still open does not take the data back; its calls fail with that error. With it, a retired database that is still in its place is moved
aside, and a migration with a new id begins. If that one is undone, the state is `exported` again.
When the disk is still too full to write that, the file keeps `intent` with the exported state in it, which counts as `exported` as long
as no folder is moved and there is no database.
A folder that is missing then is empty: a backup from before the export is out of date.

### History

Archive writes are best-effort. Initial/periodic/final failures warn and preserve
execution/answer; coagent8_HISTORY=off suppresses new archives only. Session acquisition
and turn leases remain required; lease release failure is SESSION_INVALID.
Post-turn metadata failure preserves output but disables continuation.

Private reasoning/raw tool stdout/stderr are excluded. A failed tool call keeps only its short `reason`. Bounds: 10 MiB per session,
100 MiB accounted global archive, 100 events/240 KiB per history page (`from: "start"` forward or `"end"` backward); UTF-8-safe
fragments and revision-bound cursors (HISTORY_CHANGED on intervening writes).
Both limits hold before a write. To make room, whole histories are removed, the oldest first, but never
one whose session has a running turn; those older than 7 days go at the first flush of a turn and when an
open session is closed.

`history/writer.ts` combines and redacts the events of a turn, `history/store.ts` says what they need from
the database, `history/database-store.ts` does it, `history/reader.ts` reads and `removal.ts` removes.
A streamed part continues its message, and
a complete message replaces what was streamed of it, at the position of the first part.
The server stores what a turn did every 250 ms, in one append or transaction. A killed server loses at most this
interval, and what the redaction held back at the end of a streamed message.

A finish of a tool ends every start of its id in the turn, and of the starts without a finish the latest one is the
running tool. No tool runs in a turn that has a `turn_finished`, whatever was stored after it.

A Codex tool item with a status field succeeded only as `completed`; `webSearch` has none and is
finished when it completes. A failed finish can carry `reason` (#227): one line of at most 300 bytes,
terminal sequences removed and then redacted (`toolFailureReason`). It is the first line of a text;
a blank first line gives none. Codex gives the error, else the status and exit code; Claude Code the
first line of the `tool_result`; agy what its step says (else that the step failed), a recognized
denial without the denied command. A record without the field reads as before.

The functions below exist for the tools of #388; no tool uses the last three yet.

| Question | Function | Read from the database |
| --- | --- | --- |
| Latest events | `sessionHistory` with `from: "end"` | The events of the page and one more; with `messagesOnly` also the events between them |
| Events since a time | `sessionHistory` with `since` | The same, from the first event of that time on, and the entries since then in the index of the times |
| Running tool | `runningTool` | Back from the latest event to the start of the tool, at most the latest turn |
| Export as JSON Lines | `exportHistory` | Everything; as `history/<handle>.jsonl` it is a history that 0.8.4 reads; 0.8.0 to 0.8.3 refuse one with a token usage marked `incomplete` |

`history_sessions` has a row for each history, `history_events` one for each event, and
`history_texts` one for each part of a message: with the text in one column, every part would write the
whole message again (1 GiB of log for a message of 1 MiB, measured). `bytes` counts the events as lines of
the .jsonl log of 0.8.

A removal on request asks the history and the session record for the owner; one of them naming another workspace refuses
(#421). A removal has two parts. One transaction moves the handle of the history to `removed_handle`, so no reader sees it any more; its content is then
deleted in transactions of about 10 ms, with turns of the event loop in between, and the freed pages go back to
the file system. What a crash leaves in between is deleted by the next removal or the next turn, which also return
pages that are still free. A removal on request is complete once the content is deleted, whether or not its pages could be returned.
A sweep takes each history away through `updateRecord`, so whether a turn runs is asked before the transaction
and compared in it. A history whose session keeps beginning new turns meanwhile stays. A removal that makes room also
checks in its transaction that room is still missing, so servers at the limit do not each remove a history for the same room.

## Locks of the operating system

`withProcessLock` (`src/storage/process-lock.ts`) runs a section that no other process may enter meanwhile, also when its
process is stopped for hours. The leases of `lock.ts` cannot do that: one that was not renewed for 30 s is taken over, and
the last change of its owner then comes after those of the new one. So they are for short sections, and this lock is for
the [move of the data](#migration-of-the-08-files).

SQLite takes the lock, with `BEGIN EXCLUSIVE` on a file of its own. The operating system holds it for the process and
ends it with the process. The transaction is rolled back at the end, so the file stays empty, and its journal is in memory,
so there is no other file. Waiting is a try with a pause of up to 200 ms after it.

- The file is never deleted: on POSIX a process that waits on a deleted file would get a lock that nobody else sees.
- Nothing else in the process opens it: on POSIX, closing any descriptor of a file drops the locks of the process on it.
- A file that the process may not write is an error, because SQLite would begin a transaction that excludes nobody.
- Where a file system has no working locks, as some network drives, there is an error or two computers are not kept
  apart. The data directory is refused on the ones that are known.

## SQLite database

It holds [the state](#where-the-state-is-kept). `src/storage/database.ts` opens the database, `schema.ts` holds its
tables. `storage/index.ts` does not export them, and `node:sqlite` is loaded when a
database is opened, never at server start or in the VS Code extension.

**Location.** `<data directory>/coagent8.db` with `-wal` and `-shm` next to it. A new
database is built completely under a temporary name, with mode 0600, which SQLite
passes on to the side files. Its log is moved into the file with a confirmed
checkpoint, since SQLite ignores a failure of the one at closing, and only then the
file is published with `link`: no process sees half of it, and one of several
creators wins. With the option `content`, the creator fills the database before that, and a check of its own runs directly
before `link`; when either throws or the call is cancelled, nothing is published and the temporary file is removed.
Neither runs for a database that exists, and the content is lost when another process publishes first, so the caller reads what
is stored to learn whose it is. A temporary name that cannot be removed fails nothing; each opening
for writing removes those of dead processes after 10 minutes (a process in another
container looks dead) and temporary names of the database itself. A process must not
read or copy the file itself while it has it open: on POSIX, closing any descriptor
of it drops the locks.

With the option `inspect` a database is opened for a short look: read-only, also with an older schema, and
as `immutable` when no `-wal` is beside it, because a read-only connection would otherwise leave `-wal` and `-shm` behind.

**Identity.** On POSIX a file can be moved, deleted or replaced while it is open, and
SQLite would go on confirming commits to the old one. Every transaction and call of
`checkpoint` therefore compares device and inode of the path with those at opening;
the emptying of the log after a commit does not compare again.
Windows refuses to move or delete a database that SQLite has open.

| Setting | Why |
| --- | --- |
| `journal_mode=WAL` (at creation) | Readers and the writer do not block each other. |
| `auto_vacuum=INCREMENTAL` (at creation) | Freed space can be returned in steps; it cannot be switched on later without `VACUUM`. |
| `synchronous=NORMAL` | No disk sync at most commits. A killed process loses nothing; a power loss can lose the last commits but does not corrupt. A connection with `acceptRetired`, which the export uses, has `synchronous=FULL` with `fullfsync=ON`, because a sync on macOS otherwise leaves the content in the cache of the drive. The connection that creates a database has `fullfsync=ON` too, so that the content is on the disk before the name. |
| `secure_delete=ON` | Deleted content is overwritten. |
| `trusted_schema=OFF` | A changed file cannot make the schema call unsafe functions. |
| `wal_autocheckpoint=0`, `journal_size_limit` 8 MiB | A commit that finds 1000 pages in the log tries to empty it with `RESTART`; after a busy attempt, the next one waits for 1000 more pages. SQLite's own checkpoint rarely finishes under constant writes from several processes. |
| `busy_timeout=0` | SQLite would block the event loop while it waits. |

**Transactions.** `transact` runs a synchronous function between `BEGIN IMMEDIATE`
and `COMMIT`; `read` gives one consistent state, also on a read-only connection. `readNow`
does the same synchronously, and inside a running transaction it reads the state of that
transaction. No writer holds it up; only while another process recovers the log after a crash
does it block the event loop, for 100 ms at most. The
statements a function gets throw when no transaction is open; a kept one works again
while a later transaction of the connection runs. The rows of `iterate` end with the
transaction, also when the function left some unread or threw: an unfinished query would keep
the connection at that state of the database after the commit, so that later reads are old and a
write fails with `SQLITE_BUSY_SNAPSHOT`.
Busy steps are repeated at every turn of the event loop for 10 ms, then after
random pauses of 1 to 10 ms, each followed by 2 ms of such turns; `checkpoint` only
pauses, because a reader can take long. The wait takes the
options of the file lock and ends with its errors: `LockTimeoutError`, `ABORTED`,
`TIMEOUT`; a call has one deadline for all its waits, which begins again after a new database was filled. A disk sync during a checkpoint
still blocks the event loop for as long as the disk takes: with eight constant writers
on Windows, more than 100 ms in some runs. `checkpoint` returns true only when the log
is empty, so that deleted content is gone; it returns false while another connection
still reads.

**Versions.** The module accepts only SQLite 3.51.3 or newer, because earlier releases,
apart from some patch releases, can corrupt a database that several connections write
(https://www.sqlite.org/wal.html). 3.44.6 and 3.50.7 contain the fix too, but are
refused, to keep one minimum.
`application_id` marks the file; `user_version` is major x 1000 + minor, and -1 means
retired by an export. A minor step only adds. Each step is one transaction, and
every transaction checks the version again, so an open connection notices a change.

**Failures.** `DatabaseError.failure` names the reason, the message what to do. The
file is neither repaired nor replaced, and a lost one whose `-wal` file is still there is not
replaced. Content that cannot be interpreted is `PROTOCOL_ERROR`, everything else
`PROCESS_ERROR`. SQLite reports a used up quota, and a full disk while it extends
`-shm`, as a general I/O error; writing a small temporary file then tells whether
space is missing.

| Failure | Cause |
| --- | --- |
| `corrupt`, `foreign` | Damaged or empty file; database of another program |
| `newer`, `older`, `retired` | Higher major version; schema a read-only connection without `inspect` cannot update; version -1 |
| `missing` | No database where none may be created, a log without its database, or a file moved, deleted or replaced while open |
| `read-only`, `full`, `unavailable` | No write permission; full disk or used up quota; any other I/O error, a path that is not a file, a failed list of mounts |
| `network` | UNC path or mapped drive (Windows), NFS, SMB, 9p (also `/mnt/c` in WSL), AFS, Ceph, Coda or NCP (Linux), a mount without the flag `local` (macOS). FUSE mounts such as sshfs are not recognized on Linux. |
| `unsupported-node` | The SQLite of this Node.js is older than 3.51.3 |

Damage behind the header shows only when the page is read: opening does not check
the whole file. A directory that OneDrive or iCloud synchronizes is not refused (owner
decision); the module does not detect it, so a warning is up to its callers.

## Live panel

`coagent8 top`, and a bare `coagent8` in a terminal, show the agents of the data directories (#243, owner plan
2026-12-28). `src/panel/` reads the records and shows them. Only a cancel that was confirmed on the screen changes
anything.

**Snapshot.** `PanelSnapshot` (`src/contracts/panel.ts`) has a `version`, raised when a field changes its meaning or
goes away. It holds the data directories with their warnings, the roots with their tasks as trees, the tasks without a
readable root and the synchronous turns that run. An entry has its kind and id, data directory, session, role,
backend, model, effort, state, workspace, times, last progress line, usage and estimated cost; `null` means the
records do not say. On a terminal the list shows `-` for a missing effort, cost or elapsed time and, where it is wide enough for the
model column, `unavailable` for a missing model; the details of the selected entry show `unavailable` for model,
effort, usage, cost and progress. A root has its running time, limit, grace, calls and the number of its running tasks, also of
those the view leaves out. Stored texts are
redacted and lose terminal sequences before they enter the snapshot.

**Reading.** The database is opened as an inspection (read-only, no writer lock, no schema step, no migration), and as
immutable when it has no `-wal` file. With one, the reader takes a place in the `-shm` index like any reader. Records
are read again only when `PRAGMA data_version` changed; running times advance from memory. A missing, older, newer or
damaged database gives a warning and no entries; a damaged record is left out and counted, and so is one with a field
that holds another kind of value than the panel reads there.

**Which server lives** is told from the process id in the record and the activity file of the server, never from a
process list: nothing starts a program, except the one `mount` with which macOS opens a database. On Linux the
process identity is compared too. Elsewhere a file from before the boot does not count, and within one boot a file
that a killed server left counts while another process has its PID. A running task of a server that is gone is shown
as `interrupted`, without storing that.

**Records for the panel.** A turn's model and effort go into the session record with the write that takes the turn
(`turnRun`, bound to the turn's token), so that keeping them adds no wait before the start, and for a task into the
task record (`turnEffort`). When a task ends, its record keeps the token
counts and the list-price estimate with its source (`usage`, `cost`), computed as the result text computes it. They
are those of the result the record holds: a result without them removes those of an earlier one. The panel
shows the fields that a record lacks as said under "Snapshot".

**A task's present turn.** A later turn can use another session (a loop review), which only the root records
(`sessionHandles`). Of the task's session and those, the one that runs a turn of the task's server with a `turnRun`
bound to its token, the latest started if several, gives a running task its progress, backend, model and effort.
Without one they come from the task record. The entry keeps the task's role, id and session, so its history is that
of the first turn's session.

**Data directories.** `--data-dir` names one, or given more than once several, else `coagent8_DIR` does: a turn of an agent has it on a directory of
the turn (#248), so that a panel started there reads nothing of the user. Of the registrations CoAgent8 writes, only
those of the VS Code extension set it, for their server. Without either: `~/.coagent8`, and each default global storage of the
extension in VS Code and VS Code Server (stable and Insiders) that has a database, looked for again at each refresh. A
portable installation, another `--user-data-dir` or another editor needs `--data-dir`.

**Scope.** `--workspace` (repeatable) names directories, `--all-workspaces` all; without either, the current directory
is taken. A directory stands for its Git work tree, else the nearest recorded workspace that contains it (not the home
or a root directory). Without either of those, a named directory stays itself and the current one means all. The scope
is chosen once, at the first read: a later record does not narrow a view of all, which would take entries off the
screen. `--root` shows one root wherever it works and excludes `--workspace`. A finished entry stays for 10 minutes,
with `--all` for good; a parent of a shown entry is shown with it.

**Views.** On a terminal the panel uses the alternate screen, writes each changed frame at once without clearing the
screen in between (a terminal that does not keep up gets the latest frame later), and restores the terminal on quit,
end or close of input, close of output, `SIGHUP`, `SIGINT`, `SIGQUIT`, `SIGTERM`,
`SIGBREAK` and uncaught errors; a signal ends it with 128 plus its usual number (`SIGBREAK` with 149). `--json`
writes one snapshot per line when something other than the passing of time changed, and at least every 10 s, and ends
when stdin closes, so that a program that shows the panel runs one process. `--once` prints one state and ends.
Without a terminal (or with `TERM=dumb`) and without either option the command ends with exit code 2 and serves no
MCP. The history of an entry comes from the history reader, 50 events per page. A running turn gives its history a
new revision with each batch, which a cursor does not survive, so the panel keeps the events it has read and reads on
before the oldest one (`paginateBefore` in `history/page.ts`). Before that place no event comes or goes; the text of
a message can still grow or be replaced, so a message held in part is read again from its end when the held bytes are
no longer where they were. The place names the turn too, which tells a history that was removed or begun anew; the
panel says so and keeps what it has read. What it holds is formatted as one text, each event made plain and the whole
then redacted. The view does not follow events stored after its opening.

**Cancel (PR 2 of #243).** `c` on the screen asks whether to cancel the selected task or root and names it: role, backend
and short handle, or for a root the number of its running tasks. The headings of roots can be selected for it. `y` acts, on
what the list holds by then; every other key goes back, and Ctrl+C leaves. A synchronous turn, an ended task and a
cancelled root without a running task are answered without a question. The cancel opens the database of the entry's own data
directory for writing, for that call only, and never creates one; on Windows and macOS it can start the program that reads a
process identity, which holds the screen up for that moment. The view goes on while the cancel waits, and then shows the
observed result in the words of the `cancel` tool (`src/sessions/cancellation.ts`). A history does not show that result: one
that arrives while a history is open stays until the list has shown it. Leaving the panel ends the wait, not
the request. `--json` and `--once` take no input: a program that shows snapshots cancels with `coagent8 session cancel`.

**VS Code view (PR 3 of #243).** `extensions/vscode/src/agents-view.ts` is a native tree view over the same snapshot; it
takes its rows, wording and filter from `src/panel/`, and reads lines with `parseSnapshotLine`, which checks their shape
and their number of entries. Only while the view is visible it runs one `coagent8 top --json` of the bundled runtime
through `runCommand`, with `--data-dir` for the extension's storage and for the command line's directory, `--workspace`
for each folder or `--all-workspaces`, and `--all` for older finished entries. Hiding, disposing or deactivating closes
its input, which ends it, as the end of the extension host does. One that ends by itself is started again after 1 s,
doubled up to 60 s, and from 1 s again after it ran for 30 s. Times advance with each line, at least every 10 s; the view
has no timer of its own for them. A version it does not know ends the reading with a message. Scope, filter and collapsed
ids are kept in the workspace state. A cancel runs `coagent8 session cancel --json`. There is no history in the view.
It shows no warning of kind `missing`: a data directory without a database yet is no fault there (#548).

The view is contributed to the activity bar, not to `viewsContainers.secondarySidebar`, from the source of
`viewsExtensionPoint.ts` in [microsoft/vscode](https://github.com/microsoft/vscode/blob/1.106.0/src/vs/workbench/api/browser/viewsExtensionPoint.ts):
1.101 to 1.103 ignore that key, so that views of its container land in the Explorer; 1.104 and 1.105 call
`checkProposedApiEnabled` for it, which throws for a normal extension and drops the containers of that extension and of
those read after it; 1.106 accepts it. A manifest with it therefore needs `engines.vscode` 1.106 or newer. Read in the
source, not run.

## Processes and backend profiles

No shell parses the command of a backend CLI or a check: processes use shell: false, and on Linux
and macOS a fixed [launch script](#posix-server-death-186) gets the program and its arguments as
separate parameters and replaces itself with the program, except where a CLI starts unguarded.
Prompts go through stdin, and Windows launches are hidden. Interrupt Codex/Claude through their
protocol, then force-stop owned processes after bounded grace; agy has no supported headless
interrupt. Windows ends the helper's job with every process in it; without the helper it stops only
the owned root handle, and native descendants depend on backend cleanup. POSIX owns a detached
process group, SIGTERM then SIGKILL. Never select by PID/PPID/name or poll descendants. A server
that dies without its teardown leaves the end of its POSIX groups to a [guard inside each
group](#posix-server-death-186).

Protocol grace is three seconds; POSIX forced cleanup follows 250 ms (agy two
seconds); inherited pipes drain for at most two seconds after root exit.
Process input is bounded to 4 MiB, diagnostics to 512 KiB, and backend turn
event-stream lines to 16 MiB by default, configurable in user `config.json` via
`limits.maxEventLineMiB` (`1..511` MiB, since 511 MiB of UTF-8 fits in one JavaScript
string under `buffer.constants.MAX_STRING_LENGTH`, or `null` to turn the configured
bound off; owner decision 2026-12-23, #341). Only the user's configuration sets it
(no tool argument); the controller resolves the byte limit from its configuration
snapshot and passes it through `ExecutionOptions.maxEventLineBytes` so adapters do
not read configuration. With the bound off, `createLineDecoder` still refuses any
line above `buffer.constants.MAX_STRING_LENGTH` characters before joining with a
typed `BUFFER_LIMIT` error and partial text instead of an uncaught exception;
running out of heap below that ceiling is not caught. Lines
exceeding a backend turn's configured bound include a remediation hint naming
`limits.maxEventLineMiB`; non-turn reads (catalogs, `/usage`, probes) keep 512 KiB
and never show that hint. Codex collector:
512 KiB total/per message, 50 messages; Claude: 512 KiB, 200 messages; agy:
512 KiB total/256 KiB per message, 50 messages. History assembly has its own 1 MiB
message bound. UTF-8 decoders preserve split characters. Codex final text replaces
commentary without carrying discarded commentary truncation into the final result.

| Backend | Turn execution (#211) |
| --- | --- |
| Codex | app-server danger-full-access/never; disable tool features (`hooks` included), read effective config, disable each inherited MCP server per thread, verify dangerFullAccess/never, features off and every MCP server except Context7 (below) disabled before turn/start. Empty MCP tables alone do not isolate. When a project profile applies (#335), non-empty instructions go before the task text on a fresh thread or when missing, changed or cleared (`projectInstructionsHash`) because `codex-cli 0.180.0-alpha.5` let `thread/start` developer instructions outrank a later replacement (probe of 2026-12-23); hooks stay off. |
| Claude | restricted Read/Glob/Grep/Edit/Write/Bash/WebFetch/WebSearch with an allow rule each, dontAsk, no permission prompts, hooks disabled by default (`{"disableAllHooks":true}`), strict MCP config, empty without Context7 (below), `CLAUDE_CODE_DISABLE_BACKGROUND_TASKS=1` (with `BASH_DEFAULT_TIMEOUT_MS=600000` and `BASH_MAX_TIMEOUT_MS` bounded to the turn's remaining time, at least 600 s), and an appended system prompt instructing the model not to detach processes or leave commands, servers or watchers running (#245); when a project profile applies (#335), every turn with non-empty instructions, resumed ones included, passes them via `--append-system-prompt-file` together with `CLAUDE_TURN_SYSTEM_PROMPT` (avoiding the 32,767-char Windows command-line limit; no or empty instructions keep `--append-system-prompt`), since by the CLI reference a resumed conversation keeps its recorded system prompt until it is compacted and then takes the current launch's (on 2.1.357, 2026-12-23, instructions given only to the first turn were gone after `/compact`; #363); resumed turns also receive missing, changed or cleared instructions before the task text (`projectInstructionsHash`), and when `claude.settings` is configured, `--settings <file>` carries the allow rules plus the profile's validated `hooks` and `attribution` instead of `disableAllHooks` (verified on Claude Code 2.1.354 with `--restricted`, 2026-12-23; each launch writes its own artifact removed after the turn; without `claude.settings`, hooks stay off, and hooks inherit the turn environment including `COAGENT8_NESTED_TURN` and #248 disposable paths). Verify startup tools/no MCP except Context7/permission mode; stream-json, native resume and interrupt. Verified local /usage path requires 2.1.289+. The prompt turn's `result` (no `origin`) and every following successful `result` with `origin` (such as task-notification turns in Claude Code 2.1.332) compose the delegated turn's answer in order, separated by blank lines, and per-result `usage` sums across every counted result (#245). A failing notification result keeps the delivered answer and warns with the task and error; an unexpected `origin.kind` warns once and behaves like a notification. A notification result arriving before the prompt turn's own result (an earlier turn's task on resume, #233) is skipped and named in a warning; a second result without `origin` fails with `PROTOCOL_ERROR` unless it lists an added message that had no `result` yet (#330). Waiting after the prompt result is bounded by the turn deadline, emitting a status naming any running tasks; on deadline or cancellation, teardown stops the owned process tree and returns the latest public text marked as partial progress (#231) together with any background tasks still running. |
| agy | --dangerously-skip-permissions, explicit model, stream-json/stdin and conversation resume; when a project profile applies (#335), non-empty instructions are placed before the task text, clearly delimited, on a fresh thread or on continuation when missing, changed or cleared (`projectInstructionsHash`), and hooks do not run. The collector reads `permission_mode` from `init` (top-level or nested under `init`, short identifier only); when a reported mode is not `always-proceed`, a turn that ran to its end emits one warning, after its more specific ones, without failing and without repeating it on recovery, and stays silent when omitted (measured 2026-12-23 on agy 1.6.3 on Windows: `--dangerously-skip-permissions --output-format stream-json` reports `"permission_mode":"always-proceed"` in `init`, #327). The 1.6.3 changelog notes a fix for a startup race where `--dangerously-skip-permissions` could override already-loaded admin controls or a later admin policy refresh could clear `--sandbox`. Under that flag a `--settings` deny rule (`{"permissions":{"deny":["command(*)","write_file(*)"]}}`) and a `PreToolUse` deny hook still stop the tool, with `status: SUCCESS`, no `denied_actions` and empty stderr: only the tool step ends `ERROR`, with the reason in `step_update.tool_info.error.message` (measured 2026-12-23 on agy 1.6.3 on Windows). The collector counts such a step as a denied action under its tool name when the text is a measured one of the deny rule, the hook or the headless permission check; any other tool error is not a denial, and a headless check's step does not repeat the action `denied_actions` or stderr named. A denied subagent start carries no text (`step_type: subagent`, `ERROR`, empty `subagents`), so it is a warning about a failed start, not a denial. Auto mode is agy's default from 1.5.7 (changelog). From 1.6.0 the adapter also passes `--mode auto`, so a later change of the default does not change CoAgent8 turns; on macOS and Linux it takes precedence over a mode saved in the user's agy settings. Below 1.6.0, where a named mode could take effect in print mode before feature flags and admin controls had loaded (changelog), or when the version is unknown, it passes no `--mode`. The version is the one the backend probe already read (`ExecutionOptions.cliVersion`), so nothing extra is launched. Permissions stay with the skip flag: with `--mode auto` on 1.6.3 on Windows, `permission_mode` stayed `always-proceed`, deny rules applied and a command wrote outside the workspace (2026-12-23). A denial is warned about and named in the `POLICY_DENIED` error of an empty answer as `agy denied action X (a deny rule, a hook or a missing permission)`. The warning is marked `priority`, so it stays among the five adapter warnings a result carries even when the stream warned five times before it. Unknown events warn; malformed known events fail. Every launch disables its auto-updater to prevent focus-stealing windows. On Windows turns, recovery, resume and the profile check before them (mcp list, plugin list) get `USERPROFILE=<data directory>/agy-profile`, which only the turn path creates, with `AppData\Local` so that Windows PowerShell keeps its module cache out of the workspace (#346); setup's checks, the probe's `--version`, `agy models` and `/usage` load no turn tools and keep the user's own environment, and doctor never creates the profile (before the first turn it reports it as not created yet), and every agy launch of a turn (the recovery after an empty denial included) starts only after `agy mcp list` and `agy plugin list --json`, run there in the turn's directory, and the profile's plugin directory show no MCP server and no plugin, disabled ones included (agy's own `swarm` entry in `config.json` aside); a check that fails or prints unknown output refuses the turn; a conversation of the user's own profile is not resumed (#224). On macOS and Linux inherited MCP/plugins remain accessible. |

**Context7 (#227, `src/backends/context7.ts`).** With `backends.codex.context7` or
`backends.claude.context7` off, the default, the table above is complete. With it on, a turn of that
backend gets one MCP server, `coagent8_context7` at `https://mcp.context7.com/mcp`; the user's
servers stay disabled. The remote endpoint was chosen over the npm package because it starts no
third-party code with the user's rights. Verified on Codex `0.180.0-alpha.5.1`, Claude Code 2.1.358
and Context7 4.9.21 (2026-12-31):

- **Codex:** an entry in the thread's `config.mcp_servers` with `enabled_tools`,
  `startup_timeout_sec` and, when a key is set, `bearer_token_env_var`. `mcpServerStatus/list` must
  report the expected `httpUrl`, no plugin or environment and no other tool; otherwise the turn is refused, also
  on a version that reports no `httpUrl`. The list is read once. For a server the thread is not connected to
  yet, Codex opens a second connection, waits for that one and then reads the state of the thread's own, so the
  answer can still say `starting` (seen when only the first connection hung). A server of that name in the
  user's configuration stays disabled and the turn starts without Context7, since Codex merges the two entries.
- **Claude Code:** the entry in `--mcp-config` with `--strict-mcp-config`, two more allow rules and the
  header `Bearer ${CONTEXT7_API_KEY}`, which the CLI expands itself. `system/init` must name no other
  server and no tool of another origin. A further tool of Context7 only costs a warning: it has no allow
  rule, and `dontAsk` denied such calls, also of a tool marked read-only (2.1.358 against a local
  Messages API and MCP server, 2026-12-31). It reports no URL, and the `mcp_status` control request returns the
  expanded header, so CoAgent8 does not send it.
- **Wait:** the CLIs wait, not CoAgent8, with a limit of 10 s: for Codex on each step (connecting, listing
  the tools), for Claude Code on the start. A connection took about 1 s with both CLIs, whose own limit is 30 s. Claude Code
  needs `MCP_TIMEOUT` and `CLAUDE_CODE_MCP_STARTUP_WAIT_MS` together; with either alone a server
  that never answers is still `pending` when the turn starts. A server that is not ready then costs one warning, not the turn.
  It may still connect during the turn, which is harmless: same URL, same permitted tools. A status
  request Codex never answers is ended by the turn's own time limit or cancellation, like its other requests.
- **Prompt:** a note before the task text puts Context7 first and web search second, keeps secrets,
  personal data and private code out of queries, calls the returned text reference and asks the
  answer to say what could not be checked. It is worded for both cases, with and without the tools: Claude
  Code reports its servers after the first message, and a server can connect late.
- **Limits:** the server's own `instructions` reach the model through the CLIs, and the queries are
  not checked.

No turn starts before the user accepted host execution (`hostExecution: "accepted"`, or the
one-time form, `src/execution/host-consent.ts`); the earlier read-only and workspace-write
profiles are gone, and a session's role decides who may continue it (#210).

Every turn sets COAGENT8_NESTED_TURN, strips `coagent8_EXTENSION_PATHS`, and points
every CoAgent8 path variable (`coagent8_CONFIG`, `coagent8_DIR`, `coagent8_QUOTA_CACHE`,
`coagent8_SESSIONS_DIR`, `coagent8_SESSIONS`, `coagent8_END_NOTES_DIR`) at one
per-process disposable directory under `os.tmpdir()` (created lazily on the first turn
and removed best-effort on exit; stale directories older than a day are pruned only for
dead PIDs) while keeping backend profile variables (`USERPROFILE`, `CLAUDE_CONFIG_DIR`,
`CODEX_HOME`) intact (`src/execution/nested-turn.ts`, #248), so CoAgent8 code that a
command or test inside a turn runs uses those disposable paths instead of the user's
CoAgent8 configuration and data (turns still run on the host with the user's other
files; outside a turn, tests run through `tests/run.cjs`); nested CoAgent8 refuses execution before probes. Codex verifies
isolation; agy's inherited-tool limitation was accepted by
the owner on 2026-10-08 and is named by doctor. It is not permission to claim
isolation or remove the recursion guard. User hooks/plugins in Claude need further
native acceptance. Security requirements belong to
[rule 11](../.agents/rules/11-security-and-sandboxes.md).

Answer/history redaction targets credential formats; diagnostics also redact
keyword credentials and home paths. Ordinary code such as token variable names
must retain meaning.

A terminal sequence or control character inside a credential hides it from the patterns, and
removing it afterwards joins the parts again. So `src/security/redaction.ts` removes them before it
redacts (#526): `redactDiagnostic` for diagnostics, and with them the stored status, warning, error
and tool events, and `redactShownText` for what `coagent8 session`, `coagent8 data` and the live
panel print. Newlines, carriage returns, tabs and escapes written in plain characters stay. Messages
are stored with their sequences, so one that splits a credential is stored with its parts;
`session history --json` keeps the sequences too, except in a text where one hides a credential or a
home path from the patterns.
A page of a history is redacted on its own, so a credential that is split by a sequence and by the
border of two pages of one long message is not recognized. An answer loses its ANSI escape
sequences (`stripAnsi`) before it is redacted, but not OSC sequences and other control characters.

Typed errors: CLI_NOT_FOUND, CLI_UNSUPPORTED, AUTH_REQUIRED, MODEL_UNAVAILABLE,
RATE_LIMITED, SESSION_INVALID, SESSION_BUSY, ABORTED, TIMEOUT, SANDBOX_UNAVAILABLE,
PROTOCOL_ERROR, BUFFER_LIMIT, INPUT_LIMIT, PROCESS_ERROR, HISTORY_ERROR, POLICY_DENIED.
Validation uses INPUT_LIMIT; unknown failures use PROCESS_ERROR. Execution error
status is separate from a review conclusion.

## Optional integrations

Setup/repair/status/cleanup live in the separate setup bundle. Legacy registrations
invoke the runtime bundle directly without a subcommand; modern registrations
pass the explicit `mcp` subcommand (see [Registration migration and coexistence](#registration-migration-and-coexistence)).
Setup owns selected-host registrations, immutable runtime copies, fingerprints,
private backups, leases and preview-bound cleanup. Preserve manual/edited entries
and unrelated settings.
Without a recorded fingerprint, as after `setup.json` was lost, an entry is setup's
when it starts a runtime copy in `~/.coagent8/runtime/<sha256>/index.cjs` and holds
only the fields setup writes; a data directory in VS Code global storage
`okidev.coagent8-mcp` marks the extension's. An owned entry whose runtime copy is
gone is replaced without the checks that protect a working connection.
Status reads registration files without running every registered host's doctor.

CoAgent8 needs Node.js 24.15.0 or newer with SQLite 3.51.3 or newer (#378): most earlier
SQLite releases can corrupt a database that several connections write
([WAL](https://www.sqlite.org/wal.html)). One function,
`src/contracts/node-requirement.ts`, reads `process.versions`, which loads no
`node:sqlite`. The stdio server refuses before it connects; `setup`, `repair` and
`doctor` on the command line refuse the Node.js that runs them. A probe starts the
candidate with the Node.js that would run it and relays the server's refusal line, so a
runtime pointer, a host registration and the VS Code entry stay as they were. A probe
only initializes and lists tools; the session sweep starts with the first tool call, so
a probe of a runtime with this requirement changes no stored data.

Registrations that start the stable launcher each name their own Node.js, so a probe
with the caller's Node.js says nothing about the others. Before the pointer moves, the
one publication path (`selectVerifiedRuntimeCopyLocked`) starts the candidate with the
command of each such owned registration wherever it differs from the probed one. A
registration blocks the move only when the candidate refuses its Node.js and the current
runtime starts with it, which also leaves a rollback to a runtime without the
requirement open. Explicit `setup` and `repair` first replace such a registration with
the candidate entry, and replace a selected client's non-newer owned entry that the
current runtime already refuses. The extension's unattended migration replaces neither.
The check before the pointer moves leaves out manual registrations; `setup` and `repair`
probe them and leave them unchanged.

VS Code lists only `mcp.json` entries and gallery installs as installed MCP
servers; a definition provider's server appears only under "Extensions" in the
Agent Customizations editor (source of 1.141, 2026-10-11). The extension
therefore keeps one stdio entry `CoAgent8` in its profile `mcp.json` (beside its
global storage), started from `<global storage>/runtime/<sha256>/index.cjs` so
the entry outlives an extension update until the new version activates and
rewrites it. Activation, `coagent8` setting changes, vendor extension changes and
`mcp.json` changes resynchronize command, copy and environment (current
extension paths for the shared executable resolver, data directory, config file,
user-level editor settings). The windows of a profile share the entry: an
`mcp.json` change keeps a complete entry another window recorded instead of
writing this window's back, and an entry recorded by a newer extension version is
never replaced by an older one, nor its runtime copy deleted, so windows running
different builds or environments never rewrite it in turn. Each synchronization
and the uninstall cleanup run under one lease in `~/.coagent8`, so copying a
runtime, writing the entry and record, and pruning copies are one step and no
window prunes a copy another is registering. An entry that would start another
Node.js or runtime copy is written only after that server started and listed its
tools; otherwise the entry stays and VS Code shows the reason. Ownership is the digest in
`~/.coagent8/vscode-mcp.json`; only when no record exists does that copy's path
shape identify the entry. Every write, the first included, records the new digest
as pending before it writes the entry, so an interrupted write leaves either entry
the extension's, recorded for the uninstall, and an edit or removal racing it the
user's; a record of only a pending digest is an unfinished write, never a removal. An edited entry, even one still
starting the copy, or
another CoAgent8 entry in the profile is the user's and suppresses the
extension's; an entry the user removed in VS Code is not added back until
**Show MCP Servers** restores it on request. VS Code lists a workspace
`.vscode/mcp.json` server beside the profile's (collections are keyed by file,
not by name), so the entry is not added while the window's workspace registers
CoAgent8; an existing entry serves the profile's other windows and is never
removed for one workspace, which would make windows rewrite it in turn. The
window then says once per workspace that VS Code lists CoAgent8 twice. The definition provider stays as the
fallback when the entry cannot be kept and steps aside while any `mcp.json`
entry or a removal provides CoAgent8. **Manage Coding CLIs** (CLIMGMT-001) lists the three CLIs; each CLI's
menu handles its installations, installation, login, registration, skills and
removal of what CoAgent8 installed, and reopens with fresh checks after an
action that does not close it. `listInstallations` finds installations without
starting them: the vendor
extension's copy, each PATH folder, the official installers' folders in the user
profile and the configured file; it never scans the disk. `checkExecutable` accepts
a chosen file only as a compatible CLI of its client before the selection is
written. A selection is `backends.<id>.executable` in config.json, never a VS Code
setting, because the CLI chats start the runtime without VS Code settings.
Removing the installation in use moves a selection to the remaining installation or
clears it. Vendor extensions are installed machine-scoped (`donotSync`), so VS
Code does not ask about Settings Sync and does not sync them; their removal from
the menu needs no confirmation, as in the Extensions view. The record of installed dependencies is
`~/.coagent8/installs.json`, outside the extension storage VS Code deletes, so an
Extensions-view uninstall cannot orphan them; only recorded dependencies are
offered for removal. The `vscode:uninstall` hook removes unchanged profile
`mcp.json` entries of its own installation (each record names the extensions
folder of the VS Code installation that wrote it; Stable and Insiders share
`~/.coagent8`; a profile it cannot read or write keeps its entry and record and
is reported without stopping the others) and other owned entries, skills and
data and preserves shared config, sign-ins and histories. VS Code stops the hook
after five seconds, so it waits at most 1.5 s for the profile lease a window
holds and as long for the setup lease of a running setup; what a lease still
held protects stays, the hook reports it, and the rest of the cleanup runs. Native lifecycle acceptance remains. Sources compare by real path, so an installer link to the
extension copy is that copy. Standalone removal deletes installer links, never
their targets' other files, then, on Windows, emptied installer folders and their
user PATH entries, keeping the registry value's type and unexpanded variables. An
extension
removal opens the extension's page (`extension.open`),
where the native Uninstall and Restart Extensions apply it to every host; no
public command does that restart, and a developer extension-host restart does not
apply the Extensions view's internal add/remove delta. The extension records the
pending removal in its state and finishes its part (record, selection, agy
download) when `extensions.onDidChange` or the next activation no longer finds
the extension; an extension still installed at activation was kept. VS Code deletes the extension's files and storage on its next start, which
no removal waits for.

Client skills (`src/integrations/skills.ts`, SKILLS-001/002) share setup ownership.
The catalog is `skills/` of the npm package and the VSIX: one directory per
CoAgent8 function holding only a SKILL.md, read and validated before setup
changes a client. After a client's registration is installed, updated or
preserved, setup writes the packages into that client's user-scope directory
(`~/.claude/skills`, `~/.agents/skills`, `~/.gemini/config/skills`) when missing
or still holding the recorded copy, and records their SHA-256 digests and the
per-package origin in `setup.json`. Changed, multi-file, linked or foreign
`coagent8-*` entries are preserved and unrecorded; other tools' skills in shared
directories are never read. Cleanup previews recorded packages in the same token,
removes unchanged ones and re-checks them on apply; the VS Code origin limits
the uninstall to packages the extension wrote. npm runs no uninstall script, so
`coagent8 cleanup` precedes `npm uninstall`. Skills grant no capability and no
package script runs.

Independent management (`skill-management.ts`) serves the CLI `coagent8 skills`
and VS Code's Manage Skills command without starting a backend or touching MCP
registrations. Status distinguishes actual enabled/disabled/absent/conflicting
packages from desired state. `backends.<client>.skills` holds explicit `installed`
and `disabled` name lists in shared user config, separate from ownership. Omitted
preferences retain setup's full-catalog default; management initially selects
only recorded packages. Empty installed lists opt out, and explicit selections
do not gain new catalog names. Setup/repair/update honor the selection. Catalog
removals delete only unchanged owned packages; edited copies are preserved.
Bulk updates in VS Code apply each client's current selection unchanged via
`manageSkills` (including owned packages dropped from the catalog, exposed in
`removable`), while bulk reinstalls pass user-confirmed per-root observations in
`overwrite` (bound to the preview token and re-checked immediately before each
write or removal) so `reconcileSkills` replaces only confirmed conflicting or
current copies in their desired enabled or disabled root; foreign directories
(extra files, links, non-regular entries) are never overwrite targets and are
left alone for manual cleanup; both bulk actions pass
`expectedSelection` to refuse applying a stale selection if `backends.<client>.skills`
changed since inspection. On activation, VS Code
hashes the sorted catalog names and digests and offers **Update Skills** (or
**Manage Skills** when only edited copies are affected) once per client and
fingerprint in `setup-state.json` (`skillsOffered`) when any installed package
has an update or an affected preserved copy, retrying clients whose inspection
failed.

Disable moves an unchanged package outside discovery into
`~/.coagent8/disabled-skills/<client>/<name>/SKILL.md`; enable restores it to the
existing root. Install/update retains disabled state. This portable operation
does not edit native activation overrides. Other discovered copies and shared
directory consumers still apply; no change erases existing conversation content.
New-chat refresh and the agy loader path retain the native acceptance limits.

Apply binds client, desired state, catalog digests, observed bytes, config and
ownership to a preview digest. The setup lease serializes mutations; the config
lease rejects changed config snapshots. Desired intent is saved first, so repair
can retry failed file changes. `skill-transaction.ts` journals bounded package
snapshots in `~/.coagent8/skill-transaction.json` before file effects and commits
ownership last. Failures roll files back; setup/repair/cleanup/management recover
interrupted writes under the same lease. Changed ownership or user-edited files
stop recovery and retain the journal. Per-package `skillOwners` preserves CLI
versus extension ownership within one client's active and disabled sets; legacy
`skillOrigin` records remain accepted. Cleanup includes disabled packages and
filters each package by origin.

VSIX/plugin payloads derive from the npm tarball. Backend readiness, runtime
initialize/tools-list, native host calls, UI/skill discovery and install/update/
uninstall are separate acceptance claims. Preliminary owner evidence does not
establish support for every host/version. The roadmap owns outstanding checks.

## Public CLI and dispatch specification

> Implemented; `src/index.ts` holds the runtime dispatch.

CoAgent8 exposes a command-line interface via npm package executable `coagent8`
([CLI-FIRST-001](https://github.com/oktawianwybieralski/coagent8/blob/a7c6f72/docs/ROADMAP.md#cli-first-001-public-cli-and-mcp-adapter), open work in [#170](https://github.com/oktawianwybieralski/coagent8/issues/170)). The CLI
shares engine, diagnostic, session and integration services with the MCP server
while providing deterministic command routing, lazy bundle loading, structured
JSON output and explicit process exit codes.

### Execution entry point and binary aliases

The package declares binary entry points in `package.json`:
- `coagent8`: primary command (`dist/index.cjs`).
- `coagent8-mcp`: backward-compatible alias pointing to `dist/index.cjs`.

All invocations enter `src/index.ts`. Root argument parsing and command routing
execute synchronously before loading optional subsystem bundles or initializing
backend adapters.

### Bare invocation, explicit MCP and legacy fallback (Option D)

Bare invocation and transport routing follow owner decision Option D
(2026-10-13, Codex consultation `syn_sess_dbbaad3b7fd79cadbb8e15dc`):

1. **Recognized commands and root flags** (`--help`, `--version`, `models`,
   `doctor`, `session`, `top`, `wait`, `issue`, `setup`, `repair`, `status`, `cleanup`, `skills`,
   `runtime`, `data`, `mcp`):
   Dispatched immediately, independent of stream or TTY state.
2. **Zero arguments (bare `coagent8`)**:
   - When both `process.stdin.isTTY === true` and `process.stdout.isTTY === true`:
     opens the [live panel](#live-panel); with `TERM=dumb` it prints the root
     help and exits with code 0 (owner note 2026-11-27, #243).
   - When either `stdin` or `stdout` is non-TTY (redirected, piped or spawned by an
     MCP host): starts the legacy MCP stdio server.
3. **Explicit `coagent8 mcp`**:
   - Always starts the MCP stdio server regardless of TTY status. New client
     registrations (setup, the VS Code extension, sample configurations) use
     this explicit command.
   - Any unrecognized arguments passed to `coagent8 mcp` are rejected with exit
     code 2 and an error message to stderr.
4. **Legacy fallback (unrecognized root invocation)**:
   - When both `stdin` and `stdout` are TTYs: rejected as an unknown command with
     exit code 2 and a usage hint written to stderr.
   - When either stream is non-TTY: to preserve compatibility with legacy MCP
     hosts that pass unexpected arguments, the arguments are ignored, a single
     bounded, redacted diagnostic warning is emitted to stderr, and the legacy
     MCP stdio server starts.

| Invocation | Stdin TTY | Stdout TTY | Dispatched action | Exit code |
| --- | --- | --- | --- | --- |
| `coagent8` (bare) | Yes | Yes | Open the live panel; print root help with `TERM=dumb` | As `coagent8 top`; 0 for the help |
| `coagent8` (bare) | No | Yes | Start legacy MCP stdio server | 0 (clean shutdown) |
| `coagent8` (bare) | Yes | No | Start legacy MCP stdio server | 0 (clean shutdown) |
| `coagent8` (bare) | No | No | Start legacy MCP stdio server | 0 (clean shutdown) |
| `coagent8 mcp` | Any | Any | Start MCP stdio server | 0 (clean shutdown) |
| `coagent8 <known-cmd>` | Any | Any | Dispatch subcommand | Per command |
| `coagent8 <unknown>` | Yes | Yes | Print usage error to stderr | 2 |
| `coagent8 <unknown>` | No (either) | Any | Stderr warning, start legacy MCP stdio | 0 (clean shutdown) |

### Dispatch and lazy loading boundaries

Root dispatch enforces strict isolation to prevent unnecessary initialization overhead:
- The root `--help` / `-h` and `--version` / `-v` do not load the setup bundle (`setup.cjs`) or start the MCP server. The
  entry imports the server (`stdio-server.ts`) and the diagnostic and session commands statically.
- `coagent8 mcp` loads the MCP transport and execution pipeline, but never loads the
  optional setup bundle.
- Information commands (`models`, `doctor`, `session`, `top`) do not load `setup.cjs` or start the MCP server.
- The panel is part of `index.cjs`; its modules are evaluated only when a call opens it.
- Management commands (`setup`, `repair`, `status`, `cleanup`, `skills`, `runtime` and `data`) lazily load
  `setup.cjs` on first dispatch, through the literal `require('./setup.cjs')`.
- The build parses both emitted bundles and fails when one requires anything but
  Node builtins and, in `index.cjs`, `./setup.cjs`, when a `require` or `import()`
  has no literal specifier, or when `require` is used as a value other than
  `require.main`. `require.main` may only be compared, negated or read for its
  `filename`, and `module` only compared or read for its `exports`. Static
  analysis of the published package can thus tell what the bundles load through
  them; `tooling/scripts/bundle-requires.cjs` names what the check does not see
  (`SUPPLY-001d`, #184).

### Global flags and argument parsing

The root parser recognizes the following global flags:
- `--help`, `-h`: displays command usage and exits with code 0. When passed after
  a recognized subcommand, displays that command's help on stdout. For `setup`,
  `repair`, `status`, `cleanup`, `skills`, `runtime`, `data` and `wait` it does so anywhere
  after the command, whatever the other arguments are, and the call runs, changes and probes
  nothing. `models`, `doctor`, `session` and `issue` read their arguments in order, so a
  wrong argument before it stays an error; `mcp` takes it only as its first argument.
- `--version`, `-v`: displays the current package version and exits with code 0.
- `--json`: requests machine-readable JSON output on stdout for commands that support
  structured reporting (`models`, `doctor`, `session`, `top`, `issue`). `setup`, `repair`, `status`,
  `cleanup`, `skills` and `runtime` always print JSON and refuse the flag.

Argument parsing rules:
- Options accepting values support both space-separated (`--flag value`) and
  equals-separated (`--flag=value`) syntax, except that `setup`, `repair`, `status`,
  `cleanup`, `skills` and `runtime` take only the equals form, and `wait` and `issue` only the space form.
- Flags are case-sensitive.
- For scalar flags repeated on the command line, the last occurrence takes precedence;
  `setup`, `repair`, `status`, `cleanup`, `skills` and `runtime` refuse a repeated flag.
- The double dash (`--`) terminates option parsing in `issue`, where the words of the description follow it, and in
  `session history`, where the session handle does. `models`, `doctor` and `session list` take it but no argument
  after it. Every other command refuses it.

### Command inventory

#### Information and inspection commands

- `coagent8 --help` / `-h`: root help text listing available commands and options.
- `coagent8 --version` / `-v`: prints version string (e.g. `0.8.0`).
- `coagent8 models [--backend codex|claude|agy] [--json]`:
  Queries cached model catalog data (`src/diagnostics/models-cli.ts`, `AX-001`).
  Lists offered models, supported reasoning efforts, output token prices, and
  governance approval tags (`allow`, `ask`, `deny`). Default output is human-readable
  text summary; `--json` emits the model report JSON preserving the shape consumed
  by VS Code Manage Model Approvals.
- `coagent8 doctor [--scope models|health] [--backend codex|claude|agy] [--json]`:
  Runs diagnostics (`src/diagnostics/doctor.ts`). Default scope is `models` (cached
  catalog view); scope `health` verifies CLI discovery, authentication status, and
  quota headroom. Creates no execution sessions, preserves diagnostic redaction, and
  exits cleanly on SIGINT. Default output is human text; `--json` emits the full
  diagnostic report.
- `coagent8 session list [--json]`:
  Lists known active and historical sessions for the current workspace
  (defaults to `process.cwd()`, aligning with MCP workspace resolution). Default output
  is a human-readable table/summary; `--json` emits an array of session metadata.
- `coagent8 session history <handle> [--cursor <cursor>] [--limit <n>] [--json]`:
  Inspects paginated turn history for a session handle (`src/sessions/`). Bounded by
  `--limit` (1 to 100, default 20). Rejects invalid handles or unknown cursors with
  errors matching MCP `session`. Default output is human text; `--json` emits paginated
  turn records.
- `coagent8 session cancel <task_handle|root_handle> [--data-dir <dir>] [--json]`:
  Cancels as `session` with `action: cancel` does, without a question, a task or root of any server of the data directory
  (default: that of `coagent8_DIR`, else `~/.coagent8`). It prints what was observed, with `--json` as one object with
  `cancelled`, `message` and the task's `state` or the root's `ended`, `running` and `interrupted`. Exit code 0 also when no
  end was observed or nothing was left to cancel, 1 for a refusal, 2 for a usage error, 130 after Ctrl+C, which ends only
  the wait.
- `coagent8 top [--root <handle> [--all-workspaces] | --workspace <dir> | --all-workspaces] [--all] [--data-dir <dir>] [--json] [--once]`:
  The [live panel](#live-panel). `--json` emits snapshots as lines of JSON.
- `coagent8 wait <task_handle> [--data-dir <dir>] [--notes-dir <dir>] [--timeout-ms <ms>]`:
  Waits until a delegated task finishes and prints its result. It only reads, so a wait that is
  stopped or times out leaves the worker running. Exit code 0 when the worker completed, 1 when it
  failed, stopped at a provider's limit, was cancelled or the wait timed out, 2 for a usage error.
- `coagent8 issue [--title <text>] [--open] [--no-open] [--json] [what happened...]`:
  Prints a sanitized bug report and the URL of the GitHub form filled in with it; for a report too long for
  a URL the form gets a shortened text or none, and the output says to paste the report. It never submits
  the report, and opens the browser only with `--open` or after a confirmation on a terminal.

#### Management and integration commands

Loaded lazily from `setup.cjs` (`src/integrations/setup-cli.ts`):
- `coagent8 setup [--clients=codex,claude,agy]`:
  Registers CoAgent8 with the specified native hosts and reconciles client skills.
- `coagent8 repair [--clients=codex,claude,agy]`:
  Verifies and restores missing or corrupted owned host registrations and skills. Exits with
  code 1 also when the selected runtime has no usable Windows job helper
  ([per-call containment](#windows-per-call-containment-windows-001)).
- `coagent8 status [--clients=codex,claude,agy]`:
  Inspects installation and registration status across hosts without running full doctor.
- `coagent8 cleanup [--clients=codex,claude,agy] [--apply=<token>]`:
  Previews owned registration and skill removals; applies removals only when passed
  a valid preview token via `--apply=<token>`.
- `coagent8 skills status|install|uninstall|enable|disable [--clients=codex,claude,agy] [--skills=...] [--apply=<token>]`:
  Manages client skills. Status takes only `--clients`. Mutations produce preview tokens
  that must be applied with `--apply=<token>`. Applying a mutation preview requires
  targeting exactly one client.
- `coagent8 runtime status|unpin [--namespace=current|dev]`,
  `coagent8 runtime pin|rollback <sha256> [--version=<version>] [--reason=<text>] [--namespace=current|dev]`,
  `coagent8 runtime prune`:
  Inspects the owned runtime copies, pins one, clears the pin or removes the unreferenced copies.
  Every action but `status` writes at once, without a preview. An argument that the action does not
  take is refused before anything changes.
- `coagent8 data migrate [--apply] [--data-dir=<path>]`:
  Shows what the [migration](#migration-of-the-08-files) would do, and changes nothing, not even by a lock file. `--apply` runs it, also
  after an export, and prints the report. Exit code 0 also for a preview that could go on, 1 for a refusal.
- `coagent8 data export --to-0.8 [--data-dir=<path>]`:
  Writes the data back to the files of 0.8 and prints the report and the next step. The option is the consent; without
  it the command is a usage error.

`--data-dir` stands for the data directory of that call; `~` at its start is the home folder, as the printed paths show it. `data migrate` moves the sessions in `<path>/sessions`, and reads once those in the folder that
`coagent8_SESSIONS_DIR` (or the older `coagent8_SESSIONS`) names. `data export` always writes to `<path>/sessions`. A path that does not exist is refused and not created. Ctrl+C cancels as the migration and the export allow.

#### Server command

- `coagent8 mcp`:
  Starts the standard MCP JSON-RPC server over stdio. Protocol traffic uses stdout;
  diagnostics and operational logging use stderr.

### Exit codes

| Exit code | Meaning | Conditions |
| --- | --- | --- |
| `0` | Success | Command completed successfully; `--help` or `--version` executed; clean MCP shutdown. |
| `1` | Operational failure / domain refusal | Business logic refusal or unfulfilled prerequisite: `status` reports no ready clients; `cleanup` has blocked/conflicting items; skill action encounters conflicts; review evaluates to BLOCKED. Also a wrong argument of `setup`, `repair`, `status`, `cleanup`, `skills` or `runtime`. |
| `2` | Syntax or usage error | Invalid arguments, unknown command or option, missing required argument (e.g. missing `<handle>` for `session history`), malformed flag syntax. `setup`, `repair`, `status`, `cleanup`, `skills` and `runtime` exit with 1 instead. |
| `130` | Interrupted by user | Received SIGINT (Ctrl+C). Guaranteed process teardown and file lock cleanup complete before exit. |

### Output streams, redaction and buffer bounds

- **Standard output (stdout)**:
  Reserved exclusively for command results (human-readable text or JSON) or MCP
  protocol messages. Total buffered stdout for CLI commands is bounded by
  `maxBufferBytes` (512 KiB) to prevent unbounded memory allocation; `maxLineBytes`
  bounds a single newline-terminated record before parsing (16 MiB by default for
  backend turn event streams, configurable via `limits.maxEventLineMiB` from 1 to
  511 MiB or `null` to turn off while keeping Node.js's maximum string length guard;
  512 KiB by default for non-turn reads). Output lines are
  strictly newline-terminated.
- **Standard error (stderr)**:
  Reserved for error messages, warnings, and diagnostic telemetry. All output written
  to stderr passes through `redactDiagnostic` to strip API keys, auth tokens, and
  user home directory paths.
- **JSON contract**:
  When `--json` is specified, stdout contains strictly valid JSON followed by a
  trailing newline. Errors encountered during `--json` execution format structured
  error representations or emit diagnostic errors to stderr with exit code 2 or 1.

### Invocation examples

```bash
# Display root help
coagent8 --help

# Open the live panel (TTY terminal)
coagent8

# Query version
coagent8 --version

# Run explicit MCP server over stdio
coagent8 mcp

# Inspect available models and prices as human text
coagent8 models

# Query models in JSON format for scripting or editor integration
coagent8 models --backend codex --json

# Run doctor health checks in JSON
coagent8 doctor --scope health --json

# List active sessions in current repository
coagent8 session list

# View paginated session turn history
coagent8 session history syn_sess_5aaa080be2d8f37fb564ca08 --limit 10

# Check client registration status (JSON output)
coagent8 status --clients=codex,claude,agy

# Preview cleanup of owned registrations and skills
coagent8 cleanup --clients=codex

# Apply previewed cleanup with token
coagent8 cleanup --clients=codex --apply=3f7b2a9e...

# Syntax error example (exits with code 2)
coagent8 models --invalid-opt
# stderr: Unknown argument '--invalid-opt'. Usage: coagent8 models [--backend codex|claude|agy] [--json]

# Domain failure example (exits with code 1)
coagent8 status --clients=codex
# stdout: [...] (no ready clients found) -> exit code 1
```

### Registration migration and coexistence

CoAgent8 registrations across native hosts (Codex CLI, Claude Code, Antigravity,
and VS Code) transition from legacy direct runtime bundle invocation to the
explicit `mcp` subcommand (`CLI-FIRST-001a2`).

#### Supported registration shapes

1. **Legacy registration shape (direct invocation without subcommand)**:
   - Node-invoked runtime bundle:
     ```json
     {
       "command": "<nodePath>",
       "args": ["<root>/runtime/<sha256>/index.cjs"],
       "env": { "coagent8_CONFIG": "...", "coagent8_DIR": "..." }
     }
     ```
   - Binary invocation (shim or global executable):
     ```json
     {
       "command": "coagent8",
       "args": []
     }
     ```
   - Transport behavior: Connected hosts stream JSON-RPC over non-TTY stdio pipes.
     Option D routes unadorned non-TTY invocations directly to the legacy MCP
     server without human interaction.

2. **Modern registration shape (explicit `mcp` subcommand)**:
   - Node-invoked stable launcher (which in-process loads the target `<root>/runtime/<sha256>/index.cjs` selected by `pointer.json`; `-dev` builds target `<root>/runtime/dev/index.cjs` unless opted in, while legacy registrations may still point directly at `<root>/runtime/<sha256>/index.cjs`):
     ```json
     {
       "command": "<nodePath>",
       "args": ["<root>/runtime/current/index.cjs", "mcp"],
       "env": { "coagent8_CONFIG": "...", "coagent8_DIR": "..." }
     }
     ```
   - Binary invocation:
     ```json
     {
       "command": "coagent8",
       "args": ["mcp"]
     }
     ```
   - Transport behavior: Always initializes and starts the MCP JSON-RPC server
     over stdio regardless of terminal or pipe state.

3. **Host configuration formats**:
   - **Codex CLI**: `[mcp_servers.coagent8]` in `~/.codex/config.toml` (TOML
     table; preserves `tool_timeout_sec = 1800`).
   - **Claude Code**: `mcpServers.coagent8` in `~/.claude.json`.
   - **Antigravity**: `mcpServers.coagent8` in `~/.gemini/config/mcp_config.json`.
   - **VS Code editor profile**: `servers.CoAgent8` in profile `mcp.json`
     (case-sensitive server key `CoAgent8`).
   - **VS Code provider fallback**: `McpStdioServerDefinition("CoAgent8", nodePath, [runtime, "mcp"], env)`
     in `extension.ts`.
   - **Shipped template**: Root `mcp.json` packaged for distribution and workspace
     reference.

#### Runtime path extraction and validation contract

Runtime path extraction in the integration layer (`src/integrations/setup-storage.ts`)
is governed by a single validated helper (`extractRuntimePath`), eliminating ad-hoc
indexing and preventing duplicated `.args.at(-1)` assumptions:

1. **Argument layout inspection**:
   - If `entry.args.at(-1) === "mcp"`: the runtime candidate is `entry.args.at(-2)`.
   - If `entry.args.at(-1)` is a path ending with `index.cjs`: the runtime candidate
     is `entry.args.at(-1)` (legacy shape).
   - Any other argument layout yields `null`.
2. **Strict containment and path validation**:
   - The candidate path must be absolute and resolve inside the owned runtime root:
     `~/.coagent8/runtime/current/index.cjs`, `~/.coagent8/runtime/dev/index.cjs`, or
     legacy `~/.coagent8/runtime/<sha256>/index.cjs` for standalone clients, or
     `<globalStorage>/okidev.coagent8-mcp/runtime/<sha256>/index.cjs` for VS Code.
   - The subdirectory name must be `current`, `dev` (under `~/.coagent8/runtime`), or
     exactly 64 hexadecimal characters (`/^[a-f0-9]{64}$/`), and the file basename must
     be `index.cjs`.
3. **Command and argument bounds (anti-widening invariant)**:
   - The executable `entry.command` must resolve to Node (`process.execPath` or
     the candidate `nodePath`), never an arbitrary shell, script or system utility.
   - Permitted `args` are strictly `[...node.argsPrefix, runtimePath]` (legacy)
     or `[...node.argsPrefix, runtimePath, "mcp"]` (modern). No additional flags,
     trailing options, or foreign tokens are permitted.
   - Binary (`command: "coagent8"`) and `npx` entries have no pinned runtime path
     in `args`; `setupShapedEntry` and `extensionShaped` never claim ownership
     over them. They are classified as manual entries.

#### Stable runtime launcher, pointer precedence and lease-based cleanup (#250)

Owned CLI chat registrations and the Windows `PATH` shim (`~/.coagent8/bin/coagent8.cmd`)
target the stable launcher (`~/.coagent8/runtime/current/index.cjs`, or `dev/index.cjs` for
`-dev` builds unless explicitly opted in), instead of a release-specific `<sha256>` path:

1. **Launcher and atomic pointer**:
   - The small self-contained CommonJS launcher reads `<namespace>/pointer.json` under the
     shared runtime lock (`~/.coagent8/runtime-lock.lease`), validates `schemaVersion: 1` and
     the 64-hex `digest`, derives `<root>/runtime/<digest>/index.cjs`, records a per-process
     runtime lease in `<root>/runtime/leases/<pid>-<token>.json`, sets
     `Symbol.for('coagent8.runtimePath')` so `getRuntimePath()` (`wait`, `doctor`) reports
     the resolved immutable `<sha256>/index.cjs`, and `require()`s the bundle in-process.
   - A direct launch from `<sha256>/index.cjs` that serves MCP or runs `wait` (such as a legacy registration) also
     registers a per-process runtime lease in `<runtimeRoot>/leases/`.
   - The installer's probes register leases too, and a forced stop runs no exit handler: once a
     probe's exit is observed, `probeRuntime` removes the lease of its PID and digest created
     while it ran; without that observation the lease stays for cleanup to judge (#418).
2. **Pre-switch verification and SemVer precedence**:
   - Before switching `pointer.json`, the installer writes and verifies the full copy in
     `<root>/runtime/<sha256>/`: `index.cjs` SHA-256, Windows `coagent8-job.exe` SHA-256 (when present),
     and optional `setup.cjs` / `skills/`; `version.json` is written when missing and not verified.
     `setupClients` also probes the bundle and launcher over stdio MCP before changing any
     host registration.
   - Full SemVer 2.0.0 precedence including prereleases (`compareSemver`) governs pointer
     updates: higher wins; equal version and digest is a no-op; equal version with another
     digest keeps the incumbent and reports it (except when the VS Code extension explicitly
     replaces an unpinned equal-version pointer on `extensions.onDidChange` or activation,
     `#295`); lower versions do not overwrite the pointer of a verified copy (downgrade guard), while a missing or corrupt
     one is replaced. An explicit persisted pin (`coagent8 runtime rollback|pin`) holds its version until `coagent8 runtime unpin`.
   - `rollback` and `pin` refuse a runtime older than 0.9.0, or one that does not tell its version, while
     `migration.json` of the data directory (`coagent8_DIR`, otherwise `~/.coagent8`) says `done` or `intent`, or is missing beside a `coagent8.db`. An `intent` after an export counts once it has moved a folder; until then the files of 0.8 are in place. The error names the export, and
     without `done` first `coagent8 data migrate --apply`, because the export refuses a migration that has not finished or has no `migration.json`. A file that is not
     valid refuses too (#475). The version is the one in the code of the bundle, then the one in `version.json`; `--version=` labels the
     pointer, and a `version.json` that the call creates. A prerelease of 0.9.0 passes. No option overrides this.
   - Each VS Code window tracks its own serving bundle and digest (used by `syncProfile` and
     `provideMcpServerDefinitions` so config refreshes during a wait never restart the server
     early). When `vscode.extensions.onDidChange` sees an on-disk digest differing from the
     window's serving digest (in a local window, also not previously refused for the current pin
     state), it polls until the activity files (below) show no work in either data directory (showing
     one notice when it first sees work). A local window then adopts the shared pointer if another
     window already switched or otherwise verifies and selects the new runtime, re-checks for
     tasks right before firing the MCP definition change, and notifies the user with the build
     version and 8-hex digest (`#295`). A remote window instead copies the bundle into its
     storage, re-checks and fires the change, with no pointer and without that notice. Unchanged
     bundles fire no runtime definition change. Extension hosts and servers from older builds cannot
     run the new switch handler, so the first upgrade to this build still needs one reload.
     `doctor` (`scope: "health"`) reports the startup-cached running build as `<version> (<8-hex>)`.
3. **One-time migration and update behavior**:
   - Owned legacy `<sha256>` CLI registrations and shims migrate once to the stable launcher
     after installation and verification, preserving manual/edited entries. The migration of
     CLI chats still needs one vendor extension restart; subsequent extension updates switch
     `pointer.json` only, change no CLI chat registration, and show no Update CLI Chats or
     Restart Extensions prompt from CoAgent8. Open chats keep their running runtime until
     reopened; new chats load the new runtime.
4. **Lease-based runtime cleanup**:
   - `cleanupUnreferencedRuntimes` runs under `runtime-lock.lease` and inspects client
     configs, `installs.json`, `coagent8.cmd`, active `pointer.json` targets, and active
     per-process runtime leases (`pid`, `token`, `digest`, `createdAt`, `mtimeMs` heartbeat,
     and Linux `/proc/<pid>/stat` start time or bounded aged OS identity verification).
   - Uncertain, unreadable, or malformed references count as in use. A registration, shim or live process lease
     keeps its `<sha256>` copy; a pointer keeps its copy while its namespace is referenced or kept, which the cleanup
     of an uninstall does not do by itself.

An **activity file**, `<data directory>/activity/<pid>-<identity>.json`, shows that a server works.
Each server writes its own for every admitted `tools/call` and background task and removes it when
none is left. Its fields are `pid`, `identity` (null when the system does not tell), `active` (the
count), `updatedAt` and `storage`, the format the server keeps sessions and tasks in (`sqlite`, or
`files-0.8` from a server of 0.8; a record without it means the latter). A call that can start a turn is refused when the file cannot be
written. Before the VS Code extension writes its `mcp.json` entry for a switched runtime and fires the
change that makes VS Code restart the server, it decides from these files alone, in its storage and in
`~/.coagent8`; a file it cannot read counts as work while the process its name gives lives. Servers
before 0.8.2 write none, so their running work is not seen. A missing folder means no work. One that
exists and still cannot be listed after a few short retries does not tell (#464): the extension then waits as for
work, with one warning that names the folder and the reason, and goes on by itself once it can read the
folder; the migration of the 0.8 files and the export do not wait for it, but end with an error that names it
and leave the data as it was.

#### Owned-entry migration semantics

Owned registrations migrate automatically to the explicit `mcp` shape:

1. **Migration triggers**:
   - `coagent8 setup`: when registering or updating clients.
   - `coagent8 repair`: when restoring or reconciling owned registrations.
   - **VS Code extension update / activation**: when synchronizing profile
     `mcp.json` entries.
2. **Ownership identification**:
   - **Standalone clients**: Ownership requires matching the SHA-256 fingerprint
     recorded in `~/.coagent8/setup.json` (`saved.owned[client]`), or matching
     the strict `setupShapedEntry` fallback when `setup.json` is absent.
   - **VS Code profile**: Ownership requires matching the entry digest recorded
     in `~/.coagent8/vscode-mcp.json` (`recorded.entry` or `recorded.pending`),
     or `extensionShaped` only when no record exists. Entries recorded by a
     newer extension version are never replaced by an older version.
3. **Pre-mutation verification**:
   - The candidate bundle is written to its immutable runtime path and probed:
     `probeRuntime` initializes the server over stdio and reads the tool list.
   - Codex host-level call verification (`probeCodex`) executes where supported.
     Claude Code and Antigravity update upon verified runtime probe
     (owner decision 2026-10-09).
4. **Checked atomic replacement and rollback**:
   - Updates write through `writeChecked` under the integration lease (`~/.coagent8`
     or `~/.coagent8/vscode-mcp`), writing to a temporary file (`.tmp`) and
     renaming atomically while verifying expected before-content.
   - Private tagged backups are written to `~/.coagent8/setup-backups/<origin>-<uuid>/`.
   - On Codex, `tool_timeout_sec = 1800` is preserved on the CoAgent8 table.
   - If candidate checks fail or concurrent modification occurs, rollback
     restores only the unchanged previous entry, preserving external edits and
     retaining backups if restoration conflicts.
5. **Shared registration environment policy across VS Code instances**:
   - Standalone CLI client registrations (`~/.claude.json`, `~/.codex/config.toml`,
     and `~/.gemini/config/mcp_config.json`) omit `coagent8_DIR` from environment
     settings, ensuring standalone CLI chats default to shared user storage
     `~/.coagent8` rather than instance- or profile-isolated directories.
   - Only VS Code profile `mcp.json` registrations set `coagent8_DIR: storage`
     pointing to the profile extension's global storage. When VS Code setups run
     for external CLI chats, `coagent8_DIR` is omitted from `env`, migrating
     legacy profile-directed CLI registrations.
6. **Downgrade prevention across CLI registrations**:
   - Runtime bundles co-locate version metadata (`version.json` adjacent to
     `index.cjs` or extracted `SERVER_VERSION` string).
   - `readRegistrations` inspects registered runtimes and compares candidate versus
     registered versions using `newerVersion`. If a registration points to a
     runtime strictly newer than the candidate version, it is flagged as
     `isNewer: true` and is not marked `outdated: true`.
   - Setup (`setupClients`) preserves `isNewer` registrations, skipping overwrites.
   - The VS Code extension update notifications, status items, and "Update
     CoAgent8 in All CLI Chats" commands never propose or perform a downgrade
     on a client registered to a newer runtime.

#### Manual entries and user guidance

1. **Strict preservation of user-managed entries**:
   - Manual entries (entries created by the user, pointing to custom wrappers,
     or containing unrecorded environments/flags) are never overwritten,
     mutated, or deleted by setup, repair, or the extension.
   - `coagent8 status` reports them as `state: "manual"`.
2. **Compatibility and transition guidance**:
   - Legacy manual entries remain functional over non-TTY stdio through Option D.
   - Documentation and `coagent8 status` provide actionable guidance:
     ```text
     Manual CoAgent8 entry detected in ~/.claude.json.
     To update to modern syntax, change your entry to invoke 'mcp':
       "args": [".../index.cjs", "mcp"]
     ```

#### Pinned copies and npx pattern

1. **Pinned runtime copies**:
   - CLI runtime copies in `~/.coagent8/runtime/<sha256>/index.cjs` are immutable
     and content-addressed, referenced through `~/.coagent8/runtime/current/index.cjs`
     (via `pointer.json`). Unused copies are removed by lease-aware cleanup
     (`cleanupUnreferencedRuntimes` / `coagent8 runtime prune`) only when no
     registration, shim, pointer, or active per-process runtime lease references them.
   - The VS Code extension prunes unreferenced bundle copies in its global
     storage (`pruneRuntimes`) under the same lease-aware check during synchronization,
     keeping active copies intact.
2. **The `npx` pattern for manual or ephemeral use**:
   - For users, CI pipelines, or foreign environments invoking CoAgent8 via npx
     without global installation, the supported invocation pattern is:
     ```bash
     npx -y coagent8@<version> mcp
     ```
   - Always specify the exact package version (e.g. `coagent8@0.8.0`) and the
     explicit `mcp` subcommand.
   - `npx` is user-facing documentation guidance; setup and the extension never
     download packages or run `npx` dynamically.

### VS Code extension PATH opt-in and lifecycle specification

#### Strict opt-in invariant

CoAgent8 never changes the user's `PATH` environment variable or creates a binary shim without an explicit, interactive "Yes" confirmation from the human user in the VS Code extension.

- **No programmatic granting**: No CLI flag, command argument, configuration setting, environment variable, or AI agent capability can grant permission to modify `PATH` or install shims.
- **Fail-safe default**: In the absence of an explicit user affirmative action, no system or environment modifications occur.

#### Opt-in prompt lifecycle

1. **Triggering conditions**:
   - The opt-in prompt is presented at most **once** per VS Code installation, immediately following a successful initial setup or CLI connection where at least one coding CLI is verified and ready.
   - It is never shown when running in remote editor environments (e.g. `vscode.env.remoteName`).
2. **Wording and choices**:
   - **Notification message**:
     ```text
     Add 'coagent8' to your user PATH so you can run it from any terminal?
     ```
   - **Interactive actions**:
     - `Yes`: Installs the owned shim, adds the directory to user `PATH` (on Windows), records ownership in `~/.coagent8/installs.json`, and records `pathPrompt: "accepted"` in `setup-state.json`.
     - `No`: Dismisses the prompt and records `pathPrompt: "declined"` in `setup-state.json`.
     - **Dismissal** (closing notification or timeout): Handled identically to refusal and recorded as `pathPrompt: "dismissed"` in `setup-state.json`.
3. **No automatic re-prompting**:
   - Both "No" and dismissal persist in the extension's onboarding state (`setup-state.json`). The extension will never automatically prompt the user again.
4. **On-demand user commands**:
   - Explicit VS Code commands are registered to allow users to inspect, enable, or disable PATH integration at any time:
     - `CoAgent8: Add to PATH` (`coagent8.addPath`): Prompts the user, creates the shim, and updates `PATH`.
     - `CoAgent8: Remove from PATH` (`coagent8.removePath`): Removes the owned shim and `PATH` entry, updating ownership records.
   - The status is also displayed in the **Manage Coding CLIs** interface.

#### Binary shim topology per operating system

1. **Windows**:
   - **Shim directory**: `%USERPROFILE%\.coagent8\bin` (added to user `PATH`).
   - **Shim executable**: `%USERPROFILE%\.coagent8\bin\coagent8.cmd`.
   - **Invocation contract**: The shim invokes Node.js with the stable runtime launcher:
     ```bat
     @echo off
     "node" "<root>/runtime/current/index.cjs" %*
     ```
     (or configured Node binary if explicit), which resolves the verified content-addressed
     runtime copy via `pointer.json` under the shared runtime lock.
2. **POSIX (macOS / Linux)**:
   - **Shim location**: `~/.local/bin/coagent8` (a single executable shell script).
   - **PATH behavior**: If `~/.local/bin` is already present on the user's `PATH`, no environment modification is made. If `~/.local/bin` is not on `PATH`, the extension does not edit user shell startup files (`.bashrc`, `.zshrc`, `.profile`); instead, it surfaces actionable guidance for the user to add `~/.local/bin` to their profile manually. POSIX implementation is deferred to subsequent platform acceptance cards.
3. **Runtime copy targeting, extension updates and installation handoff**:
   - The shim targets the stable launcher `~/.coagent8/runtime/current/index.cjs` (never the
     versioned extension installation directory or a per-release `<sha256>` path once
     migrated).
   - Because VS Code deletes older version folders upon extension upgrade, pointing to
     versioned extension folders would break the shim; routing through `current/index.cjs`
     and content-addressed `~/.coagent8/runtime/<sha256>/` keeps the shim working across
     updates and shared across editor installations (Stable, Insiders).
   - When an extension installation updates to a new version, activation installs and
     verifies the new runtime copy and updates `pointer.json` according to SemVer
     precedence (never downgrading to an older version). Legacy or dangling shims are
     migrated or repaired to `current/index.cjs` only when `hash(file) === shimHash`; if the
     user has edited or replaced the shim (`hash(file) !== shimHash`), the extension strictly
     preserves the user's shim and leaves it untouched.
   - Unused runtime copies are removed only when no registration, shim, pointer, or active
     per-process runtime lease references them.

#### Ownership record in `~/.coagent8/installs.json`

To survive extension uninstalls and prevent orphaned artifacts, PATH ownership is tracked in the shared state file `~/.coagent8/installs.json` alongside other setup installations. Multiple VS Code installations (such as Stable and Insiders) share this record safely via installation reference tracking.

```json
{
  "path": {
    "shimPath": "C:\\Users\\User\\.coagent8\\bin\\coagent8.cmd",
    "pathEntry": "C:\\Users\\User\\.coagent8\\bin",
    "runtime": "C:\\Users\\User\\.coagent8\\runtime\\<sha256>\\index.cjs",
    "addedToPath": true,
    "shimHash": "<sha256-hex-digest>",
    "installations": [
      "<extensions-folder-path>"
    ]
  }
}
```

- **Recorded attributes**:
  - `shimPath`: Absolute path to the generated shim file.
  - `pathEntry`: Exact directory string configured for the user `PATH`.
  - `runtime`: Path to the content-addressed runtime copy targeted by the shim.
  - `addedToPath`: Boolean flag indicating whether CoAgent8 actually inserted `pathEntry` into `HKCU\Environment Path`. If `pathEntry` was already present on `PATH` before opt-in, `addedToPath` is `false`.
  - `shimHash`: SHA-256 cryptographic digest of the shim file contents when generated.
  - `installations`: List of canonical extensions directory paths of VS Code installations that have opted in. A second installation opting in appends its installation path to this list without overwriting the record or corrupting the shared shim.
- **Integrity invariant**:
  - Only recorded, unmodified artifacts are ever removed. If the shim file has been modified or replaced by the user (`hash(file) !== shimHash`), it is strictly preserved.
  - An existing user `PATH` entry that CoAgent8 did not insert (`addedToPath === false`) is never deleted.
  - Runtime pruning reads `installs.json` first: when it is unreadable, not a JSON object, or holds a `path` record without a readable `runtime`, nothing is pruned, since that record may still guard a shim's runtime.

#### Windows registry write and environment broadcast

1. **Registry target**:
   - `HKCU\Environment`, value `Path`.
   - `HKCU\Environment` belongs to the signed-in account, so enable and uninstall cleanup act on it only for that account's profile directory, taken from the process token (`os.userInfo().homedir`), never from `HOME` or `USERPROFILE`. A redirected home, such as a test fixture, is refused before any file or registry change.
2. **Value type preservation (`REG_EXPAND_SZ` vs `REG_SZ`)**:
   - The existing value kind is inspected (`GetValueKind('Path')`).
   - If the value is `REG_EXPAND_SZ` (containing unexpanded environment variables such as `%USERPROFILE%` or `%SystemRoot%`), it must be read without expansion (`DoNotExpandEnvironmentNames`) and written back strictly as `REG_EXPAND_SZ`.
   - `REG_SZ` is preserved as `REG_SZ`.
3. **Preservation, deduplication and ownership recording**:
   - All existing entries are preserved in their original sequence.
   - Deduplication uses case-insensitive, trailing-slash-normalized comparison (e.g. `C:\Users\User\.coagent8\bin` matches `c:\users\user\.coagent8\bin\`).
   - If the directory already exists in `Path`, no redundant entry is appended and `addedToPath` is recorded as `false`. If appended, `addedToPath` is recorded as `true`.
   - Every write is read back. A write that fails or times out may still have reached the registry, so enable reads `Path` again and takes its entry out; when that cannot be confirmed, the shim and the ownership record stay, enable reports the failure, and Remove from PATH or the uninstall hook removes the entry later. Writing an empty value deletes `Path`, and the deletion is verified.
4. **Prohibition of `setx`**:
   - The legacy `setx` utility is strictly forbidden because it silently truncates variables longer than 1024 characters, corrupting user environments.
5. **Change broadcast**:
   - Upon updating `HKCU\Environment`, the extension broadcasts `WM_SETTINGCHANGE` with `lParam = "Environment"` (`HWND_BROADCAST`, `SMTO_ABORTIFHUNG`) so active shells and Windows Explorer update their environment without requiring a system sign-out.
   - The broadcast runs in an owned, awaited child process (never detached) whose whole lifetime, including PowerShell start, is bounded: 5000 ms after enable, at most 1500 ms of the remaining budget during uninstall. A broadcast that cannot start or finish in time does not fail the operation; the result reports `environmentNotified: false` and the notice tells the user that a sign-out applies the change.
6. **No visible console window**:
   - All registry manipulation and broadcast calls run quietly without showing a console or terminal window (Node `windowsHide`, which gives a non-detached child `CREATE_NO_WINDOW`; a detached child would not get it).

#### Uninstallation lifecycle cleanup

The native `vscode:uninstall` hook (`dist/uninstall.cjs`) performs automatic cleanup:

1. **Execution constraints and time bounding**:
   - Runs in Node.js after extension uninstall and VS Code restart, without the VS Code API.
   - Enforces VS Code's 5-second termination deadline.
   - Acquires the shared file lock (`withFileLock`) in `~/.coagent8` with a maximum wait of 1.5 seconds (`LEASE_TIMEOUT_MS = 1500`).
   - Any environment broadcast during uninstall is awaited and bounded to at most 1500 ms of the remaining budget, ensuring ample time remains within the 5-second limit for state persistence and other cleanup steps (profile `mcp.json` and client skills).
2. **Installation isolation and reference counting**:
   - Reads `~/.coagent8/installs.json`.
   - Matches the current uninstall against `path.installations`. If this installation is not in the list, PATH artifacts are left untouched.
   - Removes this installation from `path.installations`.
   - If other installations remain in `path.installations`, the shim and `PATH` entry remain active for those installations and are preserved. If the uninstalled installation's local storage held the targeted runtime, the hook retargets the unchanged shim to a remaining installation's verified runtime and updates `shimHash`.
3. **Artifact verification and removal (when no installations remain)**:
   - When `path.installations` becomes empty:
     - Verifies the shim file at `shimPath`:
       - If the shim was modified by the user (`hash(file) !== shimHash`), the shim is left on disk, the `PATH` entry is preserved (even if `addedToPath === true`), and the recorded runtime copy at `path.runtime` is explicitly protected from deletion and future pruning so the user command remains functional. The ownership record is updated to record persistent user retention (`userRetained: true`, `installations: []`), and this retention is reported in the uninstall log.
       - If the shim is unmodified and matches `shimHash`, the shim file is deleted. If empty, the parent directory (`~/.coagent8/bin`) is removed.
       - If and only if the shim was successfully removed and `addedToPath === true`, reads `HKCU\Environment` `Path`, removes the exact recorded `pathEntry` (normalized), writes back the updated value preserving its `REG_EXPAND_SZ` type, and broadcasts the environment update within the remaining budget (at most 1500 ms). A removal that cannot finish keeps the shim and the record and reports `blocked`; Remove from PATH shows that reason instead of reporting success or a missing integration. If `addedToPath === false`, the registry `Path` is left untouched.
       - When the shim is removed, the unreferenced runtime copy at `path.runtime` may be pruned if no other registration references it, and the `path` property is removed from `~/.coagent8/installs.json`.
4. **Failure isolation**:
   - Registry or file access errors during PATH cleanup do not abort uninstallation of MCP profile registrations or client skills. All errors are caught, sanitized via `redactDiagnostic`, and recorded in the uninstall JSON envelope.

#### Coexistence with global npm installations (`npm install -g coagent8`)

Both `npm install -g coagent8` (installed into npm's global prefix, e.g. `%APPDATA%\npm` or a Scoop/Homebrew prefix) and the VS Code extension's shim (`%USERPROFILE%\.coagent8\bin\coagent8.cmd` on Windows, or `~/.local/bin/coagent8` on POSIX) can exist simultaneously on the system `PATH`:

1. **Resolution order**:
   - The operating system shell searches directories in the exact sequence they appear in the merged `PATH` variable (system PATH followed by user PATH, or user profile shell config).
   - Whichever directory appears earlier in the active `PATH` wins when running `coagent8` without an absolute path.
2. **Version divergence**:
   - The npm registry version and the VS Code extension version may differ (for example, a stable release like `0.6.1` installed globally via npm while a preview version like `0.7.0` is installed via VSIX).
   - `where.exe coagent8` on Windows or `which -a coagent8` on POSIX lists all available binaries in precedence order.
   - `coagent8 --version` prints only the package version and `coagent8 doctor` does not report the executable path, so `where.exe` or `which -a` is the way to tell which binary a shell runs.
3. **Independent lifecycles and uninstallation separation**:
   - Uninstalling the VS Code extension removes only its owned shim (`~/.coagent8/bin`) and its owned user PATH entry; it never modifies npm's global prefix or deletes the npm-installed binary.
   - Conversely, running `npm uninstall -g coagent8` removes the global npm package but leaves the VS Code extension shim and its ownership records in `~/.coagent8/installs.json` intact.

## Target orchestration design (not implemented)

MCP will adapt to the matching packaged execution CLI under CLI-FIRST-001.
Both enter the same task engine, policy, adapters and session owners. Task inputs
describe objective, role, scope, acceptance, profile, context, dependencies and
optional model/effort. Stable IDs and idempotent request handling precede writers.

~~~mermaid
flowchart TD
    Host["Client coordinator"] --> MCP["MCP adapter"]
    MCP --> CLI["Matching packaged execution CLI"]
    Direct["Direct CLI user"] --> CLI
    CLI --> Engine["Shared task engine and policy"]
    Engine --> Worker["Verified worker profile"]
    Engine --> Checks["Checks and independent review"]
    Engine --> Ledger["Root limits, leases and evidence"]
~~~

States: queued, running, waiting for input, succeeded, failed, cancelled and
interrupted. Results carry actual backend/model/profile, task/root/parent identity,
workspace/candidate identity, changes/artifact references, checks, usage availability
and next actions. Worker completion does not establish root acceptance.

Execution is the same for every role (#211); a role decides prompts, answer contract and session group.
One writer per canonical workspace is default; authorized disjoint/separate
workspaces permit parallel work. Preserve dirty baselines/partial work, reject
escaping writes and detect integration conflicts. Skills cannot authorize tools.

Reserve root limits atomically before each call/child launch. Retries share time/
call/depth/concurrency budgets and require reconciliation after lost responses.
No silent explicit-model fallback or claimed monetary cap unsupported by a backend.
Approval comes from user policy, never a planner/worker/skill assertion.

Task leases/state survive with history off. Disconnect cancels by default; detached
execution requires owned supervision and recovery. Interrupted writes are inspected
before retry. Checks run in the actual candidate and record commands/exits/logs;
agent-reported checks stay distinguished from server-observed evidence. Review
sessions are separate; candidate changes invalidate previous approval.

No delegated gateway is planned (#212): the calling agent coordinates its workers
through [roots](#parallel-workers-159-to-162), with root/parent identity and
bounded limits, and a nested call from a worker stays refused. Cycles, replay, cancellation races and native unobservable fan-out require explicit
handling. Any model can coordinate; no fixed provider pairing is built into policy.

Workflow skills extend the [current single-file packages](#optional-integrations)
into versioned portable packages with owned manifests, conflict detection,
atomic update/rollback and scoped client installation. No bundled script execution.
Detect real client loaders and remote/local path boundaries; verify actual discovery
and use. Plain MCP remains usable without a skill or repository knowledge.

## Write delegation (DELEGATE-001w)

Owner request 2026-10-21: a coordinating agent hands a coding task to another
backend, which changes files in the workspace, and gets the observed changes
back. This is the synchronous first step of [DELEGATE-001](https://github.com/oktawianwybieralski/coagent8/blob/a7c6f72/docs/ROADMAP.md#delegate-001-asynchronous-delegation-and-caller-wake-up);
asynchronous start, `wait` and caller wake-up (`001c-e`) keep this contract and
add an immediate handle ([asynchronous delegation](#asynchronous-delegation-and-caller-wake-up-delegate-001c)).
`consult` and `review` are told to leave the workspace as they found it, and a review's snapshot is checked again after its turn.

**Tool `delegate`.** `task` (required): objective and acceptance criteria,
naming files instead of pasting them. `scope` (optional): workspace-relative
paths the worker may change; default the whole workspace. `checks` (optional):
commands the worker runs before it reports. Shared execution parameters:
`backend`, `model`, `reasoning_effort`, `output_price_below`,
`session_handle` (a fix round in the same worker session), `workspace_path`,
`timeout_ms`. Model consent, price limits, routing and cancellation are the
existing ones; `session` with `action: cancel` stops a running worker.

**Preconditions.** The workspace is a Git work tree. Writers of a work tree hold
disjoint paths ([parallel workers](#parallel-workers-159-to-162)); without a `scope`
a writer holds the whole tree and any other `delegate` there is refused while it runs. The writer records live in
the work tree's Git directory (`coagent8-writer.json` and `coagent8-writers/`, `sessions/writer.ts`), so
every client's server process sees them whatever its data directory; each linked
worktree has its own, which permits parallel writers in separate worktrees.
`consult` and `review` are not blocked. The nested-turn refusal stays: while the
`COAGENT8_NESTED_TURN` marker is set, CoAgent8 refuses to start another
model turn; it is no boundary against a turn that changes its environment.

**Execution (#211).** A delegate turn runs like every other turn: on the host, without a sandbox
or path limit, with the tools of the [turn execution table](#processes-and-backend-profiles).
Approvals stay off, tool features and inherited MCP servers (not the Context7 the user turned on, #227) stay disabled and verified where the
backend allows. The scope is an agreement the worker is told and the server checks afterwards.
Before #211 Codex wrote inside an OS sandbox, Claude Code's `Edit` and `Write` had allow rules
for the workspace and agy edited files without running commands.

**Evidence.** Before the turn the server records HEAD and the `git status` of
the tree, with a content hash of every dirty file. After it, the result lists
what the server observed, separate from the worker's report: changed, added
and deleted paths with a diff stat; paths outside `scope`; files that were dirty
before and changed (the user's uncommitted work); a moved HEAD, a new commit or
a changed branch. The worker is told not to commit, push, reset, stash or
switch branches; the server never does any of them and never cleans up.
When `delegate.resultSection` is `true` (off by default, #288), `delegate` asks the worker to end with a fixed `RESULT` section (`Changed`, `Check`, `Undone`), places it last before the footer (after observed changes and any loop report), and warns when it is missing or incomplete.

**Checks.** The worker runs `checks` where it can and reports each as PASS, FAIL
or NOT_RUN; a denied command is reported, not worked around.
Without `loop`, the calling agent runs the checks itself before accepting the
change (owner decision 2026-10-21); with `loop: true` the server runs them and
their results decide ([server-owned loop](#asynchronous-delegation-and-caller-wake-up-delegate-001c)).

**agy denials (#92, #327).** Where headless agy cannot ask for permission, it ends
its turn without an answer at the first denied action, a command or a file tool
(before #211; turns now skip permission prompts). After a deny rule or a
`PreToolUse` hook the turn goes on (agy 1.6.3, 2026-12-23). A `read_file` in another checkout outside the workspace was denied,
while agy's own data directory stayed readable. Which other paths agy denies
is not established. In a Git worktree or a clone, agy can follow the Git
metadata to the main checkout and read there (reproduced natively on
2026-10-31: `denied_actions` named `read_file`). The writer prompt asks it to stay inside the workspace. After an
empty denied turn the adapter sends one recovery turn in the same conversation
that names the denied actions and the workspace, within the remaining budget.
Natively that turn finished the edit. If it fails too, the result is
`POLICY_DENIED`. The error and the warning in the session history name the
denied actions. They name only identifiers from agy's report, its stderr
line or the tool step that was stopped, at most five, and never paths, arguments or command text. Observed
changes cover both turns.

Before #211 Codex on Windows ran in its unelevated sandbox, which could not start a process from
Node (`spawn EPERM`, 2026-10-21) and ran PowerShell in ConstrainedLanguage mode (2026-11-01).
Without a sandbox neither applies.

**Known limitations.** Claude's `Bash` and agy write wherever the user's account
can. On Windows, `delegate`, like every role, requires the job helper, so a cancelled or timed-out
worker's descendants end with it. Checks are
reported by the worker, not observed by the server (`COAGENT-004b`).

## Parallel workers (#159 to #162)

Owner decisions 2026-10-15 and 2026-11-02: `0.8.0` runs several `delegate` tasks under
one root budget, in separate worktrees or in disjoint `scope`s of one work tree. A Codex
consultation (`syn_sess_aefd355734534ae73f28805a`, 2026-11-05) changed the design in three places:
scope never hides a change, the whole-tree record stays where it was, and a request id is
claimed before anything else happens.

**Task contract.** Start is `delegate`, inspect is `session` with `action: task` or `root`, continue
or queue is `session` with `action: send` (for a running or ended task of any role, #330, #477, #494) or
`delegate` with `session_handle`, and cancel is `session` with `action: cancel`. Task records live in the [database](#where-the-state-is-kept)
and carry `taskHandle`, `rootHandle`, optional `parentTask`, `depth`, `scope`, `sessionHandle`,
actual backend and model, plus the continuation metadata added for `send` (`loop`, bounded
`originalTask` up to 256 KiB: the `task` of the call, for a consult with its files and questions,
`reviewRequest` with the target and `reviewerChecks` of a review, delivered follow-up `messages` and
not-yet-delivered `queuedMessages` up to 64 KiB each / 100 entries / 512 KiB combined with
`originalTask`, opaque `messageRequests` keys per accepted `request_id`, `continues`, `continuedBy`,
explicit `reasoningEffort`, `requestedTimeoutMs`, `outputPriceBelow`, and the CLI's own
`nativeSessionId` when a `delegate` or `consult` ended (a review's can belong to a copy that is gone), with the `projectInstructionsHash` that session then holds,
null for none); `action: task` omits `originalTask`, `reviewRequest`, `messages`, `queuedMessages`,
`messageRequests`, `checks`, `nativeSessionId`, `projectInstructionsHash`, and internal continuation
claimer PID fields. Async task records keep `originalTask`, `messages` and `queuedMessages` even
when `coagent8_HISTORY=off`, so seeding and looped reviews work; finished records are pruned after 7
days when a task starts, `rate_limited` records with `resumeAfter` not before the bounded
`resumeAfter` (capped at 8 days) plus the 2-hour session idle lifetime. The sweeps of old
tasks and of old roots do not depend on each other, and each takes one record at a time: one that
cannot be removed, or that is damaged or cannot be read and has no end note to tell its state, is named
in a warning on stderr and stays (#412). Calling `session`
with `action: "close"` and `delete_history: true` strips `originalTask`, `reviewRequest`, `messages` and
`queuedMessages` from finished task records of that session, with the message texts in their "not
delivered" warnings (also when `coagent8_HISTORY=off`), after which a later `send` cannot seed from
them. The rest of the stored `result`, the agent's answer included, stays until the record is pruned. End notes omit `originalTask`, `reviewRequest`, `messages`, `queuedMessages` (restored from the underlying task
record on read) and `nativeSessionId`; for an `interrupted` task with `queuedMessages`,
`finishedTaskText` reports how many accepted messages were not delivered without exposing their
text. States stay those of the task records as built: `running`, `completed`, `failed`, `cancelled`,
`timed_out`, `interrupted`, and `rate_limited` (#262): a turn whose final error is `RATE_LIMITED`
ends there, final like `failed`. Its record keeps `scope`, the `checks` of a `delegate` or `review` call and,
when the provider's error gives the reset as a field, an absolute time or a relative "Resets in"
form counted from the error, `resumeAfter`. A `rate_limited` task's session stays alive until
`resumeAfter` (bounded to at most 8 days past `lastUsedAt`) plus the normal 2-hour idle lifetime,
both on read and in the expiration sweep, and `resumeAfter` is preserved if a later start fails
before the backend turn runs. The task text says when the limit resets and how to continue, or to
choose another backend; nothing resumes it automatically.

Every advice about a task (the rate-limit and interrupted notices, the refused `send`, the refusal of a
synchronous call and the answer of a repeated review) is written from one answer, `wayOn`
(`src/sessions/tasks.ts`): a message to the task or to the last of its continuations, else a new call
that names only what a session still knows. It follows the continuations by handle, at most
`MAX_TASK_MESSAGES` of them; a cycle or a successor that is damaged or gone gives a call with the full
request. While a claim is held whose successor is not yet recorded, the claimed task is judged like any
other; one that would take a message is named for a moment later (`wait`), never to send to at once. Nothing under a cancelled
root is named. A refused `send` still says by which task it was continued.

`session` with `action: "send"` accepts running and ended tasks of every role. A
`consult` or `review` record without its request (written before #477, too long to keep, or stripped by
`delete_history`) is refused with `INPUT_LIMIT` and the call to make instead. A client's permission
for `session` covers these turns too, also those that edit files. A task that runs in this server gets
the message on its in-memory list (`src/execution/message-queue.ts`), and the call returns the
running task once the record was written with it; a failed write only delays the text to the next
write, as with the result.

An adapter whose CLI can add a message to a running turn hands the task a function for it
(`onSteerable`), which `delegate` and `consult` turns get, never a reviewer's. Codex does it with `turn/steer`,
one request id and one `clientUserMessageId` per message; `delivery: "steered"` says that the
server accepted it. That is no delivery: an accepted message counts as delivered, and enters the
session history, when the server reports it as a user message of the turn (`item/started` with that
`clientId`; measured on 0.162.0 and 0.180.0) and the model then starts another item, since Codex
also records a message that comes while the turn ends, without asking the model again. Codex takes
it with the next model request: after a running command, or at once while an answer streams, which
cuts that answer off. A steered message costs no further call in the root. A refused one (another
turn, a compaction, a Codex before 0.136, which does not report the client's id), one sent before
the turn runs or between turns, and one behind a message that still waits, wait like on the other
backends (`delivery: "queued"`), which is also the answer when the server says nothing for 10
seconds; the turn may then still take the message. A refusal never fails the turn. A steered
message the turn ended without taking waits as well.

Claude Code takes a further user message on the open stream-json input
(`src/backends/claude/steering.ts`); `delivery: "steered"` says that it was written there. It counts
as delivered when the CLI repeats it under the client's `uuid` (`--replay-user-messages`, passed
only for a turn that takes messages) and only then: a `result` also lists in `user_message_uuids` a
message whose turn a hook blocked or (2.1.358) an interrupt ended before it began, which the
conversation does not hold. A message during a tool call is taken with the next model request and
the turn keeps one `result`; one that arrives while the answer streams, or as the turn ends, gets a
second `result` in the same process, which joins the answer and the usage like a notification's.
That further `result` is accepted only when its `user_message_uuids` lists an added message that no
earlier `result` listed; any other, such as a repeated one while a message waits, is a
`PROTOCOL_ERROR`. Both are one adapter run and one call in the root, so `maxCalls` does not count
the second. When the first `result` failed, the turn stays failed and keeps the later answer; each
`result` is classified when it arrives, from the events of its own turn alone. An interrupt carries
`cancel_queued`, since the CLI otherwise goes on with a waiting message; a resumed session does not
hold a message dropped that way or by the end of the process before its turn began, and does hold a
repeated one, or one whose first model request was sent. The CLI sends no replay and lists no uuid
for a message that a `UserPromptSubmit` hook drops during a running turn, so the wait for the turn
of an unheard message ends 5 seconds after the `result`: stdin closes, and what the CLI did not take
waits for a turn of its own. A CLI that a slow hook held up still runs the message after that and
its `result` counts; an interrupt at the end of the wait was measured to end that turn with a failed
`result` instead. No interrupt reaches the CLI after stdin closed, so a cancel or time limit then
stops the process at once while a message is not listed by a `result` or dropped. Messages are sent
with `client_composed`, so a leading `/` is no command and an `@path` is not expanded. There is no
version floor: messages are queued until the CLI has repeated the prompt and unless `system/init`
names the capability `interrupt_cancel_queued_v1`. Measured on 2.1.289 and 2.1.358, 2026-12-29.

`src/execution/message-turns.ts` runs the messages of every role and closes the list; a role gives it
the turn, how its result joins the one before, and for a loop the supervision. Waiting messages run
together as the next turn of the task's session, after a turn that completed: charged to the root like a fix round, within the rest of the task's budget, without a
consent form. From then on a `delegate` or `consult` result keeps the answers of all turns in order, fix rounds
included; its `RESULT` section is the last turn's. In a loop, messages run before the checks of a
round; one that arrives later, up to the end of the loop, gets its turn afterwards whatever the
checks and the review said, unless the worker itself failed. That changes the reviewed work, so
the loop starts again with fresh checks and review (`fixRounds` adds up). The `task` of the
review names every accepted message; the reviewer's session gets none. A message with a turn of its own is
stored as delivered just before the adapter runs, so the record of a server that dies in the turn
says it may have been heard. A result marked `notLaunched` takes the mark back (#439). After such
a turn, and after one refused before it starts, for whatever reason, the message is in
`queuedMessages`, the finished work stays the task's result and a warning names the message with
the reason; so does the end of a task that failed, was cancelled or ran out of time with messages
waiting. The task closes the list in the same tick in which it sees nothing waiting: a message
that comes later waits for the task to end and is answered with `SESSION_BUSY`, starting nothing,
so it cannot undo a cancel. A task of another live server process is refused with
`SESSION_BUSY`.

For a running `review` that next turn is a new round in the same task (owner decision 2026-12-27, #494),
once the verdict of the running one is final. It is collected, checked and briefed like the round of an ended
review below, except that its checks are not asked about again: the user approved them, or lists
them, when the task started, and no form can be shown any more. The verdict of the task is that of the last round,
also `NOT_RUN` when that round stopped, by a cancel or the end of the task's time also before its CLI started. A round refused
for another reason before its CLI started leaves the earlier verdict and names the message. So does a cancel seen
between a completed round and the start of the next: the task ends `completed` with the verdict it has. The result keeps
the earlier rounds apart (`earlierRounds`, 1 MiB together, the newest first), each with its own turn, snapshot and
server verdict, and the footer has only the last. Before a further round starts, the result so far is
stored, so a server that dies in it does not take the findings along.

An ended `consult` goes on in its session through the async start of `consult`. An ended `review`
gets a new round through the async start of `review`, with the recorded target, `reviewerChecks` and
`checks`: the target is collected and the checks run again under the same consent rules, and the verdict comes from that
round alone. The messages are part of the review request and so of the repeat check, so an unchanged tree is not
answered with the old verdict. Nor does an equal review of another task answer for a round (`reviewAgain`): it did not
check the findings this one passes on. A plain call that repeats a completed review starts no turn and has no
task; its answer names the task of that review, if it was asynchronous and still holds its request, for a message. The reviewer also gets the results of the last round that judged
the whole change and of the rounds after it, where the gate's own test (`reportsBlocker`) finds a P1 or P2.
An ended task of several rounds passes on its one result, earlier rounds included.
They go on whole, as stored, with the footer and any frame, since cutting findings out of an answer lost some. The request
calls them earlier results whose verdicts are not the new one, and data to verify that no message can waive; the
gate reads only the new answer. Together they have at most 128 KiB (`MAX_PASSED_ON_BYTES`), the newest first: the
request says where one is cut and where `session` has the whole, and the caller gets a
warning, as for an earlier record that cannot be read. `review.judgedWhole` in the task record says that a round
judged the whole change. The controller sets it where it records a completed review: a complete answer with
COVERAGE: COMPLETE, complete input, and a reviewed state that did not change during the turn. A record
without it counts as not judged.
What follows on successors, `request_id`, roots, model and effort holds for every role. Continuing the
CLI's session through `nativeSessionId` and seeding a new one hold for `delegate` and `consult`; a
`review` whose session record cannot be used starts a new session with the full review request.

For an ended `delegate` task, `send` (`delivery: "continued"`) runs through the same server
execution setup, consent, price limit, writer claim, nested-turn refusal, job helper requirement
and shared async start (including `loop` supervision and check approval, briefing the loop reviewer
with the original task and all follow-up messages) as `delegate`, and refuses a deleted workspace. Each ended task has at
most one successor (`continuedBy`, claimed with the claiming server's PID and process identity
in a transaction before the turn starts and rolled back if the start fails before a turn;
a stale claim with no successor record whose claiming process died or released it in this
process may be taken over, while live claims block concurrent successors); `request_id`
fingerprints only `task_handle` and `message`, so a repeat returns the existing task without
delivering the message twice or starting a second continuation (also after the task
ends or across a switch to seeding). Native-session continuations pass the task's recorded model
and explicit effort whenever they differ from the session's (and avoid inheriting a later
turn's session effort when the task had none). When the session record has expired or is gone,
another record continues the CLI's session through the task's `nativeSessionId`: the live one that
already holds that id (`SESSION_BUSY` while its turn runs), otherwise a new one. When the database cannot be
read, the message is refused and nothing starts. A record with damaged
content is skipped. Messages sent at once share that record, also between servers, so its turn lease
lets one turn at a time run in the CLI's session. The
server that created the record closes it when its own last start ends and no turn was ever started in it,
by any server. Another server can still be starting in it then, for example at its consent form: that
message runs no turn and fails with `SESSION_BUSY` and the advice to send it again, which continues the
CLI's session under a new record. Within one server such a start counts, so the record stays open for it.
A new record is complete from its first write. It takes
`projectInstructionsHash` from the most recently finished task record of the same kind (writing or read-only),
`nativeSessionId`, backend and workspace, whatever its session handle (#363); an interrupted record,
which has no `nativeSessionId`, counts through its session handle or the task it continues. A hash or
null in that record is carried over; without the field the state is not known, and when any of those
records names a hash the new record holds one that no text has, so the current instructions are sent
again, or the line that earlier ones no longer apply. A synchronous turn leaves no task record, so
instructions that only it delivered are not in the carried hash; once the session record has expired,
a later change back to the earlier ones may not be sent again.
Closing a session
removes that id from the readable task records of the workspace. When the earlier session cannot be continued
(closed, invalidated or without a native session id), `send` seeds a fresh session on the
same backend, model, effort and price limit with the original task, earlier messages and
the new message; a `delegate` also gets its scope, checks and a notice to inspect the work tree with
`git status` and `git diff` first. Seeded continuations preserve the recorded root, depth, parent
and continuation grace by matching `continuesTask` in the root reservation (starting a new
root with a warning if the earlier root was pruned, and refusing a cancelled root). Pre-change
`delegate` records without `loop` continue with a warning (and refuse seeding if they lack stored
task text). Roles and profiles per task belong to group 3 of the
[0.8.0 plan](ROADMAP.md#080-plan). `mode: "sync"` has no task, so it refuses `root_handle`
and `parent_task`, and in every role also the continuation of a session in a root: before the first
form, check or turn, naming the calls that go on there (`assertSessionTakesMode`, #505). A session
that a call of the role cannot go on in at all (closed, invalidated, expired, or without the CLI's
own session, where only a `review` goes on) is refused there with `SESSION_INVALID`, naming a call
without `session_handle` and, when the task still takes one, the message: the refusal of the turn
itself would come after the consent form. What a session can still do is decided in
`sessions/continue-arguments.ts`.

**Writer ownership.** A scope becomes a claim: repository-relative paths, following the
symbolic links that exist at the start, refused when they leave the repository or enter
`.git`, compared whole segment by whole segment and without regard to case. Two claims that can
reach a common file overlap, and the later start gets `SESSION_BUSY` before it asks the user
anything, on the check form or the model form. No `scope`, a scope covering the repository, and `loop: true` hold the whole tree: the
loop's checks and review read all of it, and the review gate refuses a tree that changes. A
claim has its own file in `<gitDir>/coagent8-writers/`, so its holder's synchronous updates around
a process start need no lock; the whole tree keeps `coagent8-writer.json`. The lock on that file
serializes every acquire and release. A dead server's writer stops blocking only when no
recorded process group lives and it was not starting a worker, and then only for what overlaps.

A claim schedules writers; it is not a sandbox. Every backend gets it as an instruction (#211;
before, Claude's `Edit` and `Write` allow rules narrowed to it). A link replaced after the start is
not seen, and neither is a hard link between two claims, which compare paths and not files.

**Evidence.** The result still lists the paths the server saw change, up to 200 with a notice that
more changed, and those outside the scope among them. A path that another writer held during the turn is also in `possiblyOtherWriter`,
because the snapshots say what changed and not who changed it: either may have, and a write
that was later restored is seen by neither. An ended writer stays as a tombstone until no
writer of a claim is left, so one still running can name it; a writer that ended before another
started is not its peer. The comparison covers the task's own workspace, so a worker in a subfolder
does not see changes outside it. A check a worker runs sees the half-finished work of the others.

**Root.** An asynchronous `delegate`, `consult` or `review` starts a root, unless `root_handle` names one or a root holds its `parent_task` or
`session_handle`. Its record is in the database. The limits are `rootLimits` of the user's
configuration when the root is created: `maxCalls` 64 (every backend turn of its tasks), `maxConcurrent` 8
(owner decision 2026-11-06, with `maxCalls`), `maxChildren` 16, `maxDepth` 3, `maxMinutes` 240 and `graceMinutes` 60. A calling agent cannot raise them. Every
reservation runs in a transaction, also across server processes; a task's budget is its
`timeout_ms` or the async default (60 minutes, configurable via `limits`), cut to what is left of the
root's running time (and continuation grace when continuing a session of the root), and both the task
handle response and the execution footer state which bound applied.

`maxMinutes` counts running time (#228): the union of the tasks' intervals, from a reservation to its
end, so idle time between calls does not count and tasks running side by side count once; the call limit
and `maxConcurrent` bound how much work runs in parallel. Every write of the record notes the tasks it
sees running (`seenAt`), and a running task's server notes it once a minute, so a task whose server died
without recording its end counts up to the last time it was seen; what a write counted stays counted, a
refused reservation included. Times of a root are read on its own timeline: the clock plus the record's
`clockOffsetMs` (absent in older records, meaning 0). Every write after the one creating the record,
in its transaction, raises the offset when the clock is behind that timeline, so after a clock is
set back the timeline goes on: a recorded interval is not shortened, a new task starts after the
recorded ones, and new work counts at its real length. Each of these writes also stores the host's
monotonic clock with the timeline's now (`hostClock`, #235; `src/sessions/host-clock.ts`), and on the
same boot the timeline advances by the larger of what that clock and the wall clock measured since, so a
clock set back by any amount while tasks run gives a concurrent reservation no time they used and
charges none extra. A clock set forward counts the jump as running time, which fails closed. A task's
own server measures its running time monotonically and passes it with every note and its end, so a clock
set back while it runs loses no time, also by less than the time since the last write; a measured time
ahead of the clock raises the offset by as much, so a later write does not read it as a clock set back.
Only a task whose server died counts to its last note. The stored reading is not used when it is absent
(older records), when it belongs to another boot, or when the rest of the record no longer matches the
digest stored with it (a server from before #235, which keeps the field but does not update it, wrote
last). Since the task's own time reaches the root only with the next note, a clock found set back while
tasks run then moves the timeline a full note interval (a minute) past the latest written time and notes
them up to there, at most one interval too many per change, so another task cannot reserve time they may
have used; without the reading, a clock set back by less than the time since the last write stays
unnoticed until that note. Another boot shows as a lower monotonic value, on Linux also as another
`boot_id`. Windows and macOS name no boot without starting a program, so there a reboot followed by a
longer uptime passes for the same boot: the timeline still goes on from the last write, and no server
noted before the reboot has survived it. Time asleep counts as the wall clock shows it, on Linux too,
whose monotonic clock stops meanwhile. A task's deadline is what is left of the running time, measured
on its server's clock. A reservation that reached no turn gives its call back and leaves the record, but
the time only it covered, such as a form left open, stays in `refundedMs`. A worker that has not
ended yet after its server on POSIX counts while it is seen and up to its last note after that. Past `maxMinutes`, a new
task or child is refused; a continuation of a session of the root, its rounds and its recovery turn may
run until `maxMinutes + graceMinutes` (0 allows none), so a task stopped by the limit can be finished. A
task running when the limit is reached stops then; finishing it takes a continuation. The `ROOT_LIMIT`
message names running time, the grace (also a grace of 0), the configuration keys and the file, and that
a change applies to new roots; it advises continuing a session only while the grace is left. Records
written before #228 keep a `deadlineAt` that is no longer read and get the default grace. At a limit a
start fails with `ROOT_LIMIT` and a loop ends with `needs_input`. A continued session keeps its root and
depth even without naming it, by reading the root records; a parent names its root; conflicting names
are refused, as is another parent for a continued session. Without a match in a readable root, a damaged
root refuses such a lookup with `PROTOCOL_ERROR`, because it could be the one and its limits would be
passed (#412); a match is used whatever the other roots are. A database that cannot be read refuses it
too. Naming a root does not lift this refusal
for a session or parent that no readable root holds, since a conflict with the damaged one cannot be
ruled out. It is lifted where the answer is known: a session created for the start is in no root, and
`send` to a task that its named root holds stays in that root, unless another readable root holds the session.
The `root` report shows a task whose record cannot be read as `unreadable`. A root record is
removed at the start of a task when it is 7 days old and none of its tasks runs, unless that task joins
it; a session continued after the removal starts a new root under the user's limits. An asynchronous
consult or review is charged to a root like a delegation, a synchronous one is not, and no monetary limit is claimed. A root has no succeeded state: a worker finishing never accepts the work. A root belongs to its
data directory; one from another is refused as unknown, so clients with different data directories share
writer exclusion but not a budget.

**Start, in order.** A repeated `request_id` returns its task; `delegate`, `consult` and `review` take it for
`mode: "async"` and ignore it for `sync`. It stands for the role, the call's arguments and a review's effective
`reviewer_checks`, not for the work tree, so a repeated review returns its earlier task after the tree changed
(#387). Otherwise the id is claimed in the database (`request_claims`) while its task has no record, so two identical starts run one worker: the other gets
`SESSION_BUSY`, or the task once it exists. Then the root is reserved, the writer acquired, the checks
approved, consent obtained, the root checked and bound to the session once more, and the task record
written, in that order, just before the turn. The time of a form counts against the task's budget, and the
task's cancellation or deadline closes it. A start that this process knows reached no turn is refunded; a later turn is
charged just before it starts, a loop's review included. A deadline that passes
during that charge leaves it spent, which costs nothing: the task's time is over. After a crash
the charge stays; an entry without a session started no turn, and one with a session reads as possibly
interrupted, as its record says. A task of a dead server stops counting as running only when its writer
record shows no worker that is still ending (#186). A task whose process tree could not be confirmed
ended keeps its place in the root until its server ends, like its writer slot, and a cancel reports it as still stopping.

**Cancel.** `session` with `action: cancel` and `root_handle` marks the root cancelled in such a transaction, so no
reservation succeeds from then on, aborts this server's tasks at once, and waits up to 15
seconds for each to store its evidence and end. Every running delegation also reads its root once
a second, which reaches other server processes and also stops the checks and reviews of a loop. So
another server's turn past its last check can still start, and it stops within that second; five
failed reads in a row stop the worker too, as a root nobody can read could not cancel it. Nothing
signals a process by a recorded PID. The answer reports the tasks that had no end in the root when it
was marked, decided once by the record of that transaction: what ended since, what is still stopping, tasks
whose server died, whose processes normally end some seconds after it on POSIX ([guard](#posix-server-death-186)),
and, as `not_started`, a reservation that the cancel stopped before its turn, which is refunded and leaves the
root. A task that had left the root before, but whose final state is not stored yet, is waited for and not reported.

**Cancel of one task of another server (#243).** `session` with `action: cancel` and a `task_handle` writes the time into
the task's entry of its root (`cancelRequestedAt`), in the same kind of transaction. The owner finds it at the look it takes
at the root every second and aborts the task as its own cancel does; a further turn is refused from the moment the request
is stored (`reserveRootCall`), so no queued message, fix round or review starts. The cancel waits up to 15 seconds and
answers with the state it observed; the words follow that state, also when the task ended after the wait. The mark belongs to one run: the entry is chosen by the process the task record names, a
second request changes nothing, and a later entry of the same handle, a continuation or another process with that PID does not
have it. A task that had left the root is not asked. An owner of an older version ignores the mark: the answer is then
`cancelled: true` with `running`, not confirmed, and names the root cancel, which such a server does read. Without a root
record that holds the task its server cannot be asked, and the cancel is refused with `SESSION_BUSY`; a damaged root is
`PROTOCOL_ERROR`.

**Cancel of a task that is starting (#507).** A start can wait long before its first turn: for a form, for the checks of
a review, for the copy of the reviewed state. Its server knows the task by its handle from before the handle can be
seen, in the root or as the continuation of an earlier task. A cancel by `task_handle` aborts the start as a root cancel
does, and, in the server that starts the task, answers once the reservation is refunded and the writer, the continuation
claim and the `request_id` are free: `cancelled: true` with `not_started`. The task then has no record and is not in its
root. `starting` means that this end was not observed within the wait. Another server finds a task without a record by
its reservation and asks through the same mark, which the bind of the root before the first turn (`bindRootTask`)
refuses too. A request stored after that bind counts as one for a running task: the owner's look at the root aborts it
within about a second. For a task of another server `not_started` means that its reservation is refunded, its writer is
free and it has no record. That server gives back the continuation claim and then the `request_id` a moment later, so
the same message or `request_id` sent at once can be refused with `SESSION_BUSY`; send it again shortly. The reservation
ends first on purpose: a repeated `request_id` gives the same task handle, which must not meet the old reservation. The
reservation names no workspace, so such a cancel with `workspace_path` is refused with `SESSION_INVALID`. When no root
holds the handle and one is damaged, the answer is `PROTOCOL_ERROR` instead of not found.

**Cancel of a session with a turn of another server (#507).** A session is idle between two turns of a task, such as while
a review runs its checks again for a message, so another server can take a turn in it. A cancel by `session_handle` is
then refused with `SESSION_BUSY` before anything is stopped: no wait lies between the look at the owner of the turn and the
abort. Another process can still take the turn after the abort; the answer then says whether this server's work was
cancelled or its task ended otherwise first, names that process in either case and lists the state of each task.

**Native runs (Windows, 2026-11-05, real Codex, Claude Code and agy through the built server over MCP stdio).** On each backend: two workers ran at once on disjoint scopes and wrote their files, an overlapping start was refused, and cancelling the root ended two running workers as `cancelled`. Claude ran below a price limit, as this client shows no form. POSIX is not run.

**Not covered.** A worker calling CoAgent8 stays refused. Published
versions with `delegate` (0.8.0 and later) use `coagent8-writers/`, so no released `delegate`
ignores it; a development build of an earlier commit can, and must be restarted.

## Delegated coordination (#164)

Removed (owner decision 2026-11-24, #212). The calling agent is the coordinator: it starts
workers with `delegate` and `root_handle`, follows them with `session` and stops one with
its `action: cancel` ([parallel workers](#parallel-workers-159-to-162)). A call that passes `coordinate`
is refused with that replacement. The gateway, its ledger and the coordinator's turns are gone.

## Windows per-call containment (WINDOWS-001)

libuv places a child in one server-wide `KILL_ON_JOB_CLOSE` job that allows silent
breakaway. Server exit therefore ends the tree, but a per-call stop ends only the
owned root, and a native CLI's descendants survive it (`WINDOWS-001a`). Node has no
Job Object API, so a small native helper owns one job per run.
[`native/coagent8-job`](../native/coagent8-job/src/main.rs) is that helper.

**Launch.** `process.ts` stays the single owner and spawns
`coagent8-job.exe <command> <args>` hidden, with standard streams, a status pipe as
descriptor 3 and a stop pipe as descriptor 4. The helper removes its own name from `GetCommandLineW` and passes the
rest verbatim, so Node's quoting reaches the CLI unchanged and no launch specification
is needed. The first token, without quotes, is the application name, so no search path
applies. The helper's own path shortens the 32,767-character limit; prompts travel over
stdin, so arguments stay far below it.

**Job.** `KILL_ON_JOB_CLOSE`, without `BREAKAWAY_OK` and `SILENT_BREAKAWAY_OK`. The CLI
joins while it is created (`PROC_THREAD_ATTRIBUTE_JOB_LIST`, Windows 10 1607 or later),
because `CREATE_SUSPENDED` followed by `AssignProcessToJobObject` leaves a suspended
process outside every job if the helper dies between the calls. Only the standard
streams are inherited (`PROC_THREAD_ATTRIBUTE_HANDLE_LIST`). The CLI starts with
`CREATE_NO_WINDOW`: on a desktop whose default terminal is Windows Terminal, a console
program without that flag opens a visible window.

**Status.** Lines on descriptor 3: `ready`, or `error <stage> <win32 code>`, and after the
CLI ended `ended` or `unconfirmed`. The exit code is the CLI's own, so only the status
tells a failed start from a CLI that failed. Win32 errors 2 and 3 at process creation map to `CLI_NOT_FOUND`, others to
`PROCESS_ERROR`.

**Stop and end of the tree.** To stop a run, `process.ts` closes its end of descriptor 4,
which the helper turns into `TerminateJobObject`. Interrupts over the CLI's own protocol
still come first. When the root ends, by a stop or by itself, the helper ends what is left
of the job, waits up to three seconds for the job to report no active process and writes
`ended` or `unconfirmed` before it exits. The result of the run carries this as
`treeEnded`. After four seconds `proc.kill()` is the fallback: the closing job handle
still ends the job, but nothing observes that any more, so `treeEnded` is false. A writer
is released only on `treeEnded: true` (`DELEGATE-001e`). Descendants do not outlive their
root: exceptions need an explicit task policy, which does not exist yet.

**Server death.** The helper runs in libuv's server-wide job, and its stop pipe breaks, so
the per-call job ends as well.

**Discovery.** The helper is looked up beside the bundle (`dist/win32-<arch>/`), then in the
Cargo output of a source checkout, identified by this project's `package.json` name and
the helper's `Cargo.toml`. Nothing outside the package is searched: from an installed
bundle the parent of the package is `node_modules`, where anyone's executable could lie.

**Package.** CI and the release take the helper for `x64` and `arm64` from
`tooling/scripts/stage-job-helper.cjs`. While the Git tree of `native/coagent8-job` is the one in
[`native/coagent8-job.recorded.json`](../native/coagent8-job.recorded.json) and has no
uncommitted or untracked file, these are the files of the published package recorded there, 0.8.2,
checked against its SHA-256 digests; a failed download or a wrong digest fails the job and nothing
is built. Later builds of the same source with the same pinned compiler had other bytes, and
Microsoft Defender removed the x64 file of one (owner decision 2026-12-25, #411). A changed source
is built with a pinned compiler and without a link timestamp, twice per architecture, and the job
fails unless both builds match byte for byte. To check the helper of a release from 0.8.4 on, compare
the SHA-256 of `dist/win32-<arch>/coagent8-job.exe` in its package with the record at its tag. For a
changed source and for earlier releases, compare it with the digest in the log of the release job that
built it; the provenance of the package (`gh attestation verify`) names the workflow run.

The npm tarball and the VSIX carry the helpers in `dist/win32-<arch>/`. The bundle embeds their
SHA-256 digests and checks the helper before every launch, so a changed binary is refused, also while the
server runs. A change between the check and the spawn remains possible, because Node can
only start a program by its path. Setup copies the machine's helper beside every runtime copy
of the bundle, because clients start those copies, and replaces a copy that differs. A helper
in use is locked: it stays until no server runs from it, and removing an old runtime copy
may leave it for a later removal.
The check does not stop someone who can also change the bundle. The binaries are not
code-signed (owner decision 2026-10-13: no paid certificate; SignPath Foundation is the
first choice). Files extracted by npm or VS Code normally carry no Mark-of-the-Web.

**Missing or refused helper.** Since #211 every role runs without a sandbox, so on Windows
consult, review and delegate require the helper and start the processes of a turn inside its job.
Without it they fail with `SANDBOX_UNAVAILABLE`, also when it disappears before a later launch or
backend read of the call: every launch repeats the check (`withRequiredJobHelper`), and a backend read that had a launch
refused, or ends without the helper, fails in place of being remembered. `doctor` reports it (`windowsJobHelper`).
One function words the message about a missing or changed helper (`jobHelperProblem`): an antivirus program may have
removed or blocked the file, and the way to get it back, which depends on where the bundle that lacks it lies. Making a
runtime copy has a check of its own: when the helper there does not equal the one beside its source after the copy,
`setup` and `repair` fail with `Owned Windows job helper verification failed.`
`setup` and `repair` judge the helper beside the runtime copy they selected, not the one beside
their own package, and by the digest that copy's bundle carries: a kept copy can be another build,
and the VS Code extension's own code embeds no digest. For a pinned copy the
message says to restore the file, or to unpin and repair with a newer version: repair keeps a
pinned copy, and without the pin one that is not older than its package. Without a usable helper every result carries
`jobHelperWarning` with that message. Registrations and skills are written all the same. The CLI
prints the warning, `repair` exits with code 1 and `setup` keeps its exit code; the extension shows
it in the notice about the chats it added or updated.
A turn that was running fails with its CLI's error. When the helper did not confirm the end of
the process tree and can no longer be located, after at most 2 s of looking again, the message
names that first. It cannot know who removed the file, or whether that ended the turn. A file
that goes later than that is reported by the next call.

**Known limit.** A job does not contain work a descendant hands to a process outside it,
such as a running service or an existing browser instance. A program that needs to leave
the job gets `ERROR_ACCESS_DENIED`; `WINDOWS-001e` tests browsers and Git credential
helpers natively.

## POSIX server death (#186)

A server that dies without its teardown (SIGKILL, a crash, the OOM killer) can signal nothing, and a
process ID kept elsewhere may name a foreign process by then. So `launch` in `process.ts`, which
`runCommand` and the setup checks (`src/integrations/rpc.ts`) use, starts every CLI through a small
shell script (`src/execution/runtime/server-death-guard.ts`): the shell leads the new
process group, leaves a guard in it and becomes the CLI with `exec`. The guard waits on a pipe the
server holds, and the system closes that pipe however the server ends.

**Guaranteed.** After the server's death every process still in the CLI's group gets SIGTERM.
SIGKILL follows once the CLI has ended, checked every second, or after 50 seconds. A stopped and
continued server changes nothing. The CLI keeps its process ID, arguments, directory, standard
streams, exit code and signal, and inherits no extra descriptor. After a normal end the server
releases the guard. In a turn or a check, a program the shell cannot start is `CLI_NOT_FOUND` or
`PROCESS_ERROR`, told by the exit code, the shell's name and the script's interpreter, not by the
shell's words, which follow the user's language. What the shell itself reports while it starts, such
as a locale that is not installed, never reaches the CLI's standard error, which travels on a
descriptor of its own until the `exec`.

**Why 50 seconds.** `codex app-server` (source of 0.164.0 and 0.180.0) reacts to the end of its input
with up to 30 seconds of request draining and then ends its threads, all inside a deadline of 45
seconds. Killed earlier it could not end the commands it runs in their own sessions, and those would
stay for good. A CLI that ends sooner shortens the wait, so only one that hangs lives that long.

**Writer slot.** The guard is a member of the group and ends last, up to about a second after the CLI
because it looks once per second. Until then the work tree's writer slot stays taken: a client that
restarts its server and continues the task within that time gets `SESSION_BUSY` and can send again
shortly after. The refusal names `kill -KILL` for a group that stays, since the guard ignores SIGTERM
and has already sent it to the group.

**Environment.** dash and busybox drop variables whose names are not identifiers (`a-b`,
`npm_config_//registry...`, exported bash functions), so the script runs in `/bin/bash -p` where that
exists; `-p` neither runs `BASH_ENV` nor imports functions. Otherwise `/bin/sh` runs it. Shells still
maintain their own variables, such as `PWD` and an exported `SHELLOPTS`. The guard alone drops
`TMOUT`, which would end its wait in bash, and looks for `sleep` in the system's directories first, so
a replacement on the user's `PATH` counts only where these have none; the CLI gets both variables
unchanged. macOS purges `DYLD_*` variables when a protected program such as `/bin/bash` starts (Apple,
System Integrity Protection Guide, "Runtime Protections"), so a CLI there does not get them.

**Not guaranteed.**

- A descendant in its own session or process group is outside the guard's reach. Codex starts its
  shell commands that way. They stay when Codex does not end them before its own deadline or is
  killed; on Linux Codex also asks the kernel to send such a command SIGTERM when it dies, on macOS
  there is no such request.
- A guard killed on its own ends nothing.
- When the system refuses the fork that starts the guard (process limit) after it allowed the one
  before it, the CLI runs without a guard, and nothing reports it.
- Without `/bin/bash`, an environment with such names starts the CLI unguarded, so that it keeps them.
  A server that is process 1 starts every CLI unguarded, as it would never reap the guards.
- Under another process 1 that does not reap, each ended guard stays as a zombie in its group: every
  launch then takes the full signal grace longer and the group looks alive. Use an init (`docker run --init`).

**Measured** on 2026-12-24 on Ubuntu 24.04 (WSL 2) with Node 24.19.0 and 26.15.1, with fixture CLIs of
all three backends: a killed server's delegate and review turns, with a descendant that ignores
SIGTERM, ended within 3 seconds, a CLI with three seconds of cleanup finished it, and one that ignores
SIGTERM was killed after 50 seconds. A launch costs about 1.6 ms more (median 3.2 instead of 1.6 ms).
dash and busybox ash were run as the script's shell too, and so was bash 3.2, the version of the
`/bin/bash` of macOS (Debian's 3.2.39). NOT_RUN: native CLI turns, and macOS outside CI.

## Asynchronous delegation and caller wake-up (DELEGATE-001c)

Owner request 2026-10-21: `delegate` delegates. The call returns as soon as the
worker runs, and the caller is woken when the worker finishes, so a calling
agent no longer wraps the blocking call in a subagent of its own vendor that
only waits. Planned with a Codex consultation (`gpt-6.1-sol`, session
`syn_sess_973e692be03b734e8b5fdbaa`); its claims about the current code were
checked against `src/mcp/server.ts`, `src/execution/delegation.ts` and
`src/sessions/writer.ts`. Owner decisions are on the
[DELEGATE-001 card](https://github.com/oktawianwybieralski/coagent8/blob/a7c6f72/docs/ROADMAP.md#delegate-001-asynchronous-delegation-and-caller-wake-up), now issue [#168](https://github.com/oktawianwybieralski/coagent8/issues/168).

**As built (`DELEGATE-001e`, 2026-11-01).** `executeTaskInternal` announces the turn just
before `adapter.execute` (`onTurnStart`), and `startDelegation` returns then. So consent still
uses the open request, the session handle is known, and a refusal is still the call's error;
there is no `queued` state on disk, because a task is recorded only when its turn starts. The
task record stores the result before the writer is released and turns
final after the release, so a woken caller can delegate again at once. A `request_id` reused for
another request is refused, the root and parent included in what it stands for. A task of a dead server reads `interrupted` with a warning, because
on POSIX its process group normally ends some seconds after the server and a process outside that group can stay (#186); the writer record stores those groups
and is not taken over while one lives, so a second delegation cannot overlap a worker still in its group. A worker
starts only after a mark of a starting worker is stored. A crash can leave that mark, which refuses
takeover until the user deletes the record (#108); after a failed later write it stays only until a later
write or the release. A final state the data directory refuses is left as a short note in a directory of the user's under the
temporary directory, which readers check, so a waiter learns the end (#121). Records store the process's identity beside the PID (boot id and start ticks on Linux, the system's start
time elsewhere), so a reused PID does not look like the server; when the system does not tell it, the
PID alone decides, which can only make a record look busy (#122). A server reads its own identity before it
takes a storage lock whose holder may need it, since the first read can start a process (#417); how a change of a
record asks about the processes it names is in [Sessions and history](#sessions-and-history). Codex itself adds a trust entry for the directory to the user's
`~/.codex/config.toml` on every `workspace-write` thread, also an ephemeral one; no thread
parameter prevents it (#124). Accepted by owner decision 2026-11-02:
CoAgent8 leaves the entry, because removing it would edit another tool's configuration while it may
be in use; the `coagent8-delegate` skill tells the caller. Three things
differ from the draft below: completed, notified and fetched are not separate states, because
the waiter only reads the record and needs no delivery bookkeeping; the writer record is not
released on an unconfirmed end of the tree, so it stays until the server restarts; and a repeat
of `request_id` returns its task only once its turn has started, and is refused before that. Only clients whose wake-up was
observed get `wakeup: background_wait`; today that is Claude Code. Others get `none`, the
same `wait_argv` and the instruction to run it now in the foreground until it ends (#505).

**Mode.** `mode: "async" | "sync"`. `async` is the default for `delegate`, `review` and `consult`
(the last two since #505), through the same background task
machinery (`startBackgroundTask`, `session` action `task`, `coagent8 wait`, and `wakeup`),
including the server verdict on finished review tasks. There is no `auto`: the same request
runs the same way in every client, and client capability selects only how the caller is woken.

**Start.** Before the call returns, the server validates the request, obtains
model approval (elicitation needs the open request), acquires the writer,
captures the Git baseline and registers the task durably; the existing refusal
order (writer before consent) stays. "At once" means before the worker
finishes, not before consent. The state is `running` only after the backend
acknowledged the launch, `queued` before. Every delegation, a fix round
included, gets its own task handle; `session_handle` stays the worker's
continuation identity. A repeated start with the same request id returns the
existing task, so a lost response cannot start a second writer. The response is
the usual Markdown execution result:

~~~text
Delegation started.
task_handle: task_123
session_handle: syn_sess_456
state: running
wakeup: background_wait
wait_argv: ["<node>", "<runtime>/index.cjs", "wait", "--data-dir", "<dir>", "task_123"]
~~~

followed by the instruction for the caller: start the wait command with the
client's background-task facility now, continue independent work, and do not
edit the work tree while the worker runs. `wakeup` is `background_wait`,
`armed` (a push adapter registered successfully) or `none` (run the wait command in the
foreground until it ends, again if the shell ended it early, or fetch the result through `session`).

**Wait command.** The server builds it from its own process, so no PATH, shim or
standalone CLI is needed: `process.execPath`, the running bundle
(`getRuntimePath()`), `wait`, the server's data directory as `--data-dir`, so
the waiter reads the same session store whatever environment the client's
shell passes, and the task handle. Environment the runtime itself needs is
returned beside it, such as `ELECTRON_RUN_AS_NODE=1` when the server runs on
VS Code's Electron. The command is returned as a JSON argv and as one quoted
command line; the skill tells the agent to run it verbatim. `coagent8 wait` on
PATH is only a documented shorthand for npm installs. `wait` exits on
completion, cancellation or its own bound; a waiter that times out or is
stopped never cancels the worker. Exit codes follow the CLI contract.

**Result.** `session` reads a task's status and result with `action: "task"`, one of its
actions `list`, `history`, `messages`, `close`, `task`, `root`, `send` and `cancel`. The complete result, observed Git changes included, is
persisted independently of the optional transcript history before any
notification. Completed, notified and fetched are separate, deduplicated states.
After cancellation wins no new notification is dispatched; one already
delivered cannot be withdrawn.

**Lifecycle.** The worker outlives the MCP request, not the server: client
disconnect and server shutdown cancel it, and there is no detached daemon. One
task-owned operation replaces the request-owned flow:

~~~text
prepare/approve -> acquire writer, register -> execute -> stop descendants
  -> capture Git evidence -> persist result -> release writer -> notify
~~~

In an asynchronous call the request's abort signal and call budget cover only the
start: once the first turn runs, the task owns its cancellation and deadline.
Shutdown awaits the whole operation, evidence and release included. A cancel waits
a bounded time and says so when the final state is not stored by then. The writer is never released because
the response returned or cancellation was requested. After a crash the task is
`interrupted`; partial changes stay and are inspected before a retry. The writer
record is taken over only when the previous writer cannot continue: a record whose
server process is gone is not taken over while a worker start was not finished or
a POSIX process group of its worker still lives. On Windows the job helper ends a
worker's descendants with its server.

**Caller identity (`001b`).** The task records the caller's session or thread id,
from an inherited variable or an explicit argument. Claude Code sets
`CLAUDE_CODE_SESSION_ID` in the processes it starts (seen 2026-10-21 in a Bash
tool process of the VS Code extension 2.1.306; the MCP server process is still
to be checked); Codex and agy are to be researched. The id filters
`session list` and routes a wake-up; it never authorizes cancel or close.

**Wake-up.** MCP cannot start a turn in the caller: notifications, sampling,
elicitation and MCP tasks do not. Each client therefore needs its own mechanism:

| Client | Mechanism | Status |
| --- | --- | --- |
| Claude Code | The agent runs the returned wait command as a background task; its exit starts a new turn | Observed 2026-10-13 in the VS Code extension |
| Claude Code | Channels: the server declares `experimental['claude/channel']` and emits `notifications/claude/channel`; the event arrives in the open session, queued while it is busy | Research preview (documentation read 2026-10-21): registers only with `--channels` for an allowlisted plugin (the default list is `claude-plugins-official`) or with `--dangerously-load-development-channels`, which works only interactively and is ignored with `-p` and the Agent SDK; needs claude.ai or Console sign-in and `channelsEnabled` on Team and Enterprise; a server that negotiates MCP revision 2026-07-28 is not registered by the v2 MCP client. Untested in the VS Code extension; usable only after an official listing |
| Codex | `codex queue --thread <id>` | codex-cli 0.164, 2026-11-01: for a thread no client has open it accepts the message and starts no turn within 40 s; an open window is untested |
| agy | Background `run_command` re-invocation | Claimed; untested |
| Any | `session` or a bounded `wait` | Fallback; the caller has to ask |

Rejected: resuming the caller's session from another process
(`claude --resume`), which forks its history and never reaches the open window,
and Claude Code's private messaging pipe (`CLAUDE_CODE_MESSAGING_SOCKET`), an
undocumented protocol that falls under step 4 of `DELEGATE-001a` and never ships
without a separate owner decision.

**Server-owned loop (`001f2`).** After asynchronous delegation works, supervision
moves from the caller into CoAgent8's application layer, because it needs no
model: after the worker's turn the server runs `checks` in the candidate under a
command policy (working directory, deadline, output bound, recorded exits),
returns failures to the same worker session for a bounded number of rounds,
then requests an independent review in a separate session (another
backend preferred; another backend alone is not independence), and wakes the
caller once with the final result. Every round is budgeted and approved before
acceptance, or the task pauses for input. The writer is held across rounds; a
later change invalidates earlier check and review evidence. Merge and
publication stay outside the loop. It depends on `COAGENT-002` to `004` and
`WINDOWS-001b-e`; containment alone does not authorize the server to run
arbitrary `checks` strings.

**As built, first slice (`loop: true`, owner decision 2026-11-02).** The server runs `checks` after
the worker, with the user's account and outside any sandbox, ahead of `COAGENT-002`'s bounded command
profile. They execute code the worker may have changed, so an argument list that no shell parses limits
their syntax only. A check runs only if it is an exact entry of `allowedChecks` in the user's
configuration, or the user approves it on a form before the task starts; a calling agent cannot approve
one. Only an accepted form, checked or left unchecked, is reported as the user's answer. A declined or
cancelled form is reported as the client's answer with `allowedChecks` as the remedy, because Claude
Code 2.1.317 in VS Code declines and Codex 0.164.0-alpha.11.1 cancels without showing the form
(measured 2026-11-03, #135). Each round runs the checks in order up to the first failure, then, only if they pass, a
review on another backend in one review session ([which one](#loop-reviewer)), moving on from a backend that cannot run. Failures, or the whole answer of a review with a P1 or P2
finding (up to 128 KiB, a cut named to the worker and in a warning), return to the worker's
session for at most `LOOP_FIX_ROUNDS` turns, and each round repeats the checks and the review. Later
turns get no form, since the call that could ask has ended: a fix turn whose model needs approval ends
the loop with `needs_input`, and a reviewer whose model needs it, or that has none below the call's price
limit, is [passed over](#loop-reviewer) while another remains. A fix turn whose CLI may have run counts as a round and drops the checks and
review before it, however it then ends (#409). One that ends without that, before its adapter or
with a terminal result marked `notLaunched`, leaves the count and that evidence; the result keeps
the worker's earlier answer and warnings. It takes the turn's status, except after a refusal by the
root's limits or a thrown error that neither cancelled nor timed out the turn, which keep the earlier
status. The loop report gives the reason, except for a thrown cancellation or timeout. An adapter
marks a result only when its CLI certainly never started. `Loop by CoAgent8` in the result reports `passed`, `checks_failed`,
`review_blocked`, `review_failed`, `worker_failed`, `needs_input`, `cancelled` or `timed_out`, with
the checks of the last round. The task state stays that of the worker's turn, unless the loop was
cancelled or timed out. Each later turn has its own limit of 4 hours within what is left of the task's
budget, and a check has 15 minutes. A pause that waits for the user is not built: `needs_input` ends the
task, and the caller continues with the session handle.

<a id="earlier-turn-warnings"></a>**Warnings of earlier turns (#407).** A result that replaces an earlier turn's, after a fix round, the
turn of a message or a continued review, keeps that turn's warnings after its own, each marked once with
`Earlier turn: `, so none reads as current. A text the later turn reports itself stands once, unmarked;
equal earlier ones stand once; together the earlier ones are cut silently at the cap of a turn's adapter
warnings (five), the oldest first. The warning that a turn's process tree was not confirmed ended is
still current: it stays unmarked, once, and outside that cap. A turn refused before it starts, or a
failed continuation, leaves the earlier result as it was. After a fix round or the turn or round
of a message, the result of any role also keeps the denied access the earlier turns observed, equal denials once.

### Loop reviewer

Owner decision 2026-12-30 (#325). Cross-provider review helps only when the reviewer is at least as
strong as the author (arXiv 2607.21656), and the stronger of two models is the one with the higher
list price for output tokens. Among the allowed and installed backends, never the writer's, the loop
takes the first group that yields one: a model priced at least as high as the worker's (equal
counts), then one of unknown strength, then a weaker one; within each, the client's own CLI comes
after the others (#142). Inside a group the configured default comes first, then the backend with
the most headroom; one whose quota is known to be used up is passed over. The model compared is the
one the review turn runs without a named one. An approximate or stale price counts, since it only
orders reviewers and approves nothing. A price list or model that cannot be read makes the strength
unknown and does not fail the review; an unknown price of the worker's model makes every candidate
unknown. The order does not look at approval. A CLI whose probe says that it is signed out
(`authStatus: "unauthenticated"`, no other value) comes after all others, in the same order (#565). It is
asked last and not left out, because that check can be wrong: Codex's, for one, looks only for a
credentials file and an API key.

A reviewer that cannot run under the user's conditions gives way to the next backend, whether the error
was thrown or is in its result: `RATE_LIMITED`, `POLICY_DENIED` (a model that is denied or needs
approval, which never runs without it), `SANDBOX_UNAVAILABLE`, `MODEL_UNAVAILABLE`, `AUTH_REQUIRED` and
`PRICE_LIMIT`. Any other error of a review ends the loop. One passed over for approval is not tried again
in the task. When no backend is left, one reason ends the loop: the first needed approval, else the price
limit, both as `needs_input`, else the first other reason. A signed-out CLI that is the only other one
is still asked, so that the reason comes from the CLI.

The result warns once when the reviewer that judged is weaker, or of unknown
strength, and names both models; it then also names each model passed over for approval, with the
list that permits it. A reviewer at least as strong brings neither warning. Another
warning names each backend whose CLI refused with `AUTH_REQUIRED` and that has not judged since. It can
also name one that only the probe reports as signed out, but not when that one has no model below the price
limit or its group comes after the chosen reviewer's anyway. It states what was reported and the rule, not
why the reviewer was chosen.

The call's `output_price_below` covers the reviewer (#564): every review request of the loop carries it,
also in later rounds and in a task that a message continues, so the [price limit](#price-limit) is checked
before each review turn. The choice then selects each backend's model under the limit, as a `review` with
that limit does, and the order above compares those models. A backend without one is passed over, and so is
one whose models cannot be read, since nothing shows that it meets the limit. The limit counts only an
exact price from a current list, while the order still counts approximate and stale ones. A review session
keeps its model: when that no longer meets the limit, the same backend gets one try in a new session, where
another of its models can qualify, and then the next backend follows.

## Owner decisions

These decisions explain behavior that could otherwise look accidental. Change them
only with a new owner decision; details and evidence remain in Git history.

| Date | Decision |
| --- | --- |
| 2026-10-06 | Regenerate the changelog before every push and check the PR title before opening a PR ([rule 12](../.agents/rules/12-release-workflow.md)). |
| 2026-10-07 | Markdown content is the only result channel, without structuredContent for execution results: Claude Code 2.1.289 showed the model only structuredContent when present, so the answer and footer did not reach it. |
| 2026-10-07 | Consent comes only from the user through MCP elicitation; a calling agent cannot assert it. An absolute 20 USD output limit applies to every model, the default included, besides the 2x relative rule. |
| 2026-10-07 | No model literals in source: defaults come from catalogs, configuration or the CLI. Claude's default is the model Claude Code reports in system/init. |
| 2026-10-07 | An ambiguous auto selects like smart_quota instead of returning an onboarding error; the server directory is the last workspace fallback, never home, a filesystem root or a system directory. |
| 2026-10-07 | An agy sandbox denial is a warning that keeps the answer, as Claude permission denials are: a denial shows that the sandbox works. Adapter warnings reach the result. |
| 2026-10-07 | CLIs are installed only through vendor extensions or official installers in vendor locations, never into a CoAgent8 directory. |
| 2026-10-07 | A public execution CLI with MCP as its adapter precedes RC 1 (CLI-FIRST-001); a TUI is optional. |
| 2026-10-07 | Agents prepare candidates locally; the owner performs Git integration, releases and npm publication. No live Codex calls were made to verify turn/interrupt. |
| 2026-10-08 | agy's inherited MCP servers and plugins are an accepted third-party limitation (CUR-002); agy runs in its own --sandbox, is never described as isolated, and nested turns are refused. |
| 2026-10-08 | The backend id is agy, not gemini. Nothing was published, so no gemini alias, GEMINI_PATH or former onboarding keys are kept. |
| 2026-10-08 | The CLI is chosen by backends.<id>.executable after *_PATH overrides and before PATH and vendor copies; a configured missing CLI fails without fallback. |
| 2026-10-08 | Explicit VS Code user settings override config.json scalars and add to its model lists; writes go only to the file. The VSIX shares ~/.coagent8/config.json with the CLI and keeps it on uninstall. |
| 2026-10-08 | One Set Up Coding CLIs list installs, signs in and registers per CLI; unchanged acceptance does nothing. The welcome notice repeats until a CLI is ready or Don't Show Again is chosen. |
| 2026-10-08 | Uninstall removes only unchanged registrations, runtime copies and tagged backups owned by the extension, and offers only recorded dependencies. |
| 2026-10-08 | The product becomes full client-independent agent orchestration with independent roles and models and installable client skills, replacing the consultation-only boundary and any blanket sandbox opt-out. |
| 2026-10-08 | Native VS Code acceptance in the owner's VS Code precedes beta.2 ([checklist](ROADMAP.md#native-vs-code-acceptance)). |
| 2026-10-08 | A price limit without a named model runs the default when it qualifies, else the highest-priced qualifying model; approval rules still apply to it. Without a catalog only the default qualifies; aliases are named by the caller, never by source literals. |
| 2026-10-08 | The model-visible tool-definition budget rises to 5,500 bytes for the price limit, and the doctor summary bound falls to 3,900 bytes so agy shows it inline. |
| 2026-10-08 | Model lists come from the CLIs (Claude through stream-json initialize); prices are kept only for offered models and refreshed daily; a named model routes by catalog, never by a price entry's provider. |
| 2026-10-08 | doctor defaults to the cached model view; health is a scope and the quota argument is removed. Consent refusals no longer advise another model. |
| 2026-10-09 | Setup updates its own unchanged Claude and agy registrations once the new runtime starts and lists its tools, as a first registration; only a host setup can check (Codex) must also call it. The previous runtime stays until cleanup. After an update the VSIX offers Set Up CLIs once per runtime when a CLI chat still starts another version. |
| 2026-10-10 | Every CoAgent8 function has a client skill. Setup installs a client's skills with its registration; cleanup and the VS Code uninstall remove them. Only the VSIX and the npm package install them, and they ship in beta.2 (SKILLS-001). |
| 2026-10-10 | Git branch model: `develop` (default) plus release lines `X.Y.x`, no `main`. Every commit on them is a GitHub-signed squash commit of one PR; fixes are backported by squash PRs, never merged back. A release tag starts a workflow that drafts the GitHub Release with verified artifacts; the owner publishes it and the npm tarball (`next` for previews). Migration: [REPO-002](https://github.com/oktawianwybieralski/coagent8/blob/a7c6f72/docs/ROADMAP.md#repo-002-branch-model-and-release-workflow). |
| 2026-10-11 | Set Up Coding CLIs becomes Manage Coding CLIs, a list of CLIs with one menu per CLI built like Manage Skills; Uninstall CoAgent8 is removed in favour of per-CLI removal and the uninstall hook; vendor extensions stay machine-scoped, because the install command can avoid VS Code's sync question only by excluding them from Sync; only what CoAgent8 installed is offered for removal (CLIMGMT-001). |
| 2026-10-11 | Release artifacts carry signed build provenance (GitHub artifact attestations) next to `SHA256SUMS`. After beta.2, which is published by hand, npm publishing moves to a workflow started by the published release: npm trusted publishing (OIDC, no token) with provenance, gated by the owner's approval of the `npm` environment, publishing the verified release tarball (REPO-002g). |
| 2026-10-11 | One numeric version without pre-release suffixes for npm, the VSIX and the Git tag (`vX.Y.Z`), because VS Code accepts only numeric extension versions and offers Restart Extensions only when the number changes. Every version below 1.0.0 is a preview (VS Code and GitHub pre-release, npm `next`); each preview raises the minor. 0.5.0 is skipped: the npm name placeholder 1.0.0-beta.1 held it and is withdrawn, with no tag, GitHub Release or changelog entry. The candidate prepared as beta.2 becomes 0.6.0 and the final release is 1.0.0 (REPO-003). |
| 2026-10-11 | The user's model rules follow the allow/ask/deny convention (governance.models): deny refuses a model with the reason, ask asks every turn and states the price, allow is standing approval; deny wins over ask, ask over allow. They replace alwaysAsk/neverAsk without aliases: nothing was published with them. Approval stays the server's MCP form only: an answer the calling agent relays from chat is not consent. The model-visible tool-definition budget rises to 5,900 bytes so the model parameter tells the caller to ask the user before a model doctor tags ask. |
| 2026-10-11 | Approval rules live only in config.json, which every client's server reads; their VS Code settings are removed. The VS Code command Manage Model Approvals lists price rules and each backend's models with prices and tags from `coagent8 models --json` (the doctor model view) and writes one rule per model. Clients without MCP form elicitation (Antigravity, Codex 0.160.1, headless) fail closed; the user allows a model there instead. |
| 2026-10-13 | Bare `coagent8` follows Option D: when stdin and stdout are both terminals it prints help; otherwise it starts the legacy MCP server over stdio; `coagent8 mcp` always starts the server. Unknown arguments in terminals exit 2; non-TTY fallback emits a stderr warning and starts MCP. |
| 2026-10-13 | Registration migration (CLI-FIRST-001a2): owned registrations migrate to the explicit 'mcp' subcommand on setup, repair, and extension update; runtime path extraction in the integration layer recognizes both legacy and 'mcp' shapes under strict argument and path bounds without widening ownership; manual entries remain untouched; pinned copies are preserved; npx guidance recommends 'npx -y coagent8@<version> mcp'. |
| 2026-10-13 | VS Code extension PATH opt-in and lifecycle (CLI-FIRST-001h): CoAgent8 never changes PATH or creates a shim without an explicit 'Yes' from the user in the extension. No CLI flag, setting or agent can grant it. The prompt appears once after successful setup; 'No' and dismissal are stored in setup state and never asked again; a command allows adding or removing it later. On Windows, ~/.coagent8/bin is added to HKCU\Environment Path preserving value type (REG_EXPAND_SZ) without setx or visible console window; on POSIX, ~/.local/bin holds an owned shim without modifying PATH if already present. The shim targets the stable runtime copy, surviving extension updates. Ownership is recorded in ~/.coagent8/installs.json; the vscode:uninstall hook removes only recorded, unchanged artifacts and registry entries within the 5 s lease limit. |
| 2026-10-14 | `CHANGELOG.md` is regenerated only in release PRs (`npm run changelog -- --tag vX.Y.Z`), replacing the 2026-10-06 regeneration before every push: on a topic branch the file listed branch commits that the squash removes and could not list the PR itself. Topic branches run `npm run changelog:check` and the title preview only. PR scope follows coherent results; line count is no reason to split. |
| 2026-10-14 | A price limit without a named model runs the qualifying default first; otherwise the most recently released qualifying catalog model, then the higher price, then catalog order; a model without a release date ranks after every dated one. The date is OpenRouter's `created` timestamp, the day the model was listed there, labelled as such. Model descriptions from the list are neither stored nor shown: they are third-party text that would reach caller context. Replaces the 2026-10-08 highest-price selection rule (AX-002d). |
| 2026-10-14 | OpenRouter's `expiration_date` is ignored: it is neither stored nor shown and affects neither selection under a price limit nor doctor, because the backend's catalog alone states which models it serves. A model that leaves OpenRouter's list loses its price and is handled as unknown-priced under the existing rules (AX-002i). |
| 2026-10-15 | Codex read denials caused by the Codex Windows sandbox setup (read access granted only on the workspace root, relying on ACL inheritance) are a documented known limitation (CUR-014) with the `icacls <dir> /reset /t` remedy, not an upstream report: with the task-scoped coagent profiles (planned for 0.8.0) the backend sandbox is one execution option. CoAgent8 still reports observed denials and keeps a review with denied required scope PARTIAL. |
| 2026-10-21 | Native DELEGATE-001w runs: Codex and Claude made the change and were denied a write outside the workspace; agy without `--sandbox` still denied every command in headless mode and made no change. agy workers run with `--mode accept-edits` (edits only), not `--dangerously-skip-permissions`, which would also approve inherited MCP tools. The caller, not the server, runs `checks`: Codex on Windows cannot start processes from Node in its sandbox. |
| 2026-10-21 | DELEGATE-001w: a synchronous `delegate` tool lets a coordinating agent hand a coding task to another backend, ahead of the asynchronous DELEGATE-001c-f; `consult` and `review` stay read-only. The model-visible tool-definition budget rises to 7,700 B for it. Claude workers get `Bash` although it is not path-limited, agy workers run without `--sandbox` and without any enforced path limit, and on Windows a cancelled worker's descendants can outlive it until WINDOWS-001b-e; each is a documented limitation, and the server reports observed changes outside `scope`. WINDOWS-001b-e stays a condition of the 0.8.0 release candidate. |
| 2026-10-21 | Codex on Windows uses the unelevated sandbox instead of the elevated one (CUR-014): the elevated backend runs commands as a separate `CodexSandbox*` account, which loses read access wherever ACL inheritance is cut and made Git report unreadable tracked files as deleted; the unelevated restricted token of the user's own account reads the whole tree and still denies writes (verified natively). Codex picks the first `pwsh.exe` on `PATH` and has no shell setting, so the server's `PATH` omits the app execution alias directory, and commands run without the user's PowerShell profile. Replaces the 2026-10-15 `icacls` remedy; the read-only sandbox stays on every platform. |
| 2026-10-15 | Release split: `0.7.0` (beta.3) is a stability release (public CLI, FEEDBACK-061, acceptance runner and WSL lane, publication automation); `0.8.0` is rc.1, the first release candidate on `1.0.x`, and carries asynchronous delegation, host-led coagent profiles and delegated coordination. Until `0.7.0` the owner runs the working-tree build as the local MCP server; it is never distributed. |
| 2026-11-02 | `delegate` with `loop: true` runs a server-owned loop: after the worker the server runs the approved `checks` itself (an exact `allowedChecks` entry or the user's MCP form, parsed without a shell, outside any sandbox), then an independent review on a backend other than the worker's, avoiding the client's own CLI while another remains (#142), and returns failures to the worker for up to two fix rounds (DELEGATE-001f2). Without `loop` the 2026-10-21 rule stands: the caller runs the checks. |
| 2026-11-02 | A form the client declines or closes without showing it (Claude Code 2.1.317, Codex 0.164) is reported as the client's answer with the user's ways to approve, never as the user's refusal (#135, #140). |
| 2026-11-03 | A diff above 200,000 characters is reviewed in parts, each in its own session, then in one synthesis turn over their findings; more than 15 parts refuse the review (REVIEW-002). |
| 2026-11-05 | Proposed by the agent, for the owner to change: root limit defaults of 32 calls, 4 concurrent tasks, depth 3 and 240 minutes; `loop: true` holds the whole work tree; every asynchronous delegation has a root, so a single worker needs no new argument. |
| 2026-11-03 | The reviewer stays read-only; `review.checks` are run by the server before the turn under the same approval as the loop's checks, a check that does not pass blocks, and a check that changed the reviewed state refuses the review (REVIEW-003). |
| 2026-11-21 | Owner decision (#208, #211): one runner for every role, and every turn runs on the host without a sandbox after a one-time user consent (`hostExecution`). Codex runs danger-full-access, Claude Code gets Bash, edits and web tools, agy skips permission prompts; tool features and inherited MCP servers stay off where the backend allows. On Windows every role needs the job helper. Containers or microVMs come later (#215). |
| 2026-11-24 | Owner decision (#212): the delegated coordinator (`delegate` with `coordinate: true`, #164) is removed; the calling agent coordinates its workers, and `coordinate` is refused with that replacement. |
| 2026-12-01 | Owner decision (#282, #281): a review runs the way a person asks an agent in a chat. The prompt names the scope, the Git command that shows it and the changed files; the reviewer reads the change itself in one turn; no parts, synthesis, diff file or end mark. The only size bound is the user's optional `review.maxDiffLines`. Commit, branch and range scopes bind by their resolved commit ids and, without `checks`, no longer require the work tree to hold the reviewed commit. Replaces the 2026-11-03 review in parts (REVIEW-002) and #214/#247's diff file. |
| 2026-11-27 | Owner decision (#224): every agy turn on Windows, with its recovery, resume and the check before it, runs with a CoAgent8-owned profile that only the turn path creates (setup's checks, `--version`, `agy models` and `/usage` keep the user's own; doctor never creates it) (`USERPROFILE`), verified to configure no MCP server or plugin before every turn; commands in agy turns see that profile as their user profile, sessions of the user's own profile are not resumed, and macOS and Linux keep the inherited tools for now. |
| 2026-12-01 | Owner decision (#288): `delegate` supports an opt-in fixed trailing `RESULT` section (`Changed`, `Check`, `Undone`), off by default, configured via `delegate.resultSection` in `config.json` to preserve the 7,700 B model-visible tool-definition budget; when enabled, the prompt asks for it, the formatted result places it last before the footer (after observed changes and any loop report), and a missing or incomplete section adds a warning. |
| 2026-12-02 | Owner decision (#286, #287, #290, #292): review Git commands run under the call's own execution or teardown budget instead of a fixed 15 s per-command timeout; review copies are no longer registered worktrees of the user's repository (avoiding worktree registry locks and prune races; registered worktrees from earlier versions are left for `git worktree prune` / the user), and instead each review allocates a new unique lightweight `git clone --shared` directory (`<key>-<id>`, never reused) under `c8wt` via exclusive `mkdir` with an owner record (`.coagent8-owner.json`), empty template, empty hooks, and empty `core.attributesFile` created inside the allocation, verified with `git rev-parse --absolute-git-dir --show-toplevel` before copying source `info/attributes` and checking out, isolated copy Git environment (stripping `REPOSITORY_LOCAL_GIT_ENV_VARS` and setting `GIT_NO_REPLACE_OBJECTS=1` for both snapshot Git commands and the reviewer backend process, plus `--no-replace-objects` in reviewer prompt commands), create-only/expected-SHA pin refs (`refs/coagent8/review/<name>/head` and optional `/base`) with best-effort stale cleanup and `for-each-ref` sweeping, fresh native session on continuation in a new snapshot directory with atomic `threadId`+`snapshotName` persistence in the controller's post-turn update, and post-turn `snapshotChanged` blocking on moved HEAD, index flags, tracked changes, or added/modified `.gitattributes` (case-insensitive on `win32`/`darwin`) / `info/attributes` (1 MiB cap, fail closed on non-`ENOENT` errors) while ignoring ordinary untracked outputs. |
| 2026-12-02 | Owner request (#284, #285): reviews that never ran or finished without judgement (errors, refusals before the turn, timeouts, cancellations, rate limits) report `Verdict: NOT_RUN (<short reason>)` instead of `BLOCKED`, while keeping the judged `BLOCKED` verdict when a continuation fails after an earlier judged turn; and the server owns the `SNAPSHOT:` envelope line (prompt omits it, gate ignores any model-written value, formatter writes `SNAPSHOT: <server snapshot>` while post-turn `verifyReviewSnapshot` / `snapshotChanged` still block). |
| 2026-12-02 | Owner request (#294): a backend's default reasoning effort is a CoAgent8 setting, `backends.<id>.defaultEffort` (`none` to `max`) in config.json. A turn without an explicit or session `reasoning_effort` uses it ahead of the CLI's own default, governed by the user's model rules like an explicit effort (also in price-limited selection and in doctor's approval view); without either, the CLI default runs exactly as before; an effort the CLI's catalog does not list for the model is left out with a warning instead of failing the turn; agy, whose models carry the effort in their name, ignores it. Manage Model Approvals' "Set as Default" offers it for models with an optional effort, with "CLI default" to remove it. |
| 2026-12-23 | Owner decision (#335): CoAgent8 may load project instructions and Claude Code hooks (`hooks` and `attribution` only, with hooks validated for structure and restricted to `command` hooks) per project when opted in by the user's `config.json` (`projects`), matched by Git common directory and read strictly from the pinned `ref` commit's `.agents/coagent8.json`, failing closed (`POLICY_DENIED`) on any unreadable configured `root` or invalid matching profile. Claude Code receives non-empty fresh-thread instructions via `--append-system-prompt-file` and hooks/attribution via `--settings <file>` (2.1.354, 2026-12-23); Codex and agy receive delimited prompt instructions (`'prompt'`, since `codex-cli 0.180.0-alpha.5` let `thread/start` developer instructions outrank a later replacement, probe of 2026-12-23) with hooks off; and resumed sessions across all backends receive missing, updated or cleared instructions before the task text via `projectInstructionsHash`. Guards stop mistakes and are no sandbox. |
| 2026-12-23 | Owner decision (#341): the user decides whether a line of a backend turn's event stream is bounded and by how much: `limits.maxEventLineMiB` (`1..511`, default 16, `null` for no bound) in config.json only, never a tool argument. Non-turn reads keep 512 KiB. |
| 2026-12-27 | Owner decision (#505): consult, review and delegate take the same parameters: the request is `task`, the Git range of a review is `target`, and `request_id`, `root_handle` and `parent_task` work for every role. The old names work for one more release (`0.9.0`), unadvertised. A synchronous call that stopped says how its session goes on, when it can, and no tool claims `readOnlyHint`. `consult` and `review` run in the background by default, as `delegate` does; `mode: "sync"` waits. Delivered. |
| 2026-12-30 | Owner decision (#325): the loop prefers a reviewer at least as strong as the worker, the stronger of two models being the one with the higher list price for output tokens. When every other backend is weaker than the worker's, another backend still reviews, and the result carries a warning. The client's own CLI is avoided within each strength group (#142); the writer never reviews ([reviewer of the loop](#loop-reviewer)). |
| 2026-12-30 | Owner decision (#227): Codex and Claude Code turns get Context7 only when the user turns it on per backend (`backends.codex.context7`, `backends.claude.context7`, off by default). This replaces the decision of 2026-11-25 that turns always have it; from that day stays that prompts put Context7 before web search and ask the answer to say what could not be checked. The key comes from `CONTEXT7_API_KEY` in the server's environment, otherwise the calls are anonymous, and is never read from another client's configuration. An explicit `web_search = "disabled"` of the user is respected and reported by doctor. |

## Known limitations

| ID | Limitation | Plan owner |
| --- | --- | --- |
| CUR-002 | agy inherits external tools on macOS and Linux (on Windows a CoAgent8 profile verified empty, #224); accepted limitation, recursion refused | COAGENT-002/006 |
| CUR-007 | Preparation excluded from timeout/footer | EXEC-001, CLI-INTERACT-001 |
| CUR-008 | Mandatory disk session; a synchronous call gives its first handle only at return | SESSION-001, COAGENT-004 |
| CUR-009 | Auth/profile/UI evidence incomplete | DIAGNOSTICS-001, AX-003/005 |
| CUR-011 | After an unexpected server death on POSIX, a descendant in its own session or process group stays; the rest of the turn is ended ([limits](#posix-server-death-186)) | #186 |
| CUR-013 | Other-tree review refused, not implemented | COAGENT-004, SURFACE-001 |
| CUR-014 | Codex Windows sandbox: the unelevated backend is verified only with the user's own `CODEX_HOME`; an isolated `CODEX_HOME` once failed closed by policy ([0.7.0 handoff notes](https://github.com/oktawianwybieralski/coagent8/blob/7eec83a/docs/delivered/0.7.0/handoff-notes.md), row 2.12d lane 4) | COAGENT-002 |
| AX-001, AX-003 through 006 | Request estimates, config/approval/readiness/first-use gaps | Roadmap agent usability acceptance |

CUR-001/003/004/005/006/007/010/012 have local fixes for review identity/completeness,
explicit consent, quota-cache failure, commentary truncation, coalesced probes,
call-wide budget/timing accounting, catalog/price governance and capacity reservation.
Historical audits predate them; neither this list nor a READY string is a release approval.

## ACCEPT-001: automated native acceptance

The automated native acceptance runner (`npm run acceptance:native`, `tooling/acceptance/`)
verifies packaged candidates (npm tarball and VS Code VSIX) in hermetic isolation
without requiring chat UI interactions, producing verifiable JSON evidence.

### Isolated home and environment containment (ACCEPT-001b)

Every filesystem path the runner or an isolated instance writes lies strictly under a
disposable temporary root (`tempRoot`) that the runner creates itself with `mkdtemp`
inside the system temporary directory or a caller-given parent; an existing directory is
never adopted as the root. The root is canonicalized via native realpath to avoid
short-path mismatches on Windows:

- User home: `HOME` and `USERPROFILE` point to `tempRoot/home`.
- Operating system application data: `APPDATA` points to `tempRoot/appdata`, `LOCALAPPDATA`
  to `tempRoot/localappdata`, and `XDG_CONFIG_HOME` to `tempRoot/config`.
- Temporary folders: `TEMP`, `TMP`, and `TMPDIR` point to `tempRoot/tmp`.
- Package manager containment: `npm_config_prefix` points to `tempRoot/npm-prefix`,
  `npm_config_cache` to `tempRoot/npm-cache`, and `npm_config_userconfig` to `tempRoot/.npmrc`.
- Editor profiles: VS Code invocations pass explicit `--user-data-dir tempRoot/vscode-user-data`
  and `--extensions-dir tempRoot/vscode-extensions`.
- Backend roots: `CODEX_HOME` points into `tempRoot/home/.codex`.
- Default runtime resolution: `coagent8_DIR` and `coagent8_CONFIG` are deliberately omitted
  from child environments so that the runtime naturally resolves to `tempRoot/home/.coagent8`
  and `tempRoot/home/.coagent8/config.json`, ensuring default registration shapes.
- Stripping parent environment: parent variables are compared case-insensitively. Dropped
  are the prefixes `coagent8_*`, `codex_*`, `claude_*`, `gemini_*`, `agy_*`, `npm_*`,
  `vscode_*`, `electron_*`, `git_config*`, `aws_*` and `azure_*`; the credential
  suffixes `*_api_key`, `*_token`, `*_secret`, `*_password` and `*_credentials`;
  Node.js preload and coverage settings (`NODE_OPTIONS`, `NODE_PATH`, `NODE_V8_COVERAGE`,
  `NODE_REPL_HISTORY`, `NODE_COMPILE_CACHE`); credential file overrides
  (`GOOGLE_APPLICATION_CREDENTIALS`, `CLOUDSDK_CONFIG`); `HOMEDRIVE`/`HOMEPATH`; and
  any parent spelling of an overridden name (Windows `Temp` beside `TEMP`). The runner
  never mutates its own `process.env`.
- Processes: every child (npm, the VS Code CLI, the installed runtime) runs through the
  runtime supervisor `runCommand` (`src/execution/process.ts`): no command text parsed by a shell, 512 KiB output
  bound, deadline and owned teardown. On Windows the VS Code `code.cmd` shim is resolved to
  the `Code.exe` and `cli.js` it starts with `ELECTRON_RUN_AS_NODE=1`; a shim of another
  shape is refused, never run through `cmd.exe`.
- Archives: the tarball and the VSIX are read by the shared bounded readers in
  `tooling/scripts/archive.cjs` (size limit, tar checksums and bounds, ZIP structure and CRC-32,
  ZIP64 rejected), the same readers packaging uses.
- Teardown: the runner removes `tempRoot` after writing the evidence, on success and
  failure, with Windows retry backoff for transient file locks; `--keep-temp` keeps it
  and prints its location. `SIGINT` or `SIGTERM` aborts the running step through the
  supervisor's abort signal (owned teardown), after which the evidence is written, the
  root removed and the CLI exits 130.

### Backend sign-in for scenario execution (ACCEPT-001a2)

Real backend CLIs (Codex, Claude Code, Antigravity) keep access and refresh tokens under the
user's home or in an operating system credential store. The scenarios N2-N4 need them:

1. **Explicit opt-in**: scenarios run only when the operator passes both
   `--with-backend-auth` (real backend sign-in) and `--accept-host-execution`
   (accepting that agents run on this computer with the operator's rights, without a
   sandbox). If either flag is missing, a native run records the scenarios `NOT_RUN` (naming a
   missing flag), runs no scenario and ends `INCOMPLETE`. A dry run runs no scenario and
   writes no consent. With both flags, after installation and before the runtime
   probe, whose `doctor` may itself create `config.json` to record a default model, the
   runner creates `<tempRoot>/home/.coagent8/config.json` (`wx`, mode `0600` in a
   `0700` directory) with `"hostExecution": "accepted"` and records the flag as the source
   in the evidence. Consent is never read from the operator's `~/.coagent8/config.json` or
   from `COAGENT8_HOST_EXECUTION` (dropped by the `coagent8_` prefix filter).
2. **In place, never copied**: with `--with-backend-auth`, each scenario server gets `CODEX_HOME`,
   `CLAUDE_CONFIG_DIR` and `GEMINI_CLI_HOME` pointing at the user's real roots, a root the
   user configured through those variables first. Refresh tokens rotate: a refresh in a
   copy would revoke the token the user's own clients hold, so nothing is copied, and
   nothing is restored after the run, which could undo a refresh.
3. **Shared writable backend state**: in-place use is what the user's own CoAgent8 does
   daily. The CLIs may refresh credentials and write settings, histories and caches in
   those roots, and they can race a desktop client's refresh; `--with-backend-auth` accepts that.
   `HOME`, `USERPROFILE`, `~/.coagent8` and every client registration stay isolated, and
   installation and the runtime probe never receive the backend roots. A native CLI may
   still find the real profile through the operating system: on 2026-10-18 Claude Code
   2.1.301 refreshed `cachedGrowthBookFeaturesAt` in the real `~/.claude.json` during its
   first scenario turn. When scenarios run (both opt-in flags above), the home preservation
   step accepts a change limited to such an observed backend cache key, names it in
   `details`, and fails on any other change of a watched file (registrations included);
   otherwise nothing may change.
4. **Operating system credential stores** (Windows Credential Manager, macOS Keychain) are
   scoped to the logon session and are not isolated by any variable.
5. **CLI resolution in the parent context**: the runner resolves each CLI as the user's
   runtime would (its `*_PATH` variable, `backends.<id>.executable` in the user's
   configuration file, then the parent `PATH`) and passes the absolute path through
   `CODEX_PATH`, `CLAUDE_PATH` and `AGY_PATH`. VS Code settings are not read.
6. **Redaction**: persisted errors pass the runtime's `redactDiagnostic` (credentials, keyword
   values, home path) and the evidence file has the real and isolated home paths replaced
   by `~`.

### Scenarios N2-N4 (ACCEPT-001a2)

The scenarios (`tooling/acceptance/scenarios.cjs`) run the installed npm package as
`node <prefix>/node_modules/coagent8/dist/index.cjs mcp` through `runCommand` with a stdin
protocol session (`tooling/acceptance/mcp-client.cjs`), so the supervisor's bounds,
deadline and owned teardown apply. Host execution consent comes only from the isolated
`config.json` created under the opt-in above; the client declares no elicitation
capability, so a model that needs approval is refused, never approved by the runner. Two throwaway Git
repositories under the isolated root serve as workspaces; the first has an uncommitted
prose change with a seeded contradiction. Each backend uses its default model, as a user
gets with `auto` (the calls omit `model`, so the server resolves it), unless the operator
names one with `--model <backend>=<model>`; a default that needs approval fails the health
step, since the runner never grants it. `--cheapest` takes the lowest-priced model with a
verified price that needs no approval instead, with the lowest listed effort where one is
required; cheap models follow the envelope format less reliably and do not represent daily
use (owner decision 2026-10-18).

| Step | Check |
| --- | --- |
| `n2_doctor` | `doctor` health and models return backends and a selection. |
| `n2_health_<id>` | The backend is installed and can execute; its version, sign-in state and model are recorded. agy reports `unknown` sign-in by design; only an execution proves it. |
| `n2_consult_<id>` | A consult repeats a nonce; the footer names the backend. |
| `n3_continuation_<id>` | A follow-up on the handle recalls the nonce without being told it. |
| `n3_history_<id>` | History pages of two events reach the end with strictly increasing sequences, an advancing cursor and two turns. |
| `n3_isolation_<id>` | The second workspace neither lists the session nor reads its history. |
| `n2_review_<id>` | The review returns an envelope, complete coverage and a server verdict, which is recorded, not asserted. |
| `n3_repeat_<id>` | An unchanged repeat on the handle starts no model turn and keeps the turn count. |
| `n2_timeout_<id>` | A consult with a 1,000 ms budget fails with `TIMEOUT` naming the budget; a turn that beats it is `NOT_RUN`. |
| `n4_cancel_<id>` | A second server starts a turn that reads 40 files one by one. After a progress message from the backend's event stream, the first server's `session` with `action: cancel` is refused (another server process owns the turn), the owning server's succeeds, the turn returns an error, the lease is released, and the first server reuses the session. A turn that ends before the backend reports work is `NOT_RUN`. |
| `n3_close` | Once, on the first usable backend: a closed session refuses a turn with `SESSION_INVALID` and keeps its history; `delete_history` removes a disposable session's history. |
| `n2_quiet` | `NOT_RUN`: a console window cannot be observed headless; the owner checks it. |

A failed scenario is recorded and the next one runs; a scenario whose prerequisite failed
is `NOT_RUN`. Steps carry `backend` and `package` (`npm`): the VSIX installs into the
isolated profile, but its runtime copy starts only in the editor, so these steps establish
the npm package, not the VSIX runtime. The fixture lane
(`tests/acceptance/scenarios.test.js`) runs every scenario through the built runtime with
the Codex double in its `acceptance` modes; it proves the scenario logic and server
behavior, not native sign-in or a real model.

### Native acceptance evidence contract (ACCEPT-001a1)

The runner records execution evidence in JSON format at `.artifacts/acceptance/evidence.json`
(or a caller-specified path), bound to candidate digests and host versions:

```json
{
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "title": "CoAgent8NativeAcceptanceEvidence",
  "type": "object",
  "properties": {
    "schemaVersion": { "type": "string" },
    "version": { "type": ["string", "null"] },
    "startedAt": { "type": "string", "format": "date-time" },
    "completedAt": { "type": "string", "format": "date-time" },
    "durationMs": { "type": "number" },
    "status": { "type": "string", "enum": ["PASS", "FAIL", "INCOMPLETE"] },
    "mode": { "type": "string", "enum": ["dry-run", "native"] },
    "hostExecution": {
      "type": "object",
      "properties": {
        "accepted": { "type": "boolean" },
        "source": { "type": ["string", "null"], "enum": ["--accept-host-execution", null] }
      },
      "required": ["accepted", "source"]
    },
    "artifacts": {
      "type": "object",
      "properties": {
        "tarball": {
          "type": "object",
          "properties": {
            "path": { "type": "string" },
            "sha256": { "type": ["string", "null"] },
            "version": { "type": ["string", "null"] }
          },
          "required": ["path", "sha256", "version"]
        },
        "vsix": {
          "type": "object",
          "properties": {
            "path": { "type": "string" },
            "sha256": { "type": ["string", "null"] },
            "version": { "type": ["string", "null"] }
          },
          "required": ["path", "sha256", "version"]
        }
      },
      "required": ["tarball", "vsix"]
    },
    "host": {
      "type": "object",
      "properties": {
        "node": { "type": "string" },
        "platform": { "type": "string" },
        "arch": { "type": "string" },
        "osRelease": { "type": "string" },
        "vscode": { "type": ["string", "null"] }
      },
      "required": ["node", "platform", "arch", "osRelease"]
    },
    "runtime": {
      "type": "object",
      "properties": {
        "startedVersion": { "type": ["string", "null"] },
        "serverStatus": { "type": "string" },
        "versionAgreement": { "type": "boolean" },
        "bundleSha256": { "type": ["string", "null"] }
      },
      "required": ["startedVersion", "serverStatus", "versionAgreement"]
    },
    "steps": {
      "type": "array",
      "items": {
        "type": "object",
        "properties": {
          "id": { "type": "string" },
          "name": { "type": "string" },
          "backend": { "type": "string", "enum": ["codex", "claude", "agy"] },
          "package": { "type": "string", "enum": ["npm"] },
          "status": { "type": "string", "enum": ["PASS", "FAIL", "NOT_RUN"] },
          "durationMs": { "type": "number" },
          "details": { "type": "string" },
          "error": { "type": "string" }
        },
        "required": ["id", "name", "status"]
      }
    },
    "error": { "type": "string" }
  },
  "required": [
    "schemaVersion", "version", "startedAt", "completedAt",
    "durationMs", "status", "mode", "hostExecution", "artifacts", "host", "runtime", "steps"
  ]
}
```

A digest, version or runtime field is `null` only when the run failed before observing
it; each field is recorded when observed, so a failed run keeps every observation made
before the failure, including those of the failing step, and records `error`. Candidates
above the 64 MiB archive bound are refused before they are read or hashed.
The home preservation step runs after a failed step as well. A step that cannot obtain
its observation fails: a VS Code version probe that does not exit 0 with a version fails
the host step. A dry run installs synthetic candidates, does not probe or install VS Code
(the host and VSIX steps say so in `details`), records the scenarios `NOT_RUN` and ends
`INCOMPLETE`, never `PASS`. Schema version `1.1.0` adds the scenario steps' `backend` and
`package`; a native run with scenarios adds `step_backend_cli`. Schema version `1.2.0`
adds `hostExecution` (`accepted` and `source`) and `step_host_consent` before
`step_runtime_probe` when scenarios are requested with both flags.

## Code documentation and package evidence

English TSDoc describes meaningful constraints, units, ownership, side effects,
errors and cancellation; do not restate types. Use @param name - description,
@remarks and valid symbol links. Module introductions use @packageDocumentation.
Exported contract types must appear in the reference; do not suppress warnings.

npm run lint:docs validates source comments; npm run docs generates
.artifacts/api-docs using the isolated tooling/documentation dependencies.
The site's home page is README.md; docs/ARCHITECTURE.md, docs/ROADMAP.md,
CHANGELOG.md and the release workflow rule are project documents
named by their front matter title, and tooling/documentation/mermaid.js renders
their mermaid blocks (mermaid 11.4.1 from jsDelivr; the source stays readable
without it). Heading anchors must agree between GitHub and TypeDoc: headings use
`ID: title`, not `ID - title`. Publishing a GitHub Release deploys the site to
GitHub Pages (docs.yml).
Install those dependencies with npm ci --prefix tooling/documentation.
The tooling pins a compatible TypeScript separately from the project compiler;
do not bypass peer checks. Generated output is not a stable public JS API.

Tool descriptions are executable strings: changes need focused surface/budget
checks. Prose uses content/link/diff checks; source comments/tooling also require
lint/generation. Runtime/package changes need their scope's checks in the
[quality gate](../.agents/rules/14-quality-gate.md).

The Node 24 server bundle uses tsdown; the extension uses esbuild. Historical
Windows Defender timing motivated the server choice; remeasure cold starts before
changing bundler/minification. Ship generated third-party notices. Source tests,
fresh bundle, tarball consumer fixtures and native host evidence prove different
things; keep candidate/artifact identity with each result.
