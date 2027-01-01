# [M] Uniform main/stable back-sync workflow, opt-out, and preview gate

## Goal

Finish Quest's shared two-branch (`main` fast `gate` + `stable` thorough `release-gate`) contract across reusable GitHub Actions workflows and `quest-land`, building on the already-shipped schema (`packages/core/src/manifest.ts`), stock promotion + repo cut-builder hook (`.github/workflows/promote.yml` / `scripts/nightly/promote.ts:151-195`), and `stable` promotion landing (`packages/land/src/land-queue.ts:475-483`, `.github/actions/queue-run/picks.sh:13-16`):

- **Already shipped (baseline to preserve):**
  - `quest.toml` schema (`[repo].stable`, `"weekly"` tier, `release_gate = false`, deterministic Nix nightly caching).
  - Stock promotion & repo-provided cut builder (`quest-sync/main-to-stable -> stable`, `.github/workflows/promote.yml` `cut` and `preview` inputs, `scripts/nightly/promote.ts`): refreshed by a passing coalesced nightly using exact tip-tree equality (`main^{tree} == stable^{tree}`) and decisive trial merge (`git merge-tree --write-tree stable main` against `stable^{tree}`, never gated behind `git diff --quiet stable...main`), closing stale Promotion PRs when equal and requiring manual maintainer merge.
  - `quest-land` `stable` promotion landing (`packages/land/src/land-queue.ts:475-483`) and `.github/actions/queue-run/picks.sh:13-16` `base=stable` pick discovery.
- **Publishing contract (settled across all repositories):**
  - Every repository publishes from `stable` once a day plus on `workflow_dispatch`, batching fixes without cutting on every `stable` push (rejected 2026-12-04: publishing on every `stable` advance).
  - Libraries (`moq`, `rind`, `rust2`, `crabx`) use the two-step flow (`main -> stable` promotion with required version preview, then scheduled stock `release-plz` publish on `stable` — reusable workflow split into `/quest/m0/ci/shared-release-plz-publish.md`).
  - Services and apps (`moq.pro`, `hang.live`, `quest`, `studio`, `kixel.ai`) use the one-step `main -> stable` flow and deploy or tag from `stable` on the same daily schedule (plus manual dispatch for urgent fixes).
- **Promotion preview freshness check on `stable`'s queue:**
  - Verify that a Promotion PR in a versioned repository fails `stable`'s queue check whenever its preview names a different `stable` tip or latest published release than current reality (recomputing when `main`, `stable`, or the latest release changes, since merging the Promotion PR is the only human gate on a breaking release).
- **Back-sync (`quest-sync/stable-to-main -> main`) and per-repo opt-out (`#1266`):**
  - Enabled by default. When enabled and `stable` advances, check exact tip-tree equality (`stable^{tree} == main^{tree}`) and run the decisive trial merge (`git merge-tree --write-tree main stable` against `main^{tree}`, never gated behind `git diff --quiet main...stable` so submodule-only pointer updates are never skipped under `diff.ignoreSubmodules=all`): when merging either conflicts (work to resolve) or yields a tree different from `main^{tree}`, open or update a low-risk merge-commit PR from a dedicated bot-owned branch (`quest-sync/stable-to-main`, pinned to the `stable` commit rather than using protected `stable` as the PR head) so deterministic release repairs touch only the bot branch (and close any stale open back-sync PR when the trial merge equals `main^{tree}`).
  - Support a per-repository back-sync opt-out (`#1266`): when disabled, retire any stale bot back-sync PR and verify later `stable` pushes never reopen it.
- **Backports & legacy cleanup:**
  - Manual or bot cherry-picks from `main` target `stable` directly (verified by `stable`'s `release-gate` plus `cargo-semver-checks` / API diff denying breaking API changes; never auto-skip tests on `stable`).
  - Do not adopt signal-only `weekly` scheduled workflows in any repository while it still requires the legacy `kixel.quest release` check. Delete `RISK.md` `## Releases` once all repositories migrate off the retired `kixel.quest release` check.

Non-goals: re-implementing `promote.yml`'s `cut` input or `land-queue.ts`'s `[repo] stable` landing (already shipped), cutting over `kixel-ai/quest` itself (split into `/quest/m0/ci/quest-stable-release-cutover.md`), shipping the reusable Rust `release-plz` scheduled-publish workflow (split into `/quest/m0/ci/shared-release-plz-publish.md`, gated on the `rind` spike), per-repository rollout across downstream repositories, or retiring `moq-dev/moq`'s `version.json` `phase` lock before the `rind` spike completes.

## Plan

Decided 2026-12-01 (maintainer, `/quest-plan` of the release and nightly CI redesign, superseding 2026-11-30's scheduled-run `kixel.quest release` gate and closing [kixel-ai/quest#1154](https://github.com/kixel-ai/quest/pull/1154)):

- ✅ Every repository adopts `main` + `stable` (renamed from `release`), dropping [kixel-ai/quest#1154](https://github.com/kixel-ai/quest/pull/1154)'s `quest-release/<base>/` single-branch ref-prefix hack (rejected: `main`-only apps/CLIs or Rust-only libraries; keeping the branch name `release`).
- ✅ Two-step flow for libraries (`main -> stable` promotion, then daily `release-plz` publish on `stable`); one-step `main -> stable` for services and apps deploying/tagging daily from `stable` (rejected: publishing on every `stable` advance; single-PR `release-plz` wrapper).
- ✅ Every `main -> stable` promotion requires a manual maintainer merge (`main` is the dev/slop playground, including for `moq.pro`, and never auto-promotes) (rejected: auto-queuing `main -> stable` on a cron).
- ✅ Automated low-risk `stable -> main` merge PR from a bot-owned branch (`quest-sync/stable-to-main`, merge commit, deterministic release repair) syncs published versions and `CHANGELOG.md` back only on a non-empty tree diff; defer deciding on `moq-dev/moq`'s `version.json` `phase` lock until after [Spike main/stable on rind](/quest/m0/ci/spike-stable-release-plz.md) (rejected: keeping manual `--admin` `stable -> main` back-merges; using protected `stable` directly as the PR head; triggering on commit ancestry alone).

Decided 2026-12-03 (maintainer, `/quest-run`): ✅ Plan a per-repository back-sync opt-out alongside repo-built promotion candidates (`cut` already shipped in `promote.yml`). Keep back-sync on by default. When disabled, retire a stale bot back-sync PR and verify later `stable` pushes never reopen it with a release-only pin (rejected: close and keep a separate consumer publisher). [Shared cut contract](https://github.com/kixel-ai/quest/issues/1266)

Decided 2026-12-04 (maintainer, `/quest-plan` of scheduled releases; amended 2026-12-23 to daily cadence): ✅ Every repository publishes from `stable` at most once a day plus on `workflow_dispatch` (rejected: publishing on every `stable` advance; 6-hour schedule), and the Promotion PR body's version preview is required on versioned repositories.

Amended 2026-12-25 (maintainer, `/quest-plan` backlog pruning): ✅ retire `quest/m1/rust2-stable-releases.md` and close [#1296](https://github.com/kixel-ai/quest/issues/1296), and retire `quest/m1/red-suites.md` and close [#1489](https://github.com/kixel-ai/quest/issues/1489) (replan `stable`-queue refusal automation only once `stable` runs live).

Amended 2026-12-27 (maintainer, `/quest-plan` scope reset; see [2026-12-27-scope-reset-and-routing-config.md](/docs/decisions/2026-12-27-scope-reset-and-routing-config.md)): ✅ cancel custom fleet CI and run coalesced nightly verification, `main -> stable` promotion refreshes, and `stable` `release-gate` candidates on existing GitHub Actions workflows (`batch.yml`, `promote.yml`, `queue-build.yml`), superseding the 2026-12-25 fleet-CI amendment.

Amended 2027-01-01 (maintainer, `/quest-plan` backlog audit): ✅ split this monolithic `[L]` quest into three parallelizable quests so the remaining shared back-sync workflow, back-sync opt-out, and preview queue check (this `[M]` quest) and [Cut kixel-ai/quest releases over to main -> stable promotion](/quest/m0/ci/quest-stable-release-cutover.md) (`[S]`) can ship immediately without blocking on the 14-day-old `kixel-ai/rind` Rust `release-plz` spike (`#2198`), leaving only [Reusable release-plz scheduled publish workflow on stable](/quest/m0/ci/shared-release-plz-publish.md) (`[S]`) gated on that spike.

Implementation notes:

- Ship a reusable GitHub Actions workflow (and script) for opening/updating the low-risk `quest-sync/stable-to-main -> main` merge-commit PR whenever exact tip-tree equality fails and the decisive trial merge (`git merge-tree --write-tree main stable`, with no `git diff --quiet main...stable` precheck so submodule pointer bumps are never skipped under `diff.ignoreSubmodules=all`) conflicts or produces a tree different from `main^{tree}` (closing any stale open back-sync PR whenever the merged tree equals `main^{tree}`), honoring the per-repository back-sync opt-out (`#1266`). Restrict repairs to `quest-sync/stable-to-main`, never `stable` or `quest-sync/main-to-stable`.
- [Back-sync decision](https://github.com/kixel-ai/quest/pull/1978#issuecomment-7677219460) (2026-12-13): apply published version fields from the pinned release to the merged manifests, preserve unrelated edits on `main`, and insert each released `CHANGELOG.md` section once below unreleased notes. Regenerate lockfiles and derived hashes from that tree with the repository's pinned tools. Hand ambiguous edits, genuine code conflicts, or failed generation to `/quest-iterate` without pushing partial repairs.
- Enforce Promotion PR version-preview freshness on `stable`'s queue check so a stale preview (naming another `stable` tip or latest release) fails before landing.
- Before moving a release-gating nightly suite to weekly during rollout, verify its active release check ignores weekly workflows. [Retrospective](https://github.com/kixel-ai/quest/issues/1238)

Tests: tests for the Promotion PR preview freshness check (fails loudly when a required version preview cannot be computed; recomputes the preview when `stable`'s tip or the latest release changes at the same `main` SHA; queue check fails a Promotion PR whose preview names another tip or release); integration test against fake GitHub verifying a `quest-sync/main-to-stable -> stable` promotion passes when clean, honors the back-sync opt-out (retiring any stale back-sync PR and never reopening on later `stable` pushes), does NOT open a back-sync PR when `main` advanced to B while a promotion of A landed on `stable` (trial merge equals `B^{tree}`), DOES open a back-sync PR when `stable` updates only a submodule pointer even with `diff.ignoreSubmodules=all` configured, closes a stale Promotion PR when `main` reverts its promoted change and passes nightly (trial merge equals `stable^{tree}`), opens neither when tips match after a cherry-pick, opens a back-sync PR from `quest-sync/stable-to-main` (never `stable`) when merging `stable` into `main` changes `main`'s tree or conflicts, and verifies repeatable version, changelog, and lockfile repair only on `quest-sync/stable-to-main` (handing back `quest-sync/main-to-stable` conflicts for verification on `main`).

## Closes

- [#1266](https://github.com/kixel-ai/quest/issues/1266)

## Related

- [Spike main/stable promotion on rind](/quest/m0/ci/spike-stable-release-plz.md) - end-to-end Rust `release-plz` validation on `kixel-ai/rind`
- [Cut kixel-ai/quest releases over to main -> stable promotion](/quest/m0/ci/quest-stable-release-cutover.md) - cuts `kixel-ai/quest` itself onto `stable`
- [Reusable release-plz scheduled publish workflow on stable](/quest/m0/ci/shared-release-plz-publish.md) - library scheduled-publish workflow gated on the `rind` spike
- [Buildkite vs GitHub Actions spike](/docs/spikes/buildkite-vs-gha.md) - evaluated off-the-shelf Buildkite against staying on GitHub Actions (recommended staying on GHA)
