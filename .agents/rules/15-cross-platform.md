---
trigger: glob
globs: "src/**, extensions/**, native/**, tooling/**, tests/**, .github/workflows/**"
description: CI matrix, hidden Windows launches, process teardown, buffer bounds and the Node 24 build, for code, tests, native code and workflows
---

# P2: Cross-platform and CI matrix

CoAgent8 project rule. It adds requirements to the core rules in
[`core/`](core/) and never relaxes one. CoAgent8 runs on Windows, macOS and
Linux. Process teardown (section 2) is a safety invariant.

## 1. Supported CI Environment Matrix
Release acceptance requires all six jobs for the exact candidate; the configured
matrix is:
* **Operating Systems:** Ubuntu (`ubuntu-latest`), macOS (`macos-latest`), Windows (`windows-latest`).
* **Node.js Versions:** Node 24.x (LTS) and Node 26.x. The minimum supported
  version is 24.15.0 with SQLite 3.51.3 (`engines` in `package.json` and
  `src/execution/runtime/node-requirement.ts`); older releases are not
  supported. Building a checkout requires the same Node (or Node 26+).

---

## 2. Cross-Platform Runtime Rules

All test/helper launches on Windows must suppress visible windows, including
descendants launched through PowerShell `Start-Process` (`-WindowStyle Hidden`).
Hiding a parent with `windowsHide: true` is not enough for independently launched
descendants. Keep cancellation and awaited cleanup; do not trade teardown
guarantees for window suppression.

1. **No Shell Glob Assumptions:**
   - `tests/helpers/discovery.cjs` selects only `*.test.js` recursively under `tests/`, excluding fixtures, helpers, consumer tooling and artifacts. Both tests and coverage invoke `tests/run.cjs`, which passes each discovered path as an individual argument to tsx. Empty discovery fails. Never pass shell globs to Node's test runner.
   - **Hermetic test environment:** `tests/run.cjs` runs the whole suite in the environment from `tests/helpers/environment.cjs`: backend CLIs point to the fixtures, profile and configuration roots point to a disposable directory, inherited CoAgent8 path overrides (`coagent8_CONFIG` and the other `coagent8_` variables, #232) are dropped so a suite started by an agent cannot write the user's configuration or data, and `PATH` keeps only Node.js, Git and the operating system. Tests never start a real Claude, Codex or agy installation (which would load the user's MCP servers and shells, open windows and spend quota). `tests/environment.test.js` fails when the suite runs outside `tests/run.cjs` or a real CLI is reachable. A test that needs another CLI uses a fixture under `tests/fixtures/`. Outside a turn, tests run through `tests/run.cjs` so this hermetic environment protects the user's files; inside a turn, `turnEnvironment()` points CoAgent8 paths at a disposable directory (#248).
2. **Process Teardown (safety invariant):**
   - Terminate only what this process owns: a spawned `ChildProcess` through its
     handle (`proc.kill()`; on Windows `TerminateProcess` on the handle held since
     spawn) or, on POSIX, the process group created by spawning it detached
     (`process.kill(-proc.pid, 'SIGTERM')` followed by `SIGKILL`).
   - Never select a process by PID, `ParentProcessId`, creation-time heuristics or
     process name. Windows keeps stale parent PIDs and reuses PIDs, so a parent-PID
     match can name an unrelated user process. Do not use `taskkill /T`,
     `Stop-Process`, CIM/WMI snapshots or descendant polling.
   - Stop a protocol CLI gracefully first: interrupt its turn over its own
     protocol and close stdin on the terminal event, then force-stop the owned root
     after a bounded grace period. Claude Code turns disable background tasks
     (`CLAUDE_CODE_DISABLE_BACKGROUND_TASKS=1`, with `BASH_DEFAULT_TIMEOUT_MS=600000`
     and `BASH_MAX_TIMEOUT_MS` bounded by the remaining turn time, at least 10 minutes); if the CLI
     still stays alive after its prompt result, waiting is bounded by the turn
     deadline, after which the graceful interrupt and owned-tree stop terminate it.
   - A chain of Node processes ends with its root through libuv's
     `KILL_ON_JOB_CLOSE` job on Windows. The per-run job helper
     ([ARCHITECTURE](../../docs/ARCHITECTURE.md#windows-per-call-containment-windows-001))
     is the only acceptable way to extend ownership to other descendants; without it
     they remain the backend's responsibility.
   - After the root exits, stop waiting for inherited stdout/stderr after a bounded
     drain period instead of searching for the holder.
   - A CLI is started through `launch` in `src/execution/process.ts`, never with a
     `spawn` of its own: on POSIX it puts a guard into the CLI's process group, which
     ends that group when the server dies without its teardown
     ([ARCHITECTURE](../../docs/ARCHITECTURE.md#posix-server-death-186), with the limits
     and the setups that start without a guard).
     Windows fixture/live observations are snapshot-specific; do not infer crash cleanup
     from normal cancellation or from another platform's evidence.
   - Test teardown with owned fixture trees only, never by sweeping a live desktop.
3. **Memory Limits & Stream Safety:**
   - Always enforce strict `maxBufferBytes` (512 KiB in `runCommand`, 4 MiB in `runGit`) and `StringDecoder` to prevent split UTF-8 corruption and memory exhaustion.
4. **Node 24 Build Compatibility:**
   - The MCP server bundle (`dist/index.cjs`, shared by the npm package and the VSIX) is built
     with tsdown targeting Node 24. The VS Code extension entry (`extension.cjs`) stays on
     esbuild because it is not on the server start-up path. No polyfill or preload is required.
   - Runtime and build minimum are Node 24.15.0 (`engines`, `devEngines`): the tests start the
     server, which refuses anything older, and tsdown 0.23.5 declares
     `^22.18.0 || ^24.11.0 || >=26.0.0`. CI uses the latest 24.x and 26.x, which satisfy both.
   - The bundle carries no comments, including license comments. License notices of the
     bundled packages ship in `dist/THIRD_PARTY_NOTICES.txt`, generated from the modules that
     reach the bundle; the build fails if a bundled package has no license file.
   - The bundler was chosen on measured first-launch time on Windows with Microsoft Defender:
     identifier-mangled esbuild output was scanned about 4 times longer in the historical
     trial. Remeasure cold starts before changing bundler or minification options;
     [architecture](../../docs/ARCHITECTURE.md#code-documentation-and-package-evidence)
     owns the current package contract. Historical measurements remain in Git.
