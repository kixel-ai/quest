# [XS] Verify interactive role deploy on kixel.quest

## Goal

Confirm live `kixel.quest` is deployed with `interactive` accepted on `/ingest/records` and `/ingest/decisions` before [interactive-role-cli.md](/quest/m1/telemetry/interactive-role-cli.md) starts emitting `role: "interactive"` from `packages/cli`.

## Plan

Enforces `server-skew` expand-before-contract deploy order for [#2166](https://github.com/kixel-ai/quest/issues/2166). Once live `kixel.quest` runs the updated `packages/server` binary accepting `role: "interactive"`, delete this quest so [interactive-role-cli.md](/quest/m1/telemetry/interactive-role-cli.md) unblocks.

## Waiting

- Host configuration: deploy `packages/server` accepting `interactive` in `ROLES` on live `kixel.quest` and verify `/ingest/records` and `/ingest/decisions` accept `role: "interactive"` (and that `ui_spend` / writer views behave as expected).

## Required

- [Accept interactive role in core, server ingest, and dashboards](/quest/m1/telemetry/interactive-role-server.md) - lands server acceptance first

## Related

- [Emit interactive role for ad-hoc CLI sessions](/quest/m1/telemetry/interactive-role-cli.md) - unblocks once deploy is confirmed
- [#2166](https://github.com/kixel-ai/quest/issues/2166) - tracked issue (closed by the final CLI quest)
