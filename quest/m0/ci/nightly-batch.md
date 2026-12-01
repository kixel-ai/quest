# [M] Nightly batches scoped to what changed

## Goal

Until Kixel Quest coalesces nightly runs itself ([nightly-release](/quest/m1/ci/nightly-release.md)), Quest ships a thin reusable GitHub Actions step that every repository's nightly entry workflow calls. Batches are signal: they find breakage after it lands and alert on it, and never gate a release, which runs its own checks on its candidate ([release candidate checks](/quest/m0/ci/release-candidate-checks.md)).

- **Batch:** each repository's single nightly entry workflow runs on a 6-hourly schedule. The batch step selects the suites to run (below); when it selects none, it cancels its own run, so a skip never ends as a success, even when `main` moved by a commit no suite reads. Otherwise the run tests its selected suites, each over its own range: the commits since that suite's newest tested run.
- **Scoped suites:** each suite the entry workflow calls declares its inputs and a tier, `batch` or `weekly`. In a batch, a `batch` suite runs only when its inputs changed since the commit of its newest tested run. `weekly` suites run from the same entry workflow once a week, whether or not `main` moved, with a full, uncached pass of anything a suite caches between batches.
- **Alerts per suite:** a failing suite opens or updates its own incident, and only a later run that actually ran that suite and passed resolves it, so a batch that skipped a red suite never clears its alert ([ci-runs](/quest/m0/alerts/ci-runs.md), amended here).

This repository adopts it: `windows.yml` becomes its nightly entry workflow, run as a batch.

Non-goals: gating releases on batch results; dispatching or scheduling from Kixel Quest (the m1 quest); per-repository adoption, which each repository plans itself.

## Plan

Decided 2026-11-30 (maintainer, `/quest-plan` of the cross-repo CI plan):

- ✅ Ship the interim now and move every repository to the 6 h cadence at once, red nightlies included (rejected: moving each repository only once its nightly is green; waiting for Kixel Quest's coalescing).
- ✅ 6 h default interval, overridable per repository (rejected: continuous; daily).

Amended 2026-12-01 (maintainer, reviewing rind's plan, [kixel-ai/rind#1284](https://github.com/kixel-ai/rind/pull/1284)), after measuring that running every suite in every 6 h batch would multiply rind's scheduled load 4 to 10 times (its dailies are about 2,000 job-minutes a run, its weeklies about 3,800, and `fuzz`'s 183 jobs alone would fill the organization's 60 concurrent hosted jobs every batch):

- ✅ Scope each batch to what changed: a suite runs only when its inputs changed since the commit it last tested (rejected: every suite in every batch; a longer per-repository interval, which slows the signal back toward a day).
- ✅ Weekly suites stay weekly and are signal only (rejected: weekly suites in every batch; holding releases on a weekly suite's verdict).
- ✅ Batches are signal and alerts only. Every release runs its release checks on its own candidate instead ([release candidate checks](/quest/m0/ci/release-candidate-checks.md)), so a release never reads a verdict from a batch on another commit (rejected: a nightly-green check that releases only a commit whose suites passed in batches, which, scoped to changes, has to carry verdicts across commits and gets a release-plz pull request's freshly bumped commit no verdict at all). This drops the nightly-green check the 2026-11-30 plan had every release read.

Guidance:

- Before it requests cancellation of a run that selected no suite, the batch step uploads a small machine-readable artifact for that run attempt naming its selection (none), which the Worker reads through the artifacts API during recovery; a job summary is no marker, since the workflow-jobs API does not expose it and GitHub uploads it only after the step ends. Write the selection to the job summary too, for people.
- Scoped selection turns on per repository only once that repository's release paths run candidate checks ([release candidate checks](/quest/m0/ci/release-candidate-checks.md)); until then its batch step still coalesces and cancels runs on an already-tested `main` but runs every suite in each batch, since its legacy `kixel.quest release` judges a workflow's newest run whole, and a batch that skipped a red suite and passed would clear it.
- "Tested" is per suite: a suite's newest tested run is the newest counted run in which that suite's jobs ran and concluded `success` or `failure`, so a red suite is not rerun until its inputs change, while a run that skipped it or was cancelled (a self-cancelled skip, or a pending run the next one replaced) leaves it untested. Count `schedule` runs and dispatches of the entry workflow on `main` whose run title carries the batch marker the entry workflow's `run-name` sets for input-less dispatches; dispatches with inputs, on other refs, or without the marker, such as measurement runs, never count, so they cannot hide a commit.
- Concurrency: one group per workflow on `main` with `cancel-in-progress: false`, so GitHub keeps one run active and replaces the pending one with the newest. A run longer than the interval, such as rind's `miri`, then coalesces on its own.
- Read runs through the REST API with the caller's `GITHUB_TOKEN`: the batch job needs `actions: write` to cancel its own run, and only that job gets it; every test job keeps `actions: read`. Fail loud when the API errors; never treat an unreadable history as "untested".
- Write each selected suite's range (`base..head` from its own newest tested commit, and its PR numbers) to the job summary, and put a failing suite's range in its alert, so triage starts from the commits that suite has not seen, even when another suite already tested the head.
- One entry workflow per repository, calling its other nightly workflows as reusable workflows (as `windows.yml` calls `platform.yml`), so one batch step decides for every suite.
- A suite's inputs use Quest's own path-pattern rules (`quest.toml`'s `paths`, honoring `[repo] invalidate_all`), and always include the suite's own workflow files and the entry workflow, so a change to how a suite runs reruns it. A suite that declares none runs in every batch. A red suite whose inputs have not changed is not rerun; re-running the failed attempt on the same commit clears a flaky failure, and a suite's latest attempt is its verdict.
- A red `weekly` suite also runs in the next batch whose range changes its inputs, so a fix clears its alert without waiting a week.
- The failure alerts ([ci-runs](/quest/m0/alerts/ci-runs.md), amended in the same change) key an entry workflow's incidents by suite (its called workflow), treat a marked dispatch like a `schedule` run, and resolve one only when a later run actually ran that suite and it passed; a skipped suite neither passes nor fails.

Tests: unit tests against recorded API responses: an already-tested `main` cancels its run; a `main` that moved only by files no suite reads cancels its run too; a batch whose range touches only one suite's inputs runs only that suite; a due weekly suite runs on an unchanged `main`; a red weekly suite reruns in a batch that changes its inputs; a re-run attempt that passes clears a flaky failure; a new commit runs and reports the right range; a failed run counts as tested and a cancelled one does not; an unmarked dispatch is not counted; an API error fails the step; two red suites open two incidents; a run that skips a red suite leaves its incident open; a marked dispatch is keyed like a `schedule` run; a healthy no-op batch after a history-read failure resolves the entry workflow's incident. On the real surface: `windows.yml` cancels its second scheduled run with `main` unchanged.

## Required

- [Every release candidate runs its release checks](/quest/m0/ci/release-candidate-checks.md) - until it ships, `kixel.quest release` judges each scheduled workflow's newest run as a whole (`scheduled()` in `packages/web/src/release.ts`), so a scoped batch that skipped a red suite and passed would clear it

## Related

- [Coalesced nightly runs and release merge queue](/quest/m1/ci/nightly-release.md) - replaces this step with Kixel Quest scheduling
- [Detect failed scheduled, nightly, and release workflow runs](/quest/m0/alerts/ci-runs.md) - the per-suite alerts
