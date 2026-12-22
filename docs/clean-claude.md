# Clean Claude rounds

On XS–M writer PRs, after Claude finds nothing, a later head can pass with
a fresh Codex review alone. The report repeats Claude's round with the head it
read, `--json` marks it `carried`, and only Codex's round is uploaded for the
new head. When Codex reports a finding, Claude reads that head in the same run,
so cross-checks, tiebreaks, and the advisor still work.

Rerunning that head, or merging or rebasing onto unrelated base commits, repeats
the pass without running a reviewer. A Codex round run with `--harness` never
carries Claude, and `--accept` needs both reviewers' rounds on the head.

Claude runs again on a session reset, `--new`, a run prefixed with
`QUEST_USER_ASKED=1`, a checkpoint unlock, a rise to L or XL, a workflow or
action change, or when Neon replaces Codex. Contributor and single-harness
reviews keep their existing rules.

## Compare before and after rollout

Run this with `quest query` over equal windows of merged XS–M PRs with complete
cost data. Reviewer seconds sum session durations, including parallel work.

```sql
WITH fixed AS (
 SELECT id, number, countIf(outcome = 'fixed') AS fixes
 FROM v_finding_outcomes GROUP BY id, number
), times AS (
 SELECT repository_id, arrayJoin(pulls) AS number, sum(duration_ms)/1000 AS seconds
 FROM v_sessions WHERE role = 'reviewing' GROUP BY repository_id, number
)
SELECT count(), sum(f.fixes), round(avg(review_cost),2), round(avg(seconds),1)
FROM v_pr_cost p
INNER JOIN times t ON p.repository_id=t.repository_id AND p.number=t.number
LEFT JOIN fixed f ON p.repository_id=f.id AND p.number=f.number
WHERE p.size IN ('XS','S','M') AND p.merged_at >= now()-INTERVAL 14 DAY AND p.cost_complete
```
