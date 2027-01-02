# [M] Fix and simplify review log expiry, Antigravity /tmp sandbox around(), and macOS review test stall

## Goal

Fix concrete reliability and complexity regressions in `packages/cli/src/review/` from `#3151`, `#3126`, and `#3103`:

- **Review log expiry (`#3151`, `pins.ts`, `expiry.ts`, `review.ts`):** Remove the permanent wedge caused by any single unreadable/deleted fork pin (`pins.ts:57`), delete the re-introduced 39-line `legacyPins()` pre-`#2996` parser (`expiry.ts:31-69`), isolate `own` review logs in a dedicated namespace/directory so `.last` expiry never deletes the surviving namespace's pointer or leaks orphans, run lightweight expiry on normal branch `quest review` too (not just `quest review <PR>`), and avoid running synchronous full-store `reduceRounds` twice per file on every run.
- **Antigravity `/tmp` sandbox (`#3126`/`#3140`, `harnesses/agy.ts:55-84`):** Fix `around()` at the root by only calling `realpathSync.native` on `entry.isSymbolicLink()` inside an already-canonical directory (handling `EACCES`/`EPERM`/`EOPNOTSUPP`/`ENOENT`/`ELOOP`), eliminating `#3140` (Unix sockets), `/tmp` `ENOENT` races, and cyclic-symlink DoS in fewer lines.
- **Review hygiene & `#3146`:** Extract one shared `stallSince()` helper for `commands/review-run.ts:183-197` and `pr/next/gather.ts:442-463`, guard `reapRefs` (`worktree.ts:122-127`) with host/PID-namespace metadata, move `codex.ts:302` `probeSandbox` temp dir onto `scratch`, and fix `#3146`'s macOS sibling-failure FIFO stall (`FAKE_HANG_CLAUDE` readiness byte + removing `sleep 0.01` loops in `review-crash.test.ts:46,98`).

Non-goals: changing review seating, model ladders, or `.v3.json` event semantics.

## Plan

Decided 2027-01-02 (maintainer, `/quest-plan` PR audit): ✅ fix `#3151` structurally (drop the all-or-nothing gate, delete `legacyPins()`, split `own` namespace, run expiry on branch reviews) alongside `#3126`/`#3140` and `#3146` (rejected: surgical bug-fix only keeping `legacyPins()` and flat `.last` guessing).

- **Simplify and un-wedge log expiry (`packages/cli/src/review/{pins,expiry,state,review}.ts`):**
  - Remove `[...pulls.keys()].every((key) => states.has(key))` from `pins.ts:57-59`; rely on per-file `states.get(pullKey(file.pull)) !== "MERGED"` in `expire()` so one inaccessible fork pin protects only its own chain and never wedges expiry for every other repo on the clone. Handle permanently inaccessible fork pins via bounded age/missing-repo fallback instead of retaining them forever.
  - Delete `legacyPins()` (`expiry.ts:31-69`); pre-`#3103` SHA-only `refs/quest/reviewed/<sha>` pins are a finite legacy set and should not carry a second pre-`#2996` parser after `#3123` deleted `legacy.ts`. Instead, expire any remaining SHA-only `refs/quest/reviewed/<sha>` refs automatically once the 14-day legacy window after `#3103` passes (so upgrading clones do not strand them forever).
  - Store `own` review logs/pointers in a separate `review/own/` subdirectory (clean break on local cache layout—version or bump path per `AGENTS.md` if needed for concurrent host binaries) so `.last` namespace attribution is exact and dead `.last` files whose `.v3.json` is already gone are swept cleanly. Also expire any pre-move flat `own` `.v3.json` logs (which `owned()` would otherwise no longer match) by age after the same 14-day window so upgrading clones do not strand old flat `own` logs and their pins forever.
  - Read lightweight metadata (floor PR/head + predecessor refs) in a single pass rather than running full `reduceRounds` twice over the entire review directory on every PR review, and trigger expiry on normal branch `quest review` runs (`review.ts:145-149`) when `deps.pullStates` is available.
  - Add regression tests in `packages/cli/test/expiry.test.ts` proving an unreadable fork pin does not stall expiry of merged PRs in readable repos, `own` vs non-`own` `.last` isolation holds, and dead `.last` orphans are reclaimed.
- **Root-cause fix for `agySettings` `around()` (`packages/cli/src/review/harnesses/agy.ts:55-84`):**
  - Since `around(dir)` is invoked on an already-canonical `nativeRealpath(place)`, skip `nativeRealpath` on non-symlink entries (`!entry.isSymbolicLink()`), which are already canonical—preventing `realpath` calls on Unix sockets (`#3140`), FIFOs, and other users' private directories (`#3126`).
  - For symlinks, resolve in a safe helper catching `EACCES`/`EPERM`/`EOPNOTSUPP`/`ELOOP` (deny `[path]`) and `ENOENT` (entry vanished mid-scan, skip cleanly). Update `review-agy.test.ts` accordingly (including Unix socket, vanished entry, and cyclic symlink in `/tmp`).
- **Review subsystem hygiene & `#3146`:**
  - Extract a single `stallSince()` used by both `packages/cli/src/commands/review-run.ts:183-197` and `packages/cli/src/pr/next/gather.ts:442-463`, resolving the `answered === -Infinity` count skew.
  - Guard `reapRefs()` (`packages/cli/src/review/worktree.ts:122-127`) with host + PID-namespace ownership (matching `scratch.ts:132-145`) so shared clones across containers/hosts cannot reap a live fetch ref.
  - Allocate `codex.ts:302` `probeSandbox`'s temp dir via `scratch` so SIGKILLed probes are reclaimed.
  - Apply `991a65ea4`'s readiness-byte FIFO protocol (`writeSync(fd, "1")`) to `FAKE_HANG_CLAUDE` in `packages/cli/test/review-clis.ts:199-202` + `packages/cli/test/review-crash.test.ts:82`, and replace the `sleep 0.01` polling loops at `review-crash.test.ts:46,98` with event/FIFO synchronization (`#3146`).
- **Verification:**
  - Run `just gate` (and confirm `review-crash.test.ts` + `review-agy.test.ts` on macOS as well as Linux).

## Closes

- [kixel-ai/quest#3140](https://github.com/kixel-ai/quest/issues/3140) - Keep macOS review sandbox setup working beside a Unix socket
- [kixel-ai/quest#3146](https://github.com/kixel-ai/quest/issues/3146) - `test(review)`: macOS sibling-failure test stalls with both fake reviewers still running
