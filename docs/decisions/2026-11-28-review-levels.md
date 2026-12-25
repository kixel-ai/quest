# Rank reviewers, writers, and advisors by review level

Status: Superseded

Superseded by:

- [Require two cross-family review seats](2026-12-05-two-cross-family-seats.md)
- [Delete risk tiers and shipped audits, then the diff-size bump](2026-12-10-delete-risk-tiers.md)
- [Route on subscription cost and quota](2026-12-12-subscription-cost-routing.md)

Supersedes:

- [Ship one fixed model ladder per quest size](2026-11-22-fixed-model-ladder.md)
- [Seat reviewers by size plus risk](2026-11-27-size-risk-reviewer-ladder.md)

## Record

Amended 2026-11-28 (maintainer, `/quest-run`), replacing the 7-rung ladder
above, the 2026-11-25 rule that a head fails as an outage while either of
its seats cannot run, and the 2026-11-25 and 2026-11-26 writer and advisor
orders: ✅ A PR's
review level is its size, one step down for low risk, one up for high risk (amended 2026-12-10 below: risk-tier shifting deleted),
and one up for a stall (amended 2026-12-05: stall step-up removed; `±1` rung exploration reaches `XXS` and `XXL`), at most `XXL`. A stall after that step, or any stall at `XXL`, hands the PR back to
the maintainer with `/quest-advice` offered, until the level-escalation A/B
shows climbing further pays (amended 2026-12-05: replaced by Round 2+ cross-check/tiebreaker and A/B deleted). Neon and Fable run at the same effort, every Codex model one step
higher, and Neon and Fable never at low. Codex leads reviews, Neon
then Fable advice, and Claude writing; every ladder's fallbacks are a plain
priority order, with models from a vendor the level already seats last on the
list rather than behind a condition. Each ladder fills
its seats from the models that can run, records each skip, and fails as an
outage only when fewer can run than the level has seats, except that a
writer at its usage limit waits (amended 2026-12-03: a writer at its usage limit hands its quest or PR to the next writer, and an armed PR counts in its arm whoever continues it, [kixel-ai/quest#1310](https://github.com/kixel-ai/quest/pull/1310)); 25% of PRs skip each ladder's first model (amended 2026-12-05: replaced on `REVIEWS` by symmetric `25% -1 / 25% +1 / 50% nominal` rung exploration; amended 2026-12-06: removed on `WRITERS` and `ADVICE`, [kixel-ai/quest#1526](https://github.com/kixel-ai/quest/pull/1526)), drawn once per PR
from a hash only to give the other models samples, and readouts attribute each result to the model and effort that ran, so no arm field goes on the wire. Review levels, as seats then fallbacks in order (amended 2026-12-05 below: 2 cross-family seats on every level `XXS`–`XXL` with zero fallback): `XXS` Sol `medium`, then
Opus `medium` (amended 2026-12-03: Grok dropped from the ladder and its reviewer removed); `XS` Sol `high`, then Opus `medium`; `S` Sol
`xhigh`, then Opus `high`; `M` Sol `xhigh` + Opus `medium`; `L` Sol `xhigh` + Opus `high`; `XL` Astra `high` +
Opus `xhigh`; and `XXL`, the ceiling, Astra `xhigh` + Opus `xhigh` (amended 2026-12-03: Neon and Fable dropped
from every review level and no level from `M` up falls back, keeping Neon's usage for the maintainer, since Neon raised few valid findings the
other seats missed and Fable fewer than Opus at several times the cost; amended 2026-12-04: Sol's third seat dropped from `XL` and `XXL`, capping every level at two seats, and Round 2+ runs in fresh scoped CLI sessions);
advice runs Neon, then
Fable, then Astra (amended 2026-12-11 below: Astra 6.3 ahead of Fable; landed in `packages/cli/src/review/models.ts`); and
Opus or Sonnet writes, with Sol only where Claude can't run or the skip picks
it ([kixel-ai/quest#1012](https://github.com/kixel-ai/quest/pull/1012); amended 2026-12-07 below to pilot Neon high ahead of Sol on `L` and `XL`) (rejected: the 0–6 rung
numbering; stepping up on every stall until `XXL`; fallbacks gated on which
vendors are missing; Grok at `XS` or as an `XS` writer; waiting on usage limits
for reviews, advice, and audits; Sol-first or Claude-only writers; a
separate `ADVICE.md` config; a skip-arm wire field).
