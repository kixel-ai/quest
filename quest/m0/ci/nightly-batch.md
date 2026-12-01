# [M] Nightly batches and a nightly-green check for every repository

## Goal

Until Kixel Quest coalesces nightly runs itself ([nightly-release](/quest/m1/ci/nightly-release.md)), Quest ships two thin reusable GitHub Actions pieces that every repository's nightly and release workflows call:

- **Batch:** each repository's single nightly entry workflow runs on a 6-hourly schedule. When the newest scheduled run that actually tested something already tested the current `main` commit, the batch step cancels its own run, so a skip never ends as a success or counts as tested. Otherwise the run tests the batch: the commits since that run's commit.
- **Nightly-green:** given a commit, it passes only when the entry workflow's tests ran and passed on exactly that commit. It can also name the newest `main` commit that did, for cron release cuts. A promotion (a `main -> release` pull request) checks the promoted `main` commit, its head; a direct cut checks the commit it publishes.

This repository adopts both: `windows.yml` becomes its nightly entry workflow, run as a batch, and `release.yml` publishes only nightly-green commits: the daily cut picks the newest one, and a manual dispatch fails on a commit that is not green.

Non-goals: dispatching or scheduling from Kixel Quest (the m1 quest), and per-repository adoption, which each repository plans itself.

## Plan

Decided 2026-11-30 (maintainer, `/quest-plan` of the cross-repo CI plan):

- ✅ Ship the interim now and move every repository to the 6 h cadence at once, red nightlies included (rejected: moving each repository only once its nightly is green; waiting for Kixel Quest's coalescing).
- ✅ 6 h default interval, overridable per repository (rejected: continuous; daily).
- ✅ Every release path publishes only a nightly-green `main` commit.

Guidance:

- "Tested" means a scheduled run that concluded `success` or `failure` with its test jobs run, so a red commit is not rerun until `main` moves, while a cancelled run (a self-cancelled skip, or a pending run the next one replaced) leaves its commit untested. Count only `schedule` runs, so dispatched measurement runs do not hide a commit.
- Concurrency: one group per workflow on `main` with `cancel-in-progress: false`, so GitHub keeps one run active and replaces the pending one with the newest. A run longer than the interval, such as rind's `miri`, then coalesces on its own.
- Read runs through the REST API with the caller's `GITHUB_TOKEN`: the batch job needs `actions: write` to cancel its own run, and only that job gets it; nightly-green and every test job keep `actions: read`. Fail loud when the API errors; never treat an unreadable history as "untested" or "green".
- Write the batch range (`base..head` and its PR numbers) to the job summary, so triage starts from it.
- One entry workflow per repository, calling its other nightly workflows as reusable workflows (as `windows.yml` calls `platform.yml`), so every suite batches the same commit. Separately batched workflows would test different commits and almost never all pass on one, which would block every release.
- Kixel Quest's `kixel.quest release` check reads the same runs, so it must also skip cancelled runs (`release-check-target.md`).

Tests: unit tests against recorded API responses: an already-tested `main` cancels its run; a new commit runs and reports the right range; a failed run counts as tested and a cancelled one does not; a failed run followed by a skip leaves nightly-green failing on that commit; nightly-green names the newest commit whose tests passed and checks a promotion's head; an API error fails the step. On the real surface: `windows.yml` cancels its second scheduled run with `main` unchanged, the daily cut publishes the newest green commit, and a dispatch on a red commit fails.

## Related

- [The release check holds what targets a release branch](/quest/m0/ci/release-check-target.md) - the same run rules in Kixel Quest's check

- [Coalesced nightly runs and release merge queue](/quest/m1/ci/nightly-release.md) - replaces both pieces with Kixel Quest scheduling
