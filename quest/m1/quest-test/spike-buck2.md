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

Spike result 2026-12-05 (agent; full report, commands, and numbers in `docs/spikes/buck2/`), on a 10-crate `moq` slice around `kio`:

- Buck2's `.rmeta` cutoff skipped only three small library compiles one level below `kio`. Private and public edits ran the same actions, because test binaries recompile and every test re-runs.
- With the same tests, an edit costs about the same as `cargo nextest --workspace` + mbx (555-584 against 563-649 CPU-s). Against per-crate `quest run` + mbx it costs 2-3.5× (162-289 CPU-s), and a no-op costs about 450 CPU-s against 1-4, since Buck2 keeps no test results.
- `quest gate` kills the buck2 daemon at exit, and OSS Buck2 keeps no action cache across daemon restarts, so every gated run is a cold build (733-925 CPU-s) unless a REAPI server fronts B2.
- Sync needs a `cargo metadata` generator plus about 200 reindeer fixups, and Buck2's single feature set per target ran 5700 tests where per-crate Cargo ran 2571.

## Waiting

- Maintainer: Adopt, narrow, or drop Buck2 for `quest test`, given the spike's measurements in `docs/spikes/buck2/README.md`?
  - Drop (Recommended) - keep `quest test` + mbx; Buck2 matched feature-unified Cargo on edits, cost 2-3.5x per-crate `quest run`, re-ran every test on a no-op, and its daemon makes every gated run cold
  - Narrow - no Buck2 migration; file an mbx issue to try cache lookups for workspace crates keyed on dependencies' `.rmeta` digests, Buck2's one structural advantage, which saved little here
  - Adopt - pilot Buck2 on `moq` behind a REAPI server (bazel-remote or NativeLink on B2) with gate-aware daemon handling, owning the generator and fixups as the workspace grows
