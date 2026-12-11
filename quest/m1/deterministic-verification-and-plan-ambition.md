# [M] Upgrade shipped rules and audits for code-level verification, 10x planning, and prose sunset

## Goal

Quest's shipped engineering rules, language packs, planning skill, and recurring audits reflect the ecosystem's actual determinism bar (code-level proofs over drifting standalone specs, seeded deterministic simulation, continuous debug invariant checks, AST codemods, and mutation-driven test pruning), add explicit 10x / delusional forcing functions to `assets/skills/plan.md` and the recurring audits without loosening `[XS]`–`[S]` implementation scope in `assets/CONTEXT.md`, and enforce a 2-week evidence-backed prose-sunset loop in `assets/audits/instructions.md`.

Non-goals: putting delusional rewrite prompts into `assets/CONTEXT.md`; building repo-specific simulators or proof harnesses here (owned by `moq`, `rind`, `swole`, and `rust2`); adding offline synthetic evals (retired 2026-11-23); or A/B-testing `CONTEXT.md` / `REVIEW.md` variants.

## Plan

Decided 2026-12-09 (maintainer, `/quest-plan`):

- ✅ **Overall scope:** upgrade shipped rules/audits + add 2-week prose-sunset loop here alongside the separate [Adversarial Breaker pilot](/quest/m1/adversarial-breaker/README.md) (rejected: rules/audits only without Breaker; adding `CONTEXT.md`/`REVIEW.md` 75/25 A/B experimentation now; dropping).
- ✅ **Delusional / 10x framing placement:** put 10x forcing functions in `/quest-plan` (`assets/skills/plan.md`) and recurring audits (`assets/audits/{code,cost,invariants,brainstorm}.md`) while keeping delusional framing out of `assets/CONTEXT.md` so implementation PRs stay tightly scoped and safe (rejected: bounded 10x framing in `CONTEXT.md`; aggressive delusional prompts in `CONTEXT.md`; audits only without `/quest-plan`).
- ✅ **`assets/CONTEXT.md` scope:** add only 1–2 concise technical lines (AST codemods for repo-wide refactors; code-level verification over drifting standalone specs), keeping `assets/CONTEXT.md` well under Claude Code's 10,000-char hook limit and mirrored to `docs/context.md` (rejected: leaving `assets/CONTEXT.md` 100% untouched).
- ✅ **Prose-sunset strictness:** 2-week evidence-backed sunset in `assets/audits/instructions.md` and [mistake-audit](/quest/m1/mistake-audit.md) — flag any prose rule whose target escape class shows no decline after 2 weekly runs and propose deleting the prose + adding a mechanical check under `## Waiting` (rejected: hard moratorium auto-deleting flat prose rules without `## Waiting`; soft check-first note with no 2-week sunset bar).

Implementation guidance (this quest explicitly authorizes the required edits to `assets/CONTEXT.md`, `docs/context.md`, `assets/context/`, `assets/skills/plan.md`, and `assets/audits/` per `AGENTS.md`; follow `quest guide prompting` — cut/tighten existing bullets rather than inflating file size):

- **`assets/CONTEXT.md` (and `docs/context.md` mirror):**
  - Keep all delusional/10x rewrite language out.
  - Add 1–2 dry technical lines (or widen existing engineering bullets): prefer AST codemods (e.g., `ast-grep`) over manual find-and-replace for repo-wide refactors, and prefer code-level verification (executable state machines, bounded proofs, seeded simulation) over standalone specs that drift from the implementation. Verify `assets/CONTEXT.md` stays comfortably below 10,000 chars.
- **`assets/context/rust.md`:**
  - Document the ecosystem's Rust verification and determinism stack alongside [swole](https://github.com/kixel-ai/swole) (linking each public repo/crate just as `rust.md:11` links `swole`, and keeping generic portable tools usable by any repository): prefer code-level proofs and executable state-machine checks directly on Rust code (such as `kla` from [rust2](https://github.com/kixel-ai/rust2) where published, Kani, Verus, or Lean/Aeneas) over separate `.tla` models that drift; prefer deterministic sandboxed test runners (`swole test` where available) and seeded deterministic simulation (such as [kio](https://github.com/kixel-ai/kio)'s simulated clock/replay or equivalent virtual-clock harnesses) over wall-clock tests; assert state-machine invariants continuously under `cfg(debug_assertions)` (including lock-order checks); and guard untrusted-input crates with static Clippy restriction lints (`await_holding_lock`, `unwrap_used`, `indexing_slicing`, `arithmetic_side_effects`, `panic` with test opt-outs).
- **`assets/context/ts.md`:**
  - Add code-level pure-reducer BFS model checking (in `bun test`, retiring standalone `.tla` copies), `fast-check` property tests, and AST codemods (`ast-grep` / `ts-morph`) for repo-wide refactors.
- **`assets/skills/plan.md`:**
  - Add a concise 10x planning lens during scoping/interviewing (before locking a Plan): challenge incremental patches when deleting a layer, consolidating into one Rust/shared core, inverting the data model, or making an entire bug class unrepresentable would be a step-change better long-term — and surface bold throwaway spikes when a rewrite's payoff is uncertain.
- **`assets/audits/`:**
  - `assets/audits/code.md`: add an explicit forcing-function question ("if you had to cut 30–50% of LOC without losing observable behavior, which layers, flags, or abstractions go?"), plus architecture/import-boundary checks and AST codemods for repo-wide cleanup.
  - `assets/audits/cost.md`: add a 10x speed forcing function for merge gates and hot paths, and **mutation-driven test pruning** (`cargo-mutants`, Stryker, or repo-local mutation suites) to identify and delete redundant unit tests that kill zero unique mutants beyond integration/property/sim suites.
  - `assets/audits/invariants.md`: shift from reconciling standalone model drift to **code-level proofs & pure-reducer model checking** (executable Rust/TS state machines, Kani, Verus, Lean/Aeneas), seeded deterministic simulation, continuous `debug_assert!` / `check_invariants()` hooks, and turning recurring `## Caused by` escape classes into permanent property/sim/proof checks.
  - `assets/audits/brainstorm.md`: sharpen bold-bet prompts with concrete delusional forcing functions (10x faster, cut half the codebase, eliminate whole bug classes or languages/C deps).
  - `assets/audits/instructions.md`: codify the **2-week evidence-backed prose-sunset rule** — pair behavioral rules with their target escape class; when 2 weekly `mistake-audit` runs show no drop in target escapes per mature reviewed PR across comparable cohorts, propose deleting the ineffective prose and replacing it with a mechanical check (lint, type, contract fixture, AST rule, or property/sim test) under `## Waiting` rather than stacking stronger wording.
- Update any snapshot/skill/doc tests (`test/skills.test.ts`, `quest check`) and run `just check` and `just test`.

## Related

- [Adversarial Breaker pilot](/quest/m1/adversarial-breaker/README.md) - sibling epic adding executable reproducer checking for High-risk PRs
- [Mistake audit](/quest/m1/mistake-audit.md) - weekly escape audit applying the 2-week prose-sunset rule
- [Audit instructions](/quest/m1/audit-instructions.md) - recurring instructions audit
- [Audit invariants](/quest/m1/audit-invariants.md) - recurring invariants audit
- [Audit brainstorm](/quest/m1/audit-brainstorm.md) - recurring brainstorm audit
