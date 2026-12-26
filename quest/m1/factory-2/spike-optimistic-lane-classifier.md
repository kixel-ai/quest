# [M] Spike optimistic fast-track lane classifier on 30-day landings

## Goal

Evaluate via a zero-LLM out-of-sample 30-day offline replay whether a strict **leaf-only optimistic fast-track lane (Lane 1)** can safely bypass serial pre-merge queue waits onto `main` with automatic `git revert` on async CI/canary failure while `stable` remains strictly pre-merge release-gated, and publish a measured go/no-go report in `docs/spikes/optimistic-lane-classifier.md`:

1. **Strict leaf-only Lane-1 classifier (chronological train/test split):** implement a deterministic classifier evaluated on 30 days of landed PRs (`v_landed`, `queue_events`, `v_escaped_bugs`) in `kixel-ai/quest` and `moq-dev/moq`, **calibrating** per-file escape-rate thresholds strictly on an **earlier window (days 1–15)** and **scoring out-of-sample** on the **subsequent window (days 16–30)** so no file is excluded using escapes from the window being scored. A change qualifies for Lane 1 only if it satisfies **all** of:
   - Touches no protected paths (`.github/workflows/`, `.github/actions/`, `CODEOWNERS`), no migrations/wire formats/public APIs (`!`), no `Cargo.toml`/`flake.lock`/`package.json`/`quest.toml` dependency or manifest changes, and no `Ask first` triggers ([pr-policy.ts](/packages/core/src/pr-policy.ts)).
   - Confined to a single package / leaf dependency cone (no cross-package reverse dependents).
   - Touched files fall below the prior-window calibrated escape-rate threshold in ClickHouse.
   - Local checks and `quest review` passed on the exact head (writer PR only, never contributor PRs).
2. **Retrospective failure & revert simulation:** for every out-of-sample PR classified as Lane 1 (days 16–30), check whether its actual queue build (`queue_events` / `ci_runs`), post-merge `main` runs, or 7-day `v_escaped_bugs` failed, and simulate `git revert --no-edit` against the real subsequent `main` history (up to the observed async CI completion delay) to verify whether automatic isolated revert succeeds cleanly with zero conflict cascades.
3. **Evidence gate before any live rollout:** keep strict bors pre-merge green on `main` untouched during this spike. Only if kill criteria pass, surface a follow-up maintainer decision proposing a live Lane-1 pilot (after [spike-disjoint-cone-and-ast-merge.md](/quest/m1/factory-2/spike-disjoint-cone-and-ast-merge.md) ships).

**Kill criteria:** drop optimistic fast-track landing permanently if out-of-sample strict leaf-only Lane 1 covers `<40%` of landings, OR modeled post-landing async CI/canary failure rate exceeds `3%`, OR simulated `git revert` fails to cleanly isolate and restore green `main` on `>0` historical failures without manual conflict cleanup.

Non-goals: enabling optimistic merges on `main` during this spike, relaxing `stable` release-gate checks, adding a new intermediate `next` branch, or running any LLM calls.

## Plan

Decided 2026-12-26 (maintainer, `/quest-plan` of Software Factory 2.0 spikes):

- ✅ Run an offline 30-day replay first and hold live optimistic-merge-to-`main` behind an explicit maintainer decision after replay evidence, shipping disjoint-cone + AST merge first (rejected: dropping optimistic merge without measuring; enabling a live optimistic-merge pilot directly in this epic).
- ✅ Calibrate strictly against **leaf-only eligibility** landing optimistically onto `main` with automatic `git revert` on async CI/canary failure while `stable` stays strictly pre-merge release-gated (rejected: introducing an intermediate `next` integration branch; widening eligibility to all non-protected writer PRs).

Implementation guidance:

1. **Historical dataset extraction (`quest query` + local git):**
   - Pull 30 days of landed and queue-dropped PRs (`v_landed`, `queue_events`, `v_escaped_bugs`, `ci_runs`) for `kixel-ai/quest` and `moq-dev/moq` along with each PR's changed file list, package reverse-dependency cone, and queue build timing.
   - Partition chronologically into calibration window (days 1–15) and out-of-sample evaluation window (days 16–30), ensuring 7-day escape maturation for all scored landings.
2. **Deterministic Lane-1 classifier & revert simulator:**
   - Implement the pure classifier function with unit tests covering every exclusion rule (protected paths, migrations, breaking titles, manifest/lockfiles, multi-package cones, high-escape hot files, contributor PRs) and verifying no future-window leakage.
   - Measure out-of-sample: (a) share of total landings admitted to Lane 1 per repo, (b) queue wait time saved vs current serial queue, (c) empirical failure rate among admitted PRs against the single `3%` bar (queue drops + post-land red runs + 7-day escapes), and (d) whether `git revert` of each failing Lane-1 commit cleanly applies onto `main` at `t_land + t_async_ci` without conflicting with subsequent landings.
3. **Deliverable:**
   - Commit the classifier/simulator script, unit tests, and `docs/spikes/optimistic-lane-classifier.md` with out-of-sample per-repo coverage, failure/revert rates, and a crisp go/no-go recommendation.

## Related

- [Software Factory 2.0 spikes](/quest/m1/factory-2/README.md) - parent epic
- [Spike disjoint-cone parallel landing and sandboxed AST merge replay](/quest/m1/factory-2/spike-disjoint-cone-and-ast-merge.md) - ships first to reduce serial queue contention without relaxing bors
- [Ship central fleet CI scheduler and pull-based workers](/quest/m0/ci/fleet-ci-scheduler-and-workers.md) - provides fast async verification and `stable` release gating
