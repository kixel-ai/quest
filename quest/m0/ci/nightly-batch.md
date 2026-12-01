# [M] Warm, scoped nightly batches and main-to-stable promotion PR refresh

## Goal

Until Kixel Quest coalesces nightly runs itself ([nightly-release](/quest/m1/ci/nightly-release.md)), Quest ships thin reusable GitHub Actions pieces that every repository's nightly entry workflow calls:

- **Warm scoped batch:** each repository's single nightly entry workflow runs on a coalesced schedule (default every 6 h, shorten once warm batches hit 5–15 min). When the newest scheduled run that tested something already tested the current `main` commit, the batch step cancels its own run, so a skip never ends as a success or counts as tested. Otherwise it runs only the `nightly` suites whose declared inputs changed since the last tested commit (leaving heavy `weekly` suites on their own weekly schedule, signal-only), wired to `nix.kixel.quest`, read-only B2 `mbx`, and `kixel.quest`'s OIDC remote task cache so unchanged crates/tasks skip instead of running cold.
- **Promotion PR refresh (`main -> stable`):** when a coalesced batch passes on `main`, the entry workflow updates the repository's single open `main -> stable` Promotion PR (with zero version bumps, never auto-merged—every promotion requires a manual maintainer merge and passes through `stable`'s `release-gate` queue).
- **Single-task bisect hygiene:** bisect dispatches target only the single failing task or test, never re-running a full nightly workflow.

This repository adopts both: `windows.yml` becomes its single nightly entry workflow (warm, scoped, cached) refreshing `main -> stable`, and `release.yml` publishes when `stable` advances rather than cutting on a daily cron from `main`.

Non-goals: dispatching or scheduling from Kixel Quest (the m1 quest), gating releases by reading scheduled nightly runs (replaced by `stable`'s own `release-gate` queue and [zero-skip gate](/quest/m0/ci/zero-skip-gate.md)), or per-repository rollout across the other 7 repositories before [Spike warm hosted nightlies](/quest/m0/ci/spike-warm-nightly.md) and [Spike main/stable on rind](/quest/m0/ci/spike-stable-release-plz.md) complete.

## Plan

Decided 2026-11-30 (maintainer, `/quest-plan` of the cross-repo CI plan), amended 2026-12-01 (maintainer, `/quest-plan` of the release and nightly CI redesign, closing [kixel-ai/quest#1154](https://github.com/kixel-ai/quest/pull/1154)):

- ✅ Scope each coalesced batch to suites whose declared inputs changed; keep heavy formal/exhaustive/nondeterministic suites (`fuzz`, `miri`, `ctgrind`, `mutants`, slow proofs, real-time `audio-quality`, full `interop`) on a separate `weekly` tier, signal-only (rejected: running every daily and weekly suite on every 6 h batch, which multiplied `rind`'s scheduled load 4–10x).
- ✅ Warm public GitHub-hosted nightlies with `nix.kixel.quest` + read-only B2 `mbx` + OIDC `task-cache-remote` rather than moving public nightlies onto local hosts (rejected: running public nightlies cold on hosted runners; spending local host CPUs on free public async work).
- ✅ Drop the `nightly-green` scheduled-run release gate; instead, a passing coalesced nightly refreshes one open `main -> stable` Promotion PR (zero version bumps, always requiring manual maintainer merge), and `stable`'s merge queue verifies the candidate using the warm task cache (rejected: gating releases by scanning scheduled runs across commits, which broke with scoped batches and backports; auto-merging `main -> stable`).
- ✅ Gate fleet-wide rollout behind [Spike warm GitHub-hosted nightlies](/quest/m0/ci/spike-warm-nightly.md) and [Spike main/stable on rind](/quest/m0/ci/spike-stable-release-plz.md).

Guidance:

- "Tested" means a scheduled run that concluded `success` or `failure` with its selected test jobs run, so a red commit is not rerun until `main` moves, while a cancelled run (a self-cancelled skip, or a pending run the next one replaced) leaves its commit untested. Count only `schedule` runs, so dispatched runs do not hide a commit.
- Concurrency: one group per workflow on `main` with `cancel-in-progress: false`, so GitHub keeps one run active and replaces the pending one with the newest.
- Read runs through the REST API with the caller's `GITHUB_TOKEN`: the batch job needs `actions: write` to cancel its own run, and only that job gets it; test jobs keep `actions: read` plus `id-token: write` where needed for OIDC task-cache uploads. Fail loud on API errors; never treat unreadable history as untested or green.
- Write the batch range (`base..head`, PR numbers, and selected suites) to the job summary so triage starts from it.
- One entry workflow per repository calling its nightly suites as reusable workflows, plus a separate weekly trigger for `weekly` suites (never included in `release-gate`).
- Promotion PR refresh runs only when the batch passed and `main` is ahead of `stable`; it updates a single branch/PR targeting `stable` without bumping versions or setting auto-merge.

Tests: unit tests against recorded API responses verifying an already-tested `main` cancels its run, a new commit selects only suites whose inputs changed and reports the right `base..head` range, a cancelled run does not count as tested, an API error fails the step, and a passing batch refreshes (or opens) the `main -> stable` Promotion PR without enabling auto-merge while a failing batch leaves it untouched. On the real surface: `windows.yml` cancels its second scheduled run with `main` unchanged, uploads warm remote task passes, and updates `main -> stable` on pass.

## Required

- [Spike warm GitHub-hosted nightlies](/quest/m0/ci/spike-warm-nightly.md) - validates warm hosted caching and `manifest.ts` nightly caching eligibility before rolling out the shared batch workflow

## Related

- [Stable branch promotion and release gate](/quest/m0/ci/release-check-target.md) - gates every PR targeting `stable` (promotions, backports, and `release-plz` bump PRs)
- [Coalesced nightly runs and stable merge queue](/quest/m1/ci/nightly-release.md) - replaces these GitHub Actions pieces with Kixel Quest scheduling
