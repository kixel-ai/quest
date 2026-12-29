# [S] Retire stale wire-skew baselines for stopped decisions, quota, session, and review-decision senders

## Goal

Stop claiming in `packages/server/test/wire/` that current CLI senders still call `GET /ingest/review-decisions`, `POST /ingest/decisions`, `POST /ingest/quota`, or emit `turns`, `emptyPolls`, and `person` waits on `POST /ingest/records`, so the next release tag clears `server-skew` for deleting those retired server endpoints and parsers in parallel.

Non-goals: deleting the server endpoints, protocol constants, ClickHouse views, or parsers themselves (owned by [cli-pr-state-client.md](/quest/m1/cli-redesign/cli-pr-state-client.md) and [retire-server-decisions-turns-and-quota.md](/quest/m1/slim-quest/retire-server-decisions-turns-and-quota.md)), or changing `host-metrics` wire baselines (owned by [switch-host-metrics-sender.md](/quest/m1/slim-quest/switch-host-metrics-sender.md)).

## Plan

Decided 2026-12-28 (maintainer, `/quest-plan` parallelism audit): ✅ split wire-baseline retirement out of [cli-pr-state-client.md](/quest/m1/cli-redesign/cli-pr-state-client.md) and [retire-server-decisions-turns-and-quota.md](/quest/m1/slim-quest/retire-server-decisions-turns-and-quota.md) so the next release unblocks both server deletions under `server-skew` (rejected: leaving both quests deadlocked against `v0.39.42`'s stale wire payloads).

Verified on 2026-12-28:

- `packages/cli` already stopped calling `GET /ingest/review-decisions` in [#2496](https://github.com/kixel-ai/quest/pull/2496) (`v0.39.33`), stopped posting `/ingest/quota` in [#2503](https://github.com/kixel-ai/quest/pull/2503) (`v0.39.33`), and stopped posting `/ingest/decisions`, `turns`, `emptyPolls`, and `person` waits in [#2497](https://github.com/kixel-ai/quest/pull/2497) (`v0.39.34`).
- Live ClickHouse confirmed all 8 active fleet hosts (`azure-arm`, `azure-x64`, `desktop`, `fedora`, `kixtop`, `mini`, `nixos`, `windows`) upgraded past those releases by `2026-12-26 11:04 UTC`, with 63+ hours of zero arrivals across `decisions`, `quota_samples`, `quota_requests`, `sessions.empty_poll_turns`, `sessions.timing.active_ms`, `person` waits, and pre-`#2496` `v_review_runs`.
- Under `packages/server/scripts/baselines.ts`, `server-skew` validates `newServer` against the latest release tag (`v0.39.42`), whose `packages/server/test/wire/{http,decisions,quota,records}.ts` still probe and post those retired routes and fields, so deleting any of them fails `server-skew` until a release ships without them.

Implementation details:

- **`packages/server/test/wire/http.ts`**: remove the `GET ${REVIEW_DECISIONS}` probe (lines 41–54) and drop the unused `REVIEW_DECISIONS` import. Leave `INGEST.quota.path` in the `host` set until [retire-server-decisions-turns-and-quota.md](/quest/m1/slim-quest/retire-server-decisions-turns-and-quota.md) removes `INGEST.quota` (empty `payloads` already skips posting to `Unposted` endpoints).
- **`packages/server/test/wire/decisions.ts`**: import `Unposted` from `./shared` and export `export const payloads: Unposted = [];`. Keep `export const canonical` intact (still imported by `packages/server/test/strict.test.ts`, `packages/server/test/github-token.test.ts`, `tests/e2e/e2e.test.ts`, and `tests/e2e/ingest/writers.test.ts` to test the still-live `/ingest/decisions` endpoint until deletion).
- **`packages/server/test/wire/quota.ts`**: import `Unposted` from `./shared` and export `export const payloads: Unposted = [];`. Keep `export const canonical` intact (still imported by `tests/e2e/e2e.test.ts` until `/ingest/quota` is deleted).
- **`packages/server/test/wire/records.ts`**: add `type Unsent = "turns" | "emptyPolls";`, extend `Unemitted` with `"records.waits.kind=person"`, update `canonical` to `satisfies Canonical<Body, Unsent>` and `payloads` to `bodies<Body, Unsent, Unemitted>(...)`, remove `turns` and `emptyPolls` from `canonical[0]`, and remove `person` from the `"records.waits.kind"` variant map (keeping any server-side parser test in `packages/server/test/` or `tests/e2e/` passing explicitly if it relied on `canonical[0]` carrying `turns` or `emptyPolls`).
- **Verification**: run `server-skew`, `just check`, and `just test`. Confirm `newSender` passes against `server-deployed` and `main`, and `newServer` passes against the latest release tag and `main`.

## Related

- [Drop the server's GET /ingest/review-decisions route](/quest/m1/cli-redesign/cli-pr-state-client.md) - unblocked once a release includes this wire-baseline cleanup
- [Retire server decisions, turns, empty polls, and GitHub quota endpoints](/quest/m1/slim-quest/retire-server-decisions-turns-and-quota.md) - unblocked once a release includes this wire-baseline cleanup
