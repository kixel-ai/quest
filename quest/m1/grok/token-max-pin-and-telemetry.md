# [S] Bump token-max pin and wire Grok session telemetry

## Goal

Update Quest's `token-max` pin, wire `grok` into `packages/cli/src/telemetry/sessions.ts`, and enable Grok stop record-queueing in `packages/cli/src/quest/hooks/grok.ts` so `quest records flush` exports, prices, and uploads `grok` sessions to `kixel.quest` alongside `claude`, `codex`, and `agy` without breaking hosts running an older `token-max`.

## Plan

- Update the `token-max` input in `flake.lock` (and bump `TOKEN_MAX_SESSION_INSTALL` in `packages/cli/src/telemetry/sessions.ts`) once `kixel-ai/token-max` ships Grok Build transcript support.
- Add `"grok"` to `TOKEN_MAX_HARNESSES` in `packages/cli/src/telemetry/sessions.ts` and wire stop/session-end queueing in `packages/cli/src/quest/hooks/grok.ts` so `quest records flush` queries, validates, and attributes Grok sessions through `send.ts` / `send-group.ts` / `records.ts` only once `token-max` can read them.
- **Fleet skew safety (older `token-max` on `PATH`)**: `token-max 0.2.0` exits `2` (`--harness requires claude, codex or antigravity`) on unknown harness names, and `runTokenMax()` passes every key of `TOKEN_MAX_HARNESSES` on `--roots` scans. Gate passing `--harness grok` (and queueing/scanning `grok` records) on `tokenMaxVersion()` meeting the first `token-max` release that supports `grok`, so hosts that upgrade Quest before upgrading their `cargo install`ed `token-max` keep flushing Claude, Codex, and Antigravity sessions instead of stalling all telemetry.
- Verify end-to-end `quest records flush` against a real or fixture Grok Build transcript priced with the served catalog (`grok-5-beta` / `grok-5`), confirming `complete: true` and expected model/effort/cost attribution, plus a unit test proving older `token-max` versions omit `--harness grok` rather than failing the scan.
- Run `just fast` and `just gate`.

## Required

- [Grok harness and hooks](/quest/m1/grok/harness-and-hooks.md)

## Waiting

- kixel-ai/token-max: ship Grok Build (`grok`) transcript reader and `--harness grok` support in https://github.com/kixel-ai/token-max/issues/586; check with `token-max sessions --harness grok --help` or the issue closing.

## Related

- [Grok server pricing and multipliers](/quest/m1/grok/server-pricing-and-multipliers.md) - supplies `grok-5` / `grok-5-beta` catalog rates
