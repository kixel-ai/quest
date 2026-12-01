# [M] Warm, scoped nightly batches and main-to-stable promotion PR refresh

## Goal

Until Kixel Quest coalesces nightly runs itself ([nightly-release](/quest/m1/ci/nightly-release.md)), Quest ships thin reusable GitHub Actions pieces that every repository's nightly entry workflow calls:

- **Warm cached batch:** each repository's single nightly entry workflow runs on a coalesced schedule (default every 6 h, shorten once warm batches hit 5–15 min). When the newest scheduled run that tested something already tested the current `main` commit:
  - if its suite verdict was **red**, cancel immediately and wait for `main` to move (never re-running a known-red SHA);
  - if its suite verdict was **green** and the Promotion PR already points at that commit (or `stable` does not exist, or `main^{tree} == stable^{tree}`), cancel immediately as a no-op;
  - if its suite verdict was **green** and only the Promotion PR refresh failed earlier, skip re-running suites and retry only the Promotion PR refresh.
  Otherwise it runs `quest run --tier nightly --all` with caching enabled on each required platform (using `--all` so a clean checkout at `origin/main` never diffs against `origin/main` to select zero tasks, and using `quest.toml` + `nix.kixel.quest` + read-only B2 `mbx` + `kixel.quest`'s OIDC remote task cache so unchanged crates/tasks are cache hits instead of running cold). Heavy `weekly` suites run on their own weekly schedule, signal-only.
- **Pinned Promotion PR refresh (`quest-sync/main-to-stable -> stable`):** when `stable` exists, `main` and `stable` have different tip trees (`git diff --quiet main stable` fails, i.e. `main^{tree} != stable^{tree}`, avoiding both empty merge-commit loops and identical-tree cherry-pick loops), AND **every nightly suite's latest result at that `main` head is a pass** (whether freshly executed or a remote cache hit—never promoting a head with an open red suite), the entry workflow updates a dedicated bot-owned branch (`quest-sync/main-to-stable`, pinned to the verified green `main` SHA rather than using `main` directly as the PR head so later untested/red commits on `main` never advance the open Promotion PR) and keeps one open Promotion PR targeting `stable` with zero version bumps (manual maintainer merge only; never auto-merged). Promotion refresh status is tracked separately from suite results so a GitHub API failure after suites pass alerts under `__promote__` and retries on the next schedule.
- **Single-task bisect hygiene:** bisect dispatches target only the single failing task or test, never re-running a full nightly workflow.

This repository adopts the reusable batch piece in `windows.yml` right away (testing batching, self-cancel, and warm Nix-leg caching via `platform.yml`), while switching `release.yml` from daily cron cuts to `stable` and activating `main -> stable` promotion refresh happens once [Uniform main/stable promotion](/quest/m0/ci/release-check-target.md) creates `quest`'s `stable` branch.

Non-goals: creating `quest`'s `stable` branch or changing `release.yml` before `stable` exists (owned by [Uniform main/stable promotion](/quest/m0/ci/release-check-target.md)), dispatching or scheduling from Kixel Quest (the m1 quest), or per-repository rollout across the other 7 repositories before [Spike warm hosted nightlies](/quest/m0/ci/spike-warm-nightly.md) and [Spike main/stable on rind](/quest/m0/ci/spike-stable-release-plz.md) complete.

## Plan

Decided 2026-11-30 (maintainer, `/quest-plan` of the cross-repo CI plan), amended 2026-12-01 (maintainer, `/quest-plan` of the release and nightly CI redesign, closing [kixel-ai/quest#1154](https://github.com/kixel-ai/quest/pull/1154)):

- ✅ Run `quest run --tier nightly` through `quest.toml` and the remote task cache (one source of inputs, skipping unchanged passes cleanly), keeping heavy formal/exhaustive/nondeterministic suites (`fuzz`, `miri`, `ctgrind`, `mutants`, slow proofs, real-time `audio-quality`, full `interop`) on a separate `weekly` tier, signal-only (rejected: running every daily and weekly suite uncached on every 6 h batch, which multiplied `rind`'s scheduled load 4–10x; duplicating path-selection tables in Actions YAML).
- ✅ Warm public GitHub-hosted nightlies with `nix.kixel.quest` + read-only B2 `mbx` + OIDC `task-cache-remote` rather than moving public nightlies onto local hosts (rejected: running public nightlies cold on hosted runners; spending local host CPUs on free public async work).
- ✅ Drop the `nightly-green` scheduled-run release gate; instead, once every nightly suite passes (run or cache hit) on a `main` head whose tree differs from `stable`, refresh one open `main -> stable` Promotion PR (zero version bumps, always requiring manual maintainer merge), and let `stable`'s merge queue verify the candidate using the warm task cache (rejected: gating releases by scanning scheduled runs across commits; auto-merging `main -> stable`).
- ✅ Gate fleet-wide rollout behind [Spike warm GitHub-hosted nightlies](/quest/m0/ci/spike-warm-nightly.md) and [Spike main/stable on rind](/quest/m0/ci/spike-stable-release-plz.md).

Guidance:

- "Tested" means a scheduled run that concluded `success` or `failure` with its test jobs run, so a red commit is not rerun until `main` moves, while a cancelled run (a self-cancelled skip, or a pending run the next one replaced) leaves its commit untested. Count only `schedule` runs, so dispatched runs do not hide a commit.
- Separate test completion from promotion refresh: when the newest tested scheduled run is already at `main`'s SHA, cancel immediately if its suite verdict was red (wait for `main` to move); if its suite verdict was green and `stable` exists with `main^{tree} != stable^{tree}` but `quest-sync/main-to-stable` does not yet point at `main`'s SHA, retry ONLY the promotion refresh step without re-running passed suites; otherwise cancel as a no-op.
- Concurrency: one group per workflow on `main` with `cancel-in-progress: false`, so GitHub keeps one run active and replaces the pending one with the newest.
- Read runs through the REST API with the caller's `GITHUB_TOKEN`: the batch job needs `actions: write` to cancel its own run, and only that job gets it; test jobs keep `actions: read` plus `id-token: write` where needed for OIDC task-cache uploads. Fail loud on API errors; never treat unreadable history as untested or green.
- Write the batch range (`base..head`, PR numbers, and executed vs cached tasks) to the job summary so triage starts from it.
- One entry workflow per repository calling its nightly suites as reusable workflows, plus a separate weekly trigger for `weekly` suites (never included in `release-gate`).
- For repositories still migrating to `quest.toml` whose entry workflow invokes non-`quest.toml` reusable suites conditionally, allow Promotion PR refresh ONLY when every nightly suite's latest verdict at that `main` head is a pass (never promoting over an open red suite).

Tests: unit tests against recorded API responses verifying an already-tested green `main` with `quest-sync/main-to-stable` already at that SHA cancels its run; an already-tested **red** `main` cancels its run immediately without rerunning suites even with no Promotion PR pointing at it; an already-tested green `main` whose earlier Promotion PR refresh failed retries ONLY the refresh without re-running suites; a clean checkout at `origin/main` runs `quest run --tier nightly --all` with caching enabled (selecting every required suite rather than zero tasks) and reports the right `base..head` range; a cancelled run does not count as tested; an API error fails the step; a batch with any red suite never advances `quest-sync/main-to-stable`; a `main` head with `main^{tree} == stable^{tree}` (including after a cherry-pick or merge commit) skips creating/refreshing a Promotion PR; and a passing batch with `main^{tree} != stable^{tree}` advances `quest-sync/main-to-stable` to the verified green SHA (so later untested `main` commits never advance the open Promotion PR) without enabling auto-merge. On the real surface: validate warm remote task-cache uploads on a deterministic Nix leg in `platform.yml` (since `quest`'s Windows task sets `nix = false` and is uncacheable), and use `windows.yml` to verify batching and self-cancellation on unchanged `main`.

## Required

- [Spike warm GitHub-hosted nightlies](/quest/m0/ci/spike-warm-nightly.md) - validates warm hosted caching and `manifest.ts` nightly caching eligibility before rolling out the shared batch workflow

## Related

- [Uniform main/stable promotion and release gate](/quest/m0/ci/release-check-target.md) - creates `quest`'s `stable` branch, switches `release.yml` to `stable`, and gates every PR targeting `stable`
- [Coalesced nightly runs and stable merge queue](/quest/m1/ci/nightly-release.md) - replaces these GitHub Actions pieces with Kixel Quest scheduling
