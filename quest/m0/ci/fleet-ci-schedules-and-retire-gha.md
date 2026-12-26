# [M] Move nightly/weekly schedules and promotion refreshes to fleet CI and retire self-hosted GHA callers

## Goal

Move scheduled `nightly`/`weekly` native-matrix runs and daily `main -> stable` promotion refreshes into the fleet CI scheduler, then cut `kixel-ai/quest` itself over and delete `kixel-ai/quest`'s own obsolete GitHub Actions caller workflows (while keeping shared reusable workflows intact until downstream repositories cut over):

- **Scheduler-owned `nightly` and `weekly` suites (`packages/land`):**
  - Run daily `nightly` and weekly `weekly` native hardware matrices (`linux/aarch64`, `linux/x86_64`, `linux/armv7`, `macos/aarch64`, `windows/x86_64`, GPU capabilities) on `main` using the fleet worker pool at low priority (`nightly`/`weekly` below `main` and `stable` merge gates).
  - Track per-`(repository, suite, commit)` verdicts directly in scheduler state and ClickHouse (replacing `scripts/nightly/batch.ts`'s 60-request GitHub REST history scanning and `quest-checkpoints-*` artifact handoffs for fleet-scheduled repos), skipping suites already verified green at the current `main` tip or unaffected by path filters, and filing red release-gating suites directly through `quest-land`'s existing red-suite quest filer (and alerting on failures).
  - Support manual on-demand dispatch and single-task bisects via CLI (`quest ci trigger` / scheduler API) without GitHub Actions `workflow_dispatch`.
- **Daily `main -> stable` promotion & `stable -> main` back-sync orchestration:**
  - Respect the settled 2026-12-23 **at-most-once-a-day** cadence: run `main -> stable` promotion reconciliation once per day after the daily nightly matrix passes at a `main` SHA (plus manual CLI/API trigger for urgent cuts, never churning the Promotion PR after every individual `main` landing). Run the stock trial-merge + version-preview (or repo cut builder) directly from `quest-land` to refresh `quest-sync/main-to-stable -> stable` (manual maintainer merge only, closing stale promotion PRs when trees match) and open/update `quest-sync/stable-to-main -> main` when `stable` advances.
  - Keep `stable` `release-gate` queue candidates running the full native matrix on the fleet scheduler, reusing warm task-cache passes from `main`'s green runs across all five platforms (including `mise`-cached Windows tasks).
- **Cut over `kixel-ai/quest` & retire its own obsolete GHA callers:**
  - Cut `kixel-ai/quest` itself onto direct fleet CI (`linux/aarch64` primary `main` gate; native `linux/x86_64`, `macos/aarch64`, and `windows/x86_64` on scoped `main` tasks, daily nightly, and `stable` `release-gate`).
  - Delete only `kixel-ai/quest`'s own obsolete caller workflows: `.github/workflows/queue.yml`, `.github/workflows/queue-build.yml`, and `.github/workflows/windows.yml`, and update `.github/workflows/alert.yml` (removing `Windows` from its `workflows:` list) and `scripts/release/release-plan.ts`.
  - **Keep** `.github/workflows/gate-macos.yml` (still called by `release.yml` before publishing releases), external-release / OIDC / Nix-cache workflows (`release.yml`, `install-check.yml`, `npm-publish.yml`, `nix-cache.yml`, `nix-cache-publish.yml`, `ci-alert.yml`), **and** shared downstream workflows/actions (`.github/actions/queue-run`, `batch.yml`, `platform.yml`, `promote.yml`, `scripts/nightly/`) intact until downstream repositories finish cutting over (file a follow-up issue to delete the shared GHA workflows once no consumer references them).

Non-goals: moving external release publishing (`release-plz`, GitHub Releases, npm trusted publishing) off GitHub-hosted Actions, deleting shared downstream GHA workflows before downstream repositories cut over, or cutting over downstream repositories inside this PR.

## Plan

Decided 2026-12-25 (maintainer, `/quest-plan` of hardware-native fleet CI and `just` replacement; retires `quest/m2/nightly-in-queue.md`, recorded in [2026-12-25-fleet-ci-and-quest-run.md](/docs/decisions/2026-12-25-fleet-ci-and-quest-run.md)):

- ✅ Move `nightly`/`weekly` schedules and daily `main -> stable` promotion refreshes into the fleet CI scheduler, keeping GitHub Actions strictly for external releases, npm OIDC, Nix cache OIDC, and untrusted contributor PRs (rejected: keeping GHA `schedule:` triggers for nightlies and promotion refreshes; keeping the separate `quest/m2/nightly-in-queue.md` GHA coalesced-nightly retirement quest).

Implementation guidance:

1. **Scheduler cadence & verdict tracking (`packages/land/src/`):**
   - Add daily `nightly` and weekly `weekly` schedule loops per watched repository in the fleet scheduler, reading each repository's `[tests.*]` tiers and platforms from `main`'s `quest.toml` via `loadQuestManifest`.
   - Record `(repo, suite, baseSha, headSha, verdict, finishedAt)` in scheduler state + ClickHouse; skip scheduling a suite when `headSha` is already green or path-unaffected (and let leased target workers take remote task-cache hits fast without running commands when unchanged).
   - Feed failed `release_gate = true` nightly suites straight into `land-watch-red.ts` (replacing GitHub Actions workflow-run log scraping for fleet-scheduled repos) and emit structured `red_suite` alerts.
2. **Daily promotion & back-sync triggers (`packages/land/src/`):**
   - Port the pure trial-merge, stale-PR close, version-preview, and cut-builder contracts from `scripts/nightly/promote.ts` into `packages/land` so the daily nightly completion triggers promotion reconciliation once per day (plus manual dispatch for urgent cuts) without an extra GitHub Actions workflow or per-repo `PROMOTION_TOKEN` secret (using the queue App's existing scoped token).
   - Keep `weekly` tasks completely excluded from promotion and `release-gate` verdicts.
3. **`kixel-ai/quest` cutover & caller cleanup:**
   - Verify `kixel-ai/quest` runs green on the fleet scheduler across `linux/aarch64`, `linux/x86_64`, `macos/aarch64`, and `windows/x86_64`, then update branch rulesets to require the fleet Check Run contexts and delete only `queue.yml`, `queue-build.yml`, and `windows.yml` (updating `alert.yml`, `scripts/release/release-plan.ts`, `docs/github-actions.md`, `docs/merge-queue.md`, `docs/fleet-ci.md`, and `CONTRIBUTING.md`). Keep `gate-macos.yml` for `release.yml` and keep shared downstream workflows/actions intact, filing a follow-up issue for removing them after downstream repos migrate.
4. **Tests (`packages/land/test/`):**
   - Verify daily/weekly scheduling respects priority below merge-queue candidates, skips already-green heads without GitHub REST polling, files red-suite quests on `release_gate = true` failures (ignoring `release_gate = false` and `weekly`), enforces once-a-day promotion reconciliation (never churning the Promotion PR after intermediate `main` landings), refreshes or closes `quest-sync/main-to-stable -> stable` accurately on green verdicts, and opens/closes `quest-sync/stable-to-main -> main` back-sync PRs.

## Required

- [Ship central fleet CI scheduler and pull-based workers](/quest/m0/ci/fleet-ci-scheduler-and-workers.md) - provides the scheduler, worker pool, Check Run reporting, and direct merge-queue execution

## Related

- [Uniform main/stable promotion, release-gate queue, and back-sync contract](/quest/m0/ci/release-check-target.md) - validates and rolls out the `main`/`stable` promotion, scheduled publish, backport, and back-sync contract on top of this scheduler
- [Spike main/stable promotion on rind](/quest/m0/ci/spike-stable-release-plz.md) - exercises this scheduler's daily nightly and promotion refresh end-to-end on `kixel-ai/rind`
