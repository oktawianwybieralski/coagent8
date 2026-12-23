# Instructions for an agent that CoAgent8 runs in this repository

This repository is CoAgent8, an MCP server that hands tasks to local coding
agents. You are such an agent: you work on CoAgent8's own source.

- Your task text is your assignment. The rules in `.agents/rules/` bind it: it may
  narrow them, never relax them.
- Before you change or judge files, read `AGENTS.md`, `.agents/project.md`, the
  core rules in `.agents/rules/core/` and each other rule in `.agents/rules/`
  whose `globs` match the paths you work on or whose `description` fits your task.
- No commit, push, pull request, issue, merge, tag or publication: the coordinator
  or the owner does these.
- Do not read, print or copy `.env` files, `~/.ssh`, `~/.npmrc` or the contents of
  `~/.coagent8/`. Do not change client registrations or running MCP servers.
- Test files (`*.test.js`) run only through `node tests/run.cjs`. Stop only
  processes you started.
- Keyboard characters only, English in every file, no AI attribution.
