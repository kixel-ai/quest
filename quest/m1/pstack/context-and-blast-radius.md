# [M] Add steering hooks to CONTEXT.md and blast-radius proof rules to pr.md and REVIEW.md

## Goal

Widen existing engineering rules in `assets/CONTEXT.md` (and keep `docs/context.md` in sync) with concise bolded steering hooks (**Attack the premise**, **Test behavior, not implementation**, **Minimize reader load**, **Explain the number**, **Encode lessons in structure**) while staying well under Claude Code's 10,000-character hook cap, and add cross-boundary blast-radius proof guidance to `assets/context/pr.md` and `assets/REVIEW.md` so writers and reviewers trace beyond symbol grep across wire, schema, FFI, teardown, and dependency boundaries.

Non-goals: adding 24 standalone principle skills, changing `quest review`'s read-only sandbox or verdict schema, or rewriting unrelated sections of `CONTEXT.md` or `REVIEW.md`.

## Plan

Decided 2026-12-05 (maintainer, `/quest-plan`):

- `assets/CONTEXT.md` style and scope: ✅ Widen existing bullets with bolded steering hooks (`Attack the premise`, `Test behavior, not implementation`, `Minimize reader load`, `Explain the number`, `Encode lessons in structure`), adding roughly 400 characters and mirroring to `docs/context.md` (rejected: plain prose without bolded labels; leave `CONTEXT.md` untouched).
- Blast-radius proof placement (targeting 102/416 stale-dependent contract escapes in [Mistake audit](/quest/m1/mistake-audit.md)): ✅ Update both `assets/context/pr.md` (writer traces beyond grep and records the key safety assumption and proof level in `## Validation`) and `assets/REVIEW.md` (reviewer traces cross-boundary dependents beyond symbol grep) (rejected: writer-side only in `assets/context/pr.md`; skip blast-radius prose).

This decision authorizes the edits needed in `assets/CONTEXT.md`, `docs/context.md`, `assets/context/pr.md`, and `assets/REVIEW.md`.

Implementation guidance:

- **`assets/CONTEXT.md` and `docs/context.md`** (follow `quest guide prompting`; verify `test/rules.test.ts` parity test passes and `assets/CONTEXT.md` stays well below 10,000 characters):
  - **Attack the premise** (widen the bug-reproduction bullet): when two fixes fail the same check, write down and test their shared premise directly before trying a third.
  - **Test behavior, not implementation** (widen the verification bullet): assert observable interface outcomes so tests catch broken behavior and survive internal refactors, and prove each new check fails on a broken variant first.
  - **Minimize reader load** (widen the deletion/simplification bullet): collapse single-caller wrappers, shrink mutable scope, encode repeated branching in one structure, and eliminate shared mutable state before serializing it.
  - **Explain the number** (widen the measurement bullet): point at `quest context perf` for benchmarks, and script non-trivial sweeps or checks so reviewers can rerun them.
  - **Encode lessons in structure** (widen the rules bullet): fix recurring mistakes at the highest level that works (architecture, then types, then a lint naming the fix, then tests, with prose last) and delete prose once code enforces it.
- **`assets/context/pr.md`**:
  - For non-trivial or contract-touching changes, trace past symbol grep across wire formats, JSON/DB schemas, FFI/UniFFI boundaries, teardown/async order, feature flags, and pinned dependency behavior.
  - Under `## Validation`, record the key assumption that makes the change safe and how far it was proven (line citation, walked path, executed check/script, or live-surface repro).
- **`assets/REVIEW.md`**:
  - Under `## Evidence`, add the concrete cross-boundary surfaces that symbol grep misses (wire/schema formats, FFI/bindings, teardown/async order, pinned dependency behavior) without duplicating the generic caller/consumer wording already appended by `DEPENDENTS` in `packages/cli/src/review.ts`.

## Required

- [Add on-demand perf context pack and benchmark hook triggers](/quest/m1/pstack/perf-context-pack.md) - `assets/CONTEXT.md` references `quest context perf`

## Related

- [Mistake audit](/quest/m1/mistake-audit.md) - 102/416 stale-dependent contract escapes motivate the blast-radius additions
- [Audit agent instructions](/quest/m1/audit-instructions.md) - checks `assets/CONTEXT.md` budget and `docs/context.md` alignment
