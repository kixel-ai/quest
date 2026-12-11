# [S] Distinguish tracked from untracked files in task digests and drift checks

## Goal

Tag untracked files in every `quest test` task digest and in the publish-time drift check so staging a file (`git add`) or untrack-removing it (`git rm --cached`) with unchanged bytes invalidates a pass recorded in the prior tracked state, while keeping clean tracked-only digests unchanged and warm with no new `quest.toml` configuration.

Non-goals: adding a per-task opt-in `quest.toml` knob for Git-tracked hashing, ignoring untracked files globally for `nix = true` tasks (every cached task already requires `nix = true` and a shell command can read untracked files directly), or changing Cargo's complete-batch workspace cache inputs.

## Plan

Decided 2026-12-11 (maintainer, `/quest-run`): ✅ tag untracked entries in every task's digest (keeping tracked entries' serialization unchanged so clean, tracked-only digests stay warm) with no new `quest.toml` field, and reflect tracked/untracked state in the publish-time drift check (rejected: an opt-in Git-tracked task knob; ignoring untracked files for every `nix = true` task, which is unsound because every cached task already sets `nix = true` at `packages/cli/src/test.ts:803`).

Implementation design (`packages/cli/src/task-cache.ts`, `packages/cli/src/test.ts`, `quest.toml`, `test/task-cache.test.ts`, `test/test.test.ts`):

1. **Carry tracked/untracked state on `TreeFile` (`packages/cli/src/task-cache.ts:153-221`):**
   - Today `treeFiles()` merges `ls-files --others --exclude-standard` into `dirty` (`packages/cli/src/task-cache.ts:190`) and emits `{ path, mode, oid }` without recording whether the file is tracked in the Git index. Because Git flakes (`nix build .#x`) ignore untracked files, a pass recorded while a file is untracked has the same digest after `git add` brings the file into the flake build.
   - Record tracked/untracked state on `TreeFile` (for example, `untracked?: true` or `tracked: boolean`) based on whether the path came from `ls-files --others --exclude-standard` rather than the index (`ls-files --stage`).
2. **Tag untracked entries in task digests without churning clean caches (`packages/cli/src/test.ts:840`):**
   - Keep tracked files serialized identically as `[file.path, file.mode, file.oid]` and serialize untracked files with an explicit tag (for example, `[file.path, file.mode, file.oid, "untracked"]`).
   - Clean, tracked-only checkouts produce the exact same digest as before (keeping local and remote caches warm with no digest version bump), while `git add` or `git rm --cached` on a file in a task's read set changes its digest even when file bytes stay identical.
   - Continue hashing untracked files' working-tree bytes so a task running inside a Nix dev shell that directly reads an untracked file still invalidates when those bytes change.
3. **Detect tracked-state transitions in the publish-time drift check (`packages/cli/src/test.ts`):**
   - Ensure the publish-time drift check (`changedSince` at `packages/cli/src/test.ts:1181-1192,1341-1363`, updated by [test-engine-overhead.md](/quest/m0/ci/test-engine-overhead.md)) also checks tracked/untracked state transitions, not only file mtime/bytes or newly added untracked paths, so running `git add` or `git rm --cached` while a task executes prevents publishing a pass under the stale digest.
4. **Re-enable `[tests.package]` caching (`quest.toml:139-148`):**
   - `[tests.package]` currently sets `cache = false` specifically because the pass cache does not distinguish untracked files from tracked ones (`quest.toml:139-148`). Remove `cache = false` and update its comment once this lands.
   - Downstream note: `moq-dev/moq.pro` can then drop its uncached-when-untracked workaround from [moq-dev/moq.pro#6111](https://github.com/moq-dev/moq.pro/pull/6111).
5. **Verification:**
   - Unit tests covering: (a) holding bytes fixed across `git add` changes the task digest and refuses to replay a pass recorded while untracked, (b) `git rm --cached` with unchanged bytes also invalidates, (c) clean tracked-only digests stay byte-for-byte identical to the pre-change format, (d) modifying an untracked file's bytes still invalidates a cached task that reads it, and (e) running `git add` mid-task triggers the publish-time drift check and skips recording the pass.

## Required

- [Eliminate quest test hashing, parsing, and worktree env-cache overhead](/quest/m0/ci/test-engine-overhead.md) - refactors `treeFiles()` and the publish-time drift check in `test.ts` and `task-cache.ts` that this builds on

## Closes

- [#1803](https://github.com/kixel-ai/quest/issues/1803)
