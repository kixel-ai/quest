# [S] Add gate CPU-backlog backpressure to coordinator admission

## Goal

Make coordinator agent admission (`packages/cli/src/admission.ts`, exposed as `quest gate admit` once [delete-worktree-and-agent.md](/quest/m1/slim-quest/delete-worktree-and-agent.md) lands) pause admitting new agents while the gate ledger's queued CPU charges exceed a bounded multiple of the host's CPU budget, distinguishing CPU saturation from memory holds and recording queue-backlog waits in host metrics.

Non-goals: pausing or stopping already-running agents, changing `quest gate`'s own command scheduling or backfill rules, or changing `assets/CONTEXT.md` (owned by [async-wait.md](/quest/m0/gate-backlog/async-wait.md)).

## Plan

Decided 2026-12-13 (maintainer, `/quest-import` of [#1981](https://github.com/kixel-ai/quest/issues/1981)): ✅ add CPU-backlog backpressure to `packages/cli/src/admission.ts`, superseding its earlier comment that the gate's queue never counts during agent admission.

- **Read live gate ledger state in `packages/cli/src/admission.ts`:** `processAdmission` already constructs `fileHost(gate, Date.now, uid)` — pass the gate host's `ledger`, `running`, `now`, and `limits` (`hostLimits`) into `AdmissionDependencies`.
- **Distinguish CPU saturation from memory holds:** compute live gate entries (reusing `gate.ts`'s liveness filter so dead processes and stale entries never stall admission). Separate running entries (`queued === undefined`) and queued entries (`queued !== undefined`):
  - Only apply CPU-backlog backpressure when the CPU budget is actually saturated or queued CPU work exceeds the budget multiple (for example, running CPU charges plus queued CPU charges exceed a bounded multiple of `limits.cpu`, such as `2 * limits.cpu` of queued CPU charges while running CPU already meets or exceeds `limits.cpu`, or total queued CPU exceeds `limits.cpu` when CPU room is unavailable — never pausing when a single low-CPU command is waiting purely on memory while CPUs sit idle, where the existing memory check already governs admission).
  - Keep the existing memory headroom check (`deps.gate.memory() - pending.length * deps.need >= deps.need`) intact; when memory is sufficient but CPU backlog is above threshold, print a clear distinct notice (e.g. `waiting for gate queue backlog to drain before starting an agent`) and record `waitReason: "queue"` in `logHostRun` instead of `"memory"`.
  - Keep `admit()` bounded by the live ledger (no hardcoded agent count caps and no host load polling); once queued CPU drains below the threshold, resume admitting cleanly.
- **Verification:** add unit and mixed-workload simulation tests in `test/admission.test.ts` comparing completed checks and tail queue wait against memory-only admission:
  - high queued CPU charges pause new agent admission with `waitReason: "queue"` and resume once the ledger drains;
  - dead/stale queued entries in the gate ledger do not block admission;
  - a command waiting on memory with ample idle CPU is governed by the memory check, not falsely blocked as CPU backlog;
  - `just check` and `just test` pass.

## Related

- [#1981](https://github.com/kixel-ai/quest/issues/1981) - closed by [the epic README](/quest/m0/gate-backlog/README.md)
- [Delete quest worktree and quest agent](/quest/m1/slim-quest/delete-worktree-and-agent.md) - moves `admission.ts`'s CLI surface from `quest agent admit` to `quest gate admit`
