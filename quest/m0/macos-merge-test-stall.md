# [S] Root-cause and fix macOS 300s stall in test/merge.test.ts gitMerges

## Goal

Reproduce, root-cause, and fix the intermittent 300s stall in `test/merge.test.ts`'s `gitMerges` (`matches git merge-file --diff3 on random edits, seeds 1-100`) under full `just test` on macOS while keeping the seeded `git merge-file --diff3` differential oracle intact.

Non-goals: weakening or removing the 300-seed `diff3` property oracle, hiding the stall behind retries or longer outer timeouts, or conflating this with Windows spawn overhead (`#1639`).

## Plan

Triaged 2026-12-10 (`/quest-import` of [#1794](https://github.com/kixel-ai/quest/issues/1794)):

1. **Instrument and isolate `gitMerges` (`test/merge.test.ts:14-54`):**
   - Add per-child diagnostics recording seed, PID, `exit`, stdout/stderr EOF, and `close` timestamps under a bounded per-child failure handler, reaping any still-live child processes on error/timeout so failed runs never leak `git` children.
   - Reproduce by slowing/delaying the spawn/stream path on macOS (never by loading host CPU) to separate a hung `git merge-file` process from a Bun `child_process` `close`-event / pipe-EOF race when 8 children spawn concurrently.
2. **Fix the root cause:**
   - Fix the verified cause (whether a Bun `child_process` stream/event bug, temp-dir/fd contention, or child-lifecycle handling in `gitMerges`) and verify sustained full `just test` runs on macOS pass without stalls.

## Hosts

- macos - reproduces under `just test` on macOS (Darwin / Bun)

## Closes

- [#1794](https://github.com/kixel-ai/quest/issues/1794)
