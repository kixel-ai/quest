# [M] Deduplicate resumed and compacted Claude Code and Antigravity sessions

## Goal

Ensure resumed, compacted, or forked Claude Code and Antigravity (`agy`) sessions that carry cumulative transcript prefixes under new session UUIDs are counted once in Quest's session telemetry and PR spend calculations, so spend caps never fire on double-counted spend.

Non-goals: changing Codex's existing `forked_from_id` handling or retroactively rewriting local host JSONL files.

## Plan

Decided 2026-12-19 (maintainer, `/quest-plan`): ✅ Deduplicate resumed/compacted Claude Code & Antigravity sessions across upstream `kixel-ai/token-max` and Quest ingest/views so prefix spend is counted once (rejected: Quest-only ClickHouse dedup; drop). Upstream tracking issue filed: [kixel-ai/token-max#496](https://github.com/kixel-ai/token-max/issues/496).

Observed evidence (7-day ClickHouse window 2026-12-12 to 2026-12-19, top-level `parent IS NULL` sessions sharing identical `(harness, host, role, repository, start)`):
- **Claude Code:** 12 extra rows across 7 groups inflated recorded spend by **+$441** in 7 days.
  - On `kixel-ai/rind#2197`, two Claude `implementing` rows shared `start = 2026-12-17T12:20:34.451Z` (`$36.39` ended `05:07Z` and `$57.62` ended `17:11Z`), inflating implementation spend to `$94.01` and falsely tripping the `$100` cap when true total PR spend was `$72.88`.
  - On a private repository PR, four Claude sessions sharing `start = 2026-12-17T00:34:21.030Z` with monotonic durations (`1345m → 1468m → 1586m → 1664m`) summed `$98.80 + $106.22 + $117.15 + $135.05 = $457.22` instead of `$135.05` (3.4× inflation).
- **Antigravity (`agy`):** 62 extra rows across 43 duplicate-start groups inflated spend by **+$104** in 7 days (40 `advising` groups = `+$98.09`).

Implementation steps:
1. **Verify exact duplicate mechanics on both harnesses:** Inspect live Claude Code and Antigravity transcripts (plus `packages/cli/src/records.ts`, `packages/cli/src/send.ts`, and `packages/cli/src/review.ts` / `advise`) to separate true cumulative-prefix continuations (same root conversation/start, monotonic duration/cost, overlapping message IDs) from genuinely distinct concurrent sessions that happen to share a 1-second timestamp (especially `agy` advising/planning parallel sub-calls, whose `start` has 1-second granularity).
2. **Upstream + sender incremental pricing:** Coordinate with [kixel-ai/token-max#496](https://github.com/kixel-ai/token-max/issues/496) so `token-max sessions` charges each unique API message/request ID once (incremental post-resume deltas per UUID) and bumps/marks its pricing metadata (`catalog_revision` or an explicit incremental-pricing marker forwarded by `packages/cli/src/send.ts`), and fix any Quest-side duplicate queuing/upload path (for example, duplicate `agy` fallback/isolated records).
3. **ClickHouse view guard (cumulative rows only):** In `packages/server/migrations/` (`v_sessions` / `v_priced_sessions`, automatically fixing `v_session_pulls`, `ui_spend`, and `quest status` / `quest review` spend caps), collapse duplicate-start resumed snapshots to the latest cumulative snapshot **only** for historical/pre-fix cumulative-priced rows (gated on `catalog_revision` / the incremental-pricing marker), so incrementally priced post-fix sessions sum all resumed UUIDs without undercounting while keeping genuinely distinct same-second parallel sessions intact.
4. **Tests:** Add CLI sender and ClickHouse view tests covering (a) legacy cumulative multi-resume Claude rows collapsing to the latest snapshot, (b) incrementally priced post-fix resumed rows summing every resumed UUID without undercounting, and (c) genuinely distinct same-second parallel `agy` sessions remaining intact.

## Related

- [kixel-ai/token-max#496](https://github.com/kixel-ai/token-max/issues/496) - upstream message-ID / fork deduplication in `token-max sessions`
- [Agy isolated pricing](/quest/m1/agy-isolated-pricing.md) - related Antigravity pricing coverage
- [T3 worktree PR attribution](/quest/m0/t3-worktree-pr-attribution.md) - companion spend-cap accuracy fix
