# Security Policy

## Supported versions

Before 1.0.0, security fixes target the newest published preview. Older previews
are not maintained separately; users should upgrade to the newest release.
Development builds from untagged commits are not supported releases, but reports
about vulnerabilities in the current source are welcome.

Support for stable release lines will be documented here when they become
available. See the [release history](https://github.com/oktawianwybieralski/coagent8/releases)
for published versions.

## Reporting a vulnerability

Use GitHub's private [Report a vulnerability form](https://github.com/oktawianwybieralski/coagent8/security/advisories/new).
Reports are shared with the repository maintainers rather than posted publicly.
Do not disclose vulnerability details in public issues, pull requests or
discussions. Ordinary bugs and usage questions can use
[GitHub Issues](https://github.com/oktawianwybieralski/coagent8/issues).

Include, where available:

- The affected CoAgent8 version and installation method (npm or VS Code).
- Your operating system, Node.js version, backend and backend CLI version.
- A description of the impact and any access or configuration needed to trigger it.
- Minimal reproduction steps or a proof of concept using synthetic data.
- Relevant, manually checked logs with credentials, private code and personal
  information removed.

Do not attach full configuration files, session archives or real credentials.
Automatic redaction does not replace checking the material yourself.
If the private form is unavailable, open an issue requesting a private security
contact without including vulnerability details.

## Handling and coordinated disclosure

The maintainer will assess the report, request clarification where needed and
coordinate the fix and public disclosure with the reporter through the private
report. This project does not guarantee response or resolution deadlines.

Please agree on a disclosure date with the maintainer before publishing exploit
details. Reporter credit can be included with the reporter's consent. Accepted
vulnerabilities and available fixes can be announced through
[GitHub Security Advisories](https://github.com/oktawianwybieralski/coagent8/security/advisories)
and release notes.

## Scope and current limitations

CoAgent8 runs the user's installed and signed-in coding CLIs, and any
server-run `checks`, on the host computer with the user's account rights and
without a sandbox. Every role can read and change files, run commands and use
the network, and the underlying CLIs send prompts and workspace content to
their model providers. When the user turns on Context7 for Codex or Claude
Code, it is the turn's only MCP server, and the model's queries go to
context7.com unchecked. Neither `scope` on a delegated task nor the instruction
to `consult` and `review` to leave the workspace unchanged is enforced as a
write boundary.

Host execution consent, model and check approvals, nested-turn refusal,
replaced CoAgent8 path variables and per-CLI tool and MCP limits guard against
accidents and unintended runs. None is a boundary against a malicious agent: a
turn runs with the user's rights and can edit `config.json`, change its
environment or start programs directly.

Host execution is accepted once through an MCP approval form, which writes
`"hostExecution": "accepted"` to `config.json`, or by setting
`"hostExecution": "accepted"` in `config.json`. Either one records the consent
once. `COAGENT8_HOST_EXECUTION=accepted` holds only for the server process
started with it and is not recorded (see `src/execution/host-consent.ts`).
CoAgent8 accepts no host, model or check consent from a tool call's arguments.

Per-backend defaults differ for the user. Codex and Claude Code turns start
without the user's MCP servers; the only one they can get is the Context7 that
the user turns on. The user's hooks are always off in Codex and
Claude Code turns. In Claude Code, the only hooks that run are those of a
project the user listed under `projects` in `config.json`, taken from the
configured `ref` commit. Antigravity (`agy`) keeps its subagents; on Windows it
runs with CoAgent8's own agy profile, and a turn is refused when that profile has
an MCP server or plugin, while on macOS and Linux it also inherits the user's agy
MCP servers and plugins.

Relevant reports cover a safeguard above failing without tampering, for example
a turn or server check running without the required consent or approval, a
model running despite `governance.models.deny`, consent accepted from a tool
call, a nested turn not refused while its marker is set, or an MCP server
starting in a turn where CoAgent8 disables or refuses it. Other relevant
reports include unrequested access or disclosure across workspaces, disclosure
of credentials or private session data, and unsafe process or installation
behavior in CoAgent8. An agent changing files, running commands or editing
`config.json` with the user's rights is not by itself a security bypass. When
in doubt, submit a private report.

Process cleanup has documented platform limitations, and session and
asynchronous task records are stored locally even when history archives are
disabled. Review [Backends and execution](../README.md#backends-and-execution)
and [Known limitations](../README.md#known-limitations) before using sensitive
data.

For vulnerabilities solely in an upstream CLI or model provider, use that
vendor's security reporting channel. Report effects on CoAgent8's integration
here as well; uncertainty about the affected component should not prevent a
private report.
