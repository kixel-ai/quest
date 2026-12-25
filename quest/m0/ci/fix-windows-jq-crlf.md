# [XS] Strip trailing carriage returns from jq task names in justfile on Windows

## Goal

Fix `just test` on Windows without Nix, where WinGet `jq -r` emits CRLF line endings so `_test` in `justfile:43` leaves a trailing `\r` on every selected task name except the last and fails with `quest: quest.toml declares no test or setup step named windows-check\r`.

Non-goals: changing `quest test`'s task-name contract or adding Windows-specific parsing inside `packages/cli`.

## Plan

Decided 2026-12-25 (maintainer, `/quest-plan` remaining-issues sweep): ✅ fix CRLF output directly at the `jq` read in `justfile` and add a multi-task Windows regression test (rejected: silently trimming `\r` inside `quest test` CLI argument parsing).

Implementation:

- **Strip terminal `\r` in `justfile` (`_test`, lines 43–45)**:
  - Verify whether the installed WinGet `jq` version supports `jq -rb` (binary/LF-only output). If supported on our Windows toolchain, use `jq -rb`; otherwise strip only a trailing `\r` per line (e.g. `${task%$'\r'}` inside the `while IFS= read -r task` loop) so legitimate characters are never altered.
- **Regression test**:
  - Add a test exercising `_test` (or its task-selection loop) with at least two selected tasks under CRLF `jq` output on Windows, asserting both task names arrive cleanly at `quest test --only <task>` without trailing `\r`, while keeping Nix and POSIX paths passing.
- **Verification**: `just check` and `just test` natively on Windows (and POSIX `just check`).

## Hosts

- windows - must verify WinGet `jq` flag support and run the Windows `just test` regression natively

## Closes

- [#2504](https://github.com/kixel-ai/quest/issues/2504)
