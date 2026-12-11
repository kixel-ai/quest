# [XS] Verify server accepts per-reason gate wait telemetry before CLI emits it

## Goal

Confirm the visibility server is deployed with the `HostGateRun` and `WAIT_REASONS` expansion from [gate-wait-telemetry-server.md](/quest/m1/gate-wait-telemetry-server.md) (and its ClickHouse migration applied) before [gate-wait-telemetry.md](/quest/m1/gate-wait-telemetry.md) emits the new fields and enum values from `packages/cli`.

## Plan

Split 2026-12-10 from [gate-wait-telemetry.md](/quest/m1/gate-wait-telemetry.md) to enforce `server-skew` deploy order. Once verified live, delete this quest so [gate-wait-telemetry.md](/quest/m1/gate-wait-telemetry.md) unblocks.

## Waiting

- Host configuration: apply the ClickHouse migration and deploy `packages/server` built from a commit containing [gate-wait-telemetry-server.md](/quest/m1/gate-wait-telemetry-server.md); verify via `quest query` that the new columns exist on `host_gate_runs`.

## Required

- [Accept per-reason gate wait durations in HostGateRun server ingest](/quest/m1/gate-wait-telemetry-server.md) - ships the server ingest and migration this verifies
