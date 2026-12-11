# [L] Delete CLI host-metrics/cache scraping and shrink quest records sender

## Goal

Delete the CLI's built-in OS `/proc`/`/sys`/PSI/cgroup/OOM host-metrics collector (`packages/cli/src/host-metrics.ts`, 1,127 LOC), local Prometheus cache scraper (`packages/cli/src/cache-metrics.ts`, 186 LOC), and per-tool-call cgroup CPU profiler (`packages/cli/src/calls.ts`, 350 LOC; `shell-exits.ts`, 83 LOC), replacing host and cache infrastructure monitoring with standard `prometheus-node-exporter` + `grafana-alloy` provisioning in host configuration, and shrink `quest records sender` (`send.ts`, 1,729 LOC) to a lightweight flusher for Quest-native session, review, decision, transcript, gate-run, and cache-savings records.

Non-goals: deleting Quest-application-level telemetry (`sessions`, `review_runs`, `decisions`, `transcripts`, `quota_samples`, `heartbeats`, `host_gate_runs`, or `quest test` `cache_savings`), or modifying `packages/cache`'s `/tasks/*` cache-event telemetry.

## Plan

Decided 2026-12-10 (maintainer, `/quest-plan` feature audit): ✅ move OS host and local cache metrics to `prometheus-node-exporter` + `grafana-alloy` in host config, delete `host-metrics.ts`, `cache-metrics.ts`, and `calls.ts` (~2,560 LOC), and shrink `quest records sender` to lightweight session/review/decision flushing (rejected: dropping `calls.ts` only; keeping `host-metrics`, `cache-metrics`, and `calls.ts` in the CLI). Supersedes `quest/m1/host-metrics/` and draft PR [kixel-ai/quest#1748](https://github.com/kixel-ai/quest/pull/1748)'s fleet host-metrics sender additions.

- Delete `packages/cli/src/host-metrics.ts`, `packages/cli/src/cache-metrics.ts`, `packages/cli/src/calls.ts`, and `packages/cli/src/shell-exits.ts`, and strip OS/hardware/PSI/disk/net/cgroup-sampling and Prometheus-scrape schemas from `packages/core/src/core/host-metrics.ts` (keeping only the slim schemas still needed by `host_gate_runs` and `cache_savings`).
- Remove `PostToolUse`/`PostToolUseFailure` shell-call cgroup sampling from `packages/cli/src/hooks.ts` and remove `--host-metrics`/`--no-host-metrics` OS-metrics setup flags from `quest setup` (`packages/cli/src/telemetry-config.ts`).
- Shrink `packages/cli/src/send.ts` and `packages/cli/src/records.ts` to flush Quest-native records cleanly without resident OS/Prometheus polling loops, dropping unused `host-metrics` test fixtures and tests (`test/host-metrics.test.ts`, `test/calls.test.ts`).
- Update `packages/server` ingest tests (`server-skew`) compatibly: keep server acceptance of historical `host_metrics` payloads while stopping CLI emission (or drop once all hosts upgrade).
- Cross-repo host provisioning (`prometheus-node-exporter` + `grafana-alloy`) tracked in [kixel-ai/dotfiles#876](https://github.com/kixel-ai/dotfiles/issues/876).
- Verification: `just check`, `just test`, and `server-skew` pass.
