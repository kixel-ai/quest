# [M] Split and prune quest test and task-cache while capping toolchain emulation

## Goal

Keep `#2979`'s Cargo `include` caching (justified by `moq-dev/moq`'s 42 CPU-minute Miri tasks in [kixel-ai/quest#2969](https://github.com/kixel-ai/quest/issues/2969)), codify a clear boundary against further bespoke build-system/toolchain reimplementation in `docs/caching.md` and `quest/m0/ci/README.md`, and split and prune `packages/cli/src/ci/task-cache.ts` (`1,975` LOC) and `packages/cli/src/ci/test.ts` (`1,983` LOC) to shrink net production LOC without regressing cache hits or admission behavior.

Non-goals: reverting `#2979`, dropping Cargo/JS/Nix pass caching, or changing `quest.toml`'s public schema.

## Plan

Decided 2026-12-30 (maintainer, `/quest-plan` after 24h PR audit of `#2979`, `#2949`, `#2985`, and `#2978`):

- ✅ Keep `#2979` for its measured product-repo velocity payoff (`moq-dev/moq` Miri caching), document a clear cap on bespoke toolchain-internal reimplementation, and run a targeted pruning/modularization pass on `task-cache.ts` + `test.ts` (rejected: reverting `#2979` and losing `moq-dev/moq` Cargo caching; letting `task-cache.ts` + `test.ts` grow past 4,000 LOC unchecked).
- Record the caching boundary in `docs/caching.md` and `quest/m0/ci/README.md`: prefer native toolchain metadata or fail uncached for exotic toolchain quirks unless backed by measured product-repo CPU payoff, honoring `VISION.md`'s anti-goal against build-system cloning.
- Audit `packages/cli/src/ci/task-cache.ts` and `packages/cli/src/ci/test.ts` to delete dead/redundant branches left behind by the `#2949`/`#2985`/`#2978` lease-ledger transition, deduplicate shared path/hashing/manifest logic, and split cohesive subsystems (e.g., Cargo config fingerprinting vs generic task-cache store) so net production LOC drops meaningfully.
- Verify cache keys, Cargo include traversal, diff selection, and worker admission stay identical across `test.test.ts`, `task-cache.test.ts`, `test-cargo.test.ts`, `test-cache.test.ts`, and `test-admission.test.ts` under `just gate`, reporting exact before/after production LOC in `## Validation`.

## Related

- [Reserve learned tree-wide memory peaks per host](/quest/m0/gate-peak-memory-profiler.md) - open PR `#2991` is editing `gate.ts` and `test.ts`
