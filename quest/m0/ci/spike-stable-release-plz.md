# [M] Spike main/stable promotion, stock release-plz on stable, backports, and back-sync on rind

## Goal

Validate the uniform `main` + `stable` promotion, backport, and stock `release-plz` release workflow end-to-end on `kixel-ai/rind` before rolling it out across all 8 repositories:

1. A passing coalesced nightly on `main` refreshes one open `main -> stable` Promotion PR with zero version bumps, whose body previews each crate's next version with breaking bumps marked (always requiring manual maintainer merge and hitting the remote task cache on `stable`'s merge queue).
2. A scheduled publish on `stable` (every 6 hours plus `workflow_dispatch`) runs stock upstream `release-plz` with warm `mbx` and no Release PR: it pushes `release-plz update`'s bump commit directly to `stable` through the release App's bypass and publishes, breaking bumps included, without re-running the release matrix `stable` already passed.
3. A manual cherry-pick backport onto `stable` ships a patch past breaking `main` slop, with `cargo-semver-checks` denying accidental API breaks.
4. An automated low-risk `stable -> main` merge PR (from a bot-owned `quest-sync/stable-to-main` branch pinned to `stable`, merge commit, triggered only on a non-empty tree diff so empty merge-commit loops cannot occur, with deterministic release repairs only on that bot branch) syncs published versions and `CHANGELOG.md` back to `main`.

Measure warm `release-plz` duration, `main -> stable` task-cache hit rate, scheduled publish duration, and back-sync conflict behavior, and record findings to unblock the fleet rollout and settle whether `moq-dev/moq` retires its `version.json` `phase` lock.

Non-goals: rolling out `stable` branches across the other 7 repositories or modifying `moq-dev/moq`'s `version.json` `phase` lock inside this spike.

## Plan

Decided 2026-12-01 (maintainer, `/quest-plan` of the release and nightly CI redesign):

- ✅ Validate the two-step library model on `kixel-ai/rind` (`main -> stable` refreshed by green nightly with zero version bumps and manual merge, then stock upstream `release-plz` on `stable` via scheduled direct publish per the 2026-12-04 decision below, plus automated `stable -> main` merge PR) before rolling out across all 8 repositories (rejected: custom `release-plz update` single-PR wrapper everywhere; skipping the spike and rewriting all 8 repos upfront; single-branch `quest-release/` classification from closed [kixel-ai/quest#1154](https://github.com/kixel-ai/quest/pull/1154)).
- ✅ Every `main -> stable` promotion requires a manual maintainer merge; `main` is the dev/slop playground and never auto-promotes.
- ✅ Automated low-risk `stable -> main` merge PR (merge commit, never squashed) with deterministic back-sync replaces manual `--admin` back-merges (rejected: manual `stable -> main` merges before every cut).

Decided 2026-12-04 (maintainer, `/quest-plan` of scheduled releases; see [the shared contract](/quest/m0/ci/release-check-target.md)): ✅ a scheduled direct publish every 6 hours, breaking bumps included, replaces the `release-plz` Release PR and its bump-only fast path, and the Promotion PR's version preview is required (rejected: a gated Release PR for breaking bumps; publishing on every `stable` advance).

Implementation notes:

- In `kixel-ai/rind` (in coordination with `dotfiles`'s `stable` branch ruleset):
  - Create `stable` from the latest released commit and configure `stable`'s merge queue to run `release-gate` on every candidate.
  - Run the scheduled publish on `stable` with warm shared `mbx` (`mbx-public`, moving from B2 to R2 under [#2144](https://github.com/kixel-ai/quest/issues/2144)) and pinned `CARGO_TARGET_DIR` (never on `main` pushes), admitting the release App as `stable`'s only bypass actor (a `repo-settings` change), and drop rind's `release_always = false`, which would skip a bump that did not come from a Release PR.
  - Wire the green coalesced nightly on `main` to check exact tip-tree equality (`main^{tree} == stable^{tree}`) and run the decisive trial merge (`git merge-tree --write-tree stable main` against `stable^{tree}`, with no `git diff --quiet` precheck): if it conflicts or differs, advance `quest-sync/main-to-stable` to the verified green SHA and ensure one `quest-sync/main-to-stable -> stable` Promotion PR is open (with a required `release-plz` dry-run version preview in the PR body, breaking bumps marked, without committing bumps); otherwise close any stale open Promotion PR from an earlier SHA.
  - Wire a workflow on every push to `stable`, App bypass pushes included, to check exact tip-tree equality (`stable^{tree} == main^{tree}`) and run the decisive trial merge (`git merge-tree --write-tree main stable` against `main^{tree}`, with no `git diff --quiet` precheck so submodule bumps are never skipped): open/update a low-risk `quest-sync/stable-to-main -> main` merge-commit PR if it conflicts or differs, or close any stale open back-sync PR otherwise.
  - Exercise the [back-sync decision](https://github.com/kixel-ai/quest/pull/1978#issuecomment-7677219460) on the bot branch. Carry published crate versions into merged manifests, keep unreleased notes and add each released `CHANGELOG.md` entry once, then regenerate the lockfile and derived hashes. Repeat against the same tips to verify identical output. A competing manifest edit or code conflict must reach `/quest-iterate` without a partial push.
  - Exercise all four paths on real PRs/commits: (1) green nightly -> `main -> stable` promotion, (2) a scheduled publish of a patch and of a breaking bump, plus one whose bump push loses a race with a landing, (3) manual cherry-pick backport past a breaking commit on `main`, and (4) automated `stable -> main` back-sync.
- Record measured timings, cache hit rates, and any edge cases in [Uniform main/stable promotion and release gate](/quest/m0/ci/release-check-target.md) and open a follow-up decision on retiring `moq-dev/moq`'s `version.json` `phase` lock.

Tests: end-to-end measured run on `kixel-ai/rind` proving all four paths above.

## Waiting

- kixel-ai/rind: [One nightly](https://github.com/kixel-ai/rind/blob/main/quest/m0/nightly-green/one-nightly.md) needs the [shared batch](/quest/m0/ci/nightly-batch.md). Verify a green batch refreshes a pinned Promotion PR. Align [release-gate](https://github.com/kixel-ai/rind/blob/main/quest/m0/release-checks/release-gate.md) with the December 4 direct publish decision before switching off Release PRs. Preserve proof, benchmark and provenance checks.
- Kixel Quest: Verify the queue can build and land two-parent candidates for both sync branches and still squash ordinary PRs. Check the landed parents against the tested base and head.
- kixel-ai/dotfiles: Verify the stable candidate can run the release suites, the release App alone can push bumps directly, and the publish environment admits protected stable. Enable the required check after the pilot demonstrates it on real candidates.

## Related

- [Uniform main/stable promotion and release gate](/quest/m0/ci/release-check-target.md) - generalizes the validated `rind` workflow into Quest's shared contract
