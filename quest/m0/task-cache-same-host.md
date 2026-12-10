# [S] Allow shared same-host quest test task cache across local agents and CI runners

## Goal

Relax the strict single-UID ownership check in `taskCache()` (`packages/cli/src/task-cache.ts:654`) when a trusted host explicitly configures a shared local task-cache directory, so local agent sessions and local `ci-slot` runner accounts on the same machine share `quest test` passes natively without re-running identical tasks.

Non-goals: weakening default single-user `~/.cache/quest/tasks` (`0o700`) safety when unconfigured, allowing world-writable cache directories, enabling local cache reads on runners that execute unreviewed untrusted PR code (`--no-local-cache` stays enforced there), or provisioning host Unix groups/directories (which lives in host configuration per `AGENTS.md`).

## Plan

Decided 2026-12-10 (maintainer, `/quest-plan` CI velocity overhaul, Q2):

- ✅ **Share same-host task passes between local agents and `ci-slot` runners:** relax `packages/cli/src/task-cache.ts:654` for an explicitly configured shared local cache directory on trusted hosts so a task passed by a local agent is reused directly by the local CI runner (and vice versa) with zero network round-trip.

Implementation design (`packages/cli/src/task-cache.ts`, `packages/cli/src/test.ts`, `README.md`):

1. **Preserve strict default single-user mode:**
   - When no shared task-cache directory is configured, keep `$XDG_CACHE_HOME/quest/tasks` (else `~/.cache/quest/tasks`) requiring `info.uid === process.getuid()` and `(info.mode & 0o022) === 0` (`0o700`).
2. **Explicit opt-in shared local cache directory (`QUEST_SHARED_TASK_CACHE`):**
   - Support an explicit environment setting (e.g. `QUEST_SHARED_TASK_CACHE=<dir>`) pointing at a host-provisioned shared directory owned by a trusted group (e.g. `0o2770` setgid, shared exclusively by the interactive/agent user and trusted `ci-slot` runner users).
   - Validate directory permissions strictly before reading or writing:
     - Refuse world-writable (`(info.mode & 0o002) !== 0`) or world-accessible-write directories unconditionally.
     - Require that either `info.uid === process.getuid()` or the current process is a member of `info.gid` (`process.getgid?.() === info.gid || (process.getgroups?.().includes(info.gid) ?? false)`) and the directory is group-writable (`(info.mode & 0o020) !== 0`).
     - Refuse symlinks on the cache root or entries if unsafe, and fail loud with an actionable error message naming the misconfigured mode/group.
3. **Group-friendly atomic entry writes (`packages/cli/src/disk-cache.ts`, `packages/cli/src/task-cache.ts`):**
   - In shared mode, write cache entries atomically (`tmp` + `rename`) with `0o660` file mode (applying `chmodSync` after creation so restrictive umasks like `0o022` or `0o077` do not block the sibling user from reading or LRU-evicting entries) and `0o2770` subdirectories if nested.
   - Ensure concurrent reads/writes/LRU evictions between two UIDs handle `ENOENT` races cleanly without failing the run.
4. **Preserve opt-outs:**
   - `--no-cache` and `cache = false` bypass the shared local cache completely, and `--no-local-cache` (once landed by [Share task results across hosts through Kixel Quest](/quest/m0/ci/task-cache-remote.md)) also ignores `QUEST_SHARED_TASK_CACHE`.
5. **Verification:**
   - Add unit tests in `test/task-cache.test.ts` (or `test/test.test.ts`) covering: default strict UID/`0o022` refusal unchanged; `QUEST_SHARED_TASK_CACHE` accepting a group-writable `0o2770` directory owned by a matching group; refusing a world-writable (`0o777`/`0o772`) shared directory; refusing a directory whose group the caller does not belong to; atomic `0o660` pass file creation under a `0o077` umask; and `--no-cache` bypass.
   - Document `QUEST_SHARED_TASK_CACHE` concisely in `README.md`.

## Related

- [Share task results across hosts through Kixel Quest](/quest/m0/ci/task-cache-remote.md) - adds cross-host remote task caching and `--no-local-cache`
- [Support fast tailnet HTTP backend for quest test remote task cache](/quest/m0/task-cache-tailnet.md) - shares passes across separate tailnet hosts
