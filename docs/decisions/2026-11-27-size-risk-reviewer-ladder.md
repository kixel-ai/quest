# Seat reviewers by size plus risk

Status: Superseded

Superseded by:

- [Rank reviewers, writers, and advisors by review level](2026-11-28-review-levels.md)

## Record

Amended 2026-11-27 (maintainer, `/quest-plan`): ✅ Replace the `0/1/2` flat
risk-tier seating with one 7-rung `(size + risk)` reviewer ladder
(`XS=1`…`XL=5`, `low=-1`, `medium=0`, `high=+1` → rungs `0`–`6`) so every
`low` PR gets Sol (dropping `passed with no local reviewer`), `sol("low")` is
retired, and rungs `5`–`6` (`L high`, `XL med`, `XL high`) add `gemini-4-neon`
via `agy` as a 3rd reviewer reusing `quest advise`'s
read-only `agy` runner (rejected: a 15-cell 2D matrix; clamping `low`/`high`
seats; keeping `low` unreviewed; 2 reviewers max without Neon). Replaced 2026-11-28 (maintainer, `/quest-run`) by review levels `XXS`–`XXL` with cross-vendor fallthrough and a 25% first-model skip, in [kixel-ai/quest#999](https://github.com/kixel-ai/quest/pull/999).
