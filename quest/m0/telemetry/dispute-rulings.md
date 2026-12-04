# [S] Dispute ruling telemetry

## Goal

`quest usage` and Kixel Quest report, per reviewer seat model, how often the ruling on a refuted finding sided with the writer or the reviewer, with N and a Wilson 95% interval, so a gate on reviewer findings is relaxed only on evidence. A ruling is a higher level's arbitration after a stall, or the maintainer's attested `quest review --accept`.

Non-goals: the Worker's storage and views.

## Plan

Split 2026-11-30 from the decision telemetry quest, whose asked decisions landed in [kixel-ai/quest#1053](https://github.com/kixel-ai/quest/pull/1053).

Decided 2026-11-30 (maintainer, /quest-run on [#1061](https://github.com/kixel-ai/quest/pull/1061#issuecomment-7269933238)): ✅ derive rulings from the `/reviews` posts, sending nothing new: `quest usage` joins each run's disputes to the rulings posted after them, as the Worker does on its side, and the decision schema drops its dispute fields ([decision schema](/quest/m0/telemetry/decision-schema.md)) (rejected: a `review-dispute` decision posted per ruling, duplicating the run under a writer session `quest review` does not know; dropping the quest).

Nothing rules on a dispute yet: [stall detection](/quest/m0/advise-stop.md) adds the `disputes[]` entries a run posts to `/reviews` and the binding arbitration that closes a finding as `refuted` in the same post, while an attested `--accept` already posts its run as `findings accepted`.

Agent's choices:

- **Attribution:** each ruling, as `quest usage` derives it, names the disputed finding's round as `harness:session:round` and both seats, the reviewer's from its round and the writer's from the PR's newest `Implementer:` line at the ruling.
- **Stall escalations count too:** a step-up that adds no seat rules on nothing, and a hand-back the maintainer then answers is ruled by the maintainer.

Tests: each ruling links to its round and both seats; `quest usage --json` reports writer-vs-reviewer win rates per reviewer seat model with N and their intervals.

## Required

- [Score-progress and dispute stall detection](/quest/m0/advise-stop.md) - posts the disputes and binding rulings this reads
- [Quest usage reads posted reviews from Kixel Quest](/quest/m0/telemetry/usage-reviews.md) - gives `quest usage` the posted runs a ruling is read from

## Related

- [Level-escalation A/B test](/quest/m1/rung-escalation-ab.md) - reads dispute outcomes in its readout
