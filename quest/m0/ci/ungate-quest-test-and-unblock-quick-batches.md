# [S] Ungate quest test without an outer deadline and unblock quick batches

## Goal

Eliminate fleet-wide double-gating wait and head-of-line blocking when agents invoke `quest test` (directly or via `just check`/`just test`/`just gate`), grounded in 7-day `kixel-ai/quest` telemetry (`just check` spent 4.9h of 5.8h wall—84.5%—waiting in an outer `quest gate`; fleet-wide top 12 repos spent >1,200h waiting in `quest gate`):

1. Run `quest gate quest test ...` ungated (preserving process-group supervision and cancellation) with **no outer default deadline**, so `quest test` checks diffs and caches immediately without acquiring a 4-CPU / 4-GiB outer lease and inner queue waits never trip a 55-minute outer timeout.
2. Warn once when `quest test` runs inside an outer `quest gate just ...` lease without warning on legitimate nested callers such as `quest gate git push` pre-push hooks.
3. Prevent a waiting heavy batch in `quest test`'s `ask()` queue from head-of-line blocking `quick` (light/backfill-eligible) batches in the same run.

Non-goals: reverting `#3060`'s deliberate `backfills()` settling behavior (`packages/cli/test/gate-line.test.ts:190`), turning on `--fail-fast` by default for local runs (which would kill running independent siblings before they record passes), editing `packages/cli/assets/` prose rules (owned by [streamline-base-context-and-agents-md.md](/quest/m1/streamline-base-context-and-agents-md.md)), or parsing arbitrary `justfile` recipes inside `quest gate`.

## Plan

Decided 2027-01-01 (orchestrator, `/quest-plan` after 7-day gate telemetry audit):

- **Ungate `quest test` with no outer default deadline (`packages/cli/src/ci/gate.ts`):**
  - Add `"test"` to `UNGATED` (`gate.ts:588`) alongside `"review"`, `"check"`, and `"wait"`.
  - In `ungated()` / `gated()`, do not apply `DEFAULT_TIMEOUT` to an ungated `"test"` invocation unless the caller explicitly passed `--timeout`: each inner task `quest test` spawns already enforces its own 55-minute post-admission deadline, so inner queue time on a busy host must not kill the whole run with exit 124.
- **Targeted outer-gate notice (`packages/cli/src/ci/gate.ts`, `packages/cli/src/ci/test.ts`, `docs/gate.md`, `justfile`):**
  - Export the enclosing gate's program name (`QUEST_GATE_COMMAND` from `commandName(command)`) alongside `QUEST_GATE_LEASE`.
  - When `quest test` sees `QUEST_GATE_LEASE` set and `QUEST_GATE_COMMAND` is `just` (e.g. `quest gate just check/test/gate`), print a single stderr notice explaining that `quest test` already gates each task internally so wrapping it in `quest gate` queues before cache lookups—leaving `quest gate git push` pre-push hooks silent.
  - Note in `docs/gate.md` and `justfile` comments that `just check`, `just test`, and `just gate` delegate to `quest test` and gate each task themselves.
- **Unblock `quick` batches beside a waiting heavy batch (`packages/cli/src/ci/test.ts`):**
  - In `ask()` (`test.ts:1465-1475`), allow `quick` batches in `ready` to enter `gate()` even while one heavy batch is waiting in `admit()`, keeping single-heavy-waiter serialization intact so heavy batches still never reserve memory ahead of each other.
- **Verification:** Add unit tests in `packages/cli/test/gate.test.ts` and `packages/cli/test/test-admission.test.ts` covering: (1) `quest gate quest test` runs ungated with no outer default deadline (while honoring explicit `--timeout`), (2) nested `quest test` warns under `quest gate just ...` and stays silent under `quest gate git push`, and (3) a `quick` batch enters `gate()` while a heavy sibling is waiting in `admit()`. Run `just gate`.

## Related

- [Decompose ci/test.ts, shell-cache.ts, and core/manifest.ts into pure testable cores](/quest/m1/cli-redesign/split-ci-test-and-manifest-monoliths.md) - refactors `test.ts` scheduling into `test-scheduler.ts`
- [Streamline CONTEXT.md, language packs, and root AGENTS.md and tighten budgets](/quest/m1/streamline-base-context-and-agents-md.md) - can clarify ungated `quest test` / `just gate` usage in `CONTEXT.md`
