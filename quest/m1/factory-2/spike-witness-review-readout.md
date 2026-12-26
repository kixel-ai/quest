# [S] Read out live writer-PR witness review pilot

## Goal

Once [spike-witness-review-build.md](/quest/m1/factory-2/spike-witness-review-build.md) has landed, been installed on agent hosts, and accumulated live witnessed writer-PR runs on `kixel-ai/quest` (at least 30 witnessed PRs with open code findings or 14 days of live runs, plus 7-day escape maturation), evaluate the pilot against a **fresh post-2026-12-25 `kixel-ai/quest` baseline** and publish a go/no-go report in `docs/spikes/witness-review-pilot.md`:

1. **Fresh matched baseline (`quest query`):** compute the baseline refutation rate, review rounds, and cost from `v_finding_outcomes` and `ui_reviewer_pulls` strictly for **eligible `kixel-ai/quest` high/medium executable-code findings since `2026-12-25`** (post-tiebreaker removal and post-Opus-first cutover, rather than the stale Dec 12–19 multi-repo 42.3% aggregate).
2. **Pilot scorecard:** measure witness synthesis rate (`verified` vs `candidate-repro` confirmed on fix vs `disproved` vs `inconclusive`), refutation rate delta against the matched post-2026-12-25 baseline, empirical recall if unverified findings were downgraded (fraction of fixed findings and escapes missed), added wall-clock latency and realized subscription cost, and 7-day escaped bugs.
3. **Decision & cleanup:** recommend whether to (a) keep the witness pass and expand to `moq-dev/moq` Rust in a follow-up quest, (b) downgrade unverified code findings, or (c) remove the default-on witness pass if kill criteria trigger.

**Kill criteria:** drop proof-carrying witness review if refutation rate on witness-eligible `kixel-ai/quest` code findings stays `>15%` (or drops by `<50%` relative to the fresh post-2026-12-25 baseline), OR filtering on witness verification would drop `>30%` of real catches (fixed findings + escapes), OR median added wall-clock or realized subscription cost exceeds current 2-seat review by `>1.5x`.

Non-goals: running throwaway historical LLM evals ([2026-11-23-stop-evals.md](/docs/decisions/2026-11-23-stop-evals.md)), changing review gates unasked, or expanding to `moq-dev/moq` Rust inside this readout PR.

## Plan

- Query ClickHouse (`v_finding_outcomes`, `ui_reviewer_pulls`, `v_sessions`, `v_escaped_bugs`) for witnessed vs baseline non-witnessed eligible `kixel-ai/quest` writer PRs since `2026-12-25`, keeping any `review-m-single-opus` enrolled PRs cleanly excluded/stratified.
- Verify that `candidate-repro` tests for new-code findings only count as verified once the fix round turns them green (auditing any cases where a test coerced an incorrect change).
- Commit `docs/spikes/witness-review-pilot.md` with backing ClickHouse queries, summary tables, kill-criteria verdicts, and a concrete go/no-go recommendation (including a follow-up `moq-dev/moq` Rust proposal if go, or a cleanup quest if no-go).

## Role

- advice

## Required

- [Build post-finding witness verifier for kixel-ai/quest writer PRs](/quest/m1/factory-2/spike-witness-review-build.md) - requires the installed default-on witness pass before live PR collection

## Scheduled

- 2027-01-23 - placeholder 21+ days out (14 live days + 7 days escape maturation); updated by the build PR to 21 days after install

## Related

- [Software Factory 2.0 spikes](/quest/m1/factory-2/README.md) - parent epic
- [Read out the M single-seat Opus review experiment](/quest/m1/experiments/m-single-opus-readout.md) - verify clean stratification between witnessed runs and `review-m-single-opus`
