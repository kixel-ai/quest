# [M] Support unit-scoped after dependencies on workspace tasks

## Goal

Allow `workspace = "cargo" | "js"` tasks in `quest.toml` to declare per-unit `after` dependencies via `[tests.<name>.unit_after]` that inherit transitively across workspace dependencies (`unit.member.units`), so unrelated workspace units neither pull in, lose diff-scoping (`reachedWhole`) from, nor fold cache-key digests (`KeyMaterial.after`) of unit-specific producer tasks, while keeping static manifest planning (`planTasks` / `quest test --json`) free of `cargo metadata` and preserving Quest's cache-soundness invariant (`docs/caching.md:154`).

Non-goals: adding an ordering-only `prepare` hook that omits producer digests from downstream cache keys (weakens `docs/caching.md:154` soundness and still runs on unrelated units unless unit-scoped), splitting downstream Cargo tasks per crate in `moq-dev/kodecs` (duplicates 5+ tasks and breaks Cargo workspace feature unification), or running `cargo metadata` inside `packages/core/src/manifest.ts` / the fleet CI scheduler.

## Plan

Decided 2026-12-27 (maintainer, `/quest-import` of [#2832](https://github.com/kixel-ai/quest/issues/2832)): ✅ add `[tests.<name>.unit_after]` mirroring `[tests.<name>.unit_inputs]`, inheriting transitively across `unit.member.units`, conservatively included during static manifest planning (`selectTasks` / `expand` / `planTasks` / `quest test --json` without `cargo metadata`) and pruned at runtime in `quest test` once workspace units resolve, preserving `docs/caching.md:154` cache soundness (rejected: an ordering-only `prepare` hook, which weakens cache soundness and still runs on unrelated crates; repo-side task splitting in `moq-dev/kodecs`, which duplicates 5+ tasks and breaks Cargo feature unification).

Context: in `moq-dev/kodecs#682`, adding task-wide `after = ["rattle"]` to 7 Cargo/Miri gate tasks caused unrelated crate edits (e.g. `kodecs-opus`) to pull `[tests.rattle]` (`cache = false`) via `expand()`, caused `.rt` edits to set `reachedWhole(task) == true` via `viaProducers(task)` (disabling diff-scoping across the whole workspace), and folded `[tests.rattle]`'s full digest into every crate's `KeyMaterial.after` (busting public cache passes for unrelated crates).

Implementation:

- **Manifest schema & static validation (`packages/core/src/manifest.ts`):**
  - Add `"unit_after"` to allowed test table keys (`manifest.ts:352`, beside `"unit_inputs"`) and `unitAfter: Record<string, string[]>` to `ManifestTask` (defaulting to `Object.create(null)` in `readTask()` at `manifest.ts:1007-1010`).
  - Parse `[tests.<name>.unit_after]` in `readTask()` (`manifest.ts:1074-1082`, mirroring `unit_inputs`): require `task.workspace !== null` (`"cargo" | "js"`), expect a table mapping unit names to non-empty/valid task-name lists (deduplicated).
  - Include every task named in `task.unitAfter` alongside `task.after` in:
    - `settle` default `cache` resolution (`manifest.ts:593,607`): a test referenced by another task's `unit_after` defaults to `cache = false` (a reused pass would leave its generated outputs unwritten).
    - `checkAfter()` (`manifest.ts:1495-1545`): validate target existence, kind rules (no interactive `task`), tier inclusion, `fast` phase cannot wait on `main`, platform/`outputs` compatibility, and cycle detection across the combined `after` + `unit_after` graph.
    - `checkReleaseGate()` (`manifest.ts:1551-1580`): forbid release-gating tests from depending via `after` or `unit_after` on a `release_gate = false` nightly test.
    - `redeclaredTasks()`: ensure edits to `[tests.<name>.unit_after]` invalidate the task cleanly.
  - Validate unknown unit names at workspace load time in `packages/cli/src/ci/test.ts:758-761` (matching `unit_inputs`, failing loud on any unit name absent from `all`).
- **Transitive inheritance (`packages/cli/src/ci/task-cache.ts` & `packages/cli/src/ci/test.ts`):**
  - Mirror `unit_inputs` inheritance (`packages/cli/src/ci/task-cache.ts:1471`): for any workspace unit, compute its effective `unit_after` producers as the deduplicated union of `task.unitAfter[name]` across every `name` in `unit.member.units` (the unit itself plus its transitive workspace dependencies), in stable order.
- **Conservative static planning, `--json` edges, and runtime pruning (`packages/core/src/manifest.ts:1676-1828`, `packages/cli/src/ci/test.ts`):**
  - Keep `selectTasks()`, `expand()`, `planTasks()`, and `pickTasks()` (`manifest.ts:1720-1828`, used by `quest test --json` and fleet CI's pure manifest planner) free of `cargo metadata` and workspace inspection by conservatively including `unit_after` producers in static `reachedPaths().all(task)` and `before(task)`.
  - **Expose `unit_after` edges in `quest test --json` (`packages/cli/src/ci/test.ts:494-513`):** emit the conservative deduplicated union of `task.after` and all `task.unitAfter` producer names in each entry's `after` array in `testOutput`, so external dispatchers and the fleet CI scheduler order cross-platform `outputs` producers ahead of the workspace task and hand over their artifacts before the consumer leg runs.
  - Keep `viaProducers(task)` (`manifest.ts:1691-1698`) scoped to task-wide `task.after` (which still triggers `reachedWhole(task)` in `test.ts:731-736`), and expose per-producer reachability (e.g. `reached.all(producer).size > 0` past `task.exclude`) so a change reaching only a `unit_after` producer selects **only** the workspace units whose transitive `unitAfter` closure includes that producer — never forcing `reachedWhole(task) == true` for unrelated units.
  - In `packages/cli/src/ci/test.ts`:
    - Do not treat a `unit_after`-only producer as a whole-task prerequisite in `prerequisites` (`test.ts:523`) unless selected units need it; ensure `--unit` and `--task-unit` work cleanly on workspace tasks declaring `unit_after`.
    - **Move cross-platform `handedOver()` missing-output check for `unit_after` producers after unit selection (`test.ts:560-575`):** keep task-wide `task.after` `handedOver()` checks as before, and check `handedOver()` outputs for `unit_after`-only producers only after workspace units are selected and only for producers required by the selected units' transitive closures (so an unrelated crate edit on another platform does not fail on an unneeded producer's `outputs`).
    - After workspace unit selection (`test.ts:756-788`), compute the set of producers actually required by the selected units' transitive `unitAfter` closures (plus task-wide `after`). Prune any `unit_after`-only producer (and its own unneeded transitive prerequisites) that was conservatively added by `pickTasks()` when neither `--only`, its own diff selection as a test, nor any selected unit needs it.
    - Update `fingerprint` (`test.ts:583-589` — walking `task.after` and `unit_after` producers so `cache = false` producers referenced only by `unit_after` still get fingerprinted for dependent units), `needed` (`test.ts:978-984`), `fast` phase propagation (`test.ts:990-995`), `keyed` (`test.ts:1002-1007`), and `schedule()` dependency blocking (`test.ts:1141-1143`) so each unit/group waits only on `task.after` plus the transitive `unitAfter` producers of its units.
- **Scoped cache digesting & post-run recheck (`packages/cli/src/ci/test.ts:836-927,1288-1305`):**
  - In `digestOf()` (`test.ts:836-907`), build `before` for a cache `group` from `task.after` plus the transitive `unitAfter` producers of the units in `group` (the selected Cargo batch or single JS package), and check `handedOver()` / `uncachedBefore` against that group's effective producers.
  - In `changedSince()` (`test.ts:1288-1305`), walk each group's effective producers (`task.after` plus the transitive `unitAfter` producers of the units in that group) when recomputing digests after execution, so a `cache = false` `unit_after` producer's fresh digest is recomputed and dependent units' passes are actually recorded and replayed instead of failing with `its inputs changed while it ran`.
  - Unrelated units neither run the `unit_after` producer nor fold its digest into `KeyMaterial.after` (preserving public cache hits across `.rt`/producer edits), while units whose transitive closure includes the producer still depend on and key on its digest (`docs/caching.md:154`).
  - Keep `--explain-key` (`test.ts:914-927`) printing each group's effective `after` parts accurately.
- **Documentation & verification:**
  - Document `[tests.<name>.unit_after]` (including conservative `--json` `after` edges) in `docs/ci.md:210-243` (beside `unit_inputs`) and `docs/caching.md:154-242` (selection and batch digest rules).
  - Add unit tests in `packages/core/test/manifest.test.ts` (parsing, non-workspace rejection, unknown target, cycle, tier, `fast` phase, `release_gate = false`, default `cache = false`, conservative `planTasks`/`--json` exposing `unit_after` in `after`, `reachedPaths` keeping `viaProducers` task-wide) and `packages/cli/test/` (Cargo and JS workspace tests: unknown unit error, transitive inheritance across `unit.member.units`, unrelated crate edit prunes `unit_after` producer and keeps cache key stable when producer files change, cross-platform `handedOver()` `outputs` ignored when no selected unit needs the `unit_after` producer and enforced when one does, producer edit selects only dependent crates rather than `reachedWhole`, `cache = false` `unit_after` producer fingerprinted + `changedSince()` rechecked so dependent unit passes are recorded and replayed, `--unit` / `--explain-key` / `--json` / `needed` / `schedule` ordering).
  - Run `just check` and `just test`.

## Closes

- https://github.com/kixel-ai/quest/issues/2832

## Related

- [Ship central fleet CI scheduler and outbound pull-based quest workers](/quest/m0/ci/fleet-ci-scheduler-and-workers.md) - fleet CI scheduler relies on `planTasks` / `--json` staying free of `cargo metadata`
