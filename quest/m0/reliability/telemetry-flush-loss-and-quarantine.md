# [M] Isolate poison-pill ingest refusals, retry missing transcripts, and preserve host-metric attribution

## Goal

Prevent `quest records flush` from silently dropping valid session records, hold-ended notices, and repository attribution while exiting `0` by isolating per-item `400`/`413`/`422` refusals into quarantine, giving missing transcripts a retry pass, holding host-metric uploads when coverage lookup fails, and not suppressing retry passes after failed steps.

Non-goals: retiring deprecated `host-metrics` fields (owned by [slim-host-metrics-and-sender.md](/quest/m1/slim-quest/slim-host-metrics-and-sender.md)) or changing server HTTP status contracts.

## Plan

- **Bisect and quarantine poison-pill records and holds (`packages/cli/src/telemetry/send.ts`, `packages/cli/src/pr/hold-owners.ts`, `packages/core/src/record.ts`)**:
  - Mirror `packages/server/src/rows.ts`'s integer and `DateTime64` range checks (`whole`/`u32`/`u64`/`instant`) in per-record/per-hold validation run **before** chunking, routing any individually unfit record straight to `<stateDir>/quarantine/` with the validation error instead of throwing in `post()` and wedging the entire group in backoff.
  - In `postIngest` (`send.ts`), when a multi-record chunk still receives HTTP `400` or `413` from the server, bisect (split in half and retry) down to individual failing records so every valid sibling record still lands in ClickHouse, and move only the refused record(s) to `<stateDir>/quarantine/` with the server's error reason instead of silently deleting the whole group.
  - When `response === null` in `sendTo` (`send.ts`), still run `resendsDue` and advance `writeCursor` only for records that actually succeeded rather than discarding `remember()` state for the group.
  - Apply the same per-item bisect and quarantine on HTTP `400`/`413`/`422` for multi-hold repository batches in `packages/cli/src/pr/hold-owners.ts` so one clock-skewed or `goneElsewhere` hold never drops innocent holds in the same repository batch.
- **Give missing transcripts one retry pass (`packages/cli/src/telemetry/send.ts`)**:
  - When a queued stop is absent from `token-max sessions` (`missing`), retry it once on the next flush pass (mirroring `incompleteTrees`'s `retriedRead` flag) before dropping it, preventing silent session loss from transcript flush races.
- **Preserve host-metric repository attribution and surface skipped log lines (`packages/cli/src/telemetry/host-logs.ts`)**:
  - In `drainQueue`, if `coveredRepositories()` fails due to a transient network/server error, treat the pass as retryable (back off and keep queued files on disk) instead of passing `null` to `coveredOnly()` and uploading every `gateRuns`/`cacheSavings` entry with `repository: null`.
  - In `drainLog`, count and report skipped malformed or expired JSONL lines in the flush notes instead of silently swallowing `parseHostLogEntry` errors while advancing the cursor.
- **Do not mask failed passes with `RECORDS_INTERVAL` (`packages/cli/src/telemetry/flush.ts`)**:
  - Only write `passedPath` when all pass steps succeed (`ok === true`), or track per-step failure backoff separately so a manual `quest records flush` after a failed step retries immediately instead of exiting `0` for 15 minutes.
- **Verification**: add unit tests in `packages/cli/test/{send,flush,host-logs,hold-owners}.test.ts` covering poison-pill bisect/quarantine for sessions and holds, 1-pass missing-transcript recovery, failed `coveredRepositories()` keeping queued host metrics intact, and failed flush passes not throttling the next due flush; run `just check` and `just test`.

## Related

- [Contract the host-metrics wire to gate runs and admission waits once every sender has upgraded](/quest/m1/slim-quest/slim-host-metrics-and-sender.md) - also modifies `packages/cli/src/telemetry/host-logs.ts`
- [Telemetry, experiment, and accounting accuracy](/quest/m0/accounting-accuracy/README.md) - sibling audit quests on ClickHouse and experiment views
