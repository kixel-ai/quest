# [M] ClickHouse schema, curated SQL views, and read-only quest query CLI

## Goal

ClickHouse stores all `kixel.quest` telemetry and versioned quest/PR state in one schema, exposes curated read-only SQL views so every join and snapshot deduplication is pre-built, and `quest query "<SQL>"` (plus `quest query --schema`) lets agents and operators run standalone read-only SQL queries directly against live data with millisecond latency and zero GitHub API calls.

Non-goals: dual databases (Postgres/SQLite beside ClickHouse), write access from `quest query`, or exposing raw unrestricted tables without query timeouts/memory limits.

## Plan

Decided 2026-12-01 in the [visibility epic](/quest/m0/visibility/README.md): ✅ ClickHouse alone with curated views hiding `FINAL`/snapshot dedup so standalone agent queries JOIN quests, PRs, sessions, tool calls, reviews, escaped bugs, CI, and host metrics in one query (rejected: PostgreSQL alone; SQLite + ClickHouse dual DB).

- Design versioned, idempotent SQL migrations (plain numbered `.sql` files applied on server startup or `quest db migrate`) covering:
  - **Append-only telemetry (`MergeTree`, partitioned by month):**
    - `sessions` (harness, session_id, repo, pr_number, quest, role, size, model, effort, arm, tokens, API cost, duration, host, friction/wait counters, raw JSON)
    - `tool_events` / `otel_spans` (extensible table for per-tool-call, shell command, and future full-fidelity agent trace telemetry)
    - `review_runs`, `review_rounds`, `review_findings` (PR, head SHA, level, seat, model, effort, score, verdict, finding outcomes/refutations)
    - `decisions` (agent decision records, surfacing, recommendation agreement, dispute rulings)
    - `breakages` (repo, fix PR, culprit repo/PR, severity, finder, named reviewer, replaced fix)
    - `ci_runs`, `junit_results`, `benchmarks` (repo, branch, commit, workflow/task/crate, status, duration, flaky/failed tests, Bencher series/values/units)
    - `host_metrics` & `cache_savings` (host, spec, hourly CPU/RAM/PSI/disk/network rollups, gate runs, admit waits, cache hit/savings estimates)
    - `quota_samples` (person, host, resource, limit, used, reset, request count)
    - `queue_events` (repo, base, PR, candidate SHA, state: queued/testing/landed/dropped, duration, drop reason — emitted by `quest land`)
  - **Versioned entity snapshots (`ReplacingMergeTree` / append-only snapshots for free history):**
    - `quest_snapshots` (captured on every `main` push: repo, commit, pushed_at, path, milestone, title, size, kind, state, requires, waits, claimed, claim_url) — gives both current quest state and daily milestone burndown history.
    - `pull_events` / `pulls` (captured from payload-only GitHub webhooks: repo, number, title, state, draft, head_ref, head_sha, base, author, quest, size, body/waits, opened_at, merged_at, closed_at, updated_at).
- Create curated read-only views hiding snapshot/version dedup:
  - `v_quests` (latest snapshot per repo)
  - `v_milestones` (current counts by state/size + daily burndown velocity per repo/milestone)
  - `v_open_prs` (latest open PRs with age, quest link, waits, review status)
  - `v_pr_cost` (per-PR writing + review + iterate + follow-up `## Caused by` fix cost)
  - `v_model_cells` (cost, review rounds, first-round findings, and 7-day escaped-bug rate by `(size, role, model, effort)`)
  - `v_escaped_bugs` (breakages joined to culprit PR writer, reviewer, and finder)
  - `v_host_health` (per-host utilization, gate wait time, and quota headroom)
- Expose a read-only ClickHouse query proxy endpoint (`POST /api/query` backed by ClickHouse's `quest_ro` user with `readonly = 1`, `max_execution_time = 10`, `max_memory_usage`, and JSON/TSV/Markdown formatting) authorized by the read-only bearer token.
- Add `quest query "<SQL>"` and `quest query --schema` in `packages/cli` so agents can inspect the curated views and run ad-hoc analysis without bespoke REST endpoints.

Tests: migration tests apply cleanly to an embedded/local ClickHouse instance, snapshot views return exact latest state without duplicates, `v_pr_cost` attributes follow-up fix PRs to culprits, and `quest_ro` rejects mutations and enforces timeouts.
