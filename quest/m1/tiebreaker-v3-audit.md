# [S] Audit live tiebreaker v3 rulings after rollout

## Goal

Audit roughly 30 to 50 real, mature PRs handled by the v3 cross-check and tiebreaker (`#1499`, extended to Round 1 in `#1715`, moved onto `ADVICE` in `#1874`, and since [#2375](https://github.com/kixel-ai/quest/pull/2375) Neon alone, ruling only on Codex findings Opus refutes) across Quest repositories once cross-host dispute posting rolls out, measuring dismissal escape safety (tracking PRs that pass after a Round 1 dismissal separately from Round 2+ rounds), non-blocking `recommendation` adoption, and tiebreaker ruling quality by recorded model and effort (`XS`–`S` vs `M`–`XL`), then recommend any prompt or effort adjustments to the maintainer with the evidence.

Non-goals: running offline replay evals or maintaining a synthetic golden set (the 2026-11-23 rule against maintained offline evals stands); changing the posted `PostedDispute` wire schema before the audit shows `recommendation` earns its tokens.

## Plan

Decided 2026-12-07 (maintainer, `/quest-plan` of evals and pipeline confidence):

- **Post-ship audit scope.** ✅ Audit ~30–50 live PRs (covering both Round 1 dismissals and Round 2+ rounds) after post-review-disputes.md posts live disputes, using real production outcomes and zero replay tokens (rejected: relying on aggregate `v_dispute_win_rates` results and weekly `mistake-audit.md` alone). Why: [the tiebreaker spike](/docs/spikes/review-tiebreaker-eval.md) tested the v3 two-job prompt on only 4 PRs and skipped a live A/B.
- **Recommendation tracking.** ✅ Read `tiebreak.recommendation` from local `.git/quest/review/` state across hosts during this one-time audit rather than changing the `PostedDispute` wire schema upfront (rejected: adding `recommendation` to ClickHouse ingest before proving writers actually use it).

Split the sample at the release carrying [#2375](https://github.com/kixel-ai/quest/pull/2375). Before it, each reviewer checked the other's findings in a separate session and Opus could stand in for Neon. After it, Opus judges Codex's findings in its own review session, only Neon rules, and a dispute Neon could not rule on stays open.

What to measure and report:

- **Zero-escape safety of dismissals:** Join every tiebreaker-dismissed finding in the sample against later `## Caused by` fixes (requiring at least a 7-day post-merge window per PR). Inspect any match to confirm whether a dismissed finding became a real escape; flag any non-zero escape rate immediately.
- **Non-blocking `recommendation` adoption:** From local `.git/quest/review/` state across hosts, tally how often v3 emitted a non-null `recommendation`, how often the writer adopted it in a subsequent commit on the branch (or filed a follow-up), and the added token cost. Recommend keeping, tightening, or dropping the second job from that ratio.
- **Tiebreaker model and effort cohort comparison:** Group rulings by recorded tiebreaker model and effort (`XS`–`S` `medium` vs `M`–`XL` `high` for Neon/Fable, and `high` vs `xhigh` for Astra 6.3, separating pre-2026-12-12 `M` `medium` rulings from post-`#1874` `M` `high` rulings), and report uphold/dismiss rates, irreversible hand-back rates, false `redesign` locks, and post-dismissal escapes descriptively across tiers, explicitly noting PR size and dispute mix as confounding factors since effort is assigned by review level rather than randomized.
- Present findings and any recommended changes to `packages/cli/src/review/arbitrate.ts` or `ADVICE` in `packages/cli/src/review/models.ts` as maintainer decisions in the PR, or close with no code changes if v3 is healthy as shipped.

## Role

- advice

## Waiting

- Live tiebreaker sample: Wait until 30–50 live PRs with tiebreaker v3 rulings have completed a 7-day post-merge escape window after cross-host dispute posting rolls out. Verify sample size from posted disputes in Kixel Quest (`quest query`) and local `.git/quest/review/` state across hosts.

## Related

- ClickHouse `v_dispute_win_rates` (over `v_dispute_rulings`) - aggregate per-seat dispute win rates in `quest query`
- [Mistake audit](/quest/m1/mistake-audit.md) - weekly escape attribution across repositories
