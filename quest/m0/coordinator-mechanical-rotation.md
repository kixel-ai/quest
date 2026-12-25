# [M] Add mechanical checkpoint and rotation for long coordinator sessions

## Goal

Stop `/quest-run` and `/quest-yolo` coordinators from running 14–59 hours across 15–22 compactions at `$66–$175`/session (`$2,043`/week fleet-wide) by persisting coordinator state cleanly in `.git/quest/loop.json`, wiring rotation signals into `quest next`, replacing the self-inflating `$102.71` coordinating p98 trigger with a compaction-grounded signal, and enabling mechanical handoff to a fresh session.

Non-goals: imposing arbitrary dollar caps or hard spend gates (prohibited by engineering rules), or replacing T3 Code as the coordinator harness.

## Plan

Decided 2026-12-24 (maintainer, `/quest-plan` after fleet forensics showed coordinating's 28-day p98 inflated to `$102.71` — hiding `$66–$94` / 19-compaction sessions — and an active 50-hour coordinator ignored `RUNAWAY_ROTATION_NOTICE` 30 times because T3 instructions forbid `t3_thread_launch` without user ask and `quest next` never checks runaway status): ✅ build durable `.git/quest/loop.json` checkpointing, wire compaction-grounded rotation signals into `quest next` and `quest hook`, and enable clean T3 handoff/relaunch with updated `run.md` and `AGENTS.md` (rejected: keeping a single session forever and only trimming prose).

Implementation:

- **Durable loop state (`.git/quest/loop.json`)**: add a small CLI helper (e.g. `quest next --checkpoint` or `quest loop` subcommands) storing machine-readable coordinator state outside the worktree (active delegated thread IDs and targets, pending human decisions, standing merge picks, AFK mode/start timestamp, and retry counters) in the common git dir (`.git/quest/loop.json`), replacing ad-hoc `.tmp/handoff.md` files that break across compactions and worktree switches.
- **Compaction-grounded rotation signal** (`packages/cli/src/quest/hooks.ts`, `packages/cli/src/pr/next.ts`, `packages/server/src/health.ts`):
  - Track per-session compaction counts directly in `.git/quest/loop.json` (or local hook state under `$XDG_STATE_HOME/quest/`) when `quest hook` receives `SessionStart` with `source === "compact"` (no dependency on `packages/cli/src/telemetry/transcript.ts`, which [drop-transcript-forensics.md](/quest/m0/drop-transcript-forensics.md) deletes), grounded directly in the harness's context-window compaction boundary where coordinators start forgetting loaded rules and re-running manual commands.
  - Surface a structured `rotate` recommendation on both `quest next` (plain and `--json`, since coordinators no longer poll `quest status`) and `quest hook` (`Stop` / `SessionStart` on `source === "compact"`), and fix `packages/server/src/health.ts` so `coordinating` runaway detection is not masked by its own bloated 28-day `$102.71` tail.
- **Actionable rotation handoff**: update `packages/cli/assets/skills/run.md` and `packages/cli/assets/AGENTS.md` so when `quest next` or `quest hook` signals `rotate` and no blocking prompt is open, the coordinator writes `.git/quest/loop.json` and cleanly hands off via the harness's programmatic fresh-session / handoff tool. Under `/quest-afk`, or whenever no programmatic handoff tool is available, checkpoint `.git/quest/loop.json` and **keep running** rather than exiting and stalling unattended work; surface a one-line resume command only when an attended user is present at an idle stop. Explicitly document the rotation handoff rule so coordinators stop ignoring rotation notices across dozens of turns.
- **Docs & tests**: update `docs/pull-requests.md`, `docs/agents.md`, and `docs/telemetry.md`; add tests in `packages/cli/test/next.test.ts`, `packages/cli/test/hooks.test.ts`, and `packages/server/test/health.test.ts`.

## Related

- [Add fleet host probing, reviewer readiness, and routeCommand to quest next](/quest/m0/coordinator-fleet-scheduling.md) - sibling coordinator velocity quest
- [Drop transcript forensics and decision attribution and route session roles explicitly](/quest/m0/drop-transcript-forensics.md) - removes `transcript.ts` and preserves `coordinating` role attribution
- [Replace quest wait --decisions with T3's async question tool](/quest/m1/t3-async-questions-upstream.md) - upstream T3 question ergonomics
