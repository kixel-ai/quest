# [M] Add quest-land preflight checks, failure attribution, and drop/red-quest alert webhooks

## Goal

Cut merge-queue drop recovery time (median 2.2–2.5h, p90 14–17h across 938 drops in 14d), make `failed_checks` drops diagnosable in ClickHouse, and close the autonomous recovery loop in `quest-land` by adding fast pre-batch conflict and `## Caused by` preflight checks, recording failing job/unit names on `failed_checks` drops, and emitting structured webhook alerts on PR drops and newly landed `red/` or `landing/` quests.

Non-goals: building or hosting the alert receiver itself (owned by host configuration), changing GitHub ruleset requirements, or touching the collaborator permission lookup already fixed in `#2133` and `#2136`.

## Plan

Decided 2026-12-22 (maintainer, `/quest-plan` factory audit): ✅ unify queue-drop and red/landing-quest recovery onto one webhook trigger contract (`--alert-url`), add fast preflight checks, and record structured failing-job/unit attribution on `failed_checks` drops (rejected: keeping drop alerts draft-only; duplicating the `#2133`/`#2136` permission fix).

Observed 14-day baseline (`queue_events`, 2026-12-08 to 2026-12-22):
- 938 queue drops across active repos; ~96% of conflict/failed-check drops eventually landed later, after a **median of 2.2–2.5h and p90 of 14–17h** waiting for an interactive `/quest-run` coordinator to notice and re-iterate them.
- 157 of 433 `moq-dev/moq` queue builds failed since Dec 17, but `queue_events.reason` records only opaque `failed_checks` with no failing job or `quest: <unit> failed` attribution.

Implementation:
1. **Fast pre-batch preflight (`packages/land/src/land-queue.ts`):**
   - Validate `## Caused by` lines and test-merge each newly armed pick against the current base locally *before* adding it to a candidate batch, ejecting hopeless conflicts or malformed `## Caused by` lines immediately instead of waiting behind an in-flight batch.
   - Keep deterministic base-merge + `[land.generated]` + `prune_empty_epics` recovery intact when configured.
2. **Structured failure attribution on `failed_checks` drops (`packages/land/src/land-events.ts`, `packages/core/`, `packages/server/`):**
   - Include the failing job name(s), failed step, and parsed `quest: <unit> failed` unit(s) (already extracted for the PR drop comment) in the `queue_events` ingest payload so ClickHouse can aggregate *why* queue builds fail across repositories.
3. **Optional webhook emission (`--alert-url`, `QUEST_ALERT_TOKEN`):**
   - Add an optional `--alert-url <url>` flag (reading bearer auth from `QUEST_ALERT_TOKEN` / credential file) to `quest-land`.
   - Emit structured JSON alerts (matching the alert receiver contract: `source`, `key`, `title`, `repo`, `body`, `url`, `ref`, `event`) asynchronously and non-blockingly when:
     - a PR is dropped from the queue (`merge_conflict`, `failed_checks`, `checks_timed_out`, `caused_by`, `unanswered_signal`) after deterministic watcher recovery does not resolve it;
     - `land-watch-red.ts` or `land-watch-landing.ts` opens or lands a `red/` suite or `landing/` regression quest.
   - Key a `red/` quest's alert `ci:<owner/repo, lowercase>:<workflow name>:<ref>` from the scheduled run that filed it, matching [the CI alert workflow](/quest/m0/ci/reusable-ci-alert.md), so the receiver puts both in one thread. `land-watch-red.ts` keeps only the run's `workflow_id` today, so carry its name too.
   - Deduplicate per `(repo, pr, head_sha, reason)` or `(repo, quest_path, commit)` in daemon state so polling restarts never re-fire the same alert; log and continue on webhook delivery failure so queue progress never stalls.
4. **Verification:** Add unit/integration tests in `packages/land/test/`, `packages/server/test/`, and `test/` covering preflight ejection, structured failure attribution, and webhook payload/dedupe/non-blocking delivery. Run `just check` and `just test`.

## Related

- [Ship a reusable CI alert workflow targeting webhook receivers](/quest/m0/ci/reusable-ci-alert.md) - routes scheduled/push CI failures to the same webhook receiver
- [Add /ingest/alerts telemetry and remediation funnel visibility on kixel.quest](/quest/m1/alert-telemetry-ingest.md) - tracks outcomes and MTTR of emitted alerts
