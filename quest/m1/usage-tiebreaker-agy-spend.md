# [S] Count Round 2+ tiebreaker agy spend in local quest usage

## Goal

Local `quest usage` includes Round 2+ review tiebreaker `agy` spend (both successful and failed attempts) alongside `savedAdvice()` without double-counting, and assigns accurate `advising` / `reviewing` roles to tiebreaker and cross-check sessions so local reports match ClickHouse ingest attribution.

Non-goals: requiring `token-max` to parse unavailable Neon transcripts, or changing remote ClickHouse ingest behavior (which already receives tiebreaker `agy` spend).

## Plan

Round 2+ tiebreakers ([kixel-ai/quest#1499](https://github.com/kixel-ai/quest/pull/1499)) default to `neon` (`agy`) on every level `XXS`-`XXL` and queue their spend to the record sender as `"advising"`, so ClickHouse counts them. However, local `quest usage` (`packages/cli/src/usage.ts`) imports `agy` spend only from `savedAdvice()` (`.git/quest/advise/*.json`), never from `.git/quest/review/<hash>.json`, and `Tiebreak` in `packages/cli/src/tiebreak.ts` does not persist token usage, timestamps, PR URL, or failed `spent` attempts. Local `usage.ts` also lacks role pins for Claude/Codex cross-check (`"reviewing"`) and Fable tiebreaker (`"advising"`) sessions.

- Persist `sessions: AdviseSession[]` (including token usage / explicit unknown token counts, `start`/`end` timestamps, and `pull` URL) on `Tiebreak` in `.git/quest/review/<hash>.json`, persisting failed `spent` attempts in `finally` even on `TiebreakOutageError`.
- Read tiebreaker sessions from `.git/quest/review/*.json` in `packages/cli/src/usage.ts` alongside `savedAdvice()`, sharing pricing and normalization logic with `packages/cli/src/advise.ts` rather than duplicating it.
- Deduplicate by recorded session identity so retries or sessions present in multiple sources are never double-counted, keep unknown token counts explicit, and retain the `"advising"` role for tiebreaker sessions and `"reviewing"` pins for Round 2+ cross-check sessions.
- Tests: verify a branch with both ordinary `/quest-advice` and a Round 2+ tiebreaker (plus a failed tiebreaker attempt and a retry) counts every session once with matching local vs ingest role and spend totals, without needing `token-max` to read Neon transcripts.

## Closes

- [#1500](https://github.com/kixel-ai/quest/issues/1500)
