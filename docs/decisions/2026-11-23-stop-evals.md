# Delete `quest eval` and judge routing from real PRs

Status: Current

Supersedes:

- [Keep `quest` public and post telemetry to kixel.quest](2026-11-22-public-quest-cli.md)

## Record

Decided 2026-11-23 (maintainer, `/quest-run`): "please stop doing evals",
"we don't want to waste tokens on throw-away reviews/code". ✅ Delete
`quest eval` and every quest step that runs it (rejected: keep the command
and drop only the quests' eval steps; drop only `AGENTS.md`'s eval rule).
Reviewer routing is judged from real PRs instead: use `quest query` for per-reviewer
findings, share fixed, cost and `## Caused by` escapes
against each culprit's reviewers. On 2026-11-29 the maintainer dropped the broad PR audit and historical backfill. Future audits will be scoped from the review metrics.
