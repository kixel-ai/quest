# [S] Read out adversarial breaker 25/75 pilot across repositories

## Goal

Once [cli.md](/quest/m1/adversarial-breaker/cli.md) has run live across Quest repositories long enough to accumulate a mature cross-repo sample of High-risk `M`–`XL` PRs, read out the 25% Breaker arm against the 75% control arm using ClickHouse (`quest query`), comparing incremental defects missed by prose review, added cost/PR, and (with confidence bounds) 7-day `## Caused by` escapes—and propose to the maintainer whether to retain, expand, or drop the additive `quest break` pass.

Non-goals: running offline replay evals or evaluating replacing Seat 2 (Opus).

## Plan

Split 2026-12-10 from [adversarial-breaker/README.md](/quest/m1/adversarial-breaker/README.md) so the readout's pilot-sample `## Waiting` gate lives on this child quest rather than blocking `server.md`/`rollout.md`/`cli.md`/`sandbox.md` (and so the readout does not become prematurely `ready` the instant `cli.md` merges).

- Recompute `breakerPilot(key, size, tier)` deterministically across all breaker-eligible High-risk `M`–`XL` PRs during the pilot window (including closed-unmerged PRs so catches that led to abandoning a PR and their breaker cost are never dropped; restrict 7-day `## Caused by` escape rates to the mature merged subset).
- Report incremental reproduced catch rate, added cost/PR, false-positive/refuted rate, and 7-day `## Caused by` escape rates with Wilson 95% confidence bounds.
- Put the retain / widen / drop decision to the maintainer with the evidence.

## Role

- advice

## Waiting

- Live breaker pilot sample: wait at least 14 days after [cli.md](/quest/m1/adversarial-breaker/cli.md) rolls out across agent hosts and until mature High-risk `M`–`XL` PRs (with a 7-day post-merge escape window) populate both the 25% Breaker and 75% control arms in ClickHouse (`quest query`).

## Required

- [Ship quest break CLI and quest-review pilot integration](/quest/m1/adversarial-breaker/cli.md) - runs the 25% breaker pilot and uploads `"breaking"` telemetry
