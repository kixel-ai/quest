# Coverage-indexed Test Impact Analysis (`quest tia`)

## Goal

Cut crate- and package-fanout test CPU 5–10× on large Rust and TypeScript monorepos (`moq`, `moq.pro`, `quest`) without losing defect detection by indexing per-test line/symbol coverage on nightly runs and running only affected tests on local dev (`just test` / `just gate`) and the `main` merge queue (`gate`), while keeping full affected-crate suites on `stable` and 6h nightlies.

Non-goals: replacing crate/package dependency compilation checks (`cargo check` / `tsc` still typecheck all affected dependents), weakening `stable` / `release-gate` full-suite guarantees, or shipping a rollout before the historical replay spike proves >80% CPU savings and >99% defect recall.

## Plan

Decided 2026-12-10 (maintainer, CPU-velocity audit):

- ✅ **Spike first, then gate both local dev and `main` merge queue if proven:** validate coverage-indexed test selection via a historical-PR + mutation replay on `moq-dev/moq` targeting >80% test CPU savings and >99% recall; if the bar holds, roll out to both local inner loops and the `main` merge queue (`gate` tier) while keeping full affected-crate suites on `stable` and the 6h `main -> stable` nightly (rejected: restricting TIA to local dev only, which leaves merge-queue test CPU unchanged).

This epic finishes once the replay spike validates the recall/savings bar and `quest tia` ships and is validated in `quest test`. The spike (2026-12-11, [results](/docs/spikes/tia.md)) missed the savings bar; the epic's fate waits on the maintainer decision in [the rollout quest](/quest/m1/tia/rollout.md).
