# m1: visibility follow-ups, metrics, and audits

## Goal

Ship what doesn't block urgent breakage, `m0` CI/merge-queue/cache/gate velocity work, or the active `kixel.quest` cutover (`m0`), highest priority first: post-cutover visibility and telemetry follow-ups, session and review telemetry and the metrics and experiments read from it, CLI simplification, and non-velocity polish. Then run the milestone-level brainstorm, code, cost, CI, dependency, docs, instructions, and invariants audits, refresh the model routing tables and sandbox checks, and land deferred CLI polish.

## Plan

m1 takes non-breakage, post-cutover quests, and measurement- or spike-gated velocity bets (such as `gate-slot-pool.md`, `daemon.md`, and `tia/`) ahead of its audits (urgent breakage, `visibility/`, and `ci/` plus immediate CI/merge-queue/cache/gate velocity quests stay in `m0`). It doesn't require m0, which refills with every filed regression; an audit that should wait for the current `m0` set requires `/quest/m0/README.md` itself, which holds it only until m0 first empties, since `quest check` then removes links to a finished milestone.
