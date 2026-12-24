---
name: dependency-update
description: Check the coagent8 repository for dependency updates, security advisories, new versions of the backend CLIs and agent-standards releases before work starts (core rule 02 update check), and carry out an update PR when one is due. Use at the start of a task or session, before a fix, when package.json, a lockfile, npm audit or a Dependabot alert is involved, and when the owner asks about updates.
---

# Update check and update PR

Commands are for the repository root of a checkout with `npm ci` done. The four
places with dependencies are the root, `tooling/documentation`, `tooling/vscode`
(npm) and `native/coagent8-job` (Cargo).

## 1. Check

```bash
git fetch origin && git log --oneline HEAD..origin/develop
npm outdated; npm --prefix tooling/documentation outdated; npm --prefix tooling/vscode outdated
(cd native/coagent8-job && cargo update --dry-run --verbose)
npm audit; npm --prefix tooling/documentation audit; npm --prefix tooling/vscode audit
gh api repos/oktawianwybieralski/coagent8/dependabot/alerts --jq '.[] | select(.state == "open") | .html_url'
gh pr list --search "author:app/dependabot"
git ls-remote --tags https://github.com/oktawianwybieralski/agent-standards.git
grep '"ref"' .agents/standards.lock.json
```

`npm outdated` exits 1 when something is outdated; that is a result, not a
failure. `cargo update --dry-run --verbose` changes nothing and also names a newer
version outside the declared range; without Rust installed report it as NOT_RUN. The versions of the backend CLIs come from CoAgent8 `doctor`
(`scope: "health"`); a newer CLI matters when its release notes touch the
protocol, flags or output an adapter reads.

Report in a few lines: what is newer, what in it touches our code, and the
recommendation. Core rule 02 says what waits for what.

What counts as due:

- a security fix, at once;
- an update inside the declared range;
- a new agent-standards release: read its CHANGELOG, run `sync` with the new tag
  and adapt the project rules it names.

An exact pin moves in an update PR after its release notes were read. A new major
is proposed to the owner in an issue of its own. Held on purpose:

- `@types/node` stays on the major of the lowest supported Node.js, and
  `@types/vscode` on the version of `engines.vscode`: newer types would accept an
  API that a supported version lacks;
- `tsdown` and `esbuild`: [rule 15](../../rules/15-cross-platform.md) asks for a
  new cold-start measurement before a bundler change;
- the TypeScript of `tooling/documentation`, which is pinned separately
  (ARCHITECTURE "Code documentation and package evidence").

## 2. Update PR

1. A worktree on `chore/deps-<what>` ([rule 14](../../rules/14-quality-gate.md#worktrees-and-local-files)).
   The coordinator does updates itself (`project.md` "Agent roles").
2. Read the release notes of every package that moves. Search the code, the issues
   and ARCHITECTURE for a workaround the new release makes obsolete. Record what
   you found on the issue as `Research:`
   ([rule 16](../../rules/16-repository-and-pull-requests.md#research-before-a-plan)).
3. Change the versions with npm (or `cargo update -p <crate>`), never by editing a
   lockfile. Keep unrelated packages where they are.
4. Run the checks of the scope "Dependencies, build, package contents or entry
   points" in [rule 14](../../rules/14-quality-gate.md#additional-scopes).
5. Title `chore(deps): ...` or `build(deps): ...`; the body names the release notes
   read. A Dependabot pull request is a start, not a finished update: it gets the
   same reading, checks and review.
