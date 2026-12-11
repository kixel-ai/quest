# [S] Add opt-in vango Tier 0 and Tier 1 fast inner-loop guidance

## Goal

Once `vango` reaches Stage 1 in `kixel-ai/rust2` (`quest/m2/vango/`), add opt-in repository guidance (not a universal admission or push rule) for running `vango test --yolo` (clearly labeled provisional when borrow checking is skipped, falling back to stock tests on unsupported cases) and `vango test` as fast local inner-loop checks ahead of `cargo nextest` / `just ci`, keeping `just ci` as the required push and merge gate.

Non-goals: making `vango` mandatory across repositories, bypassing `just ci` or `cargo nextest` as the push/merge gate, or converting unsupported/unexecuted tests into passes.

## Plan

Decided 2026-12-10 (maintainer, `/quest-import` of [kixel-ai/quest#1717](https://github.com/kixel-ai/quest/issues/1717)): ✅ track as an `m2` quest waiting on `kixel-ai/rust2`'s `vango` Stage 1 (rejected: closing until Stage 1 ships). Amended 2026-12-10 (maintainer, removing `## Parked` from Quest): ✅ track via `## Waiting` instead of `## Parked`.

Once `vango` Stage 1 ships in `kixel-ai/rust2`:

- Measure `vango test --yolo` and `vango test` against stock `cargo nextest` on a pinned pure/sync Rust suite (including intentional failures and unsupported tests), comparing wall time, CPU, and peak RSS.
- Document the opt-in Tier 0 (`vango test --yolo`, labeled provisional when `mir_borrowck` is skipped, reporting exact selected/unsupported tests and falling back to stock tests) -> Tier 1 (`vango test`) -> Tier 2 (`cargo nextest` / `just ci`) workflow in the appropriate topic pack or repository guidance (confirming any `assets/CONTEXT.md` or skill prose changes with the maintainer per `AGENTS.md`).
- Preserve each repository's real CI/push policy (`just ci` remains required; no universal release gate).
- If `quest gate` accounting or lightweight-command classification is adjusted for `vango` commands, base it on measured peak memory rather than assuming low compile CPU implies negligible memory.

## Waiting

- kixel-ai/rust2: `vango` reaches Stage 1 (`quest/m2/vango/`, planned in [kixel-ai/rust2#1554](https://github.com/kixel-ai/rust2/pull/1554)) with a shipped binary and measurable CLI contract. Check that Stage 1 quests in `kixel-ai/rust2` have landed and `vango test` / `vango test --yolo` run on a pinned pure/sync Rust suite.

## Closes

- [#1717](https://github.com/kixel-ai/quest/issues/1717)
