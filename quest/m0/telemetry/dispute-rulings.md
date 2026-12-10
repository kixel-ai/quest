# [S] Dispute ruling telemetry

## Goal

`quest usage` (and a matching read-only ClickHouse view for `quest query`) reports, per reviewer seat model, how often the ruling on a disputed finding sided with the writer/peer or the raising reviewer, with N and a Wilson 95% interval, so a gate on reviewer findings is relaxed only on evidence. A ruling is a Round 1+ tiebreaker dismissal or uphold ([kixel-ai/quest#1499](https://github.com/kixel-ai/quest/pull/1499), extended to Round 1 in [kixel-ai/quest#1715](https://github.com/kixel-ai/quest/pull/1715)), or the maintainer's attested `quest review --accept`.

Non-goals: Grafana dashboard layout (owned by [m1/insight](/quest/m1/insight/README.md)); the legacy Worker's storage and views.

## Plan

Split 2026-11-30 from the decision telemetry quest, whose asked decisions landed in [kixel-ai/quest#1053](https://github.com/kixel-ai/quest/pull/1053).

Decided 2026-11-30 (maintainer, /quest-run on [#1061](https://github.com/kixel-ai/quest/pull/1061#issuecomment-7269933238)), amended 2026-12-05 (`/quest-plan`): ✅ derive rulings from `/reviews` posts rather than separate `review-dispute` decision records: `quest usage` counts each dispute once, using the same-upload tiebreaker ruling when it settles the dispute directly and using the later maintainer `--accept` disposition (retaining the tiebreaker ruling as context) when the dispute was handed back, while [cross-host stall detection](/quest/m0/telemetry/post-review-disputes.md) and its [server ingest](https://github.com/kixel-ai/quest/pull/1507) extend `PostedDispute` on `/reviews` to carry peer refutations and tiebreaker rulings/models and the decision schema drops its dispute fields ([decision schema](/quest/m0/telemetry/decision-schema.md)) (rejected: a `review-dispute` decision posted per ruling, duplicating the run under a writer session `quest review` does not know; dropping the quest).

Nothing persists extended tiebreaker disputes on `/reviews` yet: [kixel-ai/quest#1499](https://github.com/kixel-ai/quest/pull/1499) and [kixel-ai/quest#1715](https://github.com/kixel-ai/quest/pull/1715) produce Round 1+ tiebreaker rulings and emit same-upload `"refuted"` outcomes for dismissed `medium` findings, [post-review-disputes.md](/quest/m0/telemetry/post-review-disputes.md) posts the extended `disputes[]` entries to `/reviews` once [ingest](https://github.com/kixel-ai/quest/pull/1507) stores them, and an attested `--accept` already posts its run as `findings accepted`.

Agent's choices:

- **Attribution:** each ruling, as `quest usage` and a ClickHouse `v_dispute_rulings` view derive it, names the disputed finding's round as `harness:session:round`, the raising seat from its round, the cross-checking peer and tiebreaker model (when ruled by tiebreaker), and the writer from ClickHouse `v_sessions` / `sessionWriters` (`packages/cli/src/usage.ts`) rather than removed `Implementer:` PR-body lines.
- **Maintainer hand-backs count too:** a hand-back on a `high` finding or `redesign` flag that the maintainer then settles via attested `--accept` is ruled by the maintainer.

Tests: each ruling links to its round and seats; `quest usage --json` reports per-reviewer-seat dispute win rates with N and their intervals.

## Required

- [Post review disputes, finding bodies, and round notes to Kixel Quest](/quest/m0/telemetry/post-review-disputes.md) - posts the tiebreaker disputes and binding rulings this reads
