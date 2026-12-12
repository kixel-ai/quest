# [S] Share verified dev-shell derivation cache entries across repository worktrees

## Goal

Key `cachedDevShell` (`packages/cli/src/task-cache.ts`) by canonical repository common git directory instead of checkout path `top` so every fresh worktree of the same repository reuses verified `dev-shell-drv` entries instead of running `nix path-info --derivation` twice on every fresh worktree.

Non-goals: sharing entries across distinct repositories, skipping `shellInputs()` validation or existing live-evaluation fallbacks on a new worktree, or changing in-tree submodule `path:` input handling (tracked separately in `/quest/m0/ci/dev-shell-path-input.md`).

## Plan

Verified in code (`packages/cli/src/task-cache.ts:445-516`, introduced as worktree-local in PR `#1849`): line 463 includes `top: canonicalPath(options.top)` in the `dev-shell-drv` digest, causing fresh worktrees to miss and run `devShell()` twice (live checkout + filtered temp copy `path:${dir}`), spending ~1.4–1.6 s wall / 2.3–2.6 s CPU in `test-bench.sh fresh` vs 0.42 s / 0.56 s in a reused checkout.

Implementation:
1. **Repository-scoped versioned key (`packages/cli/src/task-cache.ts`):**
   - Bump `cachedDevShell`'s cache key `version` from `1` to `2`.
   - Replace `top: canonicalPath(options.top)` with the canonical `git-common-dir` (when available; falling back to `canonicalPath(options.top)` if not in a standard git repo/worktree) so all worktrees of the same clone—agent worktrees, `quest land watch` checkouts, and `test-bench.sh fresh`—share entries while distinct clones/repositories remain isolated from external-input probe edge cases.
   - Retain every existing guard: `shellInputs()` still hashes working bytes/exec bits of declared shell files and `SHELL_PROBES` on each worktree, `customProbe()` and unsupported `path:`/symlink/submodule cases stay live, and `filtered === drv` still validates every cache write.
2. **Verification (`test/test.test.ts` + fresh-worktree benchmark):**
   - Update `test/test.test.ts:1484-1499` to cover: same-repository worktree hit (single evaluation), declared input change invalidation, cross-repository isolation, and a checkout-dependent or undeclared-input negative control that still refuses reuse.
   - Measure fresh-worktree wall/CPU time before and after (`scripts/bench/test-bench.sh fresh 10` or equivalent), separately from task-result misses in `/quest/m0/ci/cargo-config-portable-flags.md`.

## Closes

- [#1885](https://github.com/kixel-ai/quest/issues/1885)

## Related

- [Reuse dev-shell lookups with in-tree submodule flake inputs](/quest/m0/ci/dev-shell-path-input.md) - also modifies `cachedDevShell` in `packages/cli/src/task-cache.ts`
- [Keep task-cache Cargo config digests portable across worktrees](/quest/m0/ci/cargo-config-portable-flags.md) - addresses task-result misses across fresh worktrees
- [Measure residual quest overhead to decide whether quest daemon earns its cost](/quest/m1/daemon.md) - `#1885` reported fresh-worktree dev-shell overhead while benchmarking this quest
