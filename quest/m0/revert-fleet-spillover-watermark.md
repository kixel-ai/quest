# [S] Revert fleet spillover busy watermark and write-on-probe ledger state

## Goal

Revert PR `#3049` (`2e337d32a`, fleet spillover busy watermark), restoring `quest admit --probe` as strictly read-only and deleting `agent_busy` SQLite mutations, `.git/quest/loop-spill.json`, `busyForMs`/`retryAfterMs`/`waitedMs`, and `spillover_wait` coordinator choreography.

Non-goals: reverting `#3043` (`--review-hosts`) or changing host-side Linux PSI `sustainedSaturated` filtering.

## Plan

Decided 2027-01-01 (maintainer, `/quest-plan` after 2027-01-01 PR audit): ✅ revert `#3049` — `probeAgent()` broke `quest admit --probe`'s read-only contract by taking an `#exclusive` SQLite write lock to mutate `agent_busy`, suffered a stale-episode bug whenever probes paused after a brief blip, and pushed Quest toward a distributed hold scheduler across five layers (rejected: patching write-on-probe and stale episodes in place).

- **Restore read-only probes (`packages/cli/src/ci/lease-ledger.ts`, `probe.ts`, `admission.ts`):**
  - Remove the `agent_busy` table creation/mutation (`probeAgent` write-lock path and `#clearBusy`) from `packages/cli/src/ci/lease-ledger.ts` so `quest admit --probe` performs read-only capacity checks (except dead-lease reaping as before `#3049`).
  - Remove `busyForMs` from `HostProbe` in `packages/cli/src/ci/probe.ts`.
- **Remove spillover hold state (`packages/cli/src/pr/fleet.ts`, `pr/loop.ts`, `pr/next/apply.ts`, `commands/admit.ts`):**
  - Delete `.git/quest/loop-spill.json` persistence from `packages/cli/src/pr/loop.ts`.
  - Remove `retryAfterMs`, `waitedMs`, `warnSpill`, and spillover-wait placement branches from `packages/cli/src/pr/fleet.ts`, `packages/cli/src/pr/next/apply.ts` (`"spillover_wait"`), and `packages/cli/src/commands/admit.ts` (`--rank` spillover wiring).
  - Keep `#3043`'s `--review-hosts` placement and `#3099`'s `--exclude` / planning-merge handling intact.
  - Update `docs/pull-requests/next.md` and `docs/gate.md` to drop spillover watermark references, and remove `#3049`'s spillover tests.
- **Verification:**
  - Record `#3049` in `## Caused by` (`medium` severity — read-only probe mutation, stale busy-episode bug, and scheduler bloat).
  - Run `just gate`.
