# [M] Stop quest gate and nested quest test from admitting into OOM cascades

## Goal

Prevent `quest gate`, `quest admit`, and nested `quest test` invocations from admitting new heavy builds into Linux OOM cascades when cgroup swap, host swap, or memory pressure is already near `systemd-oomd`'s kill thresholds:

1. **Swap- and pressure-aware Linux memory admission** (`packages/cli/src/ci/gate.ts`, `packages/cli/src/ci/admission.ts`): account for cgroup swapped pages (`memory.swap.current`), host swap exhaustion (`/proc/meminfo` `SwapTotal`/`SwapFree`), and Linux memory PSI (`memory.pressure`) so both `quest gate` and `quest admit` stop admitting before `systemd-oomd` starts shooting running scopes (`>90%` RAM+swap or `>50%` memory PSI for 20s).
2. **Gate parallel fan-out inside nested `quest test`** (`packages/cli/src/ci/test.ts`, `packages/cli/src/ci/gate.ts`): when `quest test` runs under an outer `quest gate` (`QUEST_GATE_ADMITTED=1`, such as a gated `git push` or `quest pr hold` triggering a pre-push hook), let at most one active batch inherit the outer gate's admission (avoiding deadlock on a full or 1-slot host) and require fresh `admit()` for every concurrent batch beyond the first.
3. **Track nested `quest test` failures and surface an `exit 137` OOM hint** (`packages/cli/src/ci/failures.ts`, `packages/cli/src/ci/gate.ts`): record repeated failures for nested `quest test` batches too, and on `exit 137` emit an explicit `SIGKILL`/likely-OOM notice advising callers not to retry blindly until memory pressure clears or concurrency is reduced.

Non-goals: hard circuit-breakers that refuse retries after `exit 137`, changes to macOS/Windows memory accounting or breaking changes to `quest admit --probe` JSON fields, host cgroup/Prometheus configuration (managed per host outside this repository), or persistent Bazel server cgroup isolation (tracked in [kixel-ai/rattle#61](https://github.com/kixel-ai/rattle/issues/61)).

## Plan

Observed live on a 60 GiB Linux workstation (`background.slice` `MemoryHigh=36.2 GiB`, `15.1 GiB` zram swap) on 2026-12-28:

- `systemd-oomd` killed 25 `quest-gate-*.scope` runs in one morning (including 13 in 25 minutes). At a live snapshot during the cascade, `background.slice` held `35.5 GiB` `memory.current` (`3.35 GiB` file cache) plus `10.2 GiB` `memory.swap.current` (`44.7 GiB` combined working set against a `36.2 GiB` `memory.high`), while `/proc/meminfo` showed `SwapFree = 28 MiB` (`99.8%` full) and `MemAvailable = 10.0 GiB`. Because `cgroupMemory()` computed `cap - (memory.current - file_cache)` = `4.39 GiB > COMMAND_MEMORY (4 GiB)` and ignored both `memory.swap.current` and host swap saturation, `quest gate` kept admitting new builds directly into `systemd-oomd` kills.
- Separately, a gated `quest pr hold` set `QUEST_GATE_ADMITTED=1`, and its pre-push hook ran `quest test --tier gate`; because `envOf()` inherited `QUEST_GATE_ADMITTED=1`, `gate()` skipped `admit()` for every parallel task and launched 3 heavy scopes in the same second into `99.5%` swap, triggering a `systemd-oomd` kill 5 seconds later (and killing one of those nested scopes itself 18 minutes later).

Decided 2026-12-28 (maintainer, `/quest-plan`):

- ✅ Account for `memory.swap.current` in `cgroupMemory()`, block Linux admissions near host swap and memory-PSI `systemd-oomd` thresholds, gate parallel batches 2..N of nested `quest test`, and add nested `quest test` failure tracking plus an `exit 137` OOM hint in `failures.ts` (rejected: minimal fix adding only `memory.swap.current` and nested fan-out gating without host-swap/memory-PSI thresholds; hard circuit-breaker refusing retries after repeated `exit 137`).

Implementation details:

- **`packages/cli/src/ci/gate.ts` (`cgroupMemory`, `thisHost`, `blocked`) and `packages/cli/src/ci/admission.ts` (`capacity`):**
  - In `cgroupMemory()`: read `memory.swap.current` alongside `memory.current` and `memory.stat` (treating missing/`ENOENT`/`ENODEV` as `0`, since the root cgroup or hosts without swap accounting lack it). Count `used = Math.max(0, current - fileCache) + swapCurrent`, so swapped-out anonymous pages reduce available headroom against `memory.high`/`memory.max` instead of creating phantom room.
  - In Linux `thisHost.memory()`: parse `MemTotal`, `MemAvailable`, `SwapTotal`, and `SwapFree` from `/proc/meminfo`. Only when **both** host swap and host RAM are near `systemd-oomd`'s dual `>90% RAM + >90% swap` trigger—specifically `SwapTotal > 0`, swap utilization `(SwapTotal - SwapFree) / SwapTotal >= 0.80`, **and** `MemAvailable / MemTotal <= 0.20` (a 10-percentage-point margin below `systemd-oomd`'s `90%` RAM+swap rule; on the live cascade snapshot, `MemAvailable / MemTotal` was `16.6%` with `99.8%` swap)—clamp `available` to `0` so both `quest gate` and `quest admit` wait with `reason: "memory"`. Never clamp on swap alone when ample `MemAvailable` remains, since Linux leaves idle pages in zram after a burst ends and `systemd-oomd` requires both memory and swap above threshold.
  - Add Linux memory PSI reading (checking the target cgroup's `memory.pressure` first, falling back to `/proc/pressure/memory`, returning `null` on `ENOENT`/`EOPNOTSUPP`/`ENOTSUP`), and block new admissions with `reason: "memory"` when memory pressure is elevated (`some avg10 >= 25%` — half of `systemd-oomd`'s `50% / 20s` kill threshold — or sustained `avg10 >= 15% && avg60 >= 15%`). Keep `quest admit --probe` JSON backward-compatible (existing fields keep their types and meanings; `ready: false, reason: "memory"` reflects swap and memory-PSI blocks).
- **`packages/cli/src/ci/test.ts` and `packages/cli/src/ci/gate.ts` (nested `quest test` fan-out admission):**
  - When `quest test` runs with `QUEST_GATE_ADMITTED=1` already set in `io.env`, allow at most one concurrently running batch to inherit `QUEST_GATE_ADMITTED=1` (representing the outer gate's single admitted slot, so a 1-slot or saturated host cannot deadlock).
  - For every additional batch started while the inherited slot is held by an active batch, strip `QUEST_GATE_ADMITTED` from the batch's gate environment so `gate()` runs `admit()` in `Line("commands")` and waits for free memory, swap/PSI headroom, slots, and CPU pressure before starting. Keep `QUEST_GATE_SCOPE` intact on those batches so `stopScope()` still tears down every nested child scope on cancellation.
  - **Hand off the inherited slot without deadlocking:** when the batch holding the inherited slot finishes while another batch is already waiting inside `admit()` (for example, on a 1-slot host, when concurrent gated pushes fill all slots, or under sustained outside pressure where the outer gate's ticket prevents the inner batch from being `alone`), immediately hand the inherited slot to that waiting batch—racing its `admit()` wait against the inherited slot becoming free (aborting the `admit()` wait, releasing its ticket, and starting the batch with `QUEST_GATE_ADMITTED=1`) so progress never stalls waiting for the outer gate to exit.
  - Update `packages/cli/test/test-admission.test.ts` where tests pass `QUEST_GATE_ADMITTED: "1"` expecting parallel execution, keeping explicit coverage for both inherited-slot handoff without deadlock and fan-out admission gating.
- **`packages/cli/src/ci/failures.ts` and `packages/cli/src/ci/gate.ts` (`exit 137` OOM notice and nested `quest test` tracking):**
  - Track repeated failures via `repeated()` for `quest test` batches even when a batch inherited `QUEST_GATE_ADMITTED=1` (as long as `gateContext(env) === undefined` and `run?.tree` is supplied).
  - When `exit === 137`, emit a SIGKILL/OOM-specific notice on repeat (`unchanged > 1` or `repeats >= 2`, rather than waiting for 3 failures across edits) stating that the process was killed by `SIGKILL` (likely OOM) and advising the caller to wait for memory pressure to clear or reduce concurrency instead of retrying blindly.
- **Verification:**
  - Unit tests in `packages/cli/test/gate.test.ts`, `packages/cli/test/admission.test.ts`, `packages/cli/test/test-admission.test.ts`, and `packages/cli/test/failures.test.ts` covering:
    1. `cgroupMemory()` counting `memory.swap.current` so a cgroup with `current - fileCache < memory.high` but `anon + swap >= memory.high` reports `0` available, and missing `memory.swap.current` stays safe.
    2. Linux host dual RAM+swap guard (`SwapTotal > 0`, swap `>= 80%`, and `MemAvailable / MemTotal <= 20%`) and memory PSI spikes/sustained pressure blocking both `quest gate` (`reason: "memory"`) and `quest admit` (`ready: false, reason: "memory"`), while full swap (`>= 80%`) with ample `MemAvailable` (`> 20%`), `SwapTotal: 0`, or absent PSI files still admit normally.
    3. Nested `quest test` under `QUEST_GATE_ADMITTED=1`: batch 1 runs immediately without deadlocking on a 1-slot/saturated host, batch 2 queues in `admit()` while batch 1 is running (keeping the outer `QUEST_GATE_SCOPE` prefix), and when batch 1 exits while batch 2 is still queued in `admit()` on a 1-slot host (or under external CPU/memory pressure), batch 2 immediately receives the inherited slot, releases its queued ticket, and completes without deadlocking.
    4. Nested `quest test` failure recording and `exit 137` OOM/SIGKILL repeat notice on the second consecutive `137` (or first unchanged repeat).
  - Run `just check` and `just test`.

## Related

- [#2884](https://github.com/kixel-ai/quest/issues/2884) - single-job thread oversubscription and burst dispatches (`quest admit` pending CPU reservations landed in `#2885`)
- [kixel-ai/rattle#61](https://github.com/kixel-ai/rattle/issues/61) - persistent Bazel servers trapped inside `16 GiB` agent scopes causing kernel memcg OOM kills
