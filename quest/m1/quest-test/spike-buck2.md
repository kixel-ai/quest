# [M] Spike Buck2 with reindeer and Nix devShell on a real Rust workspace

## Goal

Run a time-boxed spike of Buck2 (using `reindeer` to generate `BUCK` targets from `Cargo.toml`/`Cargo.lock`, a Nix devShell for C/system libraries, and REAPI remote caching) on a real Rust workspace subset to measure whether Buck2's action-level `.rmeta` early cutoff justifies its maintenance and contributor UX cost compared to `quest test` + `mbx`.

## Plan

Decided 2026-12-04 (maintainer, `/quest-plan`):

- ✅ Run a time-boxed Buck2 spike in parallel without blocking `quest test`'s Cargo/JS batching and invalidation work, using measured numbers to decide whether Buck2 pays off for deeper polyglot and early-cutoff caching (rejected: gating all `quest` workspace work on the spike first; skipping the spike).

Implementation notes:

- Keep strictly time-boxed and self-contained; do not migrate any production repository in this quest.
- Prototype Buck2 + `reindeer` on a representative multi-crate Rust+Nix workspace slice with real Cargo features, proc-macros, `build.rs`, and Nix-provided C libraries (such as `swole` or a multi-crate subgraph of `moq` with a shared base library crate, dependent crate, and test binaries).
- Measure wall and CPU time head-to-head against `quest test` + `mbx` on the same commits for:
  1. Cold build and test.
  2. Warm no-op run.
  3. 1-line private function body edit in a shared base crate (testing `.rmeta` early cutoff on downstream compilation and test execution).
  4. 1-line public API edit in a shared base crate.
- Document concrete operational findings: `Cargo.toml`/`Cargo.lock` to `BUCK` sync friction, `rust-analyzer` / IDE ergonomics, UniFFI and JS/TS cross-language target feasibility, REAPI remote cache compatibility with Backblaze B2, and impact on OSS contributors and coding agents.
- Record the measurements and a clear adopt/narrow/drop recommendation in a concise report for the maintainer.

Tests: reproducible benchmark commands and measured results recorded from clean checkouts, with no production workflow or repository build-system changes.
