# [M] Bound headroom-aware spillover in quest next --hosts and admit --rank

## Goal

Factor host CPU/PSI headroom into `quest next --hosts`, `quest admit --rank`, and `quest next --apply` spillover decisions so a brief pressure or queue blip on a higher-priority host defers briefly rather than immediately spilling multi-hour builds onto a heavily loaded fallback host, with a bounded wait-vs-spill livelock cap and deterministic trace-replay proofs showing no starvation or fallback oscillation.

Non-goals: dispatching onto an unready host, replacing fail-closed `ready` semantics with a noisy instantaneous load score, hard-removing fallback x86-64 builders from host placement config, or storing host placement rules inside Quest.

## Plan

Decided 2026-12-31 (orchestrator, `/quest-import` for [#3011](https://github.com/kixel-ai/quest/issues/3011)):

- ✅ Keep fail-closed `ready` semantics intact and add a fresh, bounded host-headroom/PSI spillover watermark plus a bounded short wait-vs-spill policy with an explicit livelock/starvation cap (rejected: replacing `ready` with a noisy instantaneous load score; hard-removing the fallback x86-64 host from ARM-capable repos in `kixel-ai/dotfiles`'s `fleet.toml`, which wastes regional credits and warm `mbx` caches when the fallback has headroom; raising global timeouts).

Root cause verified in code:

- `packages/cli/src/pr/fleet.ts:365-456` (`fits.sort()` at `:435-442`) ranks eligible hosts strictly by binary `ready`, then `entry`, then quota headroom, then `--hosts` order (`docs/pull-requests/next.md:194`: "`load` ranks nothing").
- `packages/cli/src/pr/next/apply.ts:145-205` tries hosts in `fleet.ranked` order, immediately spilling onto a lower-priority `ready` fallback whenever the preferred host flips `ready: false` on a brief PSI blip (`avg60 >= 15 && avg10 >= 15` at `packages/cli/src/ci/gate.ts:95-101`) or a 10-second `sustainedQueue` (`packages/cli/src/ci/admission.ts:68,78`).
- `HostProbe` (`packages/cli/src/ci/probe.ts:12-43`) already carries `cpu.pressure`, `cpu.runningCpu`, `cpu.queuedCpu`, `cpu.budget`, `memory.headroom`, `pending`, `ready`, and `reason`.

Implementation details:

- **Shared watermark in `fleet.ts` (read-only + `--apply`)**: enforce the spillover watermark directly in `packages/cli/src/pr/fleet.ts` (`placements`, `rankFleet`, `rankWork`) rather than only inside `apply.ts`, so current `/quest-yolo` (`quest next --hosts`, `packages/cli/assets/skills/yolo.md:8-9`), `quest admit --rank`, and `quest next --apply` all stop spilling onto heavily loaded fallbacks immediately.
- **Headroom/PSI spillover watermark**: define a bounded spillover watermark combining host CPU utilization/committed ratio and CPU pressure (`avg10`/`avg60` on Linux, `load1`/`load5` on macOS, grounded in the measured 15% PSI threshold and host CPU budget). When a higher-priority eligible host is `ready: false` solely due to transient `load` or `queue` (not excluded, probe-failed, or memory-exhausted) while a lower-priority `ready: true` fallback exceeds the spillover watermark, withhold that above-watermark fallback from `fleet.ranked` and record the watermark hold in `fleet.excluded` instead of spilling immediately.
- **Bounded wait-vs-spill livelock cap (stateless + stateful)**:
  - **Host-side blip age (fleet-skew safe)**: add an optional, additive `busyForMs` (or `unreadySince`) field to `HostProbe` (`packages/cli/src/ci/probe.ts`, persisted/derived alongside `LeaseLedger` pressure/queue state) so `fleet.ts` withholds above-watermark fallbacks only while the higher-priority host's transient `load`/`queue` episode is below the spillover wait bound (`< SPILL_WAIT_MS`). Once the primary stays unready past `SPILL_WAIT_MS`, `fleet.ts` unlocks the fallback into `fleet.ranked` so stateless `quest next --hosts` callers never starve. Older host snapshots omitting the optional field stay readable in `readable()` (`packages/cli/src/pr/fleet.ts:199-210`) and fall back cleanly without breaking mixed-version fleets.
  - **Per-target monotonic livelock cap (`apply.ts` + `admit --rank`)**: track per-target spillover deferral start time in `quest loop` state for `quest next --apply` (and accept optional per-target `waitedMs` in `quest admit --rank` JSON), clearing it on dispatch, completion, or primary recovery. Even if a primary flaps `ready: true`/`false` and resets host-side `busyForMs`, the monotonic per-target livelock cap unlocks the fallback once elapsed—guaranteeing bounded progress with zero starvation or fallback oscillation. Surface the deferral clearly in `apply.ts` (`deferred` reason and route/decision output).
- **Preserve spillover when fallback has headroom**: when the fallback host is below the headroom/PSI watermark, keep it in `fleet.ranked` for immediate spillover so regional compute and warm build caches stay utilized.
- **Documentation**: update `docs/pull-requests/next.md` (lines 166-205) to document the headroom/PSI spillover watermark, withheld-fallback `excluded` reason, bounded wait-vs-spill policy, livelock cap, and updated `load`/deferral semantics.

Verification:

- Add deterministic trace-replay tests in `packages/cli/test/next-fleet.test.ts` and `packages/cli/test/next-apply.test.ts` modeled on the measured primary-ARM / fallback-x86-64 pressure traces from [#3011](https://github.com/kixel-ai/quest/issues/3011), proving:
  - brief primary PSI/queue blips withhold an above-watermark fallback from `fleet.ranked` (with a clear `fleet.excluded` reason) in both read-only `quest next --hosts` / `quest admit --rank` and `quest next --apply`;
  - spillover still dispatches immediately when the fallback host is below the watermark;
  - sustained primary saturation unlocks the fallback once `SPILL_WAIT_MS` or the per-target livelock bound expires (bounded wait, zero starvation for both stateless and `--apply` callers);
  - alternating pressure probes (primary flapping `ready`) still hit the monotonic per-target cap without fallback oscillation;
  - mixed-version `HostProbe` snapshots omitting optional blip-age fields rank cleanly;
  - cancellation/crash recovery and round-to-round transitions preserve exact queue-transition/route decision semantics.

## Related

- [#3011](https://github.com/kixel-ai/quest/issues/3011) - fleet admission and review placement investigation
