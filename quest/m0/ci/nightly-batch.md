# [M] Nightly batches and a nightly-green check for every repository

## Goal

Until Kixel Quest coalesces nightly runs itself ([nightly-release](/quest/m1/ci/nightly-release.md)), Quest ships two thin reusable GitHub Actions pieces that every repository's nightly and release workflows call:

- **Batch:** each repository's single nightly entry workflow runs on a 6-hourly schedule. When the newest scheduled run that actually tested something already tested the current `main` commit, the batch step cancels its own run, so a skip never ends as a success or counts as tested. Otherwise the run tests the batch: the commits since that run's commit.
- **Scoped suites:** each suite the entry workflow calls declares its inputs and a tier, `batch` or `weekly`. In a batch, a `batch` suite runs only when its inputs changed since the commit of its newest tested run. `weekly` suites run from the same entry workflow once a week, whether or not `main` moved (the batch step cancels a run only when no suite is due), with a full, uncached pass of anything a suite caches between batches; a red `weekly` suite also runs in the next batch whose range changes its inputs, so a fix clears it without waiting a week.
- **Nightly-green:** given a commit, for every suite it first selects that suite's newest tested run on the commit or any ancestor, then passes only when that run passed and, for a `batch` suite, ran on a commit whose inputs for the suite are identical to the given commit's. An older pass never outweighs a newer failure. It can also name the newest `main` commit that is green, for cron release cuts. A promotion (a `main -> release` pull request) checks the promoted `main` commit, its head; a direct cut checks the commit it publishes.

This repository adopts both: `windows.yml` becomes its nightly entry workflow, run as a batch, and `release.yml` publishes only nightly-green commits: the daily cut picks the newest one, and a manual dispatch fails on a commit that is not green.

Non-goals: dispatching or scheduling from Kixel Quest (the m1 quest), and per-repository adoption, which each repository plans itself.

## Plan

Decided 2026-11-30 (maintainer, `/quest-plan` of the cross-repo CI plan):

- ✅ Ship the interim now and move every repository to the 6 h cadence at once, red nightlies included (rejected: moving each repository only once its nightly is green; waiting for Kixel Quest's coalescing).
- ✅ 6 h default interval, overridable per repository (rejected: continuous; daily).
- ✅ Every release path publishes only a nightly-green `main` commit.

Amended 2026-12-01 (maintainer, reviewing rind's plan, [kixel-ai/rind#1284](https://github.com/kixel-ai/rind/pull/1284)), after measuring that running every suite in every 6 h batch would multiply rind's scheduled load 4 to 10 times (its dailies are about 2,000 job-minutes a run, its weeklies about 3,800, and `fuzz`'s 183 jobs alone would fill the organization's 60 concurrent hosted jobs every batch):

- ✅ Scope each batch to what changed: a suite runs only when its inputs changed since the commit it last tested, and nightly-green carries a suite's verdict forward while its inputs stay the same (rejected: every suite in every batch; a longer per-repository interval, which slows the signal back toward a day).
- ✅ Weekly suites stay weekly, called from the entry workflow, and still gate releases: a release needs each weekly suite's newest run on an ancestor to have passed (rejected: weekly suites in every batch; their own crons outside nightly-green).

Guidance:

- "Tested" means a scheduled run that concluded `success` or `failure` with its test jobs run, so a red commit is not rerun until `main` moves, while a cancelled run (a self-cancelled skip, or a pending run the next one replaced) leaves its commit untested. Count `schedule` runs and dispatches of the entry workflow on `main` with no inputs; dispatches with inputs or on other refs, such as measurement runs, never count, so they cannot hide a commit.
- Concurrency: one group per workflow on `main` with `cancel-in-progress: false`, so GitHub keeps one run active and replaces the pending one with the newest. A run longer than the interval, such as rind's `miri`, then coalesces on its own.
- Read runs through the REST API with the caller's `GITHUB_TOKEN`: the batch job needs `actions: write` to cancel its own run, and only that job gets it; nightly-green and every test job keep `actions: read`. Fail loud when the API errors; never treat an unreadable history as "untested" or "green".
- Write the batch range (`base..head` and its PR numbers) to the job summary, so triage starts from it.
- One entry workflow per repository, calling its other nightly workflows as reusable workflows (as `windows.yml` calls `platform.yml`), so one batch step decides for every suite. Separately scheduled workflows would each pick their own commit, and without input-scoped reuse almost never all pass on one.
- A suite's inputs are path patterns, as `quest.toml`'s `paths` already declares; a suite that declares none runs in every batch. A red suite whose inputs have not changed is not rerun, so it stays red until a change to its inputs lands.
- Count a skipped suite as neither tested nor passed: nightly-green reads past it to the newest tested run of that suite. Kixel Quest's `kixel.quest release` check and the failure alerts judge per suite the same way, never by a whole run's conclusion, so a batch that skipped a red suite neither passes the check nor clears its alert ([release-check-target](/quest/m0/ci/release-check-target.md)).
- A re-run attempt of a scheduled run counts as tested, and a suite's latest attempt is its verdict, so a flaky failure clears by re-running it on the same commit rather than waiting for its inputs to change.
- Inputs use Quest's own path-pattern rules (`quest.toml`'s `paths`, honoring `[repo] invalidate_all`), and always include the suite's own workflow files and the entry workflow, so a change to how a suite runs reruns it.
- A new `weekly` suite with no tested run yet holds releases until its first run; the entry workflow's dispatch runs it on `main` right away.
- Kixel Quest's `kixel.quest release` check reads the same runs, so it must also skip cancelled runs (`release-check-target.md`).

Tests: unit tests against recorded API responses: an already-tested `main` cancels its run; a batch whose range touches only one suite's inputs runs only that suite; nightly-green passes a commit whose unchanged suite last passed on an ancestor, fails it when that suite's inputs changed since or its newest tested run failed after an older pass, and fails it when a weekly suite's newest run failed; a due weekly suite runs on an unchanged `main`; a re-run attempt that passes clears a flaky failure; a new commit runs and reports the right range; a failed run counts as tested and a cancelled one does not; a failed run followed by a skip leaves nightly-green failing on that commit; nightly-green names the newest commit whose tests passed and checks a promotion's head; an API error fails the step. On the real surface: `windows.yml` cancels its second scheduled run with `main` unchanged, the daily cut publishes the newest green commit, and a dispatch on a red commit fails.

## Related

- [The release check holds what targets a release branch](/quest/m0/ci/release-check-target.md) - the same run rules in Kixel Quest's check
- [Coalesced nightly runs and release merge queue](/quest/m1/ci/nightly-release.md) - replaces both pieces with Kixel Quest scheduling
