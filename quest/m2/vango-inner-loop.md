# [S] Add opt-in vango test --mir fast inner-loop guidance

## Goal

Add opt-in repository guidance (not a universal admission or push rule) for running `vango test --mir` (selected library unit tests executed from MIR after full Rust analysis, reporting `tier=mir`) as a fast local inner-loop check ahead of `cargo nextest` / `just ci`, keeping `just ci` as the required push and merge gate.

Non-goals: making `vango` mandatory across repositories, bypassing `just ci` or `cargo nextest` as the push/merge gate, or converting unsupported/unexecuted tests into passes.

## Plan

Decided 2026-12-10 (maintainer, `/quest-import` of [kixel-ai/quest#1717](https://github.com/kixel-ai/quest/issues/1717)): ✅ track as an `m2` quest waiting on `kixel-ai/rust2`'s `vango` Stage 1 (rejected: closing until Stage 1 ships). Amended 2026-12-10 (maintainer, removing `## Parked` from Quest): ✅ track via `## Waiting` instead of `## Parked`. Decided 2026-12-17 (maintainer, `/quest-run`): ✅ Retarget to `vango test --mir` (rejected: delete, leave as-is), since [kixel-ai/rust2#1934](https://github.com/kixel-ai/rust2/pull/1934) replaced `vango test --yolo [--prove]` with `vango test --mir`, which completes Rust analysis before execution and fails unsupported operations with a source span before running. Stage 1 has shipped on `rust2` main, so downstream packaging replaces the Stage 1 wait.

- Measure `vango test --mir` (with `-p` package selection) against native `vango test` and stock `cargo nextest` on a pinned pure/sync Rust library suite (including intentional failures and unsupported operations), comparing wall time, CPU, and peak RSS, cold and on a warm single-test edit.
- Document the opt-in Tier 1 (`vango test --mir -p <pkg> [filters]`, library unit tests only; integration tests, doctests, custom harnesses, and threaded tests stay native) -> Tier 2 (`cargo nextest` / `just ci`) workflow in the appropriate topic pack or repository guidance (confirming any `assets/CONTEXT.md` or skill prose changes with the maintainer per `AGENTS.md`).
- Preserve each repository's real CI/push policy (`just ci` remains required; no universal release gate).
- If `quest gate` accounting or lightweight-command classification is adjusted for `vango` commands, base it on measured peak memory rather than assuming low compile CPU implies negligible memory.

## Waiting

- kixel-ai/rust2: [Export `vango` and `rust2-vm` as flake packages](https://github.com/kixel-ai/rust2/issues/1995) so downstream repositories can run `vango test --mir` outside a `rust2` checkout (`vango test --mir` is on `rust2` main, but `nix/packages.nix` exports neither binary and no release ships them).

## Closes

- [#1717](https://github.com/kixel-ai/quest/issues/1717)
