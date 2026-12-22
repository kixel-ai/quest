# [S] Skip the first round's cross-check on XS and S reviews

## Goal

On `XS` and `S` reviews, both seats' first-round findings go straight to the writer, and the peer cross-check and tiebreaker start in Round 2, when a finding is still disputed after the writer answers it.

Non-goals: changing the two reviewer seats at any size, the `M`–`XL` cross-check, contributor security passes, or the `claude-ask` pilot.

## Plan

Decided 2026-12-22 (maintainer, `/quest-plan` factory audit): ✅ keep two seats on `XS` and `S` and skip only the first round's cross-check, superseding for these sizes the 2026-12-09 decision to cross-check from Round 1 ([#1715](https://github.com/kixel-ai/quest/pull/1715)) (rejected: one seat on `XS`, which saves about 0.5% of spend, loses the stall and third-failure advisor that need two seats, and starves the running Claude review pilot of `XS` rounds).

Over the 14 days to 2026-12-22, advising, which holds cross-checks, tiebreakers, and advisor calls, cost $1.1k on `S` and $0.1k on `XS` of about $85k. This saves the first-round part of that. The trade is the writer answering some findings a peer would have refuted.

- In `packages/cli/src/review.ts`, leave `crossCheck` out of a level `XS` or `S` run that reviews Round 1. Later rounds, and any run where a stall or third failure calls the advisor, keep it. `--new` keeps the round count, so it does not earn another skip.
- Leave the skipped round's findings open and undisputed, as after a cross-check that fails, and print that it was skipped so a session does not read it as an outage.
- Update `docs/review.md` and amend the `#1715` entry in `quest/README.md`.
- Test that a first `XS` or `S` round starts no peer or tiebreaker turn, that Round 2 does for a refuted finding, and that `M` still does in Round 1.
- Compare rounds, review spend, and fixed findings per `XS`/`S` PR before and after from ClickHouse in the PR, since a first-round finding the peer would have refuted now costs the writer a reply.

## Related

- [Audit live tiebreaker v3 rulings after rollout](/quest/m1/tiebreaker-v3-audit.md) - audits the rulings that remain
- [Read out the Claude review pilot (claude-ask)](/quest/m1/experiments/claude-review-readout.md) - the reviewer pilot this leaves intact
