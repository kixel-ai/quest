# [M] Connect packages/land pure kernel to QueueState, fix model checks, and prune packages/land/src

## Goal

Resolve the shadow-reducer disconnect and LOC growth left by `#3114` and `#3142` (`packages/land/src/` grew +509 LOC to `10,799` LOC while 15/17 `Queue.transition` calls discard `effects`, `land-recovery.ts` passes dummy state, and `land-model.test.ts` carries dead checks and mirror drift):

- Make `packages/land/src/land-queue-kernel.ts` actually own the queue's pure lifecycle state (`active`, `suspects`, `persistedEnded: PickKey[]`, `refused`, transient cooldowns) with an exhaustive `switch (effect.type)` interpreter in `land-queue.ts`—and split per-PR recovery transitions cleanly out of `transitionQueue` instead of passing dummy `{ suspects: [], recovery }` objects from `land-recovery.ts:305,373,392`.
- Eliminate every silent model-check gap in `packages/land/test/land-model.test.ts`: restore the dead `"land while paused"` coverage check (`:470`), drive `removalRecoveryDecision` with real timeout and transient branches (`:340-349`), import `lostPushDecision` directly instead of hand-coding `< 2` (`:306-311`), track model `recovery` per PR matching production (`:56`), and wire `promotionDecision` drift into `explore()`.
- Deliver the real pruning pass `#3142` missed by consolidating shared refusal/comment/cooldown machinery across `land-queue.ts` (`2,374` LOC), `land-watch.ts` (`1,602` LOC), and `land-recovery.ts` (`967` LOC), bringing `packages/land/src/` materially below its pre-`#3114` `10,290` LOC baseline.

Non-goals: changing GitHub merge-queue semantics, back-sync policy, or `quest-land` wire formats.

## Plan

Decided 2027-01-02 (maintainer, `/quest-plan` PR audit): ✅ restructure `packages/land`'s kernel ownership, fix `land-model.test.ts`, and execute a real LOC-reducing prune across `land-queue`/`land-watch`/`land-recovery` (rejected: patching only the dead test lines while keeping the lossy shadow-reducer adapter).

- **Make the kernel the single source of truth (`land-queue-kernel.ts`, `land-queue.ts`, `land-recovery.ts`):**
  - Remove the lossy copy-in/copy-out `Queue.transition` adapter (`land-queue.ts:525-565`) and direct mutations outside the reducer (`publish`, `fail` retry/transient cooldown, `drop`, `settle`, `ownPass`, `restoreHeads` refused/cooldown state, and split `this.ended` vs `this.persistedEnded`).
  - Route side effects through an exhaustive `switch (effect.type)` interpreter so zero kernel effects (`"land"`, `"restore_refused"`, etc.) are silently dropped.
  - Extract per-PR recovery transitions into a small pure recovery kernel imported by `land-recovery.ts` instead of constructing fake `QueueMachineState` values.
- **Close model-check mirror drift (`packages/land/test/land-model.test.ts`):**
  - Restore `"land while paused"` on `"base push"`/`"settle"` and assert it in `expect([...seen].sort())`.
  - Exercise `timeoutBeforeStart = true`, `transientFault = true`, and `transientReady = false` in `steps()`, import `lostPushDecision` directly, change model `recovery` to per-PR so `"recovery_handback"` and `outage: true` are explored, and add `promotionDecision` drift transitions to `explore()`.
- **Prune duplicated plumbing (`land-queue.ts`, `land-watch.ts`, `land-recovery.ts`):**
  - Share the repeated `IDLE_DELAY` cooldown + attempt-limit refusal/reporting helper used by `restoreHeads()` (`land-queue.ts:1476-1486`) and `sayUnsaid()` (`land-watch.ts:716-757`), and eliminate redundant imperative glue replaced by the kernel interpreter.
  - Report exact before/after `packages/land/src/` LOC in `## Validation` (targeting well below `10,290` LOC).
- **Verification:**
  - Run `just gate`.
