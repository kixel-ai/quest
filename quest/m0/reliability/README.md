# Reliability and agent error-DX hardening

## Goal

Eliminate stranded-state failure modes, merge-queue/lock/telemetry wedges, and opaque agent errors across `packages/github`, `packages/cli`, `packages/land`, and `packages/server` so crashes, `SIGTERM`, rate limits, and concurrent sessions self-heal deterministically with actionable diagnostics.

Non-goals: duplicating CLI surface renames or exit-code unifications owned by [CLI and internal API simplification](/quest/m1/cli-redesign/README.md), changing model ladders, or modifying host deployment configs outside this repository.

## Related

- [CLI and internal API simplification](/quest/m1/cli-redesign/README.md) - carries the overlapping `--json` error envelope, shared-account hold fencing, and review concurrency/diagnostic fixes
