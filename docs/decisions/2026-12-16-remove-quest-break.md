# Remove `quest break`

Status: Current

Supersedes:

- [Cap XL review effort and declare experiments in one registry](2026-12-15-experiment-registry.md)

## Record

Amended 2026-12-16 (maintainer): ✅ Remove `quest break` (`packages/cli/src/break.ts`, `breakerPilot`, `/quest-review` & `/quest-iterate` breaker step, `BREAKER` from active `EXPERIMENTS`, and the `quest/m1/adversarial-breaker/` epic), keeping historical server/ClickHouse `breaking` ingestion intact for `server-skew` and past telemetry. Backed by a ClickHouse and cross-host audit (Dec 14–16): `$329.32` direct breaking + `$251.96` post-repro rework (`$581.28` across 50 PRs, `38.6%` spent on outages, `$30.78`/repro PR vs `$3.88` L / `$8.60` XL median escaped-bug fix cost) concentrated in uncapped whack-a-mole unit-test spirals (`kixel-ai/rind#2087` 20 repros / 31 runs, `kixel-ai/quest#2134` 13 repros / 16 runs, `kixel-ai/quest#2151` 11 repros / 14 runs).
