# [M] Coalesced nightly runs and release merge queue

## Goal

Kixel Quest drives the full post-merge and release gating lifecycle directly from each repository's `quest.toml`:

- **Coalesced all-arch `nightly` on `main`:** scheduled (or coalesced post-merge, keeping at most one active run and one pending newest `main` commit) runs execute all `nightly` tasks (`--all` unscoped across Linux, macOS, Windows, slow suites, and benchmarks), ingest JUnit and `metrics.json` into Kixel Quest, push `cache` flake outputs, and emit nightly failures into Kixel Quest's [alert hub](/quest/m0/alerts/README.md) under reserved `namespace = 'nightly'` (`source = 'runner'`, `fingerprint = ref`) (feeding [alert triage](/quest/m1/alert-triage.md), Discord/Web Push notifications, and dashboard anomaly summary, allowing repositories to retire per-repo `alert.yml` workflows; no in-worker statistical bisector or metric auto-filer per drop auto-filers).
- **`release` merge queue:** for repositories whose `quest.toml` sets a `release` branch (such as `moq` and `a private deployment`), the same merge queue Durable Object serves `release` (for example `main -> release` PRs), running that repository's full all-arch `nightly` + `release-gate` tasks on demand and gating `kixel.quest release` (`src/release.ts`) on required nightly results passing for the target commit, landing as a merge commit when green and dispatching the fixer when dropped.
- **Where it runs:** a public repository's `nightly` runs every OS on GitHub-hosted runners through one thin shared GitHub Actions workflow, and a private repository's runs on Kixel Quest hosts; the `release` queue's candidates, a synchronous gate, run their Linux legs on Kixel Quest hosts and a public repository's macOS/Windows legs on GitHub-hosted runners until our own macOS/Windows hosts exist. Either way JUnit and `metrics.json` flow back into Kixel Quest.

## Plan

Decided 2026-11-26 (maintainer, `/quest-plan`, see the [CI epic](/quest/m1/ci/README.md)), amended 2026-11-29 after dropping the in-worker bisector/auto-filer (drop auto-filers):

- ✅ Treat `release` as the exact same merge queue as `main`, running the repository's full all-arch `nightly` suite on demand (plus any `release-gate` dry-runs and `kixel.quest release` gated on required nightly pass results), rather than maintaining separate bespoke release-gate orchestration per repo.
- ✅ Decided 2026-11-27 (maintainer, runner audit, replacing the 2026-11-26 choice of Linux nightly legs on hosts): public repositories' nightly runs entirely on GitHub-hosted runners, since GitHub runs it free and it is async; only the `release` queue's candidates and private repositories' nightly run on Kixel Quest hosts (rejected: Linux nightly legs on our hosts, which spends our CPU on async work; blocking on native macOS/Windows hosts now).
- ✅ Decided 2026-11-28 (maintainer, the recorded decision): a public repository's `release` candidates run their macOS and Windows legs on GitHub-hosted runners until our own macOS/Windows hosts exist, revisited once [capabilities](/quest/m2/capabilities.md) lands; a public repository's release builds may use GitHub's runners (rejected: our hosts only, which blocks releases until those hosts exist; dropping those legs).

Implementation notes:

- Coalesce `nightly` per repository on the default branch in the Repository DO: if a newer `main` commit arrives while one nightly run is active, replace any queued pending commit rather than running every intermediate commit. Emit failures into the [alert hub](/quest/m0/alerts/README.md) under `namespace = 'nightly'` (`source = 'runner'`, `fingerprint = ref`, skipping duplicate `ci` ingestion for Kixel Quest-dispatched runs per [ci-runs](/quest/m0/alerts/ci-runs.md)), and auto-resolve open nightly alerts when a subsequent run on that ref passes.
- When `release` queue builds a `main -> release` candidate, honor the merge method (`merge` commit for `main -> release` so `release` preserves `main`'s history and the next release PR diffs only new commits, matching `host configuration/bin/repo-settings`'s `RELEASE_BRANCH_RULESET`).
- Reuse the task cache ([Share task results across hosts](/quest/m0/ci/task-cache-remote.md)) when available so a `main -> release` PR whose head already passed nightly skips every unchanged task. `packages/web/src/tasks.ts` records passes only from `push` and `schedule` OIDC runs, since a `workflow_dispatch` takes inputs no review covered, so a public repository's nightly dispatched to GitHub records nothing as is: admit a dispatch the Kixel Quest App itself sent (its OIDC `actor`), with inputs the Worker chose, when wiring the dispatch.

Tests: against a fake Worker and fake GitHub, verify multiple pushes to `main` coalesce into at most one active plus one pending nightly run; a failing nightly run fires the failure alert and blocks a subsequent `main -> release` PR via `kixel.quest release`; a public repository's nightly is dispatched to its GitHub workflow and never leased to a host; a clean `main -> release` PR runs both native Linux tasks and dispatched macOS/Windows tasks, waits for all to pass, and lands as a merge commit onto `release`; a dropped `release` candidate triggers the fixer.

## Required

- [Native Linux CI runner](/quest/m1/ci/runner.md) - runs the `release` queue's Linux legs and private repositories' nightly
- [Incoming alert hub, nightly run alerts, and Discord forwarding](/quest/m0/alerts/README.md) - stores and deduplicates nightly failure alerts without duplicating Kixel Quest-dispatched GitHub runs

## Related

- [Share task results across hosts](/quest/m0/ci/task-cache-remote.md) - lets an on-demand release gate skip tasks already passed on the same nightly commit
- [Reviews and platform runs over the Kixel mesh](/quest/m2/capabilities.md) - long-term replacement for GitHub Actions macOS and Windows legs
- [Automated alert and nightly triage agents](/quest/m1/alert-triage.md) - investigates and fixes or escalates coalesced nightly failures
