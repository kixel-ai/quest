# [S] Detect persistent red default-branch and scheduled workflows in /api/health

## Goal

Stop broken release, deploy, and scheduled workflows on default branches from sitting red for weeks unnoticed by adding a workflow red-streak detector to `GET /api/health` over `workflow_jobs` that alerts when a workflow stays red, listing the repository's open `red/` quests beside each streak.

Non-goals: dispatching fix agents directly from `kixel-quest-server` (owned by host health watchdogs and alert receivers) or changing per-repository CI workflows.

## Plan

Decided 2026-12-22 (maintainer, `/quest-plan` factory audit): ✅ add a `/api/health` red-streak check over `workflow_jobs` (ingested since Dec 16) so broken default-branch and scheduled pipelines surface immediately instead of silently failing for weeks.

Observed baseline (2026-12-22):
- Multiple default-branch release/deploy/check workflows stayed continuously red for 1–4 weeks with no owning quest (`hang.live` Deploy 59/59 failed since Nov 27, `web-transport` `release-rs` 64 failures since Nov 28, `swole` Release 52 failures since Dec 12, `klaw` Check 11 straight failures since Dec 15), and red scheduled suites stayed unowned even after a `red/` quest was filed.

Implementation:
1. **Red-streak query in `packages/server/src/health.ts`:**
   - Add a `workflowRedStreaks` check reading `v_workflow_jobs` for completed `push` (default branch) and `schedule` runs across admitted active repositories.
   - Flag any `(repository, workflow_name, event)` whose latest completed run(s) failed (`>= 2` consecutive failed runs, or a single failed release/deploy workflow without a subsequent green run), reporting consecutive failure count, `redSince` timestamp, and latest failing run URL.
   - List the repository's open `red/` quests beside its streaks without claiming one owns the other. `quest_snapshots` stores only path and title, and red quests are named after test suites, so matching by repository would hide a broken Deploy behind an unrelated suite's quest (rejected: an owned/unowned flag).
2. **Dashboard surfacing (`packages/server/dashboards/pages.ts`):**
   - Surface active red streaks, longest first, on `#attention` and `#system/ci`.
3. **Verification:** Add ClickHouse and health-endpoint unit tests in `packages/server/test/` covering green recovery clearing a streak, cancelled/skipped runs ignored, and a streak still reported when the repository has an unrelated open `red/` quest. Run `just check` and `just test`.

## Related

- [Ship a reusable CI alert workflow targeting webhook receivers](/quest/m0/ci/reusable-ci-alert.md) - forwards CI failures directly to automated remediation
