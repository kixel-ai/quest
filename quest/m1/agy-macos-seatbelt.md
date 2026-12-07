# [M] Confine read-only agy on macOS with a native Seatbelt profile

## Goal

Confine read-only `agy` invocations (`quest advise` and Round 2+ tiebreaking) on macOS using a native Seatbelt (`sandbox-exec`) profile verified against case-variant path escapes, lifting the case-insensitive volume refusal on macOS without changing Linux confinement.

Non-goals: seating `agy` in `quest review` (dropped on 2026-12-03/05; reviews require 1 Codex + 1 Claude on every level), routing `agy` to a remote Linux host, or weakening existing Linux `agy` confinement.

## Plan

Decided 2026-12-07 (maintainer, reopening [kixel-ai/quest#1225](https://github.com/kixel-ai/quest/issues/1225)): ✅ confine read-only `agy` on macOS with a native Seatbelt (`sandbox-exec`) profile, since Seatbelt checks resolved vnodes rather than path spelling so case-insensitive APFS volumes stop mattering (rejected: routing macOS `agy` runs to a remote Linux host; keeping the case-insensitive refusal).

Verified on `main`:

- `packages/cli/src/review.ts:1787-1810, 2082-2085` refuses `agy` whenever any ancestor of its temp workspace is case-insensitive because `agy`'s `read_file` deny rules match paths case-sensitively. Today this skips `Neon` on macOS for `quest advise` (`Neon -> Fable -> Astra`) and Round 2+ tiebreaking (`Neon -> Fable`), forcing fallback to `Fable`.
- Existing confinement tests live in `test/advise.test.ts:391-400` and `test/live/review-sandbox.test.ts:772-775, 863-866, 931-935`.

Implementation notes:

- Build a minimal macOS Seatbelt (`.sb`) profile for `packages/cli/src/review.ts`'s `agy` runner that allows only the exported workspace, `agy`'s own runtime/config/cache paths, and required HTTPS API access while denying reads outside the exported workspace, arbitrary writes, unexpected network endpoints, and arbitrary execs, including through case-variant spellings and symlinks.
- Keep the existing `caseSensitive()` check on non-macOS case-insensitive filesystems (or where `sandbox-exec` is unavailable), failing loud if Seatbelt confinement cannot be applied.
- Prove confinement with dedicated macOS tests verifying reads outside the export directory (including case-variant path spellings), writes outside allowed scratch dirs, disallowed network, and disallowed exec are denied while a real `quest advise` / tiebreaker invocation succeeds on a case-insensitive APFS volume.

## Hosts

- macos

## Closes

- [#1225](https://github.com/kixel-ai/quest/issues/1225)
