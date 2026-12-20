# [M] Deduplicate resumed and compacted Claude Code and Antigravity sessions

## Goal

Ensure resumed, compacted, or forked Claude Code and Antigravity (`agy`) sessions that carry cumulative transcript prefixes under new session UUIDs are counted once in Quest's session telemetry and PR spend calculations, so spend visibility and anomaly alerts never fire on double-counted spend.

Non-goals: changing Codex's existing `forked_from_id` handling or retroactively rewriting local host JSONL files.

## Plan

Decided 2026-12-19 (maintainer, `/quest-plan`): ✅ Deduplicate resumed/compacted Claude Code & Antigravity sessions across upstream `kixel-ai/token-max` and Quest ingest/views so prefix spend is counted once (rejected: Quest-only ClickHouse dedup; drop). Upstream tracking issue filed: [kixel-ai/token-max#496](https://github.com/kixel-ai/token-max/issues/496).

Observed evidence (7-day ClickHouse window 2026-12-12 to 2026-12-19, top-level `parent IS NULL` sessions sharing identical `(harness, host, role, repository, start)`):
- **Claude Code:** 12 extra rows across 7 groups inflated recorded spend by **+$441** in 7 days.
  - On `kixel-ai/rind#2197`, two Claude `implementing` rows shared `start = 2026-12-17T12:20:34.451Z` (`$36.39` ended `05:07Z` and `$57.62` ended `17:11Z`), inflating implementation spend to `$94.01` and falsely tripping the `$100` cap when true total PR spend was `$72.88`.
  - On a private repository PR, four Claude sessions sharing `start = 2026-12-17T00:34:21.030Z` with monotonic durations (`1345m → 1468m → 1586m → 1664m`) summed `$98.80 + $106.22 + $117.15 + $135.05 = $457.22` instead of `$135.05` (3.4× inflation).
- **Antigravity (`agy`):** 62 extra rows across 43 duplicate-start groups inflated spend by **+$104** in 7 days (40 `advising` groups = `+$98.09`).

Server rollout: the ingest parser accepts `accounting: "incremental"` and legacy Claude snapshots collapse in `v_sessions`. After server deployment, bump token-max to `cdf7118ded3548d017624d85798a2a0fe2b50452` or newer, forward accounting through session parsing, spend records and repricing, and replace the wire fixture's Unsent and Unemitted entries with an emitted example. Cover the CLI sender before closing this quest.

Before closing, compare live Claude and Antigravity transcripts by request ID and trace fallback and isolated `agy` uploads. Check whether the 43 same-start `agy` groups are cumulative prefixes, duplicate uploads or independent parallel advisors. Record the evidence, fix any duplicate path and test that genuine same-second calls keep their spend.

## Waiting

- kixel-ai/quest: Verify the deployed records endpoint accepts incremental accounting before enabling senders.

## Related

- [kixel-ai/token-max#496](https://github.com/kixel-ai/token-max/issues/496) - upstream message-ID / fork deduplication in `token-max sessions`
- [Agy isolated pricing](/quest/m1/agy-isolated-pricing.md) - related Antigravity pricing coverage
