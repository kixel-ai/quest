# [S] Run Codex sandbox readiness probe on Linux and macOS in prepare()

## Goal

Prevent `quest review` from seating Codex on Linux or macOS hosts whose Codex sandbox cannot start a command (e.g., restricted user namespaces or Seatbelt failures), passing the seat cleanly to the next available reviewer just as Windows already does, and remove the duplicate non-Windows `codexSandbox()` call in `packages/cli/src/review/host.ts`.

Non-goals: changing `codexSandbox()`'s probe behavior itself, or adding a cache across separate `quest review` invocations.

## Plan

Decided 2026-12-25 (maintainer, `/quest-plan` remaining-issues sweep; prerequisite `drop-review-courtroom-and-advise.md` already landed in [#2496](https://github.com/kixel-ai/quest/pull/2496)): ✅ run `codexSandbox()` unconditionally for Codex in `prepare()` across all platforms and remove the duplicate call in `host.ts` (rejected: leaving direct Linux/macOS `quest review` runs unprotected when a host's sandbox cannot start).

Implementation:

- **Unify Codex sandbox check (`packages/cli/src/review/runner.ts:80`, `packages/cli/src/review/host.ts:87`)**:
  - In `prepare()` (`packages/cli/src/review/runner.ts:80`), remove `process.platform === "win32" &&` so `if (harness === "codex") await codexSandbox(userEnv, signal);` runs on Linux, macOS, and Windows before seating Codex (~0.13 s on Linux).
  - In `check()` (`packages/cli/src/review/host.ts:85-87`), remove the now-redundant `if (harness === "codex" && process.platform !== "win32") await codexSandbox(env, signal);` call and its unused `codexSandbox` import so `quest review --reviewers` and `quest gate admit --probe` do not run the probe twice.
- **Tests (`packages/cli/test/review*.test.ts`, `packages/cli/test/host.test.ts` / readiness tests)**:
  - Update fake Codex review harnesses and call-count assertions in `packages/cli/test/` to handle the `codexSandbox` check during `prepare()` on Linux and macOS.
  - Add/verify a test confirming that when `codexSandbox()` fails on Linux/macOS during `quest review`, Codex is marked `not supported` (`ReviewerUnavailableError`) and the seat falls through to the next reviewer without failing the review.
- **Verification**: `just check` and `just test`.

## Closes

- [#2521](https://github.com/kixel-ai/quest/issues/2521)

## Related

- [Split quest review subcommands, fix exit codes, and decouple engine from recorder](/quest/m1/cli-redesign/review-subcommands-and-engine-split.md) - touches `packages/cli/src/review/`
