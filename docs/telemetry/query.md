# Querying telemetry

`quest query "<SQL>"` runs one read-only SQL statement on the visibility
server's ClickHouse, at the origin `QUEST_INGEST_URL` names (it has no
default), with the read-only token in `QUEST_QUERY_TOKEN`. With
`QUEST_QUERY_TOKEN` unset, it reads both the origin and the token from
`$XDG_CONFIG_HOME/quest/query.json` (`{"url": "https://...", "token": "..."}`,
owner-only as `ingest.json` is) instead, whatever ingest variables are set, so
the read-only token stays apart from the unattended senders'. It prints the result
as TSV with a header row, JSON lines (`--format json`), or a Markdown table
(`--format markdown`). Pass `-` to read the SQL from stdin. `quest query
--schema` prints every table and view with its columns and descriptions, views
first.

```sh
$ quest query "SELECT number, title, total_cost FROM v_pr_cost WHERE repository = 'kixel-ai/quest' ORDER BY total_cost DESC LIMIT 5"
$ quest query --schema --format markdown
$ quest query "SELECT * FROM v_review_scores"
```

The curated views join and deduplicate the raw tables: `v_quests` (each
repository's latest quest tree), `v_claims` (each quest's live claim),
`v_milestones` and `v_burndown`, `v_open_prs` (these three and `v_quests` leave out
archived repositories), `v_landed` (PRs merged on
GitHub or landed by the trusted merge queue, with the head the queue tested),
`v_pr_review_coverage` (which landed head a passing review names),
`v_pr_cost` (spend by role plus the spend of later `## Caused by` fixes),
`v_pr_benchmark` (tokens, observed CPU, waits, unknown time, and the review outcome
for the current PR head), `v_pr_review_rounds` (individual reviewer rounds),
`v_review_scores` (weekly scores by seat, model and effort with distinct mature PRs
and 7-day escapes per score), `v_model_cells` (cost, review rounds, first-round findings, and 7-day
escaped-bug rate by size, role, model, and effort), `v_escaped_bugs`,
`v_host_health` (hourly gate runs and admission waits with cache savings), `v_sessions` (each session once: a resumed Claude Code session keeps
its latest snapshot, with the routing, experiments, and PRs of the earlier ones, whose
IDs and roles it lists in `snapshots` and `roles`), `v_pr_writers` (the one harness,
model, and effort with the most implementing spend on each PR, using iterates
only if no implementing session was recorded), `v_pr_rounds` (each PR's gating rounds and
first-round findings), `v_priced_sessions` (sessions with whether
their price is complete), `v_sized_sessions` (priced sessions with their routed
size, else their quest's size when they started, else their only PR's size),
and `v_session_pulls`. When a resumed session spans both roles, `v_pr_writers`
counts its full spend toward implementation.

The Spend & Quality A/B experiments view (`#models/health`)
and the server's `/reports/*` named reports read one row per PR from `ui_writer_pulls`
(the writer that ran, its A/B assignments, lifetime cost with later fixes, and
mature 7- and 28-day escapes), `ui_reviewer_pulls` (each reviewer seat's cost,
finding outcomes, unique catches, and missed escapes), and `ui_pr_coverage`
(`/reports/prCoverage`: each landed PR's sessions by host). A query may read the raw
tables too, which read deduplicated as well. Queries run as a read-only
ClickHouse user limited to 10 seconds, 1 GB of memory, and 100,000 result rows.
`ui_spend` answers as of its last five-minute refresh, and `ui_ingestion_health` as of its
last one-minute refresh; `v_spend_windows` and `v_stream_freshness` compute the same rows now.

`quest_changes` keeps what each main push added, removed, or edited, so a quest's latest row
at or before an instant is what it was then, and `quest_daily_counts` keeps each milestone's
counts after a day's last push. Raw workflow jobs and runs, CI stages, PR and queue events,
`queue_snapshots`, gate runs, and host observations expire after a year, as does each session's record as sent
(`sessions.raw`); its other columns stay.

The server seeds each repository the App newly admits in the background, one at a time after every admission sweep (at startup, hourly, and on membership deliveries): the default branch's quest tree and root `flake.lock` pins, latest stable release, open issues, open PRs (including auto-merge and native queue membership), and upstream claim refs that did not land. A failed seed is logged and retried on the next sweep until it completes. Repositories with no branches still seed their issues, and until a repository finishes seeding, the dashboard shows webhook-touched open issue counts with a footnote. Enable Actions, Checks, Commit statuses, Contents, Issues, and Pull requests read permissions and `push`, `delete`, `issues`, `pull_request`, `pull_request_review`, `release`, `workflow_job`, and `workflow_run` events on the App first. Seeded repositories are never seeded again automatically, including ones withdrawn or suspended and then readmitted: run `kixel-quest-sync-tree <owner/repo>` on the visibility server, with its GitHub App and ClickHouse environment, to reseed one. Run it again if a push landed meanwhile: the server may have stored that push at the same time, and a repeat repairs whatever either missed.
