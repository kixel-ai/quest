# [XS] Verify server accepts per-reason gate wait telemetry before CLI emits it

## Goal

Confirm the visibility server is deployed with the optional `HostGateRun.waited` per-reason split from https://github.com/kixel-ai/quest/pull/1838 (and its `0034_gate_waited.sql` ClickHouse migration applied) before [gate-wait-telemetry.md](/quest/m1/gate-wait-telemetry.md) emits them from `packages/cli`.

## Plan

Split 2026-12-10 from [gate-wait-telemetry.md](/quest/m1/gate-wait-telemetry.md) to enforce `server-skew` deploy order. Once verified live, delete this quest so [gate-wait-telemetry.md](/quest/m1/gate-wait-telemetry.md) unblocks.

## Waiting

- Host configuration: apply the ClickHouse migration and deploy `packages/server` built from a commit containing https://github.com/kixel-ai/quest/pull/1838; verify via `quest query` that `waited_load_ms`, `waited_memory_ms`, and `waited_queue_ms` exist on `host_gate_runs`.
