# [S] Dispute ruling telemetry

## Goal

`quest usage` and Kixel Quest report, per reviewer seat model, how often the ruling on a disputed finding sided with the writer/peer or the raising reviewer, with N and a Wilson 95% interval, so a gate on reviewer findings is relaxed only on evidence. A ruling is a Round 2+ tiebreaker dismissal or uphold ([Round 2+ cross-check and tiebreaker](https://github.com/kixel-ai/quest/pull/1499)), or the maintainer's attested `quest review --accept`.

Non-goals: the Worker's storage and views.

## Plan

Split 2026-11-30 from the decision telemetry quest, whose asked decisions landed in [kixel-ai/quest#1053](https://github.com/kixel-ai/quest/pull/1053).

Decided 2026-11-30 (maintainer, /quest-run on [#1061](https://github.com/kixel-ai/quest/pull/1061#issuecomment-7269933238)), amended 2026-12-05 (`/quest-plan`): ✅ derive rulings from `/reviews` posts rather than separate `review-dispute` decision records: `quest usage` counts each dispute once, using the same-upload tiebreaker ruling when it settles the dispute directly and using the later maintainer `--accept` disposition (retaining the tiebreaker ruling as context) when the dispute was handed back, while [cross-host stall detection](/quest/m0/advise-stop-sender.md) and its [server ingest](https://github.com/kixel-ai/quest/pull/1507) extend `PostedDispute` on `/reviews` to carry peer refutations and tiebreaker rulings/models and the decision schema drops its dispute fields ([decision schema](/quest/m0/telemetry/decision-schema.md)) (rejected: a `review-dispute` decision posted per ruling, duplicating the run under a writer session `quest review` does not know; dropping the quest).

Nothing persists extended tiebreaker disputes on `/reviews` yet: [Round 2+ cross-check and tiebreaker](https://github.com/kixel-ai/quest/pull/1499) produces the tiebreaker rulings and emits same-upload `"refuted"` outcomes for dismissed `medium` findings, [cross-host stall detection](/quest/m0/advise-stop-sender.md) posts the extended `disputes[]` entries to `/reviews` once [ingest](https://github.com/kixel-ai/quest/pull/1507) stores them, and an attested `--accept` already posts its run as `findings accepted`.

Agent's choices:

- **Attribution:** each ruling, as `quest usage` derives it, names the disputed finding's round as `harness:session:round`, the raising seat from its round, the cross-checking peer and tiebreaker model (when ruled by tiebreaker), and the writer from the PR's newest `Implementer:` line at the ruling.
- **Maintainer hand-backs count too:** a hand-back on a `high` finding or `redesign` flag that the maintainer then settles via attested `--accept` is ruled by the maintainer.

Tests: each ruling links to its round and seats; `quest usage --json` reports per-reviewer-seat dispute win rates with N and their intervals.

## Required

- [Cross-host score-progress stall detection and verdict invariant](/quest/m0/advise-stop-sender.md) - posts the tiebreaker disputes and binding rulings this reads
- [Quest usage reads posted reviews from Kixel Quest](/quest/m0/telemetry/usage-reviews.md) - gives `quest usage` the posted runs a ruling is read from
