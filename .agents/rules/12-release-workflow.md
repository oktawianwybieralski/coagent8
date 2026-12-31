---
title: Release workflow
trigger: model_decision
description: Read before a version change, a release or release candidate, a tag, release notes, npm or marketplace publication, a changelog check or edit, and before a push or a pull request title (the changelog check of section 6)
---

# P0: Versioning, release process and changelog

CoAgent8 project rule. It adds versioning, releases and the changelog to
[core rule 02](core/02-git-workflow.md) and never relaxes it. Branches, commits,
pull requests and issues are in [rule 16](16-repository-and-pull-requests.md); the
repository settings and the history recovery are in
[rule 17](17-repository-settings.md). Sections 4 to 6 keep the numbers they had
when this file held all of it.

## Who does what

These rows add to the [core table](core/02-git-workflow.md#who-does-what):

| Action | Agent | Owner |
| --- | --- | --- |
| Changelog check before a push or PR (section 6) | Yes | Yes |
| Create a release line, push a tag | Never | Yes |
| Verify a draft release, edit its notes | Yes | Yes |
| Publish a GitHub Release, change npm dist-tags (including `latest` via `npm-publish.yml` `workflow_dispatch`), deprecate on npm | Never | Yes |
| Run a publish workflow by hand for a published GitHub Release (`workflow_dispatch`; never the `npm-publish.yml` dist-tag dispatch) | Yes | Yes |

An agent prepares release PRs, release notes and evidence (section 5) and
stops there. Owner decision 2026-11-30: every channel that can be automated is
published by a workflow when the GitHub Release is published (npm, the VS Code
Marketplace, Open VSX and the official MCP Registry); publishing the release is
the approval for all of them, and an agent may re-run a publish workflow for an
already published release.

## 4. Versioning

* Versions follow SemVer 2.0.0 **without pre-release identifiers** (owner
  decision 2026-10-11, REPO-003). The npm package, the VS Code extension and the
  Git tag carry the same numeric `X.Y.Z`, with no mapping between them. VS Code
  accepts only a numeric extension version and offers Restart Extensions after an
  update only when that number changes; the Marketplace refuses a repeated
  version. `tooling/scripts/build-vscode.cjs` refuses any other version.
* **A preview is every version below 1.0.0.** Each preview, beta or release
  candidate, raises the minor: `0.5.0` is skipped (the withdrawn npm name
  placeholder `1.0.0-beta.1` held it), then `0.6.0` (the first release,
  prepared as 1.0.0-beta.2), `0.7.0`, `0.8.0`, `0.9.0` and `0.10.0`, the first
  release candidate (owner decision 2026-12-23). A release of a preview that only fixes it raises the
  patch instead (owner decision 2026-10-11): `0.6.1`, `0.6.2`; it ships as a
  preview like its minor. The final release is `1.0.0`. A preview ships in the
  normal channels: a normal GitHub Release and a Marketplace release without the
  pre-release flag (owner decision 2026-10-13, RELEASE-001c); npm channels follow
  the table below. How a version after 1.0.0 is previewed is an owner decision
  before the first such preview.
* **Beta**: feature-incomplete or not fully hardened; distributed to invited
  testers as a preview. **Release candidate**: scope frozen on the line; only
  release-blocking fixes. The roadmap's
  [release acceptance](../../docs/ROADMAP.md#release-acceptance) defines each
  stage's entry gate.
* The version is changed only in a release PR (section 5), consistently in
  `package.json`, `package-lock.json`, `plugin.json`, `extensions/vscode/package.json`,
  `server.json` (its `version` and `packages[0].version`) and `CHANGELOG.md`. Runtime constants read it from `package.json`.
* A build from an untagged commit is a development build and is never distributed,
  even though it carries the last version string.
* Published versions are immutable. A correction is always a new version number;
  a tag is never moved, deleted or reused (the tag rulesets enforce it).

### npm distribution channels

| npm dist-tag | Holds | Install |
| --- | --- | --- |
| `latest` | Every release, published directly | `npm install coagent8` |
| `next` | Follows `latest` so existing `@next` registrations keep working | `npm install coagent8@next` |

* Owner decision 2026-12-04 (supersedes the separate `next` channel of
  2026-10-19): every release is published directly to `latest` by
  `npm-publish.yml` (`npm publish <verified tarball> --tag latest` through
  trusted publishing with provenance), and `npm-publish.yml` immediately moves
  `next` to that same version (`npm dist-tag add coagent8@X.Y.Z next`).
  Publishing the verified GitHub Release draft is the owner's approval; there is
  no staging or npmjs.com 2FA approval. Manual dist-tag changes run through the
  `npm-publish.yml` `workflow_dispatch` trigger (with `version` and `tag`); an
  agent never dispatches it.
* The `beta` dist-tag is retired (removed with 0.6.0).

## 5. Release Process

A release is a tag on a commit that already passed every check. Nothing is
built, fixed or edited after the tag; a defect found later ships in the next
version (section 4: a fix-only release raises the patch, `0.6.1`). The owner
performs every step marked (owner); an agent prepares the rest and stops there.

On the normal path publication is automated (RELEASE-001) and the owner only
decides. The owner merges
the release PR and pushes the tag; `release.yml` builds and verifies a draft. The
owner creates the npm trusted publisher immediately before publishing the draft
([rule 17](17-repository-settings.md#repository-settings)), which starts `npm-publish.yml` (publishes the npm tarball directly to
`latest` and moves `next` to it, owner decision 2026-12-04) and
`marketplace-publish.yml` (publishes the VSIX). The owner then runs
**Verify published**. Nothing is built or uploaded by hand on this path;
the hand steps in 22 and 23 are fallbacks for a workflow that is off or failed.

Owner decision 2026-11-30 (supersedes the manual Marketplace upload of
2026-10-19): every channel is published by its workflow through trusted
publishing; the owner uploads by hand only when a workflow fails.

The **target** is the branch that carries the tag ([rule 16](16-repository-and-pull-requests.md#branches)): `develop` for
betas and their patches; `X.Y.x` for release candidates, `X.Y.0` and later
patches. Before the first release candidate the owner creates `X.Y.x` from
`develop`. Every step below uses that target; `<repo>` is
`oktawianwybieralski/coagent8` unless a step names another.

### Between releases: every coherent result is one pull request

1. A worktree on a topic branch from `origin/<target>`
   ([rule 14](14-quality-gate.md#worktrees-and-local-files)), one concern per
   branch ([rule 16](16-repository-and-pull-requests.md#branches)); a fix a line
   also needs lands on `develop` first and is backported.
2. Before pushing: the local checks of the change's scope
   ([rule 14](14-quality-gate.md)), `npm run changelog:check` (section 6) and an independent CoAgent8 review of the branch with `VERDICT: READY`
   ([rule 13](13-review.md)).
3. Open the PR into the target ([rule 16](16-repository-and-pull-requests.md#pull-requests)). It merges when the six CI jobs are
   green on its head and no P1/P2 finding is open; squash, and the repository
   deletes the merged branch.
4. After each merge CI runs on the target ([rule 14](14-quality-gate.md#ci)); a red run is repaired first
   ([rule 16](16-repository-and-pull-requests.md#red-develop)).
5. A PR that meets the `Acceptance criteria` of a planned issue closes it.

### Phase A - prepare and accept the release candidate (agent may prepare)

6. **Scope.** The milestone names the issues of the version. Preparation starts
   when all of them are closed, except those that only the candidate or the
   release can close (candidate acceptance, release review, release-day steps), CI is green on the target's head, no P0/P1 issue
   is open, and README, extension README and known limitations describe the
   merged behavior.
7. **Release branch.** `release/vX.Y.Z` from `origin/<target>`, in its worktree
   ([rule 14](14-quality-gate.md#worktrees-and-local-files)), with one
   commit `chore(release): vX.Y.Z` that only:
   * sets the version with `npm version X.Y.Z --no-git-tag-version` (it updates
     `package.json` and `package-lock.json`) and in `plugin.json`,
     `extensions/vscode/package.json` and both versions in `server.json`; `git grep -n "<previous version>"` then
     finds no other manifest still carrying the old number;
   * regenerates `CHANGELOG.md` with `npm run changelog -- --tag vX.Y.Z`;
   * writes the release notes into the PR description (step 9).

   Every later regeneration on this branch also passes `--tag vX.Y.Z`; plain
   `npm run changelog` would turn the version heading back into Unreleased.
8. **Local checks on that commit:** the full local gate
   ([rule 14](14-quality-gate.md#full-release-gate)) with platform, Node,
   commit, tree and tarball digest recorded.
9. **Release notes** in English for testers, written in the release PR's
   description between the lines `<!-- release-notes -->` and
   `<!-- /release-notes -->` and reviewed with the PR: what CoAgent8 is,
   install, what changed in plain words, known limitations, upgrade notes. No
   internal card IDs or process notes. `npm run release-notes -- --tag vX.Y.Z`
   previews the generated part; `release.yml` reads the notes from the PR of the
   tagged commit, puts them above that part and fails without them (`RELEASE-001e`).
10. Run `npm run changelog -- --tag vX.Y.Z` once more (it must leave the file
    unchanged), push the branch and open the PR `chore(release): vX.Y.Z` into
    the target, with the evidence. Its six CI jobs must be green; they
    build the release candidate's VSIX and tarball with the new version.
11. **Native acceptance of the candidate.** Download the VSIX and the tarball
    from the PR head's CI run (`gh run download <run> --repo <repo>
    -n evidence-<os>-node-24.x -D <empty folder>`) and run the stage's native
    acceptance (roadmap) with them: an isolated VS Code instance
    (`--user-data-dir`, `--extensions-dir`) and a clean npm folder, at least
    `doctor` with `scope: "health"`, `consult` and `review` on each backend. A
    finding is fixed by its own PR into the target (step 1); then rebase the
    release branch, regenerate the changelog and repeat from step 8.
12. **Release tooling.** There is no rehearsal in a separate repository, also
    when `.github/workflows/`, `package.json`, `package-lock.json` or `tooling/`
    changed (owner decision 2026-12-23): Phase D verifies the draft built from the
    tag before anything is published. CI exercises `npm publish --dry-run` on every
    PR; it does not verify OIDC credentials. A re-run uses the workflow at the tag;
    a failed publishing job can use the verified-file fallback (step 22). A tag is
    never replaced.
13. **Independent review** of `<previous tag>...release/vX.Y.Z`, bound to the
    base, candidate, tree and tarball hashes ([rule 13](13-review.md)).

### Phase B - merge and tag (owner)

14. Squash-merge the release PR. Replace the default squash body (the whole PR
    description) with two or three lines on what the version brings; the title
    stays `chore(release): vX.Y.Z (#N)`. An agent may merge only on the owner's
    explicit instruction for that PR.
15. Verify before tagging: `origin/<target>` is the squash commit, its tree
    equals the release PR head's tree (`git rev-parse <sha>^{tree}`), GitHub
    shows it Verified, and CI on the target is green on it.
16. Tag that exact commit and push only the tag (owner; the tag is immutable):
    ```bash
    git fetch origin
    git tag -a vX.Y.Z <verified-sha> -m "CoAgent8 vX.Y.Z"
    git push origin vX.Y.Z
    ```

### Phase C - build (release workflow)

17. The tag starts `.github/workflows/release.yml`: it checks that the tag is a
    numeric annotated `vX.Y.Z` on `develop` or an `X.Y.x` line matching
    `package.json`, runs the full gate on Ubuntu with Node 24, packs and
    smoke-tests the exact tarball, packages the VSIX, writes `SHA256SUMS`, signs
    build provenance for both, composes the notes (`tooling/scripts/release-notes.cjs`:
    the step 9 notes, the git-cliff changelog with `--current` and root commits
    skipped, the artifacts) and creates a **draft** normal release. It never
    publishes anything. A failure here is fixed by a new patch version; the tag
    stays.

### Phase D - verify the draft (agent may run, owner decides)

18. Download and verify in one empty folder:
    ```bash
    gh release download vX.Y.Z --repo <repo> -D <empty folder>
    cd <empty folder>
    sha256sum --check --ignore-missing SHA256SUMS
    gh attestation verify coagent8-X.Y.Z.tgz --repo <repo>
    gh attestation verify coagent8-mcp-X.Y.Z.vsix --repo <repo>
    ```
    Check the version inside both files and that the VSIX carries no pre-release
    flag.
19. Install the downloaded VSIX in an isolated VS Code instance and the
    downloaded tarball in a clean npm folder, confirm the installed extension
    files equal the VSIX (VS Code adds only `__metadata` to `package.json`), and
    repeat `doctor` with `scope: "health"` and one `consult` through each.
20. Read the draft's notes: the reviewed header from step 9, then the generated
    Full Changelog, Contributors, Compare and Artifacts sections. Nothing is
    replaced by hand; a wrong header is fixed in the next version.

### Phase E - publish (owner, in this order, from the Phase D folder)

21. On release day, immediately before publishing the verified draft, create
    the npm trusted publisher with the fields and permissions in [rule 17](17-repository-settings.md#repository-settings).
    An unvalidated configuration expires after approximately 48 hours (owner
    decision 2026-10-19). Publish the draft as a normal release: this is the
    approval for every publishing workflow. This deploys the documentation site
    (`docs.yml`) and starts `npm-publish.yml`, `marketplace-publish.yml`,
    `openvsx-publish.yml` and `mcp-registry-publish.yml`. Each of the last three
    also runs by hand with a `tag` input, for a release published before it
    existed or a failed run.
22. npm: `npm-publish.yml` verifies the release tarball's checksum and provenance,
    publishes that exact file directly to `latest` through trusted publishing
    with provenance (section 4, owner decision 2026-12-04), and moves `next` to
    it, with no staging or npmjs.com 2FA approval. Manual dist-tag adjustments
    run through `npm-publish.yml` (`workflow_dispatch` with `version` and `tag`)
    on the owner's decision; an agent never dispatches it.
    If the workflow is unavailable, the owner's authenticated fallback publishes
    the verified file by hand: `npm publish ./coagent8-X.Y.Z.tgz --tag latest`
    and `npm dist-tag add coagent8@X.Y.Z next`.
    This fallback does not establish trusted-publishing provenance. npm never
    accepts the same version twice.
23. Marketplace: publishing the release also starts `marketplace-publish.yml`,
    which verifies the release VSIX's checksum, provenance, version and normal
    channel and publishes that exact file under `okidev` (`RELEASE-001d`). Without
    it ([rule 17](17-repository-settings.md#repository-settings)), publish the verified file by hand:
    `npx @vscode/vsce@4.0.0 publish --packagePath ./coagent8-mcp-X.Y.Z.vsix`.
    Open VSX: `openvsx-publish.yml` runs the same checks and publishes that
    exact VSIX through trusted publishing ([rule 17](17-repository-settings.md#repository-settings)). MCP Registry:
    `mcp-registry-publish.yml` waits until npm serves the version, then
    publishes `server.json` with `mcp-publisher` through GitHub OIDC.
    Once the npm and Marketplace jobs finish, run the **Verify published** workflow
    with the tag (`RELEASE-001f`): npm `dist.shasum`, `dist.integrity`, `latest` and `next`, and
    the Marketplace VSIX, must equal the release files. Locally:
    `node tooling/scripts/verify-published.cjs --tag vX.Y.Z --dir <Phase D folder>`.
24. Announce the release to testers with the GitHub Release link.

### After the release

25. Confirm on the target: CI green and `git diff --exit-code vX.Y.Z --
    CHANGELOG.md` reports no change (read-only; never regenerate the file
    here). Record the release evidence in the release PR, mark the version
    done in the roadmap, close its milestone and the issues it fixed.

Any change to the release branch after step 13 repeats steps 8 to 13 for the new
head. A pushed tag is never moved, deleted or reused.

### Final release and end of support

* The final `X.Y.0` follows the same phases on `X.Y.x`, with the additional
  readiness gate: the roadmap's RC stage accepted with no open P0/P1 issue; six CI
  jobs and the full local gate on a clean checkout; soak verification of the
  exact artifact (concurrent sessions, process cancellation, EOF teardown, lock
  contention, restart recovery, history pagination, bounded cache/memory); and
  an independent review of the complete release diff against the previous
  release tag, bound to base, candidate, tree and artifact hashes, with
  `COVERAGE: COMPLETE`, `VERDICT: READY` and no unresolved P1/P2 finding.
* A line is supported until the owner announces its end; its branch then stays
  read-only (no deletion; the ruleset forbids it).

## 6. Changelog

* `CHANGELOG.md` at the repository root is generated from the Conventional
  Commits history by git-cliff (`tooling/changelog/cliff.toml`, `npm run changelog`), with one
  section per released version (`## vX.Y.Z - (YYYY-MM-DD)`), newest first.
  The layout below is an owner decision of 2026-10-13.
* Nobody edits it by hand; the Reviewer rejects a manual edit. It is
  regenerated only in a release PR, with `--tag` (section 5, owner decision
  2026-10-14). One exception (owner decision 2026-10-31): the adoption of the
  agent standards moved this rule file, so `STANDARDS-001a` committed the
  output of `git-cliff --config tooling/changelog/cliff.toml v0.6.0..v0.7.0`, which changes only
  the header link. Between releases it lists the released versions only; topic
  branches never run `npm run changelog` and never commit `CHANGELOG.md`.
* Each section is a nested list: area (commit scope; "General" without one),
  then type, then entries, newest first. Each entry is
  `#PR: description (by @author)`, linked to the PR and the author's GitHub
  account. The PR number comes from the `(#N)` suffix of the squash subject and
  the account from GitHub's no-reply author address; another address gives no
  author.
* Why only at release: generated on a topic branch, the file lists that
  branch's commits, which the squash removes, and cannot list the PR itself,
  whose `(#N)` squash commit does not exist yet. On the release branch every
  change since the previous tag is a squash commit, so each entry is a PR.
* Each branch generates its own file: on `develop` the versions tagged on
  `develop` (betas), on a line the versions tagged on that line. Before the
  first line exists (the first release candidate), the owner decides how
  `develop` lists the line's releases; until then every release is tagged on
  `develop`.
* The detailed entries of 0.6.0 (prepared as 1.0.0-beta.2) come from the
  commits of PR #3, squash-merged as one commit (REPO-002); GitHub keeps them as
  `refs/pull/3/head`. They are generated from those commits, never written by
  hand, named by their commit, and kept as a fixed section, the oldest entry at
  the end of the file (`tooling/changelog/cliff.toml` footer, which names the command); generation
  after it starts at tag `v0.6.0`.
* Types, in this order: Breaking change (`!` or `BREAKING CHANGE`), New feature
  (`feat`), Improvement (`perf`), Bug fix (`fix`), Refactoring (`refactor`),
  Removal (`revert`). `docs`, `chore`, `test`, `ci`, `build` and `style` are
  omitted unless breaking. A breaking commit is listed under Breaking change of
  its area only, not again under its type.
* A subject that is not a Conventional Commit (for example GitHub's default
  `Revert "..."` title) fails the generation (`require_conventional`) instead of
  silently losing its entry.
* GitHub release notes are generated by `npm run release-notes`
  (`tooling/changelog/release-notes.toml`).
  - Under a "Full Changelog" heading, a collapsed list has the layout of a
    `CHANGELOG.md` section: area, then type (Breaking change first), then
    `#PR: description (by @author)`. GitHub links `#N` and `@user` there.
  - Contributors and a Compare link to the previous tag follow the list.
  - Known issues, security notes and artifact digests are added by hand; they do
    not derive from commits.
* Give each PR a title describing its coherent result so that its entry is
  precise; implementation subtasks belong in the body and checklist.

### Checks before every push and pull request

The agent does this itself, without being asked.

1. **Before every `git push` of a topic branch**, run `npm run changelog:check`.
   It writes no file and fails when any commit since `v0.6.0` is not a
   Conventional Commit. A failure blocks the push: reword the offending commit;
   never push past it. Do not run `npm run changelog` and do not commit
   `CHANGELOG.md` on a topic branch.
2. **Before `gh pr create` and before every PR title change**, run
   `npm run changelog:check -- --with-commit "<PR title>"`. It writes no file.
   * The title appears as a `pending` entry. It must sit in the right group and
     describe the change for users.
   * A non-zero exit means the title is not a Conventional Commit. (git-cliff
     2.14.2 reports this case with a panic, exit code 101.)
   * A breaking change needs `!` in the title or a `BREAKING CHANGE:` footer in
     the squash message. A `!` on a branch commit alone is lost in the squash.
   * Copy the `pending` entry into the PR description ([rule 16](16-repository-and-pull-requests.md#pull-requests)).
3. **On a release branch** (section 5), regenerate with
   `npm run changelog -- --tag vX.Y.Z` before every push and keep the file in
   the release commit. A merge conflict in `CHANGELOG.md` there is never
   resolved by hand: take either side and regenerate.
4. Report the results in the PR **Verification** section as PASS or FAIL.
