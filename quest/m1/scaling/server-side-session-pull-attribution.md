# [M] Send reached branches with each session and drop host updatedPulls()

## Goal

`quest records flush` makes no GitHub `/pulls?state=all` request: hosts upload the branches each session reached, and `kixel.quest` names its PRs, which it already does for any session sent without one.

Non-goals: migrating `token-max` into `quest` (tracked in [kixel-ai/quest#2358](https://github.com/kixel-ai/quest/issues/2358)), uploading raw session transcripts to ClickHouse, or changing local transcript retention (managed in host configuration).

## Plan

Decided 2026-12-25 (maintainer, `/quest-plan` scaling audit): ✅ match unattributed session branches server-side in `kixel.quest` against webhook-ingested `pulls` and delete `updatedPulls()` from CLI hosts (rejected: querying `POST /ingest/pr-state` client-side per flush; keeping `updatedPulls()` with a capped lookback window).

The server half is in place: `/ingest/records` takes `reachedBranches` and `roleExplicit`, and `v_session_attribution` (`packages/server/migrations/views/sessions.sql`) resolves PRs and roles each minute into the table `v_sessions` joins. Hosts update hourly and apart from the server, and a server without the fields answers 400, which quarantines each record for good, so nothing may send them before it is deployed.

- **Send the fields** (`packages/cli/src/telemetry/{sessions,records,send}.ts`):
  - `reachedBranches` holds one entry per branch and repository the checkout pushed to, with the same `first` and `last` for each repository since the server groups on them, and the start branch with `first` and `last` at the session's start. A `pull` recorded on a branch goes in one entry when its URL is in this repository. Leave the branch out when that PR is in another.
  - A review whose round recorded on no PR sends the branch it reviewed, with the pushed repository, in place of any same-named one from its transcript.
  - Send `[]` when it reached none, since the server reads a missing field as the whole session spent on `branch`.
  - `roleExplicit` is true for a review pin's role, a detected review, or one `quest records route --role` kept, and false otherwise.
  - `pulls` holds only PRs known on this host: a review pin's, when in this repository.
- **Delete** `updatedPulls()`, the heads matching on it (`headed()`, `attribute()`, `pullsOf()`), the read cursor, and the resend of sessions whose branch headed no PR. Keep the resend that reprices an incomplete record.
- Two results change: a branch that heads PRs from two pushed forks names neither, and a review's sub-agent keeps the review's target from any checkout.
- Drop both fields from `Unsent` in `packages/server/test/wire/records.ts`.
- `tests/e2e/attribution.test.ts` compares the view with the CLI matcher this deletes. Keep its rules as the test's own reference matcher.
- Verify that a flush makes no `/pulls` request, that `server-skew` passes, and that a session whose PR opens after its last upload reads that PR from `v_sessions`.
- Update `docs/telemetry/flush.md` and `docs/telemetry/session-records.md`.

## Waiting

- kixel-ai/quest: the server with migration 18 is deployed; `quest query "SELECT max(version) FROM schema_migrations"` prints 18 or more

## Related

- [kixel-ai/quest#2358](https://github.com/kixel-ai/quest/issues/2358) - `token-max` session reading migration into `quest`
- [Compact quest_snapshots, partition hot ClickHouse tables with TTLs, and back ui_* views with Materialized Views](/quest/m1/scaling/clickhouse-compaction-partitions-ttls-and-mvs.md) - partitions `sessions` and `pulls` read by `v_session_pulls`
