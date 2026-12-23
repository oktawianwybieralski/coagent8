---
trigger: model_decision
description: Read before anything that concerns GitHub rulesets, required checks, Pages, trusted publishing of npm, the VS Code Marketplace, Open VSX or the MCP Registry, a renamed CI job, or a history rewrite
---

# P0: Repository settings and history recovery

CoAgent8 project rule. It adds the settings of this repository to
[core rule 02](core/02-git-workflow.md) and never relaxes it. The owner changes
the settings; an agent proposes.

## Repository settings

The owner maintains three branch and tag rulesets with no bypass actors except
the tag-creation rule:

| Ruleset | Targets | Rules |
| --- | --- | --- |
| `develop` | `refs/heads/develop` | PR required; squash only; linear history; required checks below, up to date; conversation resolution; signed commits; no deletion; no force push |
| `release lines` | `refs/heads/*.*.x` | PR required; squash only; linear history; required checks below, up to date; conversation resolution; signed commits; no deletion; no force push |
| `release tags` | `refs/tags/v*` | No update, deletion or force push (immutable); creation restricted to maintainers |

* **Required checks** are the six CI jobs, exactly as `ci.yml` names them:
  `Test on {ubuntu-latest, macos-latest, windows-latest} (Node {24.x, 26.x})`.
  When the CI matrix changes, the ruleset changes in the same PR's follow-up;
  a required check that no job reports blocks every merge. The job
  `Decide whether the tests run` is not a required check: a PR skips it, and GitHub
  counts a skipped job as passed.
* `develop` is the default branch. GitHub signs every squash commit it creates
  (the "Verified" badge), which satisfies the signed-commit rule; a locally made,
  unsigned commit can never reach a protected branch.
* **GitHub Pages:** source "GitHub Actions"; the `github-pages` environment allows
  deployments from tags `v*` (a release event runs on the tag) and from
  `develop` (manual runs). Site: https://oktawianwybieralski.github.io/coagent8/.
* **npm trusted publishing** (RELEASE-001b): on npmjs.com the package `coagent8`
  trusts publisher repository `oktawianwybieralski/coagent8`, workflow
  `npm-publish.yml`, no environment. Owner decision 2026-12-04 (supersedes
  2026-10-19): enable both **Allow npm publish** and **Allow npm dist-tag**.
  The user field is `oktawianwybieralski`, repository `coagent8`; enter only the
  workflow filename. An unvalidated configuration expires after approximately 48
  hours, so the owner creates it on release day immediately before publishing the
  verified draft, which is the publication approval. OIDC `npm dist-tag`
  requires npm >=11.21.0 (Node 24 bundles 11.19, so `npm-publish.yml` installs
  `npm@^11.21.0` first).
  The repository variable `NPM_TRUSTED_PUBLISHING` is `true` and the package
  disallows token publishing. Without the variable the publish job is skipped.
  The owner removes the unused GitHub `npm` environment; `github-pages` stays
  for `docs.yml`. No npm environment or npmjs.com 2FA approval is required.
* **0.7.0 scope** (owner decision 2026-10-19): WSL acceptance (roadmap 2.18)
  and Open VSX (5.5, `PROPOSALS-001b`) move to `0.8.0`. The Open VSX namespace
  `okidev` is created; the [ownership request](https://github.com/EclipseFdn/open-vsx.org/issues/14422)
  is recorded, with no Open VSX publication work for `0.7.0`.
* **Marketplace trusted publishing** (owner decision 2026-11-30, which replaces
  the manual upload of 2026-10-19): the `okidev` publisher has a Trusted
  Publishing policy for repository `oktawianwybieralski/coagent8`, workflow
  `marketplace-publish.yml`, no environment. The workflow publishes with
  `vsce publish --oidc`; no token, secret or repository variable is needed.
  Publishing the GitHub Release is the approval.
* **Open VSX trusted publishing** (owner, 2026-11-30): the extension
  `okidev.coagent8-mcp` trusts repository `oktawianwybieralski/coagent8`,
  workflow `openvsx-publish.yml`, no environment. No token or repository
  variable is needed. Open VSX accepts trusted publishing only for an extension
  with an active version; while none is active, one publish with a token
  (`ovsx publish --pat`) comes first.
* **MCP Registry**: `mcp-registry-publish.yml` logs in with GitHub OIDC, which
  owns the namespace `io.github.oktawianwybieralski/*` for this repository; no
  secret is needed. `package.json` `mcpName` must equal `server.json` `name`.
* No protection, required check or review gate may be disabled or bypassed
  outside the recovery procedure below.

## History recovery (emergency exception)

* [Core rule 02](core/02-git-workflow.md#branches) forbids force pushes to `develop`,
  a release line and tags, and this rule does not relax it. Only the owner's
  explicit instruction for one incident, which precedes the core rules
  ([AGENTS.md](../../AGENTS.md)), can order a history rewrite; an agent never
  proposes one as routine cleanup or performs one without that instruction.
* The owner's instruction for a recovery must identify:
  - The exact affected refs and expected old object IDs.
  - The consolidated replacement tree SHA.
  - Complete local validation evidence.
  - An offline backup bundle (`git bundle create coagent8-backup.bundle --all`).
* The recovery must use explicit atomic force-with-lease:
  ```bash
  git push --atomic --force-with-lease=refs/heads/<branch>:<old_sha> --force-with-lease=refs/tags/<tag>:<old_tag_obj> origin <new_sha>:refs/heads/<branch> refs/tags/<tag>:refs/tags/<tag>
  ```
* Immediately verify that discarded commit SHAs are absent from the branch lineage (`git merge-base --is-ancestor <bad_sha> origin/<branch>` returns exit code 1).
* Restore branch protections and revoke temporary bypass permissions immediately following recovery.
