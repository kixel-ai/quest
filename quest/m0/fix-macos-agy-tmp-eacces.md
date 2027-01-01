# [XS] Handle unreadable /tmp sibling directories in Antigravity reviewer settings

## Goal

Fix `agySettings()` in `packages/cli/src/review/harnesses/agy.ts` so another user's `0700` directory in `/private/tmp` (such as a macOS Nix build user's temporary directory) no longer aborts Antigravity reviews with `EACCES: permission denied, realpath ...`, while still denying that entry by its own path and keeping `nativeRealpath()` strict for all other callers and non-permission errors.

Non-goals: relaxing `nativeRealpath()` globally in `packages/cli/src/sys/path.ts`, or ignoring `ENOENT`-excluded errors other than `EACCES`/`EPERM` when resolving sibling entries in `agySettings()`.

## Plan

Decided 2027-01-01 (maintainer, `/quest-plan` backlog audit of [#3108](https://github.com/kixel-ai/quest/issues/3108)): ✅ import `#3108` as an `m0` bug fix because a single macOS Nix build directory in `/private/tmp` currently breaks Antigravity reviewer seats and local `review-agy.test.ts` / `claude-sandbox.test.ts` runs.

- **Guard sibling `nativeRealpath()` calls locally in `packages/cli/src/review/harnesses/agy.ts:55-71`:**
  - In `agySettings()`'s `spelled()` helper (only when enumerating/denying entries outside the readable checkout, not when resolving the checkout root itself), catch `EACCES` / `EPERM` from `nativeRealpath(path)` and fall back to `[path]` so the unreadable entry stays denied by name (the reviewer runs as the same user and cannot traverse it anyway).
  - Keep rethrowing unexpected errors (e.g. `EIO`, `ELOOP`, `ENOTDIR`) and keep `nativeRealpath()` in `packages/cli/src/sys/path.ts` unchanged for every other caller.
- **Tests (`packages/cli/test/review-agy.test.ts`, `packages/cli/test/claude-sandbox.test.ts`):**
  - Add a deterministic regression test injecting `EACCES`/`EPERM` from the sibling realpath call (because on Linux resolving a `0o000` directory's own path succeeds when parent search bits allow it, so a filesystem-only test would not catch regressions on Linux) and verifying `agySettings()` succeeds, denies that sibling entry by its own path, and still rethrows non-permission errors (plus a macOS `0o000` sibling test where supported).
  - Verify `just gate` passes.

## Closes

- [#3108](https://github.com/kixel-ai/quest/issues/3108) - Antigravity reviews fail on macOS when another user has a private directory in `/tmp`
