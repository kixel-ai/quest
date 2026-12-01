# [S] Nightly batches and a nightly-green check for every repository

## Goal

Until Kixel Quest coalesces nightly runs itself ([nightly-release](/quest/m1/ci/nightly-release.md)), Quest ships two thin reusable GitHub Actions pieces that every repository's nightly and release workflows call:

- **Batch:** a nightly workflow on a 6-hourly schedule skips a run when the newest completed scheduled run of the same workflow on `main` tested the current `main` commit. Otherwise it runs and reports the batch: the commits since that run's commit.
- **Nightly-green:** given a commit, it passes only when the repository's nightly workflow completed successfully on exactly that commit. It can also name the newest `main` commit that did, for cron release cuts.

This repository adopts both: `windows.yml` runs as a batch, and `release.yml`'s daily cut publishes the newest nightly-green commit.

Non-goals: dispatching or scheduling from Kixel Quest (the m1 quest), and per-repository adoption, which each repository plans itself.

## Plan

Decided 2026-11-30 (maintainer, `/quest-plan` of the cross-repo CI plan):

- ✅ Ship the interim now and move every repository to the 6 h cadence at once, red nightlies included (rejected: moving each repository only once its nightly is green; waiting for Kixel Quest's coalescing).
- ✅ 6 h default interval, overridable per repository (rejected: continuous; daily).
- ✅ Every release path publishes only a nightly-green `main` commit.

Guidance:

- "Tested" means a completed run, failed or not, so a red commit is not rerun until `main` moves. Count only `schedule` runs, so dispatched measurement runs do not hide a commit.
- Concurrency: one group per workflow on `main` with `cancel-in-progress: false`, so GitHub keeps one run active and replaces the pending one with the newest. A run longer than the interval, such as rind's `miri`, then coalesces on its own.
- Read runs through the REST API with the caller's read-only `GITHUB_TOKEN` (`actions: read`). Fail loud when the API errors; never treat an unreadable history as "untested" or "green".
- Write the batch range (`base..head` and its PR numbers) to the job summary, so triage starts from it.
- A repository whose nightly is several workflows names them all to nightly-green, which requires each one to have passed on the commit.

Tests: unit tests against recorded API responses: an already-tested `main` skips; a new commit runs and reports the right range; a failed run on the commit counts as tested; nightly-green fails for a commit with one failed or missing workflow and names the newest commit where all passed; an API error fails the step. On the real surface: `windows.yml` skips on a second scheduled run with `main` unchanged, and a daily cut publishes the newest green commit.

## Related

- [Coalesced nightly runs and release merge queue](/quest/m1/ci/nightly-release.md) - replaces both pieces with Kixel Quest scheduling
