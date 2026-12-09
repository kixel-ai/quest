# [S] Cut per-case git spawns in merge and resolve property tests

## Goal

Cut per-case `git` process spawns in `test/resolve.test.ts`, `test/base-merge.test.ts`, and `test/merge.test.ts` so all three property tests finish well within `scripts/test.ts`'s 300 s wall timeout on Windows under load without dropping seeds or raising timeouts.

Non-goals: relaxing assertions, shrinking seed coverage, or raising `scripts/test.ts`'s 300 s timeout.

## Plan

All three tests hit `scripts/test.ts`'s 300 s wall timeout on Windows under load because each spawns hundreds of synchronous `git` children:

- `test/resolve.test.ts` and `packages/cli/src/resolve.ts`: `resolveFile()` unconditionally spawns `git config --get merge.conflictStyle` (`diff3()`) even when `conflicts === 0` (all 300 seeds in the non-overlapping link rewrite test have 0 conflicts). Skip `diff3()` in `resolveFile()` when no conflicts remain (speeding up production clean merges too), and accept/cache conflict style so the 300-seed property tests avoid 300-600 redundant `git` spawns.
- `test/base-merge.test.ts`: `gitHistory(dir)` in `test/git-history.ts` already reuses one persistent `git cat-file --batch` per directory; the ~840 spawns across 60 seeds come from per-seed `git fast-import`, `git merge-tree`, 3x `git commit-tree`, and 9x `git merge-base` calls inside `BaseMerges.#step`. Batch `fast-import`/`commit-tree` work across seeds, and cut `merge-base` spawns while preserving exact criss-cross merge semantics (`test/base-merge.test.ts:298-300`, where multiple lowest common ancestors must return `null` rather than a single base): either compute exact DAG LCAs in memory (returning `null` when more than one LCA exists) or keep git as the oracle for merge histories via one batched `git merge-base --all` per seed.
- `test/merge.test.ts`: `"matches git merge-file --diff3 on random edits"` runs 300 serial `spawnSync("git", ["merge-file", ...])` calls (semantically distinct from `merge-ort`, so keep `git merge-file --diff3` as the oracle). Use bounded-concurrency async spawns with a shared temp directory so all 300 seeds stay intact while cutting Windows wall time cleanly.
- Measure spawn counts and wall time before and after on native Windows (noting seed counts; Linux merge-queue CI preserves `test/budget.ts`'s 10 s CPU budget).
- Verification: `just check` and `just test` pass with full seed counts preserved.

## Hosts

- windows - measure and verify native Windows wall-time improvement under 300 s

## Closes

- [#1639](https://github.com/kixel-ai/quest/issues/1639)
