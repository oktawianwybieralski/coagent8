# CoAgent8 - MCP bridge to coding CLIs

**Second opinions, independent Git reviews and delegated code changes from another coding agent, inside your chat.**

By [Oktawian Wybieralski](https://oki.dev)

[![Website: oki.dev](https://img.shields.io/badge/%F0%9F%8C%90%20website-oki.dev-0078D4?style=flat)](https://oki.dev)
[![Source: GitHub](https://img.shields.io/badge/source-GitHub-0078D4?style=flat&logo=github)](https://github.com/oktawianwybieralski/coagent8)
[![Issues: report a problem](https://img.shields.io/badge/issues-report_a_problem-0078D4?style=flat&logo=github)](https://github.com/oktawianwybieralski/coagent8/issues)\
[![Status: preview](https://img.shields.io/badge/status-preview-F59E0B?style=flat)](#known-limitations)
![MCP: stdio](https://img.shields.io/badge/MCP-stdio-6E40C9?style=flat&logo=modelcontextprotocol)
![Node.js 24.15+](https://img.shields.io/badge/Node.js-24.15%2B-5FA04E?style=flat&logo=nodedotjs&logoColor=white)
[![License: MIT](https://img.shields.io/badge/license-MIT-3DA639?style=flat)](https://github.com/oktawianwybieralski/coagent8/blob/develop/LICENSE)

CoAgent8 connects VS Code chat to **OpenAI Codex**, **Claude Code** and
**Google Antigravity** (`agy`). Ask another agent to examine a design,
investigate a bug, review your Git changes or implement a delegated task, then
continue the discussion in the same session. Your chat stays in VS Code; the
other agent runs on your own installed and signed-in CLI, on your computer with
your account's rights and without a sandbox, once you agree (`hostExecution`).
A consultation or review is instructed to leave the workspace as it found it
(nothing enforces that), and a delegated change edits it.

The extension bundles the CoAgent8 MCP server, so nothing else needs to be
installed except the CLIs themselves. It can also add CoAgent8 to the CLIs' own
chats.

> **Preview.** Versions below 1.0.0 are previews for testers. From 0.8.0,
> agents run on your computer through one runner after a one-time consent (no
> per-backend sandbox profiles), so `delegate` can make code changes while
> `consult` and `review` are instructed to leave the workspace as they found it
> (nothing enforces that). See [known limitations](#known-limitations).

## Requirements

| Requirement | Details |
| --- | --- |
| VS Code | 1.101 or newer, with a chat agent that can call MCP tools |
| Node.js | 24.15.0 or newer, available to the extension host |
| Workspace | A trusted folder on disk; virtual workspaces are not supported |
| Coding CLI | At least one installed and signed-in CLI: Codex, Claude Code (2.1.289 or newer) or Antigravity |

Model access and billing follow your CLI account. For SSH or WSL, install the
extension on the remote host, where Node.js and the CLIs must be available too.
There the server works in chat, but the CoAgent8 commands are not available:
run `npx -y coagent8 status` (or `setup`, `repair`, `skills`, `cleanup`) in
that machine's terminal and edit `~/.coagent8/config.json` there.

## Quick start

1. Install the extension. The first start shows one notice with the CLIs it
   found, or an offer to set one up.
2. Run **CoAgent8: Manage Coding CLIs** to install a CLI or sign in, if needed.
3. In **MCP: List Servers**, start **CoAgent8** and accept VS Code's trust
   prompt; enable its tools in the chat's tool picker.
4. Ask: **"Use CoAgent8 doctor with scope health to check the coding agents
   available for this workspace."** Fix anything it reports as missing or signed
   out.
5. Ask for a consultation, a review or a delegated change, as below.

The extension registers CoAgent8 in your user MCP servers (`mcp.json`) so it
appears in **MCP: List Servers**, and VS Code starts and stops the bundled
server itself. A manual CoAgent8 entry in your MCP configuration takes
precedence over the extension's.

## Example requests

Ask in ordinary language; your chat agent fills in the tool arguments. Name a
backend when you want a specific agent.

> Use CoAgent8 consult with Codex to assess this retry strategy. Focus on
> concurrent writers and explain the failure cases.

> Use CoAgent8 review with Claude to review my uncommitted changes. Check error
> handling and compatibility, and cite the affected files.

> Ask Antigravity through CoAgent8 (backend agy) for a second opinion on this
> module design.

> Continue the previous CoAgent8 session and ask how the proposed fix handles
> cancellation.

> Ask CoAgent8, with a model below 1 USD per million output tokens, whether this
> regular expression is safe.

A review's verdict is derived by CoAgent8 from the other agent's findings: an
incomplete review, a serious finding or a failed check makes it `BLOCKED`. It
is still one agent's judgement, not a test run. Repeating a review of the same
unchanged snapshot with the same target, task, effective
`reviewer_checks`, backend, model, effective reasoning effort and project
profile starts no new turn and returns the earlier verdict, if that review had
complete coverage, its session is still live, the call has no server `checks`
and no message asked for the round; a workspace change during a review is
reported only when the snapshot or its completeness changed.

## Tools

| Tool | Purpose |
| --- | --- |
| `consult` | A second opinion on a question, design, plan or bug; optional architecture, debugging or implementation analysis; returns a task handle by default (`mode: "sync"` waits instead) |
| `review` | An independent review of Git changes with a verdict CoAgent8 derives; optional pre-turn `checks`; returns a task handle by default (`mode: "sync"` waits instead) |
| `delegate` | Hand a code change in a Git work tree to another agent, optionally with `scope` paths, `checks` and a review loop; returns a task handle by default (`mode: "sync"` waits instead) |
| `doctor` | Models, efforts, prices and approval per backend; installation, sign-in and quota with `scope: "health"` |
| `session` | List the workspace's sessions, page a session's history (`cursor` and `limit`), read an async task (`action: "task"`), send a follow-up message to a running or ended background task (`action: "send"`) or close a session; a closed session reports that it is closed on a follow-up or a cancel, while its history stays readable; with `action: cancel` stop a session's running turn (interrupt where the CLI supports it, then end the CLI process), one async task, or every running task of a `root_handle`. A permission for `session` covers these cancels, of work of any role, and `send`, which can start turns that edit files |
| `issue` | Prepare a sanitized bug report (attaching detected CLI versions when `include_doctor` is `true`, the default) and a GitHub bug report form link to paste it into; it never submits anything |

Answers come back as Markdown with the backend, model, duration and session
handle; passing the handle continues the same conversation. Your chat host
controls tool visibility, progress and approvals.

## Agents view

The **CoAgent8** icon in the activity bar opens a list of the agents that work
in this workspace and those that ended in the last 10 minutes: roots with their
task trees, tasks without a root, synchronous calls and warnings about the data.
It reads the extension's data and `~/.coagent8` of the command line clients (or
`coagent8_DIR`, when set). A folder without a database yet gives no warning.
Hover over a line for model, effort, time, usage, estimated cost and progress.
You can drag the view to either side bar or the panel; VS Code 1.106 and newer
has a secondary side bar that suits it.

- The view's title bar refreshes it, filters it, switches between this workspace
  and all, and shows older finished tasks. These choices and the collapsed lines
  are kept per workspace.
- **Cancel** on a task or root asks first and names what it stops, then tells
  what came of it. A synchronous call can only be cancelled in its client.
- **Copy Agent Handle** copies the task, root or session handle.
- It reads only while it is visible, through one `coagent8 top --json` process.

## Commands

Press `F1` (or `Ctrl+Shift+P`, `Cmd+Shift+P` on macOS), type `CoAgent8` and
choose a command:

| Command | What it does |
| --- | --- |
| **CoAgent8: Manage Coding CLIs** | Each CLI's state and chat entry; installs, signs in, chooses an installation, adds CoAgent8 to the CLI's chat, manages skills and removes what CoAgent8 installed |
| **CoAgent8: Manage Model Approvals** | The price rules and every model with its price and approval tag; allow a model, ask every time, deny it or leave it to the price rules |
| **CoAgent8: Manage Skills** | Install, update, uninstall, enable or disable CoAgent8's skills per CLI |
| **CoAgent8: Open Settings** | CoAgent8's backend, model, configuration path and Node.js settings |
| **CoAgent8: Open Configuration (config.json)** | The configuration file (`~/.coagent8/config.json` unless `coagent8.configPath` or `coagent8_CONFIG` names another), created with defaults if missing, with completion and validation (a file in another location needs a `$schema` entry, which new files get) |
| **CoAgent8: Reset Configuration (config.json)** | Restores the defaults after a confirmation, keeping the previous file as `config.json.backup` |
| **CoAgent8: Show MCP Servers** | Opens **MCP: List Servers**, where CoAgent8 is started, stopped or restarted and its output shown |

### Manage Coding CLIs

The list shows Codex CLI, Claude Code CLI and Antigravity CLI, installed or not,
with their state (ready and version, sign-in needed, not installed), whether
CoAgent8 is in the CLI's own chat, and the installation in use. "Its own chat"
means the chats of Codex, Claude Code and Antigravity themselves, in their VS
Code extensions and terminals; VS Code chat uses CoAgent8 either way. When
there is something to do, the list ends with **Add CoAgent8 to All CLI Chats**
or **Update CoAgent8 in All CLI Chats**.

A CLI's menu shows only what applies, and reopens with fresh checks after each
action:

- **Installations**: every installation found, the one in use marked; choose
  another to use it.
- **Install**: **Install VS Code Extension** (recommended) or **Install
  Standalone CLI** (the vendor's official installer), each while that kind is
  missing; **Choose Executable** selects a CLI from any folder after checking it.
- **Chat**: **Sign In**, **Add CoAgent8 to Its Chat** or **Update CoAgent8 in
  Its Chat**. A chat entry you wrote yourself is never changed.
- **Skills**: **Manage Skills** for this CLI.
- **Remove**: **Remove CoAgent8 from Its Chat**, and **Uninstall VS Code
  Extension** or **Uninstall Standalone CLI** for what CoAgent8 installed.

Installations are found without starting them: the vendor extension's copy,
every folder on PATH, the official installers' folders and the configured file.
A selection is stored as `backends.<id>.executable` in `config.json`, so VS Code
chat, the CLI chats and the `coagent8` command all use it. CoAgent8 never
downloads or stores CLI binaries; every CLI stays in its vendor's location.

Installer, sign-in and removal commands are typed into a terminal without
running them: press Enter there, then choose **Check Now** (or **Reload
Window** if an installer changed PATH). Google can ask you to confirm the
sign-in on your phone; until then `agy` is not signed in. Sign-in is read
from each CLI's own silent check; it never starts a login or a model turn.

**Uninstall VS Code Extension** opens the extension's page, where VS Code's own
**Uninstall** and **Restart Extensions** remove it from every running extension
without reloading the window. CoAgent8 finishes once the extension is gone,
including the `agy` binary the Google Antigravity extension downloads to
`~/.gemini/bin`. **Uninstall Standalone CLI** types the vendor's removal
commands into a terminal; sign-ins and histories (`~/.codex`, `~/.claude`,
`~/.gemini`) stay.

After a change to a CLI's chat, one notice offers **Restart Extensions**: the
vendor chat extensions load MCP servers only when they start. The window and
chat histories stay, but replies in progress stop. New terminal sessions see
the change without a restart.

### Manage Model Approvals

The first step shows the price rules (ask above a price, ask above a multiple
of the backend's default) and each backend with its model counts; the second
lists the backend's models, most expensive first, with their price and what
decides them; the third sets one model's rule: **Allow**, **Ask Every Time**,
**Deny** or **Price Rules**. A rule for a model covers its effort variants.
Rules are saved in `config.json`, so they apply in every client, including the
ones that cannot show CoAgent8's approval form.

### Manage Skills

Choose a CLI, an action that has packages to change, then the packages (all
selected); **Back** returns one step. Disabled skills move to
`~/.coagent8/disabled-skills/<client>/` and come back when enabled. Your choices
are kept in `config.json`, so a repair or update does not undo them, and a
skill you edited is never overwritten. Start a new chat to see changes.

## Settings

Run **CoAgent8: Open Settings** or search for `CoAgent8` in Settings. Every
setting is machine-scoped: a workspace cannot change backends or models.

| Setting | Default | Purpose |
| --- | --- | --- |
| `coagent8.defaultBackend` | `auto` | Backend used when a request names none; `auto` chooses among the allowed backends |
| `coagent8.routing.allowedBackends` | all three | Backends CoAgent8 may run (`agy` is the Antigravity CLI) |
| `coagent8.routing.strategy` | `fixed` | `fixed` uses the default backend; `smart_quota` prefers one with quota left |
| `coagent8.codex.defaultModel`, `coagent8.claude.defaultModel`, `coagent8.agy.defaultModel` | empty | Model when a request names none; empty uses `config.json`, then the CLI's default |
| `coagent8.codex.context7`, `coagent8.claude.context7` | `false` | Give turns of that backend the Context7 documentation server; the model's queries go to context7.com |
| `coagent8.configPath` | empty | Configuration file; empty uses `coagent8_CONFIG`, then `~/.coagent8/config.json` |
| `coagent8.nodePath` | `node` | Node.js 24.15+ executable that starts the bundled server |

A setting you save, even with its default value, takes precedence over the same
option in `config.json`; a setting you never set keeps the file's value, and an
empty model setting keeps the file's model. The CLIs and other MCP
hosts read only the file. Changing a setting restarts the server on its next
use. If Node.js is not on PATH, set its absolute path, for example
`"coagent8.nodePath": "C:\\Program Files\\nodejs\\node.exe"`.

## Data and privacy

- The other agent's CLI sends your prompt and workspace context to its provider;
  CoAgent8 is not offline inference.
- With `coagent8.codex.context7` or `coagent8.claude.context7` on, the queries the
  other agent's model writes go to context7.com, a third party, with your
  `CONTEXT7_API_KEY` when the server's environment has one. Both are off by default.
- Answers are redacted for recognized credential formats, and diagnostics also
  for home paths and sensitive settings. Redaction cannot guarantee that private
  source content is removed.
- Sessions of chats in VS Code and their history stay in the extension's storage
  (`globalStorage/okidev.coagent8-mcp`); command line clients use `~/.coagent8`.
  A session handle expires after two
  hours without use. The history archive is best effort, up to 10 MiB per
  session and 100 MiB in total, and old archives are removed after seven days;
  `coagent8_HISTORY=off` stops new archives, and stored ones still expire.
- A background task also keeps its full answer, with `coagent8_HISTORY=off` too,
  for at least seven days after the record last changed; background tasks
  started later clean up old records. `delete_history` removes the request and messages from the task's
  record, not the answer.
- A model with an unknown or approximate price, or priced at or above your
  thresholds (by default 20 USD per million output tokens or twice the
  backend's default), runs only after you approve it in a form. Prices come from
  OpenRouter's public list and guide the approval; they are not your bill.

## Updating from 0.8

- **Update Node.js first.** 0.9.0 needs 24.15.0 or later; `coagent8.nodePath`
  names the one the extension uses. For the CLI chats, then run
  `npx -y coagent8 setup`.
- The first call that needs a session, such as `consult`, moves sessions, tasks
  and history into one database. The old folders stay as backups for 7 days.
- Use **Restart Extensions** and reopen CLI chats: one left open still runs 0.8
  and its calls fail.
- `consult` and `review` now run in the background and return a task handle. A
  script that reads the answer from the call needs `mode: "sync"`.
- Renamed parameters: in `consult`, `proposal` is now `task` and `file_paths` is
  `context_files`; in `review`, `instructions` is now `task` and `scope` is
  `target`. The `cancel` tool is now `session` with `action: "cancel"`. The old
  names work in 0.9.0 only.

More in [Updating from 0.8](https://github.com/oktawianwybieralski/coagent8#updating-from-08).

### Going back to 0.8

Installing an older version is not enough: VS Code and the CLI chats keep
starting 0.9.0. If you use both, do the VS Code steps first.

VS Code:

1. Run **MCP: Open User Configuration** and note the folder that `coagent8_DIR`
   names in the `CoAgent8` entry. It holds the data of the extension; each VS
   Code profile has its own, so repeat the steps for every profile you use.
2. Close VS Code and all other clients.
3. Write the data back to the old files from that folder:

   ```text
   npx -y coagent8 data export --to-0.8 --data-dir="<folder>"
   ```

4. Open VS Code. In the Extensions view, run **Install Specific Version...** on
   CoAgent8, choose 0.8.4 and restart the extensions. Do not uninstall the
   extension: that deletes its data.
5. Run **MCP: Open User Configuration** again and remove the `CoAgent8` entry.
6. Run **CoAgent8: Show MCP Servers** and choose **Add CoAgent8**.

CLI chats:

1. Close all clients.
2. Run `npx -y coagent8 data export --to-0.8`. If a client's CoAgent8 entry sets
   `coagent8_DIR`, add `--data-dir="<folder>"` with that folder, and repeat the
   command for each folder in use.
3. Delete the folder `runtime` in `~/.coagent8`. It holds only copies of the
   program. The folder is there also when `coagent8_DIR` names another data
   directory. Delete nothing else.
4. Run `npx -y coagent8@0.8.4 setup`. Your registrations stay and now start
   0.8.4.

## Uninstalling

Use the Extensions view. On VS Code's next full start, CoAgent8 removes what it
added and you did not change: its entries in the CLIs' chats, its skills, its
runtime copies and private backups. Another VS Code installation, such as
Insiders, keeps its own entry. VS Code deletes the extension's storage with its
sessions and history.

Kept: `~/.coagent8/config.json`, your `coagent8.*` settings, CLI sign-ins and
histories, entries you wrote or edited, and the CLIs or vendor extensions
CoAgent8 installed: **Manage Coding CLIs** offers their removal again after a
reinstall. To remove CoAgent8 from a CLI's chat without uninstalling, use
**Remove CoAgent8 from Its Chat**.

## Troubleshooting

| Symptom | What to check |
| --- | --- |
| CoAgent8 is missing from the server list | VS Code 1.101+, a trusted folder on disk, and the extension enabled on the right local or remote host |
| The server cannot find Node.js | Run `node --version` on the extension host; set `coagent8.nodePath` to its absolute path |
| `CLI_NOT_FOUND` or `AUTH_REQUIRED` | Run **CoAgent8: Manage Coding CLIs** to install or sign in the reported CLI on the same machine as the server (on a remote host, use the CLI's own installer or `npx -y coagent8 status`), then run `doctor` again |
| `POLICY_DENIED` for a model | Read the reason in the error: the model is denied by a rule, you declined it, or it needs approval your chat cannot show; allow it in **Manage Model Approvals** or choose another model |
| `INPUT_LIMIT` from a review in a repository | Git refuses the folder, for example because another account owns it; the message names Git's reason |
| Tools look outdated after an update | Restart CoAgent8 in **MCP: List Servers** and start a new chat |
| A CLI's own chat does not see CoAgent8 | **Manage Coding CLIs** > the CLI > **Add CoAgent8 to Its Chat**, then **Restart Extensions** |
| Two CoAgent8 extensions | Remove the old development extensions `oktawianwybieralski.coagent8-mcp` and `oki-dev.coagent8-mcp`; this one is `okidev.coagent8-mcp` |

For a reproducible problem, ask your chat agent to use `doctor` and `issue`, then
check the generated report for private data before submitting it.

## Known limitations

- **Antigravity's own tools.** On Windows `agy` runs with CoAgent8's own profile
  (`~/.coagent8/agy-profile` as `USERPROFILE`), so it offers none of your agy
  MCP servers and plugins (an agy session from before this change cannot be
  continued; start a new one). On macOS and Linux `agy` still gives the other
  agent your agy MCP servers and plugins, which CoAgent8 cannot turn off;
  `doctor` lists them. A turn that starts another model turn in CoAgent8 has that nested call refused.
- **Antigravity's subagents.** An `agy` turn can start subagents and scheduled
  work of its own. A subagent can write files, also in a `consult` or `review`, does
  not count against `rootLimits.maxCalls` and is missing from the reported token usage,
  which does not say so. CoAgent8 does not show it; at most it warns that one could
  not start. Checked with agy 1.6.3 on Windows.
- **Antigravity readiness.** `agy` may report not ready in a cached check and
  still run a turn; `doctor` with `scope: "health"` rechecks readiness.
- **Leftover agy processes on Windows.** Cancelling an agy turn stops agy, but a
  process it started outside itself, such as one of its MCP servers, can keep
  running until it exits or the server stops.
- **Default model price.** A plain `consult` with no model and no price limit
  runs the backend's default model (still subject to your approval thresholds);
  pass `output_price_below` or a model to bound the price.
- **Approval forms.** Not every chat shows MCP forms; Codex, the Antigravity
  chat and Claude Code 2.1.317 in VS Code did not show all forms when measured.
  Allow expensive models in **Manage Model Approvals**, and set
  `"hostExecution": "accepted"` and `allowedChecks` in `config.json` when
  your chat cannot show those forms.
- **Host deadlines.** A chat host can stop a synchronous tool call before
  CoAgent8's own deadline. Without `mode: "sync"`, `consult`, `review` and
  `delegate` return a task handle once the agent runs, so such a deadline does
  not end the work.
- **Updating from 0.7.x.** Installing `0.8.0` over `0.7.x` migrates existing
  CLI chat registrations once to the stable runtime launcher
  (`~/.coagent8/runtime/current/index.cjs`), so VS Code may still ask to
  restart after the update (Restart > Update > Restart) one last time. Later
  updates need no CLI chat configuration update.
- **Restart Extensions** restarts every extension: VS Code has no way to restart
  only the vendor chat extensions.
- After **Install from VSIX**, VS Code's own notice "Please restart extensions to
  enable it" stays when you use **Restart Extensions** in the Extensions view instead
  of its button. It is then out of date: dismiss it.
- On a remote extension host (SSH, WSL) the CoAgent8 commands are not
  available; run `npx -y coagent8 status` (or `setup`, `repair`, `skills`,
  `cleanup`, or `coagent8 ...` when installed globally) in that machine's
  terminal. Virtual and untrusted workspaces are not supported.
- Icons, tool grouping and refreshing existing chats depend on the chat host.

## Updates, support and license

The extension and its bundled server carry the same version as the npm package
`coagent8`. Every release has a new number, so VS Code offers **Restart
Extensions** after an update. The **Changelog** tab shows the release history
of user-facing changes.

[Website](https://oki.dev) |
[Issues and questions](https://github.com/oktawianwybieralski/coagent8/issues) |
[Source](https://github.com/oktawianwybieralski/coagent8) |
[Documentation](https://github.com/oktawianwybieralski/coagent8#readme)

This checkout is licensed under **MIT**, including the project artwork. The
extension includes `LICENSE` and the notices of its bundled dependencies in
`dist/THIRD_PARTY_NOTICES.txt`; those dependencies retain their own licenses.
0.6.1 is the first release under the MIT License. Copies of published 0.6.0 and the withdrawn
npm version 1.0.0-beta.1 retain their GPL-3.0-only permissions. Previously
granted licenses are not revoked.

**Trademarks.** CoAgent8 and the CoAgent8 logo are trademarks of Oktawian
Wybieralski (oki.dev). The copyright licenses under which CoAgent8 is or was
distributed cover the software, documentation and artwork, including the logo
files, and this notice does not limit them. They do not grant rights to use the
name or logo as a trademark, for example to brand a modified version or another
distribution, or to suggest endorsement. Accurate references to CoAgent8, such
as naming it as the origin of a fork or describing compatibility, need no
permission.
