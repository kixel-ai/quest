# [M] Profile and cut quest dev-loop startup latency

## Goal

Measure and cut `quest`-owned dev-loop startup latency across Nix dev shell entry (`nix/mk-flake.nix` and `quest run` dev-shell evaluation/capture) and `quest worktree` creation/hook setup (`src/cli/worktree.ts`, `src/cli/worktree-hook.ts`) on both `kixel-ai/quest` and a large repository (such as `moq-dev/moq`), while preserving toolchain-identity and disk-budget safety guarantees.

Non-goals: optimizing `dev-shell-hook` (`bin/dev-shell-hook`, agent `bash-env.sh` loaders, and the OpenCode plugin), which lives in `kixel-ai/dotfiles` and is planned in that repository's quest tree per `AGENTS.md`.

## Plan

Decided 2026-11-28 (maintainer, `/quest-plan`, follow-up from [kixel-ai/kixel.quest#287](https://github.com/kixel-ai/kixel.quest/pull/287)):

- ✅ **Milestone `m0`:** startup latency is paid on every agent worktree launch and dev-shell invocation across all active repositories today.
- ✅ **Scope and worktree accounting:** profile both Nix dev shell entry and `quest worktree` setup first, then cut the top measured bottlenecks — allowing cached or faster disk-usage accounting in `quest worktree` rather than requiring full synchronous per-file JS `diskUsage()` walks under the global lock on every allocation, as long as configured `capacity` and free-space checks remain enforced (rejected: preserving exact synchronous per-file `diskUsage()` walks under the lock; profiling Nix dev shell entry only while skipping `quest worktree`).

Known hotspots to measure first:

- **Nix dev shell entry:** `nix develop --command true` measures ~1.2s warm on `kixel-ai/quest`; `nix/mk-flake.nix`'s `shellHook` walks up to `flake.nix` and hashes `flake.nix` + `flake.lock` on every shell entry; `quest run` evaluates the dev shell via `nix eval --json` on every cached run (and coordinate with [task-cache-environment.md](/quest/m0/ci/task-cache-environment.md)'s one-shot `nix develop --command env -0` capture if landed).
- **`quest worktree` setup (`src/cli/worktree.ts`, `src/cli/worktree-hook.ts`):** `derivedDefaults(main)` runs synchronous recursive JS `diskUsage()` over `main` and its `modules`, and `admit()` -> `usage(registry)` runs synchronous recursive `footprint(record.path)` (`diskUsage()`) over every registered worktree across all repositories while holding the global registry lock; `worktree-hook.ts` also runs multiple sequential `git` subprocesses on `WorktreeCreate` / `SessionStart`.

Implementation notes:

- Record reproducible before/after wall-clock phase breakdowns on `kixel-ai/quest` and a large repository with multiple registered worktrees before changing code.
- Cut the highest-impact measured costs: replace full synchronous JS directory walks under the registry lock with cached/incremental or fast native footprint accounting (refreshing stale entries cleanly on create/release/remove while preserving capacity and free-space rejection), reduce redundant `git` spawns in `worktree.ts` / `worktree-hook.ts`, and trim unnecessary Nix eval or `mkFlake` `shellHook` overhead.

Tests: unit and regression tests cover disk-budget capacity enforcement, free-space admission checks, stale footprint refresh, and `mkFlake` dev-shell identity checks; PR validation reports measured before/after startup timings for both Nix dev shell entry and `quest worktree` creation/hooks.

## Related

- [A cached task pass covers the environment the task ran with](/quest/m0/ci/task-cache-environment.md) - addresses per-task `nix develop` startup inside `quest run`
- [Speed up kixel-ai/quest's check and test loop](/quest/m0/fast-check/README.md) - cuts check and test runtime after startup
