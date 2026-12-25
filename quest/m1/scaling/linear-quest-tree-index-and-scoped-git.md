# [M] Index quest trees to O(N+E), cache blob ASTs, and bound git history scans

## Goal

Eliminate $O(N^3)$/$O(N^2)$ quest-tree validation blowups, whole-repository `git ls-tree` scans, redundant Markdown reparsing during `remove()`, and unbounded root-to-HEAD `git log --find-renames` history walks so `quest check`, `quest unblocked`, `quest waiting`, `quest next`, and `quest-land` stay fast on repos with 1,000+ open quests or 5,000+ completed quests in git history.

Non-goals: changing quest Markdown grammar, validation rule semantics, or the quest-tree directory contract.

## Plan

- **Pre-indexed $O(N+E)$ `TreeIndex` in `packages/core` (`packages/core/src/{doc,rules,ready,unblocked,edit}.ts`)**:
  - Build a lightweight indexed view over `readonly Doc[]` (`byPath: Map<string, Doc>`, `childrenByParent: Map<string, Doc[]>`, `epics: Set<string>`, and precomputed gate/reverse-gate adjacency lists) so `isEpic()`, `ancestors()`, `children()`, `gates()`, `collisions()` (prefix trie or path-ancestor walk instead of $O(N^2)$ `startsWith`), `cycles()`, `ready()`, `unblocked()`, and `stalled()` run in **$O(N + E)$** instead of $O(N^2 \log N)$ / $O(N^3)$.
  - Update `remove()` and `emptiedEpics()` in `packages/core/src/edit.ts` to track and update affected docs incrementally across the fixed-point loop instead of reparsing every surviving Markdown file from raw text on every iteration.
- **Scoped `listTree()` & blob-OID AST caching (`packages/cli/src/quest/tree.ts`, `packages/cli/src/pr/landed.ts`)**:
  - Scope `committedSources()`'s `listTree()` call (`packages/cli/src/quest/tree.ts`) to `["--", "quest"]` instead of enumerating every file in the entire repository, and verify non-quest repo link targets lazily in one `git cat-file --batch-check` call over only the distinct referenced paths. For any path reported `missing`, check its parent directory prefixes for a gitlink (`mode 160000` via `git ls-tree <commit> <prefixes...>`) and route submodule paths through the existing `pins()` logic so links inside submodules are never falsely flagged as broken (`docs/quest-log.md:364`).
  - Cache parsed `Doc` objects by git blob OID in memory across repeated `treeCheck()` calls within a process (such as `tip`, `fork`, and `base` checks inside `landingCheck()`).
- **Bound git history walks (`packages/cli/src/quest/move.ts`, `packages/cli/src/pr/liveness.ts`)**:
  - Bound `quest check --fix`'s deletion/rename discovery (`git log --diff-filter=D --find-renames -- quest`) and `liveness.ts` missing-wait lookups to a sensible commit window (e.g., `merge-base` range or recent commit cap with fallback only for specific missing paths via path-scoped `git log -1 -- <path>`) so 5,000 completed quests in history never trigger multi-second full-repo rename scans.
- **Verification**:
  - Add differential/property tests in `packages/core/test/` verifying identical findings, rankings, stalled gates, and `remove()` outputs between the indexed $O(N+E)$ implementation and the reference semantics across generated graphs (epics, cycles, waits, collisions), plus a synthetic 2,000-quest benchmark script verifying sub-second validation and `stalled()` execution.
  - Add git-fixture tests in `packages/cli/test/` verifying scoped `listTree` + `cat-file --batch-check` link validation (including submodule links routed to `pins()`), blob-OID cache reuse, and bounded history rename lookup.
  - Run `just check` and `just test`.

## Related

- [Split packages/manifest from core and decouple packages/land from cli](/quest/m1/conflict-decoupling/split-core-and-decouple-land-from-cli.md) - touches `packages/core` package boundaries
- [Parallelize pullRequestStatuses, deduplicate quest next sweeps, and batch abandoned hold lookups](/quest/m0/scaling/parallel-pr-status-and-batched-next.md) - reduces repeated `treeCheck()` invocations in `quest next`
