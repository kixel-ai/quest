# [M] Warm, scoped nightly batches and main-to-stable promotion PR refresh

## Goal

Until Kixel Quest coalesces nightly runs itself ([nightly-release](/quest/m1/ci/nightly-release.md)), Quest ships thin reusable GitHub Actions pieces that every repository's nightly entry workflow calls:

- **Warm cached batch:** each repository's single nightly entry workflow runs on a coalesced schedule (default every 6 h, shorten once warm batches hit 5–15 min). When the newest scheduled run that tested something already tested the current `main` commit AND its Promotion PR refresh already reflects that commit (when `stable` exists and the tree differs), the batch step cancels its own run, so a skip never ends as a success or counts as tested. Otherwise it runs `quest run --tier nightly` (using `quest.toml` as the single source of truth for task inputs—no duplicate per-suite path lists in GitHub Actions) wired to `nix.kixel.quest`, read-only B2 `mbx`, and `kixel.quest`'s OIDC remote task cache so unchanged crates/tasks are cache hits instead of running cold. Heavy `weekly` suites run on their own weekly schedule, signal-only.
- **Promotion PR refresh (`main -> stable`):** when `stable` exists, `main` and `stable` have a **non-empty tree diff** (`git diff --quiet stable...main` fails, never commit ancestry alone so empty merge-commit loops cannot happen), AND **every nightly suite's latest result at that `main` head is a pass** (whether freshly executed or a remote cache hit—never promoting a head with an open red suite), the entry workflow updates the repository's single open `main -> stable` Promotion PR with zero version bumps (manual maintainer merge only; never auto-merged). Promotion refresh status is tracked separately from suite results so if GitHub fails the PR update after suites pass, the next scheduled invocation retries the promotion update instead of self-cancelling.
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
- Separate test completion from promotion refresh: before self-cancelling on an already-tested green `main` SHA, check whether `stable` exists, `main`'s tree differs from `stable`, and the Promotion PR already points at `main`'s SHA; if the earlier run's PR refresh failed, retry ONLY the promotion refresh step without re-running passed suites.
- Concurrency: one group per workflow on `main` with `cancel-in-progress: false`, so GitHub keeps one run active and replaces the pending one with the newest.
- Read runs through the REST API with the caller's `GITHUB_TOKEN`: the batch job needs `actions: write` to cancel its own run, and only that job gets it; test jobs keep `actions: read` plus `id-token: write` where needed for OIDC task-cache uploads. Fail loud on API errors; never treat unreadable history as untested or green.
- Write the batch range (`base..head`, PR numbers, and executed vs cached tasks) to the job summary so triage starts from it.
- One entry workflow per repository calling its nightly suites as reusable workflows, plus a separate weekly trigger for `weekly` suites (never included in `release-gate`).
- For repositories still migrating to `quest.toml` whose entry workflow invokes non-`quest.toml` reusable suites conditionally, allow Promotion PR refresh ONLY when every nightly suite's latest verdict at that `main` head is a pass (never promoting over an open red suite).

Tests: unit tests against recorded API responses verifying an already-tested `main` with an up-to-date Promotion PR cancels its run; an already-tested green `main` whose earlier Promotion PR refresh failed retries the refresh without re-running suites; a new commit runs via `quest run --tier nightly` through the task cache and reports the right `base..head` range; a cancelled run does not count as tested; an API error fails the step; a batch with any red suite never refreshes the Promotion PR; a `main` head with an empty tree diff against `stable` skips creating/refreshing a Promotion PR; and a passing batch with a non-empty tree diff refreshes (or opens) `main -> stable` without enabling auto-merge. On the real surface: validate warm remote task-cache uploads on a deterministic Nix leg in `platform.yml` (since `quest`'s Windows task sets `nix = false` and is uncacheable), and use `windows.yml` to verify batching and self-cancellation on unchanged `main`.

## Required

- [Spike warm GitHub-hosted nightlies](/quest/m0/ci/spike-warm-nightly.md) - validates warm hosted caching and `manifest.ts` nightly caching eligibility before rolling out the shared batch workflow

## Related

- [Uniform main/stable promotion and release gate](/quest/m0/ci/release-check-target.md) - creates `quest`'s `stable` branch, switches `release.yml` to `stable`, and gates every PR targeting `stable`
- [Coalesced nightly runs and stable merge queue](/quest/m1/ci/nightly-release.md) - replaces these GitHub Actions pieces with Kixel Quest scheduling
