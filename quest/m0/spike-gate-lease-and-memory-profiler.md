# [S] Spike: SQLite lease ledger and peak-memory profiler for quest gate and admit

## Goal

Run a time-boxed throwaway spike evaluating a replacement for `quest gate` and `quest admit`'s fixed-constant (`4 GiB` / `60s` decay) file-polling ticket queue (`packages/cli/src/ci/gate.ts`, `packages/cli/src/ci/admission.ts`, and `QUEST_GATE_ADMITTED` nested handling in `packages/cli/src/ci/gate.ts`, plus the nested fan-out handling planned for `packages/cli/src/ci/test.ts` in PR [#2893](https://github.com/kixel-ai/quest/pull/2893)) with a unified SQLite WAL lease ledger and workload-aware memory budgeting, and deliver a clear adopt-vs-drop recommendation in `docs/spikes/` without changing production code in this spike.

Specifically, prototype and simulate:

1. **Unified SQLite WAL lease ledger** (`BEGIN IMMEDIATE` transactions) replacing both `Line("commands")` and `Line("agents")` directory-polling ticket files (`writeFileSync(wx)`, `Atomics.wait`, `utimesSync` heartbeats, torn-JSON handling).
2. **Lifetime peak-memory reservation** (`max(0, predictedPeak - currentScopeRss)` held for the command's full lifetime instead of decaying a fixed `4 GiB` over `RAMP_MS = 60_000`), comparing three prediction sources empirically:
   - Explicit per-task/CLI memory declarations (`quest.toml` `memory = "20G"` / `quest gate --memory <size>`),
   - Observed local peak RSS history (cgroup `memory.peak` / `getrusage` maxrss keyed by `(repo, unit/command)` with EWMA/p90 decay), and
   - A hybrid where explicit declarations override learned peaks (and fail closed on heavy targets).
3. **Hierarchical nested leases (`QUEST_GATE_LEASE=<id>`)** replacing the `QUEST_GATE_ADMITTED=1` boolean env flag so nested `quest test` fan-out shares or extends its parent's reservation without deadlock or unbudgeted bursts.
4. **Upgradeable agent leases** from `quest admit --try` (returning a TTL-bounded lease ID — matching today's `PENDING_MS` or owned by a named long-lived worker PID once launched, since `ssh host quest admit --try` exits immediately before the worker starts — that upgrades into the agent's first `quest gate`), unifying agent/command accounting and closing multi-host probe-to-dispatch TOCTOU bursts.

Non-goals: modifying production `gate.ts`, `admission.ts`, or `test.ts` inside this spike; breaking `quest gate <cmd>` caller syntax or `quest admit --probe` JSON compatibility; changing host systemd slice limits (managed in `kixel-ai/dotfiles`); or replacing persistent Bazel server cgroup isolation ([kixel-ai/rattle#61](https://github.com/kixel-ai/rattle/issues/61)).

## Plan

Decided 2026-12-28 (maintainer, `/quest-plan` after read-only rewrite-spike audit):

- ✅ Run a time-boxed throwaway spike on `gate` + `admit` (alongside the `review/` reducer and `quest next --apply` spikes) before committing to a production rewrite, measuring and simulating against real `rattle` + `quest` workloads per [VISION.md](/VISION.md) (rejected: planning a direct implementation rewrite without proving the scheduler model first; dropping the gate rewrite after PR [#2893](https://github.com/kixel-ai/quest/pull/2893)).

Evaluation criteria (record findings and an adopt-vs-drop recommendation in `docs/spikes/gate-lease-and-memory-profiler.md`):

1. **Workload replay simulation:** Replay the 2026-12-28 `fedora`/`desktop` OOM-cascade profile (slow-ramping 16–29 GiB `rattle` proof / fat-LTO `rustc` builds ramping 5–20 minutes after start, mixed with 300 MiB `phase = "fast"` checks and nested `quest test` fan-out) comparing current `blocked()`, PR [#2893](https://github.com/kixel-ai/quest/pull/2893)'s swap/PSI guards, and the prototype's explicit / observed / hybrid peak reservations. Measure OOM-threshold crossings (`background.slice` `MemoryHigh`, `>90%` RAM+swap) and light-task throughput.
2. **Cross-platform & failure semantics:** Verify SQLite WAL lock contention, crash/SIGKILL lease reaping (PID + start-time / PID-namespace safety), macOS (`vm_stat`) and Windows compatibility (closing SQLite handles cleanly), and 1-slot/saturated-host nested `quest test` deadlock freedom under `QUEST_GATE_LEASE`.
3. **API & rollout impact:** Specify the exact CLI/config surface (`--memory`, `quest.toml` `memory`, lease env var, `quest admit --try` lease handoff) and whether `Line` can be deleted cleanly without shims.
4. **Go / no-go decision:** Deliver a crisp adopt-vs-drop verdict and, if "adopt" wins, outline the follow-up implementation quest(s) to close [#2886](https://github.com/kixel-ai/quest/issues/2886); delete this quest once the spike doc is recorded.

## Role

- advice

## Related

- [Stop quest gate and nested quest test from admitting into OOM cascades](/quest/m0/gate-memory-and-nested-admission.md) - immediate swap/PSI and nested fan-out mitigation in flight in PR [#2893](https://github.com/kixel-ai/quest/pull/2893)
- [Issue #2886](https://github.com/kixel-ai/quest/issues/2886) - slow-ramping 16–25 GiB `rattle` builds under-reserved on 60 GiB hosts (tracked here for empirical evaluation; follow-up implementation closes it)
- [Issue #2884](https://github.com/kixel-ai/quest/issues/2884) - single-job thread oversubscription and burst dispatches
