# Opt-in host metrics and cache CPU-savings telemetry

## Goal

Add explicit default-off opt-in consent in `quest setup` (unifying host metrics and transcript uploads), expand host and command telemetry to capture real leaf commands (unwrapping `nix develop`, `bash`, `just`, and `quest run` wrappers), compute, RAM, wait reasons, I/O, PSI stalls, network bytes, and cache CPU savings (`quest run`, `mbx`, and Nix) across agent and non-agent runs, and ingest and summarize them in `kixel.quest` so every infrastructure, caching, and hardware decision is backed by measured cost and savings.

Non-goals: live WebSocket host dashboards or remote job execution (owned by `m1/host.md` in `kixel.quest`), GPU metrics, Linux RAPL power counters, Prometheus/Netdata sidecars, or changing Quest's single shipped model ladder.

## Plan

Decided 2026-11-29 (maintainer, `/quest-plan` after auditing host metrics, cache savings, and command attribution):

- **Goal and end-to-end scope.** ✅ Expand host telemetry end to end with opt-in consent, full compute/RAM/wait/IO/network metrics, unwrapped command attribution, and cache CPU savings (rejected: CLI-only capture leaving server work to `host-resource-telemetry.md`; dropping the epic and relying on existing scripts).
- **Opt-in consent UX.** ✅ Two explicit default-off opt-ins in `quest setup` (`hostMetrics` and `transcripts`, stored in `$XDG_CONFIG_HOME/quest/config.json`), prompted on first TTY run (or `--reconfigure`) with `[y/N]` defaulting to no, plus `--host-metrics`/`--no-host-metrics` and `--transcripts`/`--no-transcripts` flags so upgrade reruns and non-TTY callers never block; unified with `quest login` so users are not asked twice (rejected: three opt-ins gating session records separately; re-prompting unconditionally on every `quest setup` run).
- **Resource axes.** ✅ Full core set: static hardware spec, CPU (user/system/throttled + cgroup workload groups), RAM/swap/OOM, gate and agent-admit wait reasons, PSI stalls, disk and cgroup I/O, and network RX/TX bytes (rejected: adding Linux RAPL power counters now; deferring disk I/O and network bytes).
- **Cache CPU savings.** ✅ Measure exact CPU, wall-time, and RAM savings in `quest run` (local hits, remote hits, and diff-based path skips), scrape local `mbx-cache` and `harmonia` `/metrics` plus Nix substitution stats in `quest` when opted in, and track an upstream `mbx` follow-up for per-artifact `compile_cpu_ms` and local-vs-remote hit counters (rejected: `quest run` savings only; blocking all cache-savings telemetry on upstream `mbx`).
- **Command attribution.** ✅ Unwrap shell and environment wrappers (`nix develop -c`, `bash -eo pipefail -c`, `quest gate`, `just` recipes, and `quest run` task/crate names) and sample leaf binary names (`comm`) inside gate scopes so compute breakdowns show real tools and tasks instead of opaque wrapper buckets (`nix develop`, `bash`, `just`), keeping command arguments and secrets off the wire.
- **Sequencing with monorepo merge.** ✅ Start opt-in consent and CLI/core capture quests in `m0` now; sequence server ingestion and `/factory` views after [kixel-ai/quest#1057](https://github.com/kixel-ai/quest/pull/1057) (monorepo merge), superseding `quest/m0/insight/host-resource-telemetry.md` (rejected: blocking the entire epic on #1057; coordinating client and server across separate repos via pinned SHA bumps).

Cross-repo follow-ups to carry into PR `## Follow-ups` where appropriate:

- **Upstream `mbx`:** record original `compile_cpu_ms` and `compile_wall_ms` in cached action metadata and expose O(1) `local_hits`, `remote_hits`, and `saved_compile_cpu_ms` counters without scanning the cache directory, so per-host Rust compilation CPU savings become exact.
- **Host maintenance (`kixel-ai/dotfiles`):** once `server-views` lands with per-group cgroup CPU and PSI stalls, retire the local 15-day `below` recorder in the weekly host-tuning loop.

This epic finishes once an end-to-end test against a local Worker verifies that an opted-in host posts hardware specs, hourly host rollups, unwrapped command resource metrics, and cache CPU savings, `/factory` renders host saturation, command attribution, wait reasons, and CPU-saved summaries, and an opted-out host emits and uploads none of them.
