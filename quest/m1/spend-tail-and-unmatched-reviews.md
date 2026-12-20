# [S] Rerun the unmatched review spend audit after cross-check relabeling

## Goal

Quantify and fix what drives the `$2,665/week` of top-level `reviewing` sessions missing from `v_review_rounds`, and surface runaway 15–40h non-PR/coordinator sessions (`$75–$475` each) via an informational `/api/health` check (`ok: true`) and coordinator rotation signal grounded in ClickHouse session distributions.

Non-goals: changing per-size PR review model ladders (owned by [model-check.md](/quest/m1/model-check.md)) or concluding the `claude-ask` / `xl-opus-xhigh` pilots (owned by [claude-review-readout.md](/quest/m1/experiments/claude-review-readout.md)).

## Plan

Decided 2026-12-19 (maintainer, `/quest-plan`): ✅ Audit the `$2,665/wk` unmatched top-level reviewing spend and evaluate a per-session spend/rotation cap for 15–40h sessions (rejected: audit reviewing only; drop).

Observed baseline (7-day ClickHouse window 2026-12-12 to 2026-12-19):
- **Unmatched top-level `reviewing` spend (`$2,665/wk` API = 15% of all reviewing spend):** 2,354 Codex (`$1,633.23`), 2,257 Claude (`$838.04`), and 203 Antigravity (`$194.35`) top-level `role = 'reviewing'` sessions had no matching row in `v_review_rounds`.
- **Long-session tail (`$75–$475` single sessions):** Top 7-day sessions ran 15–40 hours and accumulated 118M–854M cached tokens (including a 40h Codex implementing session at `$475.53` / 854M cached tokens, a 38h Claude planning session at `$98.81`, and 15–35h Antigravity coordinator sessions at `$89.21–$131.67` despite `/quest-run` preferring Claude for coordinators and rotating long sessions).

Classification and fixes in this PR:
- Cross-check and tiebreaker turns are independent audit calls. They are now recorded as `advising`, so they no longer inflate unmatched top-level `reviewing` spend.
- Remaining top-level `reviewing` rows are review-round calls. Rows without a matching `v_review_rounds` entry remain attributable to the existing lost-upload or aborted/retry categories owned by the review upload and sibling-cancellation quests. This PR adds no new retry path or upload repair, so those categories are left for their owning quests.
- Top-level coordinating, planning, implementing, and interactive sessions are flagged by the measured seven-day cost p98, with duplicate starts removed and a sparse-baseline floor. `quest status` reports the fleet count and only asks the invoking flagged session to rotate.

Audit completed 2026-12-20 against the latest seven-day window (`start >= now() - INTERVAL 7 DAY`). This is a pre-deployment window. Peer cross-checks were still recorded as `reviewing` before this PR, so legitimate non-round spend is not separately measurable. Completed rows with pulls are an upper bound on lost uploads plus legacy cross-checks and completed unposted sibling seats, incomplete or zero-duration rows are aborted/cancelled/timed-out/retried candidates, and completed rows without pulls remain residual. Rerun the query after this fix has been deployed across hosts for a full seven days.

- **Legitimate non-round calls:** not separately measurable in this pre-fix window. Cross-check rows are indistinguishable from lost uploads in the historical schema. Tiebreaker calls were already `advising`.
- **Lost uploads plus legacy cross-check upper bound:** agy $155.81 / 156 sessions, claude $735.02 / 2,062 sessions, codex $1,599.15 / 2,054 sessions. Total $2,489.98 / 4,272 sessions.
- **Aborted, cancelled, timed-out, or retried:** agy $0.00 / 41 sessions, claude $18.43 / 49 sessions, codex $35.94 / 316 sessions. Total $54.37 / 406 sessions.
- **Residual:** agy $45.02 / 30 sessions, claude $70.43 / 124 sessions, codex $67.92 / 59 sessions. Total $183.37 / 213 sessions. These completed, pull-free rows cannot be classified further from the available schema and remain with the existing lost-upload or aborted/retry owning quests pending richer telemetry.

The audit is rerunnable with the following read-only query. Until seven full days after deployment, its `lost upload` bucket includes legacy cross-check rows.

```sql
SELECT harness, bucket, count() AS sessions, round(sum(cost), 2) AS usd
FROM (
  SELECT s.*,
    multiIf(
      NOT complete OR duration_ms = 0, 'aborted/cancelled/timed-out/retried',
      complete AND length(pulls) > 0, 'lost upload',
      'residual') AS bucket
  FROM v_sessions AS s
  LEFT ANTI JOIN (
    SELECT DISTINCT session FROM v_review_rounds
    WHERE ingested_at >= now() - INTERVAL 7 DAY
  ) AS r ON s.session = r.session
  WHERE s.role = 'reviewing' AND isNull(s.parent)
    AND s.start >= now() - INTERVAL 7 DAY
)
GROUP BY harness, bucket ORDER BY harness, bucket
```

Remaining step: once cross-checks have been recorded as `advising` for a full seven-day window, rerun the audit query above and replace the upper bound with the measured split between legitimate non-round calls and lost uploads. Hand any lost-upload or retry waste it finds to the owning review-upload or sibling-cancellation quest, then delete this quest.

## Waiting

- kixel-ai/quest: [PR 2264](https://github.com/kixel-ai/quest/pull/2264) has been on `main` for seven full days and every agent host runs a quest that includes it, so the audit window holds no legacy cross-check rows labelled `reviewing`. Check `gh pr view 2264 -R kixel-ai/quest --json mergedAt` and that `quest --version` on each host is at or past its merge commit.

## Related

- [Eliminate Codex 1-second write_stdin polling burn](/quest/m0/codex-write-stdin-polling.md) - removes polling inflation from session length distributions
- [Deduplicate resumed sessions](/quest/m0/dedup-resumed-sessions.md) - removes multi-resume inflation from long-session counts
- [Read out Claude review pilots](/quest/m1/experiments/claude-review-readout.md) - tracks the 4.5× cheaper single-turn Claude review pilot (`$0.37` vs `$1.65`)
- [Model check](/quest/m1/model-check.md) - owns model ladders
