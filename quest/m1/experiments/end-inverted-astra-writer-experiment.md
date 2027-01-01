# [S] End inverted Astra/Opus built-in writer experiment and add host start-split override

## Goal

End PR `#3041` (`11ba053cb`)'s inverted built-in writer experiment (`s/m/l/xl-astra-high-opus-high`, which assigned 75% Arm A to Astra high while `WRITERS` ranks Opus high first), add a minimal optional host-level start-split setting in `models.json` so maintainer hosts can balance Codex vs Claude start quotas without sending iterates to Astra or mutating built-in experiments, and mechanically enforce that every active built-in `WRITER_EXPERIMENTS` entry uses `WRITERS[size][0]` as Arm A.

Non-goals: configuring maintainer host `models.json` files (tracked in [kixel-ai/dotfiles#2211](https://github.com/kixel-ai/dotfiles/issues/2211)), changing the active reviewer experiment (`review-opus-xhigh`), or modifying `WRITERS` model rankings.

## Plan

Decided 2027-01-01 (maintainer, `/quest-plan` after 2027-01-01 PR audit of `#3036` and `#3041`): ✅ end `#3041`'s inverted built-in writer experiment, move any 75% Astra quota-balancing split into host `models.json` (filed in [kixel-ai/dotfiles#2211](https://github.com/kixel-ai/dotfiles/issues/2211)), and guard the `WRITERS[size][0]` Arm A invariant mechanically (rejected: leaving `#3041`'s inverted built-in split running for 7 days). Because host `models.json`'s existing `writers` field is only an ordered ladder (which also routes `dispatch_iterate` to its first entry, rejected in `docs/decisions/2026-12-21-opus-5-6-writers.md:30`), add a minimal optional host-level start-split override in `models.json` so hosts can express a 75/25 start split while keeping `writers` Opus-first for `XS` starts and all code iterates.

- **Add minimal host-level start-split override (`packages/cli/src/review/models-config.ts`, `models.ts`, `docs/routing.md`):**
  - Add an optional per-size `writerStarts` (or `writerSplit`) weighted list to `modelsConfig` in `models-config.ts` (validated to sum cleanly / positive integer weights over valid writer entries) that selects the starting writer for `implementing` starts on that host by deterministic seed hash while leaving `writers` (and therefore `XS` starts and all `dispatch_iterate` / `quest models --pr` calls) untouched on Opus-first.
  - When a size sets `writerStarts` in `models.json`, disable built-in writer A/B draws for that size just like a `writers` override does.
- **End `#3041` built-in writer experiment (`packages/core/src/experiments.ts`, `packages/cli/src/review/models.ts`, `docs/decisions/2026-12-21-opus-5-6-writers.md`):**
  - Move `s-astra-high-opus-high`, `m-astra-high-opus-high`, `l-astra-high-opus-high`, and `xl-astra-high-opus-high` out of active `WRITER_EXPERIMENTS` (setting `end` to the current UTC date, keeping entries in `ENDED_EXPERIMENTS` if ClickHouse holds any sessions attributed to them).
  - Remove the zero-data 1-hour `m/l/xl-opus-xhigh` entries (`start: "2027-01-01", end: "2027-01-01"`) only if zero sessions were attributed to them in ClickHouse; otherwise leave them in `ENDED_EXPERIMENTS` for telemetry attribution.
  - Restore `packages/cli/src/review/models.ts` writer routing to `WRITERS[size][0]` (Opus high) when no writer experiment or host `writerStarts` override is active, keeping `constants.ts:8` (*"A runs the size's own first writer, B the alternative"*) true.
  - Amend `docs/decisions/2026-12-21-opus-5-6-writers.md` to record moving the 75/25 start split from built-in `WRITER_EXPERIMENTS` into host `models.json` `writerStarts` while keeping iterates Opus-first.
- **Mechanical guard (`packages/cli/test/experiments.test.ts`, `models-config.test.ts`):**
  - Add a test asserting that for every active built-in writer experiment, Arm A matches `WRITERS[size][0]` and Arm B differs from Arm A, preventing future built-in quota-balancing inversions.
  - Add unit tests for `models.json` `writerStarts` validation, deterministic start splitting, and keeping `dispatch_iterate` on `writers[0]`.
- **Verification:**
  - Record `#3041` in `## Caused by` (`low` severity — inverted built-in experiment control arm and 1-hour experiment churn).
  - Run `just gate`.
