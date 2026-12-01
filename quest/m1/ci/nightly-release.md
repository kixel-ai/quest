# [M] Coalesced nightly runs and release merge queue

## Goal

Kixel Quest drives the full post-merge and release gating lifecycle directly from each repository's `quest.toml`:

- **Coalesced all-arch `nightly` on `main`:** a run starts when `main` moved past the last tested commit and the repository's `quest.toml` `nightly_interval` (default 6 h) has passed since the last start, keeping at most one active run and one pending newest `main` commit; each run covers the batch of commits since the last tested one and executes all `nightly` tasks (`--all` unscoped across Linux, macOS, Windows, slow suites, and benchmarks), ingest JUnit and `metrics.json` into Kixel Quest, push `cache` flake outputs, and emit nightly failures into Kixel Quest's [alert hub](/quest/m0/alerts/README.md) under reserved `namespace = 'nightly'` (`source = 'runner'`, `fingerprint = ref`) (feeding [alert triage](/quest/m1/alert-triage.md), Discord/Web Push notifications, and dashboard anomaly summary, allowing repositories to retire per-repo `alert.yml` workflows; no in-worker statistical bisector or metric auto-filer per drop auto-filers).
- **`release` merge queue:** for repositories whose `quest.toml` sets a `release` branch (such as `moq` and `a private deployment`), the same merge queue Durable Object serves `release` (for example `main -> release` PRs), running that repository's release checks (its `release-gate` tier: the nightly suites less interop and weekly ones) on each candidate and gating `kixel.quest release` (`src/release.ts`) on them passing for that candidate, landing as a merge commit when green and dispatching the fixer when dropped. A release-plz pull request into `main` is a release candidate in the `main` queue the same way, and a direct cut (tag, dispatch or cron) runs the release checks on the commit it publishes. The coalesced nightly is signal and alerts only.
- **Where it runs:** a public repository's `nightly` runs every OS on GitHub-hosted runners through one thin shared GitHub Actions workflow, and a private repository's runs on Kixel Quest hosts; the `release` queue's candidates, a synchronous gate, run their Linux and Windows legs on our hosts (Windows on our Windows runner class, which admits only queue candidates, never pull requests) and a public repository's macOS legs on GitHub-hosted runners until a macOS host takes them. Either way JUnit and `metrics.json` flow back into Kixel Quest.

## Plan

Decided 2026-11-26 (maintainer, `/quest-plan`, see the [CI epic](/quest/m1/ci/README.md)), amended 2026-11-29 after dropping the in-worker bisector/auto-filer (drop auto-filers):

- ✅ Treat `release` as the exact same merge queue as `main`, running the repository's full all-arch `nightly` suite on demand (plus any `release-gate` dry-runs and `kixel.quest release` gated on required nightly pass results), rather than maintaining separate bespoke release-gate orchestration per repo.
- ✅ Decided 2026-11-27 (maintainer, runner audit, replacing the 2026-11-26 choice of Linux nightly legs on hosts): public repositories' nightly runs entirely on GitHub-hosted runners, since GitHub runs it free and it is async; only the `release` queue's candidates and private repositories' nightly run on Kixel Quest hosts (rejected: Linux nightly legs on our hosts, which spends our CPU on async work; blocking on native macOS/Windows hosts now).
- ✅ Decided 2026-11-28 (maintainer, the recorded decision): a public repository's `release` candidates run their macOS and Windows legs on GitHub-hosted runners until our own macOS/Windows hosts exist, revisited once [capabilities](/quest/m2/capabilities.md) lands; a public repository's release builds may use GitHub's runners (rejected: our hosts only, which blocks releases until those hosts exist; dropping those legs).

Decided 2026-11-30 (maintainer, `/quest-plan` of the cross-repo CI plan in host configuration, after measuring 30 days of CI across every Quest repository: about 24,000 job-hours, 96% on GitHub-hosted runners, and nightlies red on almost every run in moq, rust2 and several rind and quest workflows):

- ✅ Throttled coalescing: start a run when `main` changed and a per-repository minimum interval (`nightly_interval` in `quest.toml`, default 6 h) has passed since the last start (rejected: continuous back-to-back runs, about 12x today's cost and most of the organizations' 60-job hosted concurrency for moq alone; daily runs skipped when `main` is unchanged, which saves almost nothing since `main` changed on 29 of 31 nights). A failure names its batch, the commits since the last tested one, so triage starts from that batch's PRs.
- ✅ A red nightly task blocks release until it is fixed; no quarantine list (rejected: a reviewed `quest.toml` quarantine list; automatic quarantine after N red runs). Until this queue exists, every `release` ruleset requires the coarse `kixel.quest release` check, once [release candidate checks](/quest/m0/ci/release-candidate-checks.md) makes it hold by target branch.
- ✅ Repositories without a `release` branch ship only a nightly-green `main` commit (rejected: a `release` branch everywhere; gating only repositories with one).
- ✅ Public `release` queue candidates' Windows legs run on our own Windows runner, which amends the 2026-11-28 choice for Windows only; macOS stays hosted. No `main` queue waits on Windows. Today's release-candidate legs that run on pull requests into `release` stay hosted, since a fork's pull request can reach them, until that repository's `release` lands through this queue.
- ✅ Interim before this ships: [nightly batch](/quest/m0/ci/nightly-batch.md) gives every repository the cadence through a shared GitHub Actions step (rejected: waiting for this quest).

Amended 2026-12-01 (maintainer, settling the per-repository plans; see [release candidate checks](/quest/m0/ci/release-candidate-checks.md)):

- ✅ Every release candidate runs the release checks itself: `release` queue candidates, including backports, release-plz pull requests in the `main` queue, and direct cuts on the commit they publish. This replaces "ship only a nightly-green `main` commit" above, and the coalesced nightly becomes signal and alerts only (rejected: releasing a commit a scheduled run found green).
- ✅ The release checks are the `release-gate` tier less interop and weekly suites, aimed at about 20 minutes on our runners with aggressive caching, with no hard limit (rejected: the full all-arch nightly per candidate).
- ✅ Weekly suites are signal only.
- Agent: dropped the 2026-11-30 agent choice to pass a `main -> release` candidate whose tree equals a nightly-green `main` commit without rerunning; the remote task cache gives the same reuse per task.

Implementation notes:

- `quest.toml`'s tiers chain (`TASK_TIERS` in `packages/core/src/core/manifest.ts`), so a `release-gate` run includes every `nightly` task. Give the manifest a way to keep a nightly task out of release checks, such as interop, and a `weekly` tier no other tier includes, before the release queue runs `release-gate`.
- Coalesce `nightly` per repository on the default branch in the Repository DO: start a run only when `main` moved past the last tested commit and `nightly_interval` has passed since the last start; if a newer `main` commit arrives while one run is active, replace any queued pending commit rather than running every intermediate commit. Record each run's batch (last tested commit to its head) for triage. Emit failures into the [alert hub](/quest/m0/alerts/README.md) under `namespace = 'nightly'` (`source = 'runner'`, `fingerprint = ref`, skipping duplicate `ci` ingestion for Kixel Quest-dispatched runs per [ci-runs](/quest/m0/alerts/ci-runs.md)), and auto-resolve open nightly alerts when a subsequent run on that ref passes.
- When `release` queue builds a `main -> release` candidate, honor the merge method (`merge` commit for `main -> release` so `release` preserves `main`'s history and the next release PR diffs only new commits, matching `host configuration/bin/repo-settings`'s `RELEASE_BRANCH_RULESET`).
- Reuse the task cache ([Share task results across hosts](/quest/m0/ci/task-cache-remote.md)) when available so a `main -> release` PR whose head already passed nightly skips every unchanged task. `packages/web/src/tasks.ts` records passes only from `push` and `schedule` OIDC runs, since a `workflow_dispatch` takes inputs no review covered, so a public repository's nightly dispatched to GitHub records nothing as is: admit a dispatch the Kixel Quest App itself sent (its OIDC `actor`), with inputs the Worker chose, when wiring the dispatch.

Tests: against a fake Worker and fake GitHub, verify pushes to `main` within `nightly_interval` start no run, and pushes during an active run coalesce into one pending newest commit; each run records its batch; a failing nightly fires the failure alert and holds no release; a `release` candidate and a release-plz candidate each run the release checks and land only when they pass, skipping tasks the task cache holds; a public repository's nightly is dispatched to its GitHub workflow and never leased to a host; a clean `release` candidate runs native Linux and Windows tasks and dispatched macOS tasks, waits for all, and lands as a merge commit; a dropped `release` candidate triggers the fixer.

## Required

- [Native Linux CI runner](/quest/m1/ci/runner.md) - runs the `release` queue's Linux legs and private repositories' nightly
- [Incoming alert hub, nightly run alerts, and Discord forwarding](/quest/m0/alerts/README.md) - stores and deduplicates nightly failure alerts without duplicating Kixel Quest-dispatched GitHub runs

## Related

- [Nightly batch](/quest/m0/ci/nightly-batch.md) - the interim cadence this replaces
- [Every release candidate runs its release checks](/quest/m0/ci/release-candidate-checks.md) - the interim release gate this replaces
- [Full nightly in the merge queue](/quest/m2/nightly-in-queue.md) - the end state once cached nightly tasks are cheap
- [Share task results across hosts](/quest/m0/ci/task-cache-remote.md) - lets an on-demand release gate skip tasks already passed on the same nightly commit
- [Reviews and platform runs over the Kixel mesh](/quest/m2/capabilities.md) - long-term replacement for GitHub Actions macOS and Windows legs
- [Automated alert and nightly triage agents](/quest/m1/alert-triage.md) - investigates and fixes or escalates coalesced nightly failures
