# Fleet admission and review placement

## Goal

Stop `quest next --hosts`, `quest admit`, and `quest gate` from overloading fallback x86-64 build hosts during brief primary-host pressure blips, unmeasured multi-core bursts, and read-only reviews. In the 2026-12-31 fleet load investigation ([#3011](https://github.com/kixel-ai/quest/issues/3011)), the fallback x86-64 build host averaged 79.7% CPU busy (49.7% of time above 15% PSI, 98h of gate waits across 508 sessions) while the primary ARM build host averaged 40.9% CPU busy (7.6% of time above 15% PSI, 4.3h of gate waits across 1,335 sessions).

Non-goals: hard-removing the fallback x86-64 build host from ARM-capable repositories in host placement config (which forfeits regional compute capacity and warm build caches when the fallback actually has headroom), replacing fail-closed `ready` semantics with a noisy instantaneous load score, raising global timeouts, or storing host placement tables inside Quest.

## Plan

Decided 2026-12-31 (orchestrator, `/quest-import` for [#3011](https://github.com/kixel-ai/quest/issues/3011)):

- ✅ Split the fleet imbalance into three independently landable, parallel quests under this unsized grouping epic—bounded headroom-aware spillover ranking, per-task learned peak CPU reservations in a versioned SQLite profile database, and a `--review-hosts` read-only review pool decoupled from build/arch `## Hosts` pinning—with no artificial `## Required` edges between them (rejected: one monolithic admission heuristic PR; hard-removing the fallback x86-64 host from ARM-capable repos in `kixel-ai/dotfiles`'s `fleet.toml`; mutating `profiles-v1-<host>.sqlite` in place across concurrent host binaries).
