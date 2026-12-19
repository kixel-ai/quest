# [M] Audit unmatched review spend and design a per-session spend/rotation guard

## Goal

Quantify and fix what drives the `$2,665/week` of top-level `reviewing` sessions missing from `v_review_rounds`, and surface runaway 15–40h non-PR/coordinator sessions (`$75–$475` each) via an informational `/api/health` check (`ok: true`) and coordinator rotation signal grounded in ClickHouse session distributions.

Non-goals: changing per-size PR review model ladders (owned by [model-check.md](/quest/m1/model-check.md)) or concluding the `claude-ask` / `xl-opus-xhigh` pilots (owned by [claude-review-readout.md](/quest/m1/experiments/claude-review-readout.md)).

## Plan

Decided 2026-12-19 (maintainer, `/quest-plan`): ✅ Audit the `$2,665/wk` unmatched top-level reviewing spend and evaluate a per-session spend/rotation cap for 15–40h sessions (rejected: audit reviewing only; drop).

Observed baseline (7-day ClickHouse window 2026-12-12 to 2026-12-19):
- **Unmatched top-level `reviewing` spend (`$2,665/wk` API = 15% of all reviewing spend):** 2,354 Codex (`$1,633.23`), 2,257 Claude (`$838.04`), and 203 Antigravity (`$194.35`) top-level `role = 'reviewing'` sessions had no matching row in `v_review_rounds`.
- **Long-session tail (`$75–$475` single sessions):** Top 7-day sessions ran 15–40 hours and accumulated 118M–854M cached tokens (including a 40h Codex implementing session at `$475.53` / 854M cached tokens, a 38h Claude planning session at `$98.81`, and 15–35h Antigravity coordinator sessions at `$89.21–$131.67` despite `/quest-run` preferring Claude for coordinators and rotating long sessions).

Implementation steps:
1. **Classify unmatched top-level `reviewing` sessions:** Cross-join unmatched `role = 'reviewing'` sessions against `review_runs`, local review artifacts/logs, and `packages/cli/src/review.ts` session queuing to partition the `$2,665/wk` into:
   - Legitimate non-round calls (cross-checks, tiebreaker/advisor turns mislabeled `reviewing` vs `advising`, or repair turns),
   - Lost review uploads (overlapping with `kixel-ai/quest#2245` / PR `#2252`), and
   - Aborted, cancelled, timed-out, or retried turns (e.g., sibling seat cancellations tracked in `kixel-ai/quest#2217`).
   Fix any Quest-owned waste or mislabeling directly (e.g., tagging cross-check/repair/aborted review sessions distinctly in telemetry and eliminating avoidable duplicate retries).
2. **Surface runaway sessions and trigger coordinator rotation:** Using ClickHouse session duration, turn count, cache-read growth, and cost distributions across `coordinating`, `planning`, `implementing`, and `interactive` roles (after excluding duplicate-start rows and `write_stdin` polling inflation):
   - Add an informational `runawaySessions` check (`ok: true`, HTTP 200, matching `prSpend` in `packages/server/src/health.ts`) reporting active sessions crossing a data-backed p98/p99 cost or turn threshold (non-blocking for admission), and surface the warning in `quest status` / coordinator status so `/quest-run` / `/quest-yolo` coordinators compact or rotate when flagged instead of burning hundreds of dollars at 200K+ context.
   - Ground every threshold in the measured ClickHouse distribution (no arbitrary constants) and cover with server and CLI tests.

## Related

- [Eliminate Codex 1-second write_stdin polling burn](/quest/m0/codex-write-stdin-polling.md) - removes polling inflation from session length distributions
- [Deduplicate resumed sessions](/quest/m0/dedup-resumed-sessions.md) - removes multi-resume inflation from long-session counts
- [Read out Claude review pilots](/quest/m1/experiments/claude-review-readout.md) - tracks the 4.5× cheaper single-turn Claude review pilot (`$0.37` vs `$1.65`)
- [Model check](/quest/m1/model-check.md) - owns model ladders
